#!/usr/bin/env python3
"""Pure-stdlib hierarchical .gitignore & .blockdiveignore matcher.

Supports standard gitignore syntax:
- Wildcards: ``**``, ``*``, ``?``, ``[...]``
- Leading ``/`` (anchored to the ignore file's directory)
- Trailing ``/`` (directory-only rules)
- ``!`` negation rules
- ``#`` comments and escaped leading ``\\#`` / ``\\!``
- Nested ``.gitignore`` and ``.blockdiveignore`` files evaluated top-down from
  ``project_base`` to the target path (``.blockdiveignore`` overrides ``.gitignore``
  at the same directory level).
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
from typing import Dict, List, Optional, Tuple


# Built-in defaults applied when ignore rules are enabled.
BUILTIN_IGNORE_PATTERNS: Tuple[str, ...] = (
    ".git/",
    ".hg/",
    ".svn/",
    "__pycache__/",
    ".venv/",
    "venv/",
    "env/",
    ".env/",
    "node_modules/",
    "build/",
    "dist/",
    ".tox/",
    ".nox/",
    ".mypy_cache/",
    ".pytest_cache/",
    ".ruff_cache/",
    "*.egg-info/",
    "*.pyc",
    "*.pyo",
    "*.pyd",
)

# Minimal safety exclusions even when --no-ignore is passed.
ALWAYS_SKIP_PATTERNS: Tuple[str, ...] = (
    ".git/",
    "__pycache__/",
    "*.pyc",
    "*.pyo",
    "*.pyd",
)


@dataclass(frozen=True)
class IgnoreRule:
    pattern: str
    regex: re.Pattern[str]
    negated: bool
    dir_only: bool
    base_rel: str  # POSIX relative path of the directory owning this rule ("" for project_base)


def _glob_to_regex(pattern: str) -> str:
    """Translate a gitignore glob (already stripped of leading/trailing '/') to regex."""
    i = 0
    n = len(pattern)
    out: List[str] = []

    while i < n:
        c = pattern[i]
        if c == "\\" and i + 1 < n:
            out.append(re.escape(pattern[i + 1]))
            i += 2
            continue

        if c == "*":
            if i + 1 < n and pattern[i + 1] == "*":
                # Handle **/ , /** , /**/ , or standalone **
                if i + 2 < n and pattern[i + 2] == "/":
                    out.append("(?:.*/)?")
                    i += 3
                    continue
                out.append(".*")
                i += 2
                continue
            out.append("[^/]*")
            i += 1
            continue

        if c == "?":
            out.append("[^/]")
            i += 1
            continue

        if c == "[":
            j = i + 1
            if j < n and pattern[j] in ("!", "^"):
                j += 1
            if j < n and pattern[j] == "]":
                j += 1
            while j < n and pattern[j] != "]":
                j += 1
            if j >= n:
                out.append(re.escape("["))
                i += 1
            else:
                inner = pattern[i + 1 : j]
                if inner.startswith("!") or inner.startswith("^"):
                    rest = inner[1:]
                    if "/" not in rest:
                        rest = "/" + rest
                    inner = "^" + rest
                inner = inner.replace("\\", "\\\\")
                out.append(f"[{inner}]")
                i = j + 1
            continue

        out.append(re.escape(c))
        i += 1

    return "".join(out)


def compile_gitignore_line(raw_line: str, base_rel: str = "") -> Optional[IgnoreRule]:
    """Compile a single .gitignore / .blockdiveignore line into an IgnoreRule."""
    line = raw_line.rstrip("\r\n")
    # Strip unescaped trailing spaces
    while line.endswith(" ") and not line.endswith("\\ "):
        line = line[:-1]
    line = line.replace("\\ ", " ")

    if not line:
        return None
    if line.startswith("#"):
        return None

    negated = False
    if line.startswith("!"):
        negated = True
        line = line[1:]
    elif line.startswith("\\#") or line.startswith("\\!"):
        line = line[1:]

    if not line:
        return None

    dir_only = False
    if line.endswith("/") and not line.endswith("\\/"):
        dir_only = True
        line = line[:-1]

    if not line:
        return None

    anchored = False
    if line.startswith("/"):
        anchored = True
        line = line[1:]
    elif "/" in line:
        anchored = True

    if not line:
        return None

    body = _glob_to_regex(line)
    if anchored:
        expr = f"^{body}$"
    else:
        expr = f"^(?:.*/)?{body}$"

    return IgnoreRule(
        pattern=raw_line.strip(),
        regex=re.compile(expr),
        negated=negated,
        dir_only=dir_only,
        base_rel=base_rel,
    )


def _parse_rules(lines: List[str], base_rel: str) -> List[IgnoreRule]:
    rules: List[IgnoreRule] = []
    for ln in lines:
        rule = compile_gitignore_line(ln, base_rel=base_rel)
        if rule is not None:
            rules.append(rule)
    return rules


class IgnoreMatcher:
    """Hierarchical .gitignore + .blockdiveignore matcher rooted at ``project_base``."""

    def __init__(
        self,
        project_base: Path,
        use_ignore_files: bool = True,
    ) -> None:
        self.project_base = project_base.resolve()
        self.use_ignore_files = bool(use_ignore_files)
        self._builtin_rules: List[IgnoreRule] = _parse_rules(
            list(BUILTIN_IGNORE_PATTERNS if self.use_ignore_files else ALWAYS_SKIP_PATTERNS),
            base_rel="",
        )
        self._dir_cache: Dict[str, List[IgnoreRule]] = {}

    def _rules_for_dir(self, dir_rel: str) -> List[IgnoreRule]:
        if not self.use_ignore_files:
            return []
        if dir_rel in self._dir_cache:
            return self._dir_cache[dir_rel]

        dir_path = self.project_base / dir_rel if dir_rel else self.project_base
        rules: List[IgnoreRule] = []
        for fname in (".gitignore", ".blockdiveignore"):
            ignore_file = dir_path / fname
            if ignore_file.is_file():
                try:
                    text = ignore_file.read_text(encoding="utf-8-sig", errors="replace")
                except OSError:
                    continue
                rules.extend(_parse_rules(text.splitlines(), base_rel=dir_rel))

        self._dir_cache[dir_rel] = rules
        return rules

    def _to_rel_posix(self, path: Path) -> Optional[str]:
        resolved = path.resolve()
        try:
            rel = resolved.relative_to(self.project_base)
        except ValueError:
            return None
        rel_str = rel.as_posix()
        return "" if rel_str == "." else rel_str

    def _matches_rule_set(
        self,
        rel_posix: str,
        is_dir: bool,
        rules: List[IgnoreRule],
        current_ignored: bool,
    ) -> bool:
        ignored = current_ignored
        for rule in rules:
            if rule.dir_only and not is_dir:
                continue
            if rule.base_rel:
                prefix = rule.base_rel + "/"
                if not rel_posix.startswith(prefix):
                    continue
                sub_rel = rel_posix[len(prefix) :]
            else:
                sub_rel = rel_posix
            if rule.regex.match(sub_rel):
                ignored = not rule.negated
        return ignored

    def _is_single_path_ignored(self, rel_posix: str, is_dir: bool) -> bool:
        ignored = self._matches_rule_set(rel_posix, is_dir, self._builtin_rules, False)
        if not self.use_ignore_files:
            return ignored

        parts = rel_posix.split("/")
        # Evaluate ignore files from project_base down to the immediate parent directory
        dir_rels: List[str] = [""]
        for idx in range(len(parts) - 1):
            dir_rels.append("/".join(parts[: idx + 1]))

        for d_rel in dir_rels:
            rules = self._rules_for_dir(d_rel)
            if rules:
                ignored = self._matches_rule_set(rel_posix, is_dir, rules, ignored)

        return ignored

    def is_ignored(self, path: Path, is_dir: Optional[bool] = None) -> bool:
        """Return True if ``path`` (or any ancestor directory under project_base) is ignored."""
        rel_posix = self._to_rel_posix(path)
        if rel_posix is None or rel_posix == "":
            return False

        target_is_dir = path.is_dir() if is_dir is None else bool(is_dir)
        parts = rel_posix.split("/")

        # Check ancestor directories first (standard gitignore: ignored parent excludes subtree)
        for idx in range(1, len(parts)):
            anc_rel = "/".join(parts[:idx])
            if self._is_single_path_ignored(anc_rel, is_dir=True):
                return True

        return self._is_single_path_ignored(rel_posix, is_dir=target_is_dir)
