"""Schema validation, edge-case fixtures, ignore matching, folder hierarchy,
line-independent IDs, typed instance method resolution, and lifted edge aggregation tests.
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List

TESTS_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = TESTS_DIR.parent
PYTHON_DIR = PROJECT_ROOT / "python"
FIXTURES_DIR = TESTS_DIR / "fixtures"
EDGE_CASES_DIR = FIXTURES_DIR / "edge_cases"

for p in (str(TESTS_DIR), str(PYTHON_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from ast_analyzer import FlowAnalyzer  # noqa: E402
from schema_validator import assert_valid_flow_graph_schema, validate_flow_graph  # noqa: E402
from test_analyzer import collect_nodes, run_analyzer  # noqa: E402


class TestEdgeCasesAndSchema(unittest.TestCase):
    """Comprehensive Phase 1 verification for FlowGraph v1.0 IR, fixtures, and backend features."""

    def test_unused_pending_lib_feeds_removed(self) -> None:
        analyzer = FlowAnalyzer(FIXTURES_DIR / "pid_controller.py")
        self.assertFalse(hasattr(analyzer, "pending_lib_feeds"))

    def test_all_existing_fixtures_pass_json_schema(self) -> None:
        for py_file in sorted(FIXTURES_DIR.glob("*.py")):
            with self.subTest(fixture=py_file.name):
                graph = FlowAnalyzer(py_file, follow_imports=(py_file.name == "autograd_nn.py")).analyze()
                assert_valid_flow_graph_schema(graph)
                self.assertEqual(graph["language"], "python")

        # Negative test: schema validator rejects malformed payload
        bad = FlowAnalyzer(FIXTURES_DIR / "pid_controller.py").analyze()
        del bad["language"]
        errors = validate_flow_graph(bad)
        self.assertTrue(any("language" in e for e in errors), f"Expected missing language error, got: {errors}")

    def test_circular_imports_edge_case(self) -> None:
        alpha = EDGE_CASES_DIR / "circular_pkg" / "alpha.py"
        proc = run_analyzer(alpha, follow_imports=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        graph = json.loads(proc.stdout)
        assert_valid_flow_graph_schema(graph)

        self.assertGreaterEqual(len(graph["analyzedFiles"]), 2)
        self.assertTrue(any(f.endswith("/beta.py") for f in graph["analyzedFiles"]))
        feedback_calls = [e for e in graph["edges"] if e["kind"] == "call_flow" and e["is_feedback"]]
        self.assertGreaterEqual(len(feedback_calls), 1, "Expected cyclic call_flow marked is_feedback=True")

    def test_decorators_and_property_setter_id_disambiguation(self) -> None:
        target = EDGE_CASES_DIR / "decorators_and_props.py"
        proc = run_analyzer(target)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        graph = json.loads(proc.stdout)
        assert_valid_flow_graph_schema(graph)

        flat = collect_nodes(graph["nodes"])
        prop_nodes = [n for n in flat if n["kind"] == "method" and n["label"] == "value"]
        self.assertEqual(len(prop_nodes), 2, f"Expected getter + setter for Meter.value: {prop_nodes}")
        ids = {n["id"] for n in prop_nodes}
        self.assertIn("fn:decorators_and_props.py:Meter.value", ids)
        self.assertIn("fn:decorators_and_props.py:Meter.value#2", ids)

        subkinds = {n["label"]: n["subkind"] for n in flat if n["kind"] == "method"}
        self.assertEqual(subkinds.get("from_percent"), "classmethod")
        self.assertEqual(subkinds.get("clamp"), "staticmethod")

    def test_async_constructs_edge_case(self) -> None:
        target = EDGE_CASES_DIR / "async_constructs.py"
        proc = run_analyzer(target)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        graph = json.loads(proc.stdout)
        assert_valid_flow_graph_schema(graph)

        flat = collect_nodes(graph["nodes"])
        async_fns = [n for n in flat if n["kind"] in ("function", "method") and n["subkind"] == "async_function"]
        self.assertGreaterEqual(len(async_fns), 3)
        # Verify async with AsyncChannel() as ch -> await ch.read_chunk(idx) resolves!
        read_chunk = next(n for n in flat if n["kind"] == "method" and n["label"] == "read_chunk")
        call_targets = {e["target"] for e in graph["edges"] if e["kind"] == "call_flow"}
        self.assertIn(read_chunk["id"], call_targets, "Expected async with constructor binding to resolve ch.read_chunk()")

    def test_syntax_error_fixture_resilience(self) -> None:
        target = EDGE_CASES_DIR / "syntax_error_case.py"
        proc = run_analyzer(target)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        graph = json.loads(proc.stdout)
        assert_valid_flow_graph_schema(graph)
        self.assertTrue(any(d["code"] == "SYNTAX_ERROR" for d in graph["diagnostics"]))

    def test_typed_instance_resolution_and_unresolved_dynamic_calls(self) -> None:
        target = EDGE_CASES_DIR / "untyped_and_dynamic.py"
        proc = run_analyzer(target)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        graph = json.loads(proc.stdout)
        assert_valid_flow_graph_schema(graph)

        flat = collect_nodes(graph["nodes"])
        by_qname = {n["qualifiedName"]: n for n in flat if n["kind"] in ("function", "method", "class")}

        # Untyped function params fall back to "any"
        helper = by_qname["untyped_helper"]
        self.assertEqual([p["type"] for p in helper["inputs"]], ["any", "any"])

        # Resolved call targets:
        # 1. self.svc.audit -> BaseService.audit (inherited + self.attr annotation)
        # 2. local_svc.issue & factory_svc.issue -> TokenService.issue (direct ctor + 1-hop typed factory)
        # 3. svc(user) in run_typed_param -> TokenService.__call__ (T | None annotation + callable instance)
        call_targets = {e["target"] for e in graph["edges"] if e["kind"] == "call_flow"}
        self.assertIn(by_qname["BaseService.audit"]["id"], call_targets)
        self.assertIn(by_qname["TokenService.issue"]["id"], call_targets)
        self.assertIn(by_qname["TokenService.__call__"]["id"], call_targets)

        # Unresolved dynamic call `plugin.execute` stays out of graph.edges and appears in unresolvedCalls
        handle_node = by_qname["Controller.handle"]
        self.assertIn("plugin.execute", handle_node["unresolvedCalls"])
        self.assertFalse(
            any(e["label"] == "plugin.execute" for e in graph["edges"]),
            "Unresolved dynamic call must not produce a bogus graph edge",
        )

    def test_relative_pkg_directory_mode_folders_and_lifted_edges(self) -> None:
        pkg_dir = EDGE_CASES_DIR / "relative_pkg"
        proc = run_analyzer(pkg_dir)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        graph = json.loads(proc.stdout)
        assert_valid_flow_graph_schema(graph)

        # Top-level subfolders share depth 0 (no outer project-root wrapper)
        top_folders = {n["label"]: n for n in graph["nodes"] if n["kind"] == "folder"}
        self.assertIn("core", top_folders)
        self.assertIn("api", top_folders)
        self.assertIn("sub_no_init", top_folders)
        self.assertEqual(top_folders["core"]["depth"], 0)
        self.assertEqual(top_folders["core"]["subkind"], "package")
        self.assertEqual(top_folders["api"]["subkind"], "package")
        self.assertEqual(top_folders["sub_no_init"]["subkind"], "directory")

        # Cross-folder edges exist between api and core (verify & revoke)
        self.assertGreaterEqual(top_folders["api"]["metrics"]["externalOutDegree"], 2)
        self.assertGreaterEqual(top_folders["core"]["metrics"]["externalInDegree"], 2)

        # Truncate to max_depth=1 (folder=0, module=1) -> lifted parallel edges between
        # api/routes.py and core/service.py merge with summed weight >= 2 and aggregatedLabels
        proc_d1 = run_analyzer(pkg_dir, max_depth=1)
        self.assertEqual(proc_d1.returncode, 0, proc_d1.stderr)
        g_d1 = json.loads(proc_d1.stdout)
        assert_valid_flow_graph_schema(g_d1)
        self.assertLessEqual(g_d1["summary"]["maxDepthObserved"], 1)

        api_to_core = [
            e for e in g_d1["edges"]
            if e["source"] == "mod:api/routes.py" and e["target"] == "mod:core/service.py" and e["kind"] == "call_flow"
        ]
        self.assertEqual(
            len(api_to_core),
            1,
            f"Expected merged lifted edge mod:api/routes.py -> mod:core/service.py, got {api_to_core}",
        )
        self.assertGreaterEqual(api_to_core[0]["weight"], 2)
        self.assertIn("aggregatedLabels", api_to_core[0]["metadata"])

    def test_line_independent_node_ids_survive_line_shifts(self) -> None:
        orig_src = (FIXTURES_DIR / "pid_controller.py").read_text(encoding="utf-8")
        shifted_src = "# Leading comment\n" * 25 + orig_src

        with tempfile.TemporaryDirectory(prefix="cfe_ids_") as tmp:
            p1 = Path(tmp) / "a" / "pid.py"
            p2 = Path(tmp) / "b" / "pid.py"
            p1.parent.mkdir()
            p2.parent.mkdir()
            p1.write_text(orig_src, encoding="utf-8")
            p2.write_text(shifted_src, encoding="utf-8")

            g1 = FlowAnalyzer(p1).analyze()
            g2 = FlowAnalyzer(p2).analyze()
            assert_valid_flow_graph_schema(g1)
            assert_valid_flow_graph_schema(g2)

            ids1 = [n["id"] for n in collect_nodes(g1["nodes"])]
            ids2 = [n["id"] for n in collect_nodes(g2["nodes"])]
            self.assertEqual(ids1, ids2, "Line-number shift must not change any node.id")

    def test_gitignore_and_blockdiveignore_filtering_and_overrides(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cfe_ignore_") as tmp:
            root = Path(tmp) / "repo"
            (root / "app").mkdir(parents=True)
            (root / "app" / "generated").mkdir(parents=True)
            (root / "ignored_dir").mkdir(parents=True)
            (root / ".venv" / "lib").mkdir(parents=True)
            (root / "build").mkdir(parents=True)

            (root / ".gitignore").write_text(
                "# Ignore comments\n"
                "ignored_dir/\n"
                "**/gen_*.py\n"
                "*.tmp.py\n"
                "/root_only.py\n"
                "kept_by_negation.py\n"
                "!kept_by_negation.py\n",
                encoding="utf-8",
            )
            (root / ".blockdiveignore").write_text(
                "app/skip_me.py\n",
                encoding="utf-8",
            )
            (root / "app" / ".gitignore").write_text(
                "nested_ignored.py\n",
                encoding="utf-8",
            )

            # Files that SHOULD be analyzed
            (root / "main.py").write_text("def main() -> int:\n    return 1\n", encoding="utf-8")
            (root / "kept_by_negation.py").write_text("def keep() -> int:\n    return 2\n", encoding="utf-8")
            (root / "app" / "root_only.py").write_text("def ok() -> int:\n    return 3\n", encoding="utf-8")
            (root / "app" / "service.py").write_text("def run() -> int:\n    return 4\n", encoding="utf-8")

            # Files that SHOULD be ignored
            (root / "root_only.py").write_text("def skip() -> int:\n    return 0\n", encoding="utf-8")
            (root / "ignored_dir" / "secret.py").write_text("x = 1\n", encoding="utf-8")
            (root / "app" / "generated" / "gen_model.py").write_text("x = 2\n", encoding="utf-8")
            (root / "app" / "scratch.tmp.py").write_text("x = 3\n", encoding="utf-8")
            (root / "app" / "skip_me.py").write_text("x = 4\n", encoding="utf-8")
            (root / "app" / "nested_ignored.py").write_text("x = 5\n", encoding="utf-8")
            (root / ".venv" / "lib" / "site.py").write_text("x = 6\n", encoding="utf-8")
            (root / "build" / "out.py").write_text("x = 7\n", encoding="utf-8")

            # 1. Directory mode with ignore rules enabled
            proc = run_analyzer(root)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            graph = json.loads(proc.stdout)
            assert_valid_flow_graph_schema(graph)

            analyzed_rels = {Path(f).relative_to(root.resolve()).as_posix() for f in graph["analyzedFiles"]}
            self.assertEqual(
                analyzed_rels,
                {"main.py", "kept_by_negation.py", "app/root_only.py", "app/service.py"},
            )

            # 2. Explicit --file target is always analyzed even if ignored
            explicit_proc = run_analyzer(root / "ignored_dir" / "secret.py")
            self.assertEqual(explicit_proc.returncode, 0, explicit_proc.stderr)
            explicit_graph = json.loads(explicit_proc.stdout)
            assert_valid_flow_graph_schema(explicit_graph)
            self.assertEqual(len(explicit_graph["analyzedFiles"]), 1)

            # 3. --no-ignore disables .gitignore / .blockdiveignore / built-in build/.venv rules
            no_ign_proc = run_analyzer(root, no_ignore=True)
            self.assertEqual(no_ign_proc.returncode, 0, no_ign_proc.stderr)
            no_ign_graph = json.loads(no_ign_proc.stdout)
            assert_valid_flow_graph_schema(no_ign_graph)
            no_ign_rels = {Path(f).relative_to(root.resolve()).as_posix() for f in no_ign_graph["analyzedFiles"]}
            self.assertIn("ignored_dir/secret.py", no_ign_rels)
            self.assertIn("app/skip_me.py", no_ign_rels)
            self.assertIn("build/out.py", no_ign_rels)

    def test_chained_attributes_method_factory_empty_dir_and_negated_char_class(self) -> None:
        from ignore_matcher import IgnoreMatcher

        with tempfile.TemporaryDirectory(prefix="cfe_chain_") as tmp:
            root = Path(tmp)

            # 1. Empty directory passes schema validation cleanly
            empty = root / "empty_dir"
            empty.mkdir()
            proc_empty = run_analyzer(empty)
            self.assertEqual(proc_empty.returncode, 0, proc_empty.stderr)
            g_empty = json.loads(proc_empty.stdout)
            assert_valid_flow_graph_schema(g_empty)
            self.assertEqual(g_empty["nodes"], [])
            self.assertEqual(g_empty["edges"], [])

            # 2. Chained attribute calls (self.repo.client.fetch()), inherited attrs,
            #    method-factory return resolution (c = self.make_client(); c.fetch()),
            #    and Union[int, Client] non-primitive preference
            chain_py = root / "chain.py"
            chain_py.write_text(
                "from typing import Union\n\n"
                "class Client:\n"
                "    def fetch(self) -> int:\n"
                "        return 42\n\n"
                "class BaseRepo:\n"
                "    def __init__(self, client: Union[int, Client]):\n"
                "        self.client = client\n\n"
                "class Repo(BaseRepo):\n"
                "    pass\n\n"
                "class App:\n"
                "    def __init__(self, repo: Repo):\n"
                "        self.repo = repo\n\n"
                "    def make_client(self) -> Client:\n"
                "        return Client()\n\n"
                "    def run(self) -> int:\n"
                "        a = self.repo.client.fetch()\n"
                "        c = self.make_client()\n"
                "        b = c.fetch()\n"
                "        return a + b\n",
                encoding="utf-8",
            )
            proc_chain = run_analyzer(chain_py)
            self.assertEqual(proc_chain.returncode, 0, proc_chain.stderr)
            g_chain = json.loads(proc_chain.stdout)
            assert_valid_flow_graph_schema(g_chain)

            nodes = {n["id"]: n for n in collect_nodes(g_chain["nodes"])}
            fetch_id = nodes["fn:chain.py:Client.fetch"]["id"]
            run_node = nodes["fn:chain.py:App.run"]
            call_labels_to_fetch = {
                e["label"]
                for e in g_chain["edges"]
                if e["kind"] == "call_flow" and e["target"] == fetch_id
            }
            self.assertIn("self.repo.client.fetch", call_labels_to_fetch)
            self.assertIn("c.fetch", call_labels_to_fetch)
            self.assertEqual(run_node["unresolvedCalls"], [])

            # 3. Negated character class [!a] in .gitignore must NOT match '/'
            ig_dir = root / "ig_test"
            ig_dir.mkdir()
            (ig_dir / ".gitignore").write_text("foo[!a]bar.py\n", encoding="utf-8")
            matcher = IgnoreMatcher(ig_dir)
            self.assertFalse(matcher.is_ignored(ig_dir / "foo" / "bar.py", is_dir=False))
            self.assertTrue(matcher.is_ignored(ig_dir / "fooxbar.py", is_dir=False))
            self.assertFalse(matcher.is_ignored(ig_dir / "fooabar.py", is_dir=False))


if __name__ == "__main__":
    unittest.main()
