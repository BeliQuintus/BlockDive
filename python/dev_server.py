#!/usr/bin/env python3
"""BlockDive v0.2 standalone local dev bridge server (pure Python stdlib).

Serves the compiled `webview-ui/dist/` frontend and exposes local JSON API
endpoints for AST analysis, structural Before/After diffs, deterministic patch
application (strictly sandboxed inside `--root`), and `.blockdive.json` layout
persistence.
"""

from __future__ import annotations

import argparse
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
import sys
from typing import Any, Dict, Optional
from urllib.parse import urlparse

_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from ast_analyzer import FlowAnalyzer  # noqa: E402
from cpp_analyzer import CppFlowAnalyzer, is_cpp_target  # noqa: E402
from blueprint_engine import (  # noqa: E402
    BLUEPRINT_FILENAME,
    empty_blueprint,
    load_blueprint,
    normalize_blueprint,
    review_blueprint_against_graph,
    save_blueprint,
    verify_blueprint_against_graph,
)
from graph_diff import FlowGraphDiffer, apply_patch_to_source  # noqa: E402
from telemetry_lenses import (  # noqa: E402
    RULES_FILENAME,
    TRACE_FILENAME,
    apply_runtime_trace,
    collect_git_telemetry,
    evaluate_guardrails,
    export_pr_snapshot_html,
    generate_pr_diff,
    load_rules,
    save_rules,
)


DEFAULT_DIST_DIR = _THIS_DIR.parent / "webview-ui" / "dist"
LAYOUT_FILENAME = ".blockdive.json"


def _is_within_root(target: Path, root: Path) -> bool:
    try:
        target.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False


def _resolve_in_root(raw_path: str, root: Path) -> Path:
    if not raw_path or not isinstance(raw_path, str):
        raise ValueError("Path must be a non-empty string.")
    candidate = Path(raw_path)
    resolved = candidate.resolve() if candidate.is_absolute() else (root / candidate).resolve()
    if not _is_within_root(resolved, root):
        raise PermissionError(f"Path escapes workspace root: {raw_path}")
    return resolved


def _inject_api_base(html_text: str) -> str:
    snippet = '<script>window.__BLOCKDIVE_API_BASE__ = "";</script>'
    if "__BLOCKDIVE_API_BASE__" in html_text:
        return html_text
    if "</head>" in html_text:
        return html_text.replace("</head>", f"{snippet}\n</head>", 1)
    return snippet + "\n" + html_text


class BlockDiveDevHandler(SimpleHTTPRequestHandler):
    """HTTP request handler wired to a workspace root and dist directory."""

    workspace_root: Path = Path.cwd().resolve()
    dist_dir: Path = DEFAULT_DIST_DIR.resolve()

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Keep stdout clean when run in tests; override if needed.
        sys.stderr.write(f"[dev_server] {self.address_string()} - {format % args}\n")

    def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json_body(self) -> Dict[str, Any]:
        length_header = self.headers.get("Content-Length", "0")
        try:
            length = int(length_header)
        except ValueError as exc:
            raise ValueError(f"Invalid Content-Length header: {length_header}") from exc
        if length < 0 or length > 25 * 1024 * 1024:
            raise ValueError("Request body size out of allowed bounds.")
        body = self.rfile.read(length) if length > 0 else b"{}"
        data = json.loads(body.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON request body must be an object.")
        return data

    def _layout_path(self) -> Path:
        return (self.workspace_root / LAYOUT_FILENAME).resolve()

    def _blueprint_path(self) -> Path:
        return (self.workspace_root / BLUEPRINT_FILENAME).resolve()

    def _rules_path(self) -> Path:
        return (self.workspace_root / RULES_FILENAME).resolve()

    def _run_analyzer(self, target: Path, follow_imports: bool = False, max_depth: int = 0) -> Dict[str, Any]:
        if is_cpp_target(target):
            graph = CppFlowAnalyzer(
                root_file=target,
                follow_imports=follow_imports,
                max_depth=max_depth,
                project_root=self.workspace_root,
            ).analyze()
        else:
            graph = FlowAnalyzer(
                root_file=target,
                follow_imports=follow_imports,
                max_depth=max_depth,
                project_root=self.workspace_root,
            ).analyze()
        if self._rules_path().is_file():
            evaluate_guardrails(graph, load_rules(self.workspace_root), repo_root=self.workspace_root)
        trace_p = (self.workspace_root / TRACE_FILENAME).resolve()
        if trace_p.is_file():
            try:
                apply_runtime_trace(graph, json.loads(trace_p.read_text(encoding="utf-8")))
            except Exception:
                pass
        return graph

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        req_path = parsed.path

        if req_path == "/api/health":
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "root": str(self.workspace_root),
                    "distExists": self.dist_dir.is_dir(),
                    "hasIndex": (self.dist_dir / "index.html").is_file(),
                },
            )
            return

        if req_path == "/api/layout":
            layout_file = self._layout_path()
            if not layout_file.is_file():
                self._send_json(HTTPStatus.OK, {"exists": False, "layout": None})
                return
            try:
                layout_data = json.loads(layout_file.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                self._send_json(
                    HTTPStatus.INTERNAL_SERVER_ERROR,
                    {"error": f"Failed to read {LAYOUT_FILENAME}: {exc}"},
                )
                return
            self._send_json(HTTPStatus.OK, {"exists": True, "layout": layout_data})
            return

        if req_path == "/api/blueprint":
            bp_file = self._blueprint_path()
            if not bp_file.is_file():
                self._send_json(HTTPStatus.OK, {"exists": False, "blueprint": empty_blueprint()})
                return
            try:
                bp_data = load_blueprint(bp_file)
            except (OSError, json.JSONDecodeError) as exc:
                self._send_json(
                    HTTPStatus.INTERNAL_SERVER_ERROR,
                    {"error": f"Failed to read {BLUEPRINT_FILENAME}: {exc}"},
                )
                return
            self._send_json(HTTPStatus.OK, {"exists": True, "blueprint": bp_data})
            return

        if req_path == "/api/rules":
            rules_file = self._rules_path()
            self._send_json(
                HTTPStatus.OK,
                {
                    "exists": rules_file.is_file(),
                    "config": load_rules(self.workspace_root, rules_file),
                },
            )
            return

        if req_path.startswith("/api/"):
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown endpoint: {req_path}"})
            return

        self._serve_static(req_path)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        req_path = parsed.path

        try:
            body = self._read_json_body()
        except (ValueError, json.JSONDecodeError) as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if req_path == "/api/analyze":
            self._handle_analyze(body)
            return

        if req_path == "/api/diff":
            self._handle_diff(body)
            return

        if req_path == "/api/apply-patch":
            self._handle_apply_patch(body)
            return

        if req_path == "/api/layout":
            self._handle_save_layout(body)
            return

        if req_path == "/api/blueprint":
            self._handle_save_blueprint(body)
            return

        if req_path == "/api/blueprint/review":
            self._handle_review_blueprint(body)
            return

        if req_path == "/api/blueprint/verify":
            self._handle_verify_blueprint(body)
            return

        if req_path == "/api/rules":
            self._handle_save_rules(body)
            return

        if req_path == "/api/telemetry/git":
            self._handle_git_telemetry(body)
            return

        if req_path == "/api/telemetry/trace":
            self._handle_runtime_trace(body)
            return

        if req_path == "/api/pr-diff":
            self._handle_pr_diff(body)
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown endpoint: {req_path}"})

    def _handle_analyze(self, body: Dict[str, Any]) -> None:
        raw_path = body.get("path", "")
        follow_imports = bool(body.get("followImports", False))
        try:
            max_depth = int(body.get("maxDepth", 0) or 0)
            if max_depth < 0:
                raise ValueError("maxDepth must be >= 0")
            target = _resolve_in_root(str(raw_path), self.workspace_root)
        except PermissionError as exc:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
            return
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if not target.exists():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Target not found: {raw_path}"})
            return

        try:
            graph = self._run_analyzer(
                target=target,
                follow_imports=follow_imports,
                max_depth=max_depth,
            )
        except Exception as exc:  # pragma: no cover - surfaced to caller
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"Analysis failed: {exc}"})
            return

        self._send_json(HTTPStatus.OK, graph)

    def _handle_diff(self, body: Dict[str, Any]) -> None:
        raw_before = body.get("before", "")
        raw_after = body.get("after", "")
        diff_mode = str(body.get("diffMode", "snapshot") or "snapshot")
        if diff_mode not in ("snapshot", "git"):
            diff_mode = "snapshot"
        strict_contracts = bool(body.get("strictContracts", False))
        follow_imports = bool(body.get("followImports", False))

        try:
            before_path = _resolve_in_root(str(raw_before), self.workspace_root)
            after_path = _resolve_in_root(str(raw_after), self.workspace_root)
        except PermissionError as exc:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
            return
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if not before_path.exists():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Before target not found: {raw_before}"})
            return
        if not after_path.exists():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"After target not found: {raw_after}"})
            return

        try:
            differ = FlowGraphDiffer(
                before_file=before_path,
                after_file=after_path,
                before_root=self.workspace_root if before_path.is_dir() else None,
                after_root=self.workspace_root if after_path.is_dir() else None,
                follow_imports=follow_imports,
                diff_mode=diff_mode,
                strict_contracts=strict_contracts,
            )
            graph = differ.diff()
        except Exception as exc:  # pragma: no cover - surfaced to caller
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"Diff failed: {exc}"})
            return

        self._send_json(HTTPStatus.OK, graph)

    def _handle_apply_patch(self, body: Dict[str, Any]) -> None:
        patch = body.get("patch")
        if not isinstance(patch, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Request must include a 'patch' object."})
            return

        raw_target = patch.get("targetFile", "")
        try:
            target = _resolve_in_root(str(raw_target), self.workspace_root)
        except PermissionError as exc:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
            return
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if not target.is_file():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Target file not found: {raw_target}"})
            return

        try:
            original_source = target.read_text(encoding="utf-8")
            updated_source = apply_patch_to_source(original_source, patch)
            target.write_text(updated_source, encoding="utf-8")
        except Exception as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"Failed to apply patch: {exc}"})
            return

        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "targetFile": str(target),
                "changed": original_source != updated_source,
            },
        )

    def _handle_save_layout(self, body: Dict[str, Any]) -> None:
        layout_payload = body.get("layout", body)
        if not isinstance(layout_payload, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Layout payload must be a JSON object."})
            return

        layout_file = self._layout_path()
        try:
            layout_file.write_text(json.dumps(layout_payload, indent=2) + "\n", encoding="utf-8")
        except OSError as exc:
            self._send_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"error": f"Failed to write {LAYOUT_FILENAME}: {exc}"},
            )
            return

        self._send_json(HTTPStatus.OK, {"ok": True, "path": str(layout_file)})

    def _handle_save_blueprint(self, body: Dict[str, Any]) -> None:
        bp_payload = body.get("blueprint", body)
        if not isinstance(bp_payload, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Blueprint payload must be a JSON object."})
            return
        bp_file = self._blueprint_path()
        try:
            saved = save_blueprint(bp_file, bp_payload)
        except OSError as exc:
            self._send_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"error": f"Failed to write {BLUEPRINT_FILENAME}: {exc}"},
            )
            return
        self._send_json(HTTPStatus.OK, {"ok": True, "path": str(bp_file), "blueprint": saved})

    def _handle_review_blueprint(self, body: Dict[str, Any]) -> None:
        bp_file = self._blueprint_path()
        raw_bp = body.get("blueprint")
        try:
            bp = normalize_blueprint(raw_bp) if isinstance(raw_bp, dict) else load_blueprint(bp_file)
        except (OSError, json.JSONDecodeError) as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"Invalid blueprint: {exc}"})
            return

        raw_graph = body.get("graph")
        if isinstance(raw_graph, dict) and isinstance(raw_graph.get("nodes"), list):
            graph = raw_graph
        else:
            raw_path = str(body.get("path", ".") or ".")
            follow_imports = bool(body.get("followImports", False))
            try:
                target = _resolve_in_root(raw_path, self.workspace_root)
            except PermissionError as exc:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
                return
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            if not target.exists():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Target not found: {raw_path}"})
                return
            analyzer = FlowAnalyzer(
                root_file=target,
                follow_imports=follow_imports,
                project_root=self.workspace_root,
            )
            graph = analyzer.analyze()

        extra = body.get("agentSuggestions")
        suggestions = review_blueprint_against_graph(
            bp,
            graph,
            extra_suggestions=extra if isinstance(extra, list) else None,
        )
        bp["suggestions"] = suggestions
        try:
            saved = save_blueprint(bp_file, bp)
        except OSError as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"Failed to save blueprint: {exc}"})
            return
        self._send_json(HTTPStatus.OK, {"suggestions": suggestions, "blueprint": saved})

    def _handle_verify_blueprint(self, body: Dict[str, Any]) -> None:
        bp_file = self._blueprint_path()
        raw_bp = body.get("blueprint")
        try:
            bp = normalize_blueprint(raw_bp) if isinstance(raw_bp, dict) else load_blueprint(bp_file)
        except (OSError, json.JSONDecodeError) as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"Invalid blueprint: {exc}"})
            return

        raw_path = str(body.get("path", ".") or ".")
        follow_imports = bool(body.get("followImports", False))
        try:
            target = _resolve_in_root(raw_path, self.workspace_root)
        except PermissionError as exc:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
            return
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return
        if not target.exists():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Target not found: {raw_path}"})
            return

        try:
            analyzer = FlowAnalyzer(
                root_file=target,
                follow_imports=follow_imports,
                project_root=self.workspace_root,
            )
            actual_graph = analyzer.analyze()
            report = verify_blueprint_against_graph(bp, actual_graph)
        except Exception as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"Verification failed: {exc}"})
            return

        self._send_json(HTTPStatus.OK, report)

    def _handle_save_rules(self, body: Dict[str, Any]) -> None:
        cfg = body.get("config", body)
        if not isinstance(cfg, dict) or not isinstance(cfg.get("rules", []), list):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Rules config must include a 'rules' array."})
            return
        saved_path = save_rules(self.workspace_root, cfg, self._rules_path())
        saved_cfg = load_rules(self.workspace_root, saved_path)
        graph = body.get("graph")
        if isinstance(graph, dict) and isinstance(graph.get("nodes"), list):
            evaluate_guardrails(graph, saved_cfg, repo_root=self.workspace_root)
            self._send_json(HTTPStatus.OK, {"ok": True, "path": str(saved_path), "config": saved_cfg, "graph": graph})
            return
        self._send_json(HTTPStatus.OK, {"ok": True, "path": str(saved_path), "config": saved_cfg})

    def _handle_git_telemetry(self, body: Dict[str, Any]) -> None:
        graph = body.get("graph")
        max_commits = max(1, int(body.get("maxCommits", 200) or 200))
        if not isinstance(graph, dict) or not isinstance(graph.get("nodes"), list):
            raw_path = str(body.get("path", ".") or ".")
            try:
                target = _resolve_in_root(raw_path, self.workspace_root)
                graph = self._run_analyzer(target=target, follow_imports=bool(body.get("followImports", False)))
            except PermissionError as exc:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
                return
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
        collect_git_telemetry(graph, self.workspace_root, max_commits=max_commits)
        self._send_json(HTTPStatus.OK, graph)

    def _handle_runtime_trace(self, body: Dict[str, Any]) -> None:
        graph = body.get("graph")
        trace = body.get("trace")
        if not isinstance(graph, dict) or not isinstance(graph.get("nodes"), list):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Request must include a valid 'graph' object."})
            return
        if not isinstance(trace, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Request must include a 'trace' object."})
            return
        apply_runtime_trace(graph, trace)
        self._send_json(HTTPStatus.OK, graph)

    def _handle_pr_diff(self, body: Dict[str, Any]) -> None:
        base_ref = str(body.get("baseRef") or "HEAD~1")
        head_ref = str(body.get("headRef") or "HEAD")
        target_rel = str(body.get("target") or ".")
        strict_contracts = bool(body.get("strictContracts", False))
        try:
            diff_graph = generate_pr_diff(
                repo_root=self.workspace_root,
                base_ref=base_ref,
                head_ref=head_ref,
                target_rel=target_rel,
                strict_contracts=strict_contracts,
            )
            html_out = body.get("htmlOut")
            if html_out:
                out_p = _resolve_in_root(str(html_out), self.workspace_root)
                export_pr_snapshot_html(diff_graph, out_p)
                diff_graph["prSnapshotHtmlPath"] = str(out_p)
        except PermissionError as exc:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
            return
        except Exception as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"PR diff failed: {exc}"})
            return
        self._send_json(HTTPStatus.OK, diff_graph)

    def _serve_static(self, req_path: str) -> None:
        if not self.dist_dir.is_dir():
            self._send_json(
                HTTPStatus.SERVICE_UNAVAILABLE,
                {"error": f"Frontend dist directory not found: {self.dist_dir}"},
            )
            return

        clean = req_path.lstrip("/") or "index.html"
        target = (self.dist_dir / clean).resolve()
        if not _is_within_root(target, self.dist_dir):
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Forbidden path."})
            return

        if target.is_dir():
            target = target / "index.html"

        if not target.is_file():
            fallback = self.dist_dir / "index.html"
            if fallback.is_file() and not clean.startswith("assets/"):
                target = fallback
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Asset not found: {req_path}"})
                return

        if target.name == "index.html":
            html_text = _inject_api_base(target.read_text(encoding="utf-8"))
            raw = html_text.encode("utf-8")
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)
            return

        mime_type, _ = mimetypes.guess_type(str(target))
        content = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", mime_type or "application/octet-stream")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)


def create_server(
    host: str = "127.0.0.1",
    port: int = 8765,
    root: Optional[Path] = None,
    dist_dir: Optional[Path] = None,
) -> ThreadingHTTPServer:
    resolved_root = (root or Path.cwd()).resolve()
    resolved_dist = (dist_dir or DEFAULT_DIST_DIR).resolve()

    class BoundHandler(BlockDiveDevHandler):
        workspace_root = resolved_root
        dist_dir = resolved_dist

    return ThreadingHTTPServer((host, port), BoundHandler)


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="BlockDive v0.2 standalone local dev bridge server.")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1).")
    parser.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765).")
    parser.add_argument("--root", default=".", help="Workspace root directory (default: cwd).")
    parser.add_argument(
        "--dist",
        default=str(DEFAULT_DIST_DIR),
        help="Path to compiled webview-ui/dist directory.",
    )
    args = parser.parse_args(argv)

    server = create_server(
        host=args.host,
        port=args.port,
        root=Path(args.root),
        dist_dir=Path(args.dist),
    )
    bound_host, bound_port = server.server_address[:2]
    print(f"BlockDive dev server running at http://{bound_host}:{bound_port} (root={Path(args.root).resolve()})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down dev server.")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
