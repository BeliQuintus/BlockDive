"use strict";

const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { execFile } = require("child_process");

const PYTHON_PROBE_CODE =
  "import sys, ast, json; assert sys.version_info >= (3, 9); print(sys.executable)";

const SANDBOX_STATE_KEY = "codeFlowExplorer.sandbox.v1";
const SNAPSHOT_STATE_KEY = "codeFlowExplorer.snapshots.v1";

/**
 * Normalize a file path for reliable cross-platform (POSIX/Windows) comparison.
 */
function normalizePathKey(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return "";
  }
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Reject Windows Store 0-byte reparse stubs in \Microsoft\WindowsApps\.
 */
function isWindowsAppsStub(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return false;
  }
  const lower = filePath.toLowerCase();
  return (
    lower.includes("\\microsoft\\windowsapps\\") ||
    lower.includes("/microsoft/windowsapps/")
  );
}

function execFileAsync(command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function escapeJsonForHtmlScript(jsonText) {
  return String(jsonText).replace(/<\//g, "<\\/");
}

function substituteTokens(template, replacements) {
  return String(template).replace(
    /\{\{(CSP_META|NONCE|STYLE_URI|INITIAL_DATA_SCRIPT|SCRIPT_URI)\}\}/g,
    (match, key) => {
      const token = `{{${key}}}`;
      return Object.prototype.hasOwnProperty.call(replacements, token)
        ? replacements[token]
        : match;
    }
  );
}

function removeDirQuietly(dirPath) {
  if (!dirPath) {
    return;
  }
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch (_) {
    // Ignore temp cleanup error
  }
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  let panel = undefined;
  let activeFile = undefined;
  let analyzedFiles = new Set();
  let analyzedFilePaths = [];
  let followImports = Boolean(
    vscode.workspace
      .getConfiguration("codeFlowExplorer")
      .get("followImportsByDefault", false)
  );
  let diffMode = "off"; // "off" | "snapshot" | "git"
  let strictContracts = false;
  let analysisRequestId = 0;
  let latestGraph = null;
  let latestInterpreter = "";
  let latestDiffNotice = "";
  let cachedInterpreter = null;
  let highlightTimer = null;
  let saveDebounceTimer = null;
  let lastContentHashes = new Map();

  function computeFileSha256(filePath) {
    try {
      if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        return null;
      }
      const data = fs.readFileSync(filePath);
      return crypto.createHash("sha256").update(data).digest("hex");
    } catch (_) {
      return null;
    }
  }

  function getLayoutFilePath(targetPath) {
    const wsRoot = getWorkspaceRoot(targetPath);
    if (!wsRoot) {
      return null;
    }
    return path.join(wsRoot, ".blockdive.json");
  }

  function loadLayoutFilePayload(targetPath) {
    const layoutPath = getLayoutFilePath(targetPath);
    if (!layoutPath || !fs.existsSync(layoutPath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(layoutPath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function saveLayoutFilePayload(targetPath, layoutPayload) {
    const layoutPath = getLayoutFilePath(targetPath);
    if (!layoutPath || !layoutPayload || typeof layoutPayload !== "object") {
      return false;
    }
    try {
      fs.writeFileSync(layoutPath, `${JSON.stringify(layoutPayload, null, 2)}\n`, "utf8");
      return true;
    } catch (err) {
      vscode.window.showErrorMessage(
        `Failed to save .blockdive.json: ${err && err.message ? err.message : String(err)}`
      );
      return false;
    }
  }

  function getBlueprintFilePath(targetPath) {
    const wsRoot = getWorkspaceRoot(targetPath) || (targetPath ? path.dirname(targetPath) : "");
    return wsRoot ? path.join(wsRoot, ".blockdive.blueprint.json") : "";
  }

  function loadBlueprintForWorkspace(targetPath) {
    const bpPath = getBlueprintFilePath(targetPath);
    if (!bpPath || !fs.existsSync(bpPath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(bpPath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function saveBlueprintForWorkspace(targetPath, blueprintPayload) {
    const bpPath = getBlueprintFilePath(targetPath);
    if (!bpPath || !blueprintPayload || typeof blueprintPayload !== "object") {
      return null;
    }
    try {
      fs.writeFileSync(bpPath, `${JSON.stringify(blueprintPayload, null, 2)}\n`, "utf8");
      return bpPath;
    } catch (err) {
      vscode.window.showErrorMessage(
        `Failed to save .blockdive.blueprint.json: ${err && err.message ? err.message : String(err)}`
      );
      return null;
    }
  }

  async function runBlueprintCommand(subcommand, targetPath, blueprintPayload) {
    const resolvedTarget = path.resolve(targetPath || activeFile || "");
    if (!resolvedTarget || !fs.existsSync(resolvedTarget)) {
      return;
    }
    let bpPath = getBlueprintFilePath(resolvedTarget);
    if (blueprintPayload && typeof blueprintPayload === "object") {
      bpPath = saveBlueprintForWorkspace(resolvedTarget, blueprintPayload) || bpPath;
    }
    if (!bpPath) {
      return;
    }
    const engineScript = path.join(context.extensionPath, "python", "blueprint_engine.py");
    if (!fs.existsSync(engineScript)) {
      postMessageSafe({
        type: "analysisError",
        message: "Blueprint engine script not found.",
        file: resolvedTarget,
        details: `Expected blueprint engine at ${engineScript}`
      });
      return;
    }
    try {
      const interp = await discoverPythonInterpreter(resolvedTarget);
      const args = [
        ...interp.argsPrefix,
        engineScript,
        subcommand,
        "--target",
        resolvedTarget,
        "--blueprint",
        bpPath
      ];
      if (followImports) {
        args.push("--follow-imports");
      }
      if (subcommand === "review") {
        args.push("--write");
      }
      const { stdout } = await execFileAsync(interp.command, args, {
        maxBuffer: 20 * 1024 * 1024,
        timeout: 30000,
        windowsHide: true,
        cwd: fs.statSync(resolvedTarget).isDirectory()
          ? resolvedTarget
          : path.dirname(resolvedTarget)
      });
      const parsed = JSON.parse(stdout);
      if (subcommand === "review") {
        postMessageSafe({
          type: "blueprintSuggestions",
          payload: parsed
        });
      } else {
        postMessageSafe({
          type: "blueprintVerification",
          payload: parsed
        });
      }
    } catch (err) {
      postMessageSafe({
        type: "analysisError",
        message: `Blueprint ${subcommand} failed.`,
        file: resolvedTarget,
        details: [err && err.stderr, err && err.message].filter(Boolean).join("\n")
      });
    }
  }

  const highlightDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(59, 130, 246, 0.22)",
    border: "1px solid rgba(59, 130, 246, 0.72)",
    borderRadius: "3px",
    isWholeLine: true
  });
  const restoredDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(34, 197, 94, 0.22)",
    border: "1px solid rgba(34, 197, 94, 0.78)",
    borderRadius: "3px",
    isWholeLine: true
  });
  context.subscriptions.push(highlightDecoration, restoredDecoration);

  function postMessageSafe(message) {
    if (panel) {
      panel.webview.postMessage(message);
    }
  }

  function clearHighlightSoon(editor) {
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      try {
        editor.setDecorations(highlightDecoration, []);
        editor.setDecorations(restoredDecoration, []);
      } catch (_) {
        // Editor may have closed
      }
    }, 2400);
  }

  function getSandboxStore() {
    return context.workspaceState.get(SANDBOX_STATE_KEY, {}) || {};
  }

  function getSavedSandboxForFile(filePath) {
    if (!filePath) return null;
    const store = getSandboxStore();
    return store[normalizePathKey(filePath)] || null;
  }

  async function saveSandboxForFile(filePath, sandboxData) {
    if (!filePath || !sandboxData || typeof sandboxData !== "object") return;
    const store = { ...getSandboxStore() };
    store[normalizePathKey(filePath)] = sandboxData;
    await context.workspaceState.update(SANDBOX_STATE_KEY, store);
  }

  function getSnapshotStore() {
    return context.workspaceState.get(SNAPSHOT_STATE_KEY, {}) || {};
  }

  function getSnapshotForFile(filePath) {
    if (!filePath) return null;
    const store = getSnapshotStore();
    return store[normalizePathKey(filePath)] || null;
  }

  async function pinSnapshotForFile(targetFile) {
    if (!targetFile || !fs.existsSync(targetFile)) {
      return null;
    }
    const resolvedRoot = path.resolve(targetFile);
    const wsRoot = getWorkspaceRoot(resolvedRoot) || path.dirname(resolvedRoot);
    const candidateFiles = new Set([resolvedRoot, ...analyzedFilePaths]);
    const filesMap = {};

    for (const f of candidateFiles) {
      try {
        if (f && fs.existsSync(f) && fs.statSync(f).isFile()) {
          const rel = path.relative(wsRoot, path.resolve(f)).replace(/\\/g, "/");
          if (!rel.startsWith("..")) {
            filesMap[rel] = fs.readFileSync(f, "utf8");
          }
        }
      } catch (_) {
        // Skip unreadable auxiliary file
      }
    }

    const rootRel = path
      .relative(wsRoot, resolvedRoot)
      .replace(/\\/g, "/");
    if (!Object.prototype.hasOwnProperty.call(filesMap, rootRel)) {
      filesMap[path.basename(resolvedRoot)] = fs.readFileSync(resolvedRoot, "utf8");
    }

    const record = {
      timestamp: new Date().toISOString(),
      baseDir: wsRoot,
      rootRel: Object.prototype.hasOwnProperty.call(filesMap, rootRel)
        ? rootRel
        : path.basename(resolvedRoot),
      files: filesMap
    };

    const store = { ...getSnapshotStore() };
    store[normalizePathKey(resolvedRoot)] = record;
    await context.workspaceState.update(SNAPSHOT_STATE_KEY, store);
    return record;
  }

  function stageSnapshotToTemp(snapshotRecord) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cfe_snap_"));
    for (const [relPosix, content] of Object.entries(snapshotRecord.files || {})) {
      const safeRel = relPosix.replace(/^\/+/, "");
      const dest = path.join(tmpDir, safeRel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, String(content), "utf8");
    }
    const beforeFile = path.join(tmpDir, snapshotRecord.rootRel);
    return {
      beforeFile,
      beforeRoot: tmpDir,
      afterRoot: snapshotRecord.baseDir,
      cleanup: () => removeDirQuietly(tmpDir)
    };
  }

  async function stageGitHeadToTemp(targetFile, extraFiles) {
    const resolvedTarget = path.resolve(targetFile);
    const targetDir = path.dirname(resolvedTarget);
    const { stdout: topOut } = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd: targetDir, timeout: 5000, windowsHide: true }
    );
    const gitRoot = path.resolve(topOut.trim());
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cfe_git_"));

    const allFiles = new Set([resolvedTarget, ...(extraFiles || [])]);
    let stagedTarget = null;

    try {
      for (const f of allFiles) {
        const absF = path.resolve(f);
        const relToGit = path.relative(gitRoot, absF).replace(/\\/g, "/");
        if (relToGit.startsWith("..")) continue;
        try {
          const { stdout: fileContent } = await execFileAsync(
            "git",
            ["show", `HEAD:${relToGit}`],
            {
              cwd: gitRoot,
              timeout: 5000,
              maxBuffer: 10 * 1024 * 1024,
              windowsHide: true
            }
          );
          const dest = path.join(tmpDir, relToGit);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, fileContent, "utf8");
          if (normalizePathKey(absF) === normalizePathKey(resolvedTarget)) {
            stagedTarget = dest;
          }
        } catch (_) {
          // File may be newly added / untracked in HEAD
        }
      }

      if (!stagedTarget) {
        removeDirQuietly(tmpDir);
        return null;
      }

      return {
        beforeFile: stagedTarget,
        beforeRoot: tmpDir,
        afterRoot: gitRoot,
        cleanup: () => removeDirQuietly(tmpDir)
      };
    } catch (err) {
      removeDirQuietly(tmpDir);
      throw err;
    }
  }

  function getWorkspaceRoot(targetFile) {
    if (targetFile) {
      const folder = vscode.workspace.getWorkspaceFolder(
        vscode.Uri.file(targetFile)
      );
      if (folder) {
        return folder.uri.fsPath;
      }
    }
    const folders = vscode.workspace.workspaceFolders;
    if (folders && folders.length > 0) {
      return folders[0].uri.fsPath;
    }
    return targetFile ? path.dirname(targetFile) : "";
  }

  function buildCandidateList(targetFile, configuredPythonPath) {
    const candidates = [];
    const seen = new Set();

    function addCandidate(command, argsPrefix) {
      if (!command || typeof command !== "string") {
        return;
      }
      const trimmed = command.trim();
      if (!trimmed || isWindowsAppsStub(trimmed)) {
        return;
      }
      const dedupKey = `${trimmed}\0${(argsPrefix || []).join("\0")}`;
      if (seen.has(dedupKey)) {
        return;
      }
      seen.add(dedupKey);
      candidates.push({ command: trimmed, argsPrefix: argsPrefix || [] });
    }

    if (configuredPythonPath && configuredPythonPath.trim()) {
      addCandidate(configuredPythonPath.trim(), []);
    }

    const searchRoots = [];
    const wsRoot = getWorkspaceRoot(targetFile);
    if (wsRoot) {
      searchRoots.push(wsRoot);
    }
    if (targetFile) {
      const parentDir = path.dirname(targetFile);
      if (parentDir && !searchRoots.includes(parentDir)) {
        searchRoots.push(parentDir);
      }
    }

    for (const rootDir of searchRoots) {
      const venvPaths =
        process.platform === "win32"
          ? [
              path.join(rootDir, ".venv", "Scripts", "python.exe"),
              path.join(rootDir, "venv", "Scripts", "python.exe")
            ]
          : [
              path.join(rootDir, ".venv", "bin", "python"),
              path.join(rootDir, "venv", "bin", "python")
            ];
      for (const vp of venvPaths) {
        if (fs.existsSync(vp)) {
          addCandidate(vp, []);
        }
      }
    }

    addCandidate("uv", ["run", "--no-project", "--offline", "python"]);
    if (process.platform === "win32" && process.env.USERPROFILE) {
      const uvUserExe = path.join(
        process.env.USERPROFILE,
        ".local",
        "bin",
        "uv.exe"
      );
      if (fs.existsSync(uvUserExe)) {
        addCandidate(uvUserExe, ["run", "--no-project", "--offline", "python"]);
      }
    } else if (process.env.HOME) {
      const uvHomeBin = path.join(process.env.HOME, ".local", "bin", "uv");
      if (fs.existsSync(uvHomeBin)) {
        addCandidate(uvHomeBin, ["run", "--no-project", "--offline", "python"]);
      }
    }

    if (process.platform === "win32") {
      addCandidate("py", ["-3"]);
    }
    addCandidate("python3", []);
    addCandidate("python", []);
    if (process.platform === "win32" && process.env.LOCALAPPDATA) {
      const localPython = path.join(
        process.env.LOCALAPPDATA,
        "Python",
        "bin",
        "python.exe"
      );
      if (fs.existsSync(localPython)) {
        addCandidate(localPython, []);
      }
    }

    return candidates;
  }

  async function discoverPythonInterpreter(targetFile) {
    const config = vscode.workspace.getConfiguration("codeFlowExplorer");
    const configuredPythonPath = String(config.get("pythonPath", "") || "").trim();
    const wsRoot = getWorkspaceRoot(targetFile);
    const cacheKey = `${normalizePathKey(wsRoot)}|${configuredPythonPath}`;

    if (cachedInterpreter && cachedInterpreter.key === cacheKey) {
      return cachedInterpreter.descriptor;
    }

    if (configuredPythonPath && isWindowsAppsStub(configuredPythonPath)) {
      throw new Error(
        `Configured codeFlowExplorer.pythonPath points to a WindowsApps store stub (${configuredPythonPath}). Please select a real Python (>= 3.9) installation.`
      );
    }

    const candidates = buildCandidateList(targetFile, configuredPythonPath);
    const probeFailures = [];

    for (const cand of candidates) {
      try {
        const { stdout } = await execFileAsync(
          cand.command,
          [...cand.argsPrefix, "-c", PYTHON_PROBE_CODE],
          {
            timeout: 5000,
            windowsHide: true,
            cwd: wsRoot || undefined
          }
        );
        const resolvedExe = stdout.trim().split(/\r?\n/)[0].trim();
        if (!resolvedExe) {
          probeFailures.push(`${cand.command}: empty stdout`);
          continue;
        }
        if (isWindowsAppsStub(resolvedExe)) {
          probeFailures.push(`${cand.command} -> skipped WindowsApps stub (${resolvedExe})`);
          continue;
        }
        const descriptor = {
          command: cand.command,
          argsPrefix: cand.argsPrefix,
          displayPath: resolvedExe
        };
        cachedInterpreter = { key: cacheKey, descriptor };
        return descriptor;
      } catch (err) {
        const reason = err && err.message ? err.message.split(/\r?\n/)[0] : String(err);
        probeFailures.push(`${cand.command} ${cand.argsPrefix.join(" ")}: ${reason}`);
      }
    }

    throw new Error(
      `No working Python (>= 3.9) interpreter found. Configure "codeFlowExplorer.pythonPath" or install Python/uv.\nProbed:\n${probeFailures.join("\n")}`
    );
  }

  function renderWebviewHtml(webview) {
    const uiEngine = String(
      vscode.workspace
        .getConfiguration("codeFlowExplorer")
        .get("uiEngine", "reactFlow") || "reactFlow"
    );
    const webviewDistDir = path.join(context.extensionPath, "webview-ui", "dist");
    const distJsPath = path.join(webviewDistDir, "assets", "index.js");
    const distCssPath = path.join(webviewDistDir, "assets", "index.css");

    if (uiEngine === "reactFlow" && fs.existsSync(distJsPath)) {
      const nonce = crypto.randomBytes(16).toString("hex");
      const scriptUri = webview.asWebviewUri(vscode.Uri.file(distJsPath)).toString();
      const cssLink = fs.existsSync(distCssPath)
        ? `<link rel="stylesheet" href="${webview.asWebviewUri(vscode.Uri.file(distCssPath)).toString()}">`
        : "";
      const csp =
        `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; ` +
        `script-src 'nonce-${nonce}' ${webview.cspSource}; ` +
        `connect-src ${webview.cspSource}; ` +
        `worker-src ${webview.cspSource} blob:; ` +
        `img-src ${webview.cspSource} data: blob:; font-src ${webview.cspSource} data:;`;

      return (
        `<!DOCTYPE html>\n` +
        `<html lang="en">\n` +
        `<head>\n` +
        `  <meta charset="UTF-8" />\n` +
        `  <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n` +
        `  <meta http-equiv="Content-Security-Policy" content="${csp}" />\n` +
        `  <title>Code Flow Explorer</title>\n` +
        `  ${cssLink}\n` +
        `</head>\n` +
        `<body>\n` +
        `  <div id="root"></div>\n` +
        `  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>\n` +
        `</body>\n` +
        `</html>`
      );
    }

    const mediaDir = path.join(context.extensionPath, "media");
    const htmlPath = path.join(mediaDir, "webview.html");
    const cssPath = path.join(mediaDir, "webview.css");
    const jsPath = path.join(mediaDir, "webview.js");

    if (!fs.existsSync(htmlPath)) {
      return `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:20px;"><h3>Code Flow Explorer</h3><p>Missing webview template at <code>${htmlPath}</code>.</p></body></html>`;
    }

    const template = fs.readFileSync(htmlPath, "utf8");
    const nonce = crypto.randomBytes(16).toString("hex");
    const styleUri = webview.asWebviewUri(vscode.Uri.file(cssPath)).toString();
    const scriptUri = webview.asWebviewUri(vscode.Uri.file(jsPath)).toString();

    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">`;

    return substituteTokens(template, {
      "{{CSP_META}}": cspMeta,
      "{{NONCE}}": nonce,
      "{{STYLE_URI}}": `<link rel="stylesheet" href="${styleUri}">`,
      "{{INITIAL_DATA_SCRIPT}}": "",
      "{{SCRIPT_URI}}": `<script nonce="${nonce}" src="${scriptUri}"></script>`
    });
  }

  function pickEditorColumnForFile(normalizedTarget) {
    let viewColumn = vscode.ViewColumn.One;
    const existingEditor = vscode.window.visibleTextEditors.find(
      (ed) => normalizePathKey(ed.document.uri.fsPath) === normalizedTarget
    );
    if (existingEditor && existingEditor.viewColumn !== undefined) {
      viewColumn = existingEditor.viewColumn;
    } else if (
      vscode.window.activeTextEditor &&
      vscode.window.activeTextEditor.viewColumn !== undefined &&
      (!panel || vscode.window.activeTextEditor.viewColumn !== panel.viewColumn)
    ) {
      viewColumn = vscode.window.activeTextEditor.viewColumn;
    } else if (panel && panel.viewColumn === vscode.ViewColumn.One) {
      viewColumn = vscode.ViewColumn.Two;
    }
    return viewColumn;
  }

  async function jumpToSource(filePath, line, endLine, useGreenHighlight) {
    if (!filePath) {
      return;
    }
    const targetUri = vscode.Uri.file(path.resolve(filePath));
    const doc = await vscode.workspace.openTextDocument(targetUri);
    const viewColumn = pickEditorColumnForFile(normalizePathKey(targetUri.fsPath));

    const editor = await vscode.window.showTextDocument(doc, {
      viewColumn,
      preserveFocus: false
    });

    const maxLineIdx = Math.max(0, doc.lineCount - 1);
    const startLineIdx = Math.min(maxLineIdx, Math.max(0, (Number(line) || 1) - 1));
    const endLineIdx = Math.min(
      maxLineIdx,
      Math.max(startLineIdx, (Number(endLine) || Number(line) || 1) - 1)
    );
    const startPos = new vscode.Position(startLineIdx, 0);
    const endLineLen = doc.lineAt(endLineIdx).text.length;
    const endPos = new vscode.Position(endLineIdx, endLineLen);
    const range = new vscode.Range(startPos, endPos);

    editor.selection = new vscode.Selection(startPos, startPos);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    editor.setDecorations(
      useGreenHighlight ? restoredDecoration : highlightDecoration,
      [range]
    );
    clearHighlightSoon(editor);
  }

  async function applyDiffPatchAction(patch) {
    if (!patch || typeof patch !== "object" || !patch.targetFile) {
      return;
    }
    const resolvedTarget = path.resolve(patch.targetFile);
    const targetUri = vscode.Uri.file(resolvedTarget);
    const doc = await vscode.workspace.openTextDocument(targetUri);
    const eol = doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    const edit = new vscode.WorkspaceEdit();

    let highlightStart = 1;
    let highlightEnd = 1;

    if (patch.action === "insert") {
      const insertAfter = Math.max(
        0,
        Math.min(doc.lineCount, Number(patch.insertAfterLine) || 0)
      );
      const rawLines = String(patch.text || "").split(/\r?\n/);
      const firstStripped = (rawLines[0] || "").trimStart();
      const isDefOrCls =
        firstStripped.startsWith("def ") ||
        firstStripped.startsWith("async def ") ||
        firstStripped.startsWith("class ") ||
        firstStripped.startsWith("@");

      const prefix = [];
      const suffix = [];
      if (isDefOrCls && insertAfter > 0 && insertAfter <= doc.lineCount) {
        const prevText = doc.lineAt(insertAfter - 1).text.trim();
        if (prevText && !prevText.endsWith(":")) {
          prefix.push("");
        }
      }
      if (isDefOrCls && insertAfter < doc.lineCount) {
        const nextText = doc.lineAt(insertAfter).text.trim();
        if (nextText) {
          suffix.push("");
        }
      }

      const fullLines = [...prefix, ...rawLines, ...suffix];
      if (insertAfter === 0) {
        edit.insert(targetUri, new vscode.Position(0, 0), fullLines.join(eol) + eol);
        highlightStart = 1 + prefix.length;
        highlightEnd = highlightStart + rawLines.length - 1;
      } else if (insertAfter >= doc.lineCount) {
        const lastIdx = Math.max(0, doc.lineCount - 1);
        const lastLine = doc.lineAt(lastIdx);
        const needsLeadingEol = lastLine.text.length > 0;
        const payload =
          (needsLeadingEol ? eol : "") + fullLines.join(eol) + eol;
        edit.insert(targetUri, lastLine.range.end, payload);
        highlightStart = insertAfter + (needsLeadingEol ? 1 : 0) + prefix.length;
        highlightEnd = highlightStart + rawLines.length - 1;
      } else {
        const pos = new vscode.Position(insertAfter, 0);
        edit.insert(targetUri, pos, fullLines.join(eol) + eol);
        highlightStart = insertAfter + 1 + prefix.length;
        highlightEnd = highlightStart + rawLines.length - 1;
      }
    } else if (patch.action === "replace") {
      const sIdx = Math.max(
        0,
        Math.min(doc.lineCount - 1, (Number(patch.startLine) || 1) - 1)
      );
      const eIdx = Math.max(
        sIdx,
        Math.min(doc.lineCount - 1, (Number(patch.endLine) || sIdx + 1) - 1)
      );
      const repLines = String(patch.text || "").split(/\r?\n/);
      const range = new vscode.Range(
        new vscode.Position(sIdx, 0),
        doc.lineAt(eIdx).range.end
      );
      edit.replace(targetUri, range, repLines.join(eol));
      highlightStart = sIdx + 1;
      highlightEnd = sIdx + repLines.length;
    } else if (patch.action === "delete") {
      const sIdx = Math.max(
        0,
        Math.min(doc.lineCount - 1, (Number(patch.startLine) || 1) - 1)
      );
      const eIdx = Math.max(
        sIdx,
        Math.min(doc.lineCount - 1, (Number(patch.endLine) || sIdx + 1) - 1)
      );
      if (patch.replaceWithPass) {
        const indent = String(patch.indent || "    ");
        const range = new vscode.Range(
          new vscode.Position(sIdx, 0),
          doc.lineAt(eIdx).range.end
        );
        edit.replace(targetUri, range, `${indent}pass`);
      } else {
        const endRangePos =
          eIdx + 1 < doc.lineCount
            ? new vscode.Position(eIdx + 1, 0)
            : doc.lineAt(eIdx).range.end;
        const startRangePos =
          eIdx + 1 >= doc.lineCount && sIdx > 0
            ? doc.lineAt(sIdx - 1).range.end
            : new vscode.Position(sIdx, 0);
        edit.delete(targetUri, new vscode.Range(startRangePos, endRangePos));
      }
      highlightStart = Math.max(1, sIdx);
      highlightEnd = highlightStart;
    } else {
      return;
    }

    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) {
      vscode.window.showErrorMessage("Could not apply diff edit to Python file.");
      return;
    }
    await doc.save();
    await jumpToSource(resolvedTarget, highlightStart, highlightEnd, true);
    if (activeFile) {
      await runAnalysis(activeFile);
    }
  }

  async function openNativeVscodeDiff(targetFile) {
    const resolvedTarget = path.resolve(targetFile || activeFile || "");
    if (!resolvedTarget || !fs.existsSync(resolvedTarget)) return;

    let stage = null;
    try {
      if (diffMode === "snapshot") {
        const snap = getSnapshotForFile(resolvedTarget);
        if (snap) stage = stageSnapshotToTemp(snap);
      } else if (diffMode === "git") {
        stage = await stageGitHeadToTemp(resolvedTarget, analyzedFilePaths);
      } else {
        const snap = getSnapshotForFile(resolvedTarget);
        if (snap) {
          stage = stageSnapshotToTemp(snap);
        } else {
          stage = await stageGitHeadToTemp(resolvedTarget, analyzedFilePaths).catch(() => null);
        }
      }
    } catch (_) {
      stage = null;
    }

    if (!stage || !fs.existsSync(stage.beforeFile)) {
      vscode.window.showInformationMessage(
        "No Baseline Snapshot or Git HEAD version available to diff yet. Click 'Snapshot' first."
      );
      return;
    }

    const previewTmp = path.join(
      os.tmpdir(),
      `cfe_before_${path.basename(resolvedTarget)}`
    );
    fs.copyFileSync(stage.beforeFile, previewTmp);
    stage.cleanup();

    await vscode.commands.executeCommand(
      "vscode.diff",
      vscode.Uri.file(previewTmp),
      vscode.Uri.file(resolvedTarget),
      `Before ↔ After: ${path.basename(resolvedTarget)}`
    );
  }

  async function exportStandalonePreview() {
    if (!latestGraph) {
      vscode.window.showInformationMessage(
        "No analyzed flow graph is currently loaded to export."
      );
      return;
    }
    const baseName = activeFile
      ? path.basename(activeFile, path.extname(activeFile))
      : "flow";
    const defaultUri = vscode.Uri.file(
      path.join(
        activeFile ? path.dirname(activeFile) : getWorkspaceRoot(activeFile),
        `preview_${baseName}.html`
      )
    );
    const saveUri = await vscode.window.showSaveDialog({
      defaultUri,
      filters: { "HTML Preview": ["html"] },
      saveLabel: "Export Standalone Flow Preview"
    });
    if (!saveUri) {
      return;
    }

    const mediaDir = path.join(context.extensionPath, "media");
    const htmlTpl = fs.readFileSync(path.join(mediaDir, "webview.html"), "utf8");
    const cssText = fs.readFileSync(path.join(mediaDir, "webview.css"), "utf8");
    const jsText = fs.readFileSync(path.join(mediaDir, "webview.js"), "utf8");

    const safeJson = escapeJsonForHtmlScript(JSON.stringify(latestGraph));
    const initialScript =
      `<script nonce="preview">` +
      `window.__CODE_FLOW_MOCK_API__ = { postMessage(m) { (window.__CODE_FLOW_POSTED_MESSAGES__ = window.__CODE_FLOW_POSTED_MESSAGES__ || []).push(m); } };` +
      `window.__INITIAL_FLOW_GRAPH__ = ${safeJson};` +
      `</script>`;

    const rendered = substituteTokens(htmlTpl, {
      "{{CSP_META}}": "",
      "{{NONCE}}": "preview",
      "{{STYLE_URI}}": `<style>\n${cssText}\n</style>`,
      "{{INITIAL_DATA_SCRIPT}}": initialScript,
      "{{SCRIPT_URI}}": `<script nonce="preview">\n${jsText}\n</script>`
    });

    fs.writeFileSync(saveUri.fsPath, rendered, "utf8");
    vscode.window.showInformationMessage(
      `Exported standalone preview to ${saveUri.fsPath}`
    );
  }

  function buildWebviewStatePayload(resolvedTarget, interpDisplayPath) {
    const snap = getSnapshotForFile(resolvedTarget);
    return {
      followImports,
      diffMode,
      strictContracts,
      hasSnapshot: Boolean(snap),
      snapshotAt: snap ? snap.timestamp : null,
      diffNotice: latestDiffNotice,
      activeFile: resolvedTarget,
      interpreter: interpDisplayPath,
      savedSandbox: getSavedSandboxForFile(resolvedTarget)
    };
  }

  async function runAnalysis(targetFile) {
    if (!targetFile) {
      return;
    }
    const resolvedTarget = path.resolve(targetFile);
    const isDirTarget =
      fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isDirectory();
    activeFile = resolvedTarget;
    const reqId = ++analysisRequestId;
    latestDiffNotice = "";

    if (panel) {
      panel.title = `Code Flow: ${path.basename(resolvedTarget)}`;
    }
    postMessageSafe({ type: "loading", file: resolvedTarget });

    let interp;
    try {
      interp = await discoverPythonInterpreter(resolvedTarget);
    } catch (err) {
      if (reqId !== analysisRequestId) {
        return;
      }
      postMessageSafe({
        type: "analysisError",
        message: "Python interpreter discovery failed.",
        file: resolvedTarget,
        details: err && err.message ? err.message : String(err)
      });
      return;
    }

    if (reqId !== analysisRequestId) {
      return;
    }

    const analyzerScript = path.join(
      context.extensionPath,
      "python",
      "ast_analyzer.py"
    );
    const differScript = path.join(
      context.extensionPath,
      "python",
      "graph_diff.py"
    );

    if (!fs.existsSync(analyzerScript)) {
      postMessageSafe({
        type: "analysisError",
        message: "AST analyzer script not found.",
        file: resolvedTarget,
        details: `Expected analyzer at ${analyzerScript}`
      });
      return;
    }

    let stagedBaseline = null;
    let useDiff = false;

    if (diffMode === "snapshot") {
      const snap = getSnapshotForFile(resolvedTarget);
      if (snap && fs.existsSync(differScript)) {
        stagedBaseline = stageSnapshotToTemp(snap);
        useDiff = fs.existsSync(stagedBaseline.beforeFile);
      } else {
        latestDiffNotice =
          "No Baseline Snapshot pinned for this file yet — click 'Snapshot' before running an agent edit.";
      }
    } else if (diffMode === "git") {
      if (fs.existsSync(differScript)) {
        try {
          stagedBaseline = await stageGitHeadToTemp(
            resolvedTarget,
            analyzedFilePaths
          );
          if (stagedBaseline && fs.existsSync(stagedBaseline.beforeFile)) {
            useDiff = true;
          } else {
            latestDiffNotice =
              "File is not committed in Git HEAD yet — use 'Snapshot' to compare Before vs After.";
          }
        } catch (_) {
          latestDiffNotice =
            "Workspace is not inside a Git repository (or Git HEAD unavailable) — use 'Snapshot' instead.";
        }
      }
    }

    const args = useDiff
      ? [
          ...interp.argsPrefix,
          differScript,
          "--before",
          stagedBaseline.beforeFile,
          "--after",
          resolvedTarget,
          "--before-root",
          stagedBaseline.beforeRoot,
          "--after-root",
          stagedBaseline.afterRoot,
          "--diff-mode",
          diffMode
        ]
      : [...interp.argsPrefix, analyzerScript, "--file", resolvedTarget];

    if (useDiff && strictContracts) {
      args.push("--strict-contracts");
    }
    if (followImports) {
      args.push("--follow-imports");
    }

    try {
      const { stdout, stderr } = await execFileAsync(interp.command, args, {
        maxBuffer: 20 * 1024 * 1024,
        timeout: 30000,
        windowsHide: true,
        cwd: isDirTarget ? resolvedTarget : path.dirname(resolvedTarget)
      });

      if (reqId !== analysisRequestId) {
        return;
      }

      let graph;
      try {
        graph = JSON.parse(stdout);
      } catch (parseErr) {
        postMessageSafe({
          type: "analysisError",
          message: "Failed to parse FlowGraph JSON.",
          file: resolvedTarget,
          details: `${parseErr.message}\n${stderr || stdout.slice(0, 600)}`
        });
        return;
      }

      const nextAnalyzed = new Set([normalizePathKey(resolvedTarget)]);
      const nextPaths = [resolvedTarget];
      if (Array.isArray(graph.analyzedFiles)) {
        for (const f of graph.analyzedFiles) {
          if (typeof f === "string" && f.length > 0) {
            const k = normalizePathKey(f);
            if (!nextAnalyzed.has(k)) {
              nextAnalyzed.add(k);
              nextPaths.push(path.resolve(f));
            }
          }
        }
      }
      const nextHashes = new Map();
      for (const f of nextPaths) {
        const digest = computeFileSha256(f);
        if (digest) {
          nextHashes.set(normalizePathKey(f), digest);
        }
      }
      analyzedFiles = nextAnalyzed;
      analyzedFilePaths = nextPaths;
      lastContentHashes = nextHashes;
      latestGraph = graph;
      latestInterpreter = interp.displayPath;

      postMessageSafe({
        type: "graphData",
        payload: graph,
        state: buildWebviewStatePayload(resolvedTarget, interp.displayPath)
      });
      const layoutPayload = loadLayoutFilePayload(resolvedTarget);
      if (layoutPayload) {
        postMessageSafe({ type: "layoutFile", payload: layoutPayload });
      }
      const blueprintPayload = loadBlueprintForWorkspace(resolvedTarget);
      if (blueprintPayload) {
        postMessageSafe({ type: "blueprintData", payload: blueprintPayload });
      }
    } catch (err) {
      if (reqId !== analysisRequestId) {
        return;
      }
      const details = [err && err.stderr, err && err.message]
        .filter(Boolean)
        .join("\n");
      postMessageSafe({
        type: "analysisError",
        message: "Python AST analysis failed.",
        file: resolvedTarget,
        details
      });
    } finally {
      if (stagedBaseline && typeof stagedBaseline.cleanup === "function") {
        stagedBaseline.cleanup();
      }
    }
  }

  function ensurePanel(targetFile) {
    const title = targetFile
      ? `Code Flow: ${path.basename(targetFile)}`
      : "Code Flow Explorer";

    if (panel) {
      panel.title = title;
      panel.reveal(vscode.ViewColumn.Beside, true);
      return panel;
    }

    panel = vscode.window.createWebviewPanel(
      "codeFlowExplorer",
      title,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.file(path.join(context.extensionPath, "media")),
          vscode.Uri.file(path.join(context.extensionPath, "webview-ui", "dist"))
        ]
      }
    );

    const iconPath = vscode.Uri.file(
      path.join(context.extensionPath, "media", "icon.svg")
    );
    panel.iconPath = { light: iconPath, dark: iconPath };
    panel.webview.html = renderWebviewHtml(panel.webview);

    const messageDisposable = panel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || typeof msg.type !== "string") {
        return;
      }
      switch (msg.type) {
        case "ready":
          if (
            latestGraph &&
            activeFile &&
            normalizePathKey(latestGraph.rootFile) === normalizePathKey(activeFile)
          ) {
            postMessageSafe({
              type: "graphData",
              payload: latestGraph,
              state: buildWebviewStatePayload(activeFile, latestInterpreter)
            });
            const layoutPayload = loadLayoutFilePayload(activeFile);
            if (layoutPayload) {
              postMessageSafe({ type: "layoutFile", payload: layoutPayload });
            }
            const blueprintPayload = loadBlueprintForWorkspace(activeFile);
            if (blueprintPayload) {
              postMessageSafe({ type: "blueprintData", payload: blueprintPayload });
            }
          } else if (activeFile) {
            await runAnalysis(activeFile);
          }
          break;

        case "toggleFollowImports":
          followImports = Boolean(msg.followImports);
          if (activeFile) {
            await runAnalysis(activeFile);
          }
          break;

        case "pinSnapshot":
          if (activeFile) {
            const snap = await pinSnapshotForFile(activeFile);
            if (snap) {
              diffMode = "snapshot";
              vscode.window.setStatusBarMessage(
                `Code Flow: Pinned Baseline Snapshot for ${path.basename(activeFile)}`,
                3500
              );
              await runAnalysis(activeFile);
            }
          }
          break;

        case "setDiffMode":
          if (["off", "snapshot", "git"].includes(msg.diffMode)) {
            diffMode = msg.diffMode;
            if (activeFile) {
              await runAnalysis(activeFile);
            }
          }
          break;

        case "setStrictContracts":
          strictContracts = Boolean(msg.strictContracts);
          if (activeFile) {
            await runAnalysis(activeFile);
          }
          break;

        case "saveLayoutFile":
          saveLayoutFilePayload(
            msg.rootFile || activeFile,
            msg.layout || msg.payload
          );
          break;

        case "saveBlueprint":
          saveBlueprintForWorkspace(
            msg.rootFile || activeFile,
            msg.blueprint || msg.payload
          );
          break;

        case "reviewBlueprint":
          await runBlueprintCommand(
            "review",
            msg.rootFile || activeFile,
            msg.blueprint || msg.payload
          );
          break;

        case "verifyBlueprint":
          await runBlueprintCommand(
            "verify",
            msg.rootFile || activeFile,
            msg.blueprint || msg.payload
          );
          break;

        case "applyDiffAction":
          await applyDiffPatchAction(msg.patch);
          break;

        case "openVscodeDiff":
          await openNativeVscodeDiff(msg.file || activeFile);
          break;

        case "saveSandboxState":
          await saveSandboxForFile(msg.rootFile || activeFile, msg.sandbox);
          break;

        case "jumpToSource":
          await jumpToSource(msg.file || activeFile, msg.line, msg.endLine, false);
          break;

        case "refresh":
          if (activeFile) {
            await runAnalysis(activeFile);
          }
          break;

        case "pickFile": {
          const picked = await vscode.window.showOpenDialog({
            canSelectMany: false,
            filters: { "Python Files": ["py"] },
            openLabel: "Analyze Python File"
          });
          if (picked && picked.length > 0 && picked[0].fsPath) {
            await runAnalysis(picked[0].fsPath);
          }
          break;
        }

        case "exportPreview":
          await exportStandalonePreview();
          break;

        default:
          break;
      }
    });

    panel.onDidDispose(() => {
      messageDisposable.dispose();
      panel = undefined;
    });

    return panel;
  }

  async function pickPythonFileDialog() {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { "Python Files": ["py"] },
      openLabel: "Open in Code Flow Explorer"
    });
    return picked && picked.length > 0 ? picked[0].fsPath : undefined;
  }

  const openPanelCmd = vscode.commands.registerCommand(
    "codeFlowExplorer.openPanel",
    async (uri) => {
      let targetFile = undefined;
      if (uri && uri.fsPath) {
        targetFile = uri.fsPath;
      } else {
        const editor = vscode.window.activeTextEditor;
        if (editor && editor.document && editor.document.languageId === "python") {
          targetFile = editor.document.uri.fsPath;
        } else if (activeFile) {
          targetFile = activeFile;
        }
      }

      if (!targetFile) {
        targetFile = await pickPythonFileDialog();
      }
      if (!targetFile) {
        vscode.window.showInformationMessage(
          "Open or select a Python (.py) file to inspect its control and data flow."
        );
        return;
      }

      ensurePanel(targetFile);
      await runAnalysis(targetFile);
    }
  );

  const openFolderCmd = vscode.commands.registerCommand(
    "codeFlowExplorer.openFolder",
    async (uri) => {
      let targetDir = undefined;
      if (uri && uri.fsPath) {
        targetDir = uri.fsPath;
      } else {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          canSelectFiles: false,
          canSelectFolders: true,
          openLabel: "Open Folder in Code Flow Explorer"
        });
        if (picked && picked.length > 0 && picked[0].fsPath) {
          targetDir = picked[0].fsPath;
        }
      }

      if (!targetDir) {
        vscode.window.showInformationMessage(
          "Select a folder to analyze in Code Flow Explorer."
        );
        return;
      }

      ensurePanel(targetDir);
      await runAnalysis(targetDir);
    }
  );

  const refreshCmd = vscode.commands.registerCommand(
    "codeFlowExplorer.refresh",
    async () => {
      let targetFile = activeFile;
      if (!targetFile) {
        const editor = vscode.window.activeTextEditor;
        if (editor && editor.document && editor.document.languageId === "python") {
          targetFile = editor.document.uri.fsPath;
        }
      }
      if (!targetFile) {
        vscode.window.showInformationMessage(
          "No active Python file to refresh in Code Flow Explorer."
        );
        return;
      }
      ensurePanel(targetFile);
      await runAnalysis(targetFile);
    }
  );

  const pinSnapshotCmd = vscode.commands.registerCommand(
    "codeFlowExplorer.pinSnapshot",
    async () => {
      let targetFile = activeFile;
      if (!targetFile) {
        const editor = vscode.window.activeTextEditor;
        if (editor && editor.document && editor.document.languageId === "python") {
          targetFile = editor.document.uri.fsPath;
        }
      }
      if (!targetFile) {
        vscode.window.showInformationMessage(
          "Open a Python (.py) file first to pin a Baseline Snapshot."
        );
        return;
      }
      ensurePanel(targetFile);
      await pinSnapshotForFile(targetFile);
      diffMode = "snapshot";
      vscode.window.showInformationMessage(
        `Pinned Baseline Snapshot for ${path.basename(targetFile)}. Any agent edits will now highlight Before vs After.`
      );
      await runAnalysis(targetFile);
    }
  );

  const saveWatcher = vscode.workspace.onDidSaveTextDocument((doc) => {
    const autoRefresh = vscode.workspace
      .getConfiguration("codeFlowExplorer")
      .get("autoRefreshOnSave", true);
    if (!autoRefresh || !panel || !activeFile) {
      return;
    }
    const savedPath = doc.uri.fsPath;
    const savedKey = normalizePathKey(savedPath);
    if (!analyzedFiles.has(savedKey)) {
      return;
    }
    const newHash = computeFileSha256(savedPath);
    if (newHash && lastContentHashes.get(savedKey) === newHash) {
      return;
    }
    if (saveDebounceTimer) {
      clearTimeout(saveDebounceTimer);
    }
    saveDebounceTimer = setTimeout(async () => {
      saveDebounceTimer = null;
      if (!panel || !activeFile) {
        return;
      }
      await runAnalysis(activeFile);
    }, 250);
  });

  const editorWatcher = vscode.window.onDidChangeActiveTextEditor(
    async (editor) => {
      if (!editor || !panel) {
        return;
      }
      if (!editor.document || editor.document.languageId !== "python") {
        return;
      }
      const nextFile = editor.document.uri.fsPath;
      if (!nextFile || normalizePathKey(nextFile) === normalizePathKey(activeFile)) {
        return;
      }
      await runAnalysis(nextFile);
    }
  );

  const configWatcher = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("codeFlowExplorer.pythonPath")) {
      cachedInterpreter = null;
    }
  });

  context.subscriptions.push(
    openPanelCmd,
    openFolderCmd,
    refreshCmd,
    pinSnapshotCmd,
    saveWatcher,
    editorWatcher,
    configWatcher,
    {
      dispose: () => {
        if (saveDebounceTimer) {
          clearTimeout(saveDebounceTimer);
          saveDebounceTimer = null;
        }
        if (highlightTimer) {
          clearTimeout(highlightTimer);
          highlightTimer = null;
        }
      }
    }
  );
}

function deactivate() {}

module.exports = {
  activate,
  deactivate
};
