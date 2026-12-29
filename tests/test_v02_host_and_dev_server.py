#!/usr/bin/env python3
"""Tests for BlockDive v0.2 extension host, dev_server.py, diff fixture, and VSIX packaging."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from urllib import error, request
import zipfile


ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "python"))
sys.path.insert(0, str(ROOT_DIR / "scripts"))

import dev_server  # noqa: E402
import build_vsix  # noqa: E402


def _http_json(url: str, method: str = "GET", payload: dict | None = None) -> tuple[int, dict]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = request.Request(url, data=data, headers=headers, method=method)
    try:
        with request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(body)
        except json.JSONDecodeError:
            parsed = {"raw": body}
        return exc.code, parsed


class TestV02HostAndDevServer(unittest.TestCase):
    def test_extension_js_syntax(self) -> None:
        node = shutil.which("node")
        if node is None:
            for cand in (
                Path.home() / "AppData" / "Local" / "Programs" / "nodejs" / "node.exe",
                Path("C:/Program Files/nodejs/node.exe"),
            ):
                if cand.is_file():
                    node = str(cand)
                    break
        self.assertIsNotNone(node, "node executable is required to syntax-check extension.js")
        proc = subprocess.run(
            [node, "--check", str(ROOT_DIR / "extension.js")],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"extension.js syntax check failed: {proc.stderr}")

    def test_package_json_v02_contributions(self) -> None:
        pkg = json.loads((ROOT_DIR / "package.json").read_text(encoding="utf-8"))
        props = pkg["contributes"]["configuration"]["properties"]
        self.assertIn("codeFlowExplorer.uiEngine", props)
        self.assertEqual(props["codeFlowExplorer.uiEngine"]["default"], "reactFlow")
        self.assertEqual(props["codeFlowExplorer.uiEngine"]["enum"], ["reactFlow", "legacySvg"])

        commands = {c["command"] for c in pkg["contributes"]["commands"]}
        self.assertIn("codeFlowExplorer.openFolder", commands)

        explorer_ctx = pkg["contributes"]["menus"]["explorer/context"]
        folder_entries = [m for m in explorer_ctx if m.get("command") == "codeFlowExplorer.openFolder"]
        self.assertEqual(len(folder_entries), 1)
        self.assertEqual(folder_entries[0]["when"], "explorerResourceIsFolder == true")

    def test_pid_agent_diff_fixture_validity(self) -> None:
        fixture_path = ROOT_DIR / "webview-ui" / "src" / "fixtures" / "pid_agent_diff.flowgraph.json"
        self.assertTrue(fixture_path.is_file(), f"Missing fixture: {fixture_path}")

        raw_bytes = fixture_path.read_bytes()
        self.assertFalse(raw_bytes.startswith(b"\xef\xbb\xbf"), "Fixture should not have a UTF-8 BOM")

        graph = json.loads(raw_bytes.decode("utf-8"))
        self.assertEqual(graph.get("schemaVersion"), "1.0")
        summary = graph.get("diffSummary")
        self.assertIsInstance(summary, dict)
        self.assertTrue(summary.get("hasChanges"))
        self.assertGreater(summary.get("addedNodes", 0), 0)
        self.assertGreater(summary.get("modifiedNodes", 0), 0)
        self.assertGreater(summary.get("deletedNodes", 0), 0)

        def collect_statuses(nodes: list[dict], acc: set[str]) -> None:
            for node in nodes:
                diff = node.get("diff") or {}
                if "status" in diff:
                    acc.add(diff["status"])
                if node.get("isGhostDeleted"):
                    acc.add("ghostDeleted")
                collect_statuses(node.get("children") or [], acc)

        statuses: set[str] = set()
        collect_statuses(graph.get("nodes") or [], statuses)
        self.assertIn("added", statuses)
        self.assertIn("modified", statuses)
        self.assertIn("deleted", statuses)
        self.assertIn("ghostDeleted", statuses)

    def test_dev_server_endpoints_and_path_traversal_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws_root = Path(tmp).resolve()
            sample_py = ws_root / "sample.py"
            sample_py.write_text(
                "def greet(name: str) -> str:\n    return f'hello {name}'\n",
                encoding="utf-8",
            )
            fake_dist = ws_root / "dist"
            fake_dist.mkdir()
            (fake_dist / "index.html").write_text(
                "<!doctype html><html><head></head><body><div id='root'></div></body></html>",
                encoding="utf-8",
            )

            server = dev_server.create_server(host="127.0.0.1", port=0, root=ws_root, dist_dir=fake_dist)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base_url = f"http://127.0.0.1:{port}"
            try:
                # 1. Index injects window.__BLOCKDIVE_API_BASE__
                with request.urlopen(f"{base_url}/", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    html = resp.read().decode("utf-8")
                    self.assertIn('window.__BLOCKDIVE_API_BASE__ = ""', html)

                # 2. /api/health
                code, health = _http_json(f"{base_url}/api/health")
                self.assertEqual(code, 200)
                self.assertTrue(health.get("ok"))
                self.assertTrue(health.get("hasIndex"))

                # 3. /api/analyze
                code, graph = _http_json(
                    f"{base_url}/api/analyze",
                    method="POST",
                    payload={"path": "sample.py"},
                )
                self.assertEqual(code, 200)
                self.assertEqual(graph.get("schemaVersion"), "1.0")
                self.assertGreater(graph.get("summary", {}).get("totalNodes", 0), 0)

                # 4. /api/layout round-trip
                code, empty_layout = _http_json(f"{base_url}/api/layout")
                self.assertEqual(code, 200)
                self.assertFalse(empty_layout.get("exists"))

                layout_payload = {"version": 1, "pinnedNodes": {"n1": {"x": 10, "y": 20}}}
                code, saved = _http_json(
                    f"{base_url}/api/layout",
                    method="POST",
                    payload={"layout": layout_payload},
                )
                self.assertEqual(code, 200)
                self.assertTrue(saved.get("ok"))
                self.assertTrue((ws_root / ".blockdive.json").is_file())

                code, loaded = _http_json(f"{base_url}/api/layout")
                self.assertEqual(code, 200)
                self.assertTrue(loaded.get("exists"))
                self.assertEqual(loaded.get("layout"), layout_payload)

                # 5. /api/apply-patch rejects path traversal outside --root
                outside_target = ws_root.parent / "outside_escape_test.py"
                code, rejected = _http_json(
                    f"{base_url}/api/apply-patch",
                    method="POST",
                    payload={
                        "patch": {
                            "targetFile": str(outside_target),
                            "action": "insert",
                            "insertAfterLine": 0,
                            "text": "# escaped",
                        }
                    },
                )
                self.assertEqual(code, 403, f"Expected 403 for outside target, got {code}: {rejected}")
                self.assertFalse(outside_target.exists())

                code, rel_rejected = _http_json(
                    f"{base_url}/api/apply-patch",
                    method="POST",
                    payload={
                        "patch": {
                            "targetFile": "../escape.py",
                            "action": "insert",
                            "insertAfterLine": 0,
                            "text": "# escaped",
                        }
                    },
                )
                self.assertEqual(code, 403, f"Expected 403 for relative escape, got {code}: {rel_rejected}")

                # 6. /api/apply-patch succeeds inside --root
                code, applied = _http_json(
                    f"{base_url}/api/apply-patch",
                    method="POST",
                    payload={
                        "patch": {
                            "targetFile": str(sample_py),
                            "action": "insert",
                            "insertAfterLine": 0,
                            "text": "# header comment",
                        }
                    },
                )
                self.assertEqual(code, 200, f"Expected 200 for in-root patch, got {code}: {applied}")
                self.assertTrue(applied.get("changed"))
                self.assertTrue(sample_py.read_text(encoding="utf-8").startswith("# header comment"))
            finally:
                server.shutdown()
                server.server_close()

    def test_vsix_collects_webview_dist_and_dev_server(self) -> None:
        collected = {arcname for _, arcname in build_vsix.collect_extension_files(ROOT_DIR)}
        self.assertIn("extension/python/dev_server.py", collected)
        if (ROOT_DIR / "webview-ui" / "dist" / "assets" / "index.js").is_file():
            self.assertIn("extension/webview-ui/dist/assets/index.js", collected)
            self.assertIn("extension/webview-ui/dist/assets/index.css", collected)

        with tempfile.TemporaryDirectory() as tmp:
            out_vsix = Path(tmp) / "test.vsix"
            build_vsix.build_vsix(ROOT_DIR, out_vsix)
            with zipfile.ZipFile(out_vsix, "r") as zf:
                names = set(zf.namelist())
                self.assertIn("extension/python/dev_server.py", names)
                if (ROOT_DIR / "webview-ui" / "dist" / "assets" / "index.js").is_file():
                    self.assertIn("extension/webview-ui/dist/assets/index.js", names)


if __name__ == "__main__":
    unittest.main()
