# Code Flow Explorer — Technical Architecture Blueprint

**Version:** 1.0  
**Status:** Authoritative Implementation Architecture  
**Target Workspace:** `<workspace-root>`

---

## 1. System Overview & Architectural Principles

Code Flow Explorer is a zero-build-chain VS Code / Antigravity extension that parses Python source code via Python's built-in `ast` module and renders an interactive, Simulink-style hierarchical control-flow and data-flow diagram inside a side-panel `WebviewPanel` (`vscode.ViewColumn.Beside`).

### Core Constraints
1. **Zero Node/npm Build Chain:**
   - The extension host (`extension.js`), webview UI (`media/webview.html`, `media/webview.css`, `media/webview.js`), and `.vsix` packager (`scripts/build_vsix.py`) require **zero** `node`, `npm`, `npx`, `tsc`, or `vsce` runtime or build dependencies.
   - `extension.js` uses only the VS Code Extension API and Node built-in modules (`path`, `fs`, `crypto`, `child_process`).
2. **Python >= 3.9 Standard Library Only:**
   - `python/ast_analyzer.py` and `scripts/build_vsix.py` use exclusively Python >= 3.9 standard library modules (`ast`, `json`, `pathlib`, `zipfile`, `xml.sax.saxutils`, `argparse`, `datetime`, `re`, `subprocess`) so execution works 100% offline with zero third-party packages.
3. **Arbitrary Nesting Depth (`N`):**
   - No hardcoded depth cap of 4 exists anywhere in `python/ast_analyzer.py`, the `FlowGraph` v1.0 schema, or `media/webview.js`. Nested classes, nested functions, and nested control-flow constructs (`if`, `for`/`while`, `try/except`, `with`) recurse and render to arbitrary depth `N`.
4. **Workspace Isolation:**
   - All extension source code, Python analysis scripts, fixtures, tests, `.vsix` bundles, and standalone HTML previews remain strictly isolated under `<workspace-root>`.

---

## 2. Repository Module Layout

| Path | Role |
|---|---|
| `ARCHITECTURE.md` | Authoritative technical architecture blueprint (this document). |
| `package.json` | VS Code extension manifest (`codeFlowExplorer.*` commands, menus, configuration, zero dependencies). |
| `extension.js` | Extension host: singleton side-panel `WebviewPanel`, Windows-safe Python interpreter discovery, subprocess orchestration of `python/ast_analyzer.py`, save/editor watchers, jump-to-source, file picker, and optional preview export. |
| `media/icon.svg` | Crisp vector block-diagram icon for light and dark editor title bars. |
| `media/webview.html` | Side-panel Webview HTML shell exposing exact placeholder tokens (`{{CSP_META}}`, `{{NONCE}}`, `{{STYLE_URI}}`, `{{INITIAL_DATA_SCRIPT}}`, `{{SCRIPT_URI}}`). |
| `media/webview.css` | Unified MPC + Democracy 4 visual styling, depth-indexed container tints, animated chevron keyframes, and floating inspector card layout. |
| `media/webview.js` | Topological left-to-right layout engine, visual manipulation sandbox (node/container drag with live wire routing & parent auto-fit, corner resize handles, snap-to-grid, hide/restore decluttering, custom Group Zones & Sticky Notes, draggable/resizable Inspector Card), Before/After Agent Diff Ghost Boxes & restoration actions, solo drill-down + breadcrumbs, adaptive detail slider, wire filters, animated directional chevrons, and pan/zoom/fit. |
| `flowgraph.schema.json` | Canonical Draft 2020-12 JSON Schema covering base `FlowGraph` v1.0 IR and optional v0.2 structural diff extensions. |
| `python/ast_analyzer.py` | Recursive Python `ast` analyzer and CLI supporting single-file and directory mode, recursive `folder` container nodes, typed/inferred instance method resolution, `unresolvedCalls`, `.gitignore`/`.blockdiveignore` filtering, and canonical `FlowGraph` v1.0 JSON. |
| `python/ignore_matcher.py` | Pure-stdlib hierarchical `.gitignore` + `.blockdiveignore` matcher (`**`, `*`, `?`, `[...]`, leading/trailing `/`, `!negation`, nested ignore files, built-in `.venv`/`__pycache__`/`build`/`dist` defaults). |
| `python/schema_validator.py` | Pure-stdlib Draft 2020-12 JSON Schema and structural invariant validator enforcing `flowgraph.schema.json`. |
| `python/graph_diff.py` | Pure-stdlib structural Before/After `FlowGraph` differ supporting files and directories, `folder` containers, clickable red `deleted` Ghost Boxes + ghost wires, smart and `--strict-contracts` breaking contract alerts, and deterministic `restorePatch`/`revertPatch`/`removePatch` payloads. |
| `scripts/build_vsix.py` | Pure-Python OPC `.vsix` builder (`dist/code-flow-explorer-0.1.0.vsix`), `--previews` standalone HTML generator (`previews/*.html` including `preview_agent_diff.html`), and `--install` VS Code installer. |
| `tests/` | Offline `unittest` suites (`test_analyzer.py`, `test_vsix_and_preview.py`, `test_ui_browser.py`), representative local fixtures (`tests/fixtures/`), and conditional external repo runner (`tests/verify_github_repos.py`). |

---

## 3. Canonical `FlowGraph` JSON Schema (v1.0)

### 3.1 Top-Level Object
```json
{
  "schemaVersion": "1.0",
  "language": "python",
  "rootFile": "C:/.../pid_controller.py",
  "analyzedFiles": ["C:/.../pid_controller.py"],
  "followImports": false,
  "maxDepthConfigured": 0,
  "generatedAt": "2026-12-27T16:00:00Z",
  "diagnostics": [],
  "nodes": [],
  "edges": [],
  "summary": {
    "totalFiles": 1,
    "totalNodes": 0,
    "totalEdges": 0,
    "maxDepthObserved": 0,
    "feedbackEdgeCount": 0,
    "kindCounts": {}
  }
}
```

- `schemaVersion`: Must equal `"1.0"`.
- `language`: Source language identifier (`"python" | "c" | "cpp"`), validated by `flowgraph.schema.json`.
- `rootFile`: Canonical POSIX-style path (`Path.resolve().as_posix()`), consistent across `analyzedFiles`, `node.file`, and `edge.metadata.file`.
- `analyzedFiles`: Ordered `string[]` starting with `rootFile`, followed by transitive local project `.py` imports when `--follow-imports` is enabled.
- `followImports`: `boolean`.
- `maxDepthConfigured`: Integer (`0` means unlimited recursion depth; positive integer `k` caps `node.depth <= k`).
- `generatedAt`: ISO-8601 UTC timestamp string ending in `"Z"`.
- `diagnostics`: Array of `{ severity: "error" | "warning" | "info", code: string, message: string, file: string, line: number | null, col: number | null }`.
- `nodes`: Top-level `Node[]` (`depth: 0`, `parentId: null`) forming a canonical recursive containment tree.
- `edges`: Flat `Edge[]` connecting any two nodes in the recursive `nodes` tree.
- `summary`: `{ totalFiles, totalNodes, totalEdges, maxDepthObserved, feedbackEdgeCount, kindCounts }`.

### 3.2 Canonical Recursive `Node` Schema
Containment is represented canonically via recursive `children: Node[]`, paired with `parentId: string | null` and `depth: number` (`child.depth === parent.depth + 1`, `child.parentId === parent.id`), with no depth ceiling.

Every `Node` includes:
- `id`: Globally unique, **line-number-independent** `string` qualified by project-relative POSIX path so layout coordinates survive line shifts (e.g., `folder:pkg/sub`, `mod:pkg/sub/mod.py`, `cls:pkg/sub/mod.py:Class`, `fn:pkg/sub/mod.py:Class.method`, ordinal `step:<parent_id>:<subkind>:<ord>`, with `#2` disambiguation for property setters/overloads).
- `parentId`: `string | null` (`null` iff at top-level `graph.nodes`).
- `kind`: One of `"folder"`, `"library"`, `"ext_input"`, `"ext_output"`, `"module"`, `"class"`, `"function"`, `"method"`, `"logic_step"`.
- `subkind`: `string | null`.
  - When `kind === "folder"`, `subkind` is `"package"` (directory contains `__init__.py`) or `"directory"`.
  - When `kind === "logic_step"`, `subkind` must be one of `"params"`, `"decision"`, `"loop"`, `"try_block"`, `"call_step"`, `"state_update"`, `"compute_group"`, `"return_step"`.
  - For boundary/container nodes, `subkind` may hold a descriptive tag (`"stdlib"`, `"third_party"`, `"cli_arg"`, `"env_var"`, `"file_read"`, `"db_read"`, `"file_write"`, `"db_write"`, `"console_out"`, `"plot_out"`, `"async_function"`, `"property"`, etc.) or `null`.
- `label`, `qualifiedName`, `docstring`, `signature`.
- `file`, `line`, `endLine`, `col`: Canonical POSIX `file`, `line >= 1`, `endLine >= line` for every node (including boundary nodes pointing to their first import or I/O call site).
- `depth`: Non-negative integer (`0` for top-level nodes; top-level subfolders and root-level `.py` modules share `depth: 0`).
- `importance`: Number clamped to `[0.0, 1.0]`, deterministically computed from degree, LOC, complexity, and state/boundary connectivity.
- `inputs`: `Array<{ name: string, type: string, default: string | null }>` (defaults `"type"` to `"any"` when unannotated).
- `outputs`: `Array<{ name: string, type: string, expr: string | null }>`.
- `stateReads` / `stateWrites`: Deduplicated, deterministically ordered `string[]` of normalized `"self.<attr>"` identifiers.
- `calls`: Deduplicated, ordered `string[]` of callee symbols.
- `unresolvedCalls`: Deduplicated, ordered `string[]` of dynamic/unresolved call expressions kept out of `graph.edges` (aggregated upward onto containers).
- `metrics`: `{ loc: number, complexity: number, inDegree: number, outDegree: number, externalInDegree: number, externalOutDegree: number }`.
- `children`: `Node[]` (`[]` for leaf nodes).

### 3.3 Canonical `Edge` Schema
- `id`: Globally unique `string`.
- `source`, `target`: Existing `Node.id` strings.
- `kind`: One of `"library_feed"`, `"call_flow"`, `"state_feedback"`, `"io_sink"`, `"control_flow"`.
- `label`: Concise string (arguments, return expression, `self.<attr>`, or branch label).
- `is_feedback`: `boolean` (`true` for `state_feedback`, recursive self-calls, and cyclic back-edges).
- `weight`: Integer `>= 1`.
- `metadata`: JSON object (`varName`, `line`, `file`, `branch`, etc.).

### 3.4 Graph Invariants
1. **Zero Orphan Endpoints:** Every `edge.source` and `edge.target` exists in the recursive set of `node.id` values.
2. **Unique IDs:** All `node.id` and `edge.id` values are globally unique.
3. **Tree Consistency:** Every child `c` in `p.children` satisfies `c.parentId === p.id` and `c.depth === p.depth + 1`.
4. **Degree Consistency:** Every node's `metrics.inDegree` and `metrics.outDegree` match actual incident edges in `graph.edges`.
5. **Post-Truncation Integrity (`--max-depth > 0`):** Truncating `depth > k` lifts affected edge endpoints up to their deepest retained ancestor (`depth <= k`), drops redundant non-feedback self-edges (`source === target && !is_feedback`), deduplicates identical edges, and recomputes `inDegree`, `outDegree`, `importance`, and `summary`.

---

## 4. Python AST Analysis Engine (`python/ast_analyzer.py`)

### 4.1 CLI Contract
```text
python/ast_analyzer.py --file <file-or-dir> [--follow-imports] [--max-depth <int>] [--no-ignore] [--pretty]
```
- `--file <file-or-dir>`: Required target `.py` file or project directory (directory mode recursively scans all non-ignored `.py` files and resolves cross-module imports).
- `--follow-imports`: Walks upward from `Path(root_file).resolve().parent` while `__init__.py` exists to locate package root (while preserving `Path(root_file).resolve().parent` as sibling root), resolving relative and local `.py` imports to transitive closure with a canonical-path visited set preventing infinite import cycles and honoring `.gitignore`/`.blockdiveignore`.
- `--max-depth <int>`: Default `0` (unlimited). Positive `k` enforces `depth <= k` with post-truncation edge lifting, parallel lifted edge merging (`weight` summation + `metadata.aggregatedLabels`), and metric recomputation.
- `--no-ignore`: Disables `.gitignore`, `.blockdiveignore`, and built-in directory ignore defaults (still skipping `.git/` and `__pycache__/`).
- `--pretty`: Indents JSON with 2 spaces.

### 4.2 Recursive Extraction & Anti-Spaghetti Rules
1. **Boundary Nodes:**
   - External imports -> `kind: "library"` (`library_feed` edges).
   - External inputs (`argparse`, `sys.argv`, `os.environ`/`os.getenv`, `input()`, `open(..., "r")`, `csv.reader`/`DictReader`, `json.load`/`loads`, `pandas.read_*`, SQL `SELECT`/`fetchone`/`fetchall`) -> `kind: "ext_input"`.
   - External outputs (`print`, `logging.*`, `open(..., "w"/"a")`, `csv.writer`, `json.dump`, `.to_csv`, `.to_json`, `.to_sql`, SQL `INSERT`/`UPDATE`/`commit`, `plt.savefig`/`show`) -> `kind: "ext_output"`.
2. **Module Top-Level & Line Coalescing:**
   - Module bodies (`depth: 1`) extract top-level `logic_step` children (`if __name__ == "__main__":`, `try/except`, loops, I/O steps, `compute_group`) alongside `class` and `function` definitions.
   - Consecutive pure assignments/augmented assignments/expressions without non-trivial calls, `self.*` mutations, or nested control flow coalesce into a single `logic_step` (`subkind: "compute_group"`).
   - Standalone `self.<attr>` / `cls.<attr>` mutations emit `subkind: "state_update"`.
3. **Arbitrary-Depth Control Flow:**
   - `If` (`decision`), `For`/`AsyncFor`/`While` (`loop`), `Try`/`TryStar` (`try_block`), `With`/`AsyncWith`, and nested `FunctionDef`/`AsyncFunctionDef`/`ClassDef` recurse into `children` with `depth + 1`.
4. **Feedback & State Edges:**
   - Writes to `self.<attr>` connect to readers of `self.<attr>` (including self-reading methods) via `state_feedback` edges (`is_feedback: true`).
   - Direct or indirect recursive calls emit edges flagged `is_feedback: true`.

### 4.3 Analyzer Exit Codes & Diagnostics
- **Exit `0`:** Valid files, files containing `SyntaxError` (emits valid `FlowGraph` JSON with `diagnostics` entry `severity: "error", code: "SYNTAX_ERROR"`), or unresolved local imports under `--follow-imports` (`severity: "warning", code: "UNRESOLVED_IMPORT"`).
- **Exit `2`:** Invalid CLI arguments (`stderr`).
- **Exit `1`:** Missing/unreadable target `--file` or directory passed as `--file` (`stderr`).

---

## 5. Extension Host (`extension.js` & `package.json`)

### 5.1 Manifest (`package.json`)
- `"name": "code-flow-explorer"`, `"displayName": "Code Flow Explorer"`, `"publisher": "code-flow-explorer"`, `"version": "0.1.0"`, `"main": "./extension.js"`, `"engines": { "vscode": "^1.80.0" }`.
- `"activationEvents"`: `["onLanguage:python", "onCommand:codeFlowExplorer.openPanel", "onCommand:codeFlowExplorer.refresh"]`.
- Commands: `codeFlowExplorer.openPanel` (with light/dark `media/icon.svg`) and `codeFlowExplorer.refresh`.
- Menus: `editor/title` (`editorLangId == python`) and `explorer/context` (`resourceExtname == .py`).
- Configuration: `codeFlowExplorer.pythonPath`, `codeFlowExplorer.followImportsByDefault`, `codeFlowExplorer.autoRefreshOnSave`.
- Zero `dependencies` or `devDependencies`.

### 5.2 Windows-Safe Python Interpreter Discovery
`extension.js` resolves a Python `>= 3.9` descriptor `{ command: string, argsPrefix: string[], displayPath: string }` (cached per workspace + `pythonPath` setting) in strict priority order:
1. Explicit `codeFlowExplorer.pythonPath` (`argsPrefix: []`).
2. Workspace virtualenv: `.venv/Scripts/python.exe`, `venv/Scripts/python.exe` (Windows) or `.venv/bin/python`, `venv/bin/python` (POSIX).
3. `uv` runner (`uv` on `PATH` or `%USERPROFILE%\.local\bin\uv.exe`): `{ command: uvExe, argsPrefix: ["run", "--no-project", "--offline", "python"] }` so offline projects with `pyproject.toml` never hit PyPI.
4. System candidates: `{ command: "py", argsPrefix: ["-3"] }` (Windows), `python3`, `python`, and `%LOCALAPPDATA%\Python\bin\python.exe` (Windows).

**Windows Store Stub Rejection:**
- Any candidate path or probed `sys.executable` containing `\Microsoft\WindowsApps\` (case-insensitive) is explicitly rejected.
- Every candidate is verified via `execFile(command, [...argsPrefix, "-c", "import sys, ast, json; assert sys.version_info >= (3, 9); print(sys.executable)"], { timeout: 5000 })`, requiring exit code `0` and non-empty `stdout`.

### 5.3 Host ↔ Webview Message Protocol & Lifecycle
- **Host → Webview (`panel.webview.postMessage`):**
  - `{ type: "loading", file: string }`
  - `{ type: "graphData", payload: FlowGraph, state: { followImports: boolean, activeFile: string, interpreter: string } }`
  - `{ type: "analysisError", message: string, file: string, details?: string }`
- **Webview → Host (`vscode.postMessage`):**
  - `{ type: "ready" }`
  - `{ type: "toggleFollowImports", followImports: boolean }`
  - `{ type: "jumpToSource", file: string, line: number, endLine?: number }`
  - `{ type: "refresh" }`
  - `{ type: "pickFile" }`
  - `{ type: "exportPreview" }` (optional standalone HTML export)
- **Watchers & Concurrency:**
  - Singleton `WebviewPanel` opened in `vscode.ViewColumn.Beside`.
  - Incrementing `analysisRequestId` discards stale subprocess results on rapid saves/switches.
  - `onDidSaveTextDocument`: when `autoRefreshOnSave` is enabled, re-analyzes `activeFile` if the saved file matches **any** path in `analyzedFiles` (case-insensitive on Windows).
  - `onDidChangeActiveTextEditor`: ignores `undefined` (webview focus) and non-Python editors so the active diagram stays pinned until another `.py` editor is focused.
  - `jumpToSource`: opens `file` in a non-webview editor column, converts 1-based `line`/`endLine` to 0-based `vscode.Position`/`Range`, reveals the range, and applies a temporary highlight decoration.
- **HTML Template Placeholders (`media/webview.html`):**
  - `{{CSP_META}}`: `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">`
  - `{{NONCE}}`: fresh 128-bit hex cryptographic nonce
  - `{{STYLE_URI}}`: `<link rel="stylesheet" href="${styleUri}">`
  - `{{INITIAL_DATA_SCRIPT}}`: `""` in live Webview mode
  - `{{SCRIPT_URI}}`: `<script nonce="${nonce}" src="${scriptUri}"></script>`

---

## 6. Layout, Edge Routing & Interactive Webview UI (`media/webview.*`)

1. **Left-to-Right Topological Layering:**
   - Left Boundary Column: `library` and `ext_input` nodes.
   - Middle Topological Ranks: `module`, `class`, `function`, `method`, and `logic_step` blocks ranked via longest-path topological ordering over non-feedback edges (`!edge.is_feedback`) with cycle-safe fallback.
   - Right Boundary Column: `ext_output` nodes.
2. **Arbitrary-Depth Shaded Containers & Collapsed Ancestor-Lifting:**
   - Expanded nodes render as shaded subsystem containers (`[+] / [-]` toggle, `⤢` solo focus button, progressive depth-tinted header/border styles for `depth = 0..N`).
   - Collapsed nodes lift any hidden `source`/`target` endpoint upward along `parentId` to the nearest visible ancestor `V`:
     - If lifted `source === target === V` and `!edge.is_feedback`, suppress internal `control_flow` / `call_flow` noise.
     - If lifted `source === target === V` and `edge.is_feedback === true` (or `state_feedback`), render a deduplicated **self-loop feedback arc** routed cleanly through `V`'s bottom feedback channel.
3. **Under-Block Feedback Channel Routing:**
   - Edges with `is_feedback === true` (and `state_feedback` loops) route orthogonally down into a dedicated horizontal under-block feedback channel beneath participating blocks and back up into the target's port with a purple dashed stroke and feedback badge.
   - Forward edges use orthogonal Manhattan/rounded-elbow segments left-to-right.
4. **Solo Drill-Down & Cross-Boundary Edge Projection:**
   - Double-clicking a container (or `⤢` / Inspector **"Focus Inside"**) sets `focusNodeId` and updates the clickable top **Breadcrumb Bar** (`Root > module > Class > method > ...`).
   - Edges crossing the `focusNodeId` subtree boundary project external sources to a Left boundary feed node and external targets to a Right boundary sink/effect node; edges wholly outside `focusNodeId` are hidden.
5. **Adaptive Detail Slider, Wire Filters, Democracy 4 Cues & Inspector:**
   - Slider `min="1" max="<N>"` (`N = Math.max(4, maxObservedDepth + 1)`) updates visible expansion depth immediately.
   - Wire filters toggle `Libraries` (`library_feed`), `Calls / Control` (`call_flow` from non-`ext_input` + `control_flow`), `self.* State` (`state_feedback`), and `I/O` (`io_sink` + edges whose original source has `kind === "ext_input"`).
   - Hover/selection animates directional chevrons along incident edges (Green incoming, Orange/Amber outgoing, Blue library feed, Purple dashed feedback) and scales node badges subtly by `importance`.
   - Floating Inspector Card shows metadata, docstring, signature, typed `inputs`/`outputs`, `stateReads`/`stateWrites`, metric bars, and **"Jump to Code"**, **"Expand / Collapse"**, and **"Focus Inside"** actions.
   - Supports wheel zoom, background drag-to-pan, and **"Fit"** (`fitToScreen`), plus `window.__INITIAL_FLOW_GRAPH__` and `window.__CODE_FLOW_MOCK_API__` fallback for standalone HTML previews.

---

## 7. Packaging (`scripts/build_vsix.py`) & Verification Strategy

### 7.1 Pure-Python VSIX & Preview Packaging
`scripts/build_vsix.py` uses Python stdlib `zipfile` + `xml.sax.saxutils` to build `dist/code-flow-explorer-0.1.0.vsix` containing:
- `[Content_Types].xml`
- `extension.vsixmanifest` (referencing `package.json` metadata, `<InstallationTarget Id="Microsoft.VisualStudio.Code" Version="[1.80.0,)" />`, and `<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />`)
- `extension/` payload (`package.json`, `extension.js`, `ARCHITECTURE.md`, `media/*`, `python/ast_analyzer.py`)

With `--previews`, it runs `python/ast_analyzer.py` on fixtures in `tests/fixtures/` (and any locally present `test_repos/` targets) and generates self-contained `previews/preview_*.html` bundles from `media/webview.html`, `media/webview.css`, and `media/webview.js` with `</script>` safely escaped. With `--install`, it installs the built `.vsix` via `code.cmd --install-extension <vsix> --force`.

### 7.2 Offline Verification Matrix
1. **Unit & Schema Tests (`tests/test_analyzer.py`):** Validates `FlowGraph` v1.0 schema, zero orphan endpoints, unique IDs, tree/degree invariants, `maxDepthObserved >= 6` on `deep_nested.py`, `state_feedback` detection on `pid_controller.py`, multi-file `--follow-imports` on `autograd_nn.py`, boundary extraction on `etl_pipeline.py`, `--max-depth` post-truncation lifting, and `SYNTAX_ERROR` resilience.
2. **Packaging & Install Tests (`tests/test_vsix_and_preview.py`):** Validates OPC `.vsix` structure, `code --install-extension` exit `0`, and `--previews` HTML generation.
3. **Headless Edge CDP UI Tests (`tests/test_ui_browser.py`):** Exercises generated previews in headless `msedge.exe` via Chrome DevTools Protocol, verifying non-empty `<svg>`, left-to-right column ordering, adaptive depth slider, wire filters, `[+]`/`[-]` expand/collapse, double-click solo focus + breadcrumbs, animated chevron highlights, floating inspector card, and zero console/page errors.
4. **Conditional External Repo Runner (`tests/verify_github_repos.py`):** Runs against `test_repos/{simple-pid,micrograd,automated_data_engineering}` when present locally, or reports explicit offline skip when absent.
5. **Before/After Graph Diff & Sandbox Verification (`tests/test_graph_diff.py` & `tests/test_ui_browser.py`):** Validates structural Before/After alignment, Ghost Box injection, syntax-verified patch restoration (`apply_patch_to_source`), and headless Edge CDP box dragging, resizing, hiding/restoring, custom Group Boxes/Sticky Notes, draggable Inspector Card, and Deleted Ghost Box review.

---

## 8. Before/After Agent Diff & Visual Sandbox Extensions

### 8.1 Structural Diff Overlay (`python/graph_diff.py`)
- Accepts either single `.py` files or directories for `--before` and `--after`, plus `--no-ignore` and `--strict-contracts`.
- Enriches `FlowGraph` v1.0 with top-level `diffMode: "snapshot" | "git"`, `strictContracts: boolean`, and `diffSummary: { addedNodes, modifiedNodes, deletedNodes, unchangedNodes, addedEdges, deletedEdges, breakingContractCount, strictBreakingContractCount, hasChanges }`.
- Every `Node` carries `diff: { status: "unchanged" | "added" | "modified" | "deleted", changedFields: string[], beforeCode: string, afterCode: string, unifiedDiff: string, isBreakingContract?, isStrictBreakingContract?, contractChangeKind?, incomingCallerCount?, restorePatch?, revertPatch?, removePatch? }`; every `Edge` carries `diffStatus: "unchanged" | "added" | "deleted"`.
- **Breaking Contract Alerts:** Requires `>= 1` incoming `call_flow` edge (ignoring `self.*` `state_feedback`). Smart mode (default) ignores backwards-compatible trailing parameters with default values; `--strict-contracts` (and the Webview `Strict API` toggle) flags any `inputs`/`outputs` change with callers.
- Deleted blocks are re-injected into their matched parent container (`isGhostDeleted: true`) with crimson dashed Ghost Box styling and `restorePatch: { action: "insert", targetFile, insertAfterLine, text }` anchored to the nearest surviving preceding sibling or parent body header.
- Host messages added: Webview → Host `pinSnapshot`, `setDiffMode`, `applyDiffAction` (applied undoably via `vscode.WorkspaceEdit`), `openVscodeDiff`, and `saveSandboxState` (persisted in `context.workspaceState`).

### 8.2 Visual Manipulation Sandbox (`media/webview.js`)
- User offsets (`userOffsets`) and sizes (`userSizes`) are keyed by stable symbol identity (`focusScope::kind::subkind::qualifiedName`) so line-number shifts across saves preserve manual layouts.

## 9. BlockDive v0.3 — Design Mode, MCP Server & Post-Build Blueprint Verification

### 9.1 Blueprint Format (`.blockdive.blueprint.json`, `version: "1.0"`)
- Persists planned architecture sketches alongside the live repository without touching Python source files:
  - `locked`, `lockedAt`
  - `ghostBlocks`: planned `folder`, `module`, `class`, `function`, or `method` nodes at arbitrary `parentId` depth with typed `inputs`/`outputs` ports and notes.
  - `plannedEdges`: planned connectors between real and/or ghost blocks (optionally port-qualified).
  - `removalMarks`: `{ nodeIds, edgeIds }` flagging existing code blocks/edges for removal.
  - `intentNotes`: per-node constraint and architecture notes.
  - `suggestions`: toggleable review hints (`reuse_alert`, `type_mismatch`, `missing_error_path`, `missing_cache_path`, `architecture_note`).

### 9.2 Pure-Stdlib Blueprint Engine (`python/blueprint_engine.py`)
- `review_blueprint_against_graph(blueprint, graph, extra_suggestions=None)` checks ghost reuse similarity, port type compatibility, missing error paths (I/O/DB/auth/parse ghosts and removal marks with callers), and missing cache/batching paths.
- `verify_blueprint_against_graph(blueprint, actual_graph)` re-parses disk via `FlowAnalyzer` and reports implemented vs. missing planned blocks, port mismatches, planned edge coverage, and completed vs. remaining removals.
- CLI subcommands `review` and `verify` allow `extension.js` to invoke blueprint checks over subprocesses.

### 9.3 Pure-Stdlib MCP Server (`python/mcp_server.py`)
- Speaks JSON-RPC 2.0 MCP over stdio (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) with pure JSON-RPC output on `stdout` and diagnostics on `stderr`.
- Exposes 7 workspace-sandboxed tools: `blockdive_get_overview`, `blockdive_drill_into`, `blockdive_search_nodes`, `blockdive_trace_flow`, `blockdive_get_blueprint`, `blockdive_review_blueprint`, and `blockdive_verify_blueprint`.

### 9.4 Design Mode UI & Host Wiring (`webview-ui/`, `python/dev_server.py`, `extension.js`)
- `DesignModeToolbar.tsx` (`D` shortcut) lets users drop planned Ghost Blocks at any depth, edit labels & typed ports, connect handles via React Flow `onConnect`, mark real blocks/edges for removal, attach intent notes, run **Ask Agent to Review**, **Lock Blueprint**, **Verify Post-Build**, and save/load `.blockdive.blueprint.json`.
- `BlueprintReviewDrawer.tsx` provides tabbed `Suggestions`, `Post-Build Verify`, and `Intent Notes` views with visibility toggles, dismiss actions, and jump-to-block navigation.
- Local standalone mode mirrors the engine via `webview-ui/src/utils/blueprintLocal.ts`; `python/dev_server.py` adds `GET/POST /api/blueprint`, `POST /api/blueprint/review`, and `POST /api/blueprint/verify`; `extension.js` adds `saveBlueprint`, `reviewBlueprint`, and `verifyBlueprint` handlers plus workspace auto-load.

- Container offsets propagate top-down during `flattenAbs()`, followed by bottom-up parent bounding auto-fit so dragged/resized child blocks always remain enclosed inside expanded parent containers while `routeEdges()` re-routes wires live.

---

## 10. BlockDive v0.4 — C & C++ Analyzer Plugin, Architectural Guardrails & Telemetry Lenses

### 10.1 C & C++ Analyzer Plugin (`python/cpp_analyzer.py`)
- **Zero-dependency dual backend:**
  - Automatically discovers `clang++` / `clang` (`--clang-path`, `CLANG_PATH`, `PATH`, standard LLVM install paths) and `LIBCLANG_PATH`. Provides `parse_clang_ast_json()` to convert real Clang `-ast-dump=json` output directly into canonical FlowGraph v1.0 IR.
  - Includes a complete pure-stdlib C/C++ fallback parser that runs 100% offline when Clang is unavailable, with comment/string-safe scanning, `#include` resolution, and sibling `.c`/`.cpp` discovery.
- **`compile_commands.json` Discovery:** Auto-discovers JSON compilation databases in `.`, `build/`, and parent directories, parsing `-I`, `-isystem`, `-iquote`, `-D`, and `-std=` flags.
- **Clang USRs & Header/Source Pairing:** Generates Clang-compatible Unified Symbol Resolutions (`c:@F@...`, `c:@S@...`, `c:@N@...`) and pairs `.h`/`.hpp` declarations with `.c`/`.cpp` definitions, merging docstrings and default parameter values while recording `declarationFile` and `declarationLine` alongside the implementation `file`/`line`.
- **Flow Extraction:** Emits recursive `folder` → `module` → `class`/`struct` → `method`/`function` → `logic_step` trees, `this->` and member `state_feedback` loops (for both header-declared and source-defined classes), recursive call cycle flags, typed local/parameter/member method resolution (`std::unique_ptr`, pointers, references), boundary I/O (`ext_input`/`ext_output`), external `<header>` `library` nodes, `--max-depth` truncation with ancestor edge lifting, and exact degree/importance metrics.

### 10.2 C/C++ Structural Diffing (`python/graph_diff.py`)
- `FlowGraphDiffer` auto-dispatches `CppFlowAnalyzer` via `is_cpp_target()`.
- Matches named C/C++ symbols by Clang `usr` before falling back to primary/secondary qualified-name keys.
- Uses brace-delimited node spans directly instead of Python `ast.parse` and always sets `replaceWithPass: false` on C/C++ `removePatch` payloads.

### 10.3 Guardrails & Telemetry Lenses Engine (`python/telemetry_lenses.py`)
- **Architectural No-Go Rules (`.blockdive.rules.json`):** `load_rules`, `save_rules`, and `evaluate_guardrails` match POSIX globs (`*`, `**`, `?`) across relative module paths, `qualifiedName`, folder prefixes, and `lib:<label>` keys (excluding `file` paths of `library`/`ext_input`/`ext_output` nodes to prevent false attributions). Annotates `edge.violation`, `graph.guardrails`, and idempotent `ARCH_RULE_VIOLATION` diagnostics.
- **Git Churn & Ownership Heatmaps:** `collect_git_telemetry` parses `git log -n <max_commits> --numstat --format=COMMIT|%H|%an|%aI` (graceful no-op without a git repo) and computes `commits`, `linesAdded`, `linesDeleted`, normalized `churnScore`, `primaryAuthor`, `lastModified`, and `authorCount`.
- **Runtime Execution Pulse (`.blockdive.trace.json`):** Captures Python traces via `sys.setprofile` (`run_python_with_trace`) and imports both native BlockDive trace JSON and Chrome Trace Event / Clang `-ftime-trace` payloads (`parse_trace_payload`, `apply_runtime_trace`), populating `node.telemetry.runtime` and `edge.runtimeCount`.
- **PR Visual Diff Snapshots:** `generate_pr_diff` archives `base_ref` and `head_ref` via `git archive` and diffs them with `FlowGraphDiffer`; `export_pr_snapshot_html` renders a standalone self-contained HTML report summarizing added/modified/deleted nodes, breaking contracts, and guardrail violations.

### 10.4 Frontend Lenses, C/C++ Pairing UI & Host Wiring
- **Schema & Types:** Extended `flowgraph.schema.json` and `webview-ui/src/types/flowgraph.ts` with optional `RuleViolation`, `GitChurnTelemetry`, `RuntimeTelemetry`, `NodeTelemetry`, `GuardrailsSummary`, `TelemetrySummary`, `PrDiffMeta`, plus node `usr`/`declarationFile`/`declarationLine`/`telemetry` and edge `violation`/`runtimeCount`. Added `webview-ui/src/types/lenses.ts`.
- **Standalone & Live UI:** Added `webview-ui/src/components/LensesDrawer.tsx` (`G` shortcut, tabs for **No-Go Guardrails**, **Telemetry Overlays**, and **PR Diff Snapshot**), `webview-ui/src/utils/guardrailsLocal.ts`, lens selector and violation count badge in `ToolbarControls.tsx`, and the schema-validated **`Flight Controller (C++)`** fixture (`tests/fixtures/cpp_flight/` → `webview-ui/src/fixtures/cpp_flight_controller.flowgraph.json`).
- **Node/Edge Overlays:** `FlowBlockNode.tsx` displays `H↔CPP` pairing badges (`data-cpp-paired="true"`) and deterministic heat tints/badges for `git-churn`, `ownership`, and `runtime-pulse`; `FlowEdge.tsx` renders `⛔ NO-GO` violation markers (`data-rule-violation="true"`) and `⚡ <count>×` runtime pulse badges; `elkLayout.ts` preserves lifted `violation` flags (preferring `error`) and sums lifted `runtimeCount`; `HoverDetailCard.tsx` and `CodePreviewDrawer.tsx` surface declaration paths, USRs, telemetry metrics, rule violations, and **Jump to Header**.
- **Host Bridges:** `python/dev_server.py` adds C/C++ dispatch, auto-enrichment for rules/trace files, and `GET/POST /api/rules`, `POST /api/telemetry/git`, `POST /api/telemetry/trace`, and `POST /api/pr-diff`; `python/mcp_server.py` preserves its exact 7-tool contract while dispatching C/C++ targets and adding optional `include_guardrails`/`include_git_telemetry` flags to `blockdive_get_overview`; `package.json` keeps `"version": "0.1.0"` with zero dependencies while adding C/C++ activation events, menu rules, and `codeFlowExplorer.clangPath`; `extension.js` dispatches `python/cpp_analyzer.py`, auto-runs `python/telemetry_lenses.py enrich`, accepts C/C++ editors/files, and handles `saveGuardrailRules`, `collectGitTelemetry`, `applyRuntimeTrace`, and `runPrDiff`.
