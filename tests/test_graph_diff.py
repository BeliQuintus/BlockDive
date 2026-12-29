"""Unit tests for python/graph_diff.py structural Before/After diffing and patch restoration."""

from __future__ import annotations

import ast
import sys
import tempfile
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
PYTHON_DIR = PROJECT_ROOT / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

from graph_diff import FlowGraphDiffer, apply_patch_to_source  # noqa: E402
from schema_validator import assert_valid_flow_graph_schema  # noqa: E402

BEFORE_PID = PROJECT_ROOT / "tests" / "fixtures" / "pid_controller.py"
AFTER_PID = PROJECT_ROOT / "tests" / "fixtures" / "diff_scenarios" / "pid_controller_after_agent.py"


class TestGraphDiff(unittest.TestCase):
    """Validate structural Before/After diffing, Ghost Boxes, invariants, and patch application."""

    def test_pid_agent_diff_detects_added_modified_and_deleted_ghosts(self) -> None:
        differ = FlowGraphDiffer(before_file=BEFORE_PID, after_file=AFTER_PID, diff_mode="snapshot")
        graph = differ.diff()
        assert_valid_flow_graph_schema(graph)

        self.assertEqual(graph["schemaVersion"], "1.0")
        self.assertEqual(graph["diffMode"], "snapshot")
        ds = graph["diffSummary"]
        self.assertTrue(ds["hasChanges"])
        self.assertGreaterEqual(ds["addedNodes"], 2)
        self.assertGreaterEqual(ds["modifiedNodes"], 2)
        self.assertGreaterEqual(ds["deletedNodes"], 2)
        self.assertGreaterEqual(ds["deletedEdges"], 1)

        # Verify FlowGraph v1.0 invariants (unique IDs, tree parent/depth consistency, zero orphan edges, exact degrees)
        by_id = {}
        in_deg = {}
        out_deg = {}

        def walk(nodes, expected_parent, expected_depth):
            for n in nodes:
                nid = n["id"]
                self.assertNotIn(nid, by_id, f"Duplicate node ID in merged DiffFlowGraph: {nid}")
                self.assertEqual(n["parentId"], expected_parent)
                self.assertEqual(n["depth"], expected_depth)
                self.assertIn("diff", n)
                self.assertIn(n["diff"]["status"], ("unchanged", "added", "modified", "deleted"))
                by_id[nid] = n
                in_deg[nid] = 0
                out_deg[nid] = 0
                walk(n.get("children", []), nid, expected_depth + 1)

        walk(graph["nodes"], None, 0)

        edge_ids = set()
        for e in graph["edges"]:
            self.assertNotIn(e["id"], edge_ids, f"Duplicate edge ID: {e['id']}")
            edge_ids.add(e["id"])
            self.assertIn(e["source"], by_id, f"Orphan edge source: {e}")
            self.assertIn(e["target"], by_id, f"Orphan edge target: {e}")
            self.assertIn(e.get("diffStatus"), ("unchanged", "added", "deleted"))
            out_deg[e["source"]] += 1
            in_deg[e["target"]] += 1

        for nid, n in by_id.items():
            self.assertEqual(n["metrics"]["inDegree"], in_deg[nid])
            self.assertEqual(n["metrics"]["outDegree"], out_deg[nid])

        deleted_qnames = {
            n.get("qualifiedName")
            for n in by_id.values()
            if n["diff"]["status"] == "deleted" and n["kind"] == "method"
        }
        self.assertIn("PID._clamp", deleted_qnames)
        self.assertIn("PID.reset", deleted_qnames)

        added_qnames = {
            n.get("qualifiedName")
            for n in by_id.values()
            if n["diff"]["status"] == "added" and n["kind"] == "method"
        }
        self.assertIn("PID.set_feedforward", added_qnames)

    def test_restore_revert_and_remove_patches_produce_valid_python(self) -> None:
        differ = FlowGraphDiffer(before_file=BEFORE_PID, after_file=AFTER_PID, diff_mode="snapshot")
        graph = differ.diff()
        assert_valid_flow_graph_schema(graph)
        after_source = AFTER_PID.read_text(encoding="utf-8")

        all_nodes = []

        def collect(nodes):
            for n in nodes:
                all_nodes.append(n)
                collect(n.get("children", []))

        collect(graph["nodes"])

        # 1. Restore deleted methods (_clamp and reset) and verify syntax + restored AST defs
        for method_qname, short_name in (("PID._clamp", "_clamp"), ("PID.reset", "reset")):
            ghost = next(
                n for n in all_nodes if n.get("qualifiedName") == method_qname and n["diff"]["status"] == "deleted"
            )
            patch = ghost["diff"]["restorePatch"]
            self.assertIsNotNone(patch)
            self.assertEqual(patch["action"], "insert")
            restored_src = apply_patch_to_source(after_source, patch)
            parsed = ast.parse(restored_src)
            fn_names = {nd.name for nd in ast.walk(parsed) if isinstance(nd, ast.FunctionDef)}
            self.assertIn(short_name, fn_names)

        # 2. Revert modified method (PID.__call__) back to Before and verify valid syntax
        mod_call = next(
            n for n in all_nodes if n.get("qualifiedName") == "PID.__call__" and n["diff"]["status"] == "modified"
        )
        rev_patch = mod_call["diff"]["revertPatch"]
        self.assertIsNotNone(rev_patch)
        reverted_src = apply_patch_to_source(after_source, rev_patch)
        ast.parse(reverted_src)
        self.assertIn("clamped_integral = self._clamp(self._integral)", reverted_src)

        # 3. Remove newly added method (PID.set_feedforward) and verify valid syntax
        added_ff = next(
            n for n in all_nodes if n.get("qualifiedName") == "PID.set_feedforward" and n["diff"]["status"] == "added"
        )
        rem_patch = added_ff["diff"]["removePatch"]
        self.assertIsNotNone(rem_patch)
        removed_src = apply_patch_to_source(after_source, rem_patch)
        parsed_after_rem = ast.parse(removed_src)
        fn_names_rem = {nd.name for nd in ast.walk(parsed_after_rem) if isinstance(nd, ast.FunctionDef)}
        self.assertNotIn("set_feedforward", fn_names_rem)

    def test_line_shift_resilience_has_zero_false_deletions(self) -> None:
        orig = BEFORE_PID.read_text(encoding="utf-8")
        shifted = "# Header comment line\n" * 20 + orig
        with tempfile.TemporaryDirectory() as tmp:
            p_before = Path(tmp) / "pid_before.py"
            p_after = Path(tmp) / "pid_after.py"
            p_before.write_text(orig, encoding="utf-8")
            p_after.write_text(shifted, encoding="utf-8")

            graph = FlowGraphDiffer(before_file=p_before, after_file=p_after).diff()
            assert_valid_flow_graph_schema(graph)
            ds = graph["diffSummary"]
            self.assertEqual(ds["deletedNodes"], 0)
            self.assertEqual(ds["addedNodes"], 0)
            self.assertEqual(ds["modifiedNodes"], 0)
            self.assertFalse(ds["hasChanges"])

    def test_smart_vs_strict_breaking_contract_alerts(self) -> None:
        before_code = (
            "def compute(x: int) -> int:\n"
            "    return x + 1\n\n"
            "def format_val(v: int) -> str:\n"
            "    return str(v)\n\n"
            "class Isolated:\n"
            "    def __init__(self) -> None:\n"
            "        self.acc = 0\n\n"
            "    def update(self, delta: int) -> int:\n"
            "        self.acc = self.acc + delta\n"
            "        return self.acc\n\n"
            "def caller(a: int) -> str:\n"
            "    return format_val(compute(a))\n"
        )
        # compute: adds trailing optional param with default -> compatible_extension (breaking ONLY in strict mode)
        # format_val: removes/changes param type -> breaking in BOTH smart and strict mode
        # Isolated.update: changes signature & has self.* state_feedback, but 0 call_flow callers -> NOT breaking
        after_code = (
            "def compute(x: int, bias: int = 0) -> int:\n"
            "    return x + 1 + bias\n\n"
            "def format_val(v: float) -> str:\n"
            "    return f'{v:.2f}'\n\n"
            "class Isolated:\n"
            "    def __init__(self) -> None:\n"
            "        self.acc = 0\n\n"
            "    def update(self, delta: float, scale: float) -> float:\n"
            "        self.acc = self.acc + delta * scale\n"
            "        return self.acc\n\n"
            "def caller(a: int) -> str:\n"
            "    return format_val(compute(a))\n"
        )
        with tempfile.TemporaryDirectory(prefix="cfe_contract_") as tmp:
            p_before = Path(tmp) / "before.py"
            p_after = Path(tmp) / "after.py"
            p_before.write_text(before_code, encoding="utf-8")
            p_after.write_text(after_code, encoding="utf-8")

            smart_graph = FlowGraphDiffer(before_file=p_before, after_file=p_after, strict_contracts=False).diff()
            assert_valid_flow_graph_schema(smart_graph)
            self.assertFalse(smart_graph["strictContracts"])
            self.assertEqual(smart_graph["diffSummary"]["breakingContractCount"], 1)
            self.assertEqual(smart_graph["diffSummary"]["strictBreakingContractCount"], 2)

            strict_graph = FlowGraphDiffer(before_file=p_before, after_file=p_after, strict_contracts=True).diff()
            assert_valid_flow_graph_schema(strict_graph)
            self.assertTrue(strict_graph["strictContracts"])
            self.assertEqual(strict_graph["diffSummary"]["breakingContractCount"], 2)
            self.assertEqual(strict_graph["diffSummary"]["strictBreakingContractCount"], 2)

            def by_qname(g):
                out = {}
                def walk(nodes):
                    for n in nodes:
                        if n["kind"] in ("function", "method"):
                            out[n["qualifiedName"]] = n
                        walk(n.get("children", []))
                walk(g["nodes"])
                return out

            smart_fns = by_qname(smart_graph)
            self.assertFalse(smart_fns["compute"]["diff"]["isBreakingContract"])
            self.assertTrue(smart_fns["compute"]["diff"]["isStrictBreakingContract"])
            self.assertEqual(smart_fns["compute"]["diff"]["contractChangeKind"], "compatible_extension")
            self.assertGreaterEqual(smart_fns["compute"]["diff"]["incomingCallerCount"], 1)

            self.assertTrue(smart_fns["format_val"]["diff"]["isBreakingContract"])
            self.assertEqual(smart_fns["format_val"]["diff"]["contractChangeKind"], "breaking")

            # Isolated.update has self.acc state_feedback, but 0 call_flow callers -> never breaking
            self.assertEqual(smart_fns["Isolated.update"]["diff"]["incomingCallerCount"], 0)
            self.assertFalse(smart_fns["Isolated.update"]["diff"]["isBreakingContract"])
            self.assertFalse(smart_fns["Isolated.update"]["diff"]["isStrictBreakingContract"])

            strict_fns = by_qname(strict_graph)
            self.assertTrue(strict_fns["compute"]["diff"]["isBreakingContract"])

    def test_directory_diff_aligns_folders_and_whole_file_changes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cfe_dirdiff_") as tmp:
            before_dir = Path(tmp) / "before_proj"
            after_dir = Path(tmp) / "after_proj"
            for d in (before_dir / "pkg", after_dir / "pkg"):
                d.mkdir(parents=True)
                (d / "__init__.py").write_text("", encoding="utf-8")

            (before_dir / "pkg" / "core.py").write_text(
                "def greet(name: str) -> str:\n    return f'hi {name}'\n",
                encoding="utf-8",
            )
            (before_dir / "pkg" / "removed.py").write_text(
                "def legacy() -> int:\n    return 42\n",
                encoding="utf-8",
            )

            (after_dir / "pkg" / "core.py").write_text(
                "def greet(name: str, excited: bool = False) -> str:\n    return f'hi {name}!'\n",
                encoding="utf-8",
            )
            (after_dir / "pkg" / "added.py").write_text(
                "def fresh() -> int:\n    return 99\n",
                encoding="utf-8",
            )

            graph = FlowGraphDiffer(before_file=before_dir, after_file=after_dir).diff()
            assert_valid_flow_graph_schema(graph)

            all_nodes = []
            def collect(nodes):
                for n in nodes:
                    all_nodes.append(n)
                    collect(n.get("children", []))
            collect(graph["nodes"])

            folder_nodes = [n for n in all_nodes if n["kind"] == "folder" and n["qualifiedName"] == "pkg"]
            self.assertEqual(len(folder_nodes), 1)
            self.assertEqual(folder_nodes[0]["diff"]["status"], "modified")

            added_mods = [n for n in all_nodes if n["kind"] == "module" and n["diff"]["status"] == "added"]
            deleted_mods = [n for n in all_nodes if n["kind"] == "module" and n["diff"]["status"] == "deleted"]
            self.assertTrue(any(n["label"] == "added.py" for n in added_mods))
            self.assertTrue(any(n["label"] == "removed.py" for n in deleted_mods))

    def test_contract_boundaries_posonly_kwonly_and_deleted_folder(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cfe_boundaries_") as tmp:
            before_py = Path(tmp) / "before_kw.py"
            after_py = Path(tmp) / "after_kw.py"

            before_py.write_text(
                "def become_kwonly(x: int, flag: bool = False) -> int:\n"
                "    return x\n\n"
                "def become_posonly(x: int) -> int:\n"
                "    return x\n\n"
                "def add_opt_kwonly(x: int) -> int:\n"
                "    return x\n\n"
                "def add_req_kwonly(x: int) -> int:\n"
                "    return x\n\n"
                "def caller() -> int:\n"
                "    return become_kwonly(1, True) + become_posonly(x=1) + add_opt_kwonly(1) + add_req_kwonly(1)\n",
                encoding="utf-8",
            )
            after_py.write_text(
                "def become_kwonly(x: int, *, flag: bool = False) -> int:\n"
                "    return x\n\n"
                "def become_posonly(x: int, /) -> int:\n"
                "    return x\n\n"
                "def add_opt_kwonly(x: int, *, debug: bool = False) -> int:\n"
                "    return x\n\n"
                "def add_req_kwonly(x: int, *, debug: bool) -> int:\n"
                "    return x\n\n"
                "def caller() -> int:\n"
                "    return become_kwonly(1, flag=True) + become_posonly(1) + add_opt_kwonly(1) + add_req_kwonly(1, debug=True)\n",
                encoding="utf-8",
            )

            smart = FlowGraphDiffer(before_file=before_py, after_file=after_py, strict_contracts=False).diff()
            strict = FlowGraphDiffer(before_file=before_py, after_file=after_py, strict_contracts=True).diff()
            assert_valid_flow_graph_schema(smart)
            assert_valid_flow_graph_schema(strict)

            def by_label(g):
                res = {}
                def walk(ns):
                    for n in ns:
                        if n["kind"] == "function":
                            res[n["label"]] = n
                        walk(n.get("children", []))
                walk(g["nodes"])
                return res

            sf = by_label(smart)
            self.assertEqual(sf["become_kwonly"]["diff"]["contractChangeKind"], "breaking")
            self.assertTrue(sf["become_kwonly"]["diff"]["isBreakingContract"])
            self.assertEqual(sf["become_posonly"]["diff"]["contractChangeKind"], "breaking")
            self.assertTrue(sf["become_posonly"]["diff"]["isBreakingContract"])
            self.assertEqual(sf["add_req_kwonly"]["diff"]["contractChangeKind"], "breaking")
            self.assertTrue(sf["add_req_kwonly"]["diff"]["isBreakingContract"])
            # Optional keyword-only addition is backwards-compatible in smart mode, breaking in strict mode
            self.assertEqual(sf["add_opt_kwonly"]["diff"]["contractChangeKind"], "compatible_extension")
            self.assertFalse(sf["add_opt_kwonly"]["diff"]["isBreakingContract"])
            self.assertTrue(sf["add_opt_kwonly"]["diff"]["isStrictBreakingContract"])

            self.assertEqual(smart["diffSummary"]["breakingContractCount"], 3)
            self.assertEqual(smart["diffSummary"]["strictBreakingContractCount"], 4)
            self.assertEqual(strict["diffSummary"]["breakingContractCount"], 4)

            # Deleted folder containing multiple files with cross-module edges
            b_dir = Path(tmp) / "b_dir"
            a_dir = Path(tmp) / "a_dir"
            (b_dir / "old_pkg").mkdir(parents=True)
            (b_dir / "old_pkg" / "__init__.py").write_text("", encoding="utf-8")
            (b_dir / "old_pkg" / "a.py").write_text("def fa() -> int:\n    return 1\n", encoding="utf-8")
            (b_dir / "old_pkg" / "b.py").write_text("from .a import fa\ndef fb() -> int:\n    return fa()\n", encoding="utf-8")
            (b_dir / "keep.py").write_text("def keep() -> int:\n    return 0\n", encoding="utf-8")
            a_dir.mkdir()
            (a_dir / "keep.py").write_text("def keep() -> int:\n    return 0\n", encoding="utf-8")

            del_graph = FlowGraphDiffer(before_file=b_dir, after_file=a_dir).diff()
            assert_valid_flow_graph_schema(del_graph)
            ghost_folders = [n for n in del_graph["nodes"] if n["kind"] == "folder" and n.get("isGhostDeleted")]
            self.assertEqual(len(ghost_folders), 1)
            self.assertEqual(ghost_folders[0]["qualifiedName"], "old_pkg")


if __name__ == "__main__":
    unittest.main()
