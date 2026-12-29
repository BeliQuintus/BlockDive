#!/usr/bin/env python3
"""BlockDive v0.3 Blueprint Engine (pure Python stdlib >= 3.9).

Defines the `.blockdive.blueprint.json` schema helpers, automated architectural
review against a live `FlowGraph` v1.0, and post-build blueprint verification.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sys
from typing import Any, Dict, List, Optional, Set, Tuple

_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from ast_analyzer import FlowAnalyzer  # noqa: E402

BLUEPRINT_VERSION = "1.0"
BLUEPRINT_FILENAME = ".blockdive.blueprint.json"

ALLOWED_GHOST_KINDS = {"folder", "module", "class", "function", "method"}
ALLOWED_SUGGESTION_CATEGORIES = {
    "reuse_alert",
    "type_mismatch",
    "missing_error_path",
    "missing_cache_path",
    "architecture_note",
}
ALLOWED_SEVERITIES = {"info", "warning", "error"}

_IO_ERROR_KEYWORDS = {
    "fetch", "parse", "query", "auth", "verify", "load", "write",
    "api", "http", "db", "sql", "request", "save",
}
_ERROR_HANDLING_KEYWORDS = {
    "error", "exception", "retry", "fallback", "try", "result", "either",
}
_CACHE_KEYWORDS = {"fetch", "query", "search", "compute", "load"}
_CACHE_MENTION_KEYWORDS = {"cache", "cached", "caching", "memo", "memoize", "lru", "ttl", "store"}
_STOPWORDS = {"a", "an", "the", "of", "to", "for", "with", "from", "by", "in", "on", "get", "set"}


def _now_utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def empty_blueprint() -> Dict[str, Any]:
    return {
        "version": BLUEPRINT_VERSION,
        "locked": False,
        "lockedAt": None,
        "ghostBlocks": [],
        "plannedEdges": [],
        "removalMarks": {"nodeIds": [], "edgeIds": []},
        "intentNotes": {},
        "suggestions": [],
    }


def _normalize_input_port(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    name = str(raw.get("name", "")).strip()
    if not name:
        return None
    ptype = str(raw.get("type", "any") or "any").strip() or "any"
    default = raw.get("default")
    default_val = None if default is None else str(default)
    return {"name": name, "type": ptype, "default": default_val}


def _normalize_output_port(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    name = str(raw.get("name", "return")).strip() or "return"
    ptype = str(raw.get("type", "any") or "any").strip() or "any"
    expr = raw.get("expr")
    expr_val = None if expr is None else str(expr)
    return {"name": name, "type": ptype, "expr": expr_val}


def _normalize_ghost_block(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    gid = str(raw.get("id", "")).strip()
    label = str(raw.get("label", "")).strip()
    if not gid or not label:
        return None
    kind = str(raw.get("kind", "function")).strip()
    if kind not in ALLOWED_GHOST_KINDS:
        kind = "function"
    parent_id = raw.get("parentId")
    parent_val = str(parent_id).strip() if isinstance(parent_id, str) and parent_id.strip() else None
    qname = str(raw.get("qualifiedName", "")).strip() or label
    inputs = [p for p in (_normalize_input_port(x) for x in raw.get("inputs", []) or []) if p]
    outputs = [p for p in (_normalize_output_port(x) for x in raw.get("outputs", []) or []) if p]
    notes = [str(n).strip() for n in (raw.get("notes", []) or []) if str(n).strip()]
    entry: Dict[str, Any] = {
        "id": gid,
        "parentId": parent_val,
        "kind": kind,
        "label": label,
        "qualifiedName": qname,
        "inputs": inputs,
        "outputs": outputs,
        "notes": notes,
    }
    pos = raw.get("position")
    if isinstance(pos, dict):
        x = pos.get("x")
        y = pos.get("y")
        if isinstance(x, (int, float)) and isinstance(y, (int, float)):
            entry["position"] = {"x": float(x), "y": float(y)}
    return entry


def _normalize_planned_edge(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    eid = str(raw.get("id", "")).strip()
    source = str(raw.get("source", "")).strip()
    target = str(raw.get("target", "")).strip()
    if not eid or not source or not target:
        return None
    entry: Dict[str, Any] = {
        "id": eid,
        "source": source,
        "target": target,
        "kind": str(raw.get("kind", "call_flow") or "call_flow").strip() or "call_flow",
        "label": str(raw.get("label", "") or "").strip(),
    }
    for opt in ("sourcePort", "targetPort", "note"):
        val = raw.get(opt)
        if isinstance(val, str) and val.strip():
            entry[opt] = val.strip()
    return entry


def _normalize_suggestion(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    sid = str(raw.get("id", "")).strip()
    title = str(raw.get("title", "")).strip()
    if not sid or not title:
        return None
    category = str(raw.get("category", "architecture_note")).strip()
    if category not in ALLOWED_SUGGESTION_CATEGORIES:
        category = "architecture_note"
    severity = str(raw.get("severity", "info")).strip()
    if severity not in ALLOWED_SEVERITIES:
        severity = "info"
    target_ids = [str(x).strip() for x in (raw.get("targetNodeIds", []) or []) if str(x).strip()]
    related_ids = [str(x).strip() for x in (raw.get("relatedNodeIds", []) or []) if str(x).strip()]
    return {
        "id": sid,
        "category": category,
        "severity": severity,
        "title": title,
        "message": str(raw.get("message", "") or "").strip(),
        "targetNodeIds": list(dict.fromkeys(target_ids)),
        "relatedNodeIds": list(dict.fromkeys(related_ids)),
        "visible": bool(raw.get("visible", True)),
        "dismissed": bool(raw.get("dismissed", False)),
    }


def normalize_blueprint(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        return empty_blueprint()
    locked = bool(raw.get("locked", False))
    locked_at = raw.get("lockedAt")
    locked_at_val = str(locked_at) if isinstance(locked_at, str) and locked_at.strip() else None
    if locked and locked_at_val is None:
        locked_at_val = _now_utc_iso()

    ghosts = [g for g in (_normalize_ghost_block(x) for x in raw.get("ghostBlocks", []) or []) if g]
    edges = [e for e in (_normalize_planned_edge(x) for x in raw.get("plannedEdges", []) or []) if e]

    rem_raw = raw.get("removalMarks") if isinstance(raw.get("removalMarks"), dict) else {}
    rem_nodes = list(
        dict.fromkeys(str(x).strip() for x in (rem_raw.get("nodeIds", []) or []) if str(x).strip())
    )
    rem_edges = list(
        dict.fromkeys(str(x).strip() for x in (rem_raw.get("edgeIds", []) or []) if str(x).strip())
    )

    intent_notes: Dict[str, List[str]] = {}
    raw_notes = raw.get("intentNotes")
    if isinstance(raw_notes, dict):
        for nid, nlist in raw_notes.items():
            key = str(nid).strip()
            if not key or not isinstance(nlist, list):
                continue
            cleaned = [str(n).strip() for n in nlist if str(n).strip()]
            if cleaned:
                intent_notes[key] = cleaned

    suggestions = [
        s for s in (_normalize_suggestion(x) for x in raw.get("suggestions", []) or []) if s
    ]

    return {
        "version": BLUEPRINT_VERSION,
        "locked": locked,
        "lockedAt": locked_at_val,
        "ghostBlocks": ghosts,
        "plannedEdges": edges,
        "removalMarks": {"nodeIds": rem_nodes, "edgeIds": rem_edges},
        "intentNotes": intent_notes,
        "suggestions": suggestions,
    }


def load_blueprint(path: Path) -> Dict[str, Any]:
    if not path.is_file():
        return empty_blueprint()
    data = json.loads(path.read_text(encoding="utf-8"))
    return normalize_blueprint(data)


def save_blueprint(path: Path, blueprint: Dict[str, Any]) -> Dict[str, Any]:
    normalized = normalize_blueprint(blueprint)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(normalized, indent=2) + "\n", encoding="utf-8")
    return normalized


def _flatten_graph_nodes(graph: Dict[str, Any]) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, List[str]]]:
    by_id: Dict[str, Dict[str, Any]] = {}
    children_map: Dict[str, List[str]] = {}

    def walk(nodes: List[Dict[str, Any]]) -> None:
        for n in nodes or []:
            nid = n.get("id")
            if not isinstance(nid, str):
                continue
            by_id[nid] = n
            kids = n.get("children", []) or []
            children_map[nid] = [k["id"] for k in kids if isinstance(k, dict) and isinstance(k.get("id"), str)]
            walk(kids)

    walk(graph.get("nodes", []) or [])
    return by_id, children_map


def _collect_descendants(node_id: str, children_map: Dict[str, List[str]]) -> Set[str]:
    result: Set[str] = {node_id}
    stack = [node_id]
    while stack:
        cur = stack.pop()
        for child_id in children_map.get(cur, []):
            if child_id not in result:
                result.add(child_id)
                stack.append(child_id)
    return result


def _split_ident_tokens(text: str) -> Set[str]:
    # Split snake_case, kebab-case, dot-separated, and camelCase
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text)
    parts = re.split(r"[^A-Za-z0-9]+", spaced.lower())
    return {p for p in parts if p and len(p) > 1 and p not in _STOPWORDS}


def _normalize_stem(label: str) -> str:
    s = label.strip().lower()
    if s.endswith(".py"):
        s = s[:-3]
    s = re.sub(r"[^a-z0-9]+", "", s)
    return s


def _token_jaccard(a: Set[str], b: Set[str]) -> float:
    if not a or not b:
        return 0.0
    union = a | b
    if not union:
        return 0.0
    return len(a & b) / len(union)


def _normalize_type_variants(type_str: Optional[str]) -> Optional[Set[str]]:
    """Return a set of concrete lowercase type names, or None if unconstrained (`any`/empty)."""
    if not type_str:
        return None
    raw = str(type_str).strip()
    if not raw or raw.lower() in ("any", "typing.any", "object", "unknown"):
        return None

    # Strip outer Optional[...] / Annotated[T, ...] / Final[T] / ClassVar[T]
    def expand(t: str) -> Set[str]:
        s = t.strip()
        if not s or s.lower() in ("any", "typing.any", "object", "unknown"):
            return set()
        if s.lower() == "none":
            return {"none"}
        # Python 3.10+ union syntax `A | B` at top level
        parts = _split_top_level(s, "|")
        if len(parts) > 1:
            out: Set[str] = set()
            for p in parts:
                out |= expand(p)
            return out
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_.]*)\[(.*)\]$", s)
        if m:
            head = m.group(1).split(".")[-1]
            inner = m.group(2)
            if head == "Optional":
                return expand(inner) | {"none"}
            if head == "Union":
                out = set()
                for p in _split_top_level(inner, ","):
                    out |= expand(p)
                return out
            if head in ("Annotated", "Final", "ClassVar"):
                first = _split_top_level(inner, ",")[0]
                return expand(first)
            return {head.lower()}
        return {s.split(".")[-1].lower()}

    variants = expand(raw)
    if not variants:
        return None
    return variants


def _split_top_level(text: str, sep: str) -> List[str]:
    parts: List[str] = []
    depth = 0
    buf: List[str] = []
    for ch in text:
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        if ch == sep and depth == 0:
            parts.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    parts.append("".join(buf).strip())
    return [p for p in parts if p]


def _types_compatible(out_type: Optional[str], in_type: Optional[str]) -> Tuple[bool, str, str]:
    out_vars = _normalize_type_variants(out_type)
    in_vars = _normalize_type_variants(in_type)
    if out_vars is None or in_vars is None:
        return True, str(out_type or "any"), str(in_type or "any")
    # Treat int -> float numeric widening as compatible
    expanded_out = set(out_vars)
    if "int" in expanded_out:
        expanded_out.add("float")
    # Treat concrete T -> Optional[T] as compatible (already overlaps via T)
    if expanded_out & in_vars:
        return True, str(out_type), str(in_type)
    return False, str(out_type), str(in_type)


def _select_output_port(node_like: Dict[str, Any], port_name: Optional[str]) -> Optional[Dict[str, Any]]:
    outputs = node_like.get("outputs", []) or []
    if not outputs:
        return None
    if port_name:
        for o in outputs:
            if o.get("name") == port_name:
                return o
    return outputs[0]


def _select_input_port(node_like: Dict[str, Any], port_name: Optional[str]) -> Optional[Dict[str, Any]]:
    inputs = node_like.get("inputs", []) or []
    if not inputs:
        return None
    if port_name:
        for i in inputs:
            if i.get("name") == port_name:
                return i
    return inputs[0]


def _is_cache_node_like(node_like: Dict[str, Any]) -> bool:
    label = str(node_like.get("label", "")).lower()
    notes = " ".join(str(x) for x in node_like.get("notes", []) or []).lower()
    doc = str(node_like.get("docstring", "")).lower()
    combined = f"{label} {notes} {doc}"
    tokens = _split_ident_tokens(combined)
    return bool(tokens & _CACHE_MENTION_KEYWORDS)


def review_blueprint_against_graph(
    blueprint: Dict[str, Any],
    graph: Dict[str, Any],
    extra_suggestions: Optional[List[Dict[str, Any]]] = None,
) -> List[Dict[str, Any]]:
    """Analyze a blueprint against a live FlowGraph and return toggleable suggestions."""
    bp = normalize_blueprint(blueprint)
    real_by_id, _ = _flatten_graph_nodes(graph)
    edges = graph.get("edges", []) or []

    ghost_by_id: Dict[str, Dict[str, Any]] = {g["id"]: g for g in bp["ghostBlocks"]}
    all_nodes: Dict[str, Dict[str, Any]] = {**real_by_id, **ghost_by_id}

    suggestions: List[Dict[str, Any]] = []
    seen_ids: Set[str] = set()

    def add_suggestion(sug: Dict[str, Any]) -> None:
        if sug["id"] in seen_ids:
            return
        seen_ids.add(sug["id"])
        suggestions.append(sug)

    # 1. Reuse alerts
    reusable_real = [
        n for n in real_by_id.values()
        if n.get("kind") in ("class", "function", "method", "module")
    ]
    for ghost in bp["ghostBlocks"]:
        g_label = ghost["label"]
        g_stem = _normalize_stem(g_label)
        g_tokens = _split_ident_tokens(g_label)
        for real in reusable_real:
            r_label = str(real.get("label", ""))
            r_stem = _normalize_stem(r_label)
            r_tokens = _split_ident_tokens(r_label)
            exact = g_label.strip().lower() == r_label.strip().lower()
            stem_match = bool(g_stem and g_stem == r_stem)
            jaccard = _token_jaccard(g_tokens, r_tokens)
            if exact or stem_match or jaccard >= 0.6:
                add_suggestion(
                    {
                        "id": f"sug:reuse:{ghost['id']}:{real['id']}",
                        "category": "reuse_alert",
                        "severity": "warning",
                        "title": f"Potential reuse: '{real.get('label')}'",
                        "message": (
                            f"Planned {ghost['kind']} '{ghost['label']}' resembles existing "
                            f"{real.get('kind')} '{real.get('qualifiedName') or real.get('label')}'. "
                            f"Consider reusing or extending it before creating a duplicate."
                        ),
                        "targetNodeIds": [ghost["id"]],
                        "relatedNodeIds": [real["id"]],
                        "visible": True,
                        "dismissed": False,
                    }
                )

    # 2. Type mismatches across planned edges
    incoming_planned_counts: Dict[str, int] = {}
    planned_neighbors: Dict[str, List[str]] = {}
    for pe in bp["plannedEdges"]:
        src_id = pe["source"]
        tgt_id = pe["target"]
        incoming_planned_counts[tgt_id] = incoming_planned_counts.get(tgt_id, 0) + 1
        planned_neighbors.setdefault(src_id, []).append(tgt_id)
        planned_neighbors.setdefault(tgt_id, []).append(src_id)

        src_node = all_nodes.get(src_id)
        tgt_node = all_nodes.get(tgt_id)
        if not src_node or not tgt_node:
            continue
        out_port = _select_output_port(src_node, pe.get("sourcePort"))
        in_port = _select_input_port(tgt_node, pe.get("targetPort"))
        if not out_port or not in_port:
            continue
        ok, out_t, in_t = _types_compatible(out_port.get("type"), in_port.get("type"))
        if not ok:
            add_suggestion(
                {
                    "id": f"sug:type:{pe['id']}",
                    "category": "type_mismatch",
                    "severity": "error",
                    "title": f"Type mismatch: {out_t} -> {in_t}",
                    "message": (
                        f"Planned edge '{pe.get('label') or pe['id']}' connects "
                        f"{src_node.get('label')}.{out_port.get('name')} ({out_t}) to "
                        f"{tgt_node.get('label')}.{in_port.get('name')} ({in_t})."
                    ),
                    "targetNodeIds": [src_id, tgt_id],
                    "relatedNodeIds": [],
                    "visible": True,
                    "dismissed": False,
                }
            )

    # 3. Missing error paths on I/O/network/DB/auth/parse ghost blocks
    for ghost in bp["ghostBlocks"]:
        g_notes_text = " ".join(ghost.get("notes", []) or [])
        g_intent_notes = " ".join(bp["intentNotes"].get(ghost["id"], []) or [])
        g_outputs_text = " ".join(f"{o.get('name', '')} {o.get('type', '')}" for o in ghost.get("outputs", []))
        g_tokens = _split_ident_tokens(f"{ghost['label']} {g_notes_text} {g_intent_notes}")
        err_tokens = _split_ident_tokens(f"{g_notes_text} {g_intent_notes} {g_outputs_text}")

        if (g_tokens & _IO_ERROR_KEYWORDS) and not (err_tokens & _ERROR_HANDLING_KEYWORDS):
            add_suggestion(
                {
                    "id": f"sug:err:{ghost['id']}",
                    "category": "missing_error_path",
                    "severity": "warning",
                    "title": f"Missing error path on '{ghost['label']}'",
                    "message": (
                        f"'{ghost['label']}' appears to perform I/O, parsing, DB, or auth work "
                        f"without documented error, retry, or fallback handling in notes or outputs."
                    ),
                    "targetNodeIds": [ghost["id"]],
                    "relatedNodeIds": [],
                    "visible": True,
                    "dismissed": False,
                }
            )

    # 3b. Missing error paths / impact warning for real nodes marked for removal with callers
    for rem_id in bp["removalMarks"]["nodeIds"]:
        real = real_by_id.get(rem_id)
        if not real:
            continue
        metrics = real.get("metrics") or {}
        in_deg = int(metrics.get("inDegree", 0) or 0)
        ext_in_deg = int(metrics.get("externalInDegree", 0) or 0)
        callers = [
            e["source"] for e in edges
            if e.get("target") == rem_id and e.get("kind") == "call_flow"
        ]
        if in_deg > 0 or ext_in_deg > 0 or callers:
            caller_labels = [
                str(real_by_id[c].get("label", c)) for c in dict.fromkeys(callers) if c in real_by_id
            ]
            caller_summary = (
                f"Callers: {', '.join(caller_labels[:4])}"
                + (f" (+{len(caller_labels) - 4} more)" if len(caller_labels) > 4 else "")
                if caller_labels
                else f"inDegree={in_deg}, externalInDegree={ext_in_deg}"
            )
            add_suggestion(
                {
                    "id": f"sug:remove_impact:{rem_id}",
                    "category": "missing_error_path",
                    "severity": "warning",
                    "title": f"Removal breaks callers of '{real.get('label')}'",
                    "message": (
                        f"Real {real.get('kind')} '{real.get('qualifiedName') or real.get('label')}' "
                        f"is marked for removal while still referenced ({caller_summary}). "
                        f"Add migration or fallback handling before deleting."
                    ),
                    "targetNodeIds": [rem_id],
                    "relatedNodeIds": list(dict.fromkeys(callers)),
                    "visible": True,
                    "dismissed": False,
                }
            )

    # 4. Missing cache / batching path
    for ghost in bp["ghostBlocks"]:
        g_id = ghost["id"]
        g_notes_text = " ".join(ghost.get("notes", []) or [])
        g_intent_notes = " ".join(bp["intentNotes"].get(g_id, []) or [])
        g_tokens = _split_ident_tokens(f"{ghost['label']} {g_notes_text} {g_intent_notes}")
        in_count = incoming_planned_counts.get(g_id, 0)
        needs_cache = in_count >= 2 or bool(g_tokens & _CACHE_KEYWORDS)
        if not needs_cache:
            continue
        has_cache_mention = bool(g_tokens & _CACHE_MENTION_KEYWORDS)
        has_cache_neighbor = any(
            _is_cache_node_like(all_nodes[nbr])
            for nbr in planned_neighbors.get(g_id, [])
            if nbr in all_nodes
        )
        if not has_cache_mention and not has_cache_neighbor:
            add_suggestion(
                {
                    "id": f"sug:cache:{g_id}",
                    "category": "missing_cache_path",
                    "severity": "info",
                    "title": f"Consider caching/batching for '{ghost['label']}'",
                    "message": (
                        f"'{ghost['label']}' has {in_count} incoming planned connector(s) or "
                        f"data-loading semantics with no adjacent cache/store block."
                    ),
                    "targetNodeIds": [g_id],
                    "relatedNodeIds": [],
                    "visible": True,
                    "dismissed": False,
                }
            )

    # 5. Merge any external agent-provided suggestions
    if extra_suggestions:
        for raw_s in extra_suggestions:
            norm = _normalize_suggestion(raw_s)
            if norm is not None:
                add_suggestion(norm)

    return suggestions


def _match_ghost_to_actual(
    ghost: Dict[str, Any],
    real_by_id: Dict[str, Dict[str, Any]],
    matched_ghost_ids: Dict[str, str],
) -> Optional[Dict[str, Any]]:
    target_kind = ghost["kind"]
    target_label = ghost["label"].strip().lower()
    target_qname = ghost["qualifiedName"].strip().lower()
    target_stem = _normalize_stem(ghost["label"])
    parent_id = ghost.get("parentId")
    expected_parent_actual: Optional[str] = None
    if parent_id:
        if parent_id in real_by_id:
            expected_parent_actual = parent_id
        elif parent_id in matched_ghost_ids:
            expected_parent_actual = matched_ghost_ids[parent_id]

    candidates: List[Tuple[int, Dict[str, Any]]] = []
    for real in real_by_id.values():
        if real.get("kind") != target_kind:
            continue
        r_label = str(real.get("label", "")).strip().lower()
        r_qname = str(real.get("qualifiedName", "")).strip().lower()
        r_stem = _normalize_stem(r_label)
        score = 0
        if r_qname == target_qname:
            score = 100
        elif r_label == target_label:
            score = 80
        elif target_stem and r_stem == target_stem:
            score = 60
        else:
            continue
        if expected_parent_actual is not None and real.get("parentId") == expected_parent_actual:
            score += 25
        candidates.append((score, real))

    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates[0][1]


def _check_port_mismatches(ghost: Dict[str, Any], actual: Dict[str, Any]) -> List[str]:
    mismatches: List[str] = []
    actual_inputs = {str(p.get("name", "")): p for p in actual.get("inputs", []) or []}
    for gp in ghost.get("inputs", []) or []:
        name = gp["name"]
        if name not in actual_inputs:
            mismatches.append(f"Missing input parameter '{name}'")
            continue
        ok, planned_t, actual_t = _types_compatible(gp.get("type"), actual_inputs[name].get("type"))
        if not ok:
            mismatches.append(f"Input '{name}' type mismatch: planned {planned_t}, actual {actual_t}")

    actual_outputs = actual.get("outputs", []) or []
    planned_outputs = ghost.get("outputs", []) or []
    for idx, go in enumerate(planned_outputs):
        match_out = next((o for o in actual_outputs if o.get("name") == go["name"]), None)
        if match_out is None and idx < len(actual_outputs):
            match_out = actual_outputs[idx]
        if match_out is None:
            mismatches.append(f"Missing output '{go['name']}'")
            continue
        ok, planned_t, actual_t = _types_compatible(go.get("type"), match_out.get("type"))
        if not ok:
            mismatches.append(f"Output '{go['name']}' type mismatch: planned {planned_t}, actual {actual_t}")
    return mismatches


def verify_blueprint_against_graph(
    blueprint: Dict[str, Any],
    actual_graph: Dict[str, Any],
) -> Dict[str, Any]:
    """Compare a locked/planned blueprint against a re-parsed actual FlowGraph."""
    bp = normalize_blueprint(blueprint)
    real_by_id, children_map = _flatten_graph_nodes(actual_graph)
    actual_edges = actual_graph.get("edges", []) or []
    actual_edge_ids = {str(e.get("id", "")) for e in actual_edges}

    matched_ghost_to_actual: Dict[str, str] = {}
    block_items: List[Dict[str, Any]] = []

    # Match containers first so child parentId matching can benefit
    kind_rank = {"folder": 0, "module": 1, "class": 2, "function": 3, "method": 4}
    ordered_ghosts = sorted(bp["ghostBlocks"], key=lambda g: kind_rank.get(g["kind"], 9))

    for ghost in ordered_ghosts:
        actual = _match_ghost_to_actual(ghost, real_by_id, matched_ghost_to_actual)
        if actual is None:
            block_items.append(
                {
                    "id": ghost["id"],
                    "label": ghost["label"],
                    "kind": ghost["kind"],
                    "status": "missing",
                    "matchedNodeId": None,
                    "portMismatches": [],
                }
            )
            continue
        matched_ghost_to_actual[ghost["id"]] = actual["id"]
        mismatches = _check_port_mismatches(ghost, actual)
        block_items.append(
            {
                "id": ghost["id"],
                "label": ghost["label"],
                "kind": ghost["kind"],
                "status": "implemented",
                "matchedNodeId": actual["id"],
                "portMismatches": mismatches,
            }
        )

    edge_items: List[Dict[str, Any]] = []
    for pe in bp["plannedEdges"]:
        src_resolved = matched_ghost_to_actual.get(pe["source"], pe["source"] if pe["source"] in real_by_id else None)
        tgt_resolved = matched_ghost_to_actual.get(pe["target"], pe["target"] if pe["target"] in real_by_id else None)
        found_edge_id: Optional[str] = None
        if src_resolved and tgt_resolved:
            src_set = _collect_descendants(src_resolved, children_map)
            tgt_set = _collect_descendants(tgt_resolved, children_map)
            for ae in actual_edges:
                if ae.get("source") in src_set and ae.get("target") in tgt_set:
                    found_edge_id = str(ae.get("id", ""))
                    break
        edge_items.append(
            {
                "id": pe["id"],
                "source": pe["source"],
                "target": pe["target"],
                "label": pe.get("label", ""),
                "status": "implemented" if found_edge_id else "missing",
                "matchedEdgeId": found_edge_id,
            }
        )

    removal_items: List[Dict[str, Any]] = []
    for nid in bp["removalMarks"]["nodeIds"]:
        still_present = nid in real_by_id
        removal_items.append(
            {
                "targetType": "node",
                "id": nid,
                "status": "still_present" if still_present else "removed",
            }
        )
    for eid in bp["removalMarks"]["edgeIds"]:
        still_present = eid in actual_edge_ids
        removal_items.append(
            {
                "targetType": "edge",
                "id": eid,
                "status": "still_present" if still_present else "removed",
            }
        )

    impl_blocks = sum(1 for b in block_items if b["status"] == "implemented")
    miss_blocks = sum(1 for b in block_items if b["status"] == "missing")
    mismatch_blocks = sum(1 for b in block_items if b["portMismatches"])
    impl_edges = sum(1 for e in edge_items if e["status"] == "implemented")
    miss_edges = sum(1 for e in edge_items if e["status"] == "missing")
    done_removals = sum(1 for r in removal_items if r["status"] == "removed")
    rem_removals = sum(1 for r in removal_items if r["status"] == "still_present")

    return {
        "verifiedAt": _now_utc_iso(),
        "blueprintLocked": bool(bp["locked"]),
        "summary": {
            "totalPlannedBlocks": len(block_items),
            "implementedBlocks": impl_blocks,
            "missingBlocks": miss_blocks,
            "portMismatchBlocks": mismatch_blocks,
            "totalPlannedEdges": len(edge_items),
            "implementedEdges": impl_edges,
            "missingEdges": miss_edges,
            "totalMarkedRemovals": len(removal_items),
            "completedRemovals": done_removals,
            "remainingRemovals": rem_removals,
            "passed": (
                miss_blocks == 0
                and mismatch_blocks == 0
                and miss_edges == 0
                and rem_removals == 0
            ),
        },
        "blocks": block_items,
        "edges": edge_items,
        "removals": removal_items,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="BlockDive v0.3 blueprint review and verification CLI.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_review = sub.add_parser("review", help="Review a blueprint against a live Python target.")
    p_review.add_argument("--target", required=True, help="Target Python file or directory.")
    p_review.add_argument("--blueprint", required=True, help="Path to .blockdive.blueprint.json.")
    p_review.add_argument("--follow-imports", action="store_true", default=False)
    p_review.add_argument("--write", action="store_true", default=False, help="Persist suggestions back to blueprint.")

    p_verify = sub.add_parser("verify", help="Verify a blueprint against a re-parsed Python target.")
    p_verify.add_argument("--target", required=True, help="Target Python file or directory.")
    p_verify.add_argument("--blueprint", required=True, help="Path to .blockdive.blueprint.json.")
    p_verify.add_argument("--follow-imports", action="store_true", default=False)

    args = parser.parse_args(argv)
    target = Path(args.target).resolve()
    bp_path = Path(args.blueprint).resolve()
    if not target.exists():
        print(f"Error: Target does not exist: {target}", file=sys.stderr)
        return 1

    analyzer = FlowAnalyzer(
        root_file=target,
        follow_imports=bool(args.follow_imports),
        project_root=target if target.is_dir() else target.parent,
    )
    graph = analyzer.analyze()
    bp = load_blueprint(bp_path)

    if args.command == "review":
        suggestions = review_blueprint_against_graph(bp, graph)
        bp["suggestions"] = suggestions
        if args.write:
            save_blueprint(bp_path, bp)
        sys.stdout.write(json.dumps({"suggestions": suggestions, "blueprint": bp}) + "\n")
        return 0

    report = verify_blueprint_against_graph(bp, graph)
    sys.stdout.write(json.dumps(report) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
