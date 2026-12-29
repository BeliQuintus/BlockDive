"""Black-box acceptance tests for scripts/build_vsix.py, .vsix OPC zip, previews, and R5 isolation."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
BUILD_SCRIPT = PROJECT_ROOT / "scripts" / "build_vsix.py"
VSIX_PATH = PROJECT_ROOT / "dist" / "code-flow-explorer-0.1.0.vsix"
PREVIEWS_DIR = PROJECT_ROOT / "previews"


def find_uv_executable() -> str | None:
    found = shutil.which("uv")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / ("uv.exe" if os.name == "nt" else "uv")
    if candidate.exists():
        return str(candidate)
    return None


class TestVsixAndPreview(unittest.TestCase):
    """Validate VSIX build, OPC archive structure, preview HTML bundles, and R5 safety."""

    @classmethod
    def setUpClass(cls) -> None:
        uv_exe = find_uv_executable()
        runner = [uv_exe, "run", "--no-project", "--offline", "python"] if uv_exe else [sys.executable]
        cls.build_proc = subprocess.run(
            [*runner, str(BUILD_SCRIPT), "--previews"],
            cwd=str(PROJECT_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
        )

    def test_build_vsix_succeeded(self) -> None:
        self.assertEqual(
            self.build_proc.returncode,
            0,
            f"build_vsix.py --previews failed:\nSTDOUT:\n{self.build_proc.stdout}\nSTDERR:\n{self.build_proc.stderr}",
        )
        self.assertTrue(VSIX_PATH.is_file(), f"Expected VSIX at {VSIX_PATH}")
        self.assertGreater(VSIX_PATH.stat().st_size, 1024)

    def test_vsix_zip_contents_and_manifests(self) -> None:
        self.assertTrue(VSIX_PATH.is_file())
        required_entries = {
            "[Content_Types].xml",
            "extension.vsixmanifest",
            "extension/package.json",
            "extension/extension.js",
            "extension/flowgraph.schema.json",
            "extension/python/ast_analyzer.py",
            "extension/python/graph_diff.py",
            "extension/python/ignore_matcher.py",
            "extension/python/schema_validator.py",
            "extension/media/webview.html",
            "extension/media/webview.css",
            "extension/media/webview.js",
        }
        with zipfile.ZipFile(VSIX_PATH, "r") as zf:
            bad_entry = zf.testzip()
            self.assertIsNone(bad_entry, f"Corrupt zip entry in VSIX: {bad_entry}")
            names = set(zf.namelist())
            missing = required_entries - names
            self.assertFalse(missing, f"Missing required VSIX entries: {sorted(missing)}")

            # Validate [Content_Types].xml parses cleanly
            ET.fromstring(zf.read("[Content_Types].xml"))

            # Validate extension.vsixmanifest XML metadata
            manifest_root = ET.fromstring(zf.read("extension.vsixmanifest"))
            manifest_text = zf.read("extension.vsixmanifest").decode("utf-8")
            self.assertIn("code-flow-explorer", manifest_text)
            self.assertIn("0.1.0", manifest_text)
            self.assertIn("extension/package.json", manifest_text)
            self.assertTrue(manifest_root.tag.endswith("PackageManifest"))

            # Validate extension/package.json
            pkg = json.loads(zf.read("extension/package.json").decode("utf-8"))
            self.assertEqual(pkg.get("name"), "code-flow-explorer")
            self.assertEqual(pkg.get("version"), "0.1.0")
            self.assertEqual(pkg.get("main"), "./extension.js")
            self.assertFalse(pkg.get("dependencies"))
            self.assertFalse(pkg.get("devDependencies"))
            commands = {c.get("command") for c in pkg.get("contributes", {}).get("commands", [])}
            self.assertIn("codeFlowExplorer.openPanel", commands)
            self.assertIn("codeFlowExplorer.refresh", commands)

    def test_previews_generated_and_valid(self) -> None:
        self.assertTrue(PREVIEWS_DIR.is_dir(), f"Expected previews directory at {PREVIEWS_DIR}")
        expected_previews = [
            "preview_pid.html",
            "preview_autograd.html",
            "preview_etl.html",
            "preview_deep.html",
            "preview_agent_diff.html",
        ]
        for fname in expected_previews:
            p = PREVIEWS_DIR / fname
            self.assertTrue(p.is_file(), f"Missing preview HTML: {p}")
            content = p.read_text(encoding="utf-8")
            self.assertGreater(len(content), 2048, f"Preview HTML unexpectedly small: {p}")
            self.assertIn("window.__INITIAL_FLOW_GRAPH__", content)
            self.assertIn("window.__CODE_FLOW_MOCK_API__", content)
            for placeholder in ("{{CSP_META}}", "{{NONCE}}", "{{STYLE_URI}}", "{{SCRIPT_URI}}", "{{INITIAL_DATA_SCRIPT}}"):
                self.assertNotIn(placeholder, content, f"Unreplaced placeholder {placeholder} in {fname}")

    def test_r5_workspace_isolation(self) -> None:
        forbidden_a = "optimizer" + ".py"
        forbidden_b = "Simulation" + ".py"
        excluded_dirs = {"test_repos", "dist", "__pycache__", ".git", ".venv", "venv"}

        violations: list[str] = []
        for root, dirs, files in os.walk(PROJECT_ROOT):
            dirs[:] = [d for d in dirs if d not in excluded_dirs]
            for file in files:
                fpath = Path(root) / file
                try:
                    text = fpath.read_text(encoding="utf-8", errors="ignore")
                except OSError:
                    continue
                if forbidden_a in text or forbidden_b in text:
                    violations.append(str(fpath.relative_to(PROJECT_ROOT)))

        self.assertEqual(violations, [], f"R5 violation — forbidden references found in: {violations}")


if __name__ == "__main__":
    unittest.main()
