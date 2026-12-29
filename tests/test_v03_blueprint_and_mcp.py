"""Unit and integration tests for BlockDive v0.3 Blueprint Engine, MCP Server, and Dev Server APIs."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
PYTHON_DIR = PROJECT_ROOT / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

from ast_analyzer import FlowAnalyzer  # noqa: E402
from blueprint_engine import (  # noqa: E402
    BLUEPRINT_FILENAME,
    empty_blueprint,
    review_blueprint_against_graph,
    save_blueprint,
    verify_blueprint_against_graph,
)
from dev_server import create_server  # noqa: E402
from mcp_server import BlockDiveMCPServer  # noqa: E402


def _write_sample_project(root: Path) -> None:
    pkg = root / "app"
    pkg.mkdir(parents=True, exist_ok=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "service.py").write_text(
        'def parse_payload(raw: str) -> dict:\n'
        '    """Parse a JSON-like payload string."""\n'
        '    return {"raw": raw}\n\n'
        'def run_pipeline(raw: str) -> dict:\n'
        '    return parse_payload(raw)\n',
        encoding="utf-8",
    )


class TestBlueprintEngine(unittest.TestCase):
    def test_review_detects_reuse_type_mismatch_error_cache_and_removal_impact(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_sample_project(root)
            graph = FlowAnalyzer(root_file=root, project_root=root).analyze()

            # Find parse_payload real node ID
            all_nodes = {}

            def walk(nodes):
                for n in nodes:
                    all_nodes[n["id"]] = n
                    walk(n.get("children", []))

            walk(graph["nodes"])
            parse_node = next(n for n in all_nodes.values() if n["label"] == "parse_payload")

            bp = empty_blueprint()
            bp["ghostBlocks"] = [
                {
                    "id": "ghost:fn:parse_payload_v2",
                    "parentId": None,
                    "kind": "function",
                    "label": "parse_payload",
                    "qualifiedName": "parse_payload",
                    "inputs": [{"name": "raw", "type": "str", "default": None}],
                    "outputs": [{"name": "return", "type": "str", "expr": None}],
                    "notes": [],
                },
                {
                    "id": "ghost:fn:fetch_user",
                    "parentId": None,
                    "kind": "function",
                    "label": "fetch_user",
                    "qualifiedName": "fetch_user",
                    "inputs": [{"name": "user_id", "type": "int", "default": None}],
                    "outputs": [{"name": "return", "type": "dict", "expr": None}],
                    "notes": [],
                },
            ]
            bp["plannedEdges"] = [
                {
                    "id": "pe:mismatch",
                    "source": "ghost:fn:parse_payload_v2",
                    "target": "ghost:fn:fetch_user",
                    "kind": "call_flow",
                    "label": "bad pipe",
                }
            ]
            bp["removalMarks"] = {"nodeIds": [parse_node["id"]], "edgeIds": []}

            suggestions = review_blueprint_against_graph(
                bp,
                graph,
                extra_suggestions=[
                    {
                        "id": "sug:agent:1",
                        "category": "architecture_note",
                        "severity": "info",
                        "title": "External agent note",
                        "message": "Consider rate limiting.",
                        "targetNodeIds": ["ghost:fn:fetch_user"],
                        "relatedNodeIds": [],
                    }
                ],
            )
            cats = {s["category"] for s in suggestions}
            self.assertIn("reuse_alert", cats)
            self.assertIn("type_mismatch", cats)
            self.assertIn("missing_error_path", cats)
            self.assertIn("missing_cache_path", cats)
            self.assertIn("architecture_note", cats)
            self.assertTrue(
                any(s["id"] == f"sug:remove_impact:{parse_node['id']}" for s in suggestions),
                f"Expected removal impact warning for parse_payload: {suggestions}",
            )

    def test_verify_blueprint_tracks_blocks_ports_edges_and_removals(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_sample_project(root)
            graph = FlowAnalyzer(root_file=root, project_root=root).analyze()

            all_nodes = {}

            def walk(nodes):
                for n in nodes:
                    all_nodes[n["id"]] = n
                    walk(n.get("children", []))

            walk(graph["nodes"])
            parse_node = next(n for n in all_nodes.values() if n["label"] == "parse_payload")
            run_node = next(n for n in all_nodes.values() if n["label"] == "run_pipeline")

            bp = empty_blueprint()
            bp["locked"] = True
            bp["ghostBlocks"] = [
                {
                    "id": "ghost:fn:parse_payload",
                    "parentId": parse_node["parentId"],
                    "kind": "function",
                    "label": "parse_payload",
                    "qualifiedName": "parse_payload",
                    "inputs": [{"name": "raw", "type": "int", "default": None}],  # type mismatch vs str
                    "outputs": [{"name": "return", "type": "dict", "expr": None}],
                    "notes": [],
                },
                {
                    "id": "ghost:fn:missing_helper",
                    "parentId": None,
                    "kind": "function",
                    "label": "missing_helper",
                    "qualifiedName": "missing_helper",
                    "inputs": [],
                    "outputs": [],
                    "notes": [],
                },
            ]
            bp["plannedEdges"] = [
                {
                    "id": "pe:run_to_parse",
                    "source": run_node["id"],
                    "target": "ghost:fn:parse_payload",
                    "kind": "call_flow",
                    "label": "calls",
                },
                {
                    "id": "pe:missing",
                    "source": run_node["id"],
                    "target": "ghost:fn:missing_helper",
                    "kind": "call_flow",
                    "label": "missing call",
                },
            ]
            bp["removalMarks"] = {
                "nodeIds": [parse_node["id"], "fn:nonexistent:gone"],
                "edgeIds": [],
            }

            report = verify_blueprint_against_graph(bp, graph)
            s = report["summary"]
            self.assertFalse(s["passed"])
            self.assertEqual(s["implementedBlocks"], 1)
            self.assertEqual(s["missingBlocks"], 1)
            self.assertEqual(s["portMismatchBlocks"], 1)
            self.assertEqual(s["implementedEdges"], 1)
            self.assertEqual(s["missingEdges"], 1)
            self.assertEqual(s["completedRemovals"], 1)
            self.assertEqual(s["remainingRemovals"], 1)


class TestMCPServerStdio(unittest.TestCase):
    def test_stdio_jsonrpc_roundtrip_all_seven_tools(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_sample_project(root)
            bp = empty_blueprint()
            bp["ghostBlocks"] = [
                {
                    "id": "ghost:fn:fetch_data",
                    "parentId": None,
                    "kind": "function",
                    "label": "fetch_data",
                    "qualifiedName": "fetch_data",
                    "inputs": [],
                    "outputs": [{"name": "return", "type": "dict", "expr": None}],
                    "notes": [],
                }
            ]
            save_blueprint(root / BLUEPRINT_FILENAME, bp)

            # Quick in-process overview to grab a real node ID
            srv = BlockDiveMCPServer(root=root)
            overview = srv.handle_message(
                {
                    "jsonrpc": "2.0",
                    "id": 99,
                    "method": "tools/call",
                    "params": {"name": "blockdive_get_overview", "arguments": {"depth": 0}},
                }
            )
            assert overview is not None
            ov_data = json.loads(overview["result"]["content"][0]["text"])
            search_resp = srv.handle_message(
                {
                    "jsonrpc": "2.0",
                    "id": 100,
                    "method": "tools/call",
                    "params": {"name": "blockdive_search_nodes", "arguments": {"query": "parse_payload"}},
                }
            )
            assert search_resp is not None
            found_id = json.loads(search_resp["result"]["content"][0]["text"])["results"][0]["id"]
            self.assertGreater(len(ov_data["nodes"]), 0)

            requests = [
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "blockdive_get_overview", "arguments": {"depth": 2}}},
                {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "blockdive_drill_into", "arguments": {"node_id": found_id, "depth": 1}}},
                {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "blockdive_search_nodes", "arguments": {"query": "run_pipeline"}}},
                {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "blockdive_trace_flow", "arguments": {"node_id": found_id, "direction": "both", "hops": 2}}},
                {"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "blockdive_get_blueprint", "arguments": {}}},
                {"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "blockdive_review_blueprint", "arguments": {"save": True}}},
                {"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "blockdive_verify_blueprint", "arguments": {}}},
            ]
            stdin_payload = "\n".join(json.dumps(r) for r in requests) + "\n"
            proc = subprocess.run(
                [sys.executable, str(PYTHON_DIR / "mcp_server.py"), "--root", str(root)],
                input=stdin_payload,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            lines = [ln for ln in proc.stdout.splitlines() if ln.strip()]
            self.assertEqual(len(lines), 9, f"Expected 9 responses (notification silent), got {len(lines)}: {proc.stdout}")
            by_id = {json.loads(ln)["id"]: json.loads(ln) for ln in lines}

            self.assertEqual(by_id[1]["result"]["protocolVersion"], "2024-11-05")
            tools = by_id[2]["result"]["tools"]
            self.assertEqual(len(tools), 7)
            for req_id in range(3, 10):
                self.assertFalse(by_id[req_id]["result"]["isError"], f"Tool id={req_id} failed: {by_id[req_id]}")
            review_payload = json.loads(by_id[8]["result"]["content"][0]["text"])
            self.assertGreater(len(review_payload["suggestions"]), 0)
            verify_payload = json.loads(by_id[9]["result"]["content"][0]["text"])
            self.assertEqual(verify_payload["summary"]["missingBlocks"], 1)


class TestDevServerBlueprintEndpoints(unittest.TestCase):
    def test_blueprint_get_save_review_verify_endpoints(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_sample_project(root)
            server = create_server(host="127.0.0.1", port=0, root=root)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                base = f"http://127.0.0.1:{port}"
                with urllib.request.urlopen(f"{base}/api/blueprint") as resp:
                    initial = json.loads(resp.read().decode("utf-8"))
                self.assertFalse(initial["exists"])

                bp = empty_blueprint()
                bp["ghostBlocks"] = [
                    {
                        "id": "ghost:fn:query_items",
                        "parentId": None,
                        "kind": "function",
                        "label": "query_items",
                        "qualifiedName": "query_items",
                        "inputs": [],
                        "outputs": [{"name": "return", "type": "list", "expr": None}],
                        "notes": [],
                    }
                ]
                save_req = urllib.request.Request(
                    f"{base}/api/blueprint",
                    data=json.dumps({"blueprint": bp}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(save_req) as resp:
                    saved = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(saved["ok"])

                rev_req = urllib.request.Request(
                    f"{base}/api/blueprint/review",
                    data=json.dumps({"path": "."}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(rev_req) as resp:
                    reviewed = json.loads(resp.read().decode("utf-8"))
                self.assertGreater(len(reviewed["suggestions"]), 0)

                ver_req = urllib.request.Request(
                    f"{base}/api/blueprint/verify",
                    data=json.dumps({"path": "."}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(ver_req) as resp:
                    verified = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(verified["summary"]["missingBlocks"], 1)
                self.assertFalse(verified["summary"]["passed"])
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
