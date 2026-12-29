"""Black-box acceptance tests for python/ast_analyzer.py (FlowGraph v1.0)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List, Set

PROJECT_ROOT = Path(__file__).resolve().parent.parent
PYTHON_DIR = PROJECT_ROOT / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

from schema_validator import assert_valid_flow_graph_schema  # noqa: E402

ANALYZER_PATH = PROJECT_ROOT / "python" / "ast_analyzer.py"
FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"

ALLOWED_NODE_KINDS = {
    "folder",
    "library",
    "ext_input",
    "ext_output",
    "module",
    "class",
    "function",
    "method",
    "logic_step",
}

ALLOWED_LOGIC_SUBKINDS = {
    "params",
    "decision",
    "loop",
    "try_block",
    "call_step",
    "state_update",
    "compute_group",
    "return_step",
}

ALLOWED_EDGE_KINDS = {
    "library_feed",
    "call_flow",
    "state_feedback",
    "io_sink",
    "control_flow",
}


def find_uv_executable() -> str | None:
    """Resolve uv executable path on Windows/POSIX if installed, else None."""
    found = shutil.which("uv")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / ("uv.exe" if os.name == "nt" else "uv")
    if candidate.exists():
        return str(candidate)
    return None


def python_runner_cmd() -> List[str]:
    uv_exe = find_uv_executable()
    if uv_exe:
        return [uv_exe, "run", "--no-project", "--offline", "python"]
    return [sys.executable]


def run_analyzer(
    target_file: Path,
    follow_imports: bool = False,
    max_depth: int | None = None,
    no_ignore: bool = False,
    pretty: bool = False,
) -> subprocess.CompletedProcess[str]:
    """Invoke python/ast_analyzer.py via uv (when installed) or sys.executable."""
    cmd = [
        *python_runner_cmd(),
        str(ANALYZER_PATH),
        "--file",
        str(target_file),
    ]
    if follow_imports:
        cmd.append("--follow-imports")
    if max_depth is not None:
        cmd.extend(["--max-depth", str(max_depth)])
    if no_ignore:
        cmd.append("--no-ignore")
    if pretty:
        cmd.append("--pretty")
    return subprocess.run(
        cmd,
        cwd=str(PROJECT_ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
    )


def collect_nodes(nodes: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Flatten the recursive node tree in pre-order."""
    flat: List[Dict[str, Any]] = []
    for node in nodes:
        flat.append(node)
        flat.extend(collect_nodes(node.get("children", [])))
    return flat


def assert_valid_flow_graph(
    tc: unittest.TestCase,
    graph: Dict[str, Any],
    *,
    expect_follow_imports: bool | None = None,
    expect_max_depth_configured: int | None = None,
) -> Dict[str, Dict[str, Any]]:
    """Validate FlowGraph v1.0 schema and all structural/graph invariants."""
    assert_valid_flow_graph_schema(graph)
    tc.assertEqual(graph.get("schemaVersion"), "1.0")
    tc.assertEqual(graph.get("language"), "python")
    tc.assertIsInstance(graph.get("rootFile"), str)
    tc.assertNotIn("\\", graph["rootFile"], "rootFile must use canonical POSIX '/' separators")
    tc.assertIsInstance(graph.get("analyzedFiles"), list)
    tc.assertGreaterEqual(len(graph["analyzedFiles"]), 1)
    for af in graph["analyzedFiles"]:
        tc.assertIsInstance(af, str)
        tc.assertNotIn("\\", af)

    tc.assertIsInstance(graph.get("followImports"), bool)
    if expect_follow_imports is not None:
        tc.assertEqual(graph["followImports"], expect_follow_imports)

    tc.assertIsInstance(graph.get("maxDepthConfigured"), int)
    if expect_max_depth_configured is not None:
        tc.assertEqual(graph["maxDepthConfigured"], expect_max_depth_configured)

    generated_at = graph.get("generatedAt")
    tc.assertIsInstance(generated_at, str)
    tc.assertTrue(generated_at.endswith("Z"), f"generatedAt must end with 'Z': {generated_at}")

    tc.assertIsInstance(graph.get("diagnostics"), list)
    for diag in graph["diagnostics"]:
        tc.assertIn(diag.get("severity"), {"error", "warning", "info"})
        tc.assertIsInstance(diag.get("code"), str)
        tc.assertIsInstance(diag.get("message"), str)
        tc.assertIsInstance(diag.get("file"), str)

    tc.assertIsInstance(graph.get("nodes"), list)
    tc.assertIsInstance(graph.get("edges"), list)
    tc.assertIsInstance(graph.get("summary"), dict)

    nodes_by_id: Dict[str, Dict[str, Any]] = {}
    kind_counts: Dict[str, int] = {}
    observed_max_depth = 0

    def walk(node: Dict[str, Any], expected_parent_id: str | None, expected_depth: int) -> None:
        nonlocal observed_max_depth
        node_id = node.get("id")
        tc.assertIsInstance(node_id, str)
        tc.assertTrue(len(node_id) > 0)
        tc.assertNotIn(node_id, nodes_by_id, f"Duplicate node id: {node_id}")
        nodes_by_id[node_id] = node

        tc.assertEqual(node.get("parentId"), expected_parent_id, f"parentId mismatch on {node_id}")
        tc.assertEqual(node.get("depth"), expected_depth, f"depth mismatch on {node_id}")
        observed_max_depth = max(observed_max_depth, expected_depth)

        kind = node.get("kind")
        tc.assertIn(kind, ALLOWED_NODE_KINDS, f"Invalid kind {kind!r} on {node_id}")
        kind_counts[kind] = kind_counts.get(kind, 0) + 1

        subkind = node.get("subkind")
        if kind == "logic_step":
            tc.assertIn(subkind, ALLOWED_LOGIC_SUBKINDS, f"Invalid logic_step subkind {subkind!r} on {node_id}")
        else:
            tc.assertTrue(subkind is None or isinstance(subkind, str))

        for str_field in ("label", "qualifiedName", "file"):
            tc.assertIsInstance(node.get(str_field), str)
        tc.assertNotIn("\\", node["file"], f"node.file must use POSIX '/' separators: {node['file']}")

        line = node.get("line")
        end_line = node.get("endLine")
        col = node.get("col")
        tc.assertIsInstance(line, int)
        tc.assertIsInstance(end_line, int)
        tc.assertIsInstance(col, int)
        tc.assertGreaterEqual(line, 1, f"line must be >= 1 on {node_id}")
        tc.assertGreaterEqual(end_line, line, f"endLine < line on {node_id}")
        tc.assertGreaterEqual(col, 0, f"col < 0 on {node_id}")

        importance = node.get("importance")
        tc.assertIsInstance(importance, (int, float))
        tc.assertGreaterEqual(importance, 0.0)
        tc.assertLessEqual(importance, 1.0)

        for list_field in ("inputs", "outputs", "stateReads", "stateWrites", "calls", "children"):
            tc.assertIsInstance(node.get(list_field), list, f"{list_field} must be list on {node_id}")

        metrics = node.get("metrics")
        tc.assertIsInstance(metrics, dict)
        for m_key in ("loc", "complexity", "inDegree", "outDegree"):
            tc.assertIsInstance(metrics.get(m_key), int)
            tc.assertGreaterEqual(metrics[m_key], 0)

        for child in node["children"]:
            walk(child, node_id, expected_depth + 1)

    for top_node in graph["nodes"]:
        walk(top_node, None, 0)

    # Validate edges and degree counts
    edge_ids: Set[str] = set()
    actual_in: Dict[str, int] = {nid: 0 for nid in nodes_by_id}
    actual_out: Dict[str, int] = {nid: 0 for nid in nodes_by_id}
    feedback_count = 0

    for edge in graph["edges"]:
        eid = edge.get("id")
        tc.assertIsInstance(eid, str)
        tc.assertTrue(len(eid) > 0)
        tc.assertNotIn(eid, edge_ids, f"Duplicate edge id: {eid}")
        edge_ids.add(eid)

        src = edge.get("source")
        tgt = edge.get("target")
        tc.assertIn(src, nodes_by_id, f"Orphan edge source {src!r} in {eid}")
        tc.assertIn(tgt, nodes_by_id, f"Orphan edge target {tgt!r} in {eid}")
        actual_out[src] += 1
        actual_in[tgt] += 1

        tc.assertIn(edge.get("kind"), ALLOWED_EDGE_KINDS, f"Invalid edge kind on {eid}")
        tc.assertIsInstance(edge.get("label"), str)
        tc.assertIsInstance(edge.get("is_feedback"), bool)
        if edge["is_feedback"]:
            feedback_count += 1
        tc.assertIsInstance(edge.get("weight"), int)
        tc.assertGreaterEqual(edge["weight"], 1)
        tc.assertIsInstance(edge.get("metadata"), dict)

    for nid, node in nodes_by_id.items():
        tc.assertEqual(node["metrics"]["inDegree"], actual_in[nid], f"inDegree mismatch on {nid}")
        tc.assertEqual(node["metrics"]["outDegree"], actual_out[nid], f"outDegree mismatch on {nid}")

    summary = graph["summary"]
    tc.assertEqual(summary.get("totalFiles"), len(graph["analyzedFiles"]))
    tc.assertEqual(summary.get("totalNodes"), len(nodes_by_id))
    tc.assertEqual(summary.get("totalEdges"), len(graph["edges"]))
    tc.assertEqual(summary.get("maxDepthObserved"), observed_max_depth if nodes_by_id else 0)
    tc.assertEqual(summary.get("feedbackEdgeCount"), feedback_count)
    tc.assertEqual(summary.get("kindCounts"), kind_counts)

    return nodes_by_id


class TestAstAnalyzer(unittest.TestCase):
    """Black-box tests for python/ast_analyzer.py."""

    def test_pid_controller_feedback_and_state(self) -> None:
        proc = run_analyzer(FIXTURES_DIR / "pid_controller.py", pretty=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("\n  ", proc.stdout)
        graph = json.loads(proc.stdout)
        nodes_by_id = assert_valid_flow_graph(
            self, graph, expect_follow_imports=False, expect_max_depth_configured=0
        )

        feedback_edges = [e for e in graph["edges"] if e["kind"] == "state_feedback"]
        self.assertGreater(len(feedback_edges), 0, "Expected state_feedback edges in PID fixture")
        self.assertTrue(all(e["is_feedback"] for e in feedback_edges))
        self.assertTrue(
            any("self." in e["label"] for e in feedback_edges),
            "Expected self.* attribute labels on state_feedback edges",
        )

        state_nodes = [
            n for n in nodes_by_id.values()
            if n["kind"] == "logic_step" and n["subkind"] == "state_update"
        ]
        self.assertGreater(len(state_nodes), 0, "Expected state_update logic_steps in PID fixture")

    def test_autograd_follow_imports_and_no_follow(self) -> None:
        # Without --follow-imports: single file only
        proc_single = run_analyzer(FIXTURES_DIR / "autograd_nn.py", follow_imports=False)
        self.assertEqual(proc_single.returncode, 0, proc_single.stderr)
        graph_single = json.loads(proc_single.stdout)
        assert_valid_flow_graph(self, graph_single, expect_follow_imports=False)
        self.assertEqual(len(graph_single["analyzedFiles"]), 1)

        # With --follow-imports: resolves local autograd_engine.py
        proc_multi = run_analyzer(FIXTURES_DIR / "autograd_nn.py", follow_imports=True)
        self.assertEqual(proc_multi.returncode, 0, proc_multi.stderr)
        graph_multi = json.loads(proc_multi.stdout)
        nodes_by_id = assert_valid_flow_graph(self, graph_multi, expect_follow_imports=True)

        self.assertGreaterEqual(len(graph_multi["analyzedFiles"]), 2)
        self.assertTrue(
            any(f.endswith("/autograd_engine.py") for f in graph_multi["analyzedFiles"]),
            f"Expected autograd_engine.py in analyzedFiles: {graph_multi['analyzedFiles']}",
        )

        cross_file_edges = [
            e for e in graph_multi["edges"]
            if nodes_by_id[e["source"]]["file"] != nodes_by_id[e["target"]]["file"]
        ]
        self.assertGreater(len(cross_file_edges), 0, "Expected cross-file links with --follow-imports")

    def test_etl_pipeline_boundaries_and_top_level_steps(self) -> None:
        proc = run_analyzer(FIXTURES_DIR / "etl_pipeline.py")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        graph = json.loads(proc.stdout)
        nodes_by_id = assert_valid_flow_graph(self, graph)

        kinds = {n["kind"] for n in nodes_by_id.values()}
        for required_kind in ("library", "ext_input", "ext_output", "module", "function", "logic_step"):
            self.assertIn(required_kind, kinds)

        edge_kinds = {e["kind"] for e in graph["edges"]}
        self.assertIn("library_feed", edge_kinds)
        self.assertIn("io_sink", edge_kinds)

        module_nodes = [n for n in graph["nodes"] if n["kind"] == "module"]
        self.assertGreaterEqual(len(module_nodes), 1)
        top_level_steps = [
            c for c in module_nodes[0]["children"] if c["kind"] == "logic_step"
        ]
        self.assertGreater(
            len(top_level_steps),
            0,
            "Expected top-level logic_steps for if __name__ == '__main__' ETL entrypoint",
        )

    def test_deep_nested_arbitrary_depth_and_max_depth_truncation(self) -> None:
        # Full depth (must exceed depth 4)
        proc_full = run_analyzer(FIXTURES_DIR / "deep_nested.py")
        self.assertEqual(proc_full.returncode, 0, proc_full.stderr)
        graph_full = json.loads(proc_full.stdout)
        assert_valid_flow_graph(self, graph_full, expect_max_depth_configured=0)
        self.assertGreaterEqual(
            graph_full["summary"]["maxDepthObserved"],
            6,
            "deep_nested.py must reach depth >= 6 (no depth-4 cap)",
        )

        # Truncated depth via --max-depth 2
        proc_cap = run_analyzer(FIXTURES_DIR / "deep_nested.py", max_depth=2)
        self.assertEqual(proc_cap.returncode, 0, proc_cap.stderr)
        graph_cap = json.loads(proc_cap.stdout)
        assert_valid_flow_graph(self, graph_cap, expect_max_depth_configured=2)
        self.assertLessEqual(graph_cap["summary"]["maxDepthObserved"], 2)
        self.assertGreater(graph_cap["summary"]["totalEdges"], 0)

    def test_syntax_error_returns_zero_with_diagnostic(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            bad_file = Path(tmpdir) / "broken_syntax.py"
            bad_file.write_text("def oops(:\n    pass\n", encoding="utf-8")

            proc = run_analyzer(bad_file)
            self.assertEqual(proc.returncode, 0, f"Expected exit 0 on SyntaxError, got {proc.returncode}: {proc.stderr}")
            graph = json.loads(proc.stdout)
            assert_valid_flow_graph(self, graph)
            syntax_diags = [d for d in graph["diagnostics"] if d["code"] == "SYNTAX_ERROR"]
            self.assertGreaterEqual(len(syntax_diags), 1)
            self.assertEqual(syntax_diags[0]["severity"], "error")
            self.assertIsNotNone(syntax_diags[0]["line"])

    def test_missing_file_returns_nonzero(self) -> None:
        missing = FIXTURES_DIR / "does_not_exist_12345.py"
        proc = run_analyzer(missing)
        self.assertNotEqual(proc.returncode, 0)


if __name__ == "__main__":
    unittest.main()
