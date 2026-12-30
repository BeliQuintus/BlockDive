#!/usr/bin/env python3
"""BlockDive v0.3 MCP Server (JSON-RPC 2.0 over stdio, pure Python stdlib >= 3.9).

Exposes zoom-level graph queries and blueprint review/verification tools so
coding agents can inspect architecture without blowing up context.

IMPORTANT: `sys.stdout` carries ONLY JSON-RPC 2.0 messages. All diagnostics go
to `sys.stderr`.
"""

from __future__ import annotations

import argparse
from collections import deque
import json
from pathlib import Path
import sys
from typing import Any, Dict, List, Optional, Set, Tuple

_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from ast_analyzer import FlowAnalyzer  # noqa: E402
from cpp_analyzer import CppFlowAnalyzer, is_cpp_target  # noqa: E402
from blueprint_engine import (  # noqa: E402
    BLUEPRINT_FILENAME,
    load_blueprint,
    review_blueprint_against_graph,
    save_blueprint,
    verify_blueprint_against_graph,
)
from telemetry_lenses import (  # noqa: E402
    RULES_FILENAME,
    collect_git_telemetry,
    evaluate_guardrails,
    load_rules,
)

MCP_PROTOCOL_VERSION = "2024-11-05"
SERVER_INFO = {"name": "blockdive-mcp", "version": "0.3.0"}

TOOLS_SPEC: List[Dict[str, Any]] = [
    {
        "name": "blockdive_get_overview",
        "description": "Return a compact high-level FlowGraph overview (nodes up to `depth` + lifted edges) so agents inspect architecture before drilling in.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "default": ".", "description": "Relative file or directory path inside workspace root."},
                "depth": {"type": "integer", "default": 1, "minimum": 0, "description": "Maximum node nesting depth (0 = unlimited)."},
                "follow_imports": {"type": "boolean", "default": False, "description": "Follow local Python/C++ imports when `path` is a file."},
                "include_guardrails": {"type": "boolean", "default": True, "description": "Evaluate `.blockdive.rules.json` guardrail rules if present."},
                "include_git_telemetry": {"type": "boolean", "default": False, "description": "Attach Git churn and ownership telemetry if inside a git repository."},
            },
        },
    },
    {
        "name": "blockdive_drill_into",
        "description": "Inspect a specific container/node by `node_id` and return its metadata, descendants up to `depth`, and internal/boundary edges.",
        "inputSchema": {
            "type": "object",
            "required": ["node_id"],
            "properties": {
                "node_id": {"type": "string", "description": "Target FlowNode ID to inspect."},
                "path": {"type": "string", "default": "."},
                "depth": {"type": "integer", "default": 1, "minimum": 0},
                "follow_imports": {"type": "boolean", "default": False},
            },
        },
    },
    {
        "name": "blockdive_search_nodes",
        "description": "Fuzzy search FlowGraph nodes across label, qualifiedName, file, and docstring.",
        "inputSchema": {
            "type": "object",
            "required": ["query"],
            "properties": {
                "query": {"type": "string"},
                "path": {"type": "string", "default": "."},
                "kind": {"type": "string", "description": "Optional node kind filter."},
                "limit": {"type": "integer", "default": 20, "minimum": 1, "maximum": 200},
                "follow_imports": {"type": "boolean", "default": False},
            },
        },
    },
    {
        "name": "blockdive_trace_flow",
        "description": "Run BFS upstream/downstream flow trace around `node_id` for a bounded number of hops.",
        "inputSchema": {
            "type": "object",
            "required": ["node_id"],
            "properties": {
                "node_id": {"type": "string"},
                "path": {"type": "string", "default": "."},
                "direction": {"type": "string", "enum": ["both", "upstream", "downstream"], "default": "both"},
                "hops": {"type": "integer", "default": 2, "minimum": 1, "maximum": 10},
                "follow_imports": {"type": "boolean", "default": False},
            },
        },
    },
    {
        "name": "blockdive_get_blueprint",
        "description": "Load `.blockdive.blueprint.json` from the workspace root.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "blockdive_review_blueprint",
        "description": "Review `.blockdive.blueprint.json` against the live codebase graph, optionally merging `agent_suggestions`, and optionally persisting them.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "default": "."},
                "follow_imports": {"type": "boolean", "default": False},
                "agent_suggestions": {
                    "type": "array",
                    "items": {"type": "object"},
                    "description": "Optional extra suggestions authored by the calling agent.",
                },
                "save": {"type": "boolean", "default": True},
            },
        },
    },
    {
        "name": "blockdive_verify_blueprint",
        "description": "Re-parse disk and verify `.blockdive.blueprint.json` planned blocks, ports, edges, and removal marks.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "default": "."},
                "follow_imports": {"type": "boolean", "default": False},
            },
        },
    },
]


def _compact_node(node: Dict[str, Any]) -> Dict[str, Any]:
    metrics = node.get("metrics") or {}
    return {
        "id": node.get("id"),
        "parentId": node.get("parentId"),
        "kind": node.get("kind"),
        "subkind": node.get("subkind"),
        "label": node.get("label"),
        "qualifiedName": node.get("qualifiedName"),
        "file": node.get("file"),
        "line": node.get("line"),
        "depth": node.get("depth"),
        "childCount": len(node.get("children", []) or []),
        "externalInDegree": int(metrics.get("externalInDegree", 0) or 0),
        "externalOutDegree": int(metrics.get("externalOutDegree", 0) or 0),
        "importance": node.get("importance", 0.0),
    }


def _flatten_nodes(nodes: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    by_id: Dict[str, Dict[str, Any]] = {}

    def walk(items: List[Dict[str, Any]]) -> None:
        for n in items or []:
            nid = n.get("id")
            if isinstance(nid, str):
                by_id[nid] = n
            walk(n.get("children", []) or [])

    walk(nodes)
    return by_id


class BlockDiveMCPServer:
    """In-process and stdio JSON-RPC 2.0 MCP server for BlockDive."""

    def __init__(self, root: Path) -> None:
        self.root = root.resolve()

    def _resolve_in_root(self, raw_path: str) -> Path:
        raw = str(raw_path or ".").strip() or "."
        if "\x00" in raw:
            raise PermissionError(f"Invalid path (null byte): {raw!r}")
        root_real = self.root.resolve()
        candidate = Path(raw)
        resolved = candidate.resolve() if candidate.is_absolute() else (root_real / candidate).resolve()
        try:
            resolved.relative_to(root_real)
        except ValueError as exc:
            raise PermissionError(f"Path escapes workspace root: {raw}") from exc
        if not resolved.exists():
            raise FileNotFoundError(f"Path not found: {raw}")
        return resolved

    def _blueprint_path(self) -> Path:
        return (self.root / BLUEPRINT_FILENAME).resolve()

    def _analyze(self, raw_path: str = ".", max_depth: int = 0, follow_imports: bool = False) -> Dict[str, Any]:
        target = self._resolve_in_root(raw_path)
        if is_cpp_target(target):
            analyzer: Any = CppFlowAnalyzer(
                root_file=target,
                follow_imports=bool(follow_imports),
                max_depth=max(0, int(max_depth)),
                project_root=self.root,
            )
        else:
            analyzer = FlowAnalyzer(
                root_file=target,
                follow_imports=bool(follow_imports),
                max_depth=max(0, int(max_depth)),
                project_root=self.root,
            )
        return analyzer.analyze()

    def _tool_get_overview(self, args: Dict[str, Any]) -> Dict[str, Any]:
        graph = self._analyze(
            raw_path=str(args.get("path", ".")),
            max_depth=max(0, int(args.get("depth", 1))),
            follow_imports=bool(args.get("follow_imports", False)),
        )
        if bool(args.get("include_guardrails", True)) and (self.root / RULES_FILENAME).is_file():
            evaluate_guardrails(graph, load_rules(self.root), repo_root=self.root)
        if bool(args.get("include_git_telemetry", False)):
            collect_git_telemetry(graph, self.root)
        by_id = _flatten_nodes(graph.get("nodes", []))
        nodes = [_compact_node(n) for n in by_id.values()]
        edges = [
            {
                "id": e.get("id"),
                "source": e.get("source"),
                "target": e.get("target"),
                "kind": e.get("kind"),
                "label": e.get("label"),
                "weight": e.get("weight", 1),
                "is_feedback": bool(e.get("is_feedback", False)),
                **({"violation": e["violation"]} if "violation" in e else {}),
            }
            for e in graph.get("edges", [])
        ]
        result: Dict[str, Any] = {
            "language": graph.get("language", "python"),
            "summary": graph.get("summary", {}),
            "diagnostics": graph.get("diagnostics", []),
            "nodes": nodes,
            "edges": edges,
        }
        if "guardrails" in graph:
            result["guardrails"] = graph["guardrails"]
        if "telemetrySummary" in graph:
            result["telemetrySummary"] = graph["telemetrySummary"]
        return result

    def _tool_drill_into(self, args: Dict[str, Any]) -> Dict[str, Any]:
        node_id = str(args.get("node_id", "")).strip()
        if not node_id:
            raise ValueError("Missing required parameter 'node_id'.")
        depth = max(0, int(args.get("depth", 1)))
        graph = self._analyze(
            raw_path=str(args.get("path", ".")),
            max_depth=0,
            follow_imports=bool(args.get("follow_imports", False)),
        )
        by_id = _flatten_nodes(graph.get("nodes", []))
        target = by_id.get(node_id)
        if target is None:
            raise KeyError(f"Node not found: {node_id}")

        descendants: List[Dict[str, Any]] = []
        subtree_ids: Set[str] = {node_id}

        def collect(node: Dict[str, Any], rel_depth: int) -> None:
            for child in node.get("children", []) or []:
                cid = child.get("id")
                if not isinstance(cid, str):
                    continue
                subtree_ids.add(cid)
                if depth == 0 or rel_depth <= depth:
                    descendants.append(_compact_node(child))
                    collect(child, rel_depth + 1)
                else:
                    collect_ids_only(child)

        def collect_ids_only(node: Dict[str, Any]) -> None:
            for child in node.get("children", []) or []:
                cid = child.get("id")
                if isinstance(cid, str):
                    subtree_ids.add(cid)
                collect_ids_only(child)

        collect(target, 1)

        internal_edges: List[Dict[str, Any]] = []
        boundary_edges: List[Dict[str, Any]] = []
        for e in graph.get("edges", []):
            src_in = e.get("source") in subtree_ids
            tgt_in = e.get("target") in subtree_ids
            if src_in and tgt_in:
                internal_edges.append(e)
            elif src_in or tgt_in:
                boundary_edges.append(e)

        return {
            "node": _compact_node(target),
            "signature": target.get("signature", ""),
            "docstring": target.get("docstring", ""),
            "inputs": target.get("inputs", []),
            "outputs": target.get("outputs", []),
            "unresolvedCalls": target.get("unresolvedCalls", []),
            "descendants": descendants,
            "internalEdges": internal_edges,
            "boundaryEdges": boundary_edges,
        }

    def _tool_search_nodes(self, args: Dict[str, Any]) -> Dict[str, Any]:
        query = str(args.get("query", "")).strip().lower()
        if not query:
            raise ValueError("Missing required parameter 'query'.")
        kind_filter = str(args.get("kind", "") or "").strip() or None
        limit = max(1, min(200, int(args.get("limit", 20))))
        graph = self._analyze(
            raw_path=str(args.get("path", ".")),
            max_depth=0,
            follow_imports=bool(args.get("follow_imports", False)),
        )
        by_id = _flatten_nodes(graph.get("nodes", []))
        scored: List[Tuple[int, Dict[str, Any]]] = []
        for node in by_id.values():
            if kind_filter and node.get("kind") != kind_filter:
                continue
            label = str(node.get("label", "")).lower()
            qname = str(node.get("qualifiedName", "")).lower()
            file_s = str(node.get("file", "")).lower()
            doc = str(node.get("docstring", "")).lower()
            score = 0
            if label == query:
                score = 100
            elif label.startswith(query):
                score = 80
            elif query in label:
                score = 60
            elif query in qname:
                score = 45
            elif query in file_s:
                score = 25
            elif query in doc:
                score = 15
            if score > 0:
                scored.append((score, _compact_node(node)))
        scored.sort(key=lambda item: (-item[0], str(item[1].get("label", ""))))
        return {"query": query, "totalMatches": len(scored), "results": [item[1] for item in scored[:limit]]}

    def _tool_trace_flow(self, args: Dict[str, Any]) -> Dict[str, Any]:
        node_id = str(args.get("node_id", "")).strip()
        if not node_id:
            raise ValueError("Missing required parameter 'node_id'.")
        direction = str(args.get("direction", "both")).strip()
        if direction not in ("both", "upstream", "downstream"):
            direction = "both"
        hops = max(1, min(10, int(args.get("hops", 2))))

        graph = self._analyze(
            raw_path=str(args.get("path", ".")),
            max_depth=0,
            follow_imports=bool(args.get("follow_imports", False)),
        )
        by_id = _flatten_nodes(graph.get("nodes", []))
        if node_id not in by_id:
            raise KeyError(f"Node not found: {node_id}")

        incoming: Dict[str, List[Dict[str, Any]]] = {}
        outgoing: Dict[str, List[Dict[str, Any]]] = {}
        for e in graph.get("edges", []):
            outgoing.setdefault(e["source"], []).append(e)
            incoming.setdefault(e["target"], []).append(e)

        visited: Set[str] = {node_id}
        edge_ids: Set[str] = set()
        traced_edges: List[Dict[str, Any]] = []
        queue: deque[Tuple[str, int]] = deque([(node_id, 0)])

        while queue:
            cur, dist = queue.popleft()
            if dist >= hops:
                continue
            if direction in ("both", "upstream"):
                for e in incoming.get(cur, []):
                    eid = str(e.get("id", ""))
                    if eid not in edge_ids:
                        edge_ids.add(eid)
                        traced_edges.append(e)
                    src = e["source"]
                    if src not in visited:
                        visited.add(src)
                        queue.append((src, dist + 1))
            if direction in ("both", "downstream"):
                for e in outgoing.get(cur, []):
                    eid = str(e.get("id", ""))
                    if eid not in edge_ids:
                        edge_ids.add(eid)
                        traced_edges.append(e)
                    tgt = e["target"]
                    if tgt not in visited:
                        visited.add(tgt)
                        queue.append((tgt, dist + 1))

        return {
            "focusNodeId": node_id,
            "direction": direction,
            "hops": hops,
            "nodes": [_compact_node(by_id[nid]) for nid in visited if nid in by_id],
            "edges": traced_edges,
        }

    def _tool_get_blueprint(self, _args: Dict[str, Any]) -> Dict[str, Any]:
        bp_path = self._blueprint_path()
        return {"exists": bp_path.is_file(), "blueprint": load_blueprint(bp_path)}

    def _tool_review_blueprint(self, args: Dict[str, Any]) -> Dict[str, Any]:
        graph = self._analyze(
            raw_path=str(args.get("path", ".")),
            max_depth=0,
            follow_imports=bool(args.get("follow_imports", False)),
        )
        bp_path = self._blueprint_path()
        bp = load_blueprint(bp_path)
        extra = args.get("agent_suggestions")
        suggestions = review_blueprint_against_graph(
            bp,
            graph,
            extra_suggestions=extra if isinstance(extra, list) else None,
        )
        bp["suggestions"] = suggestions
        if bool(args.get("save", True)):
            save_blueprint(bp_path, bp)
        return {"suggestions": suggestions, "blueprint": bp}

    def _tool_verify_blueprint(self, args: Dict[str, Any]) -> Dict[str, Any]:
        graph = self._analyze(
            raw_path=str(args.get("path", ".")),
            max_depth=0,
            follow_imports=bool(args.get("follow_imports", False)),
        )
        bp = load_blueprint(self._blueprint_path())
        return verify_blueprint_against_graph(bp, graph)

    def _call_tool(self, name: str, arguments: Dict[str, Any]) -> Dict[str, Any]:
        dispatch = {
            "blockdive_get_overview": self._tool_get_overview,
            "blockdive_drill_into": self._tool_drill_into,
            "blockdive_search_nodes": self._tool_search_nodes,
            "blockdive_trace_flow": self._tool_trace_flow,
            "blockdive_get_blueprint": self._tool_get_blueprint,
            "blockdive_review_blueprint": self._tool_review_blueprint,
            "blockdive_verify_blueprint": self._tool_verify_blueprint,
        }
        handler = dispatch.get(name)
        if handler is None:
            raise ValueError(f"Unknown tool: {name}")
        return handler(arguments or {})

    def handle_message(self, msg: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        if not isinstance(msg, dict):
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}
        msg_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

        # Notifications carry no id and expect no response
        if method == "notifications/initialized" or (msg_id is None and isinstance(method, str)):
            return None

        if method == "initialize":
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {"tools": {}},
                    "serverInfo": SERVER_INFO,
                },
            }

        if method == "ping":
            return {"jsonrpc": "2.0", "id": msg_id, "result": {}}

        if method == "tools/list":
            return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS_SPEC}}

        if method == "tools/call":
            tool_name = str(params.get("name", ""))
            tool_args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
            try:
                result = self._call_tool(tool_name, tool_args)
                return {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "result": {
                        "content": [{"type": "text", "text": json.dumps(result)}],
                        "isError": False,
                    },
                }
            except Exception as exc:
                return {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "result": {
                        "content": [{"type": "text", "text": json.dumps({"error": str(exc)})}],
                        "isError": True,
                    },
                }

        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }


def serve_stdio(server: BlockDiveMCPServer) -> int:
    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        try:
            msg = json.loads(text)
        except json.JSONDecodeError as exc:
            err = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {exc}"},
            }
            sys.stdout.write(json.dumps(err) + "\n")
            sys.stdout.flush()
            continue
        resp = server.handle_message(msg)
        if resp is not None:
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="BlockDive v0.3 MCP stdio server.")
    parser.add_argument("--root", default=".", help="Workspace root directory (default: cwd).")
    args = parser.parse_args(argv)
    server = BlockDiveMCPServer(root=Path(args.root))
    sys.stderr.write(f"[blockdive-mcp] Serving stdio for root={server.root}\n")
    sys.stderr.flush()
    return serve_stdio(server)


if __name__ == "__main__":
    raise SystemExit(main())
