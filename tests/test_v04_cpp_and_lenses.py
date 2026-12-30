#!/usr/bin/env python3
"""Unit & integration tests for BlockDive v0.4:
- C/C++ analyzer plugin (`cpp_analyzer.py`) & `.h`/`.hpp` <-> `.c`/`.cpp` USR pairing
- Clang `-ast-dump=json` adapter (`parse_clang_ast_json`)
- C/C++ structural diffing (`graph_diff.py` — USR matching, no Python `pass`)
- Architectural guardrails (`.blockdive.rules.json`), Git churn/ownership telemetry,
  runtime tracing (`sys.setprofile` + Chrome/Clang `-ftime-trace`), PR visual diff snapshots
- `dev_server.py` v0.4 endpoints & `mcp_server.py` exact 7-tool contract with C++ support
"""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
PYTHON_DIR = ROOT / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

from cpp_analyzer import CppFlowAnalyzer, compute_clang_usr, is_cpp_target, load_compile_commands, parse_clang_ast_json
from dev_server import create_server
from graph_diff import FlowGraphDiffer
from mcp_server import BlockDiveMCPServer, TOOLS_SPEC
from schema_validator import assert_valid_flow_graph_schema
from telemetry_lenses import (
    apply_runtime_trace,
    collect_git_telemetry,
    evaluate_guardrails,
    export_pr_snapshot_html,
    generate_pr_diff,
    load_rules,
    parse_trace_payload,
    run_python_with_trace,
    save_rules,
)

CPP_FIXTURE = ROOT / "tests" / "fixtures" / "cpp_flight"


def _flatten(nodes):
    out = []
    for n in nodes:
        out.append(n)
        out.extend(_flatten(n.get("children", [])))
    return out


class TestV04CppAnalyzer(unittest.TestCase):
    def test_is_cpp_target_and_compile_commands(self) -> None:
        self.assertTrue(is_cpp_target(CPP_FIXTURE))
        self.assertTrue(is_cpp_target(CPP_FIXTURE / "compile_commands.json"))
        self.assertTrue(is_cpp_target(CPP_FIXTURE / "src" / "pid.cpp"))
        self.assertFalse(is_cpp_target(ROOT / "python" / "ast_analyzer.py"))

        units = load_compile_commands(CPP_FIXTURE / "compile_commands.json")
        self.assertGreaterEqual(len(units), 3)
        any_unit = next(iter(units.values()))
        self.assertTrue(any(d.name == "include" for d in any_unit.include_dirs))

    def test_flight_fixture_schema_and_usr_pairing(self) -> None:
        graph = CppFlowAnalyzer(CPP_FIXTURE, follow_imports=True).analyze()
        assert_valid_flow_graph_schema(graph)
        self.assertEqual(graph["language"], "cpp")

        nodes = _flatten(graph["nodes"])
        paired = [n for n in nodes if n.get("declarationFile") and n.get("usr")]
        self.assertGreaterEqual(len(paired), 5)

        compute_node = next(n for n in paired if n["label"] == "compute")
        self.assertTrue(compute_node["declarationFile"].endswith("pid.hpp"))
        self.assertTrue(compute_node["file"].endswith("pid.cpp"))
        self.assertIn("c:@N@flight@S@PIDController@F@compute", compute_node["usr"])
        # Default arg from header must be merged onto implementation signature
        self.assertEqual(compute_node["inputs"][2]["default"], "0.01")
        self.assertTrue(compute_node["docstring"])

        # State feedback loop on m_integral / m_prev_error
        fb_edges = [e for e in graph["edges"] if e["kind"] == "state_feedback"]
        self.assertGreaterEqual(len(fb_edges), 1)

        # Typed parameter resolution: pid.compute and db.record_sample
        call_edges = [e for e in graph["edges"] if e["kind"] == "call_flow"]
        self.assertTrue(any("record_sample" in e["label"] for e in call_edges))
        self.assertTrue(any("compute" in e["label"] for e in call_edges))

    def test_clang_ast_json_adapter(self) -> None:
        sample_ast = {
            "kind": "TranslationUnitDecl",
            "inner": [
                {
                    "kind": "NamespaceDecl",
                    "name": "math",
                    "inner": [
                        {
                            "kind": "FunctionDecl",
                            "name": "helper",
                            "usr": "c:@N@math@F@helper#I",
                            "type": {"qualType": "int (int)"},
                            "loc": {"line": 2},
                            "range": {"begin": {"line": 2}, "end": {"line": 4}},
                            "inner": [
                                {"kind": "ParmVarDecl", "name": "x", "type": {"qualType": "int"}},
                            ],
                        },
                        {
                            "kind": "FunctionDecl",
                            "name": "compute",
                            "usr": "c:@N@math@F@compute#I",
                            "type": {"qualType": "int (int)"},
                            "loc": {"line": 6},
                            "range": {"begin": {"line": 6}, "end": {"line": 9}},
                            "inner": [
                                {"kind": "ParmVarDecl", "name": "v", "type": {"qualType": "int"}},
                                {
                                    "kind": "CompoundStmt",
                                    "inner": [
                                        {
                                            "kind": "CallExpr",
                                            "inner": [
                                                {
                                                    "kind": "ImplicitCastExpr",
                                                    "inner": [
                                                        {
                                                            "kind": "DeclRefExpr",
                                                            "referencedDecl": {"name": "helper"},
                                                        }
                                                    ],
                                                }
                                            ],
                                        }
                                    ],
                                },
                            ],
                        },
                    ],
                }
            ],
        }
        graph = parse_clang_ast_json(sample_ast, Path("/tmp/sample.cpp"), source_text="\n" * 12)
        assert_valid_flow_graph_schema(graph)
        self.assertEqual(graph["language"], "cpp")
        nodes = _flatten(graph["nodes"])
        self.assertTrue(any(n.get("usr") == "c:@N@math@F@compute#I" for n in nodes))
        self.assertTrue(any(e["kind"] == "call_flow" and e["label"] == "helper" for e in graph["edges"]))

    def test_compute_clang_usr(self) -> None:
        self.assertEqual(compute_clang_usr("function", "tick", is_cpp=False), "c:@F@tick")
        self.assertEqual(
            compute_clang_usr("class", "PID", namespaces=["flight"], is_cpp=True),
            "c:@N@flight@S@PID",
        )

    def test_cpp_diff_no_python_pass_patch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            b_dir = Path(tmp) / "before"
            a_dir = Path(tmp) / "after"
            b_dir.mkdir()
            a_dir.mkdir()
            (b_dir / "engine.cpp").write_text(
                "int step(int x) {\n    return x + 1;\n}\n",
                encoding="utf-8",
            )
            (a_dir / "engine.cpp").write_text(
                "int step(int x) {\n    return x + 1;\n}\n\nint extra(int y) {\n    return y * 2;\n}\n",
                encoding="utf-8",
            )
            diff = FlowGraphDiffer(before_file=b_dir, after_file=a_dir, follow_imports=False).diff()
            assert_valid_flow_graph_schema(diff)
            self.assertEqual(diff["language"], "cpp")
            nodes = _flatten(diff["nodes"])
            extra = next(n for n in nodes if n["label"] == "extra")
            self.assertEqual(extra["diff"]["status"], "added")
            self.assertFalse(extra["diff"]["removePatch"]["replaceWithPass"])


class TestV04GuardrailsAndTelemetry(unittest.TestCase):
    def test_guardrails_evaluate_no_false_library_match(self) -> None:
        graph = CppFlowAnalyzer(CPP_FIXTURE, follow_imports=True).analyze()
        rules = load_rules(CPP_FIXTURE)
        evaluate_guardrails(graph, rules, repo_root=CPP_FIXTURE)
        assert_valid_flow_graph_schema(graph)
        viols = [e for e in graph["edges"] if e.get("violation")]
        self.assertEqual(len(viols), 1)
        self.assertEqual(viols[0]["violation"]["ruleId"], "no-db-in-flight-loop")
        self.assertEqual(graph["guardrails"]["violationCount"], 1)
        self.assertTrue(any(d["code"] == "ARCH_RULE_VIOLATION" for d in graph["diagnostics"]))

    def test_git_telemetry_and_pr_diff_html(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "dev@example.com"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.name", "Ada Lovelace"], cwd=repo, check=True, capture_output=True)

            mod_py = repo / "app.py"
            mod_py.write_text("def greet(name: str) -> str:\n    return f'hi {name}'\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "initial"], cwd=repo, check=True, capture_output=True)

            mod_py.write_text(
                "def greet(name: str) -> str:\n    return f'hello {name}'\n\ndef bye() -> str:\n    return 'bye'\n",
                encoding="utf-8",
            )
            subprocess.run(["git", "add", "."], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "add bye"], cwd=repo, check=True, capture_output=True)

            diff_g = generate_pr_diff(repo, base_ref="HEAD~1", head_ref="HEAD", target_rel=".")
            assert_valid_flow_graph_schema(diff_g)
            self.assertEqual(diff_g["prDiffMeta"]["baseRef"], "HEAD~1")
            self.assertEqual(diff_g["prDiffMeta"]["headRef"], "HEAD")
            self.assertGreaterEqual(diff_g["diffSummary"]["addedNodes"], 1)

            collect_git_telemetry(diff_g, repo, max_commits=50)
            assert_valid_flow_graph_schema(diff_g)
            self.assertEqual(diff_g["telemetrySummary"]["git"]["commitsScanned"], 2)
            self.assertIn("Ada Lovelace", diff_g["telemetrySummary"]["git"]["topAuthors"])

            html_out = repo / "pr_snapshot.html"
            export_pr_snapshot_html(diff_g, html_out)
            content = html_out.read_text(encoding="utf-8")
            self.assertIn("BlockDive PR Snapshot", content)
            self.assertIn("HEAD~1", content)

    def test_runtime_trace_python_and_chrome_format(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            t_dir = Path(tmp)
            script = t_dir / "work.py"
            script.write_text(
                "def helper(n):\n    return n * 2\n\ndef run():\n    return sum(helper(i) for i in range(5))\n\nif __name__ == '__main__':\n    run()\n",
                encoding="utf-8",
            )
            trace = run_python_with_trace(script, out_path=t_dir / ".blockdive.trace.json")
            self.assertTrue(any(f["name"] == "helper" and f["hitCount"] == 5 for f in trace["functions"]))

            # Chrome Trace / Clang -ftime-trace format
            chrome = {
                "traceEvents": [
                    {"ph": "X", "name": "helper", "dur": 1200},
                    {"ph": "X", "name": "helper", "dur": 800},
                ]
            }
            norm = parse_trace_payload(chrome)
            self.assertEqual(norm["source"], "chrome_trace")
            self.assertEqual(norm["functions"][0]["hitCount"], 2)
            self.assertAlmostEqual(norm["functions"][0]["totalMs"], 2.0, places=3)

            from ast_analyzer import FlowAnalyzer
            graph = FlowAnalyzer(script, follow_imports=False).analyze()
            apply_runtime_trace(graph, trace)
            assert_valid_flow_graph_schema(graph)
            self.assertGreater(graph["telemetrySummary"]["runtime"]["totalCalls"], 0)

    def test_mcp_keeps_exact_7_tools_and_supports_cpp(self) -> None:
        self.assertEqual(len(TOOLS_SPEC), 7)
        srv = BlockDiveMCPServer(root=CPP_FIXTURE)
        resp = srv.handle_message({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "blockdive_get_overview",
                "arguments": {"path": ".", "depth": 2, "include_guardrails": True},
            },
        })
        assert resp is not None
        payload = json.loads(resp["result"]["content"][0]["text"])
        self.assertEqual(payload["language"], "cpp")
        self.assertEqual(payload["guardrails"]["violationCount"], 1)

    def test_dev_server_v04_endpoints(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp)
            (ws / "sample.cpp").write_text("int add(int a, int b) { return a + b; }\n", encoding="utf-8")
            server = create_server(host="127.0.0.1", port=0, root=ws)
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            try:
                base = f"http://127.0.0.1:{port}"
                # GET /api/rules (empty initially)
                with urllib.request.urlopen(f"{base}/api/rules") as r:
                    data = json.loads(r.read().decode("utf-8"))
                    self.assertFalse(data["exists"])

                # POST /api/rules
                req = urllib.request.Request(
                    f"{base}/api/rules",
                    data=json.dumps({"config": {"version": "1.0", "rules": [{"id": "r1", "from": "a", "to": "b", "severity": "error", "message": "m"}]}}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    saved = json.loads(r.read().decode("utf-8"))
                    self.assertTrue(saved["ok"])

                # POST /api/analyze on C++ file
                req2 = urllib.request.Request(
                    f"{base}/api/analyze",
                    data=json.dumps({"path": "sample.cpp"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req2) as r:
                    graph = json.loads(r.read().decode("utf-8"))
                    self.assertEqual(graph["language"], "cpp")
                    self.assertEqual(graph["guardrails"]["ruleCount"], 1)

                # POST /api/telemetry/trace
                req3 = urllib.request.Request(
                    f"{base}/api/telemetry/trace",
                    data=json.dumps({"graph": graph, "trace": {"functions": [{"name": "add", "file": "sample.cpp", "hitCount": 42, "totalMs": 1.5}], "edges": []}}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req3) as r:
                    traced = json.loads(r.read().decode("utf-8"))
                    self.assertEqual(traced["telemetrySummary"]["runtime"]["totalCalls"], 42)
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
