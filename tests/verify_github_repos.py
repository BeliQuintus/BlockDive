"""Conditional verification runner for local clones under test_repos/."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from typing import Dict, List, Optional, Tuple

TESTS_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = TESTS_DIR.parent
TEST_REPOS_DIR = PROJECT_ROOT / "test_repos"
PREVIEWS_DIR = PROJECT_ROOT / "previews"
MEDIA_DIR = PROJECT_ROOT / "media"

if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from test_analyzer import assert_valid_flow_graph, run_analyzer  # noqa: E402

REPO_TARGETS: List[Tuple[str, List[str], str]] = [
    ("simple-pid", ["simple_pid/pid.py", "simple_pid/__init__.py"], "preview_simple_pid.html"),
    ("micrograd", ["micrograd/nn.py", "micrograd/engine.py"], "preview_micrograd.html"),
    ("automated_data_engineering", ["main.py", "etl.py", "pipeline.py"], "preview_automated_etl.html"),
]


def find_entrypoint(repo_dir: Path, preferred_rel_paths: List[str]) -> Optional[Path]:
    for rel in preferred_rel_paths:
        candidate = repo_dir / rel
        if candidate.is_file():
            return candidate
    py_files = sorted(
        p for p in repo_dir.rglob("*.py")
        if not any(part.startswith(".") or part in {"tests", "test", "__pycache__"} for part in p.parts)
    )
    return py_files[0] if py_files else None


def render_standalone_preview(graph: Dict[str, object], output_path: Path) -> bool:
    html_tpl_path = MEDIA_DIR / "webview.html"
    css_path = MEDIA_DIR / "webview.css"
    js_path = MEDIA_DIR / "webview.js"
    if not (html_tpl_path.is_file() and css_path.is_file() and js_path.is_file()):
        return False

    template = html_tpl_path.read_text(encoding="utf-8")
    css = css_path.read_text(encoding="utf-8")
    js = js_path.read_text(encoding="utf-8")
    graph_json = json.dumps(graph).replace("</script>", "<\\/script>")

    initial_script = (
        '<script nonce="preview">'
        "window.__CODE_FLOW_MOCK_API__ = { postMessage(m) { "
        "(window.__CODE_FLOW_POSTED_MESSAGES__ = window.__CODE_FLOW_POSTED_MESSAGES__ || []).push(m); "
        "} };"
        f"window.__INITIAL_FLOW_GRAPH__ = {graph_json};"
        "</script>"
    )

    rendered = (
        template.replace("{{CSP_META}}", "")
        .replace("{{NONCE}}", "preview")
        .replace("{{STYLE_URI}}", f"<style>\n{css}\n</style>")
        .replace("{{INITIAL_DATA_SCRIPT}}", initial_script)
        .replace("{{SCRIPT_URI}}", f'<script nonce="preview">\n{js}\n</script>')
    )
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(rendered, encoding="utf-8")
    return True


def main() -> int:
    present_any = False
    tc = unittest.TestCase()
    failures: List[str] = []

    for repo_name, preferred_paths, preview_name in REPO_TARGETS:
        repo_dir = TEST_REPOS_DIR / repo_name
        if not repo_dir.is_dir() or not any(repo_dir.rglob("*.py")):
            print(f"[{repo_name}] SKIPPED (offline: test_repos not present)")
            continue

        present_any = True
        entrypoint = find_entrypoint(repo_dir, preferred_paths)
        if entrypoint is None:
            print(f"[{repo_name}] SKIPPED (no Python entrypoint found in {repo_dir})")
            continue

        proc = run_analyzer(entrypoint, follow_imports=True)
        if proc.returncode != 0:
            msg = f"[{repo_name}] FAILED analyzer exit {proc.returncode}: {proc.stderr.strip()}"
            print(msg)
            failures.append(msg)
            continue

        try:
            graph = json.loads(proc.stdout)
            assert_valid_flow_graph(tc, graph, expect_follow_imports=True)
        except Exception as exc:
            msg = f"[{repo_name}] FAILED schema validation: {exc}"
            print(msg)
            failures.append(msg)
            continue

        preview_path = PREVIEWS_DIR / preview_name
        wrote_preview = render_standalone_preview(graph, preview_path)
        preview_note = f", preview={preview_path.name}" if wrote_preview else ", preview=skipped(no media)"
        summary = graph["summary"]
        print(
            f"[{repo_name}] OK (files={summary['totalFiles']}, nodes={summary['totalNodes']}, "
            f"edges={summary['totalEdges']}, maxDepth={summary['maxDepthObserved']}{preview_note})"
        )

    if not present_any:
        print("OVERALL: SKIPPED (offline: test_repos not present)")
        return 0

    if failures:
        print(f"OVERALL: FAILED ({len(failures)} repo verification failure(s))")
        return 1

    print("OVERALL: PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
