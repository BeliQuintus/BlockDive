#!/usr/bin/env python3
"""BlockDive — C & C++ FlowGraph Analyzer Plugin.

Stdlib-only analyzer (Python >= 3.9) producing canonical FlowGraph v1.0 JSON
with identical IR semantics to `ast_analyzer.py`:
- Optional Clang AST JSON / `libclang` backend when Clang is available on disk
  (`--clang-path`, `CLANG_PATH`, `PATH`, standard LLVM dirs, `LIBCLANG_PATH`).
- Complete pure-stdlib C/C++ fallback parser that runs 100% offline with zero
  third-party dependencies when Clang is unavailable.
- Automatic `compile_commands.json` discovery and `-I`/`-isystem`/`-D` parsing.
- Clang-compatible USR generation (`c:@F@...`, `c:@S@...`, `c:@N@...`) and
  automatic `.h`/`.hpp` declaration ↔ `.c`/`.cpp` definition pairing.
- Recursive nesting (`folder` -> `module` -> `class` -> `method`/`function` ->
  `logic_step`), member `state_feedback` loops, recursive cycle flagging,
  typed local/member method resolution, boundary I/O detection, `--max-depth`
  truncation with ancestor edge lifting, and exact degree/importance metrics.
"""

from __future__ import annotations

import argparse
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
from typing import Any, Dict, List, Optional, Set, Tuple

_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from ignore_matcher import IgnoreMatcher  # noqa: E402

SCHEMA_VERSION = "1.0"

C_EXTENSIONS: Set[str] = {".c"}
CPP_SOURCE_EXTENSIONS: Set[str] = {".cpp", ".cc", ".cxx", ".c++"}
HEADER_EXTENSIONS: Set[str] = {".h", ".hpp", ".hh", ".hxx", ".h++"}
ALL_CPP_EXTENSIONS: Set[str] = C_EXTENSIONS | CPP_SOURCE_EXTENSIONS | HEADER_EXTENSIONS

_CPP_KEYWORDS: Set[str] = {
    "alignas", "alignof", "and", "and_eq", "asm", "auto", "bitand", "bitor",
    "bool", "break", "case", "catch", "char", "char8_t", "char16_t", "char32_t",
    "class", "compl", "concept", "const", "consteval", "constexpr", "constinit",
    "const_cast", "continue", "co_await", "co_return", "co_yield", "decltype",
    "default", "delete", "do", "double", "dynamic_cast", "else", "enum",
    "explicit", "export", "extern", "false", "float", "for", "friend", "goto",
    "if", "inline", "int", "long", "mutable", "namespace", "new", "noexcept",
    "not", "not_eq", "nullptr", "operator", "or", "or_eq", "private", "protected",
    "public", "register", "reinterpret_cast", "requires", "return", "short",
    "signed", "sizeof", "static", "static_assert", "static_cast", "struct",
    "switch", "template", "this", "thread_local", "throw", "true", "try",
    "typedef", "typeid", "typename", "union", "unsigned", "using", "virtual",
    "void", "volatile", "wchar_t", "while", "xor", "xor_eq", "override", "final",
    "NULL", "std",
}

_EXT_INPUT_PATTERNS: Dict[str, str] = {
    "cin": "std::cin",
    "std::cin": "std::cin",
    "scanf": "scanf",
    "fscanf": "fscanf",
    "getchar": "getchar",
    "fgets": "fgets",
    "getline": "getline",
    "std::getline": "std::getline",
    "getenv": "getenv",
    "std::getenv": "std::getenv",
    "fopen": "fopen",
    "fread": "fread",
    "ifstream": "ifstream",
    "std::ifstream": "std::ifstream",
    "sqlite3_open": "sqlite3_open",
    "sqlite3_prepare": "sqlite3_prepare",
    "sqlite3_prepare_v2": "sqlite3_prepare_v2",
    "recv": "recv",
    "read": "read",
}

_EXT_OUTPUT_PATTERNS: Dict[str, str] = {
    "cout": "std::cout",
    "std::cout": "std::cout",
    "cerr": "std::cerr",
    "std::cerr": "std::cerr",
    "clog": "std::clog",
    "std::clog": "std::clog",
    "printf": "printf",
    "fprintf": "fprintf",
    "puts": "puts",
    "putchar": "putchar",
    "fwrite": "fwrite",
    "ofstream": "ofstream",
    "std::ofstream": "std::ofstream",
    "sqlite3_exec": "sqlite3_exec",
    "sqlite3_step": "sqlite3_step",
    "send": "send",
    "write": "write",
    "syslog": "syslog",
    "spdlog::info": "spdlog",
    "spdlog::warn": "spdlog",
    "spdlog::error": "spdlog",
    "LOG_INFO": "log",
    "LOG_ERROR": "log",
}

_CONTROL_KEYWORDS: Set[str] = {"if", "else", "for", "while", "switch", "do", "try", "catch"}


def _now_utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _slugify(text: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9_.-]+", "_", text).strip("_")
    return slug or "item"


def is_cpp_target(path: Path) -> bool:
    """Return True if `path` is a C/C++ file, `compile_commands.json`, or dir with C/C++ sources."""
    p = Path(path)
    if p.name == "compile_commands.json":
        return True
    if p.is_file():
        return p.suffix.lower() in ALL_CPP_EXTENSIONS
    if p.is_dir():
        if (p / "compile_commands.json").exists():
            return True
        ignored = {".git", ".venv", "venv", "node_modules", "__pycache__", "dist", "previews"}
        cpp_count = 0
        py_count = 0
        for root, dirs, files in os.walk(p):
            dirs[:] = [d for d in dirs if d not in ignored]
            for fn in files:
                ext = Path(fn).suffix.lower()
                if ext in ALL_CPP_EXTENSIONS:
                    cpp_count += 1
                elif ext == ".py":
                    py_count += 1
            if cpp_count > 0 and py_count == 0 and (root != str(p) or cpp_count >= 1):
                # Keep checking only if py_count might still dominate
                pass
            if cpp_count + py_count > 50:
                break
        if cpp_count > 0 and cpp_count >= py_count:
            return True
    return False


# ---------------------------------------------------------------------------
# Clang / libclang discovery & compile_commands.json loader
# ---------------------------------------------------------------------------

def discover_clang(explicit_path: Optional[str] = None) -> Optional[str]:
    """Locate a clang++ / clang executable if installed on this machine."""
    candidates: List[str] = []
    if explicit_path:
        candidates.append(explicit_path)
    env_path = os.environ.get("CLANG_PATH")
    if env_path:
        candidates.append(env_path)
    for name in ("clang++", "clang"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    if os.name == "nt":
        for p in (
            r"C:\Program Files\LLVM\bin\clang++.exe",
            r"C:\Program Files\LLVM\bin\clang.exe",
            r"C:\Program Files (x86)\LLVM\bin\clang++.exe",
        ):
            candidates.append(p)
    for cand in candidates:
        if cand and Path(cand).is_file():
            return str(Path(cand))
    return None


def _discover_libclang() -> Optional[str]:
    env_lc = os.environ.get("LIBCLANG_PATH")
    if env_lc and Path(env_lc).exists():
        return env_lc
    return None


def discover_compile_commands(root: Path) -> Optional[Path]:
    """Search `root`, `root/build`, and parent directories for `compile_commands.json`."""
    p = Path(root).resolve()
    if p.name == "compile_commands.json" and p.is_file():
        return p
    start_dir = p if p.is_dir() else p.parent
    for d in [start_dir, *list(start_dir.parents)[:4]]:
        for rel in ("compile_commands.json", "build/compile_commands.json", "out/build/compile_commands.json"):
            cand = d / rel
            if cand.is_file():
                return cand
    return None


@dataclass
class CompileUnit:
    file: Path
    directory: Path
    include_dirs: List[Path] = field(default_factory=list)
    defines: List[str] = field(default_factory=list)
    std: Optional[str] = None
    raw_command: str = ""


def _parse_compile_flags(tokens: List[str], base_dir: Path) -> Tuple[List[Path], List[str], Optional[str]]:
    inc_dirs: List[Path] = []
    defines: List[str] = []
    std: Optional[str] = None
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok in ("-I", "-isystem", "-iquote") and i + 1 < len(tokens):
            d = Path(tokens[i + 1])
            inc_dirs.append((base_dir / d).resolve() if not d.is_absolute() else d.resolve())
            i += 2
            continue
        if tok.startswith("-I") and len(tok) > 2:
            d = Path(tok[2:])
            inc_dirs.append((base_dir / d).resolve() if not d.is_absolute() else d.resolve())
            i += 1
            continue
        if tok.startswith("/I") and len(tok) > 2:
            d = Path(tok[2:])
            inc_dirs.append((base_dir / d).resolve() if not d.is_absolute() else d.resolve())
            i += 1
            continue
        if tok == "-D" and i + 1 < len(tokens):
            defines.append(tokens[i + 1])
            i += 2
            continue
        if tok.startswith("-D") and len(tok) > 2:
            defines.append(tok[2:])
            i += 1
            continue
        if tok.startswith("-std="):
            std = tok[5:]
            i += 1
            continue
        i += 1
    return inc_dirs, defines, std


def load_compile_commands(cc_path: Path) -> Dict[str, CompileUnit]:
    """Parse a JSON compilation database (`compile_commands.json`)."""
    units: Dict[str, CompileUnit] = {}
    if not cc_path or not cc_path.is_file():
        return units
    try:
        data = json.loads(cc_path.read_text(encoding="utf-8"))
    except Exception:
        return units
    if not isinstance(data, list):
        return units
    for entry in data:
        if not isinstance(entry, dict):
            continue
        raw_dir = entry.get("directory") or str(cc_path.parent)
        raw_file = entry.get("file") or ""
        if not raw_file:
            continue
        base_dir = Path(raw_dir)
        f_path = Path(raw_file)
        if not f_path.is_absolute():
            f_path = (base_dir / f_path).resolve()
        else:
            f_path = f_path.resolve()
        if isinstance(entry.get("arguments"), list):
            tokens = [str(t) for t in entry["arguments"]]
            raw_cmd = " ".join(tokens)
        else:
            raw_cmd = str(entry.get("command") or "")
            try:
                tokens = shlex.split(raw_cmd, posix=(os.name != "nt"))
            except Exception:
                tokens = raw_cmd.split()
        inc_dirs, defines, std = _parse_compile_flags(tokens, base_dir)
        units[f_path.as_posix()] = CompileUnit(
            file=f_path,
            directory=base_dir.resolve(),
            include_dirs=inc_dirs,
            defines=defines,
            std=std,
            raw_command=raw_cmd,
        )
    return units


# ---------------------------------------------------------------------------
# Clang-compatible USR generator
# ---------------------------------------------------------------------------

def compute_clang_usr(
    kind: str,
    name: str,
    namespaces: Optional[List[str]] = None,
    owner_class: Optional[str] = None,
    is_cpp: bool = True,
    param_count: int = 0,
    param_types: Optional[List[str]] = None,
) -> str:
    """Compute a deterministic Clang-compatible Unified Symbol Resolution (USR) string.

    Examples:
        - C free function `compute`: `c:@F@compute`
        - C++ free function `compute` in `flight`: `c:@N@flight@F@compute#`
        - C++ class `PIDController` in `flight`: `c:@N@flight@S@PIDController`
        - C++ method `update` on `PIDController`: `c:@N@flight@S@PIDController@F@update#`
        - C++ ctor `PIDController`: `c:@N@flight@S@PIDController@F@PIDController#`
    """
    prefix = "c:"
    parts: List[str] = []
    for ns in (namespaces or []):
        ns_clean = ns.strip()
        if ns_clean:
            parts.append(f"@N@{ns_clean}")
    if owner_class:
        cls_clean = owner_class.split("::")[-1].strip()
        if cls_clean:
            parts.append(f"@S@{cls_clean}")
    short_name = name.split("::")[-1].strip()
    if kind in ("class", "struct"):
        return prefix + "".join(parts) + f"@S@{short_name}"
    if kind in ("function", "method", "constructor", "destructor"):
        suffix = "#" if is_cpp else ""
        if is_cpp and param_types:
            # Stable normalized type signature tag (only arity-preserving core types)
            # Keep overload-safe yet declaration/definition-matching friendly:
            # ignore parameter names, defaults, and trailing whitespace.
            norm = [_normalize_type_for_usr(t) for t in param_types]
            suffix = "#" + "#".join(norm)
        elif is_cpp and param_count > 0:
            suffix = "#" + str(param_count)
        return prefix + "".join(parts) + f"@F@{short_name}{suffix}"
    return prefix + "".join(parts) + f"@{short_name}"


def _normalize_type_for_usr(t: str) -> str:
    s = re.sub(r"\s+", " ", (t or "any").strip())
    s = s.replace("const ", "c_").replace("&", "R").replace("*", "P")
    s = re.sub(r"[^A-Za-z0-9_]", "_", s)
    return s.strip("_") or "any"


# ---------------------------------------------------------------------------
# Comment / string-safe C/C++ scanner helpers
# ---------------------------------------------------------------------------

def _strip_comments_and_strings_keep_lines(source: str) -> str:
    """Replace comments and string/char literal bodies with spaces, preserving newlines."""
    out: List[str] = []
    n = len(source)
    i = 0
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        # Line comment
        if ch == "/" and nxt == "/":
            out.append("  ")
            i += 2
            while i < n and source[i] != "\n":
                out.append(" ")
                i += 1
            continue
        # Block comment
        if ch == "/" and nxt == "*":
            out.append("  ")
            i += 2
            while i < n:
                if source[i] == "*" and i + 1 < n and source[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    break
                out.append("\n" if source[i] == "\n" else " ")
                i += 1
            continue
        # Double-quoted string
        if ch == '"':
            out.append('"')
            i += 1
            while i < n:
                c = source[i]
                if c == "\\" and i + 1 < n:
                    out.append("\n" if source[i + 1] == "\n" else " ")
                    out.append(" ")
                    i += 2
                    continue
                if c == '"':
                    out.append('"')
                    i += 1
                    break
                out.append("\n" if c == "\n" else " ")
                i += 1
            continue
        # Char literal
        if ch == "'":
            out.append("'")
            i += 1
            while i < n:
                c = source[i]
                if c == "\\" and i + 1 < n:
                    out.append("  ")
                    i += 2
                    continue
                if c == "'":
                    out.append("'")
                    i += 1
                    break
                out.append("\n" if c == "\n" else " ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _find_matching_brace(text: str, open_idx: int) -> int:
    depth = 0
    n = len(text)
    i = open_idx
    while i < n:
        c = text[i]
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return n - 1


def _find_matching_paren(text: str, open_idx: int) -> int:
    depth = 0
    n = len(text)
    i = open_idx
    while i < n:
        c = text[i]
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _line_number_at(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def _col_at(text: str, offset: int) -> int:
    nl = text.rfind("\n", 0, max(0, offset))
    return offset if nl < 0 else offset - nl - 1


def _extract_leading_doc_comment(lines: List[str], def_line: int) -> str:
    """Extract contiguous `///`, `//!`, `/** ... */`, or `//` comment lines above `def_line`."""
    idx = def_line - 2
    while idx >= 0 and not lines[idx].strip():
        idx -= 1
    if idx < 0:
        return ""
    buf: List[str] = []
    if lines[idx].strip().endswith("*/"):
        while idx >= 0:
            s = lines[idx].strip()
            buf.append(s)
            if "/*" in s:
                break
            idx -= 1
        buf.reverse()
        cleaned = []
        for ln in buf:
            ln = re.sub(r"^/\*\*?|\*/$", "", ln).strip()
            ln = re.sub(r"^\*\s?", "", ln).strip()
            if ln:
                cleaned.append(ln)
        return " ".join(cleaned)
    while idx >= 0:
        s = lines[idx].strip()
        if s.startswith("///") or s.startswith("//!"):
            buf.append(s[3:].strip())
            idx -= 1
        elif s.startswith("//"):
            buf.append(s[2:].strip())
            idx -= 1
        else:
            break
    buf.reverse()
    return " ".join(x for x in buf if x)


def _split_top_level_commas(text: str) -> List[str]:
    parts: List[str] = []
    buf: List[str] = []
    depth_angle = 0
    depth_paren = 0
    depth_brace = 0
    depth_brack = 0
    for ch in text:
        if ch == "<":
            depth_angle += 1
        elif ch == ">" and depth_angle > 0:
            depth_angle -= 1
        elif ch == "(":
            depth_paren += 1
        elif ch == ")" and depth_paren > 0:
            depth_paren -= 1
        elif ch == "{":
            depth_brace += 1
        elif ch == "}" and depth_brace > 0:
            depth_brace -= 1
        elif ch == "[":
            depth_brack += 1
        elif ch == "]" and depth_brack > 0:
            depth_brack -= 1
        if ch == "," and depth_angle == 0 and depth_paren == 0 and depth_brace == 0 and depth_brack == 0:
            seg = "".join(buf).strip()
            if seg:
                parts.append(seg)
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def _parse_params(param_text: str) -> List[Dict[str, Any]]:
    raw = (param_text or "").strip()
    if not raw or raw == "void":
        return []
    out: List[Dict[str, Any]] = []
    for seg in _split_top_level_commas(raw):
        if seg == "...":
            out.append({"name": "...", "type": "variadic", "default": None})
            continue
        default_val: Optional[str] = None
        if "=" in seg:
            lhs, rhs = seg.split("=", 1)
            seg = lhs.strip()
            default_val = rhs.strip()
        # Match identifier at end (possibly followed by [])
        m = re.match(r"^(.*?)\b([A-Za-z_][A-Za-z0-9_]*)\s*(\[\s*\])?$", seg.strip())
        if m:
            p_type = re.sub(r"\s+", " ", m.group(1).strip()) or "auto"
            p_name = m.group(2)
            if m.group(3):
                p_type += "[]"
            out.append({"name": p_name, "type": p_type, "default": default_val})
        else:
            out.append({"name": f"arg{len(out) + 1}", "type": re.sub(r"\s+", " ", seg.strip()) or "any", "default": default_val})
    return out


# ---------------------------------------------------------------------------
# Intermediate data structures for C/C++ declarations & definitions
# ---------------------------------------------------------------------------

@dataclass
class _CppInclude:
    raw: str
    is_system: bool
    line: int


@dataclass
class _CppSymbol:
    kind: str  # "class" | "function" | "method"
    subkind: Optional[str]
    name: str
    qualified_name: str
    namespaces: List[str]
    owner_class: Optional[str]
    file_posix: str
    line: int
    end_line: int
    col: int
    is_definition: bool
    return_type: str
    params: List[Dict[str, Any]]
    signature: str
    docstring: str
    usr: str
    is_cpp: bool
    bases: List[str] = field(default_factory=list)
    member_vars: Dict[str, str] = field(default_factory=dict)  # member_name -> type
    body_text: str = ""
    body_start_line: int = 1
    body_raw_text: str = ""
    declaration_file: Optional[str] = None
    declaration_line: Optional[int] = None
    methods: List["_CppSymbol"] = field(default_factory=list)
    node_id: Optional[str] = None


@dataclass
class _CppModule:
    path: Path
    posix: str
    rel_posix: str
    source: str
    clean_source: str
    is_header: bool
    is_cpp: bool
    includes: List[_CppInclude] = field(default_factory=list)
    classes: List[_CppSymbol] = field(default_factory=list)
    functions: List[_CppSymbol] = field(default_factory=list)
    out_of_line_methods: List[_CppSymbol] = field(default_factory=list)
    header_docstring: str = ""
    node_id: Optional[str] = None


def _clean_type_name(raw_type: str) -> str:
    """Extract base class name from e.g. `const std::unique_ptr<PIDController>&` or `TelemetryDB*`."""
    t = (raw_type or "").strip()
    for kw in ("const", "volatile", "mutable", "static", "extern", "struct", "class"):
        t = re.sub(rf"\b{kw}\b", " ", t)
    t = t.replace("&", " ").replace("*", " ").strip()
    # Unwrap smart pointers
    m_smart = re.search(r"(?:std::)?(?:unique_ptr|shared_ptr|weak_ptr)\s*<\s*([^>,]+)", t)
    if m_smart:
        t = m_smart.group(1).strip()
    # Strip template args
    if "<" in t:
        t = t.split("<", 1)[0].strip()
    # Take trailing namespace segment
    t = t.split("::")[-1].strip()
    return t


def _parse_cpp_file(path: Path, rel_posix: str, source: str) -> _CppModule:
    is_header = path.suffix.lower() in HEADER_EXTENSIONS
    is_cpp = path.suffix.lower() not in C_EXTENSIONS
    clean = _strip_comments_and_strings_keep_lines(source)
    raw_lines = source.splitlines()

    mod = _CppModule(
        path=path,
        posix=path.resolve().as_posix(),
        rel_posix=rel_posix,
        source=source,
        clean_source=clean,
        is_header=is_header,
        is_cpp=is_cpp,
    )

    # Leading file docstring
    mod.header_docstring = _extract_leading_doc_comment(raw_lines, 3 if raw_lines and raw_lines[0].startswith("#") else 2)

    # Extract #include directives
    for m in re.finditer(r'^\s*#\s*include\s*([<"])([^>"]+)[>"]', source, re.MULTILINE):
        quote, target = m.group(1), m.group(2).strip()
        ln = _line_number_at(source, m.start())
        mod.includes.append(_CppInclude(raw=target, is_system=(quote == "<"), line=ln))

    def parse_scope(start: int, end: int, namespaces: List[str], owner_class: Optional[_CppSymbol]) -> None:
        i = start
        while i < end:
            # Skip whitespace and preprocessor lines
            ch = clean[i]
            if ch.isspace() or ch == ";":
                i += 1
                continue
            if ch == "#":
                nl = clean.find("\n", i, end)
                i = end if nl < 0 else nl + 1
                continue

            # Access specifiers inside classes (`public:`, `private:`, `protected:`)
            if owner_class is not None:
                m_acc = re.match(r"(?:public|private|protected)\s*:", clean[i:end])
                if m_acc:
                    i += m_acc.end()
                    continue

            # Skip `using ...;` or `typedef ...;`
            if re.match(r"(?:using|typedef)\b", clean[i:end]):
                semi = clean.find(";", i, end)
                brace = clean.find("{", i, end)
                if brace != -1 and (semi == -1 or brace < semi):
                    close_b = _find_matching_brace(clean, brace)
                    after_semi = clean.find(";", close_b + 1, end)
                    i = (after_semi + 1) if after_semi != -1 else (close_b + 1)
                else:
                    i = (semi + 1) if semi != -1 else end
                continue

            # Skip optional `template<...>` prefix
            tmpl_prefix_start = i
            if re.match(r"template\s*<", clean[i:end]):
                lt = clean.find("<", i, end)
                depth_a = 0
                j = lt
                while j < end:
                    if clean[j] == "<":
                        depth_a += 1
                    elif clean[j] == ">":
                        depth_a -= 1
                        if depth_a == 0:
                            j += 1
                            break
                    j += 1
                i = j
                while i < end and clean[i].isspace():
                    i += 1

            # namespace Foo { ... }
            m_ns = re.match(r"namespace\s+([A-Za-z_][A-Za-z0-9_:]*)\s*\{", clean[i:end])
            if m_ns and owner_class is None:
                ns_names = [x for x in m_ns.group(1).split("::") if x]
                open_b = i + m_ns.end() - 1
                close_b = _find_matching_brace(clean, open_b)
                parse_scope(open_b + 1, close_b, namespaces + ns_names, None)
                i = close_b + 1
                continue

            # Anonymous namespace
            m_ans = re.match(r"namespace\s*\{", clean[i:end])
            if m_ans and owner_class is None:
                open_b = i + m_ans.end() - 1
                close_b = _find_matching_brace(clean, open_b)
                parse_scope(open_b + 1, close_b, namespaces, None)
                i = close_b + 1
                continue

            # class / struct Name [: base1, base2] { ... };
            m_cls = re.match(
                r"(class|struct)\s+(?:[A-Za-z_][A-Za-z0-9_]*\s+)*([A-Za-z_][A-Za-z0-9_]*)"
                r"(?:\s+(?:final))?"
                r"(?:\s*:\s*([^{;]+))?"
                r"\s*\{",
                clean[i:end],
            )
            if m_cls:
                cls_kw = m_cls.group(1)
                cls_name = m_cls.group(2)
                bases_raw = m_cls.group(3) or ""
                bases = []
                for b_seg in _split_top_level_commas(bases_raw):
                    b_seg = re.sub(r"\b(?:public|private|protected|virtual)\b", "", b_seg).strip()
                    if b_seg:
                        bases.append(b_seg.split("::")[-1].strip())
                open_b = i + m_cls.end() - 1
                close_b = _find_matching_brace(clean, open_b)
                def_ln = _line_number_at(clean, tmpl_prefix_start)
                end_ln = _line_number_at(clean, close_b)
                col = _col_at(clean, tmpl_prefix_start)
                qname = "::".join([*namespaces, cls_name])
                usr = compute_clang_usr(cls_kw, cls_name, namespaces=namespaces, is_cpp=is_cpp)
                cls_sym = _CppSymbol(
                    kind="class",
                    subkind=cls_kw,
                    name=cls_name,
                    qualified_name=qname,
                    namespaces=list(namespaces),
                    owner_class=None,
                    file_posix=mod.posix,
                    line=def_ln,
                    end_line=max(def_ln, end_ln),
                    col=col,
                    is_definition=True,
                    return_type="",
                    params=[],
                    signature=f"{cls_kw} {cls_name}" + (f" : {', '.join(bases)}" if bases else ""),
                    docstring=_extract_leading_doc_comment(raw_lines, def_ln),
                    usr=usr,
                    is_cpp=True if cls_kw == "class" else is_cpp,
                    bases=bases,
                )
                parse_scope(open_b + 1, close_b, namespaces, cls_sym)
                mod.classes.append(cls_sym)
                after_semi = clean.find(";", close_b + 1, end)
                # Only skip semicolon immediately after `}` (ignoring whitespace)
                if after_semi != -1 and not clean[close_b + 1 : after_semi].strip():
                    i = after_semi + 1
                else:
                    i = close_b + 1
                continue

            # enum [class] Name { ... };
            if re.match(r"enum\b", clean[i:end]):
                brace = clean.find("{", i, end)
                semi = clean.find(";", i, end)
                if brace != -1 and (semi == -1 or brace < semi):
                    close_b = _find_matching_brace(clean, brace)
                    after_semi = clean.find(";", close_b + 1, end)
                    i = (after_semi + 1) if after_semi != -1 else (close_b + 1)
                else:
                    i = (semi + 1) if semi != -1 else end
                continue

            # Scan to next `;` or `{` to inspect declaration / function / field
            next_semi = clean.find(";", i, end)
            next_brace = clean.find("{", i, end)
            if next_semi == -1 and next_brace == -1:
                break

            is_block = next_brace != -1 and (next_semi == -1 or next_brace < next_semi)
            header_end = next_brace if is_block else next_semi
            header_clean = clean[i:header_end].strip()
            header_raw = source[i:header_end].strip()

            # Check if header represents a function/method/ctor/dtor (contains `(...)`)
            open_p = header_clean.find("(")
            if open_p != -1:
                close_p = _find_matching_paren(header_clean, open_p)
                if close_p != -1:
                    before_p = header_clean[:open_p].strip()
                    # Match optional `~` and qualified name at end of `before_p`
                    m_fn = re.match(
                        r"^(.*?)\b(~?[A-Za-z_][A-Za-z0-9_]*(?:::\s*~?[A-Za-z_][A-Za-z0-9_]*)*)\s*$",
                        before_p,
                    )
                    if m_fn:
                        prefix_raw = m_fn.group(1).strip()
                        fn_qname = re.sub(r"\s+", "", m_fn.group(2))
                        fn_short = fn_qname.split("::")[-1]
                        # Guard against control keywords or macro-like calls
                        first_tok = before_p.split()[0] if before_p.split() else ""
                        is_valid_fn = (
                            fn_short not in _CPP_KEYWORDS
                            and first_tok not in _CONTROL_KEYWORDS
                            and not before_p.startswith(("return ", "throw ", "delete ", "extern \"C\""))
                            and "=" not in prefix_raw
                        )
                        if is_valid_fn:
                            raw_params_seg = header_raw[open_p + 1 : close_p] if close_p < len(header_raw) else header_clean[open_p + 1 : close_p]
                            # Extract raw params accurately using matching paren on header_raw
                            raw_open_p = header_raw.find("(")
                            if raw_open_p != -1:
                                raw_close_p = _find_matching_paren(header_raw, raw_open_p)
                                if raw_close_p != -1:
                                    raw_params_seg = header_raw[raw_open_p + 1 : raw_close_p]
                            params = _parse_params(raw_params_seg)
                            ret_type = re.sub(
                                r"\b(?:inline|virtual|static|explicit|constexpr|consteval|extern|friend)\b",
                                "",
                                prefix_raw,
                            )
                            ret_type = re.sub(r"\s+", " ", ret_type).strip()
                            if owner_class is not None and fn_short in (owner_class.name, f"~{owner_class.name}"):
                                ret_type = ret_type or "void"
                                fn_kind = "method"
                                fn_sub = "constructor" if fn_short == owner_class.name else "destructor"
                                fn_owner = owner_class.name
                                eff_ns = list(namespaces)
                            elif "::" in fn_qname:
                                parts = fn_qname.split("::")
                                fn_short = parts[-1]
                                fn_owner = parts[-2]
                                eff_ns = list(namespaces) + parts[:-2]
                                fn_kind = "method"
                                fn_sub = (
                                    "constructor"
                                    if fn_short == fn_owner
                                    else ("destructor" if fn_short == f"~{fn_owner}" else None)
                                )
                            elif owner_class is not None:
                                fn_kind = "method"
                                fn_sub = None
                                fn_owner = owner_class.name
                                eff_ns = list(namespaces)
                            else:
                                fn_kind = "function"
                                fn_sub = None
                                fn_owner = None
                                eff_ns = list(namespaces)

                            def_ln = _line_number_at(clean, tmpl_prefix_start)
                            col = _col_at(clean, tmpl_prefix_start)
                            if is_block:
                                close_b = _find_matching_brace(clean, next_brace)
                                end_ln = _line_number_at(clean, close_b)
                                body_clean = clean[next_brace + 1 : close_b]
                                body_raw = source[next_brace + 1 : close_b]
                                body_start_ln = _line_number_at(clean, next_brace)
                                next_i = close_b + 1
                            else:
                                end_ln = _line_number_at(clean, next_semi)
                                body_clean = ""
                                body_raw = ""
                                body_start_ln = def_ln
                                next_i = next_semi + 1

                            param_sig = ", ".join(
                                f"{p['type']} {p['name']}" + (f" = {p['default']}" if p["default"] is not None else "")
                                for p in params
                            )
                            ret_display = ret_type if ret_type else "void"
                            sig = f"({param_sig}) -> {ret_display}"
                            full_qname = "::".join(
                                [*eff_ns, *([fn_owner] if fn_owner else []), fn_short]
                            )
                            usr = compute_clang_usr(
                                fn_sub or fn_kind,
                                fn_short,
                                namespaces=eff_ns,
                                owner_class=fn_owner,
                                is_cpp=is_cpp or (fn_owner is not None),
                                param_count=len(params),
                                param_types=[p["type"] for p in params],
                            )
                            sym = _CppSymbol(
                                kind=fn_kind,
                                subkind=fn_sub,
                                name=fn_short,
                                qualified_name=full_qname,
                                namespaces=eff_ns,
                                owner_class=fn_owner,
                                file_posix=mod.posix,
                                line=def_ln,
                                end_line=max(def_ln, end_ln),
                                col=col,
                                is_definition=is_block,
                                return_type=ret_display,
                                params=params,
                                signature=sig,
                                docstring=_extract_leading_doc_comment(raw_lines, def_ln),
                                usr=usr,
                                is_cpp=is_cpp or (fn_owner is not None),
                                body_text=body_clean,
                                body_start_line=body_start_ln,
                                body_raw_text=body_raw,
                            )
                            if owner_class is not None:
                                owner_class.methods.append(sym)
                            elif fn_owner is not None:
                                mod.out_of_line_methods.append(sym)
                            else:
                                mod.functions.append(sym)
                            i = next_i
                            continue

            # If inside a class and statement is a member variable declaration, record its type
            if owner_class is not None and not is_block and header_clean:
                m_field = re.match(
                    r"^(.*?)\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*[^;]+|\{[^}]*\}|\[\s*\d*\s*\])?$",
                    header_clean,
                )
                if m_field and "(" not in m_field.group(1):
                    f_type = m_field.group(1).strip()
                    f_name = m_field.group(2).strip()
                    if f_type and f_name not in _CPP_KEYWORDS:
                        owner_class.member_vars[f_name] = f_type

            if is_block:
                close_b = _find_matching_brace(clean, next_brace)
                i = close_b + 1
            else:
                i = next_semi + 1

    parse_scope(0, len(clean), [], None)
    return mod


# ---------------------------------------------------------------------------
# Clang AST JSON adapter (`clang++ -Xclang -ast-dump=json -fsyntax-only`)
# ---------------------------------------------------------------------------

def parse_clang_ast_json(
    ast_json: Dict[str, Any],
    source_path: Path,
    source_text: str = "",
) -> Dict[str, Any]:
    """Convert a Clang `-ast-dump=json` TranslationUnitDecl into FlowGraph v1.0 JSON.

    Works standalone (without requiring Clang installed) so unit tests and
    users running `clang++ -Xclang -ast-dump=json` can convert real Clang ASTs
    directly into canonical FlowGraph IR with USRs.
    """
    src_p = Path(source_path).resolve()
    posix = src_p.as_posix()
    if not source_text and src_p.is_file():
        try:
            source_text = src_p.read_text(encoding="utf-8", errors="replace")
        except Exception:
            source_text = ""
    total_lines = max(1, len(source_text.splitlines()))
    is_cpp = src_p.suffix.lower() not in C_EXTENSIONS

    def _loc_line(node: Dict[str, Any], default: int = 1) -> int:
        r = node.get("range") or {}
        b = r.get("begin") or node.get("loc") or {}
        ln = b.get("line")
        if isinstance(ln, int) and ln >= 1:
            return ln
        return default

    def _loc_end(node: Dict[str, Any], start_ln: int) -> int:
        r = node.get("range") or {}
        e = r.get("end") or {}
        ln = e.get("line")
        if isinstance(ln, int) and ln >= start_ln:
            return ln
        return start_ln

    def _loc_file(node: Dict[str, Any]) -> str:
        r = node.get("range") or {}
        b = r.get("begin") or node.get("loc") or {}
        fp = b.get("file") or (b.get("expansionLoc") or {}).get("file")
        if isinstance(fp, str) and fp:
            try:
                return Path(fp).resolve().as_posix()
            except Exception:
                return fp.replace("\\", "/")
        return posix

    def _make_metrics(loc: int = 1, complexity: int = 1) -> Dict[str, Any]:
        return {
            "loc": max(0, loc),
            "complexity": max(0, complexity),
            "inDegree": 0,
            "outDegree": 0,
            "externalInDegree": 0,
            "externalOutDegree": 0,
        }

    mod_id = f"mod:{_slugify(src_p.name)}"
    mod_node: Dict[str, Any] = {
        "id": mod_id,
        "parentId": None,
        "kind": "module",
        "subkind": None,
        "label": src_p.name,
        "qualifiedName": src_p.stem,
        "file": posix,
        "line": 1,
        "endLine": total_lines,
        "col": 0,
        "depth": 0,
        "importance": 0.5,
        "docstring": "",
        "signature": src_p.name,
        "inputs": [],
        "outputs": [],
        "stateReads": [],
        "stateWrites": [],
        "calls": [],
        "unresolvedCalls": [],
        "metrics": _make_metrics(total_lines, 1),
        "children": [],
    }

    node_by_id: Dict[str, Dict[str, Any]] = {mod_id: mod_node}
    sym_by_name: Dict[str, str] = {}
    pending_calls: List[Tuple[str, str, int]] = []

    def _extract_calls_from_clang_stmt(stmt: Dict[str, Any], out: List[str]) -> None:
        if not isinstance(stmt, dict):
            return
        kind = stmt.get("kind")
        if kind == "CallExpr":
            for ch in stmt.get("inner") or []:
                if isinstance(ch, dict) and ch.get("kind") in ("ImplicitCastExpr", "DeclRefExpr", "MemberExpr"):
                    ref = ch.get("referencedDecl") or {}
                    if not ref and ch.get("inner"):
                        inner0 = ch["inner"][0]
                        if isinstance(inner0, dict):
                            ref = inner0.get("referencedDecl") or {}
                    if ref.get("name"):
                        out.append(str(ref["name"]))
                        break
                    if ch.get("name"):
                        out.append(str(ch["name"]))
                        break
        for ch in stmt.get("inner") or []:
            if isinstance(ch, dict):
                _extract_calls_from_clang_stmt(ch, out)

    def _walk(decl: Dict[str, Any], parent: Dict[str, Any], ns: List[str], owner_cls: Optional[str]) -> None:
        if not isinstance(decl, dict):
            return
        d_file = _loc_file(decl)
        # Skip system header declarations unless location missing
        if d_file != posix and (decl.get("loc") or {}).get("file"):
            return
        kind = decl.get("kind")
        if kind == "NamespaceDecl":
            ns_name = str(decl.get("name") or "")
            next_ns = ns + ([ns_name] if ns_name else [])
            for ch in decl.get("inner") or []:
                _walk(ch, parent, next_ns, owner_cls)
            return
        if kind == "CXXRecordDecl" and decl.get("name"):
            c_name = str(decl["name"])
            start_ln = _loc_line(decl)
            end_ln = _loc_end(decl, start_ln)
            qname = "::".join([*ns, c_name])
            usr = str(decl.get("usr") or compute_clang_usr("class", c_name, namespaces=ns, is_cpp=True))
            cid = f"cls:{_slugify(qname)}"
            cnode: Dict[str, Any] = {
                "id": cid,
                "parentId": parent["id"],
                "kind": "class",
                "subkind": str(decl.get("tagUsed") or "class"),
                "label": c_name,
                "qualifiedName": qname,
                "file": posix,
                "line": start_ln,
                "endLine": end_ln,
                "col": 0,
                "depth": parent["depth"] + 1,
                "importance": 0.6,
                "docstring": "",
                "signature": f"class {c_name}",
                "inputs": [],
                "outputs": [],
                "stateReads": [],
                "stateWrites": [],
                "calls": [],
                "unresolvedCalls": [],
                "metrics": _make_metrics(end_ln - start_ln + 1, 1),
                "children": [],
                "usr": usr,
            }
            parent["children"].append(cnode)
            node_by_id[cid] = cnode
            sym_by_name[c_name] = cid
            sym_by_name[qname] = cid
            for ch in decl.get("inner") or []:
                _walk(ch, cnode, ns, c_name)
            return
        if kind in ("FunctionDecl", "CXXMethodDecl", "CXXConstructorDecl", "CXXDestructorDecl") and decl.get("name"):
            f_name = str(decl["name"])
            start_ln = _loc_line(decl)
            end_ln = _loc_end(decl, start_ln)
            qtype = str((decl.get("type") or {}).get("qualType") or "void ()")
            ret_type = qtype.split("(", 1)[0].strip() or "void"
            inputs: List[Dict[str, Any]] = []
            calls: List[str] = []
            for ch in decl.get("inner") or []:
                if not isinstance(ch, dict):
                    continue
                if ch.get("kind") == "ParmVarDecl":
                    p_name = str(ch.get("name") or f"arg{len(inputs)+1}")
                    p_type = str((ch.get("type") or {}).get("qualType") or "any")
                    inputs.append({"name": p_name, "type": p_type, "default": None})
                elif ch.get("kind") == "CompoundStmt":
                    _extract_calls_from_clang_stmt(ch, calls)
            f_kind = "method" if (kind != "FunctionDecl" or owner_cls) else "function"
            f_sub = "constructor" if kind == "CXXConstructorDecl" else ("destructor" if kind == "CXXDestructorDecl" else None)
            qname = "::".join([*ns, *([owner_cls] if owner_cls else []), f_name])
            usr = str(
                decl.get("usr")
                or compute_clang_usr(
                    f_sub or f_kind,
                    f_name,
                    namespaces=ns,
                    owner_class=owner_cls,
                    is_cpp=is_cpp or bool(owner_cls),
                    param_types=[p["type"] for p in inputs],
                )
            )
            fid = f"{'meth' if f_kind == 'method' else 'fn'}:{_slugify(qname)}"
            idx = 2
            while fid in node_by_id:
                fid = f"{'meth' if f_kind == 'method' else 'fn'}:{_slugify(qname)}_{idx}"
                idx += 1
            fnode: Dict[str, Any] = {
                "id": fid,
                "parentId": parent["id"],
                "kind": f_kind,
                "subkind": f_sub,
                "label": f_name,
                "qualifiedName": qname,
                "file": posix,
                "line": start_ln,
                "endLine": end_ln,
                "col": 0,
                "depth": parent["depth"] + 1,
                "importance": 0.55,
                "docstring": "",
                "signature": f"({', '.join(p['type'] + ' ' + p['name'] for p in inputs)}) -> {ret_type}",
                "inputs": inputs,
                "outputs": [] if ret_type == "void" else [{"name": "return", "type": ret_type, "expr": None}],
                "stateReads": [],
                "stateWrites": [],
                "calls": list(dict.fromkeys(calls)),
                "unresolvedCalls": [],
                "metrics": _make_metrics(end_ln - start_ln + 1, 1 + len(calls)),
                "children": [],
                "usr": usr,
            }
            parent["children"].append(fnode)
            node_by_id[fid] = fnode
            sym_by_name[f_name] = fid
            sym_by_name[qname] = fid
            for c_name in calls:
                pending_calls.append((fid, c_name, start_ln))
            return
        for ch in decl.get("inner") or []:
            _walk(ch, parent, ns, owner_cls)

    _walk(ast_json, mod_node, [], None)

    edges: List[Dict[str, Any]] = []
    seen_e: Set[Tuple[str, str, str]] = set()
    e_idx = 1
    for src_id, callee_name, ln in pending_calls:
        tgt_id = sym_by_name.get(callee_name)
        if tgt_id and tgt_id in node_by_id:
            sig = (src_id, tgt_id, "call_flow")
            if sig not in seen_e:
                seen_e.add(sig)
                is_fb = src_id == tgt_id
                edges.append({
                    "id": f"e:call_flow:{e_idx}",
                    "source": src_id,
                    "target": tgt_id,
                    "kind": "call_flow",
                    "label": callee_name,
                    "is_feedback": is_fb,
                    "weight": 1,
                    "metadata": {"line": ln, "backend": "clang_ast_json"},
                })
                e_idx += 1
        else:
            src_n = node_by_id[src_id]
            if callee_name not in src_n["unresolvedCalls"]:
                src_n["unresolvedCalls"].append(callee_name)

    _recompute_degrees_and_summary_inplace(node_by_id, edges)
    summary = _build_summary(node_by_id, edges, 1)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "language": "cpp" if is_cpp else "c",
        "rootFile": posix,
        "analyzedFiles": [posix],
        "followImports": False,
        "maxDepthConfigured": 0,
        "generatedAt": _now_utc_iso(),
        "diagnostics": [],
        "nodes": [mod_node],
        "edges": edges,
        "summary": summary,
    }


def _recompute_degrees_and_summary_inplace(node_by_id: Dict[str, Dict[str, Any]], edges: List[Dict[str, Any]]) -> None:
    for n in node_by_id.values():
        n["metrics"]["inDegree"] = 0
        n["metrics"]["outDegree"] = 0
        n["metrics"]["externalInDegree"] = 0
        n["metrics"]["externalOutDegree"] = 0

    def ancestors(nid: str) -> Set[str]:
        res: Set[str] = set()
        cur: Optional[str] = nid
        while cur is not None and cur in node_by_id:
            res.add(cur)
            cur = node_by_id[cur].get("parentId")
        return res

    for e in edges:
        s, t = e["source"], e["target"]
        if s not in node_by_id or t not in node_by_id:
            continue
        w = max(1, int(e.get("weight", 1) or 1))
        node_by_id[s]["metrics"]["outDegree"] += 1
        node_by_id[t]["metrics"]["inDegree"] += 1
        anc_s = ancestors(s)
        anc_t = ancestors(t)
        for u in anc_s - anc_t:
            node_by_id[u]["metrics"]["externalOutDegree"] += 1
        for v in anc_t - anc_s:
            node_by_id[v]["metrics"]["externalInDegree"] += 1
        _ = w


def _build_summary(node_by_id: Dict[str, Dict[str, Any]], edges: List[Dict[str, Any]], total_files: int) -> Dict[str, Any]:
    kind_counts: Dict[str, int] = {}
    max_depth = 0
    for n in node_by_id.values():
        k = n["kind"]
        kind_counts[k] = kind_counts.get(k, 0) + 1
        if n["depth"] > max_depth:
            max_depth = n["depth"]
    return {
        "totalFiles": total_files,
        "totalNodes": len(node_by_id),
        "totalEdges": len(edges),
        "maxDepthObserved": max_depth,
        "feedbackEdgeCount": sum(1 for e in edges if e.get("is_feedback")),
        "kindCounts": kind_counts,
    }


# ---------------------------------------------------------------------------
# Main CppFlowAnalyzer (pure-stdlib + optional Clang AST JSON dispatch)
# ---------------------------------------------------------------------------

class CppFlowAnalyzer:
    """Hierarchical C/C++ analyzer producing canonical FlowGraph v1.0 JSON."""

    def __init__(
        self,
        root_file: Path,
        follow_imports: bool = False,
        max_depth: int = 0,
        use_ignore_files: bool = True,
        project_root: Optional[Path] = None,
        compile_commands_path: Optional[Path] = None,
        clang_path: Optional[str] = None,
    ) -> None:
        raw_root = Path(root_file).resolve()
        if raw_root.name == "compile_commands.json":
            self.explicit_cc = raw_root
            self.root_file = raw_root.parent
        else:
            self.explicit_cc = compile_commands_path.resolve() if compile_commands_path else None
            self.root_file = raw_root
        self.follow_imports = bool(follow_imports)
        self.max_depth = max(0, int(max_depth))
        self.use_ignore_files = bool(use_ignore_files)
        self.project_root = (
            project_root.resolve()
            if project_root
            else (self.root_file if self.root_file.is_dir() else self.root_file.parent)
        )
        self.clang_path = discover_clang(clang_path)
        self.libclang_path = _discover_libclang()
        self.compile_commands_path = self.explicit_cc or discover_compile_commands(self.project_root)
        self.compile_units: Dict[str, CompileUnit] = (
            load_compile_commands(self.compile_commands_path) if self.compile_commands_path else {}
        )
        self.ignore_matcher = IgnoreMatcher(self.project_root) if self.use_ignore_files else None

        self.modules: Dict[str, _CppModule] = {}
        self.diagnostics: List[Dict[str, Any]] = []
        self.node_by_id: Dict[str, Dict[str, Any]] = {}
        self.edges: List[Dict[str, Any]] = []
        self._edge_keys: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
        self._used_ids: Set[str] = set()
        self._edge_seq = 1
        self._has_cpp = False
        self._language = "cpp"

    def _alloc_id(self, preferred: str) -> str:
        if preferred not in self._used_ids:
            self._used_ids.add(preferred)
            return preferred
        i = 2
        while f"{preferred}_{i}" in self._used_ids:
            i += 1
        final = f"{preferred}_{i}"
        self._used_ids.add(final)
        return final

    def _rel_posix(self, path: Path) -> str:
        try:
            return path.resolve().relative_to(self.project_root).as_posix()
        except ValueError:
            return path.name

    def _add_diag(self, severity: str, code: str, message: str, file_p: str = "", line: Optional[int] = None, col: Optional[int] = None) -> None:
        self.diagnostics.append({
            "severity": severity,
            "code": code,
            "message": message,
            "file": file_p,
            "line": line,
            "col": col,
        })

    def _add_edge(
        self,
        source: str,
        target: str,
        kind: str,
        label: str,
        is_feedback: bool = False,
        weight: int = 1,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> None:
        if source not in self.node_by_id or target not in self.node_by_id:
            return
        sig = (source, target, kind)
        existing = self._edge_keys.get(sig)
        if existing is not None:
            existing["weight"] = int(existing.get("weight", 1)) + max(1, int(weight))
            if is_feedback:
                existing["is_feedback"] = True
            return
        eid = f"e:{kind}:{self._edge_seq}"
        self._edge_seq += 1
        edge = {
            "id": eid,
            "source": source,
            "target": target,
            "kind": kind,
            "label": label,
            "is_feedback": bool(is_feedback),
            "weight": max(1, int(weight)),
            "metadata": dict(metadata or {}),
        }
        self._edge_keys[sig] = edge
        self.edges.append(edge)

    def _discover_seed_files(self) -> List[Path]:
        if self.root_file.is_file():
            return [self.root_file]
        files: List[Path] = []
        if self.compile_units:
            for unit in self.compile_units.values():
                if unit.file.is_file() and unit.file.suffix.lower() in ALL_CPP_EXTENSIONS:
                    try:
                        unit.file.relative_to(self.project_root)
                        files.append(unit.file)
                    except ValueError:
                        pass
        ignored_dirs = {".git", ".venv", "venv", "__pycache__", "node_modules", "build", "dist", "out", "previews"}
        for dirpath, dirs, filenames in os.walk(self.project_root):
            d_p = Path(dirpath)
            dirs[:] = sorted(
                d for d in dirs
                if d not in ignored_dirs and not (self.ignore_matcher and self.ignore_matcher.is_ignored(d_p / d))
            )
            for fn in sorted(filenames):
                fp = d_p / fn
                if fp.suffix.lower() not in ALL_CPP_EXTENSIONS:
                    continue
                if self.ignore_matcher and self.ignore_matcher.is_ignored(fp):
                    continue
                if fp.resolve() not in {x.resolve() for x in files}:
                    files.append(fp.resolve())
        return sorted(files, key=lambda p: self._rel_posix(p))

    def _resolve_include(self, from_file: Path, inc: _CppInclude) -> Optional[Path]:
        search_dirs: List[Path] = [from_file.parent]
        unit = self.compile_units.get(from_file.resolve().as_posix())
        if unit:
            search_dirs.extend(unit.include_dirs)
        for u in self.compile_units.values():
            for d in u.include_dirs:
                if d not in search_dirs:
                    search_dirs.append(d)
        for extra in (self.project_root, self.project_root / "include", self.project_root / "src"):
            if extra.is_dir() and extra not in search_dirs:
                search_dirs.append(extra)
        for base in search_dirs:
            cand = (base / inc.raw).resolve()
            if cand.is_file():
                try:
                    cand.relative_to(self.project_root)
                    return cand
                except ValueError:
                    return None
        return None

    def _find_sibling_source(self, header: Path) -> Optional[Path]:
        stem = header.stem
        cand_dirs = [header.parent]
        if header.parent.name.lower() in ("include", "inc", "headers"):
            cand_dirs.append(header.parent.parent / "src")
            cand_dirs.append(header.parent.parent)
        for d in cand_dirs:
            for ext in (".cpp", ".cc", ".cxx", ".c"):
                cand = (d / f"{stem}{ext}").resolve()
                if cand.is_file():
                    return cand
        return None

    def _collect_modules(self) -> None:
        seeds = self._discover_seed_files()
        queue: deque[Path] = deque(seeds)
        seen: Set[str] = set()
        while queue:
            fp = queue.popleft().resolve()
            posix = fp.as_posix()
            if posix in seen or not fp.is_file():
                continue
            seen.add(posix)
            try:
                src = fp.read_text(encoding="utf-8", errors="replace")
            except Exception as exc:
                self._add_diag("error", "READ_ERROR", str(exc), posix)
                continue
            mod = _parse_cpp_file(fp, self._rel_posix(fp), src)
            self.modules[posix] = mod
            if mod.is_cpp:
                self._has_cpp = True

            if self.follow_imports or self.root_file.is_dir():
                for inc in mod.includes:
                    resolved = self._resolve_include(fp, inc)
                    if resolved and resolved.as_posix() not in seen:
                        queue.append(resolved)
                        sib = self._find_sibling_source(resolved)
                        if sib and sib.as_posix() not in seen:
                            queue.append(sib)
                if mod.is_header:
                    sib = self._find_sibling_source(fp)
                    if sib and sib.as_posix() not in seen:
                        queue.append(sib)

        self._language = "cpp" if self._has_cpp else "c"
        if not self.clang_path and not self.libclang_path:
            self._add_diag(
                "info",
                "CPP_FALLBACK_PARSER",
                "Clang/libclang not found on PATH; analyzed with BlockDive built-in stdlib C/C++ parser.",
                self.root_file.as_posix(),
            )

    def _make_node(
        self,
        nid: str,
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
        usr: Optional[str] = None,
        declaration_file: Optional[str] = None,
        declaration_line: Optional[int] = None,
    ) -> Dict[str, Any]:
        ln = max(1, int(line or 1))
        eln = max(ln, int(end_line or ln))
        node: Dict[str, Any] = {
            "id": nid,
            "parentId": parent_id,
            "kind": kind,
            "subkind": subkind,
            "label": label,
            "qualifiedName": qualified_name,
            "file": file_posix,
            "line": ln,
            "endLine": eln,
            "col": max(0, int(col or 0)),
            "depth": max(0, int(depth or 0)),
            "importance": 0.5,
            "docstring": docstring,
            "signature": signature,
            "inputs": list(inputs or []),
            "outputs": list(outputs or []),
            "stateReads": [],
            "stateWrites": [],
            "calls": [],
            "unresolvedCalls": [],
            "metrics": {
                "loc": eln - ln + 1,
                "complexity": 1,
                "inDegree": 0,
                "outDegree": 0,
                "externalInDegree": 0,
                "externalOutDegree": 0,
            },
            "children": [],
        }
        if usr:
            node["usr"] = usr
        if declaration_file:
            node["declarationFile"] = declaration_file
        if declaration_line is not None and declaration_line >= 1:
            node["declarationLine"] = int(declaration_line)
        self.node_by_id[nid] = node
        return node

    def _pair_headers_and_sources(self) -> Tuple[Dict[str, _CppSymbol], Dict[str, _CppSymbol], Set[str]]:
        """Pair header declarations with `.c`/`.cpp` definitions via Clang USRs."""
        header_classes: Dict[str, _CppSymbol] = {}
        header_methods: Dict[str, _CppSymbol] = {}
        header_funcs: Dict[str, _CppSymbol] = {}
        merged_decl_usrs: Set[str] = set()

        for mod in self.modules.values():
            if not mod.is_header:
                continue
            for cls in mod.classes:
                header_classes[cls.name] = cls
                for m in cls.methods:
                    header_methods[m.usr] = m
            for fn in mod.functions:
                header_funcs[fn.usr] = fn

        # Merge out-of-line method definitions into header class declarations
        for mod in self.modules.values():
            if mod.is_header:
                continue
            for defn in mod.out_of_line_methods:
                decl = header_methods.get(defn.usr)
                if decl is None and defn.owner_class and defn.owner_class in header_classes:
                    # Fallback match on owner + name + arity
                    for hm in header_classes[defn.owner_class].methods:
                        if hm.name == defn.name and len(hm.params) == len(defn.params):
                            decl = hm
                            break
                if decl is not None:
                    defn.declaration_file = decl.file_posix
                    defn.declaration_line = decl.line
                    if not defn.docstring and decl.docstring:
                        defn.docstring = decl.docstring
                    for idx, p in enumerate(defn.params):
                        if p["default"] is None and idx < len(decl.params) and decl.params[idx]["default"] is not None:
                            p["default"] = decl.params[idx]["default"]
                    # Update signature with merged defaults
                    param_sig = ", ".join(
                        f"{p['type']} {p['name']}" + (f" = {p['default']}" if p["default"] is not None else "")
                        for p in defn.params
                    )
                    defn.signature = f"({param_sig}) -> {defn.return_type or 'void'}"
                    merged_decl_usrs.add(decl.usr)
                    # Copy definition onto header class slot so it lives inside the class container
                    decl.is_definition = True
                    decl.file_posix = defn.file_posix
                    decl.line = defn.line
                    decl.end_line = defn.end_line
                    decl.col = defn.col
                    decl.body_text = defn.body_text
                    decl.body_raw_text = defn.body_raw_text
                    decl.body_start_line = defn.body_start_line
                    decl.docstring = defn.docstring
                    decl.params = defn.params
                    decl.signature = defn.signature
                    decl.declaration_file = defn.declaration_file
                    decl.declaration_line = defn.declaration_line
                    defn.node_id = "__MERGED__"

            # Merge free function definitions with header prototypes
            for defn in mod.functions:
                decl = header_funcs.get(defn.usr)
                if decl is None:
                    for hf in header_funcs.values():
                        if hf.name == defn.name and hf.namespaces == defn.namespaces and len(hf.params) == len(defn.params):
                            decl = hf
                            break
                if decl is not None:
                    defn.declaration_file = decl.file_posix
                    defn.declaration_line = decl.line
                    if not defn.docstring and decl.docstring:
                        defn.docstring = decl.docstring
                    for idx, p in enumerate(defn.params):
                        if p["default"] is None and idx < len(decl.params) and decl.params[idx]["default"] is not None:
                            p["default"] = decl.params[idx]["default"]
                    param_sig = ", ".join(
                        f"{p['type']} {p['name']}" + (f" = {p['default']}" if p["default"] is not None else "")
                        for p in defn.params
                    )
                    defn.signature = f"({param_sig}) -> {defn.return_type or 'void'}"
                    merged_decl_usrs.add(decl.usr)

        return header_classes, header_methods, merged_decl_usrs

    def _extract_body_steps_and_refs(
        self,
        sym: _CppSymbol,
        fn_node: Dict[str, Any],
        class_members: Dict[str, str],
    ) -> Tuple[List[Tuple[str, str, int, Optional[str]]], Dict[str, str]]:
        """Parse function body into logic_step children, call refs, state reads/writes, and local var types."""
        body_clean = sym.body_text
        body_raw = sym.body_raw_text
        if not body_clean.strip():
            return [], {}

        base_line = sym.body_start_line
        local_types: Dict[str, str] = {}
        for p in sym.params:
            t_clean = _clean_type_name(p["type"])
            if t_clean and t_clean not in _CPP_KEYWORDS:
                local_types[p["name"]] = t_clean

        # Detect local variable declarations inside body
        for m_var in re.finditer(
            r"(?:^|[;{}])\s*(?:const\s+|static\s+)?([A-Za-z_][A-Za-z0-9_:<>]*\s*[*&]?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|;|\(|{)",
            body_clean,
        ):
            v_type = _clean_type_name(m_var.group(1))
            v_name = m_var.group(2)
            if v_type not in _CPP_KEYWORDS and v_name not in _CPP_KEYWORDS and v_name not in local_types:
                local_types[v_name] = v_type

        state_reads: Set[str] = set()
        state_writes: Set[str] = set()
        calls: List[Tuple[str, str, int, Optional[str]]] = []  # (callee, receiver, line, step_node_id)

        def record_state(text: str) -> None:
            # Explicit this->member
            for m in re.finditer(r"this\s*->\s*([A-Za-z_][A-Za-z0-9_]*)\s*(\+?=|-=|\*=|/=|=)?", text):
                fld = m.group(1)
                op = m.group(2)
                if op and op != "==":
                    state_writes.add(f"this->{fld}")
                else:
                    state_reads.add(f"this->{fld}")
            # Direct class member references (e.g. m_integral += ...)
            for mem in class_members:
                for m in re.finditer(rf"\b({re.escape(mem)})\b\s*(\+?=|-=|\*=|/=|=)?", text):
                    op = m.group(2)
                    if op and op != "==":
                        state_writes.add(f"this->{mem}")
                    else:
                        state_reads.add(f"this->{mem}")

        def record_calls(text: str, line_no: int, owner_step_id: Optional[str]) -> None:
            # Member calls: obj.method(...) or obj->method(...)
            for m in re.finditer(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:\.|->)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(", text):
                recv, meth = m.group(1), m.group(2)
                if meth not in _CPP_KEYWORDS:
                    calls.append((meth, recv, line_no, owner_step_id))
            # Qualified or free calls: ns::fn(...) or fn(...)
            for m in re.finditer(r"(?<![.\w>])([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)\s*\(", text):
                name = m.group(1)
                if name in _CPP_KEYWORDS or name in _CONTROL_KEYWORDS:
                    continue
                if "::" in name:
                    calls.append((name, "", line_no, owner_step_id))
                else:
                    calls.append((name, "", line_no, owner_step_id))
            # Stream / I/O identifier tokens
            for io_tok in ("std::cin", "std::cout", "std::cerr", "std::clog"):
                if io_tok in text:
                    calls.append((io_tok, "", line_no, owner_step_id))

        # Split top-level statements inside body into logic_steps
        step_lines: List[Tuple[str, str, int, int, str]] = []  # (subkind, label, s_ln, e_ln, snippet)
        i = 0
        n = len(body_clean)
        compute_buf: List[Tuple[int, int, str]] = []

        def flush_compute() -> None:
            if not compute_buf:
                return
            s_ln = compute_buf[0][0]
            e_ln = compute_buf[-1][1]
            lbl = compute_buf[0][2] if len(compute_buf) == 1 else f"compute ({len(compute_buf)} stmts)"
            joined = "\n".join(x[2] for x in compute_buf)
            step_lines.append(("compute_group", lbl[:56], s_ln, e_ln, joined))
            compute_buf.clear()

        while i < n:
            if body_clean[i].isspace() or body_clean[i] == ";":
                i += 1
                continue
            next_semi = body_clean.find(";", i)
            next_brace = body_clean.find("{", i)
            if next_semi == -1 and next_brace == -1:
                break
            is_blk = next_brace != -1 and (next_semi == -1 or next_brace < next_semi)
            head_end = next_brace if is_blk else next_semi
            stmt_clean = body_clean[i:head_end].strip()
            stmt_raw = body_raw[i:head_end].strip()
            s_ln = base_line + _line_number_at(body_clean, i) - 1
            if is_blk:
                close_b = _find_matching_brace(body_clean, next_brace)
                e_ln = base_line + _line_number_at(body_clean, close_b) - 1
                blk_clean = body_clean[i : close_b + 1]
                blk_raw = body_raw[i : close_b + 1]
                i = close_b + 1
            else:
                e_ln = base_line + _line_number_at(body_clean, next_semi) - 1
                blk_clean = stmt_clean
                blk_raw = stmt_raw
                i = next_semi + 1

            first_word = re.match(r"([A-Za-z_][A-Za-z0-9_]*)", stmt_clean)
            kw = first_word.group(1) if first_word else ""
            one_line = re.sub(r"\s+", " ", stmt_raw).strip()

            if kw in ("if", "switch", "else"):
                flush_compute()
                step_lines.append(("decision", one_line[:56] or "decision", s_ln, e_ln, blk_clean))
            elif kw in ("for", "while", "do"):
                flush_compute()
                step_lines.append(("loop", one_line[:56] or "loop", s_ln, e_ln, blk_clean))
            elif kw in ("try", "catch"):
                flush_compute()
                step_lines.append(("try_block", one_line[:56] or "try", s_ln, e_ln, blk_clean))
            elif kw == "return":
                flush_compute()
                step_lines.append(("return_step", one_line[:56] or "return", s_ln, e_ln, blk_clean))
            elif "this->" in stmt_clean or any(
                re.search(rf"\b{re.escape(m)}\s*(?:\+?=|-=|\*=|/=|=)(?!=)", stmt_clean) for m in class_members
            ):
                flush_compute()
                step_lines.append(("state_update", one_line[:56] or "state_update", s_ln, e_ln, blk_clean))
            elif "(" in stmt_clean or "std::cout" in stmt_clean or "std::cerr" in stmt_clean or "std::cin" in stmt_clean:
                flush_compute()
                step_lines.append(("call_step", one_line[:56] or "call", s_ln, e_ln, blk_clean))
            else:
                compute_buf.append((s_ln, e_ln, one_line or stmt_clean[:40]))

            _ = blk_raw

        flush_compute()

        complexity = 1
        prev_step_id: Optional[str] = None
        for idx, (subkind, label, s_ln, e_ln, snippet) in enumerate(step_lines, start=1):
            if subkind in ("decision", "loop", "try_block"):
                complexity += 1
            sid = self._alloc_id(f"step:{_slugify(sym.qualified_name)}:{subkind}_{idx}")
            snode = self._make_node(
                nid=sid,
                parent_id=fn_node["id"],
                kind="logic_step",
                subkind=subkind,
                label=label,
                qualified_name=f"{sym.qualified_name}.step_{idx}",
                file_posix=sym.file_posix,
                line=s_ln,
                end_line=e_ln,
                col=4,
                depth=fn_node["depth"] + 1,
                signature=label,
            )
            fn_node["children"].append(snode)
            record_state(snippet)
            record_calls(snippet, s_ln, sid)
            if prev_step_id is not None:
                self._add_edge(prev_step_id, sid, "control_flow", "next")
            prev_step_id = sid

        if not step_lines:
            record_state(body_clean)
            record_calls(body_clean, sym.line, fn_node["id"])

        fn_node["stateReads"] = sorted(state_reads)
        fn_node["stateWrites"] = sorted(state_writes)
        fn_node["metrics"]["complexity"] = complexity
        return calls, local_types

    def _wrap_in_folders(self, mod_nodes: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Wrap module nodes into recursive `folder` containers derived from `rel_posix`."""
        folder_nodes: Dict[str, Dict[str, Any]] = {}
        top_level: List[Dict[str, Any]] = []

        def ensure_folder(rel_dir: str) -> Dict[str, Any]:
            if rel_dir in folder_nodes:
                return folder_nodes[rel_dir]
            parts = rel_dir.split("/")
            parent_id: Optional[str] = None
            depth = 0
            parent_node: Optional[Dict[str, Any]] = None
            if len(parts) > 1:
                parent_node = ensure_folder("/".join(parts[:-1]))
                parent_id = parent_node["id"]
                depth = parent_node["depth"] + 1
            fid = self._alloc_id(f"folder:{_slugify(rel_dir)}")
            dir_path = (self.project_root / rel_dir).resolve().as_posix()
            fnode = self._make_node(
                nid=fid,
                parent_id=parent_id,
                kind="folder",
                subkind="directory",
                label=parts[-1],
                qualified_name=rel_dir,
                file_posix=dir_path,
                line=1,
                end_line=1,
                col=0,
                depth=depth,
                signature=f"{rel_dir}/",
            )
            folder_nodes[rel_dir] = fnode
            if parent_node is not None:
                parent_node["children"].append(fnode)
            else:
                top_level.append(fnode)
            return fnode

        def shift_depths(node: Dict[str, Any], delta: int) -> None:
            node["depth"] += delta
            for ch in node.get("children", []):
                shift_depths(ch, delta)

        for mnode in mod_nodes:
            mod = self.modules.get(mnode["file"])
            rel = mod.rel_posix if mod else Path(mnode["file"]).name
            if "/" in rel:
                rel_dir = rel.rsplit("/", 1)[0]
                fnode = ensure_folder(rel_dir)
                mnode["parentId"] = fnode["id"]
                delta = (fnode["depth"] + 1) - mnode["depth"]
                if delta:
                    shift_depths(mnode, delta)
                fnode["children"].append(mnode)
            else:
                top_level.append(mnode)

        return top_level

    def _truncate_max_depth(self, top_nodes: List[Dict[str, Any]]) -> None:
        if self.max_depth <= 0:
            return
        max_d = self.max_depth
        lift_map: Dict[str, str] = {}
        removed_ids: Set[str] = set()

        def prune(node: Dict[str, Any], last_retained_id: str) -> None:
            if node["depth"] > max_d:
                removed_ids.add(node["id"])
                lift_map[node["id"]] = last_retained_id
                for ch in node.get("children", []):
                    prune(ch, last_retained_id)
                node["children"] = []
                return
            kept: List[Dict[str, Any]] = []
            for ch in node.get("children", []):
                if ch["depth"] > max_d:
                    prune(ch, node["id"])
                else:
                    prune(ch, ch["id"])
                    kept.append(ch)
            node["children"] = kept

        for tn in top_nodes:
            prune(tn, tn["id"])

        for rid in removed_ids:
            self.node_by_id.pop(rid, None)

        new_edges: List[Dict[str, Any]] = []
        seen_e: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
        for e in self.edges:
            s = lift_map.get(e["source"], e["source"])
            t = lift_map.get(e["target"], e["target"])
            if s == t or s not in self.node_by_id or t not in self.node_by_id:
                continue
            sig = (s, t, e["kind"])
            if sig in seen_e:
                seen_e[sig]["weight"] = int(seen_e[sig]["weight"]) + int(e.get("weight", 1))
                if e.get("is_feedback"):
                    seen_e[sig]["is_feedback"] = True
            else:
                ne = dict(e)
                ne["source"] = s
                ne["target"] = t
                seen_e[sig] = ne
                new_edges.append(ne)
        self.edges = new_edges

    def _compute_importance(self) -> None:
        max_deg = max(
            (n["metrics"]["inDegree"] + n["metrics"]["outDegree"] for n in self.node_by_id.values()),
            default=1,
        ) or 1
        kind_bonus = {
            "folder": 0.72,
            "module": 0.70,
            "class": 0.65,
            "function": 0.58,
            "method": 0.55,
            "ext_input": 0.50,
            "ext_output": 0.50,
            "library": 0.42,
            "logic_step": 0.30,
        }
        for n in self.node_by_id.values():
            deg = n["metrics"]["inDegree"] + n["metrics"]["outDegree"]
            score = 0.55 * (deg / max_deg) + 0.45 * kind_bonus.get(n["kind"], 0.4)
            n["importance"] = round(max(0.05, min(1.0, score)), 3)

    def _detect_recursive_cycles(self) -> None:
        adj: Dict[str, List[Dict[str, Any]]] = {}
        for e in self.edges:
            if e["kind"] == "call_flow":
                adj.setdefault(e["source"], []).append(e)
                if e["source"] == e["target"]:
                    e["is_feedback"] = True

        # Tarjan/DFS back-edge cycle marking
        color: Dict[str, int] = {}

        def dfs(u: str) -> None:
            color[u] = 1
            for e in adj.get(u, []):
                v = e["target"]
                c = color.get(v, 0)
                if c == 1:
                    e["is_feedback"] = True
                elif c == 0:
                    dfs(v)
            color[u] = 2

        for nid in list(adj.keys()):
            if color.get(nid, 0) == 0:
                dfs(nid)

    def analyze(self) -> Dict[str, Any]:
        self._collect_modules()
        header_classes, _header_methods, merged_decl_usrs = self._pair_headers_and_sources()

        mod_nodes: List[Dict[str, Any]] = []
        class_nodes_by_name: Dict[str, Dict[str, Any]] = {}
        class_members_by_name: Dict[str, Dict[str, str]] = {}
        fn_nodes_by_name: Dict[str, List[Dict[str, Any]]] = {}
        fn_nodes_by_qname: Dict[str, Dict[str, Any]] = {}
        method_by_class_and_name: Dict[Tuple[str, str], Dict[str, Any]] = {}
        lib_nodes_by_key: Dict[str, Dict[str, Any]] = {}
        ext_nodes_by_key: Dict[str, Dict[str, Any]] = {}

        pending_calls: List[Tuple[Dict[str, Any], _CppSymbol, List[Tuple[str, str, int, Optional[str]]], Dict[str, str]]] = []
        # Map each module to its library/include nodes
        sorted_mods = sorted(self.modules.values(), key=lambda m: m.rel_posix)

        # Pass 1: create module, class, method, and function nodes
        for mod in sorted_mods:
            m_lines = max(1, len(mod.source.splitlines()))
            mid = self._alloc_id(f"mod:{_slugify(mod.rel_posix)}")
            mnode = self._make_node(
                nid=mid,
                parent_id=None,
                kind="module",
                subkind=None,
                label=mod.path.name,
                qualified_name=mod.rel_posix,
                file_posix=mod.posix,
                line=1,
                end_line=m_lines,
                col=0,
                depth=0,
                docstring=mod.header_docstring,
                signature=mod.rel_posix,
            )
            mod.node_id = mid
            mod_nodes.append(mnode)

            # Classes defined in this file
            for cls in mod.classes:
                cid = self._alloc_id(f"cls:{_slugify(cls.qualified_name)}")
                cnode = self._make_node(
                    nid=cid,
                    parent_id=mid,
                    kind="class",
                    subkind=cls.subkind,
                    label=cls.name,
                    qualified_name=cls.qualified_name,
                    file_posix=cls.file_posix,
                    line=cls.line,
                    end_line=cls.end_line,
                    col=cls.col,
                    depth=1,
                    docstring=cls.docstring,
                    signature=cls.signature,
                    usr=cls.usr,
                )
                cls.node_id = cid
                mnode["children"].append(cnode)
                class_nodes_by_name[cls.name] = cnode
                class_nodes_by_name[cls.qualified_name] = cnode
                class_members_by_name[cls.name] = dict(cls.member_vars)

                for meth in cls.methods:
                    meth_id = self._alloc_id(f"meth:{_slugify(meth.qualified_name)}")
                    outputs = [] if meth.return_type in ("", "void") else [{"name": "return", "type": meth.return_type, "expr": None}]
                    mn_node = self._make_node(
                        nid=meth_id,
                        parent_id=cid,
                        kind="method",
                        subkind=meth.subkind,
                        label=meth.name,
                        qualified_name=meth.qualified_name,
                        file_posix=meth.file_posix,
                        line=meth.line,
                        end_line=meth.end_line,
                        col=meth.col,
                        depth=2,
                        docstring=meth.docstring,
                        signature=meth.signature,
                        inputs=meth.params,
                        outputs=outputs,
                        usr=meth.usr,
                        declaration_file=meth.declaration_file,
                        declaration_line=meth.declaration_line,
                    )
                    meth.node_id = meth_id
                    cnode["children"].append(mn_node)
                    method_by_class_and_name[(cls.name, meth.name)] = mn_node
                    fn_nodes_by_qname[meth.qualified_name] = mn_node
                    fn_nodes_by_name.setdefault(meth.name, []).append(mn_node)
                    calls, local_types = self._extract_body_steps_and_refs(meth, mn_node, cls.member_vars)
                    pending_calls.append((mn_node, meth, calls, local_types))

            # Unmerged out-of-line methods (whose header wasn't present)
            for meth in mod.out_of_line_methods:
                if meth.node_id == "__MERGED__":
                    continue
                owner_node = class_nodes_by_name.get(meth.owner_class or "") or mnode
                meth_id = self._alloc_id(f"meth:{_slugify(meth.qualified_name)}")
                outputs = [] if meth.return_type in ("", "void") else [{"name": "return", "type": meth.return_type, "expr": None}]
                mn_node = self._make_node(
                    nid=meth_id,
                    parent_id=owner_node["id"],
                    kind="method",
                    subkind=meth.subkind,
                    label=meth.name,
                    qualified_name=meth.qualified_name,
                    file_posix=meth.file_posix,
                    line=meth.line,
                    end_line=meth.end_line,
                    col=meth.col,
                    depth=owner_node["depth"] + 1,
                    docstring=meth.docstring,
                    signature=meth.signature,
                    inputs=meth.params,
                    outputs=outputs,
                    usr=meth.usr,
                    declaration_file=meth.declaration_file,
                    declaration_line=meth.declaration_line,
                )
                meth.node_id = meth_id
                owner_node["children"].append(mn_node)
                if meth.owner_class:
                    method_by_class_and_name[(meth.owner_class, meth.name)] = mn_node
                fn_nodes_by_qname[meth.qualified_name] = mn_node
                fn_nodes_by_name.setdefault(meth.name, []).append(mn_node)
                c_members = class_members_by_name.get(meth.owner_class or "", {})
                calls, local_types = self._extract_body_steps_and_refs(meth, mn_node, c_members)
                pending_calls.append((mn_node, meth, calls, local_types))

            # Free functions (skip header prototype if paired with definition)
            for fn in mod.functions:
                if mod.is_header and fn.usr in merged_decl_usrs and not fn.is_definition:
                    continue
                fid = self._alloc_id(f"fn:{_slugify(fn.qualified_name)}")
                outputs = [] if fn.return_type in ("", "void") else [{"name": "return", "type": fn.return_type, "expr": None}]
                fnode = self._make_node(
                    nid=fid,
                    parent_id=mid,
                    kind="function",
                    subkind=fn.subkind,
                    label=fn.name,
                    qualified_name=fn.qualified_name,
                    file_posix=fn.file_posix,
                    line=fn.line,
                    end_line=fn.end_line,
                    col=fn.col,
                    depth=1,
                    docstring=fn.docstring,
                    signature=fn.signature,
                    inputs=fn.params,
                    outputs=outputs,
                    usr=fn.usr,
                    declaration_file=fn.declaration_file,
                    declaration_line=fn.declaration_line,
                )
                fn.node_id = fid
                mnode["children"].append(fnode)
                fn_nodes_by_qname[fn.qualified_name] = fnode
                fn_nodes_by_name.setdefault(fn.name, []).append(fnode)
                calls, local_types = self._extract_body_steps_and_refs(fn, fnode, {})
                pending_calls.append((fnode, fn, calls, local_types))

        # Pass 2: #include edges (local header -> module, system/external -> library node)
        for mod in sorted_mods:
            if not mod.node_id:
                continue
            for inc in mod.includes:
                resolved = self._resolve_include(mod.path, inc)
                if resolved and resolved.as_posix() in self.modules:
                    tgt_mod = self.modules[resolved.as_posix()]
                    if tgt_mod.node_id and tgt_mod.node_id != mod.node_id:
                        self._add_edge(
                            tgt_mod.node_id,
                            mod.node_id,
                            "library_feed",
                            f"#include \"{inc.raw}\"",
                            metadata={"line": inc.line, "include": inc.raw},
                        )
                elif inc.is_system:
                    lib_key = inc.raw
                    if lib_key not in lib_nodes_by_key:
                        lid = self._alloc_id(f"lib:{_slugify(lib_key)}")
                        lnode = self._make_node(
                            nid=lid,
                            parent_id=None,
                            kind="library",
                            subkind="stdlib" if "/" not in lib_key else "third_party",
                            label=f"<{lib_key}>",
                            qualified_name=f"lib:{lib_key}",
                            file_posix=mod.posix,
                            line=inc.line,
                            end_line=inc.line,
                            col=0,
                            depth=0,
                            signature=f"#include <{lib_key}>",
                        )
                        lib_nodes_by_key[lib_key] = lnode
                    self._add_edge(
                        lib_nodes_by_key[lib_key]["id"],
                        mod.node_id,
                        "library_feed",
                        f"<{lib_key}>",
                        metadata={"line": inc.line, "include": lib_key},
                    )

        # Pass 3: Resolve calls, member calls, boundary I/O, and state_feedback edges
        for fn_node, sym, calls, local_types in pending_calls:
            owner_cls_name = sym.owner_class
            owner_members = class_members_by_name.get(owner_cls_name or "", {})
            all_calls_seen: List[str] = []
            unresolved: List[str] = []

            for callee, recv, ln, _step_id in calls:
                full_ref = f"{recv}.{callee}" if recv else callee
                if full_ref not in all_calls_seen:
                    all_calls_seen.append(full_ref)

                # Boundary I/O checks
                if full_ref in _EXT_INPUT_PATTERNS or callee in _EXT_INPUT_PATTERNS:
                    io_lbl = _EXT_INPUT_PATTERNS.get(full_ref) or _EXT_INPUT_PATTERNS[callee]
                    key = f"in:{io_lbl}"
                    if key not in ext_nodes_by_key:
                        eid = self._alloc_id(f"ext_in:{_slugify(io_lbl)}")
                        ext_nodes_by_key[key] = self._make_node(
                            nid=eid,
                            parent_id=None,
                            kind="ext_input",
                            subkind="io",
                            label=io_lbl,
                            qualified_name=f"ext_input:{io_lbl}",
                            file_posix=sym.file_posix,
                            line=ln,
                            end_line=ln,
                            col=0,
                            depth=0,
                            signature=io_lbl,
                        )
                    self._add_edge(ext_nodes_by_key[key]["id"], fn_node["id"], "io_sink", io_lbl, metadata={"line": ln})
                    continue

                if full_ref in _EXT_OUTPUT_PATTERNS or callee in _EXT_OUTPUT_PATTERNS:
                    io_lbl = _EXT_OUTPUT_PATTERNS.get(full_ref) or _EXT_OUTPUT_PATTERNS[callee]
                    key = f"out:{io_lbl}"
                    if key not in ext_nodes_by_key:
                        eid = self._alloc_id(f"ext_out:{_slugify(io_lbl)}")
                        ext_nodes_by_key[key] = self._make_node(
                            nid=eid,
                            parent_id=None,
                            kind="ext_output",
                            subkind="io",
                            label=io_lbl,
                            qualified_name=f"ext_output:{io_lbl}",
                            file_posix=sym.file_posix,
                            line=ln,
                            end_line=ln,
                            col=0,
                            depth=0,
                            signature=io_lbl,
                        )
                    self._add_edge(fn_node["id"], ext_nodes_by_key[key]["id"], "io_sink", io_lbl, metadata={"line": ln})
                    continue

                target_node: Optional[Dict[str, Any]] = None
                if recv == "this" and owner_cls_name:
                    target_node = method_by_class_and_name.get((owner_cls_name, callee))
                elif recv:
                    recv_type = _clean_type_name(local_types.get(recv) or owner_members.get(recv) or "")
                    if recv_type:
                        target_node = method_by_class_and_name.get((recv_type, callee))
                    if target_node is None:
                        # Check if recv itself is a class/namespace name
                        target_node = method_by_class_and_name.get((recv, callee))
                else:
                    if owner_cls_name:
                        target_node = method_by_class_and_name.get((owner_cls_name, callee))
                    if target_node is None and callee in fn_nodes_by_qname:
                        target_node = fn_nodes_by_qname[callee]
                    if target_node is None and callee in fn_nodes_by_name:
                        target_node = fn_nodes_by_name[callee][0]
                    if target_node is None and "::" in callee:
                        short = callee.split("::")[-1]
                        cls_part = callee.split("::")[-2]
                        target_node = method_by_class_and_name.get((cls_part, short)) or (
                            fn_nodes_by_name.get(short, [None])[0]
                        )

                if target_node is not None:
                    is_self = target_node["id"] == fn_node["id"]
                    self._add_edge(
                        fn_node["id"],
                        target_node["id"],
                        "call_flow",
                        f"{recv}.{callee}()" if recv else f"{callee}()",
                        is_feedback=is_self,
                        metadata={"line": ln, "receiver": recv or None},
                    )
                else:
                    if full_ref not in unresolved:
                        unresolved.append(full_ref)

            fn_node["calls"] = all_calls_seen
            fn_node["unresolvedCalls"] = unresolved

        # Pass 4: Intra-class member state_feedback edges (header + source classes)
        all_classes_for_state: List[_CppSymbol] = []
        seen_cls_ids: Set[str] = set()
        for mod in sorted_mods:
            for cls in mod.classes:
                if cls.node_id and cls.node_id not in seen_cls_ids:
                    seen_cls_ids.add(cls.node_id)
                    all_classes_for_state.append(cls)
        for cls in all_classes_for_state:
            writers_by_field: Dict[str, List[Dict[str, Any]]] = {}
            readers_by_field: Dict[str, List[Dict[str, Any]]] = {}
            for m in cls.methods:
                if not m.node_id or m.node_id not in self.node_by_id:
                    continue
                mn = self.node_by_id[m.node_id]
                for w in mn.get("stateWrites", []):
                    writers_by_field.setdefault(w, []).append(mn)
                for r in mn.get("stateReads", []):
                    readers_by_field.setdefault(r, []).append(mn)
            for fld, writers in writers_by_field.items():
                readers = readers_by_field.get(fld, [])
                for w_node in writers:
                    for r_node in readers:
                        self._add_edge(
                            w_node["id"],
                            r_node["id"],
                            "state_feedback",
                            fld,
                            is_feedback=True,
                            metadata={"stateField": fld},
                        )

        self._detect_recursive_cycles()

        top_nodes = self._wrap_in_folders(mod_nodes)
        top_nodes.extend(lib_nodes_by_key.values())
        top_nodes.extend(ext_nodes_by_key.values())

        self._truncate_max_depth(top_nodes)
        _recompute_degrees_and_summary_inplace(self.node_by_id, self.edges)
        self._compute_importance()

        analyzed_files = sorted(m.posix for m in self.modules.values())
        summary = _build_summary(self.node_by_id, self.edges, len(analyzed_files))

        return {
            "schemaVersion": SCHEMA_VERSION,
            "language": self._language,
            "rootFile": self.root_file.as_posix(),
            "analyzedFiles": analyzed_files,
            "followImports": self.follow_imports,
            "maxDepthConfigured": self.max_depth,
            "generatedAt": _now_utc_iso(),
            "diagnostics": self.diagnostics,
            "nodes": top_nodes,
            "edges": self.edges,
            "summary": summary,
        }


def _parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="cpp_analyzer.py",
        description="Analyze C/C++ source files or compile_commands.json into canonical FlowGraph v1.0 JSON.",
    )
    parser.add_argument("target", help="Path to a C/C++ file, directory, or compile_commands.json.")
    parser.add_argument("--follow-imports", action="store_true", default=False, help="Follow local #include directives.")
    parser.add_argument("--max-depth", type=int, default=0, help="Maximum hierarchy depth (0 = unlimited).")
    parser.add_argument("--compile-commands", default="", help="Explicit path to compile_commands.json.")
    parser.add_argument("--clang-path", default="", help="Explicit path to clang++ / clang executable.")
    parser.add_argument("--clang-ast-json", default="", help="Path to pre-generated Clang -ast-dump=json file.")
    parser.add_argument("--no-ignore", action="store_true", default=False, help="Disable ignore file matching.")
    parser.add_argument("--pretty", action="store_true", default=False, help="Pretty-print JSON output.")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = _parse_args(argv)
    target_p = Path(args.target)
    if not target_p.exists():
        print(f"Error: target does not exist: {target_p}", file=sys.stderr)
        return 1
    if args.clang_ast_json:
        ast_data = json.loads(Path(args.clang_ast_json).read_text(encoding="utf-8"))
        graph = parse_clang_ast_json(ast_data, target_p)
    else:
        analyzer = CppFlowAnalyzer(
            root_file=target_p,
            follow_imports=bool(args.follow_imports),
            max_depth=int(args.max_depth),
            use_ignore_files=not bool(args.no_ignore),
            compile_commands_path=Path(args.compile_commands) if args.compile_commands else None,
            clang_path=args.clang_path or None,
        )
        graph = analyzer.analyze()
    sys.stdout.write(json.dumps(graph, indent=2 if args.pretty else None) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
