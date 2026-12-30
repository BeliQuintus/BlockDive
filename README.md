# BlockDive

**BlockDive** is a VS Code extension that turns Python and C/C++ codebases into interactive, navigable architecture graphs—from high-level folder maps down to individual functions and logic steps.

---

## Features

### Multi-Level Code Navigation
- **Folder / Multi-File Architecture View:** Open an entire folder to see how files connect, with aggregated cross-file call and import counts.
- **Smooth Drill-Down:** Double-click any file (`MOD`) block to dive into its classes and functions, and use the breadcrumb bar to step back out.
- **Multi-Language Support:** Built-in analysis for **Python** (`.py`) and **C/C++** (`.c`, `.cpp`, `.h`, `.hpp`) with `H↔CPP` pairing and Jump to Header.

### Flexible Layouts & Controls
- **Display Modes:** Switch instantly between **Horizontal (`→ Flow`)**, **River (`↓ DOWN`)**, **Tree (`↑ UP`)**, and **Force (`✦ Force`)** layouts.
- **Spacing / Gravity Slider:** Drag to compact or spread out the graph (`0.5×`–`2.5×`); double-click to reset.
- **Per-Kind Node Toggles:** Independently show or hide `DIR`, `MOD`, `CLS`, `FN`, `STEP`, `IN`, `OUT`, and `LIB`. Hiding container kinds (`DIR`, `MOD`, `CLS`) cleanly unwraps their children without losing structure.
- **Noise Filters:** One-click toggles to hide Libraries, Loggers, Dunders/Getters, and Tests.

### Architecture Lenses (`G`)
Overlay live data directly onto your graph without changing its layout:
- **Standard:** Clean call-flow and state-feedback architecture view.
- **Guardrails:** Validate boundary rules defined in `.blockdive.rules.json` with `⛔ NO-GO` violation badges.
- **Git Churn:** Heatmap highlighting frequently modified hotspots from `git log`.
- **Ownership:** Color-code blocks by their primary Git author.
- **Runtime Pulse:** Overlay execution counts (`⚡ <count>×`) from Python `sys.setprofile` or Chrome/Clang `-ftime-trace` files.

### Diff View & Blueprint Planning
- **Before / After Diffing:** Pin an in-memory snapshot or compare against Git, and scrub the **0%–100% Before/After slider** to cross-fade between old and new graphs.
- **Blueprint Mode:** Sketch planned "ghost" blocks, planned edges, intent notes, and removal marks directly on top of your existing codebase.

### Built-in MCP Server for AI Agents
Includes a local Model Context Protocol server (`python/mcp_server.py`) so AI coding assistants can query symbols, call graphs, and file outlines directly instead of reading entire files.

---

## Installation

> **Prerequisite:** **Python 3** must be installed and available on your system `PATH`.

### Option 1: Quick Install (Recommended)
1. Download the latest `.vsix` file from the [Releases](../../releases) page.
2. Open **VS Code** and open the **Extensions** view (`Ctrl+Shift+X`).
3. Click the **`...`** menu in the top-right corner of the Extensions panel and choose **Install from VSIX...**.
4. Select the downloaded `.vsix` file and reload VS Code when prompted.

*(Or install via terminal: `code --install-extension code-flow-explorer-0.1.0.vsix`)*

### Option 2: Build & Install from Source
1. Clone the repository and open the root `BlockDive/` folder:
   ```bash
   git clone [https://github.com/](https://github.com/)<your-username>/BlockDive.git
   cd BlockDive





1. Build the webview UI:

Bash
cd webview-ui
npm install
npm run build
cd ..

2. Package and install the extension into VS Code (run from the root BlockDive/ folder):
Bash
python scripts/build_vsix.py --install
3. Reload VS Code (Ctrl+Shift+P → Developer: Reload Window).

How to Use
Single File: Open any .py, .c, .cpp, .h, or .hpp file, open the Command Palette (Ctrl+Shift+P), and run BlockDive.

Whole Folder: Right-click any folder in the VS Code Explorer and select Open Folder in BlockDive, or click Open Folder… in the BlockDive breadcrumb bar.

Lenses Drawer: Press G inside the BlockDive canvas to toggle Guardrails, Git Churn, Ownership, or Runtime Pulse.


Using the MCP Server (Optional)
To connect BlockDive's code graph to an MCP-compatible AI coding agent, add the following to your agent's MCP config (e.g., .agents/mcp_config.json):
{
  "mcpServers": {
    "blockdive": {
      "command": "python",
      "args": ["python/mcp_server.py"]
    }
  }
}
Just replace `<your-username>` with your GitHub username before committing.
