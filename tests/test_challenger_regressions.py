"""Permanent regression tests for Challenger findings on Code Flow Explorer."""

from __future__ import annotations

import json
import re
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Dict, List

TESTS_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = TESTS_DIR.parent
SCRIPTS_DIR = PROJECT_ROOT / "scripts"
MEDIA_DIR = PROJECT_ROOT / "media"

if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from build_vsix import render_standalone_preview  # noqa: E402
from test_analyzer import assert_valid_flow_graph, run_analyzer  # noqa: E402
from test_ui_browser import HeadlessEdgeSession, find_edge_executable  # noqa: E402


class TestChallengerRegressions(unittest.TestCase):
    """Regression suite covering package search root, dotted imports, and template substitution."""

    def test_package_parent_search_root_resolves_sibling_packages(self) -> None:
        """Regression 1: entry inside pkg_a resolves both pkg_a.utils and sibling pkg_b.utils."""
        with tempfile.TemporaryDirectory(prefix="cfe_reg1_") as tmp:
            proj = Path(tmp) / "proj"
            pkg_a = proj / "pkg_a"
            pkg_b = proj / "pkg_b"
            pkg_a.mkdir(parents=True)
            pkg_b.mkdir(parents=True)

            (pkg_a / "__init__.py").write_text("", encoding="utf-8")
            (pkg_b / "__init__.py").write_text("", encoding="utf-8")

            utils_a = pkg_a / "utils.py"
            utils_a.write_text(
                "def helper(x: int) -> int:\n    return x + 1\n",
                encoding="utf-8",
            )

            utils_b = pkg_b / "utils.py"
            utils_b.write_text(
                "def helper(x: int) -> int:\n    return x * 2\n",
                encoding="utf-8",
            )

            entry = pkg_a / "entry.py"
            entry.write_text(
                "from pkg_a.utils import helper as ha\n"
                "from pkg_b.utils import helper as hb\n\n\n"
                "def compute(v: int) -> int:\n"
                "    return hb(ha(v))\n",
                encoding="utf-8",
            )

            proc = run_analyzer(entry, follow_imports=True)
            self.assertEqual(proc.returncode, 0, f"Analyzer failed: {proc.stderr}")
            graph = json.loads(proc.stdout)
            by_id = assert_valid_flow_graph(self, graph, expect_follow_imports=True)

            analyzed = set(graph["analyzedFiles"])
            utils_a_posix = utils_a.resolve().as_posix()
            utils_b_posix = utils_b.resolve().as_posix()
            self.assertIn(utils_a_posix, analyzed, f"Missing pkg_a/utils.py in {analyzed}")
            self.assertIn(utils_b_posix, analyzed, f"Missing pkg_b/utils.py in {analyzed}")

            helper_a_nodes = [
                n for n in by_id.values()
                if n["kind"] == "function" and n["label"] == "helper" and n["file"] == utils_a_posix
            ]
            helper_b_nodes = [
                n for n in by_id.values()
                if n["kind"] == "function" and n["label"] == "helper" and n["file"] == utils_b_posix
            ]
            self.assertEqual(len(helper_a_nodes), 1, f"Expected helper in pkg_a/utils.py: {helper_a_nodes}")
            self.assertEqual(len(helper_b_nodes), 1, f"Expected helper in pkg_b/utils.py: {helper_b_nodes}")

            call_targets = {e["target"] for e in graph["edges"] if e["kind"] == "call_flow"}
            self.assertIn(helper_a_nodes[0]["id"], call_targets, "Missing call_flow edge to pkg_a.utils.helper")
            self.assertIn(helper_b_nodes[0]["id"], call_targets, "Missing call_flow edge to pkg_b.utils.helper")

    def test_dotted_module_imports_without_collision(self) -> None:
        """Regression 2: import pkg_a.utils and pkg_a.other resolve distinct helper_a / helper_b calls."""
        with tempfile.TemporaryDirectory(prefix="cfe_reg2_") as tmp:
            proj = Path(tmp) / "proj"
            pkg_a = proj / "pkg_a"
            pkg_a.mkdir(parents=True)

            (pkg_a / "__init__.py").write_text("", encoding="utf-8")
            mod_utils = pkg_a / "utils.py"
            mod_utils.write_text(
                "def helper_a(v: int) -> int:\n    return v + 10\n",
                encoding="utf-8",
            )
            mod_other = pkg_a / "other.py"
            mod_other.write_text(
                "def helper_b(v: int) -> int:\n    return v * 3\n",
                encoding="utf-8",
            )
            main_py = proj / "main.py"
            main_py.write_text(
                "import pkg_a.utils\n"
                "import pkg_a.other\n\n\n"
                "def run_pipeline(v: int) -> int:\n"
                "    a = pkg_a.utils.helper_a(v)\n"
                "    b = pkg_a.other.helper_b(a)\n"
                "    return b\n",
                encoding="utf-8",
            )

            proc = run_analyzer(main_py, follow_imports=True)
            self.assertEqual(proc.returncode, 0, f"Analyzer failed: {proc.stderr}")
            graph = json.loads(proc.stdout)
            by_id = assert_valid_flow_graph(self, graph, expect_follow_imports=True)

            analyzed = set(graph["analyzedFiles"])
            utils_posix = mod_utils.resolve().as_posix()
            other_posix = mod_other.resolve().as_posix()
            self.assertIn(utils_posix, analyzed, f"Missing pkg_a/utils.py in {analyzed}")
            self.assertIn(other_posix, analyzed, f"Missing pkg_a/other.py in {analyzed}")

            helper_a_nodes = [
                n for n in by_id.values()
                if n["kind"] == "function" and n["label"] == "helper_a" and n["file"] == utils_posix
            ]
            helper_b_nodes = [
                n for n in by_id.values()
                if n["kind"] == "function" and n["label"] == "helper_b" and n["file"] == other_posix
            ]
            self.assertEqual(len(helper_a_nodes), 1, f"Expected helper_a in pkg_a/utils.py: {helper_a_nodes}")
            self.assertEqual(len(helper_b_nodes), 1, f"Expected helper_b in pkg_a/other.py: {helper_b_nodes}")

            call_targets = {e["target"] for e in graph["edges"] if e["kind"] == "call_flow"}
            self.assertIn(helper_a_nodes[0]["id"], call_targets, "Missing call_flow edge to pkg_a.utils.helper_a")
            self.assertIn(helper_b_nodes[0]["id"], call_targets, "Missing call_flow edge to pkg_a.other.helper_b")

    def test_single_pass_template_substitution_preserves_literal_tokens(self) -> None:
        """Regression 3: literal template tokens in analyzed Python do not break or re-expand HTML."""
        with tempfile.TemporaryDirectory(prefix="cfe_reg3_") as tmp:
            tmp_dir = Path(tmp)
            snippet = tmp_dir / "tokens_snippet.py"
            snippet.write_text(
                'def emit_tokens(prefix: str) -> list[str]:\n'
                '    items = [prefix, "{{SCRIPT_URI}}", "{{CSP_META}}", "</script>"]\n'
                '    return items\n\n\n'
                'def main() -> list[str]:\n'
                '    return emit_tokens("{{NONCE}}")\n',
                encoding="utf-8",
            )

            proc = run_analyzer(snippet, follow_imports=False)
            self.assertEqual(proc.returncode, 0, f"Analyzer failed: {proc.stderr}")
            graph = json.loads(proc.stdout)
            assert_valid_flow_graph(self, graph, expect_follow_imports=False)

            html_tpl = (MEDIA_DIR / "webview.html").read_text(encoding="utf-8")
            css_text = (MEDIA_DIR / "webview.css").read_text(encoding="utf-8")
            js_text = (MEDIA_DIR / "webview.js").read_text(encoding="utf-8")

            rendered_html = render_standalone_preview(html_tpl, css_text, js_text, proc.stdout)

            # Balanced <script> tags (exactly the initial-data script + main webview script)
            open_scripts = len(re.findall(r"<script\b", rendered_html))
            close_scripts = len(re.findall(r"</script>", rendered_html))
            self.assertEqual(open_scripts, 2, f"Expected exactly 2 <script> tags, got {open_scripts}")
            self.assertEqual(close_scripts, 2, f"Expected exactly 2 </script> tags, got {close_scripts}")

            # Extract the initial-data script block and verify literal tokens were not re-substituted
            m = re.search(
                r'<script nonce="preview">window\.__CODE_FLOW_MOCK_API__.*?window\.__INITIAL_FLOW_GRAPH__ = (.*?);</script>',
                rendered_html,
                flags=re.DOTALL,
            )
            self.assertIsNotNone(m, "Initial data script block missing or prematurely terminated")
            payload_text = m.group(1)
            self.assertNotIn("</script>", payload_text)
            self.assertNotIn("<script", payload_text)

            preview_file = tmp_dir / "preview_tokens.html"
            preview_file.write_text(rendered_html, encoding="utf-8")

            edge_path = find_edge_executable()
            if edge_path is None:
                self.skipTest("Microsoft Edge not installed; skipping headless preview check")

            session = HeadlessEdgeSession(edge_path)
            try:
                cdp = session.start()
                cdp.reset_errors()
                cdp.call("Page.navigate", {"url": preview_file.resolve().as_uri()})

                node_count = 0
                deadline = time.monotonic() + 8.0
                while time.monotonic() < deadline:
                    res: Dict[str, int] | None = cdp.evaluate(
                        """(() => {
                            const svg = document.querySelector('#flow-svg');
                            if (!svg || document.readyState !== 'complete') return null;
                            const nodes = svg.querySelectorAll('g[data-node-id], g[data-id], g.flow-node, g.node-group');
                            return { count: nodes.length };
                        })()"""
                    )
                    if res and res.get("count", 0) > 0:
                        node_count = res["count"]
                        break
                    time.sleep(0.05)

                self.assertGreater(node_count, 0, "Expected > 0 rendered SVG nodes in token-literal preview")
                self.assertEqual(cdp.console_errors, [], f"Console errors: {cdp.console_errors}")
                self.assertEqual(cdp.page_exceptions, [], f"Page exceptions: {cdp.page_exceptions}")
            finally:
                session.close()


if __name__ == "__main__":
    unittest.main()
