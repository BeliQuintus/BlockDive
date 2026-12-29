#!/usr/bin/env python3
"""Pure-stdlib JSON Schema (Draft 2020-12) and structural invariant validator
for BlockDive FlowGraph v1.0 JSON payloads.
"""

from __future__ import annotations

import json
from pathlib import Path
import re
import sys
from typing import Any, Dict, List, Optional, Set


DEFAULT_SCHEMA_PATH = Path(__file__).resolve().parent.parent / "flowgraph.schema.json"
_SCHEMA_CACHE: Dict[Path, Dict[str, Any]] = {}


def load_schema(schema_path: Optional[Path] = None) -> Dict[str, Any]:
    path = (schema_path or DEFAULT_SCHEMA_PATH).resolve()
    if path not in _SCHEMA_CACHE:
        _SCHEMA_CACHE[path] = json.loads(path.read_text(encoding="utf-8"))
    return _SCHEMA_CACHE[path]


def _resolve_ref(root_schema: Dict[str, Any], ref: str) -> Dict[str, Any]:
    if not ref.startswith("#/"):
        raise ValueError(f"Unsupported external $ref: {ref}")
    cur: Any = root_schema
    for part in ref[2:].split("/"):
        cur = cur[part]
    if not isinstance(cur, dict):
        raise ValueError(f"Resolved $ref {ref} is not a schema object")
    return cur


def _matches_type(value: Any, expected_type: str) -> bool:
    if expected_type == "null":
        return value is None
    if expected_type == "boolean":
        return isinstance(value, bool)
    if expected_type == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected_type == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if expected_type == "string":
        return isinstance(value, str)
    if expected_type == "array":
        return isinstance(value, list)
    if expected_type == "object":
        return isinstance(value, dict)
    return False


def _validate_against_schema(
    value: Any,
    schema: Dict[str, Any],
    root_schema: Dict[str, Any],
    path: str,
    errors: List[str],
) -> None:
    if "$ref" in schema:
        target = _resolve_ref(root_schema, schema["$ref"])
        _validate_against_schema(value, target, root_schema, path, errors)
        return

    if "anyOf" in schema:
        for branch in schema["anyOf"]:
            branch_errors: List[str] = []
            _validate_against_schema(value, branch, root_schema, path, branch_errors)
            if not branch_errors:
                break
        else:
            errors.append(f"{path}: value did not match any branch in anyOf")
            return

    if "const" in schema:
        if value != schema["const"] or type(value) is not type(schema["const"]):
            errors.append(f"{path}: expected const {schema['const']!r}, got {value!r}")
            return

    if "type" in schema:
        expected = schema["type"]
        types = [expected] if isinstance(expected, str) else list(expected)
        if not any(_matches_type(value, t) for t in types):
            errors.append(f"{path}: expected type {expected!r}, got {type(value).__name__}")
            return

    if "enum" in schema:
        if value not in schema["enum"]:
            errors.append(f"{path}: value {value!r} not in enum {schema['enum']!r}")

    if isinstance(value, str):
        if "minLength" in schema and len(value) < schema["minLength"]:
            errors.append(f"{path}: string length {len(value)} < minLength {schema['minLength']}")
        if "pattern" in schema and not re.search(schema["pattern"], value):
            errors.append(f"{path}: string {value!r} does not match pattern {schema['pattern']!r}")

    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"{path}: value {value} < minimum {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            errors.append(f"{path}: value {value} > maximum {schema['maximum']}")

    if isinstance(value, list):
        item_schema = schema.get("items")
        if isinstance(item_schema, dict):
            for idx, item in enumerate(value):
                _validate_against_schema(item, item_schema, root_schema, f"{path}[{idx}]", errors)

    if isinstance(value, dict):
        required = schema.get("required", [])
        for req_key in required:
            if req_key not in value:
                errors.append(f"{path}: missing required property {req_key!r}")

        props = schema.get("properties", {})
        if schema.get("additionalProperties") is False:
            for k in value.keys():
                if k not in props:
                    errors.append(f"{path}: unexpected additional property {k!r}")

        for k, prop_schema in props.items():
            if k in value:
                _validate_against_schema(value[k], prop_schema, root_schema, f"{path}.{k}", errors)

    if "allOf" in schema:
        for sub_schema in schema["allOf"]:
            if "if" in sub_schema:
                cond_errors: List[str] = []
                _validate_against_schema(value, sub_schema["if"], root_schema, path, cond_errors)
                if not cond_errors and "then" in sub_schema:
                    _validate_against_schema(value, sub_schema["then"], root_schema, path, errors)
                elif cond_errors and "else" in sub_schema:
                    _validate_against_schema(value, sub_schema["else"], root_schema, path, errors)
            else:
                _validate_against_schema(value, sub_schema, root_schema, path, errors)


def _validate_structural_invariants(graph: Dict[str, Any], errors: List[str]) -> None:
    if "\\" in graph.get("rootFile", ""):
        errors.append(f"$.rootFile: contains backslash ({graph['rootFile']!r})")
    for idx, af in enumerate(graph.get("analyzedFiles", [])):
        if "\\" in af:
            errors.append(f"$.analyzedFiles[{idx}]: contains backslash ({af!r})")

    nodes_by_id: Dict[str, Dict[str, Any]] = {}
    parent_by_id: Dict[str, Optional[str]] = {}
    kind_counts: Dict[str, int] = {}
    max_depth_obs = 0

    def walk(node: Dict[str, Any], expected_parent: Optional[str], expected_depth: int) -> None:
        nonlocal max_depth_obs
        nid = node["id"]
        if nid in nodes_by_id:
            errors.append(f"Duplicate node id: {nid!r}")
            return
        nodes_by_id[nid] = node
        parent_by_id[nid] = expected_parent

        if node["parentId"] != expected_parent:
            errors.append(f"Node {nid}: parentId {node['parentId']!r} != expected {expected_parent!r}")
        if node["depth"] != expected_depth:
            errors.append(f"Node {nid}: depth {node['depth']} != expected {expected_depth}")
        if node["endLine"] < node["line"]:
            errors.append(f"Node {nid}: endLine {node['endLine']} < line {node['line']}")
        if "\\" in node["file"]:
            errors.append(f"Node {nid}: file contains backslash ({node['file']!r})")

        max_depth_obs = max(max_depth_obs, expected_depth)
        k = node["kind"]
        kind_counts[k] = kind_counts.get(k, 0) + 1

        for child in node.get("children", []):
            walk(child, nid, expected_depth + 1)

    for top in graph.get("nodes", []):
        walk(top, None, 0)

    edge_ids: Set[str] = set()
    in_deg: Dict[str, int] = {nid: 0 for nid in nodes_by_id}
    out_deg: Dict[str, int] = {nid: 0 for nid in nodes_by_id}
    ext_in: Dict[str, int] = {nid: 0 for nid in nodes_by_id}
    ext_out: Dict[str, int] = {nid: 0 for nid in nodes_by_id}
    feedback_count = 0

    def ancestors(nid: str) -> Set[str]:
        res: Set[str] = set()
        cur: Optional[str] = nid
        while cur is not None:
            res.add(cur)
            cur = parent_by_id.get(cur)
        return res

    for edge in graph.get("edges", []):
        eid = edge["id"]
        if eid in edge_ids:
            errors.append(f"Duplicate edge id: {eid!r}")
        edge_ids.add(eid)

        src = edge["source"]
        tgt = edge["target"]
        if src not in nodes_by_id:
            errors.append(f"Edge {eid}: orphan source {src!r}")
            continue
        if tgt not in nodes_by_id:
            errors.append(f"Edge {eid}: orphan target {tgt!r}")
            continue

        out_deg[src] += 1
        in_deg[tgt] += 1
        if edge["is_feedback"]:
            feedback_count += 1

        anc_src = ancestors(src)
        anc_tgt = ancestors(tgt)
        for u in anc_src - anc_tgt:
            ext_out[u] += 1
        for v in anc_tgt - anc_src:
            ext_in[v] += 1

    for nid, node in nodes_by_id.items():
        m = node["metrics"]
        if m["inDegree"] != in_deg[nid]:
            errors.append(f"Node {nid}: inDegree {m['inDegree']} != actual {in_deg[nid]}")
        if m["outDegree"] != out_deg[nid]:
            errors.append(f"Node {nid}: outDegree {m['outDegree']} != actual {out_deg[nid]}")
        if m["externalInDegree"] != ext_in[nid]:
            errors.append(f"Node {nid}: externalInDegree {m['externalInDegree']} != actual {ext_in[nid]}")
        if m["externalOutDegree"] != ext_out[nid]:
            errors.append(f"Node {nid}: externalOutDegree {m['externalOutDegree']} != actual {ext_out[nid]}")

    summary = graph.get("summary", {})
    if summary.get("totalFiles") != len(graph.get("analyzedFiles", [])):
        errors.append(f"summary.totalFiles {summary.get('totalFiles')} != {len(graph.get('analyzedFiles', []))}")
    if summary.get("totalNodes") != len(nodes_by_id):
        errors.append(f"summary.totalNodes {summary.get('totalNodes')} != {len(nodes_by_id)}")
    if summary.get("totalEdges") != len(graph.get("edges", [])):
        errors.append(f"summary.totalEdges {summary.get('totalEdges')} != {len(graph.get('edges', []))}")
    expected_max_depth = max_depth_obs if nodes_by_id else 0
    if summary.get("maxDepthObserved") != expected_max_depth:
        errors.append(f"summary.maxDepthObserved {summary.get('maxDepthObserved')} != {expected_max_depth}")
    if summary.get("feedbackEdgeCount") != feedback_count:
        errors.append(f"summary.feedbackEdgeCount {summary.get('feedbackEdgeCount')} != {feedback_count}")
    if summary.get("kindCounts") != kind_counts:
        errors.append(f"summary.kindCounts {summary.get('kindCounts')} != {kind_counts}")


def validate_flow_graph(
    graph: Dict[str, Any],
    schema_path: Optional[Path] = None,
) -> List[str]:
    """Validate ``graph`` against flowgraph.schema.json and structural invariants.

    Returns a list of error strings (empty list means completely valid).
    """
    schema = load_schema(schema_path)
    errors: List[str] = []
    _validate_against_schema(graph, schema, schema, "$", errors)
    if not errors:
        _validate_structural_invariants(graph, errors)
    return errors


def assert_valid_flow_graph_schema(
    graph: Dict[str, Any],
    schema_path: Optional[Path] = None,
) -> None:
    errors = validate_flow_graph(graph, schema_path=schema_path)
    if errors:
        preview = "\n  - ".join(errors[:20])
        suffix = f"\n  ... and {len(errors) - 20} more error(s)" if len(errors) > 20 else ""
        raise AssertionError(f"FlowGraph schema validation failed ({len(errors)} error(s)):\n  - {preview}{suffix}")


def main(argv: Optional[List[str]] = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    if not args:
        print("Usage: schema_validator.py <flowgraph.json>", file=sys.stderr)
        return 2
    target = Path(args[0])
    data = json.loads(target.read_text(encoding="utf-8"))
    errors = validate_flow_graph(data)
    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        return 1
    print(f"OK: {target} passed FlowGraph v1.0 schema & invariant validation")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
