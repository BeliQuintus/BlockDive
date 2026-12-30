#!/usr/bin/env python3
"""Code Flow Explorer — Python AST Control & Data Flow Analyzer.

Stdlib-only analyzer (Python >= 3.9) producing canonical FlowGraph v1.0 JSON.
Supports arbitrary nesting depth, package-root local import following,
external library/I/O boundary extraction, self.* state-feedback loops,
and post-truncation graph invariant enforcement.
"""

from __future__ import annotations

import argparse
import ast
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
from typing import Any, Dict, List, Optional, Set, Tuple

# Ensure sibling import of ignore_matcher works regardless of cwd
_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from ignore_matcher import IgnoreMatcher  # noqa: E402


SCHEMA_VERSION = "1.0"
LANGUAGE = "python"

# Fallback stdlib top-level modules for Python 3.9 where sys.stdlib_module_names is absent.
_FALLBACK_STDLIB: Set[str] = {
    "abc", "argparse", "array", "ast", "asyncio", "base64", "bisect", "builtins",
    "collections", "concurrent", "configparser", "contextlib", "copy", "csv",
    "ctypes", "dataclasses", "datetime", "decimal", "difflib", "dis", "email",
    "enum", "errno", "faulthandler", "fnmatch", "fractions", "functools", "gc",
    "getopt", "getpass", "glob", "gzip", "hashlib", "heapq", "hmac", "html",
    "http", "importlib", "inspect", "io", "ipaddress", "itertools", "json",
    "keyword", "linecache", "locale", "logging", "lzma", "math", "mimetypes",
    "multiprocessing", "numbers", "operator", "os", "pathlib", "pickle",
    "platform", "plistlib", "pprint", "profile", "pstats", "queue", "random",
    "re", "readline", "reprlib", "resource", "runpy", "sched", "secrets",
    "select", "selectors", "shelve", "shlex", "shutil", "signal", "site",
    "smtplib", "socket", "socketserver", "sqlite3", "ssl", "stat", "statistics",
    "string", "struct", "subprocess", "sys", "tarfile", "tempfile", "textwrap",
    "threading", "time", "timeit", "tkinter", "tokenize", "tomllib", "trace",
    "traceback", "tracemalloc", "types", "typing", "unicodedata", "unittest",
    "urllib", "uuid", "venv", "warnings", "wave", "weakref", "webbrowser",
    "xml", "xmlrpc", "zipfile", "zipimport", "zlib",
}

_TRIVIAL_BUILTINS: Set[str] = {
    "abs", "all", "any", "ascii", "bin", "bool", "bytearray", "bytes",
    "callable", "chr", "complex", "dict", "divmod", "enumerate", "filter",
    "float", "format", "frozenset", "getattr", "hasattr", "hash", "hex",
    "id", "int", "isinstance", "issubclass", "iter", "len", "list", "map",
    "max", "min", "next", "object", "oct", "ord", "pow", "range", "repr",
    "reversed", "round", "set", "slice", "sorted", "str", "sum", "super",
    "tuple", "type", "zip",
}

_READ_MODES = {"r", "rb", "rt", "r+", "rb+", "r+b", "U"}
_WRITE_MODES = {"w", "wb", "wt", "w+", "wb+", "w+b", "a", "ab", "at", "a+", "ab+", "a+b", "x", "xb", "xt", "x+", "xb+", "x+b"}


def _get_stdlib_names() -> Set[str]:
    names = getattr(sys, "stdlib_module_names", None)
    if names is not None:
        return set(names)
    return _FALLBACK_STDLIB


_STDLIB_MODULES = _get_stdlib_names()


def _now_utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _slugify(text: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9_.-]+", "_", text).strip("_")
    return slug or "item"


def _safe_unparse(node: Optional[ast.AST]) -> str:
    if node is None:
        return ""
    try:
        return ast.unparse(node)
    except Exception:
        return ""


def _short_expr(node: Optional[ast.AST], max_len: int = 44) -> str:
    text = _safe_unparse(node).replace("\n", " ").strip()
    text = re.sub(r"\s+", " ", text)
    if len(text) > max_len:
        return text[: max_len - 3] + "..."
    return text


def _node_span(node: ast.AST) -> Tuple[int, int, int]:
    line = max(1, int(getattr(node, "lineno", 1) or 1))
    end_line = int(getattr(node, "end_lineno", line) or line)
    if end_line < line:
        end_line = line
    col = max(0, int(getattr(node, "col_offset", 0) or 0))
    return line, end_line, col


def _is_docstring_stmt(stmt: ast.stmt) -> bool:
    return (
        isinstance(stmt, ast.Expr)
        and isinstance(stmt.value, ast.Constant)
        and isinstance(stmt.value.value, str)
    )


def _call_dotted_name(func_node: ast.AST) -> str:
    if isinstance(func_node, ast.Name):
        return func_node.id
    if isinstance(func_node, ast.Attribute):
        prefix = _call_dotted_name(func_node.value)
        return f"{prefix}.{func_node.attr}" if prefix else func_node.attr
    if isinstance(func_node, ast.Call):
        return _call_dotted_name(func_node.func)
    return ""


def _extract_attr_chain(node: ast.AST) -> Optional[str]:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = _extract_attr_chain(node.value)
        if base:
            return f"{base}.{node.attr}"
    return None


_PRIMITIVE_TYPE_NAMES: Set[str] = {
    "None", "int", "float", "str", "bool", "bytes", "bytearray", "object",
    "list", "dict", "set", "tuple", "frozenset", "Any", "typing.Any",
}


def _extract_type_name(ann: Optional[ast.AST]) -> Optional[str]:
    """Extract the primary referenced type name from a Python type annotation AST.

    Handles Name, Attribute, Optional[T], Union[T, None], T | None, Annotated[T, ...],
    Final[T], ClassVar[T], generic subscripts (MyGeneric[T]), and string forward refs.
    """
    if ann is None:
        return None
    if isinstance(ann, ast.Constant):
        if isinstance(ann.value, str):
            text = ann.value.strip()
            if not text:
                return None
            try:
                parsed = ast.parse(text, mode="eval").body
            except SyntaxError:
                return None
            return _extract_type_name(parsed)
        return None
    if isinstance(ann, ast.Name):
        return None if ann.id == "None" else ann.id
    if isinstance(ann, ast.Attribute):
        return _extract_attr_chain(ann)
    if isinstance(ann, ast.BinOp) and isinstance(ann.op, ast.BitOr):
        left = _extract_type_name(ann.left)
        right = _extract_type_name(ann.right)
        if left and left not in _PRIMITIVE_TYPE_NAMES:
            return left
        if right and right not in _PRIMITIVE_TYPE_NAMES:
            return right
        return left or right
    if isinstance(ann, ast.Subscript):
        base = _extract_type_name(ann.value)
        tail = base.split(".")[-1] if base else ""
        if tail in ("Optional", "Final", "ClassVar"):
            return _extract_type_name(ann.slice)
        if tail == "Annotated":
            if isinstance(ann.slice, ast.Tuple) and ann.slice.elts:
                return _extract_type_name(ann.slice.elts[0])
            return _extract_type_name(ann.slice)
        if tail == "Union":
            if isinstance(ann.slice, ast.Tuple):
                fallback: Optional[str] = None
                for elt in ann.slice.elts:
                    cand = _extract_type_name(elt)
                    if cand:
                        if cand not in _PRIMITIVE_TYPE_NAMES:
                            return cand
                        if fallback is None:
                            fallback = cand
                return fallback
            return _extract_type_name(ann.slice)
        return base
    return None


def _is_self_or_cls_attr(node: ast.AST) -> Optional[str]:
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
        if node.value.id in ("self", "cls"):
            return f"{node.value.id}.{node.attr}"
    return None


def _collect_self_reads_writes(
    ast_node: ast.AST,
) -> Tuple[Set[str], Set[str]]:
    """Collect self.<attr> and cls.<attr> reads and writes in an AST subtree."""
    reads: Set[str] = set()
    writes: Set[str] = set()

    class _Visitor(ast.NodeVisitor):
        def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
            # Do not descend into nested function/class definitions here; they track their own scope.
            return

        def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
            return

        def visit_ClassDef(self, node: ast.ClassDef) -> None:
            return

        def visit_Attribute(self, node: ast.Attribute) -> None:
            tag = _is_self_or_cls_attr(node)
            if tag:
                if isinstance(node.ctx, ast.Store):
                    writes.add(tag)
                elif isinstance(node.ctx, ast.Del):
                    writes.add(tag)
                else:
                    reads.add(tag)
            self.generic_visit(node)

        def visit_AugAssign(self, node: ast.AugAssign) -> None:
            tag = _is_self_or_cls_attr(node.target)
            if tag:
                writes.add(tag)
                reads.add(tag)
            self.visit(node.value)

        def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
            tag = _is_self_or_cls_attr(node.target)
            if tag and node.value is not None:
                writes.add(tag)
            if node.value is not None:
                self.visit(node.value)

    _Visitor().visit(ast_node)
    return reads, writes


def _extract_func_signature_and_inputs(
    fn_node: ast.FunctionDef | ast.AsyncFunctionDef,
    is_method: bool,
) -> Tuple[str, List[Dict[str, Any]], List[Dict[str, Any]]]:
    args = fn_node.args
    all_pos = list(args.posonlyargs) + list(args.args)

    # Determine implicit receiver parameter to exclude from inputs list
    decorator_names = {_call_dotted_name(d) for d in fn_node.decorator_list}
    is_staticmethod = "staticmethod" in decorator_names
    skip_first = is_method and not is_staticmethod and len(all_pos) > 0 and all_pos[0].arg in ("self", "cls")

    # Build defaults map for posonly + args
    num_pos = len(all_pos)
    num_def = len(args.defaults)
    pos_defaults: Dict[int, Optional[str]] = {}
    for idx, dflt in enumerate(args.defaults):
        pos_idx = num_pos - num_def + idx
        pos_defaults[pos_idx] = _safe_unparse(dflt)

    inputs: List[Dict[str, Any]] = []
    for idx, arg in enumerate(all_pos):
        if skip_first and idx == 0:
            continue
        inputs.append(
            {
                "name": arg.arg,
                "type": _safe_unparse(arg.annotation) or "any",
                "default": pos_defaults.get(idx),
            }
        )

    if args.vararg is not None:
        inputs.append(
            {
                "name": f"*{args.vararg.arg}",
                "type": _safe_unparse(args.vararg.annotation) or "any",
                "default": None,
            }
        )

    for arg, dflt in zip(args.kwonlyargs, args.kw_defaults):
        inputs.append(
            {
                "name": arg.arg,
                "type": _safe_unparse(arg.annotation) or "any",
                "default": _safe_unparse(dflt) if dflt is not None else None,
            }
        )

    if args.kwarg is not None:
        inputs.append(
            {
                "name": f"**{args.kwarg.arg}",
                "type": _safe_unparse(args.kwarg.annotation) or "any",
                "default": None,
            }
        )

    # Signature string
    sig_parts: List[str] = []
    for idx, arg in enumerate(args.posonlyargs):
        part = arg.arg
        if arg.annotation is not None:
            part += f": {_safe_unparse(arg.annotation)}"
        if idx in pos_defaults and pos_defaults[idx] is not None:
            part += f" = {pos_defaults[idx]}"
        sig_parts.append(part)
    if args.posonlyargs:
        sig_parts.append("/")

    offset = len(args.posonlyargs)
    for idx, arg in enumerate(args.args):
        pos_idx = offset + idx
        part = arg.arg
        if arg.annotation is not None:
            part += f": {_safe_unparse(arg.annotation)}"
        if pos_idx in pos_defaults and pos_defaults[pos_idx] is not None:
            part += f" = {pos_defaults[pos_idx]}"
        sig_parts.append(part)

    if args.vararg is not None:
        part = f"*{args.vararg.arg}"
        if args.vararg.annotation is not None:
            part += f": {_safe_unparse(args.vararg.annotation)}"
        sig_parts.append(part)
    elif args.kwonlyargs:
        sig_parts.append("*")

    for arg, dflt in zip(args.kwonlyargs, args.kw_defaults):
        part = arg.arg
        if arg.annotation is not None:
            part += f": {_safe_unparse(arg.annotation)}"
        if dflt is not None:
            part += f" = {_safe_unparse(dflt)}"
        sig_parts.append(part)

    if args.kwarg is not None:
        part = f"**{args.kwarg.arg}"
        if args.kwarg.annotation is not None:
            part += f": {_safe_unparse(args.kwarg.annotation)}"
        sig_parts.append(part)

    ret_ann = _safe_unparse(fn_node.returns)
    sig = f"({', '.join(sig_parts)})"
    if ret_ann:
        sig += f" -> {ret_ann}"

    outputs: List[Dict[str, Any]] = []
    ret_exprs: List[str] = []

    class _RetFinder(ast.NodeVisitor):
        def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
            return

        def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
            return

        def visit_ClassDef(self, node: ast.ClassDef) -> None:
            return

        def visit_Return(self, node: ast.Return) -> None:
            if node.value is not None:
                ret_exprs.append(_short_expr(node.value, 48))

        def visit_Yield(self, node: ast.Yield) -> None:
            if node.value is not None:
                ret_exprs.append(_short_expr(node.value, 48))

        def visit_YieldFrom(self, node: ast.YieldFrom) -> None:
            ret_exprs.append(_short_expr(node.value, 48))

    for s in fn_node.body:
        _RetFinder().visit(s)

    if ret_ann or ret_exprs:
        outputs.append(
            {
                "name": "return",
                "type": ret_ann or "any",
                "expr": ret_exprs[0] if ret_exprs else None,
            }
        )

    return sig, inputs, outputs


def _compute_complexity(node: ast.AST) -> int:
    """Deterministic cyclomatic complexity estimate for an AST node."""
    comp = 1

    class _CompVisitor(ast.NodeVisitor):
        def visit_If(self, n: ast.If) -> None:
            nonlocal comp
            comp += 1
            self.generic_visit(n)

        def visit_For(self, n: ast.For) -> None:
            nonlocal comp
            comp += 1
            self.generic_visit(n)

        def visit_AsyncFor(self, n: ast.AsyncFor) -> None:
            nonlocal comp
            comp += 1
            self.generic_visit(n)

        def visit_While(self, n: ast.While) -> None:
            nonlocal comp
            comp += 1
            self.generic_visit(n)

        def visit_ExceptHandler(self, n: ast.ExceptHandler) -> None:
            nonlocal comp
            comp += 1
            self.generic_visit(n)

        def visit_IfExp(self, n: ast.IfExp) -> None:
            nonlocal comp
            comp += 1
            self.generic_visit(n)

        def visit_BoolOp(self, n: ast.BoolOp) -> None:
            nonlocal comp
            comp += max(1, len(n.values) - 1)
            self.generic_visit(n)

        def visit_comprehension(self, n: ast.comprehension) -> None:
            nonlocal comp
            comp += len(n.ifs)
            self.generic_visit(n)

        def generic_visit(self, n: ast.AST) -> None:
            nonlocal comp
            if type(n).__name__ == "Match":
                cases = getattr(n, "cases", [])
                comp += max(0, len(cases) - 1)
            super().generic_visit(n)

    _CompVisitor().visit(node)
    return comp


@dataclass
class ModuleInfo:
    abs_path: Path
    posix_path: str
    rel_posix: str
    source: str = ""
    tree: Optional[ast.Module] = None
    syntax_error: Optional[Dict[str, Any]] = None
    # Exported symbol tables: symbol_name -> node_id
    exports: Dict[str, str] = field(default_factory=dict)
    # Class methods map: class_node_id -> { method_name: method_node_id }
    class_methods: Dict[str, Dict[str, str]] = field(default_factory=dict)
    # Class bases map: class_node_id -> [base_name]
    class_bases: Dict[str, List[str]] = field(default_factory=dict)
    # Class attribute inferred/annotated types: class_node_id -> { attr_name: type_name }
    class_attr_types: Dict[str, Dict[str, str]] = field(default_factory=dict)
    # Module-level variable inferred/annotated types: var_name -> type_name
    var_types: Dict[str, str] = field(default_factory=dict)
    # Function/method return type annotations: fn_node_id -> type_name
    func_return_types: Dict[str, str] = field(default_factory=dict)
    # Import bindings within module:
    # local_alias -> ("local_mod", target_posix) | ("local_sym", target_posix, orig_sym) | ("ext", pkg_name, full_name)
    import_bindings: Dict[str, Tuple[str, ...]] = field(default_factory=dict)
    # Module node ID
    module_node_id: str = ""


class FlowAnalyzer:
    def __init__(
        self,
        root_file: Path,
        follow_imports: bool = False,
        max_depth: int = 0,
        use_ignore_files: bool = True,
        project_root: Optional[Path] = None,
    ) -> None:
        self.root_path = root_file.resolve()
        self.root_posix = self.root_path.as_posix()
        self.is_dir_mode = self.root_path.is_dir()
        self.follow_imports = bool(follow_imports)
        self.max_depth = max_depth
        self.use_ignore_files = bool(use_ignore_files)

        self.search_roots: List[Path] = []
        if self.is_dir_mode:
            self.pkg_root = self.root_path
            self.project_base = project_root.resolve() if project_root is not None else self.root_path
            for cand in (self.project_base, self.root_path):
                if cand not in self.search_roots:
                    self.search_roots.append(cand)
        else:
            self.pkg_root = self._discover_package_root(self.root_path)
            is_pkg = (self.pkg_root / "__init__.py").is_file()
            if project_root is not None:
                self.project_base = project_root.resolve()
            else:
                self.project_base = self.pkg_root.parent if is_pkg else self.root_path.parent
            for cand in (
                self.project_base,
                self.pkg_root.parent if is_pkg else None,
                self.pkg_root,
                self.root_path.parent,
            ):
                if cand is not None and cand not in self.search_roots:
                    self.search_roots.append(cand)

        self.ignore_matcher = IgnoreMatcher(
            project_base=self.project_base,
            use_ignore_files=self.use_ignore_files,
        )

        self.diagnostics: List[Dict[str, Any]] = []
        self.modules: Dict[str, ModuleInfo] = {}  # posix_path -> ModuleInfo
        self.module_order: List[str] = []

        self.used_ids: Set[str] = set()
        self._step_counters: Dict[Tuple[str, str], int] = {}
        self.boundary_nodes: Dict[str, Dict[str, Any]] = {}
        self.top_nodes: List[Dict[str, Any]] = []
        self.node_by_id: Dict[str, Dict[str, Any]] = {}

        # Raw edges before final validation/dedup/truncation
        self.raw_edges: List[Dict[str, Any]] = []

        # Track per-module call sites & state references for cross-link resolution
        # list of (source_node_id, module_posix, class_id_or_None, call_name, line, file_posix, var_types)
        self.pending_calls: List[Tuple[str, str, Optional[str], str, int, str, Dict[str, str]]] = []
        # list of (class_id, module_posix, base_name, line, file_posix)
        self.pending_bases: List[Tuple[str, str, str, int, str]] = []
        # Track calls already matched to external library/IO boundaries: (consumer_id, dotted_call)
        self.known_external_calls: Set[Tuple[str, str]] = set()

        # State tracking per class (or module-global)
        # (scope_key, attr) -> list of (writer_node_id, line, file_posix)
        self.state_writers: Dict[Tuple[str, str], List[Tuple[str, int, str]]] = {}
        # (scope_key, attr) -> list of (reader_node_id, line, file_posix)
        self.state_readers: Dict[Tuple[str, str], List[Tuple[str, int, str]]] = {}

    @staticmethod
    def _discover_package_root(target: Path) -> Path:
        cur = target.parent
        pkg = cur
        while (cur / "__init__.py").is_file():
            pkg = cur
            parent = cur.parent
            if parent == cur:
                break
            cur = parent
        return pkg

    def _to_rel_posix(self, path: Path) -> str:
        resolved = path.resolve()
        try:
            rel = resolved.relative_to(self.project_base)
            return rel.as_posix()
        except ValueError:
            try:
                rel = resolved.relative_to(self.root_path.parent)
                return rel.as_posix()
            except ValueError:
                return resolved.name

    def _alloc_id(self, candidate: str) -> str:
        if candidate not in self.used_ids:
            self.used_ids.add(candidate)
            return candidate
        idx = 2
        while f"{candidate}#{idx}" in self.used_ids:
            idx += 1
        final = f"{candidate}#{idx}"
        self.used_ids.add(final)
        return final

    def _alloc_step_id(self, parent_id: str, subkind: str) -> Tuple[str, int]:
        key = (parent_id, subkind)
        ord_idx = self._step_counters.get(key, 0) + 1
        self._step_counters[key] = ord_idx
        return self._alloc_id(f"step:{parent_id}:{subkind}:{ord_idx}"), ord_idx

    def _add_diagnostic(
        self,
        severity: str,
        code: str,
        message: str,
        file_posix: str,
        line: Optional[int] = None,
        col: Optional[int] = None,
    ) -> None:
        self.diagnostics.append(
            {
                "severity": severity,
                "code": code,
                "message": message,
                "file": file_posix,
                "line": line,
                "col": col,
            }
        )

    def _resolve_local_module(
        self,
        current_file: Path,
        module_name: Optional[str],
        level: int,
    ) -> Optional[Path]:
        """Resolve an import statement to a local .py file if one exists."""
        if level > 0:
            base_dir = current_file.parent
            for _ in range(level - 1):
                if base_dir.parent == base_dir:
                    return None
                base_dir = base_dir.parent
            parts = module_name.split(".") if module_name else []
            candidate_base = base_dir.joinpath(*parts) if parts else base_dir
            py_file = candidate_base.with_suffix(".py") if parts else None
            if py_file is not None and py_file.is_file():
                return py_file.resolve()
            init_file = candidate_base / "__init__.py"
            if init_file.is_file():
                return init_file.resolve()
            return None

        if not module_name:
            return None
        parts = module_name.split(".")
        for root in self.search_roots:
            candidate_base = root.joinpath(*parts)
            py_file = candidate_base.with_suffix(".py")
            if py_file.is_file():
                return py_file.resolve()
            init_file = candidate_base / "__init__.py"
            if init_file.is_file():
                return init_file.resolve()
        return None

    def _looks_local_import(self, current_file: Path, module_name: Optional[str], level: int) -> bool:
        if level > 0:
            return True
        if not module_name:
            return False
        top = module_name.split(".")[0]
        if top in _STDLIB_MODULES:
            return False
        # Heuristic: if any sibling/package folder or prefix exists locally, treat unresolved submodule as local
        for root in self.search_roots:
            if (root / f"{top}.py").exists() or (root / top).is_dir():
                return True
        return False

    def _discover_directory_python_files(self) -> List[Path]:
        """Recursively discover all non-ignored .py files under self.root_path."""
        always_skip = {".git", "__pycache__", "node_modules"}
        default_skip = always_skip | {"dist", ".venv", "venv", "build", "test_repos", "previews"}
        skip_set = default_skip if self.use_ignore_files else always_skip
        discovered: List[Path] = []
        for dirpath, dirnames, filenames in os.walk(self.root_path, topdown=True):
            cur_dir = Path(dirpath)
            # Prune ignored directories early so .venv / node_modules / build are never descended into
            kept_dirs: List[str] = []
            for dname in sorted(dirnames):
                if dname in skip_set:
                    continue
                d_path = cur_dir / dname
                if not self.ignore_matcher.is_ignored(d_path, is_dir=True):
                    kept_dirs.append(dname)
            dirnames[:] = kept_dirs

            for fname in sorted(filenames):
                if not fname.endswith(".py"):
                    continue
                f_path = cur_dir / fname
                if not self.ignore_matcher.is_ignored(f_path, is_dir=False):
                    discovered.append(f_path.resolve())
        return discovered

    def _load_and_discover_modules(self) -> None:
        if self.is_dir_mode:
            initial_files = self._discover_directory_python_files()
        else:
            # Explicit --file target is always analyzed even if matched by .gitignore
            initial_files = [self.root_path]

        queue: deque[Path] = deque(initial_files)
        visited: Set[str] = set()

        while queue:
            cur_path = queue.popleft().resolve()
            cur_posix = cur_path.as_posix()
            if cur_posix in visited:
                continue
            visited.add(cur_posix)

            rel_posix = self._to_rel_posix(cur_path)
            mod_info = ModuleInfo(
                abs_path=cur_path,
                posix_path=cur_posix,
                rel_posix=rel_posix,
            )

            try:
                source = cur_path.read_text(encoding="utf-8-sig", errors="replace")
            except OSError as exc:
                self._add_diagnostic(
                    "error",
                    "READ_ERROR",
                    f"Failed to read file: {exc}",
                    cur_posix,
                    1,
                    0,
                )
                self.modules[cur_posix] = mod_info
                self.module_order.append(cur_posix)
                continue

            mod_info.source = source
            try:
                tree = ast.parse(source, filename=cur_posix)
                mod_info.tree = tree
            except SyntaxError as exc:
                err_line = int(exc.lineno or 1)
                err_col = int(exc.offset or 0)
                mod_info.syntax_error = {
                    "message": exc.msg or str(exc),
                    "line": err_line,
                    "col": err_col,
                }
                self._add_diagnostic(
                    "error",
                    "SYNTAX_ERROR",
                    f"SyntaxError: {exc.msg or str(exc)}",
                    cur_posix,
                    err_line,
                    err_col,
                )

            self.modules[cur_posix] = mod_info
            self.module_order.append(cur_posix)

            if mod_info.tree is not None:
                self._scan_imports_in_module(mod_info, queue, visited)

    def _can_follow_local_file(self, path: Path) -> bool:
        """Return True if a resolved local import target is allowed by ignore rules."""
        return not self.ignore_matcher.is_ignored(path, is_dir=False)

    def _scan_imports_in_module(
        self,
        mod_info: ModuleInfo,
        queue: deque[Path],
        visited: Set[str],
    ) -> None:
        assert mod_info.tree is not None
        resolve_local = self.follow_imports or self.is_dir_mode
        for node in ast.walk(mod_info.tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    binding_key = alias.asname or alias.name
                    target_path = (
                        self._resolve_local_module(mod_info.abs_path, alias.name, 0)
                        if resolve_local
                        else None
                    )
                    if target_path is not None and self._can_follow_local_file(target_path):
                        t_posix = target_path.as_posix()
                        mod_info.import_bindings[binding_key] = ("local_mod", t_posix)
                        if t_posix not in visited:
                            queue.append(target_path)
                    elif target_path is not None:
                        # Explicitly ignored local import: treat as external without warning
                        pkg = alias.name.split(".")[0]
                        mod_info.import_bindings[binding_key] = ("ext", pkg, alias.name)
                    else:
                        if resolve_local and self._looks_local_import(mod_info.abs_path, alias.name, 0):
                            line, _, col = _node_span(node)
                            self._add_diagnostic(
                                "warning",
                                "UNRESOLVED_IMPORT",
                                f"Could not resolve local import '{alias.name}'",
                                mod_info.posix_path,
                                line,
                                col,
                            )
                        pkg = alias.name.split(".")[0]
                        mod_info.import_bindings[binding_key] = ("ext", pkg, alias.name)

            elif isinstance(node, ast.ImportFrom):
                lvl = int(node.level or 0)
                mod_name = node.module
                target_path = (
                    self._resolve_local_module(mod_info.abs_path, mod_name, lvl)
                    if resolve_local
                    else None
                )
                if target_path is not None and not self._can_follow_local_file(target_path):
                    target_path = None

                if resolve_local:
                    resolved_any_alias = False
                    need_target_module = False
                    for alias in node.names:
                        if alias.name == "*":
                            need_target_module = True
                            continue
                        local_name = alias.asname or alias.name
                        sub_mod_name = f"{mod_name}.{alias.name}" if mod_name else alias.name
                        sub_target = (
                            self._resolve_local_module(mod_info.abs_path, sub_mod_name, lvl)
                            if (target_path is None or target_path.name == "__init__.py")
                            else None
                        )
                        if sub_target is not None and self._can_follow_local_file(sub_target):
                            s_posix = sub_target.as_posix()
                            mod_info.import_bindings[local_name] = ("local_mod", s_posix)
                            if s_posix not in visited:
                                queue.append(sub_target)
                            resolved_any_alias = True
                        elif target_path is not None:
                            mod_info.import_bindings[local_name] = ("local_sym", target_path.as_posix(), alias.name)
                            need_target_module = True
                            resolved_any_alias = True

                    if target_path is not None:
                        t_posix = target_path.as_posix()
                        is_nonempty_init = (
                            target_path.name == "__init__.py"
                            and target_path.exists()
                            and target_path.stat().st_size > 0
                        )
                        if (target_path.name != "__init__.py" or need_target_module or is_nonempty_init) and t_posix not in visited:
                            queue.append(target_path)

                    if not resolved_any_alias and target_path is None:
                        # Check if it was skipped due to ignore rules before warning
                        raw_target = self._resolve_local_module(mod_info.abs_path, mod_name, lvl)
                        was_ignored = raw_target is not None and not self._can_follow_local_file(raw_target)
                        if not was_ignored and self._looks_local_import(mod_info.abs_path, mod_name, lvl):
                            line, _, col = _node_span(node)
                            dots = "." * lvl
                            self._add_diagnostic(
                                "warning",
                                "UNRESOLVED_IMPORT",
                                f"Could not resolve local import '{dots}{mod_name or ''}'",
                                mod_info.posix_path,
                                line,
                                col,
                            )
                        pkg = (mod_name or "").split(".")[0] if mod_name else "local"
                        for alias in node.names:
                            local_name = alias.asname or alias.name
                            full_ref = f"{mod_name}.{alias.name}" if mod_name else alias.name
                            mod_info.import_bindings[local_name] = ("ext", pkg, full_ref)
                else:
                    pkg = (mod_name or "").split(".")[0] if mod_name else "local"
                    for alias in node.names:
                        local_name = alias.asname or alias.name
                        full_ref = f"{mod_name}.{alias.name}" if mod_name else alias.name
                        mod_info.import_bindings[local_name] = ("ext", pkg, full_ref)

    def _ensure_library_node(
        self,
        pkg_name: str,
        file_posix: str,
        line: int,
        end_line: int,
        col: int,
    ) -> str:
        node_id = f"lib:{_slugify(pkg_name)}"
        if node_id not in self.boundary_nodes:
            node_id = self._alloc_id(node_id)
            subkind = "stdlib" if pkg_name in _STDLIB_MODULES else "third_party"
            node = self._make_node(
                node_id=node_id,
                parent_id=None,
                kind="library",
                subkind=subkind,
                label=pkg_name,
                qualified_name=pkg_name,
                file_posix=file_posix,
                line=max(1, line),
                end_line=max(max(1, line), end_line),
                col=max(0, col),
                depth=0,
                docstring=f"External {subkind} library '{pkg_name}'",
                signature="",
            )
            self.boundary_nodes[node_id] = node
            self.node_by_id[node_id] = node
        return node_id

    def _ensure_boundary_io_node(
        self,
        kind: str,
        subkind: str,
        label: str,
        file_posix: str,
        line: int,
        end_line: int,
        col: int,
        detail: str = "",
    ) -> str:
        prefix = "in" if kind == "ext_input" else "out"
        canonical_key = f"{prefix}:{subkind}:{_slugify(label)}"
        if canonical_key not in self.boundary_nodes:
            alloc_id = self._alloc_id(canonical_key)
            node = self._make_node(
                node_id=alloc_id,
                parent_id=None,
                kind=kind,
                subkind=subkind,
                label=label,
                qualified_name=label,
                file_posix=file_posix,
                line=max(1, line),
                end_line=max(max(1, line), end_line),
                col=max(0, col),
                depth=0,
                docstring=detail or f"External {kind} ({subkind}): {label}",
                signature="",
            )
            self.boundary_nodes[canonical_key] = node
            self.node_by_id[alloc_id] = node
            return alloc_id
        return self.boundary_nodes[canonical_key]["id"]

    @staticmethod
    def _make_node(
        node_id: str,
        parent_id: Optional[str],
        kind: str,
        subkind: Optional[str],
        label: str,
        qualified_name: str,
        file_posix: str,
        line: int,
        end_line: int,
        col: int,
        depth: int,
        docstring: str = "",
        signature: str = "",
        inputs: Optional[List[Dict[str, Any]]] = None,
        outputs: Optional[List[Dict[str, Any]]] = None,
        state_reads: Optional[List[str]] = None,
        state_writes: Optional[List[str]] = None,
        calls: Optional[List[str]] = None,
        unresolved_calls: Optional[List[str]] = None,
        complexity: int = 1,
    ) -> Dict[str, Any]:
        safe_line = max(1, int(line))
        safe_end = max(safe_line, int(end_line))
        return {
            "id": node_id,
            "parentId": parent_id,
            "kind": kind,
            "subkind": subkind,
            "label": label,
            "qualifiedName": qualified_name,
            "file": file_posix,
            "line": safe_line,
            "endLine": safe_end,
            "col": max(0, int(col)),
            "depth": depth,
            "importance": 0.5,
            "docstring": docstring,
            "signature": signature,
            "inputs": inputs if inputs is not None else [],
            "outputs": outputs if outputs is not None else [],
            "stateReads": state_reads if state_reads is not None else [],
            "stateWrites": state_writes if state_writes is not None else [],
            "calls": calls if calls is not None else [],
            "unresolvedCalls": unresolved_calls if unresolved_calls is not None else [],
            "metrics": {
                "loc": safe_end - safe_line + 1,
                "complexity": max(1, int(complexity)),
                "inDegree": 0,
                "outDegree": 0,
                "externalInDegree": 0,
                "externalOutDegree": 0,
            },
            "children": [],
        }

    def _add_edge(
        self,
        source: str,
        target: str,
        kind: str,
        label: str,
        is_feedback: bool = False,
        metadata: Optional[Dict[str, Any]] = None,
        weight: int = 1,
    ) -> None:
        self.raw_edges.append(
            {
                "source": source,
                "target": target,
                "kind": kind,
                "label": label,
                "is_feedback": bool(is_feedback),
                "weight": max(1, int(weight)),
                "metadata": metadata or {},
            }
        )

    def _detect_io_in_expr(
        self,
        expr_node: ast.AST,
        consumer_id: str,
        mod_info: ModuleInfo,
    ) -> bool:
        """Inspect expressions for ext_input / ext_output boundaries and library calls.
        Returns True if any boundary I/O was detected.
        """
        found_io = False

        class _IOVisitor(ast.NodeVisitor):
            def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
                return

            def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
                return

            def visit_ClassDef(self, node: ast.ClassDef) -> None:
                return

            def visit_Attribute(self, node: ast.Attribute) -> None:
                nonlocal found_io
                chain = _extract_attr_chain(node)
                if chain in ("sys.argv", "os.environ"):
                    line, end_line, col = _node_span(node)
                    sub = "cli_arg" if chain == "sys.argv" else "env_var"
                    lbl = "CLI argv" if chain == "sys.argv" else "Environment"
                    in_id = outer._ensure_boundary_io_node(
                        "ext_input", sub, lbl, mod_info.posix_path, line, end_line, col, chain
                    )
                    outer._add_edge(
                        in_id,
                        consumer_id,
                        "call_flow",
                        chain,
                        metadata={"line": line, "file": mod_info.posix_path, "boundary": sub},
                    )
                    found_io = True
                self.generic_visit(node)

            def visit_Call(self, node: ast.Call) -> None:
                nonlocal found_io
                dotted = _call_dotted_name(node.func)
                line, end_line, col = _node_span(node)
                # Resolve via import bindings if available (longest dotted prefix match)
                match = outer._lookup_import_binding(mod_info, dotted)
                resolved_ext = dotted
                if match is not None and match[1][0] == "ext":
                    prefix, binding, rest = match
                    pkg_name = binding[1]
                    full_ref = binding[2]
                    resolved_ext = ".".join([full_ref, *rest]) if rest else full_ref
                    lib_id = outer._ensure_library_node(
                        pkg_name, mod_info.posix_path, line, end_line, col
                    )
                    outer._add_edge(
                        lib_id,
                        consumer_id,
                        "library_feed",
                        dotted,
                        metadata={"line": line, "file": mod_info.posix_path, "symbol": resolved_ext},
                    )
                    outer.known_external_calls.add((consumer_id, dotted))

                io_match = outer._classify_io_call(node, dotted, resolved_ext)
                if io_match is not None:
                    b_kind, b_subkind, b_label, edge_label = io_match
                    b_id = outer._ensure_boundary_io_node(
                        b_kind, b_subkind, b_label, mod_info.posix_path, line, end_line, col, edge_label
                    )
                    if b_kind == "ext_input":
                        outer._add_edge(
                            b_id,
                            consumer_id,
                            "call_flow",
                            edge_label,
                            metadata={"line": line, "file": mod_info.posix_path, "boundary": b_subkind},
                        )
                    else:
                        outer._add_edge(
                            consumer_id,
                            b_id,
                            "io_sink",
                            edge_label,
                            metadata={"line": line, "file": mod_info.posix_path, "boundary": b_subkind},
                        )
                    outer.known_external_calls.add((consumer_id, dotted))
                    found_io = True

                self.generic_visit(node)

        outer = self
        _IOVisitor().visit(expr_node)
        return found_io

    def _classify_io_call(
        self,
        call: ast.Call,
        dotted: str,
        resolved_ext: str,
    ) -> Optional[Tuple[str, str, str, str]]:
        """Return (kind, subkind, boundary_label, edge_label) or None."""
        lower = resolved_ext.lower()
        tail = dotted.split(".")[-1].lower() if dotted else ""

        # CLI args
        if "argparse" in lower and tail in ("argumentparser", "parse_args", "parse_known_args"):
            return ("ext_input", "cli_arg", "CLI Args (argparse)", dotted)
        # Env vars
        if lower in ("os.getenv", "os.environ.get"):
            arg_lbl = _short_expr(call.args[0], 24) if call.args else "env"
            return ("ext_input", "env_var", f"Env ({arg_lbl})", dotted)
        # Stdin
        if dotted == "input":
            return ("ext_input", "stdin", "Stdin (input)", "input()")
        # File open()
        if dotted == "open" or tail == "open":
            mode = "r"
            if len(call.args) >= 2 and isinstance(call.args[1], ast.Constant) and isinstance(call.args[1].value, str):
                mode = call.args[1].value
            for kw in call.keywords:
                if kw.arg == "mode" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):
                    mode = kw.value.value
            target_arg = _short_expr(call.args[0], 24) if call.args else "file"
            if any(m in mode for m in ("w", "a", "x", "+")) and mode not in _READ_MODES:
                return ("ext_output", "file_write", f"File Write ({target_arg})", f"open(..., {mode!r})")
            return ("ext_input", "file_read", f"File Read ({target_arg})", f"open(..., {mode!r})")
        # Pathlib file read / write
        if tail in ("read_text", "read_bytes"):
            return ("ext_input", "file_read", "File Read (Path)", dotted)
        if tail in ("write_text", "write_bytes"):
            return ("ext_output", "file_write", "File Write (Path)", dotted)
        # CSV / JSON / Pandas / YAML / TOML / ConfigParser
        if lower in ("csv.reader", "csv.dictreader") or tail in ("reader", "dictreader") and "csv" in lower:
            return ("ext_input", "file_read", "CSV Input", dotted)
        if lower in ("csv.writer", "csv.dictwriter") or tail in ("writer", "dictwriter") and "csv" in lower:
            return ("ext_output", "file_write", "CSV Output", dotted)
        if lower in ("json.load", "tomllib.load", "yaml.safe_load", "yaml.load"):
            return ("ext_input", "file_read", f"{dotted.split('.')[0].upper()} Input", dotted)
        if lower in ("json.dump", "yaml.safe_dump", "yaml.dump"):
            return ("ext_output", "file_write", f"{dotted.split('.')[0].upper()} Output", dotted)
        if tail.startswith("read_") and any(x in lower for x in ("pandas", "pd.", "read_csv", "read_json", "read_parquet", "read_excel")):
            return ("ext_input", "file_read", f"Tabular Read ({tail})", dotted)
        if tail in ("to_csv", "to_json", "to_parquet", "to_excel"):
            return ("ext_output", "file_write", f"Export ({tail})", dotted)
        if tail == "to_sql":
            return ("ext_output", "db_write", "SQLite / DB Write", dotted)
        if tail == "read_sql":
            return ("ext_input", "db_read", "SQLite / DB Read", dotted)
        # SQLite / DB operations
        if "sqlite3.connect" in lower or tail == "connect" and "sqlite" in lower:
            db_arg = _short_expr(call.args[0], 24) if call.args else "SQLite"
            return ("ext_input", "db_read", f"DB Connection ({db_arg})", dotted)
        if tail in ("execute", "executemany", "executescript"):
            sql_text = ""
            if call.args and isinstance(call.args[0], ast.Constant) and isinstance(call.args[0].value, str):
                sql_text = call.args[0].value.strip().upper()
            if sql_text.startswith("SELECT") or sql_text.startswith("PRAGMA") or sql_text.startswith("WITH"):
                return ("ext_input", "db_read", "SQL Query (SELECT)", dotted)
            if any(sql_text.startswith(op) for op in ("INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "REPLACE")):
                op = sql_text.split()[0]
                return ("ext_output", "db_write", f"SQL Write ({op})", dotted)
        if tail in ("fetchone", "fetchall", "fetchmany"):
            return ("ext_input", "db_read", "SQL Fetch Rows", dotted)
        if tail == "commit":
            return ("ext_output", "db_write", "DB Commit", dotted)
        # Plots
        if tail in ("savefig", "show") and any(p in lower for p in ("plt", "matplotlib", "fig", "pyplot")):
            return ("ext_output", "plot_out", f"Plot ({tail})", dotted)
        # Console / Logging outputs
        if dotted == "print" or lower == "sys.stdout.write":
            return ("ext_output", "console_out", "Console Output", dotted)
        if ("logging" in lower or root_looks_like_logger(dotted)) and tail in (
            "info", "warning", "warn", "error", "critical", "exception", "debug"
        ):
            return ("ext_output", "console_out", "Logger Output", dotted)

        return None

    def _collect_calls_in_expr(self, expr_node: ast.AST) -> List[Tuple[str, int]]:
        """Return list of (call_dotted_name, line) excluding nested defs/classes."""
        found: List[Tuple[str, int]] = []

        class _CallFinder(ast.NodeVisitor):
            def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
                return

            def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
                return

            def visit_ClassDef(self, node: ast.ClassDef) -> None:
                return

            def visit_Call(self, node: ast.Call) -> None:
                name = _call_dotted_name(node.func)
                if name:
                    line, _, _ = _node_span(node)
                    found.append((name, line))
                self.generic_visit(node)

        _CallFinder().visit(expr_node)
        return found

    def _is_nontrivial_call_name(self, name: str, mod_info: ModuleInfo) -> bool:
        if not name:
            return False
        root_sym = name.split(".")[0]
        if root_sym in mod_info.import_bindings:
            return True
        if name in _TRIVIAL_BUILTINS:
            return False
        # Attribute calls on literals/simple containers like [].append() vs self.x() / obj.method()
        if "." in name:
            return True
        # Local or unknown function/class call
        return True

    def _stmt_is_pure_compute(self, stmt: ast.stmt, mod_info: ModuleInfo) -> bool:
        """True if statement can be coalesced into a compute_group."""
        if _is_docstring_stmt(stmt):
            return False
        control_types = (
            ast.If, ast.For, ast.AsyncFor, ast.While, ast.Try, ast.With, ast.AsyncWith,
            ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef,
            ast.Return, ast.Yield, ast.Raise, ast.Import, ast.ImportFrom,
        )
        if isinstance(stmt, control_types):
            return False
        tname = type(stmt).__name__
        if tname in ("Match", "TryStar"):
            return False

        # Check for self.* / cls.* mutations
        _, writes = _collect_self_reads_writes(stmt)
        if writes:
            return False

        # Check for non-trivial calls or yield/yield-from expressions
        for sub in ast.walk(stmt):
            if isinstance(sub, (ast.Yield, ast.YieldFrom)):
                return False
            if isinstance(sub, ast.Call):
                cname = _call_dotted_name(sub.func)
                if self._is_nontrivial_call_name(cname, mod_info):
                    return False
                if self._classify_io_call(sub, cname, cname) is not None:
                    return False
            if isinstance(sub, ast.Attribute):
                chain = _extract_attr_chain(sub)
                if chain in ("sys.argv", "os.environ"):
                    return False

        return isinstance(stmt, (ast.Assign, ast.AugAssign, ast.AnnAssign, ast.Expr, ast.Delete, ast.Assert, ast.Pass))

    def _analyze_all_modules(self) -> None:
        for posix_path in self.module_order:
            mod_info = self.modules[posix_path]
            self._build_module_tree(mod_info)

        # Resolve cross-module & intra-module call_flow, inheritance, library_feed, and state_feedback
        self._resolve_call_edges()
        self._propagate_unresolved_calls()
        self._resolve_base_edges()
        self._emit_state_feedback_edges()
        self._mark_recursive_feedback_edges()
        self._wrap_modules_in_folders()

    def _build_module_tree(self, mod_info: ModuleInfo) -> None:
        mod_id = self._alloc_id(f"mod:{mod_info.rel_posix}")
        mod_info.module_node_id = mod_id
        line_count = max(1, len(mod_info.source.splitlines()) or 1)
        docstring = ast.get_docstring(mod_info.tree) if mod_info.tree is not None else ""
        if mod_info.syntax_error is not None:
            docstring = f"SyntaxError at line {mod_info.syntax_error['line']}: {mod_info.syntax_error['message']}"

        mod_node = self._make_node(
            node_id=mod_id,
            parent_id=None,
            kind="module",
            subkind=None,
            label=mod_info.abs_path.name,
            qualified_name=mod_info.rel_posix,
            file_posix=mod_info.posix_path,
            line=1,
            end_line=line_count,
            col=0,
            depth=0,
            docstring=docstring or "",
            signature="",
            complexity=_compute_complexity(mod_info.tree) if mod_info.tree else 1,
        )
        self.top_nodes.append(mod_node)
        self.node_by_id[mod_id] = mod_node

        if mod_info.tree is None:
            return

        # Emit library boundary nodes for external imports at module level
        for stmt in mod_info.tree.body:
            if isinstance(stmt, ast.Import):
                s_line, s_end, s_col = _node_span(stmt)
                for alias in stmt.names:
                    binding_key = alias.asname or alias.name
                    binding = mod_info.import_bindings.get(binding_key)
                    if binding and binding[0] == "ext":
                        lib_id = self._ensure_library_node(
                            binding[1], mod_info.posix_path, s_line, s_end, s_col
                        )
                        self._add_edge(
                            lib_id,
                            mod_id,
                            "library_feed",
                            f"import {alias.name}",
                            metadata={"line": s_line, "file": mod_info.posix_path, "symbol": alias.name},
                        )
            elif isinstance(stmt, ast.ImportFrom):
                s_line, s_end, s_col = _node_span(stmt)
                seen_pkgs: Set[str] = set()
                for alias in stmt.names:
                    local_name = alias.asname or alias.name
                    binding = mod_info.import_bindings.get(local_name)
                    if binding and binding[0] == "ext" and binding[1] not in seen_pkgs:
                        seen_pkgs.add(binding[1])
                        lib_id = self._ensure_library_node(
                            binding[1], mod_info.posix_path, s_line, s_end, s_col
                        )
                        self._add_edge(
                            lib_id,
                            mod_id,
                            "library_feed",
                            f"from {stmt.module or ''} import {alias.name}",
                            metadata={"line": s_line, "file": mod_info.posix_path, "symbol": binding[2]},
                        )

        # Traverse module body (depth 1)
        children = self._extract_block_statements(
            stmts=mod_info.tree.body,
            parent_id=mod_id,
            parent_depth=0,
            mod_info=mod_info,
            qual_prefix="",
            class_id=None,
            scope_key=f"mod:{mod_info.posix_path}",
            is_module_top=True,
            var_types=mod_info.var_types,
        )
        mod_node["children"] = children
        self._aggregate_container_metadata(mod_node)

    def _extract_class(
        self,
        cls_stmt: ast.ClassDef,
        parent_id: str,
        parent_depth: int,
        mod_info: ModuleInfo,
        qual_prefix: str,
    ) -> Dict[str, Any]:
        line, end_line, col = _node_span(cls_stmt)
        qual_name = f"{qual_prefix}.{cls_stmt.name}" if qual_prefix else cls_stmt.name
        cls_id = self._alloc_id(f"cls:{mod_info.rel_posix}:{qual_name}")
        if not qual_prefix:
            mod_info.exports[cls_stmt.name] = cls_id
        mod_info.class_methods[cls_id] = {}
        mod_info.class_attr_types.setdefault(cls_id, {})

        base_names = [_short_expr(b, 48) for b in cls_stmt.bases]
        mod_info.class_bases[cls_id] = base_names
        for b in cls_stmt.bases:
            b_name = _call_dotted_name(b) or _short_expr(b, 48)
            if b_name:
                self.pending_bases.append((cls_id, mod_info.posix_path, b_name, line, mod_info.posix_path))

        sig = f"({', '.join(base_names)})" if base_names else ""
        cls_node = self._make_node(
            node_id=cls_id,
            parent_id=parent_id,
            kind="class",
            subkind=None,
            label=cls_stmt.name,
            qualified_name=qual_name,
            file_posix=mod_info.posix_path,
            line=line,
            end_line=end_line,
            col=col,
            depth=parent_depth + 1,
            docstring=ast.get_docstring(cls_stmt) or "",
            signature=sig,
            complexity=_compute_complexity(cls_stmt),
        )
        self.node_by_id[cls_id] = cls_node

        children = self._extract_block_statements(
            stmts=cls_stmt.body,
            parent_id=cls_id,
            parent_depth=parent_depth + 1,
            mod_info=mod_info,
            qual_prefix=qual_name,
            class_id=cls_id,
            scope_key=cls_id,
            is_module_top=False,
            is_class_body=True,
            var_types={},
        )
        cls_node["children"] = children
        self._aggregate_container_metadata(cls_node)
        return cls_node

    def _extract_function(
        self,
        fn_stmt: ast.FunctionDef | ast.AsyncFunctionDef,
        parent_id: str,
        parent_depth: int,
        mod_info: ModuleInfo,
        qual_prefix: str,
        class_id: Optional[str],
        scope_key: str,
        is_method: bool,
    ) -> Dict[str, Any]:
        line, end_line, col = _node_span(fn_stmt)
        qual_name = f"{qual_prefix}.{fn_stmt.name}" if qual_prefix else fn_stmt.name
        fn_id = self._alloc_id(f"fn:{mod_info.rel_posix}:{qual_name}")

        if not qual_prefix:
            mod_info.exports[fn_stmt.name] = fn_id
        if is_method and class_id is not None:
            mod_info.class_methods.setdefault(class_id, {}).setdefault(fn_stmt.name, fn_id)

        ret_type = _extract_type_name(fn_stmt.returns)
        if ret_type:
            mod_info.func_return_types[fn_id] = ret_type

        kind = "method" if is_method else "function"
        subkind: Optional[str] = None
        dec_names = [_call_dotted_name(d) for d in fn_stmt.decorator_list]
        if isinstance(fn_stmt, ast.AsyncFunctionDef):
            subkind = "async_function"
        elif any(d == "property" or d.endswith(".setter") for d in dec_names):
            subkind = "property"
        elif "classmethod" in dec_names:
            subkind = "classmethod"
        elif "staticmethod" in dec_names:
            subkind = "staticmethod"

        sig, inputs, outputs = _extract_func_signature_and_inputs(fn_stmt, is_method=is_method)
        fn_node = self._make_node(
            node_id=fn_id,
            parent_id=parent_id,
            kind=kind,
            subkind=subkind,
            label=fn_stmt.name,
            qualified_name=qual_name,
            file_posix=mod_info.posix_path,
            line=line,
            end_line=end_line,
            col=col,
            depth=parent_depth + 1,
            docstring=ast.get_docstring(fn_stmt) or "",
            signature=sig,
            inputs=inputs,
            outputs=outputs,
            complexity=_compute_complexity(fn_stmt),
        )
        self.node_by_id[fn_id] = fn_node

        # Seed scoped variable type map from module-level types + parameter annotations
        fn_var_types: Dict[str, str] = dict(mod_info.var_types)
        all_fn_args = list(fn_stmt.args.posonlyargs) + list(fn_stmt.args.args) + list(fn_stmt.args.kwonlyargs)
        if fn_stmt.args.vararg is not None:
            all_fn_args.append(fn_stmt.args.vararg)
        if fn_stmt.args.kwarg is not None:
            all_fn_args.append(fn_stmt.args.kwarg)
        for arg in all_fn_args:
            t_name = _extract_type_name(arg.annotation)
            if t_name:
                fn_var_types[arg.arg] = t_name

        children: List[Dict[str, Any]] = []
        if inputs:
            param_names = ", ".join(p["name"] for p in inputs)
            p_id, _ = self._alloc_step_id(fn_id, "params")
            p_node = self._make_node(
                node_id=p_id,
                parent_id=fn_id,
                kind="logic_step",
                subkind="params",
                label=f"params({param_names})" if len(param_names) <= 36 else f"params({len(inputs)} args)",
                qualified_name=f"{qual_name}.params",
                file_posix=mod_info.posix_path,
                line=line,
                end_line=line,
                col=col,
                depth=parent_depth + 2,
                inputs=inputs,
            )
            self.node_by_id[p_id] = p_node
            children.append(p_node)

        body_children = self._extract_block_statements(
            stmts=fn_stmt.body,
            parent_id=fn_id,
            parent_depth=parent_depth + 1,
            mod_info=mod_info,
            qual_prefix=qual_name,
            class_id=class_id,
            scope_key=scope_key,
            is_module_top=False,
            reader_owner_id=fn_id,
            var_types=fn_var_types,
        )
        if children and body_children:
            self._add_edge(
                children[0]["id"],
                body_children[0]["id"],
                "control_flow",
                "enter",
                metadata={"line": line, "file": mod_info.posix_path},
            )
        children.extend(body_children)
        fn_node["children"] = children
        self._aggregate_container_metadata(fn_node)
        return fn_node

    def _infer_expr_type(
        self,
        expr: Optional[ast.AST],
        var_types: Dict[str, str],
        mod_info: ModuleInfo,
        class_id: Optional[str],
    ) -> Optional[str]:
        if expr is None:
            return None
        if isinstance(expr, ast.Await):
            return self._infer_expr_type(expr.value, var_types, mod_info, class_id)
        if isinstance(expr, ast.Call):
            cname = _call_dotted_name(expr.func)
            return cname or None
        if isinstance(expr, ast.Name):
            return var_types.get(expr.id) or mod_info.var_types.get(expr.id)
        if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name):
            if expr.value.id in ("self", "cls") and class_id is not None:
                return mod_info.class_attr_types.get(class_id, {}).get(expr.attr)
        return None

    def _record_type_bindings_from_stmt(
        self,
        stmt: ast.stmt,
        var_types: Dict[str, str],
        mod_info: ModuleInfo,
        class_id: Optional[str],
        is_module_top: bool,
        is_class_body: bool,
    ) -> None:
        if isinstance(stmt, ast.AnnAssign):
            ann_type = _extract_type_name(stmt.annotation)
            inferred = ann_type or self._infer_expr_type(stmt.value, var_types, mod_info, class_id)
            if not inferred:
                return
            if isinstance(stmt.target, ast.Name):
                if is_class_body and class_id is not None:
                    mod_info.class_attr_types.setdefault(class_id, {})[stmt.target.id] = inferred
                else:
                    var_types[stmt.target.id] = inferred
                    if is_module_top:
                        mod_info.var_types[stmt.target.id] = inferred
            elif isinstance(stmt.target, ast.Attribute) and isinstance(stmt.target.value, ast.Name):
                if stmt.target.value.id in ("self", "cls") and class_id is not None:
                    mod_info.class_attr_types.setdefault(class_id, {})[stmt.target.attr] = inferred
        elif isinstance(stmt, ast.Assign):
            inferred = self._infer_expr_type(stmt.value, var_types, mod_info, class_id)
            if not inferred:
                return
            for tgt in stmt.targets:
                if isinstance(tgt, ast.Name):
                    if is_class_body and class_id is not None:
                        mod_info.class_attr_types.setdefault(class_id, {})[tgt.id] = inferred
                    else:
                        var_types[tgt.id] = inferred
                        if is_module_top:
                            mod_info.var_types[tgt.id] = inferred
                elif isinstance(tgt, ast.Attribute) and isinstance(tgt.value, ast.Name):
                    if tgt.value.id in ("self", "cls") and class_id is not None:
                        mod_info.class_attr_types.setdefault(class_id, {})[tgt.attr] = inferred
        elif isinstance(stmt, (ast.With, ast.AsyncWith)):
            for item in stmt.items:
                if item.optional_vars is not None and isinstance(item.optional_vars, ast.Name):
                    inferred = self._infer_expr_type(item.context_expr, var_types, mod_info, class_id)
                    if inferred:
                        var_types[item.optional_vars.id] = inferred
                        if is_module_top:
                            mod_info.var_types[item.optional_vars.id] = inferred

    def _extract_block_statements(
        self,
        stmts: List[ast.stmt],
        parent_id: str,
        parent_depth: int,
        mod_info: ModuleInfo,
        qual_prefix: str,
        class_id: Optional[str],
        scope_key: str,
        is_module_top: bool = False,
        is_class_body: bool = False,
        reader_owner_id: Optional[str] = None,
        var_types: Optional[Dict[str, str]] = None,
    ) -> List[Dict[str, Any]]:
        """Extract children nodes from a statement block, coalescing pure compute lines."""
        result_nodes: List[Dict[str, Any]] = []
        compute_buffer: List[ast.stmt] = []
        local_var_types: Dict[str, str] = var_types if var_types is not None else {}

        def flush_compute() -> None:
            nonlocal compute_buffer
            if not compute_buffer:
                return
            if is_class_body:
                meaningful = [s for s in compute_buffer if not isinstance(s, ast.Pass) and not _is_docstring_stmt(s)]
                compute_buffer = []
                if not meaningful:
                    return
                stmts_to_use = meaningful
            else:
                meaningful = [s for s in compute_buffer if not isinstance(s, ast.Pass) and not _is_docstring_stmt(s)]
                compute_buffer = []
                if not meaningful:
                    return
                stmts_to_use = meaningful

            first_line, _, first_col = _node_span(stmts_to_use[0])
            _, last_end, _ = _node_span(stmts_to_use[-1])
            step_id, ord_idx = self._alloc_step_id(parent_id, "compute_group")

            reads: Set[str] = set()
            writes: Set[str] = set()
            targets_preview: List[str] = []
            for st in stmts_to_use:
                r, w = _collect_self_reads_writes(st)
                reads |= r
                writes |= w
                if isinstance(st, ast.Assign):
                    for t in st.targets:
                        targets_preview.append(_short_expr(t, 20))
                elif isinstance(st, ast.AugAssign):
                    targets_preview.append(_short_expr(st.target, 20))
                elif isinstance(st, ast.AnnAssign):
                    targets_preview.append(_short_expr(st.target, 20))

            if targets_preview:
                preview = ", ".join(targets_preview[:3])
                if len(targets_preview) > 3:
                    preview += ", ..."
                lbl = f"compute: {preview}"
            else:
                lbl = f"compute ({len(stmts_to_use)} stmts)"

            c_node = self._make_node(
                node_id=step_id,
                parent_id=parent_id,
                kind="logic_step",
                subkind="compute_group",
                label=lbl,
                qualified_name=f"{qual_prefix}.compute#{ord_idx}" if qual_prefix else f"compute#{ord_idx}",
                file_posix=mod_info.posix_path,
                line=first_line,
                end_line=last_end,
                col=first_col,
                depth=parent_depth + 1,
                state_reads=sorted(reads),
                state_writes=sorted(writes),
            )
            self.node_by_id[step_id] = c_node
            result_nodes.append(c_node)
            self._record_state_refs(reads, writes, step_id, reader_owner_id or parent_id, scope_key, first_line, mod_info.posix_path)

        prev_flow_node: Optional[Dict[str, Any]] = None

        def append_flow_node(node: Dict[str, Any], connect_prev: bool = True) -> None:
            nonlocal prev_flow_node
            result_nodes.append(node)
            if connect_prev and prev_flow_node is not None and node["kind"] == "logic_step" and prev_flow_node["kind"] == "logic_step":
                self._add_edge(
                    prev_flow_node["id"],
                    node["id"],
                    "control_flow",
                    "next",
                    metadata={"line": node["line"], "file": mod_info.posix_path},
                )
            if node["kind"] == "logic_step":
                prev_flow_node = node

        def flush_and_append() -> None:
            before_len = len(result_nodes)
            flush_compute()
            if len(result_nodes) > before_len:
                c_node = result_nodes[-1]
                if prev_flow_node is not None and prev_flow_node["kind"] == "logic_step":
                    self._add_edge(
                        prev_flow_node["id"],
                        c_node["id"],
                        "control_flow",
                        "next",
                        metadata={"line": c_node["line"], "file": mod_info.posix_path},
                    )
                set_prev(c_node)

        def set_prev(n: Dict[str, Any]) -> None:
            nonlocal prev_flow_node
            prev_flow_node = n

        for stmt in stmts:
            if isinstance(stmt, (ast.Import, ast.ImportFrom)) or _is_docstring_stmt(stmt):
                continue

            # Record variable / attribute type bindings before processing calls on subsequent lines
            self._record_type_bindings_from_stmt(
                stmt, local_var_types, mod_info, class_id, is_module_top, is_class_body
            )

            if isinstance(stmt, ast.ClassDef):
                flush_and_append()
                cls_node = self._extract_class(
                    stmt, parent_id, parent_depth, mod_info, qual_prefix
                )
                result_nodes.append(cls_node)
                continue

            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                flush_and_append()
                fn_node = self._extract_function(
                    stmt,
                    parent_id,
                    parent_depth,
                    mod_info,
                    qual_prefix,
                    class_id=class_id,
                    scope_key=scope_key,
                    is_method=is_class_body,
                )
                result_nodes.append(fn_node)
                continue

            if self._stmt_is_pure_compute(stmt, mod_info):
                compute_buffer.append(stmt)
                continue

            flush_and_append()
            line, end_line, col = _node_span(stmt)
            tname = type(stmt).__name__
            vt_snap = dict(local_var_types)

            # Decision: If / Match
            if isinstance(stmt, ast.If) or tname == "Match":
                lbl = f"if {_short_expr(stmt.test)}" if isinstance(stmt, ast.If) else f"match {_short_expr(stmt.subject)}"
                d_id, d_ord = self._alloc_step_id(parent_id, "decision")
                reads, writes = _collect_self_reads_writes(stmt.test if isinstance(stmt, ast.If) else stmt.subject)
                test_calls = self._collect_calls_in_expr(stmt.test if isinstance(stmt, ast.If) else stmt.subject)
                d_node = self._make_node(
                    node_id=d_id,
                    parent_id=parent_id,
                    kind="logic_step",
                    subkind="decision",
                    label=lbl,
                    qualified_name=f"{qual_prefix}.decision#{d_ord}" if qual_prefix else f"decision#{d_ord}",
                    file_posix=mod_info.posix_path,
                    line=line,
                    end_line=end_line,
                    col=col,
                    depth=parent_depth + 1,
                    complexity=_compute_complexity(stmt),
                )
                self.node_by_id[d_id] = d_node
                self._detect_io_in_expr(stmt.test if isinstance(stmt, ast.If) else stmt.subject, d_id, mod_info)
                for cname, cline in test_calls:
                    self.pending_calls.append((d_id, mod_info.posix_path, class_id, cname, cline, mod_info.posix_path, vt_snap))
                self._record_state_refs(reads, writes, d_id, reader_owner_id or parent_id, scope_key, line, mod_info.posix_path)

                branch_children: List[Dict[str, Any]] = []
                if isinstance(stmt, ast.If):
                    then_nodes = self._extract_block_statements(
                        stmt.body, d_id, parent_depth + 1, mod_info, qual_prefix, class_id, scope_key, reader_owner_id=reader_owner_id, var_types=dict(local_var_types)
                    )
                    if then_nodes:
                        self._add_edge(d_id, then_nodes[0]["id"], "control_flow", "true", metadata={"line": then_nodes[0]["line"], "file": mod_info.posix_path, "branch": "then"})
                        branch_children.extend(then_nodes)
                    if stmt.orelse:
                        else_nodes = self._extract_block_statements(
                            stmt.orelse, d_id, parent_depth + 1, mod_info, qual_prefix, class_id, scope_key, reader_owner_id=reader_owner_id, var_types=dict(local_var_types)
                        )
                        if else_nodes:
                            self._add_edge(d_id, else_nodes[0]["id"], "control_flow", "false", metadata={"line": else_nodes[0]["line"], "file": mod_info.posix_path, "branch": "else"})
                            branch_children.extend(else_nodes)
                else:
                    for idx, case in enumerate(getattr(stmt, "cases", [])):
                        case_nodes = self._extract_block_statements(
                            case.body, d_id, parent_depth + 1, mod_info, qual_prefix, class_id, scope_key, reader_owner_id=reader_owner_id, var_types=dict(local_var_types)
                        )
                        if case_nodes:
                            pat_lbl = _short_expr(getattr(case, "pattern", None), 20) or f"case {idx + 1}"
                            self._add_edge(d_id, case_nodes[0]["id"], "control_flow", f"case {pat_lbl}", metadata={"line": case_nodes[0]["line"], "file": mod_info.posix_path, "branch": "case"})
                            branch_children.extend(case_nodes)

                d_node["children"] = branch_children
                self._aggregate_container_metadata(d_node, extra_reads=reads, extra_writes=writes, extra_calls=[c for c, _ in test_calls])
                append_flow_node(d_node)
                continue

            # Loop: For / AsyncFor / While
            if isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
                if isinstance(stmt, (ast.For, ast.AsyncFor)):
                    prefix = "async for" if isinstance(stmt, ast.AsyncFor) else "for"
                    lbl = f"{prefix} {_short_expr(stmt.target, 18)} in {_short_expr(stmt.iter, 22)}"
                    hdr_expr: ast.AST = stmt.iter
                else:
                    lbl = f"while {_short_expr(stmt.test, 32)}"
                    hdr_expr = stmt.test

                l_id, l_ord = self._alloc_step_id(parent_id, "loop")
                reads, writes = _collect_self_reads_writes(hdr_expr)
                hdr_calls = self._collect_calls_in_expr(hdr_expr)
                l_node = self._make_node(
                    node_id=l_id,
                    parent_id=parent_id,
                    kind="logic_step",
                    subkind="loop",
                    label=lbl,
                    qualified_name=f"{qual_prefix}.loop#{l_ord}" if qual_prefix else f"loop#{l_ord}",
                    file_posix=mod_info.posix_path,
                    line=line,
                    end_line=end_line,
                    col=col,
                    depth=parent_depth + 1,
                    complexity=_compute_complexity(stmt),
                )
                self.node_by_id[l_id] = l_node
                self._detect_io_in_expr(hdr_expr, l_id, mod_info)
                for cname, cline in hdr_calls:
                    self.pending_calls.append((l_id, mod_info.posix_path, class_id, cname, cline, mod_info.posix_path, vt_snap))
                self._record_state_refs(reads, writes, l_id, reader_owner_id or parent_id, scope_key, line, mod_info.posix_path)

                loop_children: List[Dict[str, Any]] = []
                body_nodes = self._extract_block_statements(
                    stmt.body, l_id, parent_depth + 1, mod_info, qual_prefix, class_id, scope_key, reader_owner_id=reader_owner_id, var_types=dict(local_var_types)
                )
                if body_nodes:
                    self._add_edge(l_id, body_nodes[0]["id"], "control_flow", "loop", metadata={"line": body_nodes[0]["line"], "file": mod_info.posix_path, "branch": "loop"})
                    loop_children.extend(body_nodes)
                if stmt.orelse:
                    else_nodes = self._extract_block_statements(
                        stmt.orelse, l_id, parent_depth + 1, mod_info, qual_prefix, class_id, scope_key, reader_owner_id=reader_owner_id, var_types=dict(local_var_types)
                    )
                    if else_nodes:
                        self._add_edge(l_id, else_nodes[0]["id"], "control_flow", "else", metadata={"line": else_nodes[0]["line"], "file": mod_info.posix_path, "branch": "else"})
                        loop_children.extend(else_nodes)

                l_node["children"] = loop_children
                self._aggregate_container_metadata(l_node, extra_reads=reads, extra_writes=writes, extra_calls=[c for c, _ in hdr_calls])
                append_flow_node(l_node)
                continue

            # Try / TryStar
            if isinstance(stmt, ast.Try) or tname == "TryStar":
                t_id, t_ord = self._alloc_step_id(parent_id, "try_block")
                t_node = self._make_node(
                    node_id=t_id,
                    parent_id=parent_id,
                    kind="logic_step",
                    subkind="try_block",
                    label="try / except",
                    qualified_name=f"{qual_prefix}.try#{t_ord}" if qual_prefix else f"try#{t_ord}",
                    file_posix=mod_info.posix_path,
                    line=line,
                    end_line=end_line,
                    col=col,
                    depth=parent_depth + 1,
                    complexity=_compute_complexity(stmt),
                )
                self.node_by_id[t_id] = t_node
                try_children: List[Dict[str, Any]] = []

                body_nodes = self._extract_block_statements(
                    stmt.body, t_id, parent_depth + 1, mod_info, qual_prefix, class_id, scope_key, reader_owner_id=reader_owner_id, var_types=dict(local_var_types)
                )
                if body_nodes:
                    self._add_edge(t_id, body_nodes[0]["id"], "control_flow", "try", metadata={"line": body_nodes[0]["line"], "file": mod_info.posix_path, "branch": "try"})
                    try_children.extend(body_nodes)

                for h in stmt.handlers:
                    h_nodes = self._extract_block_statements(
                        h.body, t_id, parent_depth + 1, mod_info, qual_prefix, class_id, scope_key, reader_owner_id=reader_owner_id, var_types=dict(local_var_types)
                    )
                    if h_nodes:
                        exc_lbl = _short_expr(h.type, 20) if h.type else "Exception"
                        self._add_edge(t_id, h_nodes[0]["id"], "control_flow", f"except {exc_lbl}", metadata={"line": h_nodes[0]["line"], "file": mod_info.posix_path, "branch": "except"})
                        try_children.extend(h_nodes)

                if stmt.orelse:
                    e_nodes = self._extract_block_statements(
                        stmt.orelse, t_id, parent_depth + 1, mod_info, qual_prefix, class_id, scope_key, reader_owner_id=reader_owner_id, var_types=dict(local_var_types)
                    )
                    if e_nodes:
                        self._add_edge(t_id, e_nodes[0]["id"], "control_flow", "else", metadata={"line": e_nodes[0]["line"], "file": mod_info.posix_path, "branch": "else"})
                        try_children.extend(e_nodes)

                if stmt.finalbody:
                    f_nodes = self._extract_block_statements(
                        stmt.finalbody, t_id, parent_depth + 1, mod_info, qual_prefix, class_id, scope_key, reader_owner_id=reader_owner_id, var_types=dict(local_var_types)
                    )
                    if f_nodes:
                        self._add_edge(t_id, f_nodes[0]["id"], "control_flow", "finally", metadata={"line": f_nodes[0]["line"], "file": mod_info.posix_path, "branch": "finally"})
                        try_children.extend(f_nodes)

                t_node["children"] = try_children
                self._aggregate_container_metadata(t_node)
                append_flow_node(t_node)
                continue

            # With / AsyncWith: record any I/O resource boundary & traverse body cleanly
            if isinstance(stmt, (ast.With, ast.AsyncWith)):
                for item in stmt.items:
                    ctx_calls = self._collect_calls_in_expr(item.context_expr)
                    has_io_or_call = bool(ctx_calls)
                    if has_io_or_call:
                        c_id, c_ord = self._alloc_step_id(parent_id, "call_step")
                        c_lbl = f"with {_short_expr(item.context_expr, 34)}"
                        c_node = self._make_node(
                            node_id=c_id,
                            parent_id=parent_id,
                            kind="logic_step",
                            subkind="call_step",
                            label=c_lbl,
                            qualified_name=f"{qual_prefix}.with#{c_ord}" if qual_prefix else f"with#{c_ord}",
                            file_posix=mod_info.posix_path,
                            line=line,
                            end_line=line,
                            col=col,
                            depth=parent_depth + 1,
                            calls=sorted({c for c, _ in ctx_calls}),
                        )
                        self.node_by_id[c_id] = c_node
                        self._detect_io_in_expr(item.context_expr, c_id, mod_info)
                        for cname, cline in ctx_calls:
                            self.pending_calls.append((c_id, mod_info.posix_path, class_id, cname, cline, mod_info.posix_path, vt_snap))
                        reads, writes = _collect_self_reads_writes(item.context_expr)
                        c_node["stateReads"] = sorted(reads)
                        c_node["stateWrites"] = sorted(writes)
                        self._record_state_refs(reads, writes, c_id, reader_owner_id or parent_id, scope_key, line, mod_info.posix_path)
                        append_flow_node(c_node)

                with_body = self._extract_block_statements(
                    stmt.body, parent_id, parent_depth, mod_info, qual_prefix, class_id, scope_key, reader_owner_id=reader_owner_id, var_types=local_var_types
                )
                for wn in with_body:
                    append_flow_node(wn)
                continue

            # Return / Yield / YieldFrom / Raise
            if isinstance(stmt, (ast.Return, ast.Raise)) or (
                isinstance(stmt, ast.Expr) and isinstance(stmt.value, (ast.Yield, ast.YieldFrom))
            ):
                r_id, r_ord = self._alloc_step_id(parent_id, "return_step")
                if isinstance(stmt, ast.Return):
                    lbl = f"return {_short_expr(stmt.value, 32)}" if stmt.value is not None else "return"
                elif isinstance(stmt, ast.Raise):
                    lbl = f"raise {_short_expr(stmt.exc, 32)}" if stmt.exc is not None else "raise"
                elif isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.YieldFrom):
                    lbl = f"yield from {_short_expr(stmt.value.value, 28)}"
                else:
                    lbl = f"yield {_short_expr(stmt.value.value, 32)}" if stmt.value.value is not None else "yield"

                reads, writes = _collect_self_reads_writes(stmt)
                r_calls = self._collect_calls_in_expr(stmt)
                r_node = self._make_node(
                    node_id=r_id,
                    parent_id=parent_id,
                    kind="logic_step",
                    subkind="return_step",
                    label=lbl,
                    qualified_name=f"{qual_prefix}.return#{r_ord}" if qual_prefix else f"return#{r_ord}",
                    file_posix=mod_info.posix_path,
                    line=line,
                    end_line=end_line,
                    col=col,
                    depth=parent_depth + 1,
                    state_reads=sorted(reads),
                    state_writes=sorted(writes),
                    calls=sorted({c for c, _ in r_calls}),
                )
                self.node_by_id[r_id] = r_node
                self._detect_io_in_expr(stmt, r_id, mod_info)
                for cname, cline in r_calls:
                    self.pending_calls.append((r_id, mod_info.posix_path, class_id, cname, cline, mod_info.posix_path, vt_snap))
                self._record_state_refs(reads, writes, r_id, reader_owner_id or parent_id, scope_key, line, mod_info.posix_path)
                append_flow_node(r_node)
                continue

            # State update: self.<attr> / cls.<attr> mutation
            reads, writes = _collect_self_reads_writes(stmt)
            stmt_calls = self._collect_calls_in_expr(stmt)
            if writes:
                s_id, s_ord = self._alloc_step_id(parent_id, "state_update")
                lbl = _short_expr(stmt, 44)
                s_node = self._make_node(
                    node_id=s_id,
                    parent_id=parent_id,
                    kind="logic_step",
                    subkind="state_update",
                    label=lbl,
                    qualified_name=f"{qual_prefix}.state#{s_ord}" if qual_prefix else f"state#{s_ord}",
                    file_posix=mod_info.posix_path,
                    line=line,
                    end_line=end_line,
                    col=col,
                    depth=parent_depth + 1,
                    state_reads=sorted(reads),
                    state_writes=sorted(writes),
                    calls=sorted({c for c, _ in stmt_calls}),
                )
                self.node_by_id[s_id] = s_node
                self._detect_io_in_expr(stmt, s_id, mod_info)
                for cname, cline in stmt_calls:
                    self.pending_calls.append((s_id, mod_info.posix_path, class_id, cname, cline, mod_info.posix_path, vt_snap))
                self._record_state_refs(reads, writes, s_id, reader_owner_id or parent_id, scope_key, line, mod_info.posix_path)
                append_flow_node(s_node)
                continue

            # Otherwise: call_step (non-trivial call or I/O call)
            c_id, c_ord = self._alloc_step_id(parent_id, "call_step")
            lbl = _short_expr(stmt, 44)
            c_node = self._make_node(
                node_id=c_id,
                parent_id=parent_id,
                kind="logic_step",
                subkind="call_step",
                label=lbl,
                qualified_name=f"{qual_prefix}.call#{c_ord}" if qual_prefix else f"call#{c_ord}",
                file_posix=mod_info.posix_path,
                line=line,
                end_line=end_line,
                col=col,
                depth=parent_depth + 1,
                state_reads=sorted(reads),
                state_writes=sorted(writes),
                calls=sorted({c for c, _ in stmt_calls}),
            )
            self.node_by_id[c_id] = c_node
            self._detect_io_in_expr(stmt, c_id, mod_info)
            for cname, cline in stmt_calls:
                self.pending_calls.append((c_id, mod_info.posix_path, class_id, cname, cline, mod_info.posix_path, vt_snap))
            self._record_state_refs(reads, writes, c_id, reader_owner_id or parent_id, scope_key, line, mod_info.posix_path)
            append_flow_node(c_node)

        flush_and_append()
        return result_nodes

    def _record_state_refs(
        self,
        reads: Set[str],
        writes: Set[str],
        step_node_id: str,
        reader_owner_id: str,
        scope_key: str,
        line: int,
        file_posix: str,
    ) -> None:
        for attr in writes:
            self.state_writers.setdefault((scope_key, attr), []).append((step_node_id, line, file_posix))
        for attr in reads:
            self.state_readers.setdefault((scope_key, attr), []).append((reader_owner_id, line, file_posix))

    def _aggregate_container_metadata(
        self,
        node: Dict[str, Any],
        extra_reads: Optional[Set[str]] = None,
        extra_writes: Optional[Set[str]] = None,
        extra_calls: Optional[List[str]] = None,
        extra_unresolved: Optional[List[str]] = None,
    ) -> None:
        reads: Set[str] = set(node.get("stateReads", [])) | (extra_reads or set())
        writes: Set[str] = set(node.get("stateWrites", [])) | (extra_writes or set())
        calls: Set[str] = set(node.get("calls", [])) | set(extra_calls or [])
        unresolved: Set[str] = set(node.get("unresolvedCalls", [])) | set(extra_unresolved or [])
        for child in node.get("children", []):
            reads.update(child.get("stateReads", []))
            writes.update(child.get("stateWrites", []))
            calls.update(child.get("calls", []))
            unresolved.update(child.get("unresolvedCalls", []))
        node["stateReads"] = sorted(reads)
        node["stateWrites"] = sorted(writes)
        node["calls"] = sorted(calls)
        node["unresolvedCalls"] = sorted(unresolved)

    def _propagate_unresolved_calls(self) -> None:
        def walk(node: Dict[str, Any]) -> Set[str]:
            collected: Set[str] = set(node.get("unresolvedCalls", []))
            for child in node.get("children", []):
                collected.update(walk(child))
            node["unresolvedCalls"] = sorted(collected)
            return collected

        for top in self.top_nodes:
            walk(top)

    def _wrap_modules_in_folders(self) -> None:
        """Wrap modules whose rel_posix contains directory segments into recursive folder nodes.

        Top-level subfolders and root-level .py modules share depth 0 (no extra project-root box).
        """
        folder_nodes: Dict[str, Dict[str, Any]] = {}
        new_top: List[Dict[str, Any]] = []

        def ensure_folder(rel_dir: str, fallback_file_posix: str) -> Dict[str, Any]:
            if rel_dir in folder_nodes:
                return folder_nodes[rel_dir]
            parts = rel_dir.split("/")
            parent_folder: Optional[Dict[str, Any]] = None
            if len(parts) > 1:
                parent_rel = "/".join(parts[:-1])
                parent_folder = ensure_folder(parent_rel, fallback_file_posix)

            dir_abs = self.project_base.joinpath(*parts)
            init_py = dir_abs / "__init__.py"
            is_pkg = init_py.is_file()
            file_posix = init_py.resolve().as_posix() if is_pkg else fallback_file_posix
            f_id = self._alloc_id(f"folder:{rel_dir}")
            f_node = self._make_node(
                node_id=f_id,
                parent_id=parent_folder["id"] if parent_folder is not None else None,
                kind="folder",
                subkind="package" if is_pkg else "directory",
                label=parts[-1],
                qualified_name=rel_dir,
                file_posix=file_posix,
                line=1,
                end_line=1,
                col=0,
                depth=len(parts) - 1,
                docstring=f"Python {'package' if is_pkg else 'directory'} '{rel_dir}'",
                signature="",
            )
            folder_nodes[rel_dir] = f_node
            self.node_by_id[f_id] = f_node
            if parent_folder is not None:
                parent_folder["children"].append(f_node)
            else:
                new_top.append(f_node)
            return f_node

        for mod_node in self.top_nodes:
            rel_posix = mod_node.get("qualifiedName") or ""
            if "/" not in rel_posix:
                new_top.append(mod_node)
            else:
                rel_dir = rel_posix.rsplit("/", 1)[0]
                parent_folder = ensure_folder(rel_dir, mod_node["file"])
                mod_node["parentId"] = parent_folder["id"]
                parent_folder["children"].append(mod_node)

        # Fix depth/parentId and aggregate folder metadata bottom-up
        def finalize_folder_tree(node: Dict[str, Any], parent_id: Optional[str], depth: int) -> None:
            node["parentId"] = parent_id
            node["depth"] = depth
            for child in node.get("children", []):
                finalize_folder_tree(child, node["id"], depth + 1)
            if node["kind"] == "folder":
                self._aggregate_container_metadata(node)
                child_loc = sum(c["metrics"]["loc"] for c in node["children"])
                child_comp = sum(c["metrics"]["complexity"] for c in node["children"])
                node["metrics"]["loc"] = max(1, child_loc)
                node["metrics"]["complexity"] = max(1, child_comp)

        for top in new_top:
            finalize_folder_tree(top, None, 0)

        self.top_nodes = new_top

    @staticmethod
    def _lookup_import_binding(
        mod_info: ModuleInfo,
        dotted_name: str,
    ) -> Optional[Tuple[str, Tuple[str, ...], List[str]]]:
        """Match the longest dotted prefix in mod_info.import_bindings."""
        if not dotted_name:
            return None
        parts = dotted_name.split(".")
        for i in range(len(parts), 0, -1):
            prefix = ".".join(parts[:i])
            binding = mod_info.import_bindings.get(prefix)
            if binding is not None:
                return prefix, binding, parts[i:]
        return None

    def _find_module_owning_node(self, node_id: str) -> Optional[ModuleInfo]:
        node = self.node_by_id.get(node_id)
        if node is None:
            return None
        return self.modules.get(node.get("file", ""))

    def _find_method_on_class(
        self,
        class_id: str,
        method_name: str,
        visited: Optional[Set[str]] = None,
    ) -> Optional[str]:
        if visited is None:
            visited = set()
        if class_id in visited:
            return None
        visited.add(class_id)

        owner_mod = self._find_module_owning_node(class_id)
        if owner_mod is None:
            return None
        if method_name in owner_mod.class_methods.get(class_id, {}):
            return owner_mod.class_methods[class_id][method_name]
        for b_name in owner_mod.class_bases.get(class_id, []):
            base_id = self._resolve_symbol_target(owner_mod, None, b_name)
            if base_id and self.node_by_id.get(base_id, {}).get("kind") == "class":
                found = self._find_method_on_class(base_id, method_name, visited)
                if found:
                    return found
        return None

    def _find_attr_type_on_class(
        self,
        class_id: str,
        attr_name: str,
        visited: Optional[Set[str]] = None,
    ) -> Optional[Tuple[ModuleInfo, str]]:
        if visited is None:
            visited = set()
        if class_id in visited:
            return None
        visited.add(class_id)

        owner_mod = self._find_module_owning_node(class_id)
        if owner_mod is None:
            return None
        attr_type = owner_mod.class_attr_types.get(class_id, {}).get(attr_name)
        if attr_type:
            return owner_mod, attr_type
        for b_name in owner_mod.class_bases.get(class_id, []):
            base_id = self._resolve_symbol_target(owner_mod, None, b_name)
            if base_id and self.node_by_id.get(base_id, {}).get("kind") == "class":
                found = self._find_attr_type_on_class(base_id, attr_name, visited)
                if found:
                    return found
        return None

    def _resolve_chained_method_on_class(
        self,
        start_class_id: str,
        attr_parts: List[str],
    ) -> Optional[str]:
        if not attr_parts:
            return None
        cur_cls = start_class_id
        for attr in attr_parts[:-1]:
            found_attr = self._find_attr_type_on_class(cur_cls, attr)
            if found_attr is None:
                return None
            attr_mod, attr_type = found_attr
            next_cls = self._resolve_type_to_class_id(attr_mod, attr_type, class_id=cur_cls)
            if next_cls is None:
                return None
            cur_cls = next_cls
        return self._find_method_on_class(cur_cls, attr_parts[-1])

    def _resolve_type_to_class_id(
        self,
        mod_info: ModuleInfo,
        type_name: Optional[str],
        class_id: Optional[str] = None,
        var_types: Optional[Dict[str, str]] = None,
        _depth: int = 0,
        _seen: Optional[Set[Tuple[str, str]]] = None,
    ) -> Optional[str]:
        if not type_name or _depth > 3:
            return None
        seen = _seen if _seen is not None else set()
        target_id = self._resolve_symbol_target(
            mod_info,
            class_id,
            type_name,
            var_types=var_types if _depth == 0 else None,
            _depth=_depth + 1,
            _seen=seen,
        )
        if target_id is None:
            return None
        target_node = self.node_by_id.get(target_id)
        if target_node is None:
            return None
        if target_node["kind"] == "class":
            return target_id
        # 1-hop typed factory return resolution: x = make_service() or self.make_client() -> Client
        if target_node["kind"] in ("function", "method") and _depth == 0:
            owner_mod = self._find_module_owning_node(target_id)
            if owner_mod is not None:
                ret_type = owner_mod.func_return_types.get(target_id)
                if ret_type:
                    return self._resolve_type_to_class_id(
                        owner_mod,
                        ret_type,
                        _depth=_depth + 1,
                        _seen=seen,
                    )
        return None

    def _resolve_symbol_target(
        self,
        mod_info: ModuleInfo,
        class_id: Optional[str],
        call_name: str,
        var_types: Optional[Dict[str, str]] = None,
        _depth: int = 0,
        _seen: Optional[Set[Tuple[str, str]]] = None,
    ) -> Optional[str]:
        """Resolve a call expression name to a target node ID if local."""
        if _depth > 4:
            return None
        seen = _seen if _seen is not None else set()
        visit_key = (mod_info.posix_path, call_name)
        if visit_key in seen:
            return None
        seen.add(visit_key)

        parts = call_name.split(".")
        # 1. self.method(...) or cls.method(...) or chained self.attr1.attr2.method(...)
        if len(parts) >= 2 and parts[0] in ("self", "cls") and class_id is not None:
            found = self._resolve_chained_method_on_class(class_id, parts[1:])
            if found:
                return found

        # 2. Same-module export (function or class)
        if len(parts) == 1 and parts[0] in mod_info.exports:
            return mod_info.exports[parts[0]]
        if len(parts) == 2 and parts[0] in mod_info.exports:
            cls_target = mod_info.exports[parts[0]]
            if self.node_by_id.get(cls_target, {}).get("kind") == "class":
                found = self._find_method_on_class(cls_target, parts[1])
                if found:
                    return found

        # 3. Imported local symbol / module (longest dotted prefix match)
        match = self._lookup_import_binding(mod_info, call_name)
        if match is not None:
            _prefix, binding, rest = match
            if binding[0] == "local_sym":
                target_mod = self.modules.get(binding[1])
                orig_sym = binding[2]
                if target_mod is not None and orig_sym in target_mod.exports:
                    t_id = target_mod.exports[orig_sym]
                    if len(rest) >= 1 and self.node_by_id.get(t_id, {}).get("kind") == "class":
                        found = self._resolve_chained_method_on_class(t_id, rest)
                        if found:
                            return found
                    return t_id
            elif binding[0] == "local_mod" and len(rest) >= 1:
                target_mod = self.modules.get(binding[1])
                if target_mod is not None and rest[0] in target_mod.exports:
                    t_id = target_mod.exports[rest[0]]
                    if len(rest) >= 2 and self.node_by_id.get(t_id, {}).get("kind") == "class":
                        found = self._resolve_chained_method_on_class(t_id, rest[1:])
                        if found:
                            return found
                    return t_id

        # 4. Typed/inferred instance method call: var.method(...), var.attr.method(...), or callable var(...)
        if var_types is not None or mod_info.var_types:
            vtype = (var_types or {}).get(parts[0]) or mod_info.var_types.get(parts[0])
            if vtype:
                cls_target = self._resolve_type_to_class_id(
                    mod_info,
                    vtype,
                    class_id=class_id,
                    var_types=var_types,
                    _depth=_depth + 1,
                    _seen=seen,
                )
                if cls_target:
                    if len(parts) >= 2:
                        found = self._resolve_chained_method_on_class(cls_target, parts[1:])
                        if found:
                            return found
                    elif len(parts) == 1:
                        call_m = self._find_method_on_class(cls_target, "__call__")
                        return call_m or cls_target

        return None

    def _resolve_call_edges(self) -> None:
        for src_id, mod_posix, class_id, call_name, line, file_posix, vt_snap in self.pending_calls:
            mod_info = self.modules[mod_posix]
            target_id = self._resolve_symbol_target(mod_info, class_id, call_name, var_types=vt_snap)
            if target_id is not None:
                is_self_rec = (src_id == target_id) or self._is_descendant(src_id, target_id)
                self._add_edge(
                    src_id,
                    target_id,
                    "call_flow",
                    call_name,
                    is_feedback=is_self_rec,
                    metadata={"line": line, "file": file_posix, "callee": call_name},
                )
            else:
                # Record unresolved dynamic calls (excluding known external libs/IO and trivial builtins)
                if (src_id, call_name) in self.known_external_calls:
                    continue
                if call_name in _TRIVIAL_BUILTINS or call_name == "super" or call_name.startswith("super."):
                    continue
                ext_match = self._lookup_import_binding(mod_info, call_name)
                if ext_match is not None and ext_match[1][0] == "ext":
                    continue
                src_node = self.node_by_id.get(src_id)
                if src_node is not None:
                    unres = src_node.setdefault("unresolvedCalls", [])
                    if call_name not in unres:
                        unres.append(call_name)
                        unres.sort()

    def _resolve_base_edges(self) -> None:
        for cls_id, mod_posix, base_name, line, file_posix in self.pending_bases:
            mod_info = self.modules[mod_posix]
            base_id = self._resolve_symbol_target(mod_info, None, base_name)
            if base_id is not None and base_id != cls_id:
                self._add_edge(
                    cls_id,
                    base_id,
                    "call_flow",
                    f"inherits {base_name}",
                    is_feedback=False,
                    metadata={"line": line, "file": file_posix, "relation": "inherits"},
                )

    def _emit_state_feedback_edges(self) -> None:
        for (scope_key, attr), writers in self.state_writers.items():
            readers = self.state_readers.get((scope_key, attr), [])
            if not readers:
                continue
            seen_pairs: Set[Tuple[str, str]] = set()
            for writer_id, w_line, w_file in writers:
                for reader_id, _r_line, _r_file in readers:
                    if (writer_id, reader_id) in seen_pairs:
                        continue
                    seen_pairs.add((writer_id, reader_id))
                    self._add_edge(
                        writer_id,
                        reader_id,
                        "state_feedback",
                        attr,
                        is_feedback=True,
                        metadata={"varName": attr, "line": w_line, "file": w_file},
                    )

    def _is_descendant(self, node_id: str, potential_ancestor_id: str) -> bool:
        cur = self.node_by_id.get(node_id)
        while cur is not None:
            pid = cur.get("parentId")
            if pid == potential_ancestor_id:
                return True
            cur = self.node_by_id.get(pid) if pid else None
        return False

    def _mark_recursive_feedback_edges(self) -> None:
        """Detect cycles in call_flow between functions/methods and flag back-edges is_feedback=True."""
        # Lift call_flow edges to function/method level to detect mutual recursion
        def enclosing_callable(nid: str) -> str:
            cur = self.node_by_id.get(nid)
            while cur is not None:
                if cur["kind"] in ("function", "method", "module", "class"):
                    return cur["id"]
                pid = cur.get("parentId")
                cur = self.node_by_id.get(pid) if pid else None
            return nid

        adj: Dict[str, List[int]] = {}
        for idx, edge in enumerate(self.raw_edges):
            if edge["kind"] == "call_flow":
                u = enclosing_callable(edge["source"])
                v = enclosing_callable(edge["target"])
                adj.setdefault(u, []).append(idx)
                if u == v and self.node_by_id.get(u, {}).get("kind") in ("function", "method"):
                    edge["is_feedback"] = True

        # Tarjan/DFS cycle back-edge check on callable graph
        color: Dict[str, int] = {}  # 0=unvisited, 1=visiting, 2=done

        def dfs(u: str) -> None:
            color[u] = 1
            for e_idx in adj.get(u, []):
                v = enclosing_callable(self.raw_edges[e_idx]["target"])
                if self.node_by_id.get(v, {}).get("kind") not in ("function", "method"):
                    continue
                st = color.get(v, 0)
                if st == 1:
                    self.raw_edges[e_idx]["is_feedback"] = True
                elif st == 0:
                    dfs(v)
            color[u] = 2

        for node_id in list(adj.keys()):
            if color.get(node_id, 0) == 0:
                dfs(node_id)

    def _apply_max_depth_and_invariants(self) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
        """Enforce max_depth truncation, ancestor lifting, edge deduplication, degrees, and importance."""
        all_top = list(self.boundary_nodes.values()) + self.top_nodes

        # Build parent map before truncation
        parent_map: Dict[str, Optional[str]] = {}
        depth_map: Dict[str, int] = {}

        def collect_maps(nodes: List[Dict[str, Any]], expected_parent: Optional[str], expected_depth: int) -> None:
            for n in nodes:
                n["parentId"] = expected_parent
                n["depth"] = expected_depth
                parent_map[n["id"]] = expected_parent
                depth_map[n["id"]] = expected_depth
                collect_maps(n.get("children", []), n["id"], expected_depth + 1)

        collect_maps(all_top, None, 0)

        # Truncate if max_depth > 0
        if self.max_depth > 0:
            def prune(nodes: List[Dict[str, Any]]) -> None:
                for n in nodes:
                    if n["depth"] >= self.max_depth:
                        n["children"] = []
                    else:
                        prune(n.get("children", []))

            prune(all_top)

        retained_nodes: Dict[str, Dict[str, Any]] = {}

        def collect_retained(nodes: List[Dict[str, Any]]) -> None:
            for n in nodes:
                retained_nodes[n["id"]] = n
                collect_retained(n.get("children", []))

        collect_retained(all_top)

        def lift_to_retained(nid: str) -> Optional[str]:
            cur: Optional[str] = nid
            while cur is not None:
                if cur in retained_nodes:
                    return cur
                cur = parent_map.get(cur)
            return None

        # Lift, filter, and deduplicate edges
        # At max_depth > 0, merge parallel lifted edges by (src, tgt, kind, is_feedback) with summed weight
        # and summarized labels; at full depth (max_depth == 0), keep atomic edges distinct by label.
        dedup: Dict[Tuple[Any, ...], Dict[str, Any]] = {}
        for e in self.raw_edges:
            src = lift_to_retained(e["source"])
            tgt = lift_to_retained(e["target"])
            if src is None or tgt is None:
                continue
            if src == tgt and not e["is_feedback"]:
                continue
            is_fb = bool(e["is_feedback"])
            was_lifted = (src != e["source"]) or (tgt != e["target"])
            if self.max_depth > 0 or was_lifted:
                key: Tuple[Any, ...] = (src, tgt, e["kind"], is_fb)
            else:
                key = (src, tgt, e["kind"], is_fb, e["label"])

            if key in dedup:
                entry = dedup[key]
                entry["weight"] += int(e["weight"])
                if is_fb:
                    entry["is_feedback"] = True
                lbl = e["label"]
                if lbl and lbl not in entry["_labels"]:
                    entry["_labels"].append(lbl)
            else:
                lbl = e["label"]
                dedup[key] = {
                    "source": src,
                    "target": tgt,
                    "kind": e["kind"],
                    "label": lbl,
                    "_labels": [lbl] if lbl else [],
                    "is_feedback": is_fb,
                    "weight": int(e["weight"]),
                    "metadata": dict(e["metadata"]),
                }

        final_edges: List[Dict[str, Any]] = []
        for idx, edge in enumerate(dedup.values(), start=1):
            labels = edge["_labels"]
            meta = edge["metadata"]
            if len(labels) <= 1:
                final_label = labels[0] if labels else edge["label"]
            elif len(labels) == 2:
                final_label = f"{labels[0]}, {labels[1]}"
                meta["aggregatedLabels"] = labels
            else:
                final_label = f"{labels[0]} (+{len(labels) - 1})"
                meta["aggregatedLabels"] = labels

            edge_id = f"edge:{edge['kind']}:{idx}"
            final_edges.append(
                {
                    "id": edge_id,
                    "source": edge["source"],
                    "target": edge["target"],
                    "kind": edge["kind"],
                    "label": final_label,
                    "is_feedback": edge["is_feedback"],
                    "weight": edge["weight"],
                    "metadata": meta,
                }
            )

        # Reset & recompute exact inDegree / outDegree / externalInDegree / externalOutDegree
        for n in retained_nodes.values():
            n["metrics"]["inDegree"] = 0
            n["metrics"]["outDegree"] = 0
            n["metrics"]["externalInDegree"] = 0
            n["metrics"]["externalOutDegree"] = 0

        def retained_ancestors(nid: str) -> Set[str]:
            res: Set[str] = set()
            cur: Optional[str] = nid
            while cur is not None:
                if cur in retained_nodes:
                    res.add(cur)
                cur = parent_map.get(cur)
            return res

        for e in final_edges:
            src_id = e["source"]
            tgt_id = e["target"]
            retained_nodes[src_id]["metrics"]["outDegree"] += 1
            retained_nodes[tgt_id]["metrics"]["inDegree"] += 1

            anc_src = retained_ancestors(src_id)
            anc_tgt = retained_ancestors(tgt_id)
            for u in anc_src - anc_tgt:
                retained_nodes[u]["metrics"]["externalOutDegree"] += 1
            for v in anc_tgt - anc_src:
                retained_nodes[v]["metrics"]["externalInDegree"] += 1

        # Compute deterministic importance in [0.0, 1.0]
        max_deg = max(
            (n["metrics"]["inDegree"] + n["metrics"]["outDegree"] for n in retained_nodes.values()),
            default=1,
        ) or 1
        max_loc = max((n["metrics"]["loc"] for n in retained_nodes.values()), default=1) or 1
        max_comp = max((n["metrics"]["complexity"] for n in retained_nodes.values()), default=1) or 1

        for n in retained_nodes.values():
            deg = n["metrics"]["inDegree"] + n["metrics"]["outDegree"]
            deg_score = min(1.0, deg / max_deg)
            loc_score = min(1.0, n["metrics"]["loc"] / max_loc)
            comp_score = min(1.0, n["metrics"]["complexity"] / max_comp)
            state_bonus = 0.15 if (n["stateReads"] or n["stateWrites"]) else 0.0
            kind_bonus = 0.1 if n["kind"] in ("folder", "module", "class", "function", "method") else 0.0
            raw_imp = 0.45 * deg_score + 0.2 * loc_score + 0.2 * comp_score + state_bonus + kind_bonus
            n["importance"] = round(max(0.0, min(1.0, raw_imp)), 4)

        return all_top, final_edges

    def analyze(self) -> Dict[str, Any]:
        self._load_and_discover_modules()
        self._analyze_all_modules()
        top_nodes, final_edges = self._apply_max_depth_and_invariants()

        # Collect summary stats across entire retained tree
        total_nodes = 0
        max_depth_obs = 0
        kind_counts: Dict[str, int] = {}

        def walk_stats(nodes: List[Dict[str, Any]]) -> None:
            nonlocal total_nodes, max_depth_obs
            for n in nodes:
                total_nodes += 1
                if n["depth"] > max_depth_obs:
                    max_depth_obs = n["depth"]
                k = n["kind"]
                kind_counts[k] = kind_counts.get(k, 0) + 1
                walk_stats(n.get("children", []))

        walk_stats(top_nodes)
        feedback_count = sum(1 for e in final_edges if e["is_feedback"])

        return {
            "schemaVersion": SCHEMA_VERSION,
            "language": LANGUAGE,
            "rootFile": self.root_posix,
            "analyzedFiles": list(self.module_order),
            "followImports": self.follow_imports,
            "maxDepthConfigured": self.max_depth,
            "generatedAt": _now_utc_iso(),
            "diagnostics": self.diagnostics,
            "nodes": top_nodes,
            "edges": final_edges,
            "summary": {
                "totalFiles": len(self.module_order),
                "totalNodes": total_nodes,
                "totalEdges": len(final_edges),
                "maxDepthObserved": max_depth_obs,
                "feedbackEdgeCount": feedback_count,
                "kindCounts": kind_counts,
            },
        }


def root_looks_like_logger(dotted: str) -> bool:
    if not dotted:
        return False
    head = dotted.split(".")[0].lower()
    return head in ("log", "logger", "logging")


def _parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="ast_analyzer.py",
        description="Analyze a Python file or directory into canonical FlowGraph v1.0 JSON.",
    )
    parser.add_argument(
        "target",
        nargs="?",
        default="",
        help="Optional positional path to the target Python (.py) file or project directory.",
    )
    parser.add_argument(
        "--file",
        default="",
        help="Path to the target Python (.py) file or project directory.",
    )
    parser.add_argument(
        "--follow-imports",
        action="store_true",
        default=False,
        help="Recursively follow local relative and package imports.",
    )
    parser.add_argument(
        "--max-depth",
        type=int,
        default=0,
        help="Maximum node nesting depth (0 = unlimited).",
    )
    parser.add_argument(
        "--no-ignore",
        action="store_true",
        default=False,
        help="Disable .gitignore / .blockdiveignore and built-in directory ignore rules.",
    )
    parser.add_argument(
        "--pretty",
        action="store_true",
        default=False,
        help="Pretty-print JSON output with 2-space indentation.",
    )
    args = parser.parse_args(argv)
    if not args.file:
        args.file = args.target
    if not args.file:
        parser.error("the following arguments are required: --file (or positional target)")
    if args.max_depth < 0:
        parser.error("--max-depth must be >= 0")
    return args


def main(argv: Optional[List[str]] = None) -> int:
    args = _parse_args(argv)
    target = Path(args.file)
    if not target.exists():
        print(f"Error: Path does not exist: {target}", file=sys.stderr)
        return 1
    if target.is_file():
        try:
            with target.open("rb"):
                pass
        except OSError as exc:
            print(f"Error: Cannot read file {target}: {exc}", file=sys.stderr)
            return 1
    elif not target.is_dir():
        print(f"Error: Path is neither a readable file nor a directory: {target}", file=sys.stderr)
        return 1

    analyzer = FlowAnalyzer(
        root_file=target,
        follow_imports=bool(args.follow_imports),
        max_depth=int(args.max_depth),
        use_ignore_files=not bool(args.no_ignore),
    )
    graph = analyzer.analyze()
    indent = 2 if args.pretty else None
    sys.stdout.write(json.dumps(graph, indent=indent) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
