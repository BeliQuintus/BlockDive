#!/usr/bin/env python3
"""Code Flow Explorer — Structural Before/After Python FlowGraph Differ.

Stdlib-only differ (Python >= 3.9) comparing a Baseline ("Before") Python source
tree against a Current ("After") Python source tree using `ast_analyzer.FlowAnalyzer`.

Produces a valid canonical FlowGraph v1.0 JSON enriched with:
- Top-level `diffMode` and `diffSummary`
- Per-node `diff` metadata (`status`: "unchanged" | "added" | "modified" | "deleted",
  `beforeCode`, `afterCode`, `unifiedDiff`, `changedFields`, and deterministic
  `restorePatch` / `revertPatch` / `removePatch` payloads)
- Deleted "Ghost Boxes" re-injected into their original parent containers and flow
  context alongside crimson `deleted` ghost edges, preserving all FlowGraph v1.0
  invariants (zero orphan endpoints, unique IDs, consistent tree depths & degrees).
"""

from __future__ import annotations

import argparse
import ast
import copy
import difflib
import json
from pathlib import Path
import re
import sys
from typing import Any, Dict, List, Optional, Set, Tuple

# Ensure sibling import of ast_analyzer works regardless of cwd
_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from ast_analyzer import FlowAnalyzer, LANGUAGE, SCHEMA_VERSION, _is_docstring_stmt, _now_utc_iso  # noqa: E402
from cpp_analyzer import CppFlowAnalyzer, is_cpp_target  # noqa: E402


def _build_decorator_aware_spans(source: str, filename: str = "<source>") -> Tuple[Dict[int, Tuple[int, int]], Dict[int, int]]:
    """Map AST statement/definition line -> (true_start_line_with_decorators, end_line)
    and container def line -> body_insert_after_line (after header + optional docstring).
    """
    true_spans: Dict[int, Tuple[int, int]] = {}
    body_insert_line: Dict[int, int] = {}
    try:
        tree = ast.parse(source, filename=filename)
    except SyntaxError:
        return true_spans, body_insert_line

    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            def_line = int(getattr(node, "lineno", 1) or 1)
            end_line = int(getattr(node, "end_lineno", def_line) or def_line)
            start_line = def_line
            for dec in getattr(node, "decorator_list", []) or []:
                d_line = int(getattr(dec, "lineno", def_line) or def_line)
                if d_line < start_line:
                    start_line = d_line
            true_spans[def_line] = (start_line, max(start_line, end_line))

            # Find line immediately after `def ...:` / `class ...:` header (and docstring if present)
            body = getattr(node, "body", []) or []
            if body:
                first_stmt = body[0]
                if _is_docstring_stmt(first_stmt):
                    doc_end = int(getattr(first_stmt, "end_lineno", first_stmt.lineno) or first_stmt.lineno)
                    body_insert_line[def_line] = doc_end
                else:
                    first_start = int(getattr(first_stmt, "lineno", def_line + 1) or (def_line + 1))
                    for dec in getattr(first_stmt, "decorator_list", []) or []:
                        dl = int(getattr(dec, "lineno", first_start) or first_start)
                        if dl < first_start:
                            first_start = dl
                    body_insert_line[def_line] = max(def_line, first_start - 1)
            else:
                body_insert_line[def_line] = end_line
        elif isinstance(node, ast.stmt):
            ln = int(getattr(node, "lineno", 0) or 0)
            end_ln = int(getattr(node, "end_lineno", ln) or ln)
            if ln > 0 and ln not in true_spans:
                true_spans[ln] = (ln, max(ln, end_ln))

    return true_spans, body_insert_line


def _extract_lines(source: str, start_line: int, end_line: int) -> str:
    if not source:
        return ""
    lines = source.splitlines()
    if not lines:
        return ""
    s = max(1, min(len(lines), start_line))
    e = max(s, min(len(lines), end_line))
    return "\n".join(lines[s - 1 : e])


def _normalize_code_for_compare(code: str) -> str:
    lines = [ln.rstrip() for ln in code.splitlines() if ln.strip()]
    return "\n".join(lines)


def _make_unified_diff(before_code: str, after_code: str, label: str) -> str:
    b_lines = before_code.splitlines() if before_code else []
    a_lines = after_code.splitlines() if after_code else []
    diff_iter = difflib.unified_diff(
        b_lines,
        a_lines,
        fromfile=f"before/{label}",
        tofile=f"after/{label}",
        lineterm="",
        n=2,
    )
    return "\n".join(diff_iter)


def _leading_indent(line_text: str) -> str:
    m = re.match(r"^([ \t]*)", line_text)
    return m.group(1) if m else ""


def apply_patch_to_source(source: str, patch: Dict[str, Any]) -> str:
    """Apply a `restorePatch`, `revertPatch`, or `removePatch` to raw Python source text.

    Used by automated unit tests and mirrors the exact line manipulation performed
    by `vscode.WorkspaceEdit` in `extension.js`.
    """
    action = patch.get("action")
    lines = source.splitlines()
    trailing_nl = source.endswith("\n") or not source

    if action == "insert":
        insert_after = int(patch.get("insertAfterLine", len(lines)))
        insert_after = max(0, min(len(lines), insert_after))
        new_lines = str(patch.get("text", "")).splitlines()
        # Add clean blank-line separation around top-level/method defs when appropriate
        stripped_first = new_lines[0].lstrip() if new_lines else ""
        is_def_or_cls = stripped_first.startswith(("def ", "async def ", "class ", "@"))
        prefix_blank: List[str] = []
        suffix_blank: List[str] = []
        if is_def_or_cls and insert_after > 0 and insert_after <= len(lines):
            prev_line = lines[insert_after - 1].strip()
            if prev_line and not prev_line.endswith(":"):
                prefix_blank = [""]
        if is_def_or_cls and insert_after < len(lines):
            next_line = lines[insert_after].strip()
            if next_line:
                suffix_blank = [""]
        updated = lines[:insert_after] + prefix_blank + new_lines + suffix_blank + lines[insert_after:]
        return "\n".join(updated) + ("\n" if trailing_nl else "")

    if action == "replace":
        start_line = max(1, int(patch.get("startLine", 1)))
        end_line = max(start_line, int(patch.get("endLine", start_line)))
        rep_lines = str(patch.get("text", "")).splitlines()
        updated = lines[: start_line - 1] + rep_lines + lines[end_line:]
        return "\n".join(updated) + ("\n" if trailing_nl else "")

    if action == "delete":
        start_line = max(1, int(patch.get("startLine", 1)))
        end_line = max(start_line, int(patch.get("endLine", start_line)))
        replacement: List[str] = []
        if patch.get("replaceWithPass"):
            indent = str(patch.get("indent", "    "))
            replacement = [f"{indent}pass"]
        updated = lines[: start_line - 1] + replacement + lines[end_line:]
        return "\n".join(updated) + ("\n" if trailing_nl else "")

    raise ValueError(f"Unsupported patch action: {action}")


def _would_empty_parent_suite(source: str, start_line: int, end_line: int) -> Tuple[bool, str]:
    """Check if deleting [start_line..end_line] would leave an enclosing Python block empty."""
    lines = source.splitlines()
    if not lines or start_line < 1 or start_line > len(lines):
        return False, ""
    indent = _leading_indent(lines[start_line - 1])
    candidate = "\n".join(lines[: start_line - 1] + lines[end_line:]) + "\n"
    try:
        ast.parse(candidate)
        return False, indent
    except SyntaxError:
        with_pass = "\n".join(lines[: start_line - 1] + [f"{indent}pass"] + lines[end_line:]) + "\n"
        try:
            ast.parse(with_pass)
            return True, indent
        except SyntaxError:
            return False, indent


def _split_input_params(
    inputs: List[Dict[str, Any]],
) -> Tuple[List[Dict[str, Any]], Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
    regular: List[Dict[str, Any]] = []
    vararg: Optional[Dict[str, Any]] = None
    kwarg: Optional[Dict[str, Any]] = None
    for p in inputs:
        name = str(p.get("name") or "")
        if name.startswith("**"):
            kwarg = p
        elif name.startswith("*"):
            vararg = p
        else:
            regular.append(p)
    return regular, vararg, kwarg


def _parse_signature_args(signature: str) -> Optional[ast.arguments]:
    """Parse a FlowGraph function/method signature like '(x: int, *, flag: bool = False) -> int'."""
    sig = (signature or "").strip()
    if not sig.startswith("("):
        return None
    try:
        mod = ast.parse(f"def _f{sig}:\n    pass\n")
    except SyntaxError:
        return None
    if mod.body and isinstance(mod.body[0], ast.FunctionDef):
        return mod.body[0].args
    return None


def _arg_ann(arg: ast.arg) -> str:
    if arg.annotation is None:
        return "any"
    try:
        return ast.unparse(arg.annotation) or "any"
    except Exception:
        return "any"


def _classify_contract_change(b_node: Dict[str, Any], a_node: Dict[str, Any]) -> str:
    """Classify a function/method/class signature contract change.

    Returns:
        - "none": inputs, parameter-kind boundaries, and outputs are identical
        - "compatible_extension": only backwards-compatible additions (e.g. trailing
          params with defaults, optional keyword-only params, newly added *args/**kwargs,
          or default-value tweaks)
        - "breaking": removed/renamed/reordered/retyped/newly-required parameter,
          restrictive positional-only '/' or keyword-only '*' boundary move, or
          any outputs contract change
    """
    b_outputs = [
        (o.get("name") or "return", o.get("type") or "any")
        for o in (b_node.get("outputs") or [])
    ]
    a_outputs = [
        (o.get("name") or "return", o.get("type") or "any")
        for o in (a_node.get("outputs") or [])
    ]
    if b_outputs != a_outputs:
        return "breaking"

    b_inputs = b_node.get("inputs") or []
    a_inputs = a_node.get("inputs") or []
    b_sig = str(b_node.get("signature") or "")
    a_sig = str(a_node.get("signature") or "")

    # Exact AST-based comparison for functions & methods (handles '/' and '*' boundaries)
    if b_node.get("kind") in ("function", "method") and a_node.get("kind") in ("function", "method"):
        b_args = _parse_signature_args(b_sig)
        a_args = _parse_signature_args(a_sig)
        if b_args is not None and a_args is not None:
            if b_inputs == a_inputs and b_sig == a_sig:
                return "none"

            b_pos = list(b_args.posonlyargs) + list(b_args.args)
            a_pos = list(a_args.posonlyargs) + list(a_args.args)
            b_posonly_len = len(b_args.posonlyargs)
            a_posonly_len = len(a_args.posonlyargs)

            b_pos_defs = [None] * (len(b_pos) - len(b_args.defaults)) + list(b_args.defaults)
            a_pos_defs = [None] * (len(a_pos) - len(a_args.defaults)) + list(a_args.defaults)

            if len(a_pos) < len(b_pos):
                return "breaking"

            for idx, (bp, ap) in enumerate(zip(b_pos, a_pos)):
                # Moving a positional-or-keyword param into positional-only breaks keyword callers
                if idx >= b_posonly_len and idx < a_posonly_len:
                    return "breaking"
                if bp.arg != ap.arg:
                    return "breaking"
                if _arg_ann(bp) != _arg_ann(ap):
                    return "breaking"
                if b_pos_defs[idx] is not None and a_pos_defs[idx] is None:
                    return "breaking"

            # Newly appended positional parameters must have default values
            for dflt in a_pos_defs[len(b_pos) :]:
                if dflt is None:
                    return "breaking"

            # Keyword-only parameters
            b_kw: Dict[str, Tuple[str, bool]] = {
                arg.arg: (_arg_ann(arg), dflt is not None)
                for arg, dflt in zip(b_args.kwonlyargs, b_args.kw_defaults)
            }
            a_kw: Dict[str, Tuple[str, bool]] = {
                arg.arg: (_arg_ann(arg), dflt is not None)
                for arg, dflt in zip(a_args.kwonlyargs, a_args.kw_defaults)
            }
            # Also track newly-exposed non-posonly positional params (a kw-only param relaxed to pos-or-kw)
            a_pos_kw_map: Dict[str, Tuple[str, bool]] = {
                arg.arg: (_arg_ann(arg), dflt is not None)
                for idx, (arg, dflt) in enumerate(zip(a_pos, a_pos_defs))
                if idx >= a_posonly_len
            }

            for name, (b_ann, b_has_def) in b_kw.items():
                if name in a_kw:
                    a_ann, a_has_def = a_kw[name]
                elif name in a_pos_kw_map:
                    a_ann, a_has_def = a_pos_kw_map[name]
                else:
                    return "breaking"
                if b_ann != a_ann:
                    return "breaking"
                if b_has_def and not a_has_def:
                    return "breaking"

            for name, (_a_ann, a_has_def) in a_kw.items():
                if name not in b_kw and not a_has_def:
                    return "breaking"

            if b_args.vararg is not None:
                if a_args.vararg is None or _arg_ann(b_args.vararg) != _arg_ann(a_args.vararg):
                    return "breaking"
            if b_args.kwarg is not None:
                if a_args.kwarg is None or _arg_ann(b_args.kwarg) != _arg_ann(a_args.kwarg):
                    return "breaking"

            return "compatible_extension"

    if b_inputs == a_inputs:
        return "none"

    b_reg, b_vararg, b_kwarg = _split_input_params(b_inputs)
    a_reg, a_vararg, a_kwarg = _split_input_params(a_inputs)

    if len(a_reg) < len(b_reg):
        return "breaking"

    for bp, ap in zip(b_reg, a_reg):
        if bp.get("name") != ap.get("name"):
            return "breaking"
        if (bp.get("type") or "any") != (ap.get("type") or "any"):
            return "breaking"
        if bp.get("default") is not None and ap.get("default") is None:
            return "breaking"

    # Any newly appended trailing parameter without a default is breaking
    for ap in a_reg[len(b_reg) :]:
        if ap.get("default") is None:
            return "breaking"

    if b_vararg is not None:
        if a_vararg is None or (b_vararg.get("type") or "any") != (a_vararg.get("type") or "any"):
            return "breaking"
    if b_kwarg is not None:
        if a_kwarg is None or (b_kwarg.get("type") or "any") != (a_kwarg.get("type") or "any"):
            return "breaking"

    return "compatible_extension"


class FlowGraphDiffer:
    """Computes a merged Before/After DiffFlowGraph with Ghost Deletions and patches."""

    def __init__(
        self,
        before_file: Path,
        after_file: Path,
        before_root: Optional[Path] = None,
        after_root: Optional[Path] = None,
        follow_imports: bool = False,
        max_depth: int = 0,
        diff_mode: str = "snapshot",
        use_ignore_files: bool = True,
        strict_contracts: bool = False,
    ) -> None:
        self.before_file = before_file.resolve()
        self.after_file = after_file.resolve()
        self._explicit_before_root = before_root.resolve() if before_root is not None else None
        self._explicit_after_root = after_root.resolve() if after_root is not None else None
        self.before_root = (
            self._explicit_before_root
            if self._explicit_before_root is not None
            else (self.before_file if self.before_file.is_dir() else self.before_file.parent)
        )
        self.after_root = (
            self._explicit_after_root
            if self._explicit_after_root is not None
            else (self.after_file if self.after_file.is_dir() else self.after_file.parent)
        )
        self.follow_imports = bool(follow_imports)
        self.max_depth = max_depth
        self.diff_mode = diff_mode
        self.use_ignore_files = bool(use_ignore_files)
        self.strict_contracts = bool(strict_contracts)

    def _rel_file_key(self, file_posix: str, side: str) -> str:
        p = Path(file_posix).resolve()
        both_files = self.before_file.is_file() and self.after_file.is_file()
        if both_files and side == "before" and p == self.before_file:
            # Always align primary root file directly even if temp filename differs
            try:
                return self.after_file.relative_to(self.after_root).as_posix()
            except ValueError:
                return self.after_file.name
        if both_files and side == "after" and p == self.after_file:
            try:
                return self.after_file.relative_to(self.after_root).as_posix()
            except ValueError:
                return self.after_file.name

        root = self.before_root if side == "before" else self.after_root
        try:
            return p.relative_to(root).as_posix()
        except ValueError:
            return p.name

    def _map_before_to_after_posix(self, before_posix: str) -> str:
        p = Path(before_posix).resolve()
        if self.before_file.is_file() and self.after_file.is_file() and p == self.before_file:
            return self.after_file.as_posix()
        rel = self._rel_file_key(before_posix, "before")
        return (self.after_root / rel).resolve().as_posix()

    def diff(self) -> Dict[str, Any]:
        is_cpp_mode = is_cpp_target(self.after_file) or is_cpp_target(self.before_file)
        if is_cpp_mode:
            before_analyzer: Any = CppFlowAnalyzer(
                root_file=self.before_file,
                follow_imports=self.follow_imports,
                max_depth=self.max_depth,
                use_ignore_files=self.use_ignore_files,
                project_root=self._explicit_before_root or (self.before_file if self.before_file.is_dir() else None),
            )
            after_analyzer: Any = CppFlowAnalyzer(
                root_file=self.after_file,
                follow_imports=self.follow_imports,
                max_depth=self.max_depth,
                use_ignore_files=self.use_ignore_files,
                project_root=self._explicit_after_root or (self.after_file if self.after_file.is_dir() else None),
            )
        else:
            before_analyzer = FlowAnalyzer(
                root_file=self.before_file,
                follow_imports=self.follow_imports,
                max_depth=self.max_depth,
                use_ignore_files=self.use_ignore_files,
                project_root=self._explicit_before_root or (self.before_file if self.before_file.is_dir() else None),
            )
            after_analyzer = FlowAnalyzer(
                root_file=self.after_file,
                follow_imports=self.follow_imports,
                max_depth=self.max_depth,
                use_ignore_files=self.use_ignore_files,
                project_root=self._explicit_after_root or (self.after_file if self.after_file.is_dir() else None),
            )
        before_graph = before_analyzer.analyze()
        after_graph = after_analyzer.analyze()

        before_sources: Dict[str, str] = {
            posix: mod.source for posix, mod in before_analyzer.modules.items()
        }
        after_sources: Dict[str, str] = {
            posix: mod.source for posix, mod in after_analyzer.modules.items()
        }

        before_spans: Dict[str, Dict[int, Tuple[int, int]]] = {}
        after_spans: Dict[str, Dict[int, Tuple[int, int]]] = {}
        after_body_inserts: Dict[str, Dict[int, int]] = {}
        if not is_cpp_mode:
            for posix, src in before_sources.items():
                spans, _ = _build_decorator_aware_spans(src, posix)
                before_spans[posix] = spans
            for posix, src in after_sources.items():
                spans, body_ins = _build_decorator_aware_spans(src, posix)
                after_spans[posix] = spans
                after_body_inserts[posix] = body_ins

        def get_true_span(node: Dict[str, Any], side: str) -> Tuple[int, int]:
            f = node.get("file", "")
            ln = max(1, int(node.get("line", 1) or 1))
            end_ln = max(ln, int(node.get("endLine", ln) or ln))
            table = before_spans.get(f, {}) if side == "before" else after_spans.get(f, {})
            if ln in table:
                ts, te = table[ln]
                return ts, max(te, end_ln)
            return ln, end_ln

        def get_node_code(node: Dict[str, Any], side: str) -> str:
            if node.get("kind") in ("library", "ext_input", "ext_output"):
                f = node.get("file", "")
                ln = max(1, int(node.get("line", 1) or 1))
                src = before_sources.get(f, "") if side == "before" else after_sources.get(f, "")
                return _extract_lines(src, ln, ln)
            f = node.get("file", "")
            src = before_sources.get(f, "") if side == "before" else after_sources.get(f, "")
            s, e = get_true_span(node, side)
            return _extract_lines(src, s, e)

        # Track ID mappings: before_node_id -> merged_node_id
        before_to_merged_id: Dict[str, str] = {}
        used_ids: Set[str] = set()

        def collect_after_ids(nodes: List[Dict[str, Any]]) -> None:
            for n in nodes:
                used_ids.add(n["id"])
                collect_after_ids(n.get("children", []))

        collect_after_ids(after_graph.get("nodes", []))

        def alloc_ghost_id(orig_id: str) -> str:
            cand = f"ghost:{orig_id}"
            if cand not in used_ids:
                used_ids.add(cand)
                return cand
            idx = 2
            while f"{cand}#{idx}" in used_ids:
                idx += 1
            final = f"{cand}#{idx}"
            used_ids.add(final)
            return final

        # Precompute original incident edge counts in Before for deleted-impact info
        before_in_count: Dict[str, int] = {}
        before_out_count: Dict[str, int] = {}
        for e in before_graph.get("edges", []):
            before_out_count[e["source"]] = before_out_count.get(e["source"], 0) + 1
            before_in_count[e["target"]] = before_in_count.get(e["target"], 0) + 1

        def match_key_primary(node: Dict[str, Any], side: str) -> Tuple[str, str, str, str]:
            kind = node.get("kind", "")
            ident = node.get("qualifiedName") or node.get("label") or node.get("id", "")
            if kind == "folder":
                return ("", "folder", "", ident)
            rel_f = self._rel_file_key(node.get("file", ""), side)
            sub = node.get("subkind") or ""
            if kind == "module":
                ident = rel_f
            return (rel_f, kind, sub, ident)

        def match_key_fallback(node: Dict[str, Any], side: str) -> Tuple[str, str, str]:
            kind = node.get("kind", "")
            ident = node.get("qualifiedName") or node.get("label") or node.get("id", "")
            if kind == "folder":
                return ("", "folder", ident)
            rel_f = self._rel_file_key(node.get("file", ""), side)
            if kind == "module":
                ident = rel_f
            return (rel_f, kind, ident)

        def compute_changed_fields(b_node: Dict[str, Any], a_node: Dict[str, Any], b_code: str, a_code: str) -> List[str]:
            changed: List[str] = []
            if (b_node.get("signature") or "") != (a_node.get("signature") or ""):
                changed.append("signature")
            if (b_node.get("inputs") or []) != (a_node.get("inputs") or []):
                changed.append("inputs")
            if (b_node.get("outputs") or []) != (a_node.get("outputs") or []):
                changed.append("outputs")
            if (b_node.get("stateReads") or []) != (a_node.get("stateReads") or []) or (
                b_node.get("stateWrites") or []
            ) != (a_node.get("stateWrites") or []):
                changed.append("self.* state")
            if (b_node.get("calls") or []) != (a_node.get("calls") or []):
                changed.append("calls")
            if (b_node.get("docstring") or "") != (a_node.get("docstring") or ""):
                changed.append("docstring")
            if _normalize_code_for_compare(b_code) != _normalize_code_for_compare(a_code):
                if not changed or "body" not in changed:
                    changed.append("body")
            return changed

        def mark_added_subtree(node: Dict[str, Any]) -> None:
            a_code = "" if node.get("kind") == "folder" else get_node_code(node, "after")
            s_ln, e_ln = get_true_span(node, "after")
            a_file = node.get("file", self.after_file.as_posix())
            a_src = after_sources.get(a_file, "")
            if is_cpp_mode:
                a_lines = a_src.splitlines()
                indent = _leading_indent(a_lines[s_ln - 1]) if 1 <= s_ln <= len(a_lines) else ""
                needs_pass = False
            else:
                needs_pass, indent = _would_empty_parent_suite(a_src, s_ln, e_ln)
            remove_patch = None
            if node.get("kind") not in ("folder", "module", "library", "ext_input", "ext_output") and not (
                node.get("kind") == "logic_step" and node.get("subkind") == "params"
            ):
                remove_patch = {
                    "action": "delete",
                    "targetFile": a_file,
                    "startLine": s_ln,
                    "endLine": e_ln,
                    "replaceWithPass": needs_pass,
                    "indent": indent,
                }
            node["diff"] = {
                "status": "added",
                "changedFields": ["added"],
                "beforeCode": "",
                "afterCode": a_code,
                "unifiedDiff": _make_unified_diff("", a_code, node.get("qualifiedName") or node.get("label", "node")),
                "removePatch": remove_patch,
            }
            for child in node.get("children", []):
                mark_added_subtree(child)

        def build_ghost_subtree(
            b_node: Dict[str, Any],
            parent_merged_id: Optional[str],
            depth: int,
            insert_after_line: int,
            ancestor_deleted: bool,
            parent_restore_patch: Optional[Dict[str, Any]],
        ) -> Dict[str, Any]:
            ghost = copy.deepcopy(b_node)
            old_id = b_node["id"]
            new_id = alloc_ghost_id(old_id)
            before_to_merged_id[old_id] = new_id

            mapped_file = self._map_before_to_after_posix(b_node.get("file", ""))
            b_code = "" if b_node.get("kind") == "folder" else get_node_code(b_node, "before")
            s_ln, e_ln = get_true_span(b_node, "before")

            ghost["id"] = new_id
            ghost["originalBeforeId"] = old_id
            ghost["parentId"] = parent_merged_id
            ghost["depth"] = depth
            ghost["file"] = mapped_file
            ghost["isGhostDeleted"] = True

            can_patch = b_node.get("kind") not in ("folder", "module", "library", "ext_input", "ext_output") and not (
                b_node.get("kind") == "logic_step" and b_node.get("subkind") == "params"
            )
            if ancestor_deleted and parent_restore_patch is not None:
                restore_patch = dict(parent_restore_patch)
                restore_patch["restoresEnclosingBlock"] = True
            elif can_patch and b_code.strip():
                restore_patch = {
                    "action": "insert",
                    "targetFile": mapped_file,
                    "insertAfterLine": max(0, insert_after_line),
                    "beforeStartLine": s_ln,
                    "beforeEndLine": e_ln,
                    "text": b_code,
                    "restoresEnclosingBlock": False,
                }
            else:
                restore_patch = None

            ghost["diff"] = {
                "status": "deleted",
                "changedFields": ["deleted"],
                "beforeCode": b_code,
                "afterCode": "",
                "unifiedDiff": _make_unified_diff(b_code, "", b_node.get("qualifiedName") or b_node.get("label", "node")),
                "brokenInCount": before_in_count.get(old_id, 0),
                "brokenOutCount": before_out_count.get(old_id, 0),
                "restorePatch": restore_patch,
            }

            raw_children = b_node.get("children", []) or []
            ghost_children: List[Dict[str, Any]] = []
            for b_child in raw_children:
                ghost_children.append(
                    build_ghost_subtree(
                        b_child,
                        parent_merged_id=new_id,
                        depth=depth + 1,
                        insert_after_line=insert_after_line,
                        ancestor_deleted=True,
                        parent_restore_patch=restore_patch,
                    )
                )
            ghost["children"] = ghost_children
            return ghost

        def align_children(
            before_list: List[Dict[str, Any]],
            after_list: List[Dict[str, Any]],
            after_parent: Optional[Dict[str, Any]],
            depth: int,
        ) -> List[Dict[str, Any]]:
            """Match Before & After sibling lists, recursively diff matched pairs,
            mark unmatched After nodes as `added`, and interleave unmatched Before
            nodes as `deleted` Ghost Boxes anchored to exact `After` insertion lines.
            """
            matched_b_to_a: Dict[int, int] = {}
            matched_a_to_b: Dict[int, int] = {}

            # Separate logic_step sequence matching vs named symbol matching
            b_logic_idxs = [i for i, n in enumerate(before_list) if n.get("kind") == "logic_step"]
            a_logic_idxs = [i for i, n in enumerate(after_list) if n.get("kind") == "logic_step"]

            # 1. Named / container / boundary nodes: match by USR (C/C++), then primary key, then fallback key
            b_named_idxs = [i for i in range(len(before_list)) if i not in b_logic_idxs]
            a_named_idxs = [i for i in range(len(after_list)) if i not in a_logic_idxs]

            a_buckets_usr: Dict[str, List[int]] = {}
            for ai in a_named_idxs:
                usr = after_list[ai].get("usr")
                if isinstance(usr, str) and usr:
                    a_buckets_usr.setdefault(usr, []).append(ai)

            for bi in b_named_idxs:
                usr = before_list[bi].get("usr")
                if isinstance(usr, str) and usr:
                    bucket = a_buckets_usr.get(usr)
                    if bucket:
                        ai = bucket.pop(0)
                        matched_b_to_a[bi] = ai
                        matched_a_to_b[ai] = bi

            a_buckets_primary: Dict[Tuple[str, str, str, str], List[int]] = {}
            for ai in a_named_idxs:
                if ai in matched_a_to_b:
                    continue
                k = match_key_primary(after_list[ai], "after")
                a_buckets_primary.setdefault(k, []).append(ai)

            for bi in b_named_idxs:
                if bi in matched_b_to_a:
                    continue
                k = match_key_primary(before_list[bi], "before")
                bucket = a_buckets_primary.get(k)
                if bucket:
                    ai = bucket.pop(0)
                    matched_b_to_a[bi] = ai
                    matched_a_to_b[ai] = bi

            # Fallback pass (when subkind/decorator changed)
            a_buckets_fallback: Dict[Tuple[str, str, str], List[int]] = {}
            for ai in a_named_idxs:
                if ai in matched_a_to_b:
                    continue
                fk = match_key_fallback(after_list[ai], "after")
                a_buckets_fallback.setdefault(fk, []).append(ai)

            for bi in b_named_idxs:
                if bi in matched_b_to_a:
                    continue
                fk = match_key_fallback(before_list[bi], "before")
                bucket = a_buckets_fallback.get(fk)
                if bucket:
                    ai = bucket.pop(0)
                    matched_b_to_a[bi] = ai
                    matched_a_to_b[ai] = bi

            # 2. SequenceMatcher for logic_step siblings inside the same parent
            if b_logic_idxs and a_logic_idxs:
                b_tokens = [
                    (before_list[i].get("subkind") or "", before_list[i].get("label") or "")
                    for i in b_logic_idxs
                ]
                a_tokens = [
                    (after_list[i].get("subkind") or "", after_list[i].get("label") or "")
                    for i in a_logic_idxs
                ]
                sm = difflib.SequenceMatcher(a=b_tokens, b=a_tokens, autojunk=False)
                for tag, i1, i2, j1, j2 in sm.get_opcodes():
                    if tag == "equal":
                        for offset in range(i2 - i1):
                            bi = b_logic_idxs[i1 + offset]
                            ai = a_logic_idxs[j1 + offset]
                            matched_b_to_a[bi] = ai
                            matched_a_to_b[ai] = bi
                    elif tag == "replace":
                        # Pair up edited steps of identical subkind (e.g. modified condition/compute_group)
                        b_sub = b_logic_idxs[i1:i2]
                        a_sub = list(a_logic_idxs[j1:j2])
                        for bi in b_sub:
                            b_sk = before_list[bi].get("subkind")
                            cand_ai = next(
                                (ai for ai in a_sub if after_list[ai].get("subkind") == b_sk),
                                None,
                            )
                            if cand_ai is not None:
                                a_sub.remove(cand_ai)
                                matched_b_to_a[bi] = cand_ai
                                matched_a_to_b[cand_ai] = bi

            # Determine default anchor line at start of parent body
            default_insert_after = 0
            parent_id: Optional[str] = None
            if after_parent is not None:
                parent_id = after_parent["id"]
                pf = after_parent.get("file", "")
                p_line = int(after_parent.get("line", 1) or 1)
                if after_parent.get("kind") == "module":
                    if is_cpp_mode:
                        default_insert_after = 0
                    else:
                        # After module docstring if present, else 0
                        p_src = after_sources.get(pf, "")
                        try:
                            p_tree = ast.parse(p_src) if p_src else None
                        except SyntaxError:
                            p_tree = None
                        if p_tree and p_tree.body and _is_docstring_stmt(p_tree.body[0]):
                            default_insert_after = int(
                                getattr(p_tree.body[0], "end_lineno", p_tree.body[0].lineno) or 0
                            )
                        else:
                            default_insert_after = 0
                else:
                    default_insert_after = after_body_inserts.get(pf, {}).get(p_line, p_line)

            # Process matched and added After nodes first
            processed_after: Dict[int, Dict[str, Any]] = {}
            for ai, a_node in enumerate(after_list):
                node_copy = copy.deepcopy(a_node)
                node_copy["parentId"] = parent_id
                node_copy["depth"] = depth

                if ai in matched_a_to_b:
                    bi = matched_a_to_b[ai]
                    b_node = before_list[bi]
                    before_to_merged_id[b_node["id"]] = node_copy["id"]

                    # Recurse into children first so we know if descendants changed
                    merged_kids = align_children(
                        b_node.get("children", []) or [],
                        node_copy.get("children", []) or [],
                        after_parent=node_copy,
                        depth=depth + 1,
                    )
                    node_copy["children"] = merged_kids

                    b_code = "" if node_copy.get("kind") == "folder" else get_node_code(b_node, "before")
                    a_code = "" if node_copy.get("kind") == "folder" else get_node_code(node_copy, "after")
                    child_has_changes = any(
                        (c.get("diff", {}).get("status") != "unchanged") for c in merged_kids
                    )
                    contract_change_kind = "none"
                    if node_copy.get("kind") == "folder":
                        changed_fields = []
                        status = "modified" if child_has_changes else "unchanged"
                    elif node_copy.get("kind") == "module":
                        changed_fields = []
                        if (b_node.get("docstring") or "") != (node_copy.get("docstring") or ""):
                            changed_fields.append("docstring")
                        status = "modified" if (changed_fields or child_has_changes) else "unchanged"
                    else:
                        changed_fields = compute_changed_fields(b_node, node_copy, b_code, a_code)
                        status = "modified" if changed_fields else "unchanged"
                        if status == "modified" and node_copy.get("kind") in ("function", "method", "class"):
                            contract_change_kind = _classify_contract_change(b_node, node_copy)

                    revert_patch = None
                    if status == "modified" and node_copy.get("kind") not in (
                        "folder",
                        "module",
                        "library",
                        "ext_input",
                        "ext_output",
                    ) and not (
                        node_copy.get("kind") == "logic_step" and node_copy.get("subkind") == "params"
                    ):
                        s_ln, e_ln = get_true_span(node_copy, "after")
                        revert_patch = {
                            "action": "replace",
                            "targetFile": node_copy.get("file", self.after_file.as_posix()),
                            "startLine": s_ln,
                            "endLine": e_ln,
                            "text": b_code,
                        }

                    diff_payload: Dict[str, Any] = {
                        "status": status,
                        "changedFields": changed_fields,
                        "hasChildChanges": child_has_changes,
                        "beforeCode": b_code if status == "modified" else "",
                        "afterCode": a_code if status == "modified" else "",
                        "unifiedDiff": (
                            _make_unified_diff(
                                b_code,
                                a_code,
                                node_copy.get("qualifiedName") or node_copy.get("label", "node"),
                            )
                            if status == "modified" and (b_code or a_code)
                            else ""
                        ),
                        "revertPatch": revert_patch,
                    }
                    if status == "modified" and node_copy.get("kind") in ("function", "method", "class"):
                        diff_payload["contractChangeKind"] = contract_change_kind
                    node_copy["diff"] = diff_payload
                else:
                    mark_added_subtree(node_copy)

                processed_after[ai] = node_copy

            # Interleave unmatched Before nodes (Deleted Ghost Boxes) right after their preceding anchor
            ghosts_before_first: List[Dict[str, Any]] = []
            ghosts_after_ai: Dict[int, List[Dict[str, Any]]] = {}

            last_matched_ai: Optional[int] = None
            last_anchor_line = default_insert_after

            for bi, b_node in enumerate(before_list):
                if bi in matched_b_to_a:
                    last_matched_ai = matched_b_to_a[bi]
                    _, end_ln = get_true_span(after_list[last_matched_ai], "after")
                    last_anchor_line = end_ln
                else:
                    ghost = build_ghost_subtree(
                        b_node,
                        parent_merged_id=parent_id,
                        depth=depth,
                        insert_after_line=last_anchor_line,
                        ancestor_deleted=False,
                        parent_restore_patch=None,
                    )
                    if last_matched_ai is None:
                        ghosts_before_first.append(ghost)
                    else:
                        ghosts_after_ai.setdefault(last_matched_ai, []).append(ghost)

            merged_list: List[Dict[str, Any]] = list(ghosts_before_first)
            for ai in range(len(after_list)):
                merged_list.append(processed_after[ai])
                if ai in ghosts_after_ai:
                    merged_list.extend(ghosts_after_ai[ai])

            return merged_list

        merged_top_nodes = align_children(
            before_graph.get("nodes", []) or [],
            after_graph.get("nodes", []) or [],
            after_parent=None,
            depth=0,
        )

        # Index all merged nodes
        merged_node_by_id: Dict[str, Dict[str, Any]] = {}

        def index_merged(nodes: List[Dict[str, Any]]) -> None:
            for n in nodes:
                merged_node_by_id[n["id"]] = n
                index_merged(n.get("children", []))

        index_merged(merged_top_nodes)

        # Merge edges: After edges (unchanged / added) + Before deleted ghost edges
        before_edge_sigs: Set[Tuple[str, str, str]] = set()
        mapped_before_edges: List[Dict[str, Any]] = []
        for be in before_graph.get("edges", []):
            m_src = before_to_merged_id.get(be["source"])
            m_tgt = before_to_merged_id.get(be["target"])
            if not m_src or not m_tgt:
                continue
            if m_src not in merged_node_by_id or m_tgt not in merged_node_by_id:
                continue
            sig = (m_src, m_tgt, be["kind"])
            before_edge_sigs.add(sig)
            mapped_before_edges.append((sig, be, m_src, m_tgt))

        merged_edges: List[Dict[str, Any]] = []
        after_edge_sigs: Set[Tuple[str, str, str]] = set()

        for ae in after_graph.get("edges", []):
            src = ae["source"]
            tgt = ae["target"]
            if src not in merged_node_by_id or tgt not in merged_node_by_id:
                continue
            sig = (src, tgt, ae["kind"])
            after_edge_sigs.add(sig)
            e_copy = copy.deepcopy(ae)
            src_status = merged_node_by_id[src].get("diff", {}).get("status", "unchanged")
            tgt_status = merged_node_by_id[tgt].get("diff", {}).get("status", "unchanged")
            if sig not in before_edge_sigs or src_status == "added" or tgt_status == "added":
                e_copy["diffStatus"] = "added"
            else:
                e_copy["diffStatus"] = "unchanged"
            merged_edges.append(e_copy)

        seen_deleted_sigs: Set[Tuple[str, str, str]] = set()
        ghost_edge_idx = 1
        for sig, be, m_src, m_tgt in mapped_before_edges:
            if sig in after_edge_sigs or sig in seen_deleted_sigs:
                continue
            seen_deleted_sigs.add(sig)
            ge = copy.deepcopy(be)
            ge["id"] = f"edge:deleted:{be['kind']}:{ghost_edge_idx}"
            ghost_edge_idx += 1
            ge["source"] = m_src
            ge["target"] = m_tgt
            ge["diffStatus"] = "deleted"
            merged_edges.append(ge)

        # Recompute exact inDegree / outDegree / externalInDegree / externalOutDegree
        # and breaking contract alerts so all FlowGraph v1.0 invariants hold
        for n in merged_node_by_id.values():
            n["metrics"]["inDegree"] = 0
            n["metrics"]["outDegree"] = 0
            n["metrics"]["externalInDegree"] = 0
            n["metrics"]["externalOutDegree"] = 0

        def merged_ancestors(nid: str) -> Set[str]:
            res: Set[str] = set()
            cur: Optional[str] = nid
            while cur is not None:
                res.add(cur)
                cur = merged_node_by_id[cur].get("parentId") if cur in merged_node_by_id else None
            return res

        incoming_callers: Dict[str, int] = {}
        for e in merged_edges:
            src_id = e["source"]
            tgt_id = e["target"]
            merged_node_by_id[src_id]["metrics"]["outDegree"] += 1
            merged_node_by_id[tgt_id]["metrics"]["inDegree"] += 1

            if e["kind"] == "call_flow":
                incoming_callers[tgt_id] = incoming_callers.get(tgt_id, 0) + 1

            anc_src = merged_ancestors(src_id)
            anc_tgt = merged_ancestors(tgt_id)
            for u in anc_src - anc_tgt:
                merged_node_by_id[u]["metrics"]["externalOutDegree"] += 1
            for v in anc_tgt - anc_src:
                merged_node_by_id[v]["metrics"]["externalInDegree"] += 1

        breaking_contract_count = 0
        strict_breaking_contract_count = 0
        for nid, n in merged_node_by_id.items():
            d_obj = n.get("diff")
            if d_obj and d_obj.get("status") == "modified" and n["kind"] in ("function", "method", "class"):
                c_kind = d_obj.get("contractChangeKind", "none")
                callers = incoming_callers.get(nid, 0)
                is_strict_breaking = (callers >= 1) and (c_kind in ("breaking", "compatible_extension"))
                is_smart_breaking = (callers >= 1) and (c_kind == "breaking")
                is_breaking = is_strict_breaking if self.strict_contracts else is_smart_breaking
                d_obj["incomingCallerCount"] = callers
                d_obj["isStrictBreakingContract"] = is_strict_breaking
                d_obj["isBreakingContract"] = is_breaking
                if is_breaking:
                    breaking_contract_count += 1
                if is_strict_breaking:
                    strict_breaking_contract_count += 1

        counts = {"added": 0, "modified": 0, "deleted": 0, "unchanged": 0}
        kind_counts: Dict[str, int] = {}
        max_depth_obs = 0

        for n in merged_node_by_id.values():
            st = n.get("diff", {}).get("status", "unchanged")
            counts[st] = counts.get(st, 0) + 1
            k = n["kind"]
            kind_counts[k] = kind_counts.get(k, 0) + 1
            if n["depth"] > max_depth_obs:
                max_depth_obs = n["depth"]

        added_edges = sum(1 for e in merged_edges if e.get("diffStatus") == "added")
        deleted_edges = sum(1 for e in merged_edges if e.get("diffStatus") == "deleted")
        feedback_count = sum(1 for e in merged_edges if e.get("is_feedback"))

        return {
            "schemaVersion": SCHEMA_VERSION,
            "language": after_graph.get("language", LANGUAGE),
            "rootFile": after_graph["rootFile"],
            "analyzedFiles": after_graph["analyzedFiles"],
            "followImports": self.follow_imports,
            "maxDepthConfigured": self.max_depth,
            "generatedAt": _now_utc_iso(),
            "diagnostics": after_graph.get("diagnostics", []),
            "diffMode": self.diff_mode,
            "strictContracts": self.strict_contracts,
            "diffSummary": {
                "addedNodes": counts["added"],
                "modifiedNodes": counts["modified"],
                "deletedNodes": counts["deleted"],
                "unchangedNodes": counts["unchanged"],
                "addedEdges": added_edges,
                "deletedEdges": deleted_edges,
                "breakingContractCount": breaking_contract_count,
                "strictBreakingContractCount": strict_breaking_contract_count,
                "hasChanges": (counts["added"] + counts["modified"] + counts["deleted"]) > 0,
            },
            "nodes": merged_top_nodes,
            "edges": merged_edges,
            "summary": {
                "totalFiles": len(after_graph.get("analyzedFiles", [])),
                "totalNodes": len(merged_node_by_id),
                "totalEdges": len(merged_edges),
                "maxDepthObserved": max_depth_obs,
                "feedbackEdgeCount": feedback_count,
                "kindCounts": kind_counts,
            },
        }


def _parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="graph_diff.py",
        description="Compute structural Before/After DiffFlowGraph JSON with Deleted Ghost Boxes.",
    )
    parser.add_argument("--before", required=True, help="Path to Baseline ('Before') Python file or directory.")
    parser.add_argument("--after", required=True, help="Path to Current ('After') Python file or directory.")
    parser.add_argument("--before-root", default="", help="Optional project root for Baseline files.")
    parser.add_argument("--after-root", default="", help="Optional project root for Current files.")
    parser.add_argument("--diff-mode", default="snapshot", choices=["snapshot", "git"], help="Diff source label.")
    parser.add_argument("--follow-imports", action="store_true", default=False, help="Follow local imports.")
    parser.add_argument("--max-depth", type=int, default=0, help="Maximum depth (0 = unlimited).")
    parser.add_argument(
        "--no-ignore",
        action="store_true",
        default=False,
        help="Disable .gitignore / .blockdiveignore and built-in directory ignore rules.",
    )
    parser.add_argument(
        "--strict-contracts",
        action="store_true",
        default=False,
        help="Flag any inputs/outputs change with >= 1 caller as a breaking contract change.",
    )
    parser.add_argument("--pretty", action="store_true", default=False, help="Pretty-print JSON.")
    args = parser.parse_args(argv)
    if args.max_depth < 0:
        parser.error("--max-depth must be >= 0")
    return args


def main(argv: Optional[List[str]] = None) -> int:
    args = _parse_args(argv)
    before_p = Path(args.before)
    after_p = Path(args.after)
    for label, p in (("--before", before_p), ("--after", after_p)):
        if not p.exists() or not (p.is_file() or p.is_dir()):
            print(f"Error: {label} path does not exist or is neither file nor directory: {p}", file=sys.stderr)
            return 1

    differ = FlowGraphDiffer(
        before_file=before_p,
        after_file=after_p,
        before_root=Path(args.before_root) if args.before_root else None,
        after_root=Path(args.after_root) if args.after_root else None,
        follow_imports=bool(args.follow_imports),
        max_depth=int(args.max_depth),
        diff_mode=str(args.diff_mode),
        use_ignore_files=not bool(args.no_ignore),
        strict_contracts=bool(args.strict_contracts),
    )
    merged = differ.diff()
    indent = 2 if args.pretty else None
    sys.stdout.write(json.dumps(merged, indent=indent) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
