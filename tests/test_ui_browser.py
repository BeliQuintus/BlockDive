"""Headless Microsoft Edge CDP UI verification for Code Flow Explorer previews."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

PROJECT_ROOT = Path(__file__).resolve().parent.parent
BUILD_SCRIPT = PROJECT_ROOT / "scripts" / "build_vsix.py"
PREVIEWS_DIR = PROJECT_ROOT / "previews"

EDGE_CANDIDATES = [
    Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
    Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
]

PREVIEW_FILES = [
    "preview_pid.html",
    "preview_autograd.html",
    "preview_etl.html",
    "preview_deep.html",
]


def find_edge_executable() -> Optional[Path]:
    for candidate in EDGE_CANDIDATES:
        if candidate.is_file():
            return candidate
    found = shutil.which("msedge")
    return Path(found) if found else None


def find_uv_executable() -> Optional[str]:
    found = shutil.which("uv")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / ("uv.exe" if os.name == "nt" else "uv")
    if candidate.exists():
        return str(candidate)
    return None


class CDPWebSocketClient:
    """Minimal pure-stdlib RFC 6455 WebSocket client for Chrome DevTools Protocol."""

    def __init__(self, ws_url: str, timeout: float = 15.0) -> None:
        parsed = urllib.parse.urlparse(ws_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 80
        path = parsed.path or "/"
        if parsed.query:
            path += "?" + parsed.query

        self._sock = socket.create_connection((host, port), timeout=timeout)
        self._sock.settimeout(timeout)
        self._buf = bytearray()
        self._next_id = 1
        self.console_errors: List[Dict[str, Any]] = []
        self.page_exceptions: List[Dict[str, Any]] = []

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self._sock.sendall(req.encode("ascii"))

        while b"\r\n\r\n" not in self._buf:
            chunk = self._sock.recv(4096)
            if not chunk:
                raise ConnectionError("WebSocket handshake closed prematurely")
            self._buf.extend(chunk)

        header_end = self._buf.index(b"\r\n\r\n") + 4
        header_bytes = bytes(self._buf[:header_end])
        del self._buf[:header_end]

        header_text = header_bytes.decode("latin1")
        if "101" not in header_text.splitlines()[0]:
            raise ConnectionError(f"WebSocket upgrade failed: {header_text}")

        expected_accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        if expected_accept not in header_text:
            raise ConnectionError("Invalid Sec-WebSocket-Accept header")

    def close(self) -> None:
        try:
            self._send_frame(0x8, b"")
        except OSError:
            pass
        try:
            self._sock.close()
        except OSError:
            pass

    def _read_exact(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = self._sock.recv(max(4096, n - len(self._buf)))
            if not chunk:
                raise ConnectionError("WebSocket connection closed while reading")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        header = bytearray([0x80 | (opcode & 0x0F)])
        length = len(payload)
        mask_key = os.urandom(4)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask_key)
        masked = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
        self._sock.sendall(bytes(header) + masked)

    def _recv_message(self) -> str:
        fragments: List[bytes] = []
        while True:
            b1, b2 = self._read_exact(2)
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                (length,) = struct.unpack("!H", self._read_exact(2))
            elif length == 127:
                (length,) = struct.unpack("!Q", self._read_exact(8))
            mask_key = self._read_exact(4) if masked else b""
            payload = self._read_exact(length)
            if masked:
                payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))

            if opcode == 0x8:  # Close
                raise ConnectionError("WebSocket closed by Edge")
            if opcode == 0x9:  # Ping
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:  # Pong
                continue
            if opcode in (0x1, 0x2, 0x0):
                fragments.append(payload)
                if fin:
                    return b"".join(fragments).decode("utf-8")

    def _record_event(self, msg: Dict[str, Any]) -> None:
        method = msg.get("method")
        params = msg.get("params", {})
        if method == "Runtime.consoleAPICalled":
            if params.get("type") == "error":
                self.console_errors.append(params)
        elif method == "Runtime.exceptionThrown":
            self.page_exceptions.append(params)

    def call(self, method: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        req_id = self._next_id
        self._next_id += 1
        payload = json.dumps({"id": req_id, "method": method, "params": params or {}})
        self._send_frame(0x1, payload.encode("utf-8"))

        while True:
            raw = self._recv_message()
            msg = json.loads(raw)
            if "id" in msg and msg["id"] == req_id:
                if "error" in msg:
                    raise RuntimeError(f"CDP error on {method}: {msg['error']}")
                return msg.get("result", {})
            self._record_event(msg)

    def evaluate(self, expression: str) -> Any:
        res = self.call(
            "Runtime.evaluate",
            {
                "expression": expression,
                "returnByValue": True,
                "awaitPromise": True,
            },
        )
        if "exceptionDetails" in res:
            raise AssertionError(f"JS exception during evaluate: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")

    def reset_errors(self) -> None:
        self.console_errors.clear()
        self.page_exceptions.clear()


class HeadlessEdgeSession:
    """Manages a headless msedge.exe instance and its CDP page connection."""

    def __init__(self, edge_path: Path) -> None:
        self.edge_path = edge_path
        self.user_data_dir = tempfile.TemporaryDirectory(prefix="cfe_edge_")
        self.proc: Optional[subprocess.Popen[str]] = None
        self.cdp: Optional[CDPWebSocketClient] = None

    def start(self) -> CDPWebSocketClient:
        cmd = [
            str(self.edge_path),
            "--headless=new",
            "--disable-gpu",
            "--remote-debugging-port=0",
            "--remote-allow-origins=*",
            "--no-first-run",
            "--no-default-browser-check",
            f"--user-data-dir={self.user_data_dir.name}",
            "about:blank",
        ]
        self.proc = subprocess.Popen(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        try:
            port_file = Path(self.user_data_dir.name) / "DevToolsActivePort"
            port = None
            deadline = time.monotonic() + 15.0
            while time.monotonic() < deadline:
                if port_file.is_file():
                    lines = port_file.read_text(encoding="utf-8", errors="ignore").splitlines()
                    if lines and lines[0].strip().isdigit():
                        port = int(lines[0].strip())
                        break
                time.sleep(0.05)

            if port is None:
                raise TimeoutError("Timed out waiting for Edge DevToolsActivePort")

            ws_url = None
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            while time.monotonic() < deadline:
                try:
                    with opener.open(f"http://127.0.0.1:{port}/json/list", timeout=2) as resp:
                        targets = json.loads(resp.read().decode("utf-8"))
                    page_targets = [t for t in targets if t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
                    if page_targets:
                        ws_url = page_targets[0]["webSocketDebuggerUrl"]
                        break
                except Exception:
                    time.sleep(0.05)

            if not ws_url:
                raise TimeoutError("Could not obtain Edge page WebSocket debugger URL")

            self.cdp = CDPWebSocketClient(ws_url)
            self.cdp.call("Runtime.enable")
            self.cdp.call("Page.enable")
            return self.cdp
        except Exception:
            self.close()
            raise

    def close(self) -> None:
        if self.cdp is not None:
            try:
                self.cdp.close()
            finally:
                self.cdp = None
        if self.proc is not None:
            try:
                if self.proc.poll() is None:
                    self.proc.terminate()
                    try:
                        self.proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        self.proc.kill()
                        self.proc.wait(timeout=5)
            finally:
                self.proc = None
        try:
            self.user_data_dir.cleanup()
        except OSError:
            pass


class TestUiBrowser(unittest.TestCase):
    """Verify rendered preview HTMLs in headless Microsoft Edge via CDP."""

    edge_path: Optional[Path] = None
    session: Optional[HeadlessEdgeSession] = None
    cdp: Optional[CDPWebSocketClient] = None

    @classmethod
    def setUpClass(cls) -> None:
        cls.edge_path = find_edge_executable()
        if cls.edge_path is None:
            raise unittest.SkipTest("Microsoft Edge not installed; skipping browser UI tests")

        # Ensure standalone previews exist
        required_previews = list(PREVIEW_FILES) + ["preview_agent_diff.html"]
        missing = [f for f in required_previews if not (PREVIEWS_DIR / f).is_file()]
        if missing:
            uv_exe = find_uv_executable()
            cmd = (
                [uv_exe, "run", "--no-project", "--offline", "python", str(BUILD_SCRIPT), "--previews"]
                if uv_exe
                else [sys.executable, str(BUILD_SCRIPT), "--previews"]
            )
            proc = subprocess.run(
                cmd,
                cwd=str(PROJECT_ROOT),
                capture_output=True,
                text=True,
                timeout=60,
            )
            if proc.returncode != 0:
                raise RuntimeError(f"Failed generating previews: {proc.stderr}")

        cls.session = HeadlessEdgeSession(cls.edge_path)
        try:
            cls.cdp = cls.session.start()
        except Exception:
            cls.session.close()
            cls.session = None
            raise

    @classmethod
    def tearDownClass(cls) -> None:
        if cls.session is not None:
            cls.session.close()

    def _open_preview(self, filename: str) -> None:
        assert self.cdp is not None
        self.cdp.reset_errors()
        file_uri = (PREVIEWS_DIR / filename).resolve().as_uri()
        self.cdp.call("Page.navigate", {"url": file_uri})

        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            ready = self.cdp.evaluate(
                """(() => {
                    const svg = document.querySelector('#flow-svg');
                    if (!svg) return false;
                    const nodes = svg.querySelectorAll('g[data-node-id], g[data-id], g.flow-node, g.node-group');
                    return document.readyState === 'complete' && nodes.length > 0;
                })()"""
            )
            if ready:
                return
            time.sleep(0.05)
        self.fail(f"Preview {filename} did not render SVG nodes within timeout")

    def _assert_zero_runtime_errors(self, context: str) -> None:
        assert self.cdp is not None
        self.assertEqual(
            self.cdp.console_errors,
            [],
            f"Console errors during {context}: {self.cdp.console_errors}",
        )
        self.assertEqual(
            self.cdp.page_exceptions,
            [],
            f"Uncaught exceptions during {context}: {self.cdp.page_exceptions}",
        )

    def test_all_previews_render_svg_and_left_to_right_columns(self) -> None:
        assert self.cdp is not None
        for fname in PREVIEW_FILES:
            with self.subTest(preview=fname):
                self._open_preview(fname)
                stats = self.cdp.evaluate(
                    """(() => {
                        const svg = document.querySelector('#flow-svg');
                        const rect = svg.getBoundingClientRect();
                        const nodes = Array.from(svg.querySelectorAll('g[data-node-id], g[data-id], g.flow-node, g.node-group'));
                        const edges = Array.from(svg.querySelectorAll('g.flow-edge path.edge-line, g[data-edge-id] path.edge-line, path[data-edge-id], path.flow-edge, path.edge-path'));

                        const graph = window.__INITIAL_FLOW_GRAPH__;
                        const byId = {};
                        function walk(list) {
                            for (const n of list || []) {
                                byId[n.id] = n;
                                walk(n.children);
                            }
                        }
                        walk(graph ? graph.nodes : []);

                        const xs = { left: [], middle: [], right: [] };
                        for (const g of nodes) {
                            const id = g.getAttribute('data-node-id') || g.getAttribute('data-id') || '';
                            const kind = g.getAttribute('data-kind') || (byId[id] && byId[id].kind) || '';
                            const box = g.getBoundingClientRect();
                            if (box.width <= 0 || box.height <= 0) continue;
                            if (kind === 'library' || kind === 'ext_input') xs.left.push(box.left);
                            else if (kind === 'ext_output') xs.right.push(box.left);
                            else if (kind) xs.middle.push(box.left);
                        }
                        return {
                            svgWidth: rect.width,
                            svgHeight: rect.height,
                            nodeCount: nodes.length,
                            edgeCount: edges.length,
                            xs,
                        };
                    })()"""
                )
                self.assertGreater(stats["svgWidth"], 100)
                self.assertGreater(stats["svgHeight"], 100)
                self.assertGreater(stats["nodeCount"], 0, f"No SVG node <g> elements in {fname}")
                self.assertGreater(stats["edgeCount"], 0, f"No SVG edge <path> elements in {fname}")

                xs = stats["xs"]
                if xs["left"] and xs["middle"]:
                    self.assertLess(
                        max(xs["left"]),
                        max(xs["middle"]),
                        f"Left boundary nodes should sit left of middle columns in {fname}: {xs}",
                    )
                if xs["middle"] and xs["right"]:
                    self.assertLess(
                        min(xs["middle"]),
                        min(xs["right"]),
                        f"Middle columns should sit left of right boundary nodes in {fname}: {xs}",
                    )
                self._assert_zero_runtime_errors(fname)

    def test_detail_slider_controls_depth_and_visible_nodes(self) -> None:
        assert self.cdp is not None
        self._open_preview("preview_deep.html")

        res = self.cdp.evaluate(
            """(() => {
                const slider = document.querySelector('#detail-slider');
                if (!slider) return { found: false };
                const countVisible = () =>
                    document.querySelectorAll('#flow-svg g[data-node-id], #flow-svg g[data-id], #flow-svg g.flow-node, #flow-svg g.node-group').length;

                const minVal = slider.min || '1';
                const maxVal = slider.max || '4';

                slider.value = minVal;
                slider.dispatchEvent(new Event('input', { bubbles: true }));
                slider.dispatchEvent(new Event('change', { bubbles: true }));
                const atMin = countVisible();

                slider.value = maxVal;
                slider.dispatchEvent(new Event('input', { bubbles: true }));
                slider.dispatchEvent(new Event('change', { bubbles: true }));
                const atMax = countVisible();

                return { found: true, min: Number(minVal), max: Number(maxVal), atMin, atMax };
            })()"""
        )
        self.assertTrue(res["found"], "#detail-slider not found")
        self.assertGreaterEqual(res["max"], 6, f"Expected adaptive slider max >= 6 on deep_nested: {res}")
        self.assertGreater(res["atMax"], res["atMin"], f"Slider did not expand nodes: {res}")
        self._assert_zero_runtime_errors("detail_slider")

    def test_wire_filters_toggle_matching_edges(self) -> None:
        assert self.cdp is not None
        self._open_preview("preview_etl.html")

        res = self.cdp.evaluate(
            """(() => {
                const countEdges = () => Array.from(
                    document.querySelectorAll('#flow-svg g.flow-edge path.edge-line, #flow-svg g[data-edge-id] path.edge-line, #flow-svg path[data-edge-id], #flow-svg path.flow-edge, #flow-svg path.edge-path')
                ).filter(p => {
                    const cs = getComputedStyle(p);
                    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || '1') > 0;
                }).length;

                const controls = Array.from(
                    document.querySelectorAll('input[type="checkbox"][data-wire-filter], input[type="checkbox"][data-filter], button[data-wire-filter], button[data-filter], .wire-filter input[type="checkbox"], .filter-toggle')
                );
                const before = countEdges();
                const changes = [];
                for (const ctrl of controls) {
                    ctrl.click();
                    const afterOff = countEdges();
                    ctrl.click();
                    const afterOn = countEdges();
                    changes.push({ label: ctrl.getAttribute('data-wire-filter') || ctrl.getAttribute('data-filter') || ctrl.id || ctrl.textContent.trim(), before, afterOff, afterOn });
                }
                return { controlCount: controls.length, before, changes };
            })()"""
        )
        self.assertGreater(res["controlCount"], 0, "Expected wire filter controls in toolbar")
        self.assertTrue(
            any(c["afterOff"] < c["before"] and c["afterOn"] >= c["afterOff"] for c in res["changes"]),
            f"Toggling wire filters did not hide/show edges: {res}",
        )
        self._assert_zero_runtime_errors("wire_filters")

    def test_expand_collapse_and_solo_breadcrumbs(self) -> None:
        assert self.cdp is not None
        self._open_preview("preview_pid.html")

        # 1. Expand/Collapse toggle [+] / [-]
        toggle_res = self.cdp.evaluate(
            """(() => {
                const countNodes = () =>
                    document.querySelectorAll('#flow-svg g[data-node-id], #flow-svg g[data-id], #flow-svg g.flow-node, #flow-svg g.node-group').length;
                const toggle = Array.from(document.querySelectorAll('#flow-svg [data-action="toggle-expand"], #flow-svg .toggle-btn, #flow-svg .expand-btn, #flow-svg g text'))
                    .find(el => {
                        const txt = (el.textContent || '').trim();
                        return el.hasAttribute('data-action') || el.classList.contains('toggle-btn') || el.classList.contains('expand-btn') || txt === '[+]' || txt === '[-]' || txt === '+' || txt === '-';
                    });
                if (!toggle) return { found: false };
                const before = countNodes();
                toggle.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                const afterFirst = countNodes();
                // Re-query toggle after re-render
                const toggle2 = Array.from(document.querySelectorAll('#flow-svg [data-action="toggle-expand"], #flow-svg .toggle-btn, #flow-svg .expand-btn, #flow-svg g text'))
                    .find(el => {
                        const txt = (el.textContent || '').trim();
                        return el.hasAttribute('data-action') || el.classList.contains('toggle-btn') || el.classList.contains('expand-btn') || txt === '[+]' || txt === '[-]' || txt === '+' || txt === '-';
                    });
                if (toggle2) {
                    toggle2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                }
                const afterSecond = countNodes();
                return { found: true, before, afterFirst, afterSecond };
            })()"""
        )
        self.assertTrue(toggle_res["found"], "Expand/collapse [+] / [-] toggle not found")
        self.assertNotEqual(
            toggle_res["before"],
            toggle_res["afterFirst"],
            f"Clicking expand/collapse did not change visible nodes: {toggle_res}",
        )

        # 2. Double-click container -> solo focus mode + #breadcrumbs -> click Root
        solo_res = self.cdp.evaluate(
            """(() => {
                const container = Array.from(document.querySelectorAll('#flow-svg g[data-node-id], #flow-svg g[data-id], #flow-svg g.flow-node, #flow-svg g.node-group'))
                    .find(g => {
                        const k = g.getAttribute('data-kind') || '';
                        return k === 'class' || k === 'module' || g.classList.contains('container-node');
                    });
                if (!container) return { foundContainer: false };

                container.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
                const crumbsInSolo = Array.from(document.querySelectorAll('#breadcrumbs button, #breadcrumbs a, #breadcrumbs .breadcrumb-item, #breadcrumbs [data-node-id]'));
                const soloTexts = crumbsInSolo.map(c => c.textContent.trim()).filter(Boolean);

                const rootCrumb = crumbsInSolo.find(c => /root/i.test(c.textContent || '')) || crumbsInSolo[0];
                if (rootCrumb) rootCrumb.click();

                const crumbsAfterRoot = Array.from(document.querySelectorAll('#breadcrumbs button, #breadcrumbs a, #breadcrumbs .breadcrumb-item, #breadcrumbs [data-node-id]'));
                const afterTexts = crumbsAfterRoot.map(c => c.textContent.trim()).filter(Boolean);

                return {
                    foundContainer: true,
                    soloCrumbCount: soloTexts.length,
                    soloTexts,
                    afterRootCount: afterTexts.length,
                    afterTexts,
                };
            })()"""
        )
        self.assertTrue(solo_res["foundContainer"], "No container node found for solo double-click")
        self.assertGreater(
            solo_res["soloCrumbCount"],
            1,
            f"Expected > 1 clickable breadcrumb in solo mode: {solo_res}",
        )
        self.assertLess(
            solo_res["afterRootCount"],
            solo_res["soloCrumbCount"],
            f"Clicking Root did not exit solo mode: {solo_res}",
        )
        self._assert_zero_runtime_errors("expand_collapse_and_solo")

    def test_select_block_chevrons_inspector_and_jump_to_code(self) -> None:
        assert self.cdp is not None
        self._open_preview("preview_pid.html")

        res = self.cdp.evaluate(
            r"""(() => {
                window.__CODE_FLOW_POSTED_MESSAGES__ = [];
                // Prefer selecting a method or function node (e.g. __call__)
                const target = Array.from(document.querySelectorAll('#flow-svg g[data-node-id], #flow-svg g[data-id], #flow-svg g.flow-node, #flow-svg g.node-group'))
                    .find(g => {
                        const k = g.getAttribute('data-kind') || '';
                        const txt = g.textContent || '';
                        return (k === 'method' || k === 'function') && txt.includes('__call__');
                    }) || Array.from(document.querySelectorAll('#flow-svg g[data-node-id], #flow-svg g[data-id], #flow-svg g.flow-node, #flow-svg g.node-group'))
                    .find(g => ['method', 'function', 'class'].includes(g.getAttribute('data-kind') || ''));

                if (!target) return { foundTarget: false };
                target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

                const inspector = document.querySelector('#inspector-card');
                const inspectorRect = inspector ? inspector.getBoundingClientRect() : null;
                const inspectorStyle = inspector ? getComputedStyle(inspector) : null;
                const inspectorText = inspector ? inspector.textContent : '';

                const chevrons = Array.from(
                    document.querySelectorAll('#flow-svg g.flow-edge.is-highlighted .edge-chevrons')
                );
                const visibleChevrons = chevrons.filter(el => parseFloat(getComputedStyle(el).opacity || '0') > 0);

                const jumpBtn = inspector
                    ? Array.from(inspector.querySelectorAll('button')).find(b => /jump/i.test(b.textContent || '') || b.getAttribute('data-action') === 'jumpToSource')
                    : null;
                if (jumpBtn) jumpBtn.click();

                return {
                    foundTarget: true,
                    inspectorFound: Boolean(inspector),
                    inspectorVisible: Boolean(
                        inspector &&
                        inspectorStyle.display !== 'none' &&
                        inspectorStyle.visibility !== 'hidden' &&
                        inspectorRect &&
                        inspectorRect.width > 0 &&
                        inspectorRect.height > 0
                    ),
                    hasSelfState: /self\./.test(inspectorText),
                    hasIO: /(input|output|return|float|int|any)/i.test(inspectorText),
                    chevronCount: chevrons.length,
                    visibleChevronCount: visibleChevrons.length,
                    jumpBtnFound: Boolean(jumpBtn),
                    postedMessages: window.__CODE_FLOW_POSTED_MESSAGES__,
                };
            })()"""
        )
        self.assertTrue(res["foundTarget"], "Could not find selectable method/function node in PID preview")
        self.assertTrue(res["inspectorFound"], "#inspector-card not found")
        self.assertTrue(res["inspectorVisible"], f"#inspector-card not visible: {res}")
        self.assertTrue(res["hasSelfState"], "Expected self.* state details in PID #inspector-card")
        self.assertTrue(res["hasIO"], "Expected typed I/O details in #inspector-card")
        self.assertGreater(res["chevronCount"], 0, "Expected highlighted animated chevron edges on block selection")
        self.assertGreater(
            res["visibleChevronCount"],
            0,
            "Expected highlighted animated chevron opacity > 0 after node selection",
        )
        self.assertTrue(res["jumpBtnFound"], "Expected Jump to Code button in #inspector-card")
        jump_msgs = [m for m in res["postedMessages"] if m.get("type") == "jumpToSource"]
        self.assertGreaterEqual(len(jump_msgs), 1, f"Expected jumpToSource message: {res['postedMessages']}")
        self.assertIsInstance(jump_msgs[0].get("line"), int)
        self.assertGreaterEqual(jump_msgs[0]["line"], 1)
        self._assert_zero_runtime_errors("inspector_and_chevrons")

    def test_visual_sandbox_drag_resize_hide_annotations_and_inspector(self) -> None:
        assert self.cdp is not None
        self._open_preview("preview_pid.html")

        res = self.cdp.evaluate(
            r"""(() => {
                // 1. Drag a leaf node and verify its transform + connected edge path update live, then Reset Layout
                const node = document.querySelector('#flow-svg g.flow-node');
                if (!node) return { ok: false, reason: 'no leaf node' };
                const nodeId = node.getAttribute('data-node-id');
                const origTransform = node.getAttribute('transform');
                const edgePathEl = Array.from(document.querySelectorAll('#flow-svg g.flow-edge')).find(
                    e => e.getAttribute('data-source') === nodeId || e.getAttribute('data-target') === nodeId
                );
                const origEdgeD = edgePathEl ? edgePathEl.querySelector('.edge-line').getAttribute('d') : '';

                const box = node.getBoundingClientRect();
                const sx = box.left + 24;
                const sy = box.top + 20;
                node.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: sx, clientY: sy, bubbles: true }));
                window.dispatchEvent(new MouseEvent('mousemove', { button: 0, clientX: sx + 96, clientY: sy + 48, bubbles: true }));
                window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: sx + 96, clientY: sy + 48, bubbles: true }));

                const movedNode = document.querySelector(`#flow-svg g[data-node-id="${CSS.escape(nodeId)}"]`);
                const movedTransform = movedNode ? movedNode.getAttribute('transform') : '';
                const movedEdgeEl = Array.from(document.querySelectorAll('#flow-svg g.flow-edge')).find(
                    e => e.getAttribute('data-source') === nodeId || e.getAttribute('data-target') === nodeId
                );
                const movedEdgeD = movedEdgeEl ? movedEdgeEl.querySelector('.edge-line').getAttribute('d') : '';

                document.querySelector('#btn-reset-layout').click();
                const resetNode = document.querySelector(`#flow-svg g[data-node-id="${CSS.escape(nodeId)}"]`);
                const resetTransform = resetNode ? resetNode.getAttribute('transform') : '';

                // 2. Resize a node via corner handle
                const targetForResize = document.querySelector(`#flow-svg g[data-node-id="${CSS.escape(nodeId)}"]`);
                const cardBefore = targetForResize.querySelector('.flow-node-card');
                const origW = Number(cardBefore.getAttribute('width'));
                const origH = Number(cardBefore.getAttribute('height'));
                const grip = targetForResize.querySelector('[data-action="resize-node"]');
                const gBox = grip.getBoundingClientRect();
                grip.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: gBox.left + 4, clientY: gBox.top + 4, bubbles: true }));
                window.dispatchEvent(new MouseEvent('mousemove', { button: 0, clientX: gBox.left + 84, clientY: gBox.top + 44, bubbles: true }));
                window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: gBox.left + 84, clientY: gBox.top + 44, bubbles: true }));

                const cardAfter = document.querySelector(`#flow-svg g[data-node-id="${CSS.escape(nodeId)}"] .flow-node-card`);
                const newW = Number(cardAfter.getAttribute('width'));
                const newH = Number(cardAfter.getAttribute('height'));

                // 3. Hide block & Show All restore
                const countNodes = () => document.querySelectorAll('#flow-svg g[data-node-id]').length;
                const beforeHide = countNodes();
                const hideBtn = document.querySelector(`#flow-svg g[data-node-id="${CSS.escape(nodeId)}"] [data-action="hide-node"]`);
                hideBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                const afterHide = countNodes();
                const hiddenPillVisible = !document.querySelector('#btn-hidden-pill').classList.contains('is-hidden');
                document.querySelector('#btn-show-all-hidden').click();
                const afterRestore = countNodes();

                // 4. Custom Group Box & Sticky Note + Draggable Inspector Card
                document.querySelector('#btn-add-group').click();
                document.querySelector('#btn-add-note').click();
                const groupCount = document.querySelectorAll('#layer-annotations g.flow-user-group').length;
                const noteCount = document.querySelectorAll('#layer-annotations g.flow-user-note').length;

                // Open inspector and drag header
                const anyNode = document.querySelector('#flow-svg g.flow-node');
                anyNode.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
                window.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }));
                anyNode.dispatchEvent(new MouseEvent('click', { button: 0, bubbles: true }));
                const insp = document.querySelector('#inspector-card');
                const inspBefore = insp.getBoundingClientRect();
                const hdr = document.querySelector('#inspector-header');
                hdr.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: inspBefore.left + 40, clientY: inspBefore.top + 14, bubbles: true }));
                window.dispatchEvent(new MouseEvent('mousemove', { button: 0, clientX: inspBefore.left - 110, clientY: inspBefore.top + 55, bubbles: true }));
                window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: inspBefore.left - 110, clientY: inspBefore.top + 55, bubbles: true }));
                const inspAfter = insp.getBoundingClientRect();

                return {
                    ok: true,
                    origTransform,
                    movedTransform,
                    resetTransform,
                    edgeChanged: origEdgeD !== movedEdgeD,
                    origW,
                    newW,
                    origH,
                    newH,
                    beforeHide,
                    afterHide,
                    hiddenPillVisible,
                    afterRestore,
                    groupCount,
                    noteCount,
                    inspMoved: Math.abs(inspAfter.left - inspBefore.left) > 30
                };
            })()"""
        )
        self.assertTrue(res.get("ok"), f"Sandbox test setup failed: {res}")
        self.assertNotEqual(res["origTransform"], res["movedTransform"], "Dragging node did not move transform")
        self.assertEqual(res["origTransform"], res["resetTransform"], "Reset Layout did not restore original transform")
        self.assertTrue(res["edgeChanged"], "Connected wire did not live-reroute during node drag")
        self.assertGreater(res["newW"], res["origW"], f"Corner resize did not widen box: {res}")
        self.assertGreater(res["newH"], res["origH"], f"Corner resize did not heighten box: {res}")
        self.assertLess(res["afterHide"], res["beforeHide"], "Hiding block did not reduce visible nodes")
        self.assertTrue(res["hiddenPillVisible"], "#btn-hidden-pill did not appear after hiding block")
        self.assertEqual(res["afterRestore"], res["beforeHide"], "Show All did not restore hidden block")
        self.assertEqual(res["groupCount"], 1, "Expected 1 custom Group Box")
        self.assertEqual(res["noteCount"], 1, "Expected 1 custom Sticky Note")
        self.assertTrue(res["inspMoved"], "Dragging #inspector-header did not move #inspector-card")
        self._assert_zero_runtime_errors("visual_sandbox")

    def test_agent_diff_ghost_boxes_restore_and_confirm_delete(self) -> None:
        assert self.cdp is not None
        self._open_preview("preview_agent_diff.html")

        res = self.cdp.evaluate(
            r"""(() => {
                window.__CODE_FLOW_POSTED_MESSAGES__ = [];
                const countGhosts = () => document.querySelectorAll('#flow-svg g.diff-deleted').length;
                const addedCount = document.querySelectorAll('#flow-svg g.diff-added').length;
                const modCount = document.querySelectorAll('#flow-svg g.diff-modified').length;
                const delEdges = document.querySelectorAll('#flow-svg g.edge-diff-deleted').length;
                const initialGhosts = countGhosts();

                // Click "-N Deleted" toolbar pill to jump to & select first Deleted Ghost Box
                const cycleBtn = document.querySelector('#btn-cycle-deleted');
                if (cycleBtn) cycleBtn.click();

                const diffWrap = document.querySelector('#insp-diff-wrap');
                const diffVisible = diffWrap && !diffWrap.classList.contains('is-hidden');
                const delDiffLines = document.querySelectorAll('#insp-diff-code .cfe-diff-line.is-del').length;

                // Click "Restore Deleted Code" and verify postMessage payload
                const restoreBtn = document.querySelector('#insp-btn-restore');
                const restoreVisible = restoreBtn && !restoreBtn.classList.contains('is-hidden');
                if (restoreVisible) restoreBtn.click();

                // Click "Confirm Delete" and verify Ghost Box is dismissed cleanly
                const confirmBtn = document.querySelector('#insp-btn-confirm-diff');
                if (confirmBtn) confirmBtn.click();
                const afterConfirmGhosts = countGhosts();

                return {
                    initialGhosts,
                    addedCount,
                    modCount,
                    delEdges,
                    diffVisible,
                    delDiffLines,
                    restoreVisible,
                    afterConfirmGhosts,
                    postedMessages: window.__CODE_FLOW_POSTED_MESSAGES__
                };
            })()"""
        )
        self.assertGreaterEqual(res["initialGhosts"], 2, f"Expected >= 2 Deleted Ghost Boxes in agent diff: {res}")
        self.assertGreaterEqual(res["addedCount"], 1, f"Expected Added blocks in agent diff: {res}")
        self.assertGreaterEqual(res["modCount"], 1, f"Expected Modified blocks in agent diff: {res}")
        self.assertGreaterEqual(res["delEdges"], 1, f"Expected red dashed deleted ghost edges: {res}")
        self.assertTrue(res["diffVisible"], "Expected #insp-diff-wrap visible when Deleted Ghost Box selected")
        self.assertGreater(res["delDiffLines"], 0, "Expected removed '-' code lines in unified diff viewer")
        self.assertTrue(res["restoreVisible"], "Expected 'Restore Deleted Code' button on Deleted Ghost Box")

        restore_msgs = [
            m for m in res["postedMessages"]
            if m.get("type") == "applyDiffAction" and m.get("action") == "restoreDeleted"
        ]
        self.assertEqual(len(restore_msgs), 1, f"Expected restoreDeleted message: {res['postedMessages']}")
        self.assertEqual(restore_msgs[0]["patch"]["action"], "insert")
        self.assertTrue(restore_msgs[0]["patch"]["text"].strip().startswith("def "))

        self.assertLess(
            res["afterConfirmGhosts"],
            res["initialGhosts"],
            f"Confirm Delete did not dismiss Deleted Ghost Box: {res}",
        )
        self._assert_zero_runtime_errors("agent_diff_ghost_boxes")

    def _open_html_path(self, html_path: Path) -> None:
        assert self.cdp is not None
        self.cdp.reset_errors()
        file_uri = html_path.resolve().as_uri()
        self.cdp.call("Page.navigate", {"url": file_uri})

        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            ready = self.cdp.evaluate(
                """(() => {
                    const svg = document.querySelector('#flow-svg');
                    if (!svg) return false;
                    const nodes = svg.querySelectorAll('g[data-node-id], g[data-id], g.flow-node, g.node-group');
                    return document.readyState === 'complete' && nodes.length > 0;
                })()"""
            )
            if ready:
                time.sleep(0.15)
                return
            time.sleep(0.05)
        raise TimeoutError(f"Timed out waiting for SVG render on {html_path}")

    def test_folder_containers_and_strict_breaking_contract_toggle(self) -> None:
        assert self.cdp is not None
        py_dir = str(PROJECT_ROOT / "python")
        scripts_dir = str(PROJECT_ROOT / "scripts")
        if py_dir not in sys.path:
            sys.path.insert(0, py_dir)
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)

        from graph_diff import FlowGraphDiffer
        from build_vsix import render_standalone_preview

        html_tpl = (PROJECT_ROOT / "media" / "webview.html").read_text(encoding="utf-8")
        css_text = (PROJECT_ROOT / "media" / "webview.css").read_text(encoding="utf-8")
        js_text = (PROJECT_ROOT / "media" / "webview.js").read_text(encoding="utf-8")

        with tempfile.TemporaryDirectory(prefix="cfe_ui_folder_brk_") as tmp:
            before_dir = Path(tmp) / "before_proj"
            after_dir = Path(tmp) / "after_proj"
            for d in (before_dir, after_dir):
                (d / "pkg").mkdir(parents=True)
                (d / "pkg" / "__init__.py").write_text("", encoding="utf-8")
                (d / "plain_dir").mkdir(parents=True)

            (before_dir / "pkg" / "api.py").write_text(
                "def compute(x: int) -> int:\n"
                "    return x * 2\n\n"
                "def format_out(v: int) -> str:\n"
                "    return str(v)\n",
                encoding="utf-8",
            )
            (before_dir / "plain_dir" / "runner.py").write_text(
                "from pkg.api import compute, format_out\n"
                "def run() -> str:\n"
                "    return format_out(compute(5))\n",
                encoding="utf-8",
            )

            (after_dir / "pkg" / "api.py").write_text(
                "def compute(x: int, scale: int = 1) -> int:\n"
                "    return x * 2 * scale\n\n"
                "def format_out(v: float) -> str:\n"
                "    return f'{v:.1f}'\n",
                encoding="utf-8",
            )
            (after_dir / "plain_dir" / "runner.py").write_text(
                "from pkg.api import compute, format_out\n"
                "def run() -> str:\n"
                "    return format_out(compute(5))\n",
                encoding="utf-8",
            )

            # 1. Smart-initialized DiffFlowGraph: PKG & DIR badges + ⚠1 Breaking -> Strict API -> ⚠2 Breaking
            smart_graph = FlowGraphDiffer(before_file=before_dir, after_file=after_dir, strict_contracts=False).diff()
            smart_html = Path(tmp) / "smart_preview.html"
            smart_html.write_text(
                render_standalone_preview(html_tpl, css_text, js_text, json.dumps(smart_graph)),
                encoding="utf-8",
            )
            self._open_html_path(smart_html)

            res = self.cdp.evaluate(
                r"""(() => {
                    const folderBadges = Array.from(document.querySelectorAll('#flow-svg text'))
                        .map(t => (t.textContent || '').trim())
                        .filter(t => t === 'PKG' || t === 'DIR');
                    const getBrkText = () => {
                        const el = document.querySelector('#btn-cycle-breaking');
                        return el ? el.textContent.trim() : '';
                    };
                    const getStrictBtn = () => document.querySelector('#btn-strict-contracts');

                    const smartBrkText = getBrkText();
                    const strictInitiallyPressed = getStrictBtn() ? getStrictBtn().getAttribute('aria-pressed') : null;

                    // Click Strict API ON
                    if (getStrictBtn()) getStrictBtn().click();
                    const strictOnBrkText = getBrkText();
                    const strictOnPressed = getStrictBtn() ? getStrictBtn().getAttribute('aria-pressed') : null;

                    // Click ⚠ Breaking chip to jump to & inspect breaking node
                    const brkChip = document.querySelector('#btn-cycle-breaking');
                    if (brkChip) brkChip.click();
                    const inspTitle = (document.querySelector('#insp-diff-title')?.textContent || '').trim();
                    const breakingCards = document.querySelectorAll('#flow-svg g.diff-breaking').length;

                    // Click Strict API OFF again
                    if (getStrictBtn()) getStrictBtn().click();
                    const strictOffBrkText = getBrkText();

                    return {
                        folderBadges,
                        smartBrkText,
                        strictInitiallyPressed,
                        strictOnBrkText,
                        strictOnPressed,
                        inspTitle,
                        breakingCards,
                        strictOffBrkText
                    };
                })()"""
            )
            self.assertIn("PKG", res["folderBadges"], f"Expected PKG badge for package folder: {res}")
            self.assertIn("DIR", res["folderBadges"], f"Expected DIR badge for plain directory folder: {res}")
            self.assertEqual(res["smartBrkText"], "⚠1 Breaking", f"Expected 1 smart breaking contract: {res}")
            self.assertEqual(res["strictInitiallyPressed"], "false")
            self.assertEqual(res["strictOnBrkText"], "⚠2 Breaking", f"Expected 2 strict breaking contracts: {res}")
            self.assertEqual(res["strictOnPressed"], "true")
            self.assertIn("Breaking API Contract", res["inspTitle"])
            self.assertGreaterEqual(res["breakingCards"], 1)
            self.assertEqual(res["strictOffBrkText"], "⚠1 Breaking")
            self._assert_zero_runtime_errors("folder_and_strict_contracts_smart")

            # 2. Strict-initialized DiffFlowGraph (--strict-contracts): starts at ⚠2 Breaking,
            #    toggling Strict API OFF must drop to ⚠1 Breaking!
            strict_graph = FlowGraphDiffer(before_file=before_dir, after_file=after_dir, strict_contracts=True).diff()
            strict_html = Path(tmp) / "strict_preview.html"
            strict_html.write_text(
                render_standalone_preview(html_tpl, css_text, js_text, json.dumps(strict_graph)),
                encoding="utf-8",
            )
            self._open_html_path(strict_html)

            res2 = self.cdp.evaluate(
                r"""(() => {
                    const getBrkText = () => (document.querySelector('#btn-cycle-breaking')?.textContent || '').trim();
                    const getStrictBtn = () => document.querySelector('#btn-strict-contracts');
                    const initialText = getBrkText();
                    const initialPressed = getStrictBtn()?.getAttribute('aria-pressed');
                    if (getStrictBtn()) getStrictBtn().click();
                    const afterToggleOffText = getBrkText();
                    const afterToggleOffPressed = getStrictBtn()?.getAttribute('aria-pressed');
                    return { initialText, initialPressed, afterToggleOffText, afterToggleOffPressed };
                })()"""
            )
            self.assertEqual(res2["initialText"], "⚠2 Breaking")
            self.assertEqual(res2["initialPressed"], "true")
            self.assertEqual(res2["afterToggleOffText"], "⚠1 Breaking", f"Toggling Strict API OFF on --strict-contracts graph failed: {res2}")
            self.assertEqual(res2["afterToggleOffPressed"], "false")
            self._assert_zero_runtime_errors("folder_and_strict_contracts_strict_init")


if __name__ == "__main__":
    unittest.main()
