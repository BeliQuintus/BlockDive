(function () {
  "use strict";

  const vscode =
    typeof acquireVsCodeApi === "function"
      ? acquireVsCodeApi()
      : window.__CODE_FLOW_MOCK_API__ || { postMessage: function () {} };

  const SVG_NS = "http://www.w3.org/2000/svg";
  const GRID_SIZE = 12;

  const KIND_META = {
    library: { short: "LIB", fill: "#0c2233", stroke: "#38bdf8", badge: "#38bdf8", badgeText: "#082f49" },
    ext_input: { short: "IN", fill: "#0b261d", stroke: "#22c55e", badge: "#4ade80", badgeText: "#052e16" },
    ext_output: { short: "OUT", fill: "#2a1b0d", stroke: "#fb923c", badge: "#fb923c", badgeText: "#431407" },
    folder: { short: "PKG", fill: "#0e2226", stroke: "#2dd4bf", badge: "#5eead4", badgeText: "#042f2e" },
    module: { short: "MOD", fill: "#111b2a", stroke: "#60a5fa", badge: "#93c5fd", badgeText: "#0f172a" },
    class: { short: "CLS", fill: "#171c2e", stroke: "#818cf8", badge: "#a5b4fc", badgeText: "#1e1b4b" },
    function: { short: "FN", fill: "#13202c", stroke: "#38bdf8", badge: "#7dd3fc", badgeText: "#0c4a6e" },
    method: { short: "MTH", fill: "#181d30", stroke: "#a78bfa", badge: "#c4b5fd", badgeText: "#2e1065" },
    logic_step: { short: "STEP", fill: "#161e29", stroke: "#64748b", badge: "#cbd5e1", badgeText: "#0f172a" }
  };

  const SUBKIND_SHORT = {
    params: "PAR",
    decision: "IF",
    loop: "LOOP",
    try_block: "TRY",
    call_step: "CALL",
    state_update: "STATE",
    compute_group: "CALC",
    return_step: "RET"
  };

  const ANNOT_THEMES = [
    { name: "blue", stroke: "#38bdf8", fill: "rgba(56, 189, 248, 0.09)", noteFill: "rgba(12, 34, 51, 0.94)", text: "#bae6fd" },
    { name: "emerald", stroke: "#22c55e", fill: "rgba(34, 197, 94, 0.09)", noteFill: "rgba(11, 38, 29, 0.94)", text: "#bbf7d0" },
    { name: "amber", stroke: "#f59e0b", fill: "rgba(245, 158, 11, 0.10)", noteFill: "rgba(45, 29, 11, 0.95)", text: "#fde68a" },
    { name: "purple", stroke: "#c084fc", fill: "rgba(192, 132, 252, 0.10)", noteFill: "rgba(36, 18, 54, 0.94)", text: "#e9d5ff" },
    { name: "rose", stroke: "#fb7185", fill: "rgba(251, 113, 133, 0.10)", noteFill: "rgba(51, 16, 28, 0.94)", text: "#fecdd3" }
  ];

  const state = {
    rawGraph: null,
    graphState: null,
    nodeById: new Map(),
    parentById: new Map(),
    maxObservedDepth: 0,
    maxSlider: 4,
    detailLevel: 3,
    expandedIds: new Set(),
    followImports: false,
    diffMode: "off",
    hasSnapshot: false,
    diffFocusOnly: false,
    strictContracts: false,
    deletedCycleIdx: 0,
    focusNodeId: null,
    selectedNodeId: null,
    selectedAnnotId: null,
    hoveredNodeId: null,
    lastRootFile: null,
    filters: {
      library_feed: true,
      call_control: true,
      state_feedback: true,
      io: true
    },
    // Visual Sandbox Manipulation State (persisted per rootFile)
    snapToGrid: false,
    userOffsets: new Map(), // stableKey -> { dx, dy }
    userSizes: new Map(),   // stableKey -> { w, h }
    hiddenKeys: new Set(),  // hiddenKey -> label stored in hiddenLabels
    hiddenLabels: new Map(),
    acceptedDiffKeys: new Set(), // diffKey -> true (confirmed deletions / reviewed items)
    annotations: [], // Array<{ id, type: "group" | "note", x, y, w, h, text, themeIdx }>
    inspectorGeom: null, // { left, top, width, height } or null (docked top-right)

    panZoom: { x: 24, y: 24, scale: 1 },
    lastBounds: { minX: 0, minY: 0, width: 800, height: 500 },
    lastRendered: null,

    // Active pointer interaction
    interaction: null,
    lastPointerDragged: false,
    editingAnnotId: null,
    persistTimer: null
  };

  const dom = {};

  function cacheDom() {
    dom.activeFileLabel = document.getElementById("active-file-label");
    dom.summaryPills = document.getElementById("summary-pills");
    dom.btnPinSnapshot = document.getElementById("btn-pin-snapshot");
    dom.selectDiffMode = document.getElementById("select-diff-mode");
    dom.diffSummaryPills = document.getElementById("diff-summary-pills");
    dom.btnDiffFocus = document.getElementById("btn-diff-focus");

    dom.btnFollowImports = document.getElementById("btn-follow-imports");
    dom.btnFit = document.getElementById("btn-fit");
    dom.btnRefresh = document.getElementById("btn-refresh");
    dom.btnOpenFile = document.getElementById("btn-open-file");
    dom.breadcrumbs = document.getElementById("breadcrumbs");

    dom.btnSnapGrid = document.getElementById("btn-snap-grid");
    dom.btnAddGroup = document.getElementById("btn-add-group");
    dom.btnAddNote = document.getElementById("btn-add-note");
    dom.btnHiddenPill = document.getElementById("btn-hidden-pill");
    dom.hiddenPopover = document.getElementById("hidden-popover");
    dom.hiddenList = document.getElementById("hidden-list");
    dom.btnShowAllHidden = document.getElementById("btn-show-all-hidden");
    dom.btnResetLayout = document.getElementById("btn-reset-layout");

    dom.detailSlider = document.getElementById("detail-slider");
    dom.detailLabel = document.getElementById("detail-label");
    dom.filterButtons = Array.from(document.querySelectorAll(".cfe-filter-btn"));
    dom.statusBanner = document.getElementById("status-banner");
    dom.canvasWrap = document.getElementById("canvas-wrap");
    dom.svg = document.getElementById("flow-svg");
    dom.viewport = document.getElementById("viewport-transform");
    dom.layerAnnotations = document.getElementById("layer-annotations");
    dom.layerContainers = document.getElementById("layer-containers");
    dom.layerEdges = document.getElementById("layer-edges");
    dom.layerNodes = document.getElementById("layer-nodes");
    dom.emptyState = document.getElementById("empty-state");

    dom.inlineEditorWrap = document.getElementById("inline-editor-wrap");
    dom.inlineEditorInput = document.getElementById("inline-editor-input");

    dom.inspectorCard = document.getElementById("inspector-card");
    dom.inspectorHeader = document.getElementById("inspector-header");
    dom.inspectorResizeGrip = document.getElementById("inspector-resize-grip");
    dom.inspectorClose = document.getElementById("inspector-close");
    dom.inspKind = document.getElementById("insp-kind-badge");
    dom.inspSubkind = document.getElementById("insp-subkind-badge");
    dom.inspDiffBadge = document.getElementById("insp-diff-badge");
    dom.inspImp = document.getElementById("insp-importance-badge");
    dom.inspLabel = document.getElementById("insp-label");
    dom.inspQname = document.getElementById("insp-qname");
    dom.inspLocation = document.getElementById("insp-location");

    dom.inspDiffWrap = document.getElementById("insp-diff-wrap");
    dom.inspDiffTitle = document.getElementById("insp-diff-title");
    dom.inspDiffSummary = document.getElementById("insp-diff-summary");
    dom.inspDiffCode = document.getElementById("insp-diff-code");
    dom.inspBtnVscodeDiff = document.getElementById("insp-btn-vscode-diff");
    dom.inspBtnRestore = document.getElementById("insp-btn-restore");
    dom.inspBtnRevert = document.getElementById("insp-btn-revert");
    dom.inspBtnRemoveAdded = document.getElementById("insp-btn-remove-added");
    dom.inspBtnConfirmDiff = document.getElementById("insp-btn-confirm-diff");

    dom.inspSigWrap = document.getElementById("insp-signature-wrap");
    dom.inspSig = document.getElementById("insp-signature");
    dom.inspDocWrap = document.getElementById("insp-docstring-wrap");
    dom.inspDoc = document.getElementById("insp-docstring");
    dom.inspIoWrap = document.getElementById("insp-io-wrap");
    dom.inspInputs = document.getElementById("insp-inputs");
    dom.inspOutputs = document.getElementById("insp-outputs");
    dom.inspStateWrap = document.getElementById("insp-state-wrap");
    dom.inspStateReads = document.getElementById("insp-state-reads");
    dom.inspStateWrites = document.getElementById("insp-state-writes");
    dom.inspCallsWrap = document.getElementById("insp-calls-wrap");
    dom.inspCalls = document.getElementById("insp-calls");
    dom.inspMetrics = document.getElementById("insp-metrics");
    dom.inspBtnJump = document.getElementById("insp-btn-jump");
    dom.inspBtnExpand = document.getElementById("insp-btn-expand");
    dom.inspBtnFocus = document.getElementById("insp-btn-focus");
    dom.inspBtnHide = document.getElementById("insp-btn-hide");
    dom.inspBtnResetNode = document.getElementById("insp-btn-reset-node");
  }

  function svgEl(tag, attrs, text) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        if (attrs[key] !== undefined && attrs[key] !== null) {
          el.setAttribute(key, String(attrs[key]));
        }
      }
    }
    if (text !== undefined && text !== null) {
      el.textContent = String(text);
    }
    return el;
  }

  function baseName(filePath) {
    if (!filePath || typeof filePath !== "string") return "";
    const parts = filePath.replace(/\\/g, "/").split("/");
    return parts[parts.length - 1] || filePath;
  }

  function truncate(str, maxLen) {
    const s = String(str || "");
    if (s.length <= maxLen) return s;
    return s.slice(0, Math.max(1, maxLen - 1)) + "…";
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function snapVal(val) {
    return state.snapToGrid ? Math.round(val / GRID_SIZE) * GRID_SIZE : Math.round(val);
  }

  function stableSymbolId(node) {
    if (!node) return "";
    const f = baseName(node.file || "");
    const kind = node.kind || "node";
    const sub = node.subkind || "";
    const q = node.qualifiedName || node.label || node.id || "";
    const ghostFlag = node.isGhostDeleted ? "ghost::" : "";
    return `${ghostFlag}${f}::${kind}::${sub}::${q}`;
  }

  function stableLayoutKey(node) {
    const focusScope = state.focusNodeId ? stableSymbolId(state.nodeById.get(state.focusNodeId)) : "root";
    const proj = node && node.isProjected ? `proj_${node.columnRole}::` : "";
    return `${focusScope}::${proj}${stableSymbolId(node)}`;
  }

  function depthStyle(depth, kind) {
    const d = Math.max(0, depth || 0);
    const hueShift = (d * 24) % 360;
    const baseHue =
      kind === "folder" ? 176 : kind === "class" ? 235 : kind === "module" ? 214 : kind === "method" ? 255 : 204;
    const h = (baseHue + Math.round(hueShift * 0.35)) % 360;
    const light = Math.min(20, 9 + d * 1.4);
    const borderLight = Math.min(62, 38 + d * 3.5);
    const headerLight = Math.min(25, 13 + d * 1.6);
    return {
      fill: `hsl(${h}, 30%, ${light}%)`,
      headerFill: `hsl(${h}, 34%, ${headerLight}%)`,
      stroke: `hsl(${h}, 60%, ${borderLight}%)`
    };
  }

  function serializeSandbox() {
    return {
      snapToGrid: Boolean(state.snapToGrid),
      userOffsets: Array.from(state.userOffsets.entries()),
      userSizes: Array.from(state.userSizes.entries()),
      hiddenEntries: Array.from(state.hiddenKeys).map((k) => [k, state.hiddenLabels.get(k) || k]),
      acceptedDiffKeys: Array.from(state.acceptedDiffKeys),
      annotations: state.annotations.slice(),
      inspectorGeom: state.inspectorGeom
    };
  }

  function restoreSandboxObject(obj) {
    state.userOffsets.clear();
    state.userSizes.clear();
    state.hiddenKeys.clear();
    state.hiddenLabels.clear();
    state.acceptedDiffKeys.clear();
    state.annotations = [];

    if (!obj || typeof obj !== "object") {
      syncSnapGridUI();
      syncHiddenPillUI();
      return;
    }

    if (typeof obj.snapToGrid === "boolean") {
      state.snapToGrid = obj.snapToGrid;
    }
    if (Array.isArray(obj.userOffsets)) {
      for (const pair of obj.userOffsets) {
        if (Array.isArray(pair) && pair.length === 2 && pair[1]) {
          state.userOffsets.set(String(pair[0]), {
            dx: Number(pair[1].dx) || 0,
            dy: Number(pair[1].dy) || 0
          });
        }
      }
    }
    if (Array.isArray(obj.userSizes)) {
      for (const pair of obj.userSizes) {
        if (Array.isArray(pair) && pair.length === 2 && pair[1]) {
          state.userSizes.set(String(pair[0]), {
            w: Number(pair[1].w) || 184,
            h: Number(pair[1].h) || 58
          });
        }
      }
    }
    if (Array.isArray(obj.hiddenEntries)) {
      for (const pair of obj.hiddenEntries) {
        if (Array.isArray(pair) && pair.length >= 1) {
          const k = String(pair[0]);
          state.hiddenKeys.add(k);
          state.hiddenLabels.set(k, String(pair[1] || k));
        }
      }
    }
    if (Array.isArray(obj.acceptedDiffKeys)) {
      for (const k of obj.acceptedDiffKeys) {
        state.acceptedDiffKeys.add(String(k));
      }
    }
    if (Array.isArray(obj.annotations)) {
      state.annotations = obj.annotations
        .filter((a) => a && typeof a === "object" && a.id)
        .map((a) => ({
          id: String(a.id),
          type: a.type === "note" ? "note" : "group",
          x: Number(a.x) || 0,
          y: Number(a.y) || 0,
          w: Math.max(140, Number(a.w) || 240),
          h: Math.max(70, Number(a.h) || 140),
          text: String(a.text || (a.type === "note" ? "Note..." : "Subsystem Group")),
          themeIdx: clamp(Number(a.themeIdx) || 0, 0, ANNOT_THEMES.length - 1)
        }));
    }
    if (obj.inspectorGeom && typeof obj.inspectorGeom === "object") {
      state.inspectorGeom = {
        left: Number(obj.inspectorGeom.left),
        top: Number(obj.inspectorGeom.top),
        width: Number(obj.inspectorGeom.width) || 356,
        height: obj.inspectorGeom.height ? Number(obj.inspectorGeom.height) : null
      };
      applyInspectorGeometry();
    }

    syncSnapGridUI();
    syncHiddenPillUI();
  }

  function schedulePersistSandbox() {
    if (state.persistTimer) {
      clearTimeout(state.persistTimer);
    }
    state.persistTimer = setTimeout(function () {
      state.persistTimer = null;
      const rootFile = (state.rawGraph && state.rawGraph.rootFile) || state.lastRootFile || "";
      const payload = serializeSandbox();
      try {
        if (rootFile && typeof localStorage !== "undefined") {
          localStorage.setItem("cfe_sandbox::" + rootFile, JSON.stringify(payload));
        }
      } catch (_) {
        // Ignore sandboxed storage failure
      }
      if (rootFile) {
        vscode.postMessage({
          type: "saveSandboxState",
          rootFile,
          sandbox: payload
        });
      }
    }, 180);
  }

  function loadPersistedSandboxForRoot(rootFile, hostSavedSandbox) {
    if (hostSavedSandbox && typeof hostSavedSandbox === "object") {
      restoreSandboxObject(hostSavedSandbox);
      return;
    }
    try {
      if (rootFile && typeof localStorage !== "undefined") {
        const raw = localStorage.getItem("cfe_sandbox::" + rootFile);
        if (raw) {
          restoreSandboxObject(JSON.parse(raw));
          return;
        }
      }
    } catch (_) {
      // Ignore storage access exception
    }
    restoreSandboxObject(null);
  }

  function setStatusBanner(mode, title, items) {
    if (!dom.statusBanner) return;
    dom.statusBanner.className = "cfe-status-banner";
    dom.statusBanner.replaceChildren();
    if (!mode) {
      dom.statusBanner.classList.add("is-hidden");
      return;
    }
    dom.statusBanner.classList.add("is-" + mode);
    const wrap = document.createElement("div");
    wrap.className = "cfe-status-list";
    const head = document.createElement("strong");
    head.textContent = title || "";
    wrap.appendChild(head);
    if (Array.isArray(items)) {
      for (const item of items) {
        const line = document.createElement("div");
        line.className = "cfe-status-item";
        line.textContent = item;
        wrap.appendChild(line);
      }
    }
    dom.statusBanner.appendChild(wrap);
  }

  function indexGraph(graph) {
    state.nodeById = new Map();
    state.parentById = new Map();
    let maxDepth = 0;

    function visit(node, parentId, fallbackDepth) {
      if (!node || !node.id) return;
      const d = typeof node.depth === "number" ? node.depth : fallbackDepth;
      if (d > maxDepth) maxDepth = d;
      state.nodeById.set(node.id, node);
      state.parentById.set(node.id, parentId);
      const children = Array.isArray(node.children) ? node.children : [];
      for (const child of children) {
        visit(child, node.id, d + 1);
      }
    }

    const roots = Array.isArray(graph && graph.nodes) ? graph.nodes : [];
    for (const root of roots) {
      visit(root, null, 0);
    }

    const summaryMax =
      graph && graph.summary && typeof graph.summary.maxDepthObserved === "number"
        ? graph.summary.maxDepthObserved
        : 0;
    state.maxObservedDepth = Math.max(maxDepth, summaryMax);
    state.maxSlider = Math.max(4, state.maxObservedDepth + 1);
  }

  function applyDetailLevel(level) {
    const lvl = clamp(Number(level) || 1, 1, state.maxSlider);
    state.detailLevel = lvl;
    const expandBeforeDepth = lvl - 1;
    state.expandedIds.clear();
    for (const node of state.nodeById.values()) {
      const hasChildren = Array.isArray(node.children) && node.children.length > 0;
      const d = typeof node.depth === "number" ? node.depth : 0;
      if (hasChildren && (d < expandBeforeDepth || lvl >= state.maxSlider)) {
        state.expandedIds.add(node.id);
      }
    }
    syncDetailSliderUI();
  }

  function syncDetailSliderUI() {
    if (!dom.detailSlider || !dom.detailLabel) return;
    dom.detailSlider.min = "1";
    dom.detailSlider.max = String(state.maxSlider);
    dom.detailSlider.value = String(clamp(state.detailLevel, 1, state.maxSlider));
    dom.detailLabel.textContent = `${state.detailLevel} / ${state.maxSlider}`;
  }

  function syncFollowImportsUI() {
    if (!dom.btnFollowImports) return;
    dom.btnFollowImports.setAttribute("aria-pressed", state.followImports ? "true" : "false");
    dom.btnFollowImports.textContent = state.followImports ? "+ Project Imports" : "Single File";
  }

  function syncSnapGridUI() {
    if (dom.btnSnapGrid) {
      dom.btnSnapGrid.setAttribute("aria-pressed", state.snapToGrid ? "true" : "false");
    }
    if (dom.canvasWrap) {
      dom.canvasWrap.classList.toggle("is-snap-grid", Boolean(state.snapToGrid));
    }
  }

  function syncHiddenPillUI() {
    if (!dom.btnHiddenPill || !dom.hiddenList || !dom.hiddenPopover) return;
    const count = state.hiddenKeys.size;
    if (count === 0) {
      dom.btnHiddenPill.classList.add("is-hidden");
      dom.hiddenPopover.classList.add("is-hidden");
      return;
    }
    dom.btnHiddenPill.classList.remove("is-hidden");
    dom.btnHiddenPill.textContent = `Hidden: ${count}`;

    dom.hiddenList.replaceChildren();
    for (const key of state.hiddenKeys) {
      const row = document.createElement("div");
      row.className = "cfe-hidden-row";
      const lbl = document.createElement("span");
      lbl.textContent = state.hiddenLabels.get(key) || key;
      lbl.title = lbl.textContent;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cfe-btn cfe-btn-xs";
      btn.textContent = "Show";
      btn.addEventListener("click", function () {
        state.hiddenKeys.delete(key);
        state.hiddenLabels.delete(key);
        syncHiddenPillUI();
        render();
        updateInspector();
        schedulePersistSandbox();
      });
      row.appendChild(lbl);
      row.appendChild(btn);
      dom.hiddenList.appendChild(row);
    }
  }

  function syncDiffToolbarUI() {
    const graph = state.rawGraph;
    const diffSummary = graph && graph.diffSummary ? graph.diffSummary : null;
    const activeDiffMode = (graph && graph.diffMode) || state.diffMode || "off";

    if (dom.selectDiffMode) {
      dom.selectDiffMode.value = ["off", "snapshot", "git"].includes(activeDiffMode)
        ? activeDiffMode
        : "off";
    }
    if (dom.btnPinSnapshot) {
      dom.btnPinSnapshot.classList.toggle("has-snapshot", Boolean(state.hasSnapshot));
      dom.btnPinSnapshot.textContent = state.hasSnapshot ? "📸 Snapshot ✓" : "📸 Snapshot";
    }

    if (!dom.diffSummaryPills || !dom.btnDiffFocus) return;
    dom.diffSummaryPills.replaceChildren();

    if (!diffSummary) {
      dom.diffSummaryPills.classList.add("is-hidden");
      dom.btnDiffFocus.classList.add("is-hidden");
      return;
    }

    // Count active (non-dismissed) diff nodes
    let addedCount = 0;
    let modCount = 0;
    let delCount = 0;
    let breakingCount = 0;
    let reviewedCount = 0;
    for (const n of state.nodeById.values()) {
      const st = n.diff && n.diff.status;
      if (!st || st === "unchanged") continue;
      const sKey = stableSymbolId(n);
      if (state.acceptedDiffKeys.has(sKey)) {
        reviewedCount++;
        continue;
      }
      if (st === "added") addedCount++;
      else if (st === "modified" && n.kind !== "module" && n.kind !== "folder") {
        modCount++;
        if (isNodeBreakingContract(n)) breakingCount++;
      }
      else if (st === "deleted") delCount++;
    }

    dom.diffSummaryPills.classList.remove("is-hidden");
    dom.btnDiffFocus.classList.remove("is-hidden");
    dom.btnDiffFocus.setAttribute("aria-pressed", state.diffFocusOnly ? "true" : "false");

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "cfe-diff-chip cfe-diff-chip-add";
    addBtn.textContent = `+${addedCount} New`;
    addBtn.title = "Click to cycle through blocks added by the agent";
    addBtn.addEventListener("click", function () {
      cycleDiffStatusNodes("added");
    });
    dom.diffSummaryPills.appendChild(addBtn);

    const modBtn = document.createElement("button");
    modBtn.type = "button";
    modBtn.className = "cfe-diff-chip cfe-diff-chip-mod";
    modBtn.textContent = `~${modCount} Changed`;
    modBtn.title = "Click to cycle through blocks modified by the agent";
    modBtn.addEventListener("click", function () {
      cycleDiffStatusNodes("modified");
    });
    dom.diffSummaryPills.appendChild(modBtn);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.id = "btn-cycle-deleted";
    delBtn.className = "cfe-diff-chip cfe-diff-chip-del";
    delBtn.textContent = `-${delCount} Deleted`;
    delBtn.title = "Click to jump to Deleted Ghost Boxes and review/restore them";
    delBtn.addEventListener("click", function () {
      cycleDiffStatusNodes("deleted");
    });
    dom.diffSummaryPills.appendChild(delBtn);

    if (breakingCount > 0) {
      const brkBtn = document.createElement("button");
      brkBtn.type = "button";
      brkBtn.id = "btn-cycle-breaking";
      brkBtn.className = "cfe-diff-chip cfe-diff-chip-breaking";
      brkBtn.textContent = `⚠${breakingCount} Breaking`;
      brkBtn.title = "Click to cycle through modified functions/methods with breaking API contract changes";
      brkBtn.addEventListener("click", function () {
        cycleDiffStatusNodes("breaking");
      });
      dom.diffSummaryPills.appendChild(brkBtn);
    }

    const strictBtn = document.createElement("button");
    strictBtn.type = "button";
    strictBtn.id = "btn-strict-contracts";
    strictBtn.className = "cfe-diff-chip cfe-diff-chip-strict" + (state.strictContracts ? " is-active" : "");
    strictBtn.setAttribute("aria-pressed", state.strictContracts ? "true" : "false");
    strictBtn.textContent = state.strictContracts ? "Strict API ✓" : "Strict API";
    strictBtn.title = "Toggle Strict Contracts: flag any inputs/outputs change with callers (even optional trailing defaults)";
    strictBtn.addEventListener("click", function () {
      state.strictContracts = !state.strictContracts;
      syncDiffToolbarUI();
      render();
      updateInspector();
    });
    dom.diffSummaryPills.appendChild(strictBtn);

    if (reviewedCount > 0) {
      const revBtn = document.createElement("button");
      revBtn.type = "button";
      revBtn.className = "cfe-diff-chip cfe-diff-chip-rev";
      revBtn.textContent = `↺ ${reviewedCount} Reviewed`;
      revBtn.title = "Show dismissed/confirmed deletions again";
      revBtn.addEventListener("click", function () {
        state.acceptedDiffKeys.clear();
        syncDiffToolbarUI();
        render();
        updateInspector();
        schedulePersistSandbox();
      });
      dom.diffSummaryPills.appendChild(revBtn);
    }
  }

  function isNodeBreakingContract(n) {
    if (!n || !n.diff || n.diff.status !== "modified") return false;
    if (state.strictContracts) {
      return Boolean(n.diff.isStrictBreakingContract);
    }
    if (typeof n.diff.contractChangeKind === "string") {
      return n.diff.contractChangeKind === "breaking" && (n.diff.incomingCallerCount || 0) >= 1;
    }
    return Boolean(n.diff.isBreakingContract);
  }

  function cycleDiffStatusNodes(targetStatus) {
    const matches = [];
    for (const n of state.nodeById.values()) {
      if (targetStatus === "breaking") {
        if (!isNodeBreakingContract(n)) continue;
      } else {
        const st = n.diff && n.diff.status;
        if (st !== targetStatus) continue;
        if (targetStatus === "modified" && (n.kind === "module" || n.kind === "folder")) continue;
      }
      const sKey = stableSymbolId(n);
      if (state.acceptedDiffKeys.has(sKey)) continue;
      if (state.hiddenKeys.has(sKey)) continue;
      matches.push(n);
    }
    if (matches.length === 0) return;

    state.deletedCycleIdx = (state.deletedCycleIdx || 0) % matches.length;
    const chosen = matches[state.deletedCycleIdx];
    state.deletedCycleIdx = (state.deletedCycleIdx + 1) % matches.length;

    // Expand all ancestors so the target block is visible on canvas
    let anc = state.parentById.get(chosen.id) || null;
    let insideFocus = !state.focusNodeId;
    while (anc) {
      state.expandedIds.add(anc);
      if (anc === state.focusNodeId) insideFocus = true;
      anc = state.parentById.get(anc) || null;
    }
    if (!insideFocus) {
      state.focusNodeId = null;
      renderBreadcrumbs();
    }

    state.selectedNodeId = chosen.id;
    state.selectedAnnotId = null;
    render();
    centerOnNode(chosen.id);
    updateInspector();
  }

  function centerOnNode(nodeId) {
    if (!state.lastRendered || !dom.canvasWrap) return;
    const rect = state.lastRendered.layout.layoutById.get(nodeId);
    if (!rect) return;
    const cw = dom.canvasWrap.clientWidth || 900;
    const ch = dom.canvasWrap.clientHeight || 600;
    const scale = clamp(state.panZoom.scale, 0.55, 1.35);
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    state.panZoom = {
      x: Math.round(cw * 0.42 - cx * scale),
      y: Math.round(ch * 0.5 - cy * scale),
      scale
    };
    applyPanZoom();
  }

  function syncSummaryUI(graph) {
    if (!dom.activeFileLabel || !dom.summaryPills) return;
    const rootFile = (graph && graph.rootFile) || (state.graphState && state.graphState.activeFile) || "";
    dom.activeFileLabel.textContent = rootFile ? baseName(rootFile) : "No file loaded";
    dom.activeFileLabel.title = rootFile || "No file loaded";

    dom.summaryPills.replaceChildren();
    if (!graph) return;
    const summary = graph.summary || {};
    const chips = [
      ["Files", summary.totalFiles ?? (Array.isArray(graph.analyzedFiles) ? graph.analyzedFiles.length : 1)],
      ["Nodes", summary.totalNodes ?? state.nodeById.size],
      ["Edges", summary.totalEdges ?? (Array.isArray(graph.edges) ? graph.edges.length : 0)],
      ["Depth", state.maxObservedDepth],
      ["Feedback", summary.feedbackEdgeCount ?? 0]
    ];
    for (const [label, val] of chips) {
      const span = document.createElement("span");
      span.className = "cfe-summary-chip";
      span.textContent = `${label} `;
      const strong = document.createElement("strong");
      strong.textContent = String(val);
      span.appendChild(strong);
      dom.summaryPills.appendChild(span);
    }
  }

  function renderDiagnostics(graph, diffNotice) {
    if (!graph) return;
    const diags = Array.isArray(graph.diagnostics) ? graph.diagnostics : [];
    if (diags.length === 0) {
      if (diffNotice) {
        setStatusBanner("info", "Before/After Diff Notice", [diffNotice]);
      } else {
        setStatusBanner(null);
      }
      return;
    }
    const hasError = diags.some((d) => d.severity === "error");
    const items = diags.slice(0, 6).map((d) => {
      const loc = d.line ? `:${d.line}${d.col ? ":" + d.col : ""}` : "";
      return `[${d.code || d.severity || "DIAG"}] ${baseName(d.file)}${loc} — ${d.message || ""}`;
    });
    if (diags.length > 6) {
      items.push(`... and ${diags.length - 6} more diagnostic(s)`);
    }
    setStatusBanner(
      hasError ? "error" : "warning",
      hasError ? `Analysis reported ${diags.length} diagnostic(s)` : `Analysis warnings (${diags.length})`,
      items
    );
  }

  function loadGraph(graph, metaState) {
    state.rawGraph = graph || null;
    state.graphState = metaState || state.graphState || null;

    if (metaState && typeof metaState.followImports === "boolean") {
      state.followImports = metaState.followImports;
    } else if (graph && typeof graph.followImports === "boolean") {
      state.followImports = graph.followImports;
    }
    if (metaState && typeof metaState.diffMode === "string") {
      state.diffMode = metaState.diffMode;
    } else if (graph && typeof graph.diffMode === "string") {
      state.diffMode = graph.diffMode;
    }
    if (metaState && typeof metaState.hasSnapshot === "boolean") {
      state.hasSnapshot = metaState.hasSnapshot;
    }
    state.strictContracts = Boolean(graph && graph.strictContracts);
    syncFollowImportsUI();

    if (!graph) {
      indexGraph({ nodes: [] });
      syncSummaryUI(null);
      syncDiffToolbarUI();
      render();
      return;
    }

    const incomingRoot = graph.rootFile || "";
    const isNewFile = incomingRoot !== state.lastRootFile;
    state.lastRootFile = incomingRoot;

    indexGraph(graph);

    if (isNewFile) {
      state.focusNodeId = null;
      state.selectedNodeId = null;
      state.selectedAnnotId = null;
      state.hoveredNodeId = null;
      loadPersistedSandboxForRoot(
        incomingRoot,
        metaState && metaState.savedSandbox ? metaState.savedSandbox : null
      );
      const defaultDetail = graph.diffSummary
        ? Math.min(4, state.maxSlider)
        : Math.min(3, state.maxSlider);
      applyDetailLevel(defaultDetail);
    } else {
      for (const id of Array.from(state.expandedIds)) {
        if (!state.nodeById.has(id)) state.expandedIds.delete(id);
      }
      if (state.focusNodeId && !state.nodeById.has(state.focusNodeId)) {
        state.focusNodeId = null;
      }
      if (state.selectedNodeId && !state.nodeById.has(state.selectedNodeId)) {
        state.selectedNodeId = null;
      }
      // Ensure containers holding deleted ghost boxes are expanded when switching into diff mode
      if (graph.diffSummary && graph.diffSummary.deletedNodes > 0) {
        for (const n of state.nodeById.values()) {
          if (n.diff && n.diff.status === "deleted") {
            let anc = state.parentById.get(n.id) || null;
            while (anc) {
              const ancNode = state.nodeById.get(anc);
              if (ancNode && (ancNode.depth || 0) < 2) {
                state.expandedIds.add(anc);
              }
              anc = state.parentById.get(anc) || null;
            }
          }
        }
      }
      syncDetailSliderUI();
    }

    syncSummaryUI(graph);
    syncDiffToolbarUI();
    renderDiagnostics(graph, metaState && metaState.diffNotice ? metaState.diffNotice : "");
    renderBreadcrumbs();
    render();
    if (isNewFile) {
      fitToScreen();
    }
    updateInspector();
  }

  function isNodeExcludedByUser(node) {
    if (!node) return true;
    const sKey = stableSymbolId(node);
    if (state.hiddenKeys.has(sKey)) return true;
    if (node.diff && node.diff.status === "deleted" && state.acceptedDiffKeys.has(sKey)) {
      return true;
    }
    return false;
  }

  function cloneFilteredTree(nodes, excludedIdsOut) {
    const result = [];
    for (const n of nodes || []) {
      if (isNodeExcludedByUser(n)) {
        collectSubtreeIdsInto(n, excludedIdsOut);
        continue;
      }
      const copy = { ...n };
      if (Array.isArray(n.children) && n.children.length > 0) {
        copy.children = cloneFilteredTree(n.children, excludedIdsOut);
      } else {
        copy.children = [];
      }
      result.push(copy);
    }
    return result;
  }

  function collectSubtreeIdsInto(rootNode, targetSet) {
    if (!rootNode || !rootNode.id) return;
    targetSet.add(rootNode.id);
    for (const c of rootNode.children || []) {
      collectSubtreeIdsInto(c, targetSet);
    }
  }

  function collectSubtreeIds(rootNode) {
    const set = new Set();
    collectSubtreeIdsInto(rootNode, set);
    return set;
  }

  function buildViewModel() {
    const graph = state.rawGraph;
    if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
      return {
        rootItems: [],
        viewNodeById: new Map(),
        viewParentById: new Map(),
        visibleIds: new Set(),
        edges: []
      };
    }

    const excludedIds = new Set();
    const filteredTopNodes = cloneFilteredTree(graph.nodes, excludedIds);

    const filteredNodeById = new Map();
    const filteredParentById = new Map();
    function indexFiltered(list, parentId) {
      for (const n of list) {
        filteredNodeById.set(n.id, n);
        filteredParentById.set(n.id, parentId);
        indexFiltered(n.children || [], n.id);
      }
    }
    indexFiltered(filteredTopNodes, null);

    const viewNodeById = new Map();
    const viewParentById = new Map();
    const rawEdges = (Array.isArray(graph.edges) ? graph.edges : []).filter(
      (e) => !excludedIds.has(e.source) && !excludedIds.has(e.target)
    );

    let rootItems = [];
    let activeEdges = [];

    const focusNode =
      state.focusNodeId && filteredNodeById.has(state.focusNodeId)
        ? filteredNodeById.get(state.focusNodeId)
        : null;

    if (!focusNode) {
      rootItems = filteredTopNodes;
      for (const [id, n] of filteredNodeById.entries()) {
        viewNodeById.set(id, n);
        viewParentById.set(id, filteredParentById.get(id) ?? null);
      }
      activeEdges = rawEdges.map((e) => ({
        ...e,
        _rawSource: filteredNodeById.get(e.source) || null,
        _rawTarget: filteredNodeById.get(e.target) || null
      }));
    } else {
      const subtreeIds = collectSubtreeIds(focusNode);
      const focusChildren = Array.isArray(focusNode.children) ? focusNode.children : [];

      function indexSubtree(n, parentId) {
        viewNodeById.set(n.id, n);
        viewParentById.set(n.id, parentId);
        for (const k of n.children || []) indexSubtree(k, n.id);
      }
      for (const child of focusChildren) {
        indexSubtree(child, null);
      }

      const projLeftMap = new Map();
      const projRightMap = new Map();

      function getProjectedBoundary(origNode, side) {
        const map = side === "left" ? projLeftMap : projRightMap;
        const key = origNode.id;
        if (map.has(key)) return map.get(key);
        const projId = `__proj_${side}__:${origNode.id}`;
        const projNode = {
          ...origNode,
          id: projId,
          parentId: null,
          depth: 0,
          children: [],
          isProjected: true,
          originalId: origNode.id,
          columnRole: side
        };
        map.set(key, projNode);
        viewNodeById.set(projId, projNode);
        viewParentById.set(projId, null);
        return projNode;
      }

      for (const e of rawEdges) {
        const srcIn = subtreeIds.has(e.source);
        const tgtIn = subtreeIds.has(e.target);
        if (!srcIn && !tgtIn) continue;

        const rawSrc = filteredNodeById.get(e.source) || null;
        const rawTgt = filteredNodeById.get(e.target) || null;
        if (!rawSrc || !rawTgt) continue;

        let mappedSource = e.source;
        let mappedTarget = e.target;

        if (!srcIn && tgtIn) {
          const proj = getProjectedBoundary(rawSrc, "left");
          mappedSource = proj.id;
          if (e.target === focusNode.id) {
            if (focusChildren.length === 0) continue;
            mappedTarget = focusChildren[0].id;
          }
        } else if (srcIn && !tgtIn) {
          const proj = getProjectedBoundary(rawTgt, "right");
          mappedTarget = proj.id;
          if (e.source === focusNode.id) {
            if (focusChildren.length === 0) continue;
            mappedSource = focusChildren[focusChildren.length - 1].id;
          }
        } else {
          if (e.source === focusNode.id && e.target === focusNode.id) {
            continue;
          }
          if (e.source === focusNode.id) {
            const proj = getProjectedBoundary(focusNode, "left");
            mappedSource = proj.id;
          } else if (e.target === focusNode.id) {
            const side = e.is_feedback || e.kind === "state_feedback" ? "left" : "right";
            const proj = getProjectedBoundary(focusNode, side);
            mappedTarget = proj.id;
          }
        }

        activeEdges.push({
          ...e,
          source: mappedSource,
          target: mappedTarget,
          _rawSource: rawSrc,
          _rawTarget: rawTgt
        });
      }

      rootItems = [
        ...Array.from(projLeftMap.values()),
        ...focusChildren,
        ...Array.from(projRightMap.values())
      ];
    }

    const visibleIds = new Set();
    function markVisible(node) {
      if (!node || !node.id) return;
      visibleIds.add(node.id);
      const kids = Array.isArray(node.children) ? node.children : [];
      if (kids.length > 0 && state.expandedIds.has(node.id)) {
        for (const k of kids) markVisible(k);
      }
    }
    for (const r of rootItems) markVisible(r);

    function liftEndpoint(id) {
      let cur = id;
      let guard = 0;
      while (cur && !visibleIds.has(cur) && guard < 256) {
        cur = viewParentById.get(cur) || null;
        guard++;
      }
      return cur && visibleIds.has(cur) ? cur : null;
    }

    function passesFilter(edge) {
      const kind = edge.kind;
      const rawSrcKind = edge._rawSource ? edge._rawSource.kind : "";
      const isIO = kind === "io_sink" || rawSrcKind === "ext_input";
      if (isIO) return state.filters.io;
      if (kind === "library_feed") return state.filters.library_feed;
      if (kind === "state_feedback") return state.filters.state_feedback;
      if (kind === "call_flow" || kind === "control_flow") return state.filters.call_control;
      return true;
    }

    const edgeDedup = new Map();
    for (const e of activeEdges) {
      if (!passesFilter(e)) continue;
      const srcVis = liftEndpoint(e.source);
      const tgtVis = liftEndpoint(e.target);
      if (!srcVis || !tgtVis) continue;

      const isFeedback = Boolean(e.is_feedback) || e.kind === "state_feedback";
      if (srcVis === tgtVis && !isFeedback) {
        continue;
      }

      const rawSrcKind = e._rawSource ? e._rawSource.kind : "";
      const isIOSource = rawSrcKind === "ext_input";
      const diffStatus = e.diffStatus || "unchanged";
      const key = `${srcVis}=>${tgtVis}|${e.kind}|${isFeedback ? 1 : 0}|${diffStatus}`;
      if (!edgeDedup.has(key)) {
        edgeDedup.set(key, {
          id: e.id || key,
          source: srcVis,
          target: tgtVis,
          kind: e.kind,
          diffStatus,
          is_feedback: isFeedback,
          is_io_source: isIOSource,
          weight: e.weight || 1,
          labels: e.label ? [e.label] : [],
          rawEdges: [e]
        });
      } else {
        const agg = edgeDedup.get(key);
        agg.weight += e.weight || 1;
        if (e.label && !agg.labels.includes(e.label)) {
          agg.labels.push(e.label);
        }
        agg.rawEdges.push(e);
      }
    }

    const edges = Array.from(edgeDedup.values()).map((agg) => {
      let label = "";
      if (agg.labels.length === 1) {
        label = agg.labels[0];
      } else if (agg.labels.length === 2) {
        label = `${agg.labels[0]}, ${agg.labels[1]}`;
      } else if (agg.labels.length > 2) {
        label = `${agg.labels[0]} (+${agg.labels.length - 1})`;
      }
      return { ...agg, label };
    });

    return { rootItems, viewNodeById, viewParentById, visibleIds, edges };
  }

  function measureLeafCard(node) {
    const labelLen = String(node.label || "").length;
    const imp = typeof node.importance === "number" ? node.importance : 0.3;
    const hasState =
      (Array.isArray(node.stateReads) && node.stateReads.length > 0) ||
      (Array.isArray(node.stateWrites) && node.stateWrites.length > 0);
    const hasIO =
      (Array.isArray(node.inputs) && node.inputs.length > 0) ||
      (Array.isArray(node.outputs) && node.outputs.length > 0);
    const hasDiff = node.diff && node.diff.status && node.diff.status !== "unchanged";

    let w = clamp(154 + labelLen * 6.5 + Math.round(imp * 22) + (hasDiff ? 26 : 0), 184, 276);
    let h = 58;
    if (node.signature || node.subkind) h += 12;
    if (hasState || hasIO || hasDiff) h += 14;
    if (imp >= 0.7) h += 4;

    const custom = state.userSizes.get(stableLayoutKey(node));
    if (custom) {
      w = Math.max(148, custom.w);
      h = Math.max(50, custom.h);
    }
    return { w, h };
  }

  function layoutTree(viewModel) {
    const { rootItems, viewParentById, edges } = viewModel;
    const layoutById = new Map();

    function getAncestorChain(id) {
      const chain = [];
      let cur = id;
      let guard = 0;
      while (cur && guard < 256) {
        chain.push(cur);
        cur = viewParentById.get(cur) || null;
        guard++;
      }
      return chain;
    }

    function layoutScope(items, scopeParentId, depth) {
      if (!items || items.length === 0) {
        return { w: 180, h: 48, feedbackReserve: 0, localPlacements: [] };
      }

      const itemSet = new Set(items.map((n) => n.id));
      const leftItems = [];
      const rightItems = [];
      const midItems = [];

      for (const item of items) {
        if (item.columnRole === "left" || item.kind === "library" || item.kind === "ext_input") {
          leftItems.push(item);
        } else if (item.columnRole === "right" || item.kind === "ext_output") {
          rightItems.push(item);
        } else {
          midItems.push(item);
        }
      }

      const sizeMap = new Map();
      const childLayoutMap = new Map();

      for (const item of items) {
        const kids = Array.isArray(item.children) ? item.children : [];
        const isExpanded = !item.isProjected && kids.length > 0 && state.expandedIds.has(item.id);
        if (isExpanded) {
          const inner = layoutScope(kids, item.id, depth + 1);
          const HEADER_H = 36;
          const PAD_X = 22;
          const PAD_TOP = 16;
          const PAD_BOTTOM = 18 + inner.feedbackReserve;
          let w = Math.max(220, inner.w + PAD_X * 2);
          let h = HEADER_H + PAD_TOP + inner.h + PAD_BOTTOM;
          const custom = state.userSizes.get(stableLayoutKey(item));
          if (custom) {
            w = Math.max(w, custom.w);
            h = Math.max(h, custom.h);
          }
          sizeMap.set(item.id, { w, h, isContainer: true, headerH: HEADER_H, padX: PAD_X, padTop: PAD_TOP, padBottom: PAD_BOTTOM });
          childLayoutMap.set(item.id, inner);
        } else {
          const leaf = measureLeafCard(item);
          sizeMap.set(item.id, { w: leaf.w, h: leaf.h, isContainer: false });
        }
      }

      function directChildInScope(nodeId) {
        const chain = getAncestorChain(nodeId);
        for (const anc of chain) {
          if (itemSet.has(anc)) return anc;
        }
        return null;
      }

      const adj = new Map();
      const inEdges = new Map();
      for (const m of midItems) {
        adj.set(m.id, new Set());
        inEdges.set(m.id, new Set());
      }

      let hasFeedbackInScope = false;
      for (const e of edges) {
        const srcTop = directChildInScope(e.source);
        const tgtTop = directChildInScope(e.target);

        if (e.is_feedback) {
          if (
            (srcTop && tgtTop && (srcTop !== tgtTop || e.source === e.target || !state.expandedIds.has(srcTop))) ||
            (scopeParentId && ((e.target === scopeParentId && srcTop) || (e.source === scopeParentId && tgtTop)))
          ) {
            hasFeedbackInScope = true;
          }
        }

        if (!srcTop || !tgtTop || srcTop === tgtTop) continue;
        if (e.is_feedback || e.kind === "state_feedback") continue;
        if (adj.has(srcTop) && adj.has(tgtTop)) {
          adj.get(srcTop).add(tgtTop);
          inEdges.get(tgtTop).add(srcTop);
        }
      }

      const midById = new Map(midItems.map((m) => [m.id, m]));
      const sortedMid = midItems.slice().sort((a, b) => (a.line || 0) - (b.line || 0) || String(a.id).localeCompare(String(b.id)));

      const color = new Map();
      const dagOut = new Map(midItems.map((m) => [m.id, []]));
      const dagIn = new Map(midItems.map((m) => [m.id, []]));

      function dfsCycle(u) {
        color.set(u, 1);
        const neighbors = Array.from(adj.get(u) || []).sort((a, b) => {
          const na = midById.get(a);
          const nb = midById.get(b);
          return ((na && na.line) || 0) - ((nb && nb.line) || 0);
        });
        for (const v of neighbors) {
          const c = color.get(v) || 0;
          if (c === 1) continue;
          dagOut.get(u).push(v);
          dagIn.get(v).push(u);
          if (c === 0) dfsCycle(v);
        }
        color.set(u, 2);
      }

      for (const m of sortedMid) {
        if ((color.get(m.id) || 0) === 0) dfsCycle(m.id);
      }

      const inDeg = new Map();
      const rank = new Map();
      const queue = [];
      for (const m of sortedMid) {
        const d = dagIn.get(m.id).length;
        inDeg.set(m.id, d);
        rank.set(m.id, 0);
        if (d === 0) queue.push(m.id);
      }

      let head = 0;
      while (head < queue.length) {
        const u = queue[head++];
        const ru = rank.get(u) || 0;
        for (const v of dagOut.get(u) || []) {
          if (ru + 1 > (rank.get(v) || 0)) {
            rank.set(v, ru + 1);
          }
          const nd = inDeg.get(v) - 1;
          inDeg.set(v, nd);
          if (nd === 0) queue.push(v);
        }
      }

      const maxRank = midItems.reduce((mx, m) => Math.max(mx, rank.get(m.id) || 0), 0);
      const columns = [];
      if (leftItems.length > 0) {
        columns.push({
          role: "left",
          nodes: leftItems.slice().sort((a, b) => (a.line || 0) - (b.line || 0) || String(a.label).localeCompare(String(b.label)))
        });
      }

      const rankBuckets = Array.from({ length: midItems.length > 0 ? maxRank + 1 : 0 }, () => []);
      for (const m of sortedMid) {
        rankBuckets[rank.get(m.id) || 0].push(m);
      }

      const posIndex = new Map();
      for (let r = 0; r < rankBuckets.length; r++) {
        const bucket = rankBuckets[r];
        if (r > 0) {
          bucket.sort((a, b) => {
            const predsA = dagIn.get(a.id) || [];
            const predsB = dagIn.get(b.id) || [];
            const avgA = predsA.length ? predsA.reduce((s, p) => s + (posIndex.get(p) ?? 0), 0) / predsA.length : 1e6;
            const avgB = predsB.length ? predsB.reduce((s, p) => s + (posIndex.get(p) ?? 0), 0) / predsB.length : 1e6;
            if (avgA !== avgB) return avgA - avgB;
            return (a.line || 0) - (b.line || 0);
          });
        }
        bucket.forEach((n, idx) => posIndex.set(n.id, idx));
        if (bucket.length > 0) {
          columns.push({ role: "mid", nodes: bucket });
        }
      }

      if (rightItems.length > 0) {
        columns.push({
          role: "right",
          nodes: rightItems.slice().sort((a, b) => (a.line || 0) - (b.line || 0) || String(a.label).localeCompare(String(b.label)))
        });
      }

      const COL_GAP = depth === 0 ? 88 : Math.max(46, 72 - depth * 4);
      const ROW_GAP = depth === 0 ? 26 : 18;

      const colSpecs = columns.map((col) => {
        let maxW = 0;
        let totalH = 0;
        col.nodes.forEach((n, idx) => {
          const sz = sizeMap.get(n.id);
          if (sz.w > maxW) maxW = sz.w;
          totalH += sz.h + (idx > 0 ? ROW_GAP : 0);
        });
        return { ...col, maxW, totalH };
      });

      const maxColH = colSpecs.reduce((mx, c) => Math.max(mx, c.totalH), 0);
      const localPlacements = [];

      let curX = 0;
      colSpecs.forEach((col, cIdx) => {
        if (cIdx > 0) curX += COL_GAP;
        let curY = Math.round((maxColH - col.totalH) / 2);
        for (const n of col.nodes) {
          const sz = sizeMap.get(n.id);
          const nx = curX + Math.round((col.maxW - sz.w) / 2);
          localPlacements.push({
            node: n,
            x: nx,
            y: curY,
            w: sz.w,
            h: sz.h,
            sz,
            childLayout: childLayoutMap.get(n.id) || null
          });
          curY += sz.h + ROW_GAP;
        }
        curX += col.maxW;
      });

      const feedbackReserve = hasFeedbackInScope ? (depth === 0 ? 44 : 34) : 0;
      return {
        w: Math.max(180, curX),
        h: Math.max(64, maxColH),
        feedbackReserve,
        localPlacements
      };
    }

    const rootLayout = layoutScope(rootItems, null, 0);

    const containers = [];
    const leaves = [];

    function flattenAbs(placements, offsetX, offsetY) {
      for (const p of placements) {
        const sKey = stableLayoutKey(p.node);
        const userOff = state.userOffsets.get(sKey) || { dx: 0, dy: 0 };
        const absX = offsetX + p.x + userOff.dx;
        const absY = offsetY + p.y + userOff.dy;
        const entry = {
          node: p.node,
          stableKey: sKey,
          x: absX,
          y: absY,
          w: p.w,
          h: p.h,
          isContainer: p.sz.isContainer,
          headerH: p.sz.headerH || 0,
          padX: p.sz.padX || 20,
          padTop: p.sz.padTop || 14,
          padBottom: p.sz.padBottom || 18,
          isPinned:
            userOff.dx !== 0 ||
            userOff.dy !== 0 ||
            state.userSizes.has(sKey)
        };
        layoutById.set(p.node.id, entry);
        if (p.sz.isContainer && p.childLayout) {
          containers.push(entry);
          flattenAbs(
            p.childLayout.localPlacements,
            absX + p.sz.padX,
            absY + p.sz.headerH + p.sz.padTop
          );
        } else {
          leaves.push(entry);
        }
      }
    }

    flattenAbs(rootLayout.localPlacements, 0, 0);

    // Bottom-up container auto-fit so dragged/resized children always stay enclosed inside parent container bounds
    const deepestFirst = containers
      .slice()
      .sort((a, b) => (b.node.depth || 0) - (a.node.depth || 0));

    for (const cEntry of deepestFirst) {
      const kids = Array.isArray(cEntry.node.children) ? cEntry.node.children : [];
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const k of kids) {
        const kEntry = layoutById.get(k.id);
        if (!kEntry) continue;
        if (kEntry.x < minX) minX = kEntry.x;
        if (kEntry.y < minY) minY = kEntry.y;
        if (kEntry.x + kEntry.w > maxX) maxX = kEntry.x + kEntry.w;
        if (kEntry.y + kEntry.h > maxY) maxY = kEntry.y + kEntry.h;
      }
      if (isFinite(minX)) {
        const reqLeft = minX - cEntry.padX;
        const reqTop = minY - (cEntry.headerH + cEntry.padTop);
        const reqRight = maxX + cEntry.padX;
        const reqBottom = maxY + cEntry.padBottom;
        const newLeft = Math.min(cEntry.x, reqLeft);
        const newTop = Math.min(cEntry.y, reqTop);
        let newRight = Math.max(cEntry.x + cEntry.w, reqRight);
        let newBottom = Math.max(cEntry.y + cEntry.h, reqBottom);
        const customSz = state.userSizes.get(cEntry.stableKey);
        if (customSz) {
          newRight = Math.max(newRight, newLeft + customSz.w);
          newBottom = Math.max(newBottom, newTop + customSz.h);
        }
        cEntry.x = newLeft;
        cEntry.y = newTop;
        cEntry.w = newRight - newLeft;
        cEntry.h = newBottom - newTop;
      }
    }

    return {
      layoutById,
      containers,
      leaves,
      totalW: rootLayout.w,
      totalH: rootLayout.h + rootLayout.feedbackReserve
    };
  }

  function roundedOrthoPath(points, radius) {
    if (points.length < 2) return "";
    if (points.length === 2) {
      return `M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y}`;
    }
    let d = `M ${points[0].x} ${points[0].y}`;
    for (let i = 1; i < points.length - 1; i++) {
      const p0 = points[i - 1];
      const p1 = points[i];
      const p2 = points[i + 1];
      const dx1 = p1.x - p0.x;
      const dy1 = p1.y - p0.y;
      const dx2 = p2.x - p1.x;
      const dy2 = p2.y - p1.y;
      const len1 = Math.hypot(dx1, dy1);
      const len2 = Math.hypot(dx2, dy2);
      if (len1 < 1 || len2 < 1) {
        d += ` L ${p1.x} ${p1.y}`;
        continue;
      }
      const r = Math.min(radius, len1 * 0.45, len2 * 0.45);
      const ax = p1.x - (dx1 / len1) * r;
      const ay = p1.y - (dy1 / len1) * r;
      const bx = p1.x + (dx2 / len2) * r;
      const by = p1.y + (dy2 / len2) * r;
      d += ` L ${ax.toFixed(1)} ${ay.toFixed(1)} Q ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} ${bx.toFixed(1)} ${by.toFixed(1)}`;
    }
    const last = points[points.length - 1];
    d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
    return d;
  }

  function routeEdges(viewModel, layout) {
    const { edges, viewParentById } = viewModel;
    const { layoutById } = layout;
    const allRects = Array.from(layoutById.values());

    const outPorts = new Map();
    const inPorts = new Map();
    for (const e of edges) {
      if (e.is_feedback || e.source === e.target) continue;
      if (!outPorts.has(e.source)) outPorts.set(e.source, []);
      if (!inPorts.has(e.target)) inPorts.set(e.target, []);
      outPorts.get(e.source).push(e);
      inPorts.get(e.target).push(e);
    }

    for (const list of outPorts.values()) {
      list.sort((a, b) => {
        const ra = layoutById.get(a.target);
        const rb = layoutById.get(b.target);
        return (ra ? ra.y : 0) - (rb ? rb.y : 0);
      });
    }
    for (const list of inPorts.values()) {
      list.sort((a, b) => {
        const ra = layoutById.get(a.source);
        const rb = layoutById.get(b.source);
        return (ra ? ra.y : 0) - (rb ? rb.y : 0);
      });
    }

    function portY(rect, idx, count) {
      if (rect.isContainer) {
        const top = rect.y + 12;
        const bot = rect.y + Math.min(rect.h - 16, 42);
        return count <= 1 ? (top + bot) / 2 : top + ((bot - top) * idx) / (count - 1);
      }
      const pad = Math.min(14, rect.h * 0.25);
      const span = Math.max(8, rect.h - pad * 2);
      return count <= 1 ? rect.y + rect.h / 2 : rect.y + pad + (span * idx) / (count - 1);
    }

    function isAncestor(maybeAnc, nodeId) {
      let cur = viewParentById.get(nodeId) || null;
      let guard = 0;
      while (cur && guard < 256) {
        if (cur === maybeAnc) return true;
        cur = viewParentById.get(cur) || null;
        guard++;
      }
      return false;
    }

    let feedbackLane = 0;
    let forwardLane = 0;
    const routed = [];

    for (const e of edges) {
      const src = layoutById.get(e.source);
      const tgt = layoutById.get(e.target);
      if (!src || !tgt) continue;

      let points = [];
      let labelPos = { x: 0, y: 0 };

      if (e.is_feedback || e.kind === "state_feedback") {
        const lane = feedbackLane++;
        if (e.source === e.target) {
          const xStart = src.x + src.w * 0.72;
          const xEnd = src.x + src.w * 0.28;
          const yBase = src.y + src.h;
          const channelY = yBase + 22 + (lane % 4) * 16;
          points = [
            { x: xStart, y: yBase },
            { x: xStart, y: channelY },
            { x: xEnd, y: channelY },
            { x: xEnd, y: yBase }
          ];
          labelPos = { x: (xStart + xEnd) / 2, y: channelY };
        } else if (isAncestor(e.target, e.source)) {
          const xStart = src.x + src.w * 0.65;
          const xEnd = tgt.x + 14;
          const yStart = src.y + src.h;
          const channelY = Math.min(tgt.y + tgt.h - 10, yStart + 20 + (lane % 3) * 14);
          const yEnd = tgt.y + (tgt.headerH || 36) + 14;
          points = [
            { x: xStart, y: yStart },
            { x: xStart, y: channelY },
            { x: xEnd, y: channelY },
            { x: xEnd, y: yEnd }
          ];
          labelPos = { x: (xStart + xEnd) / 2, y: channelY };
        } else {
          const xStart = src.x + src.w * 0.65;
          const xEnd = tgt.x + tgt.w * 0.35;
          const minX = Math.min(src.x, tgt.x) - 10;
          const maxX = Math.max(src.x + src.w, tgt.x + tgt.w) + 10;

          let maxBottom = Math.max(src.y + src.h, tgt.y + tgt.h);
          for (const r of allRects) {
            if (isAncestor(r.node.id, e.source) || isAncestor(r.node.id, e.target)) continue;
            if (r.x + r.w >= minX && r.x <= maxX) {
              if (r.y + r.h > maxBottom && r.y <= maxBottom + 160) {
                maxBottom = r.y + r.h;
              }
            }
          }
          const channelY = maxBottom + 24 + (lane % 6) * 18;
          points = [
            { x: xStart, y: src.y + src.h },
            { x: xStart, y: channelY },
            { x: xEnd, y: channelY },
            { x: xEnd, y: tgt.y + tgt.h }
          ];
          labelPos = { x: (xStart + xEnd) / 2, y: channelY };
        }
      } else {
        const oList = outPorts.get(e.source) || [e];
        const iList = inPorts.get(e.target) || [e];
        const oIdx = Math.max(0, oList.indexOf(e));
        const iIdx = Math.max(0, iList.indexOf(e));
        const y1 = portY(src, oIdx, oList.length);
        const y2 = portY(tgt, iIdx, iList.length);
        const x1 = src.x + src.w;
        const x2 = tgt.x;
        const laneOffset = ((forwardLane++ % 5) - 2) * 6;

        if (isAncestor(e.source, e.target)) {
          const sx = src.x + 14;
          const sy = src.y + (src.headerH || 36);
          const midY = sy + 10;
          points = [
            { x: sx, y: sy },
            { x: sx, y: midY },
            { x: Math.max(sx, x2 - 14), y: midY },
            { x: Math.max(sx, x2 - 14), y: y2 },
            { x: x2, y: y2 }
          ];
          labelPos = { x: (sx + x2) / 2, y: midY };
        } else if (x1 + 14 <= x2) {
          const midX = clamp((x1 + x2) / 2 + laneOffset, x1 + 12, x2 - 12);
          points = [
            { x: x1, y: y1 },
            { x: midX, y: y1 },
            { x: midX, y: y2 },
            { x: x2, y: y2 }
          ];
          labelPos = { x: midX, y: (y1 + y2) / 2 };
        } else {
          const detourY = Math.min(src.y, tgt.y) - 18 - (forwardLane % 4) * 12;
          const exitX = x1 + 14;
          const entryX = x2 - 14;
          points = [
            { x: x1, y: y1 },
            { x: exitX, y: y1 },
            { x: exitX, y: detourY },
            { x: entryX, y: detourY },
            { x: entryX, y: y2 },
            { x: x2, y: y2 }
          ];
          labelPos = { x: (exitX + entryX) / 2, y: detourY };
        }
      }

      routed.push({
        edge: e,
        d: roundedOrthoPath(points, 8),
        labelPos
      });
    }

    return routed;
  }

  function renderBreadcrumbs() {
    if (!dom.breadcrumbs) return;
    dom.breadcrumbs.replaceChildren();

    const chain = [];
    if (state.focusNodeId && state.nodeById.has(state.focusNodeId)) {
      let cur = state.focusNodeId;
      let guard = 0;
      while (cur && guard < 128) {
        const node = state.nodeById.get(cur);
        if (node) chain.unshift({ id: node.id, label: node.label || node.id });
        cur = state.parentById.get(cur) || null;
        guard++;
      }
    }

    const crumbs = [{ id: null, label: "Root" }, ...chain];
    crumbs.forEach((c, idx) => {
      if (idx > 0) {
        const sep = document.createElement("span");
        sep.className = "cfe-crumb-sep";
        sep.textContent = "›";
        dom.breadcrumbs.appendChild(sep);
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cfe-crumb" + (idx === crumbs.length - 1 ? " is-active" : "");
      btn.dataset.focusId = c.id || "";
      btn.textContent = c.label;
      btn.addEventListener("click", function () {
        setFocusNode(c.id || null);
      });
      dom.breadcrumbs.appendChild(btn);
    });
  }

  function setFocusNode(nodeId) {
    if (nodeId) {
      const target = state.nodeById.get(nodeId);
      if (!target || !Array.isArray(target.children) || target.children.length === 0) return;
      state.focusNodeId = nodeId;
      state.expandedIds.add(nodeId);
    } else {
      state.focusNodeId = null;
    }
    renderBreadcrumbs();
    render();
    fitToScreen();
    updateInspector();
  }

  function toggleExpand(nodeId) {
    const node = state.nodeById.get(nodeId);
    if (!node || !Array.isArray(node.children) || node.children.length === 0) return;
    if (state.expandedIds.has(nodeId)) {
      state.expandedIds.delete(nodeId);
    } else {
      state.expandedIds.add(nodeId);
    }
    render();
    updateInspector();
  }

  function hideNode(nodeId) {
    const realId = resolveOriginalId(nodeId);
    const node = state.nodeById.get(realId);
    if (!node) return;
    const sKey = stableSymbolId(node);
    state.hiddenKeys.add(sKey);
    state.hiddenLabels.set(sKey, `${node.kind}: ${node.qualifiedName || node.label || node.id}`);
    if (state.selectedNodeId === nodeId || state.selectedNodeId === realId) {
      state.selectedNodeId = null;
    }
    if (state.hoveredNodeId === nodeId || state.hoveredNodeId === realId) {
      state.hoveredNodeId = null;
    }
    syncHiddenPillUI();
    syncDiffToolbarUI();
    render();
    updateInspector();
    schedulePersistSandbox();
  }

  function resetSingleNodeLayout(node) {
    if (!node) return;
    const sKey = stableLayoutKey(node);
    state.userOffsets.delete(sKey);
    state.userSizes.delete(sKey);
    render();
    updateInspector();
    schedulePersistSandbox();
  }

  function resetAllLayout() {
    state.userOffsets.clear();
    state.userSizes.clear();
    render();
    fitToScreen();
    updateInspector();
    schedulePersistSandbox();
  }

  function resolveOriginalId(id) {
    if (!id) return null;
    if (state.lastRendered && state.lastRendered.viewNodeById.has(id)) {
      const vn = state.lastRendered.viewNodeById.get(id);
      if (vn && vn.isProjected && vn.originalId) return vn.originalId;
    }
    return id;
  }

  function buildResizeGripSvg(w, h, actionName, targetId) {
    const rg = svgEl("g", {
      class: "flow-resize-handle",
      "data-action": actionName,
      "data-target-id": targetId,
      transform: `translate(${w - 15}, ${h - 15})`
    });
    rg.appendChild(svgEl("rect", { class: "flow-resize-hit", x: 0, y: 0, width: 15, height: 15 }));
    rg.appendChild(
      svgEl("path", {
        class: "flow-resize-grip-lines",
        d: "M 5 12 L 12 5 M 9 12 L 12 9"
      })
    );
    return rg;
  }

  function renderAnnotationBox(annot) {
    const theme = ANNOT_THEMES[annot.themeIdx % ANNOT_THEMES.length];
    const isGroup = annot.type === "group";
    const isSel = state.selectedAnnotId === annot.id;

    const g = svgEl("g", {
      class: `${isGroup ? "flow-user-group" : "flow-user-note"}${isSel ? " is-selected" : ""}`,
      "data-annot-id": annot.id,
      "data-annot-type": annot.type,
      transform: `translate(${annot.x}, ${annot.y})`
    });

    g.appendChild(
      svgEl("rect", {
        class: isGroup ? "flow-user-group-bg" : "flow-user-note-bg",
        x: 0,
        y: 0,
        width: annot.w,
        height: annot.h,
        fill: isGroup ? theme.fill : theme.noteFill,
        stroke: theme.stroke
      })
    );

    if (isGroup) {
      g.appendChild(
        svgEl(
          "text",
          {
            class: "flow-user-group-title",
            x: 14,
            y: 22,
            fill: theme.text
          },
          truncate(annot.text || "Subsystem Group", Math.max(10, Math.floor((annot.w - 80) / 7.2)))
        )
      );
    } else {
      const lines = String(annot.text || "Sticky note...").split(/\r?\n/);
      const maxChars = Math.max(10, Math.floor((annot.w - 28) / 6.6));
      const maxLines = Math.max(1, Math.floor((annot.h - 36) / 16));
      lines.slice(0, maxLines).forEach((ln, idx) => {
        g.appendChild(
          svgEl(
            "text",
            {
              class: "flow-user-note-line",
              x: 12,
              y: 34 + idx * 16
            },
            truncate(ln, maxChars)
          )
        );
      });
      g.appendChild(
        svgEl(
          "text",
          {
            class: "flow-user-note-header",
            x: 12,
            y: 16,
            fill: theme.text
          },
          "NOTE · double-click to edit"
        )
      );
    }

    // Color cycle dot
    const btnColor = svgEl("g", {
      class: "flow-btn-group",
      "data-action": "annot-color",
      transform: `translate(${annot.w - 48}, 6)`
    });
    btnColor.appendChild(svgEl("rect", { class: "flow-btn-rect", x: 0, y: 0, width: 18, height: 18 }));
    btnColor.appendChild(svgEl("circle", { cx: 9, cy: 9, r: 4.5, fill: theme.stroke }));
    btnColor.addEventListener("click", function (ev) {
      ev.stopPropagation();
      annot.themeIdx = (annot.themeIdx + 1) % ANNOT_THEMES.length;
      render();
      schedulePersistSandbox();
    });
    g.appendChild(btnColor);

    // Delete button
    const btnDel = svgEl("g", {
      class: "flow-btn-group",
      "data-action": "annot-delete",
      transform: `translate(${annot.w - 25}, 6)`
    });
    btnDel.appendChild(svgEl("rect", { class: "flow-btn-rect", x: 0, y: 0, width: 18, height: 18 }));
    btnDel.appendChild(svgEl("text", { class: "flow-btn-label", x: 9, y: 9 }, "×"));
    btnDel.addEventListener("click", function (ev) {
      ev.stopPropagation();
      state.annotations = state.annotations.filter((a) => a.id !== annot.id);
      if (state.selectedAnnotId === annot.id) state.selectedAnnotId = null;
      render();
      schedulePersistSandbox();
    });
    g.appendChild(btnDel);

    // Resize handle
    const rg = buildResizeGripSvg(annot.w, annot.h, "resize-annot", annot.id);
    g.appendChild(rg);

    g.addEventListener("mousedown", function (ev) {
      if (ev.button !== 0) return;
      if (ev.target.closest && ev.target.closest(".flow-btn-group")) return;
      const onResize = ev.target.closest && ev.target.closest('[data-action="resize-annot"]');
      ev.stopPropagation();
      state.selectedAnnotId = annot.id;
      state.selectedNodeId = null;
      updateInspector();

      if (onResize) {
        state.interaction = {
          mode: "annot_resizing",
          annotId: annot.id,
          startX: ev.clientX,
          startY: ev.clientY,
          origW: annot.w,
          origH: annot.h
        };
        dom.canvasWrap.classList.add("is-resizing-item");
      } else {
        // Capture enclosed top-level blocks when dragging a Group Box (unless holding Alt)
        const capturedKeys = [];
        if (isGroup && !ev.altKey && state.lastRendered) {
          const { layoutById } = state.lastRendered.layout;
          const viewParentById = state.lastRendered.viewParentById;
          for (const [nid, entry] of layoutById.entries()) {
            const cx = entry.x + entry.w / 2;
            const cy = entry.y + entry.h / 2;
            if (cx >= annot.x && cx <= annot.x + annot.w && cy >= annot.y && cy <= annot.y + annot.h) {
              // Only capture if parent is not also captured inside group (avoid double-shifting children!)
              let ancInside = false;
              let p = viewParentById ? viewParentById.get(nid) : null;
              while (p) {
                const pe = layoutById.get(p);
                if (pe) {
                  const pcx = pe.x + pe.w / 2;
                  const pcy = pe.y + pe.h / 2;
                  if (pcx >= annot.x && pcx <= annot.x + annot.w && pcy >= annot.y && pcy <= annot.y + annot.h) {
                    ancInside = true;
                    break;
                  }
                }
                p = viewParentById.get(p);
              }
              if (!ancInside) {
                const curOff = state.userOffsets.get(entry.stableKey) || { dx: 0, dy: 0 };
                capturedKeys.push({ key: entry.stableKey, origDx: curOff.dx, origDy: curOff.dy });
              }
            }
          }
        }
        state.interaction = {
          mode: "annot_dragging",
          annotId: annot.id,
          startX: ev.clientX,
          startY: ev.clientY,
          origX: annot.x,
          origY: annot.y,
          capturedKeys
        };
        dom.canvasWrap.classList.add("is-dragging-item");
      }
    });

    g.addEventListener("dblclick", function (ev) {
      ev.stopPropagation();
      openInlineAnnotationEditor(annot);
    });

    return g;
  }

  function openInlineAnnotationEditor(annot) {
    if (!dom.inlineEditorWrap || !dom.inlineEditorInput) return;
    state.editingAnnotId = annot.id;
    const screenX = annot.x * state.panZoom.scale + state.panZoom.x;
    const screenY = annot.y * state.panZoom.scale + state.panZoom.y;
    const cw = dom.canvasWrap ? dom.canvasWrap.clientWidth : 800;
    const ch = dom.canvasWrap ? dom.canvasWrap.clientHeight : 500;
    dom.inlineEditorWrap.style.left = `${clamp(Math.round(screenX), 12, Math.max(12, cw - 240))}px`;
    dom.inlineEditorWrap.style.top = `${clamp(Math.round(screenY), 12, Math.max(12, ch - 120))}px`;
    dom.inlineEditorInput.value = annot.text || "";
    dom.inlineEditorWrap.classList.remove("is-hidden");
    dom.inlineEditorInput.focus();
    dom.inlineEditorInput.select();
  }

  function commitInlineAnnotationEditor(save) {
    if (!state.editingAnnotId || !dom.inlineEditorWrap) return;
    if (save && dom.inlineEditorInput) {
      const target = state.annotations.find((a) => a.id === state.editingAnnotId);
      if (target) {
        const val = dom.inlineEditorInput.value.trim();
        if (val) target.text = val;
      }
    }
    state.editingAnnotId = null;
    dom.inlineEditorWrap.classList.add("is-hidden");
    render();
    schedulePersistSandbox();
  }

  function renderNodeBox(entry, isContainer) {
    const n = entry.node;
    const meta = KIND_META[n.kind] || KIND_META.logic_step;
    const imp = typeof n.importance === "number" ? clamp(n.importance, 0, 1) : 0.3;
    const kids = Array.isArray(n.children) ? n.children : [];
    const hasChildren = !n.isProjected && kids.length > 0;
    const isExpanded = isContainer;
    const dStyle = isContainer ? depthStyle(n.depth || 0, n.kind) : null;
    const diffStatus = (n.diff && n.diff.status) || "unchanged";
    const isBreaking = isNodeBreakingContract(n);

    const clsList = [isContainer ? "flow-container" : "flow-node"];
    if (diffStatus !== "unchanged") {
      clsList.push(`diff-${diffStatus}`);
    }
    if (isBreaking) {
      clsList.push("diff-breaking");
    }
    if (state.diffFocusOnly && diffStatus === "unchanged" && !(n.diff && n.diff.hasChildChanges)) {
      clsList.push("is-diff-unchanged-dimmed");
    }

    const g = svgEl("g", {
      class: clsList.join(" "),
      "data-node-id": n.id,
      "data-original-id": n.originalId || n.id,
      "data-kind": n.kind,
      "data-diff-status": diffStatus,
      "data-depth": n.depth || 0,
      "data-has-children": hasChildren ? "true" : "false",
      "data-expanded": isExpanded ? "true" : "false",
      transform: `translate(${entry.x}, ${entry.y})`
    });

    const bg = svgEl("rect", {
      class: isContainer ? "flow-container-bg" : "flow-node-card",
      x: 0,
      y: 0,
      width: entry.w,
      height: entry.h,
      fill: isContainer ? dStyle.fill : meta.fill,
      stroke: isContainer ? dStyle.stroke : meta.stroke
    });
    g.appendChild(bg);

    if (isContainer) {
      const hdr = svgEl("rect", {
        class: "flow-container-header",
        x: 1,
        y: 1,
        width: Math.max(2, entry.w - 2),
        height: entry.headerH - 2,
        rx: 9,
        ry: 9,
        fill: dStyle.headerFill
      });
      g.appendChild(hdr);
    }

    // Importance accent bar
    const impH = Math.max(10, Math.round((isContainer ? entry.headerH - 12 : entry.h - 14) * (0.35 + imp * 0.65)));
    g.appendChild(
      svgEl("rect", {
        class: "flow-imp-bar",
        x: 5,
        y: isContainer ? Math.round((entry.headerH - impH) / 2) : 7,
        width: 3.5,
        height: impH,
        fill: diffStatus === "deleted" ? "#ef4444" : diffStatus === "added" ? "#22c55e" : meta.badge,
        opacity: (0.45 + imp * 0.55).toFixed(2)
      })
    );

    if (entry.isPinned) {
      g.appendChild(svgEl("circle", { class: "flow-pin-dot", cx: 7, cy: 5, r: 2.5 }));
    }

    // Kind badge pill
    const badgeLabel =
      n.kind === "logic_step" && n.subkind
        ? SUBKIND_SHORT[n.subkind] || "STEP"
        : n.kind === "folder"
        ? n.subkind === "directory"
          ? "DIR"
          : "PKG"
        : meta.short;
    const badgeW = Math.max(28, badgeLabel.length * 6.5 + 10);
    const badgeY = 9;
    g.appendChild(
      svgEl("rect", {
        class: "flow-kind-pill",
        x: 13,
        y: badgeY,
        width: badgeW,
        height: 17,
        fill: meta.badge
      })
    );
    g.appendChild(
      svgEl(
        "text",
        {
          class: "flow-kind-text",
          x: 13 + badgeW / 2,
          y: badgeY + 12,
          "text-anchor": "middle"
        },
        badgeLabel
      )
    );

    // Optional Diff Status Badge right next to kind pill
    let extraBadgeW = 0;
    if (
      diffStatus === "deleted" ||
      diffStatus === "added" ||
      (diffStatus === "modified" && n.kind !== "module" && n.kind !== "folder")
    ) {
      const dTxt =
        diffStatus === "deleted"
          ? "-DEL"
          : diffStatus === "added"
          ? "+NEW"
          : isBreaking
          ? "!API"
          : "~MOD";
      const dFill =
        diffStatus === "deleted"
          ? "#ef4444"
          : diffStatus === "added"
          ? "#22c55e"
          : isBreaking
          ? "#f97316"
          : "#f59e0b";
      const dFg = diffStatus === "deleted" ? "#ffffff" : "#052e16";
      const dw = 32;
      const dx = 13 + badgeW + 4;
      g.appendChild(
        svgEl("rect", {
          class: "flow-diff-tag-pill",
          x: dx,
          y: badgeY + 1,
          width: dw,
          height: 15,
          fill: dFill
        })
      );
      g.appendChild(
        svgEl(
          "text",
          {
            class: "flow-diff-tag-text",
            x: dx + dw / 2,
            y: badgeY + 11.5,
            fill: dFg
          },
          dTxt
        )
      );
      extraBadgeW = dw + 4;
    }

    // Action buttons: Hide (×), Solo Focus (⤢), Expand/Collapse (+/-)
    let reservedRight = 32;
    const hideX = hasChildren ? entry.w - 76 : entry.w - 28;
    const btnHide = svgEl("g", {
      class: "flow-btn-group flow-hide-btn",
      "data-action": "hide-node",
      "data-node-id": n.id,
      transform: `translate(${hideX}, 8)`
    });
    btnHide.appendChild(svgEl("rect", { class: "flow-btn-rect", x: 0, y: 0, width: 20, height: 20 }));
    btnHide.appendChild(svgEl("text", { class: "flow-btn-label", x: 10, y: 10 }, "×"));
    btnHide.addEventListener("click", function (ev) {
      ev.stopPropagation();
      hideNode(n.id);
    });
    g.appendChild(btnHide);

    if (hasChildren) {
      reservedRight = 80;
      const btnExpand = svgEl("g", {
        class: "flow-btn-group flow-toggle-btn",
        "data-action": "toggle-expand",
        "data-node-id": n.id,
        transform: `translate(${entry.w - 28}, 8)`
      });
      btnExpand.appendChild(svgEl("rect", { class: "flow-btn-rect", x: 0, y: 0, width: 20, height: 20 }));
      btnExpand.appendChild(svgEl("text", { class: "flow-btn-label", x: 10, y: 10 }, isExpanded ? "-" : "+"));
      btnExpand.addEventListener("click", function (ev) {
        ev.stopPropagation();
        toggleExpand(n.id);
      });
      g.appendChild(btnExpand);

      const btnFocus = svgEl("g", {
        class: "flow-btn-group flow-focus-btn",
        "data-action": "focus-inside",
        "data-node-id": n.id,
        transform: `translate(${entry.w - 52}, 8)`
      });
      btnFocus.appendChild(svgEl("rect", { class: "flow-btn-rect", x: 0, y: 0, width: 20, height: 20 }));
      btnFocus.appendChild(svgEl("text", { class: "flow-btn-label", x: 10, y: 10 }, "⤢"));
      btnFocus.addEventListener("click", function (ev) {
        ev.stopPropagation();
        setFocusNode(n.id);
      });
      g.appendChild(btnFocus);
    }

    // Title (dynamically un-truncates as user widens box via corner handle!)
    const titleX = 13 + badgeW + extraBadgeW + 7;
    const availTitlePx = Math.max(40, entry.w - titleX - reservedRight);
    const maxChars = Math.max(8, Math.floor(availTitlePx / 7.0));
    const fontSize = (11.5 + imp * 2.5).toFixed(1);
    g.appendChild(
      svgEl(
        "text",
        {
          class: "flow-title-text",
          x: titleX,
          y: 22,
          "font-size": fontSize
        },
        truncate(n.label || n.id, maxChars)
      )
    );

    if (!isContainer) {
      const subParts = [];
      if (diffStatus === "deleted") {
        subParts.push("deleted ghost · click to restore");
      } else {
        if (n.isProjected) subParts.push("boundary");
        if (n.line) subParts.push(`L${n.line}${n.endLine && n.endLine !== n.line ? "-" + n.endLine : ""}`);
        if (n.subkind && n.kind !== "logic_step") subParts.push(n.subkind);
        if (n.signature && entry.w >= 230) subParts.push(n.signature);
      }
      const subText = subParts.join(" · ");
      if (subText) {
        g.appendChild(
          svgEl(
            "text",
            {
              class: "flow-subtitle-text",
              x: 13,
              y: 41
            },
            truncate(subText, Math.max(10, Math.floor((entry.w - 26) / 6.1)))
          )
        );
      }

      const badges = [];
      if (diffStatus === "deleted" && n.diff) {
        badges.push(`breaks ${n.diff.brokenInCount || 0} in / ${n.diff.brokenOutCount || 0} out`);
      } else if (diffStatus === "modified" && n.diff && Array.isArray(n.diff.changedFields)) {
        badges.push(`Δ ${n.diff.changedFields.slice(0, 2).join(", ")}`);
      }
      const sr = Array.isArray(n.stateReads) ? n.stateReads.length : 0;
      const sw = Array.isArray(n.stateWrites) ? n.stateWrites.length : 0;
      if (sr + sw > 0) badges.push(`self* R${sr}/W${sw}`);
      const ins = Array.isArray(n.inputs) ? n.inputs.length : 0;
      const outs = Array.isArray(n.outputs) ? n.outputs.length : 0;
      if (ins + outs > 0) badges.push(`IO ${ins}→${outs}`);
      if (hasChildren) badges.push(`${kids.length} child`);
      if (badges.length > 0 && entry.h >= 66) {
        g.appendChild(
          svgEl(
            "text",
            {
              class: "flow-meta-text",
              x: 13,
              y: entry.h - 11
            },
            truncate(badges.join("  ·  "), Math.max(10, Math.floor((entry.w - 28) / 6)))
          )
        );
      }
    }

    // Corner resize handle
    g.appendChild(buildResizeGripSvg(entry.w, entry.h, "resize-node", n.id));

    // Interactions: Hover, Drag, Resize, Click, Double-click
    g.addEventListener("mouseenter", function () {
      if (state.interaction) return;
      state.hoveredNodeId = n.id;
      applyHighlightState();
    });
    g.addEventListener("mouseleave", function () {
      if (state.interaction) return;
      if (state.hoveredNodeId === n.id) {
        state.hoveredNodeId = null;
        applyHighlightState();
      }
    });

    g.addEventListener("mousedown", function (ev) {
      if (ev.button !== 0) return;
      if (ev.target.closest && ev.target.closest(".flow-btn-group")) return;
      const onResize = ev.target.closest && ev.target.closest('[data-action="resize-node"]');
      ev.stopPropagation();

      if (onResize) {
        state.interaction = {
          mode: "node_resizing",
          nodeId: n.id,
          stableKey: entry.stableKey,
          startX: ev.clientX,
          startY: ev.clientY,
          origW: entry.w,
          origH: entry.h
        };
        dom.canvasWrap.classList.add("is-resizing-item");
      } else {
        const curOff = state.userOffsets.get(entry.stableKey) || { dx: 0, dy: 0 };
        state.interaction = {
          mode: "node_pending",
          nodeId: n.id,
          stableKey: entry.stableKey,
          startX: ev.clientX,
          startY: ev.clientY,
          origDx: curOff.dx,
          origDy: curOff.dy
        };
      }
    });

    g.addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (state.lastPointerDragged) {
        state.lastPointerDragged = false;
        return;
      }
      state.selectedNodeId = n.id;
      state.selectedAnnotId = null;
      applyHighlightState();
      updateInspector();
    });

    g.addEventListener("dblclick", function (ev) {
      ev.stopPropagation();
      if (state.lastPointerDragged) return;
      if (hasChildren) {
        setFocusNode(n.id);
      } else {
        state.selectedNodeId = n.id;
        state.selectedAnnotId = null;
        applyHighlightState();
        updateInspector();
      }
    });

    return g;
  }

  function renderEdgeItem(item) {
    const e = item.edge;
    const diffStatus = e.diffStatus || "unchanged";
    const classes = ["flow-edge", `kind-${e.kind}`];
    if (e.is_feedback) classes.push("is-feedback");
    if (e.is_io_source) classes.push("is-io-source");
    if (diffStatus === "added") classes.push("edge-diff-added");
    else if (diffStatus === "deleted") classes.push("edge-diff-deleted");
    else if (state.diffFocusOnly) classes.push("is-diff-unchanged-dimmed");

    let defaultMarker = "url(#arrow-default)";
    if (diffStatus === "deleted") defaultMarker = "url(#arrow-deleted)";
    else if (diffStatus === "added") defaultMarker = "url(#arrow-added)";
    else if (e.is_feedback || e.kind === "state_feedback") defaultMarker = "url(#arrow-feedback)";
    else if (e.kind === "library_feed") defaultMarker = "url(#arrow-library)";
    else if (e.kind === "io_sink" || e.is_io_source) defaultMarker = "url(#arrow-io)";

    const g = svgEl("g", {
      class: classes.join(" "),
      "data-edge-id": e.id,
      "data-kind": e.kind,
      "data-diff-status": diffStatus,
      "data-source": e.source,
      "data-target": e.target,
      "data-feedback": e.is_feedback ? "true" : "false"
    });

    g.appendChild(svgEl("path", { class: "edge-hit", d: item.d }));
    g.appendChild(svgEl("path", { class: "edge-line", d: item.d, "marker-end": defaultMarker }));
    g.appendChild(svgEl("path", { class: "edge-chevrons", d: item.d }));

    if (e.label) {
      const text = truncate(e.label, 28);
      const pillW = Math.max(28, text.length * 6 + 12);
      const lx = item.labelPos.x;
      const ly = item.labelPos.y;
      const lg = svgEl("g", { class: "edge-label", transform: `translate(${lx.toFixed(1)}, ${ly.toFixed(1)})` });
      lg.appendChild(
        svgEl("rect", {
          class: "edge-label-bg",
          x: -pillW / 2,
          y: -9,
          width: pillW,
          height: 18
        })
      );
      lg.appendChild(svgEl("text", { class: "edge-label-text", x: 0, y: 0 }, text));
      g.appendChild(lg);
    }

    return g;
  }

  function applyHighlightState() {
    if (!dom.svg) return;
    const activeId = state.hoveredNodeId || state.selectedNodeId;
    const edgeEls = dom.layerEdges ? Array.from(dom.layerEdges.children) : [];
    const nodeEls = [
      ...(dom.layerContainers ? Array.from(dom.layerContainers.children) : []),
      ...(dom.layerNodes ? Array.from(dom.layerNodes.children) : [])
    ];

    const neighborIds = new Set();

    for (const el of edgeEls) {
      el.classList.remove(
        "is-highlighted",
        "is-dimmed",
        "dir-incoming",
        "dir-outgoing",
        "dir-library",
        "dir-feedback",
        "dir-deleted"
      );
      const line = el.querySelector(".edge-line");
      const kind = el.getAttribute("data-kind");
      const diffSt = el.getAttribute("data-diff-status") || "unchanged";
      const src = el.getAttribute("data-source");
      const tgt = el.getAttribute("data-target");
      const isFb = el.getAttribute("data-feedback") === "true";
      const isIoSrc = el.classList.contains("is-io-source");

      let defaultMarker = "url(#arrow-default)";
      if (diffSt === "deleted") defaultMarker = "url(#arrow-deleted)";
      else if (diffSt === "added") defaultMarker = "url(#arrow-added)";
      else if (isFb || kind === "state_feedback") defaultMarker = "url(#arrow-feedback)";
      else if (kind === "library_feed") defaultMarker = "url(#arrow-library)";
      else if (kind === "io_sink" || isIoSrc) defaultMarker = "url(#arrow-io)";

      if (!activeId) {
        if (line) line.setAttribute("marker-end", defaultMarker);
        continue;
      }

      if (src === activeId || tgt === activeId) {
        el.classList.add("is-highlighted");
        if (src !== activeId) neighborIds.add(src);
        if (tgt !== activeId) neighborIds.add(tgt);

        let dirClass = "dir-outgoing";
        let marker = "url(#arrow-outgoing)";
        if (diffSt === "deleted") {
          dirClass = "dir-deleted";
          marker = "url(#arrow-deleted)";
        } else if (isFb || kind === "state_feedback") {
          dirClass = "dir-feedback";
          marker = "url(#arrow-feedback)";
        } else if (kind === "library_feed") {
          dirClass = "dir-library";
          marker = "url(#arrow-library)";
        } else if (tgt === activeId) {
          dirClass = "dir-incoming";
          marker = "url(#arrow-incoming)";
        }
        el.classList.add(dirClass);
        if (line) line.setAttribute("marker-end", marker);
      } else {
        el.classList.add("is-dimmed");
        if (line) line.setAttribute("marker-end", defaultMarker);
      }
    }

    for (const el of nodeEls) {
      el.classList.remove("is-selected", "is-neighbor", "is-dimmed");
      const id = el.getAttribute("data-node-id");
      if (!activeId) continue;
      if (id === activeId) {
        el.classList.add("is-selected");
      } else if (neighborIds.has(id)) {
        el.classList.add("is-neighbor");
      } else {
        el.classList.add("is-dimmed");
      }
    }
  }

  function render() {
    if (!dom.layerContainers || !dom.layerEdges || !dom.layerNodes) return;
    if (dom.layerAnnotations) dom.layerAnnotations.replaceChildren();
    dom.layerContainers.replaceChildren();
    dom.layerEdges.replaceChildren();
    dom.layerNodes.replaceChildren();

    // Render custom user Group Boxes first (background), Sticky Notes on top of annotations layer
    if (dom.layerAnnotations) {
      const groups = state.annotations.filter((a) => a.type === "group");
      const notes = state.annotations.filter((a) => a.type === "note");
      for (const grp of groups) dom.layerAnnotations.appendChild(renderAnnotationBox(grp));
      for (const nt of notes) dom.layerAnnotations.appendChild(renderAnnotationBox(nt));
    }

    const viewModel = buildViewModel();
    if (!viewModel.rootItems || viewModel.rootItems.length === 0) {
      if (dom.emptyState && state.annotations.length === 0) {
        dom.emptyState.classList.remove("is-hidden");
      }
      state.lastRendered = null;
      return;
    }
    if (dom.emptyState) dom.emptyState.classList.add("is-hidden");

    const layout = layoutTree(viewModel);
    const routedEdges = routeEdges(viewModel, layout);

    state.lastRendered = {
      viewModel,
      viewNodeById: viewModel.viewNodeById,
      viewParentById: viewModel.viewParentById,
      layout,
      routedEdges
    };

    const sortedContainers = layout.containers.slice().sort((a, b) => (a.node.depth || 0) - (b.node.depth || 0));
    for (const c of sortedContainers) {
      dom.layerContainers.appendChild(renderNodeBox(c, true));
    }

    for (const re of routedEdges) {
      dom.layerEdges.appendChild(renderEdgeItem(re));
    }

    for (const leaf of layout.leaves) {
      dom.layerNodes.appendChild(renderNodeBox(leaf, false));
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const r of layout.layoutById.values()) {
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.w > maxX) maxX = r.x + r.w;
      if (r.y + r.h > maxY) maxY = r.y + r.h;
    }
    for (const a of state.annotations) {
      if (a.x < minX) minX = a.x;
      if (a.y < minY) minY = a.y;
      if (a.x + a.w > maxX) maxX = a.x + a.w;
      if (a.y + a.h > maxY) maxY = a.y + a.h;
    }
    if (!isFinite(minX)) {
      minX = 0;
      minY = 0;
      maxX = 800;
      maxY = 500;
    }
    state.lastBounds = {
      minX,
      minY,
      width: Math.max(200, maxX - minX),
      height: Math.max(150, maxY - minY + 56)
    };

    applyPanZoom();
    applyHighlightState();
  }

  function applyPanZoom() {
    if (!dom.viewport) return;
    const { x, y, scale } = state.panZoom;
    dom.viewport.setAttribute("transform", `translate(${x.toFixed(1)}, ${y.toFixed(1)}) scale(${scale.toFixed(4)})`);
  }

  function fitToScreen() {
    if (!dom.canvasWrap) return;
    const cw = dom.canvasWrap.clientWidth || 1000;
    const ch = dom.canvasWrap.clientHeight || 650;
    const b = state.lastBounds;
    const pad = 40;
    const scaleX = (cw - pad * 2) / Math.max(1, b.width);
    const scaleY = (ch - pad * 2) / Math.max(1, b.height);
    const scale = clamp(Math.min(scaleX, scaleY, 1.35), 0.12, 1.5);
    const x = Math.round((cw - b.width * scale) / 2 - b.minX * scale);
    const y = Math.round((ch - b.height * scale) / 2 - b.minY * scale);
    state.panZoom = { x, y, scale };
    applyPanZoom();
  }

  function viewportCenterWorld() {
    const cw = (dom.canvasWrap && dom.canvasWrap.clientWidth) || 900;
    const ch = (dom.canvasWrap && dom.canvasWrap.clientHeight) || 600;
    const wx = (cw / 2 - state.panZoom.x) / state.panZoom.scale;
    const wy = (ch / 2 - state.panZoom.y) / state.panZoom.scale;
    return { x: snapVal(wx), y: snapVal(wy) };
  }

  function addAnnotation(type) {
    const c = viewportCenterWorld();
    const w = type === "group" ? 320 : 210;
    const h = type === "group" ? 200 : 108;
    const id = `annot_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const annot = {
      id,
      type,
      x: snapVal(c.x - w / 2),
      y: snapVal(c.y - h / 2),
      w,
      h,
      text: type === "group" ? "Custom Group Zone" : "Architecture note...",
      themeIdx: state.annotations.length % ANNOT_THEMES.length
    };
    state.annotations.push(annot);
    state.selectedAnnotId = id;
    state.selectedNodeId = null;
    updateInspector();
    render();
    schedulePersistSandbox();
  }

  function renderPills(container, items, cls, formatter) {
    container.replaceChildren();
    for (const item of items) {
      const span = document.createElement("span");
      span.className = "cfe-pill " + cls;
      span.textContent = formatter(item);
      container.appendChild(span);
    }
  }

  function renderMetrics(metrics) {
    if (!dom.inspMetrics) return;
    dom.inspMetrics.replaceChildren();
    const m = metrics || {};
    const rows = [
      ["LOC", m.loc ?? 0, Math.max(50, m.loc || 1)],
      ["Complexity", m.complexity ?? 0, Math.max(15, m.complexity || 1)],
      ["In-Degree", m.inDegree ?? 0, Math.max(10, m.inDegree || 1)],
      ["Out-Degree", m.outDegree ?? 0, Math.max(10, m.outDegree || 1)]
    ];
    for (const [label, val, maxRef] of rows) {
      const item = document.createElement("div");
      item.className = "cfe-metric-item";
      const top = document.createElement("div");
      top.className = "cfe-metric-row";
      const lbl = document.createElement("span");
      lbl.textContent = label;
      const num = document.createElement("strong");
      num.textContent = String(val);
      top.appendChild(lbl);
      top.appendChild(num);

      const track = document.createElement("div");
      track.className = "cfe-metric-track";
      const fill = document.createElement("div");
      fill.className = "cfe-metric-fill";
      fill.style.width = `${clamp(Math.round((Number(val) / maxRef) * 100), val > 0 ? 8 : 0, 100)}%`;
      track.appendChild(fill);

      item.appendChild(top);
      item.appendChild(track);
      dom.inspMetrics.appendChild(item);
    }
  }

  function renderUnifiedDiffViewer(container, unifiedText, fallbackCode, fallbackMode) {
    if (!container) return;
    container.replaceChildren();
    let lines = [];
    if (unifiedText && unifiedText.trim()) {
      lines = unifiedText.split(/\r?\n/);
    } else if (fallbackCode) {
      const prefix = fallbackMode === "deleted" ? "- " : fallbackMode === "added" ? "+ " : "  ";
      lines = fallbackCode.split(/\r?\n/).map((l) => prefix + l);
    }

    if (lines.length === 0) {
      const empty = document.createElement("div");
      empty.className = "cfe-diff-line is-ctx";
      empty.textContent = "(Child blocks modified inside container)";
      container.appendChild(empty);
      return;
    }

    for (const ln of lines) {
      if (ln.startsWith("---") || ln.startsWith("+++")) continue;
      const div = document.createElement("div");
      let cls = "cfe-diff-line is-ctx";
      if (ln.startsWith("@@")) cls = "cfe-diff-line is-hunk";
      else if (ln.startsWith("+")) cls = "cfe-diff-line is-add";
      else if (ln.startsWith("-")) cls = "cfe-diff-line is-del";
      div.className = cls;
      div.textContent = ln;
      container.appendChild(div);
    }
  }

  function applyInspectorGeometry() {
    if (!dom.inspectorCard) return;
    if (!state.inspectorGeom) {
      dom.inspectorCard.style.left = "";
      dom.inspectorCard.style.top = "12px";
      dom.inspectorCard.style.right = "12px";
      dom.inspectorCard.style.width = "356px";
      dom.inspectorCard.style.height = "";
      return;
    }
    const cw = (dom.canvasWrap && dom.canvasWrap.clientWidth) || window.innerWidth || 900;
    const ch = (dom.canvasWrap && dom.canvasWrap.clientHeight) || window.innerHeight || 600;
    const w = clamp(state.inspectorGeom.width || 356, 280, Math.max(290, cw - 20));
    const left = clamp(state.inspectorGeom.left, 8, Math.max(8, cw - w - 8));
    const top = clamp(state.inspectorGeom.top, 8, Math.max(8, ch - 80));
    dom.inspectorCard.style.right = "auto";
    dom.inspectorCard.style.left = `${Math.round(left)}px`;
    dom.inspectorCard.style.top = `${Math.round(top)}px`;
    dom.inspectorCard.style.width = `${Math.round(w)}px`;
    if (state.inspectorGeom.height) {
      const h = clamp(state.inspectorGeom.height, 220, Math.max(220, ch - top - 12));
      dom.inspectorCard.style.height = `${Math.round(h)}px`;
    } else {
      dom.inspectorCard.style.height = "";
    }
  }

  function updateInspector() {
    if (!dom.inspectorCard) return;
    if (!state.selectedNodeId) {
      dom.inspectorCard.classList.add("is-hidden");
      return;
    }
    const realId = resolveOriginalId(state.selectedNodeId);
    const node = state.nodeById.get(realId);
    if (!node) {
      dom.inspectorCard.classList.add("is-hidden");
      return;
    }

    dom.inspectorCard.classList.remove("is-hidden");
    applyInspectorGeometry();

    dom.inspKind.textContent = node.kind || "node";
    if (node.subkind) {
      dom.inspSubkind.textContent = node.subkind;
      dom.inspSubkind.classList.remove("is-hidden");
    } else {
      dom.inspSubkind.classList.add("is-hidden");
    }

    const diff = node.diff || null;
    const diffStatus = (diff && diff.status) || "unchanged";
    if (dom.inspDiffBadge) {
      if (diffStatus !== "unchanged") {
        dom.inspDiffBadge.textContent =
          diffStatus === "deleted" ? "DELETED" : diffStatus === "added" ? "NEW" : "CHANGED";
        dom.inspDiffBadge.className = `cfe-diff-badge is-${diffStatus}`;
      } else {
        dom.inspDiffBadge.className = "cfe-diff-badge is-hidden";
      }
    }

    const imp = typeof node.importance === "number" ? node.importance : 0;
    dom.inspImp.textContent = `IMP ${imp.toFixed(2)}`;
    dom.inspLabel.textContent = node.label || node.id;
    dom.inspQname.textContent = node.qualifiedName || node.id;
    dom.inspLocation.textContent = `${baseName(node.file)}:${node.line || 1}${node.endLine && node.endLine !== node.line ? "-" + node.endLine : ""}`;

    // Agent Before vs After Review Section
    if (dom.inspDiffWrap) {
      if (diff && diffStatus !== "unchanged") {
        dom.inspDiffWrap.className = `cfe-insp-section cfe-insp-diff-box is-${diffStatus}`;
        if (diffStatus === "deleted") {
          dom.inspDiffTitle.textContent = "Deleted Block — Review Before Removing";
          const inBrk = diff.brokenInCount || 0;
          const outBrk = diff.brokenOutCount || 0;
          dom.inspDiffSummary.textContent =
            `Agent deleted this ${node.kind} (${inBrk} incoming, ${outBrk} outgoing flow connection(s) severed). Restore it or confirm deletion:`;
          renderUnifiedDiffViewer(dom.inspDiffCode, diff.unifiedDiff, diff.beforeCode, "deleted");
          dom.inspBtnRestore.classList.toggle("is-hidden", !diff.restorePatch);
          if (diff.restorePatch && diff.restorePatch.restoresEnclosingBlock) {
            dom.inspBtnRestore.textContent = "↩ Restore Enclosing Block";
          } else {
            dom.inspBtnRestore.textContent = "↩ Restore Deleted Code";
          }
          dom.inspBtnRevert.classList.add("is-hidden");
          dom.inspBtnRemoveAdded.classList.add("is-hidden");
          dom.inspBtnConfirmDiff.classList.remove("is-hidden");
          dom.inspBtnConfirmDiff.textContent = "✓ Confirm Delete";
        } else if (diffStatus === "modified") {
          const isBreaking = isNodeBreakingContract(node);
          dom.inspDiffTitle.textContent = isBreaking
            ? "⚠ Breaking API Contract Change (Before ↔ After)"
            : "Modified Block (Before ↔ After)";
          const fields = Array.isArray(diff.changedFields) && diff.changedFields.length > 0
            ? diff.changedFields.join(", ")
            : "child blocks";
          if (isBreaking) {
            const callers = diff.incomingCallerCount || 0;
            const kindNote = diff.contractChangeKind ? ` [${diff.contractChangeKind}]` : "";
            dom.inspDiffSummary.textContent =
              `Breaking contract alert (${callers} caller(s)${kindNote}) — Changed: ${fields}`;
          } else {
            dom.inspDiffSummary.textContent = `Changed: ${fields}`;
          }
          renderUnifiedDiffViewer(dom.inspDiffCode, diff.unifiedDiff, diff.afterCode, "modified");
          dom.inspBtnRestore.classList.add("is-hidden");
          dom.inspBtnRevert.classList.toggle("is-hidden", !diff.revertPatch);
          dom.inspBtnRemoveAdded.classList.add("is-hidden");
          dom.inspBtnConfirmDiff.classList.remove("is-hidden");
          dom.inspBtnConfirmDiff.textContent = "✓ Mark Reviewed";
        } else if (diffStatus === "added") {
          dom.inspDiffTitle.textContent = "Added by Agent (+NEW)";
          dom.inspDiffSummary.textContent = `New ${node.kind} added at L${node.line || 1}`;
          renderUnifiedDiffViewer(dom.inspDiffCode, diff.unifiedDiff, diff.afterCode, "added");
          dom.inspBtnRestore.classList.add("is-hidden");
          dom.inspBtnRevert.classList.add("is-hidden");
          dom.inspBtnRemoveAdded.classList.toggle("is-hidden", !diff.removePatch);
          dom.inspBtnConfirmDiff.classList.remove("is-hidden");
          dom.inspBtnConfirmDiff.textContent = "✓ Accept Addition";
        }
      } else {
        dom.inspDiffWrap.className = "cfe-insp-section cfe-insp-diff-box is-hidden";
      }
    }

    if (node.signature) {
      dom.inspSig.textContent = node.signature;
      dom.inspSigWrap.classList.remove("is-hidden");
    } else {
      dom.inspSigWrap.classList.add("is-hidden");
    }

    if (node.docstring) {
      dom.inspDoc.textContent = node.docstring;
      dom.inspDocWrap.classList.remove("is-hidden");
    } else {
      dom.inspDocWrap.classList.add("is-hidden");
    }

    const inputs = Array.isArray(node.inputs) ? node.inputs : [];
    const outputs = Array.isArray(node.outputs) ? node.outputs : [];
    if (inputs.length > 0 || outputs.length > 0) {
      dom.inspIoWrap.classList.remove("is-hidden");
      renderPills(dom.inspInputs, inputs, "cfe-pill-in", (i) => {
        const typ = i.type && i.type !== "any" ? `: ${i.type}` : "";
        const def = i.default !== null && i.default !== undefined ? ` = ${i.default}` : "";
        return `in ${i.name}${typ}${def}`;
      });
      renderPills(dom.inspOutputs, outputs, "cfe-pill-out", (o) => {
        const typ = o.type && o.type !== "any" ? `: ${o.type}` : "";
        const expr = o.expr ? ` (${o.expr})` : "";
        return `out ${o.name}${typ}${expr}`;
      });
    } else {
      dom.inspIoWrap.classList.add("is-hidden");
    }

    const sr = Array.isArray(node.stateReads) ? node.stateReads : [];
    const sw = Array.isArray(node.stateWrites) ? node.stateWrites : [];
    if (sr.length > 0 || sw.length > 0) {
      dom.inspStateWrap.classList.remove("is-hidden");
      renderPills(dom.inspStateReads, sr, "cfe-pill-state-read", (s) => `read ${s}`);
      renderPills(dom.inspStateWrites, sw, "cfe-pill-state-write", (s) => `write ${s}`);
    } else {
      dom.inspStateWrap.classList.add("is-hidden");
    }

    const calls = Array.isArray(node.calls) ? node.calls : [];
    if (calls.length > 0) {
      dom.inspCallsWrap.classList.remove("is-hidden");
      renderPills(dom.inspCalls, calls, "", (c) => c);
    } else {
      dom.inspCallsWrap.classList.add("is-hidden");
    }

    renderMetrics(node.metrics);

    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    dom.inspBtnExpand.disabled = !hasChildren;
    dom.inspBtnExpand.textContent = state.expandedIds.has(node.id) ? "Collapse" : "Expand";
    dom.inspBtnFocus.disabled = !hasChildren;

    const viewNode =
      (state.lastRendered && state.lastRendered.viewNodeById.get(state.selectedNodeId)) || node;
    const sKey = stableLayoutKey(viewNode);
    const isPinned = state.userOffsets.has(sKey) || state.userSizes.has(sKey);
    if (dom.inspBtnResetNode) {
      dom.inspBtnResetNode.classList.toggle("is-hidden", !isPinned);
    }
  }

  function bindUIEvents() {
    if (dom.detailSlider) {
      dom.detailSlider.addEventListener("input", function () {
        applyDetailLevel(Number(dom.detailSlider.value));
        render();
        updateInspector();
      });
    }

    if (dom.btnFollowImports) {
      dom.btnFollowImports.addEventListener("click", function () {
        state.followImports = !state.followImports;
        syncFollowImportsUI();
        vscode.postMessage({ type: "toggleFollowImports", followImports: state.followImports });
      });
    }

    if (dom.btnPinSnapshot) {
      dom.btnPinSnapshot.addEventListener("click", function () {
        state.hasSnapshot = true;
        state.diffMode = "snapshot";
        syncDiffToolbarUI();
        vscode.postMessage({ type: "pinSnapshot" });
      });
    }

    if (dom.selectDiffMode) {
      dom.selectDiffMode.addEventListener("change", function () {
        state.diffMode = dom.selectDiffMode.value;
        vscode.postMessage({ type: "setDiffMode", diffMode: state.diffMode });
      });
    }

    if (dom.btnDiffFocus) {
      dom.btnDiffFocus.addEventListener("click", function () {
        state.diffFocusOnly = !state.diffFocusOnly;
        dom.btnDiffFocus.setAttribute("aria-pressed", state.diffFocusOnly ? "true" : "false");
        render();
      });
    }

    if (dom.btnSnapGrid) {
      dom.btnSnapGrid.addEventListener("click", function () {
        state.snapToGrid = !state.snapToGrid;
        syncSnapGridUI();
        schedulePersistSandbox();
      });
    }

    if (dom.btnAddGroup) {
      dom.btnAddGroup.addEventListener("click", function () {
        addAnnotation("group");
      });
    }

    if (dom.btnAddNote) {
      dom.btnAddNote.addEventListener("click", function () {
        addAnnotation("note");
      });
    }

    if (dom.btnHiddenPill && dom.hiddenPopover) {
      dom.btnHiddenPill.addEventListener("click", function (ev) {
        ev.stopPropagation();
        dom.hiddenPopover.classList.toggle("is-hidden");
      });
    }

    if (dom.btnShowAllHidden) {
      dom.btnShowAllHidden.addEventListener("click", function () {
        state.hiddenKeys.clear();
        state.hiddenLabels.clear();
        syncHiddenPillUI();
        syncDiffToolbarUI();
        render();
        updateInspector();
        schedulePersistSandbox();
      });
    }

    if (dom.btnResetLayout) {
      dom.btnResetLayout.addEventListener("click", resetAllLayout);
    }

    if (dom.btnFit) {
      dom.btnFit.addEventListener("click", fitToScreen);
    }

    if (dom.btnRefresh) {
      dom.btnRefresh.addEventListener("click", function () {
        vscode.postMessage({ type: "refresh" });
      });
    }

    if (dom.btnOpenFile) {
      dom.btnOpenFile.addEventListener("click", function () {
        vscode.postMessage({ type: "pickFile" });
      });
    }

    for (const btn of dom.filterButtons) {
      btn.addEventListener("click", function () {
        const key = btn.dataset.filter;
        if (!key || !(key in state.filters)) return;
        state.filters[key] = !state.filters[key];
        const active = state.filters[key];
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
        render();
      });
    }

    if (dom.inspectorClose) {
      dom.inspectorClose.addEventListener("click", function () {
        state.selectedNodeId = null;
        applyHighlightState();
        updateInspector();
      });
    }

    if (dom.inspBtnJump) {
      dom.inspBtnJump.addEventListener("click", function () {
        const realId = resolveOriginalId(state.selectedNodeId);
        const node = state.nodeById.get(realId);
        if (!node) return;
        const jumpLine =
          node.isGhostDeleted && node.diff && node.diff.restorePatch
            ? Math.max(1, node.diff.restorePatch.insertAfterLine || 1)
            : node.line || 1;
        vscode.postMessage({
          type: "jumpToSource",
          file: node.file,
          line: jumpLine,
          endLine: node.isGhostDeleted ? jumpLine : node.endLine || jumpLine
        });
      });
    }

    if (dom.inspBtnVscodeDiff) {
      dom.inspBtnVscodeDiff.addEventListener("click", function () {
        const realId = resolveOriginalId(state.selectedNodeId);
        const node = state.nodeById.get(realId);
        vscode.postMessage({
          type: "openVscodeDiff",
          file: node ? node.file : state.lastRootFile
        });
      });
    }

    if (dom.inspBtnRestore) {
      dom.inspBtnRestore.addEventListener("click", function () {
        const realId = resolveOriginalId(state.selectedNodeId);
        const node = state.nodeById.get(realId);
        if (!node || !node.diff || !node.diff.restorePatch) return;
        vscode.postMessage({
          type: "applyDiffAction",
          action: "restoreDeleted",
          nodeId: node.id,
          patch: node.diff.restorePatch
        });
      });
    }

    if (dom.inspBtnRevert) {
      dom.inspBtnRevert.addEventListener("click", function () {
        const realId = resolveOriginalId(state.selectedNodeId);
        const node = state.nodeById.get(realId);
        if (!node || !node.diff || !node.diff.revertPatch) return;
        vscode.postMessage({
          type: "applyDiffAction",
          action: "revertModified",
          nodeId: node.id,
          patch: node.diff.revertPatch
        });
      });
    }

    if (dom.inspBtnRemoveAdded) {
      dom.inspBtnRemoveAdded.addEventListener("click", function () {
        const realId = resolveOriginalId(state.selectedNodeId);
        const node = state.nodeById.get(realId);
        if (!node || !node.diff || !node.diff.removePatch) return;
        vscode.postMessage({
          type: "applyDiffAction",
          action: "removeAdded",
          nodeId: node.id,
          patch: node.diff.removePatch
        });
      });
    }

    if (dom.inspBtnConfirmDiff) {
      dom.inspBtnConfirmDiff.addEventListener("click", function () {
        const realId = resolveOriginalId(state.selectedNodeId);
        const node = state.nodeById.get(realId);
        if (!node) return;
        const sKey = stableSymbolId(node);
        state.acceptedDiffKeys.add(sKey);
        if (node.diff && node.diff.status === "deleted") {
          state.selectedNodeId = null;
        }
        syncDiffToolbarUI();
        render();
        updateInspector();
        schedulePersistSandbox();
      });
    }

    if (dom.inspBtnExpand) {
      dom.inspBtnExpand.addEventListener("click", function () {
        const realId = resolveOriginalId(state.selectedNodeId);
        if (realId) toggleExpand(realId);
      });
    }

    if (dom.inspBtnFocus) {
      dom.inspBtnFocus.addEventListener("click", function () {
        const realId = resolveOriginalId(state.selectedNodeId);
        if (realId) setFocusNode(realId);
      });
    }

    if (dom.inspBtnHide) {
      dom.inspBtnHide.addEventListener("click", function () {
        if (state.selectedNodeId) hideNode(state.selectedNodeId);
      });
    }

    if (dom.inspBtnResetNode) {
      dom.inspBtnResetNode.addEventListener("click", function () {
        const viewNode =
          (state.lastRendered && state.lastRendered.viewNodeById.get(state.selectedNodeId)) ||
          state.nodeById.get(resolveOriginalId(state.selectedNodeId));
        resetSingleNodeLayout(viewNode);
      });
    }

    // Draggable & Resizable Inspector Card
    if (dom.inspectorHeader && dom.inspectorCard) {
      dom.inspectorHeader.addEventListener("mousedown", function (ev) {
        if (ev.button !== 0) return;
        if (ev.target.closest && ev.target.closest("button")) return;
        ev.preventDefault();
        const wrapRect = dom.canvasWrap.getBoundingClientRect();
        const cardRect = dom.inspectorCard.getBoundingClientRect();
        state.interaction = {
          mode: "inspector_dragging",
          startX: ev.clientX,
          startY: ev.clientY,
          origLeft: cardRect.left - wrapRect.left,
          origTop: cardRect.top - wrapRect.top,
          width: cardRect.width,
          height: state.inspectorGeom ? state.inspectorGeom.height : null
        };
      });

      dom.inspectorHeader.addEventListener("dblclick", function (ev) {
        if (ev.target.closest && ev.target.closest("button")) return;
        state.inspectorGeom = null;
        applyInspectorGeometry();
        schedulePersistSandbox();
      });
    }

    if (dom.inspectorResizeGrip && dom.inspectorCard) {
      dom.inspectorResizeGrip.addEventListener("mousedown", function (ev) {
        if (ev.button !== 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        const wrapRect = dom.canvasWrap.getBoundingClientRect();
        const cardRect = dom.inspectorCard.getBoundingClientRect();
        state.interaction = {
          mode: "inspector_resizing",
          startX: ev.clientX,
          startY: ev.clientY,
          left: cardRect.left - wrapRect.left,
          top: cardRect.top - wrapRect.top,
          origW: cardRect.width,
          origH: cardRect.height
        };
      });
    }

    // Inline Annotation Text Editor events
    if (dom.inlineEditorInput) {
      dom.inlineEditorInput.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape") {
          ev.preventDefault();
          commitInlineAnnotationEditor(false);
        } else if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
          ev.preventDefault();
          commitInlineAnnotationEditor(true);
        }
      });
      dom.inlineEditorInput.addEventListener("blur", function () {
        commitInlineAnnotationEditor(true);
      });
    }

    // Keyboard shortcuts (Hide block / Delete annotation / Escape)
    window.addEventListener("keydown", function (ev) {
      const tag = (ev.target && ev.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (ev.key === "Escape") {
        if (dom.hiddenPopover) dom.hiddenPopover.classList.add("is-hidden");
        state.selectedNodeId = null;
        state.selectedAnnotId = null;
        applyHighlightState();
        updateInspector();
        render();
      } else if (ev.key === "h" || ev.key === "H") {
        if (state.selectedNodeId) {
          ev.preventDefault();
          hideNode(state.selectedNodeId);
        }
      } else if (ev.key === "Delete" || ev.key === "Backspace") {
        if (state.selectedAnnotId) {
          ev.preventDefault();
          state.annotations = state.annotations.filter((a) => a.id !== state.selectedAnnotId);
          state.selectedAnnotId = null;
          render();
          schedulePersistSandbox();
        } else if (state.selectedNodeId) {
          ev.preventDefault();
          hideNode(state.selectedNodeId);
        }
      }
    });

    // Unified Canvas Pointer Engine: Pan, Node Drag, Node Resize, Annotation Drag/Resize, Inspector Drag/Resize
    window.addEventListener(
      "mousedown",
      function () {
        state.lastPointerDragged = false;
      },
      true
    );

    if (dom.canvasWrap && dom.svg) {
      dom.svg.addEventListener("mousedown", function (ev) {
        if (ev.button !== 0) return;
        if (
          ev.target.closest &&
          ev.target.closest(".flow-node, .flow-container, .flow-user-group, .flow-user-note")
        ) {
          return;
        }
        if (dom.hiddenPopover) dom.hiddenPopover.classList.add("is-hidden");
        state.interaction = {
          mode: "panning",
          startX: ev.clientX,
          startY: ev.clientY,
          origX: state.panZoom.x,
          origY: state.panZoom.y
        };
        dom.canvasWrap.classList.add("is-panning");
      });

      window.addEventListener("mousemove", function (ev) {
        const ix = state.interaction;
        if (!ix) return;

        const dxScreen = ev.clientX - ix.startX;
        const dyScreen = ev.clientY - ix.startY;
        const scale = state.panZoom.scale || 1;

        if (ix.mode === "panning") {
          state.panZoom.x = ix.origX + dxScreen;
          state.panZoom.y = ix.origY + dyScreen;
          applyPanZoom();
          return;
        }

        if (ix.mode === "node_pending") {
          if (Math.hypot(dxScreen, dyScreen) < 4) return;
          ix.mode = "node_dragging";
          dom.canvasWrap.classList.add("is-dragging-item");
        }

        if (ix.mode === "node_dragging") {
          const nextDx = snapVal(ix.origDx + dxScreen / scale);
          const nextDy = snapVal(ix.origDy + dyScreen / scale);
          state.userOffsets.set(ix.stableKey, { dx: nextDx, dy: nextDy });
          render();
          return;
        }

        if (ix.mode === "node_resizing") {
          const nextW = Math.max(148, snapVal(ix.origW + dxScreen / scale));
          const nextH = Math.max(50, snapVal(ix.origH + dyScreen / scale));
          state.userSizes.set(ix.stableKey, { w: nextW, h: nextH });
          render();
          return;
        }

        if (ix.mode === "annot_dragging") {
          const annot = state.annotations.find((a) => a.id === ix.annotId);
          if (!annot) return;
          const wdx = snapVal(dxScreen / scale);
          const wdy = snapVal(dyScreen / scale);
          annot.x = ix.origX + wdx;
          annot.y = ix.origY + wdy;
          for (const cap of ix.capturedKeys || []) {
            state.userOffsets.set(cap.key, {
              dx: cap.origDx + wdx,
              dy: cap.origDy + wdy
            });
          }
          render();
          return;
        }

        if (ix.mode === "annot_resizing") {
          const annot = state.annotations.find((a) => a.id === ix.annotId);
          if (!annot) return;
          annot.w = Math.max(140, snapVal(ix.origW + dxScreen / scale));
          annot.h = Math.max(70, snapVal(ix.origH + dyScreen / scale));
          render();
          return;
        }

        if (ix.mode === "inspector_dragging") {
          state.inspectorGeom = {
            left: ix.origLeft + dxScreen,
            top: ix.origTop + dyScreen,
            width: ix.width,
            height: ix.height
          };
          applyInspectorGeometry();
          return;
        }

        if (ix.mode === "inspector_resizing") {
          state.inspectorGeom = {
            left: ix.left,
            top: ix.top,
            width: ix.origW + dxScreen,
            height: ix.origH + dyScreen
          };
          applyInspectorGeometry();
        }
      });

      window.addEventListener("mouseup", function (ev) {
        const ix = state.interaction;
        if (!ix) return;
        const moved = Math.hypot(ev.clientX - ix.startX, ev.clientY - ix.startY);
        const mode = ix.mode;
        state.interaction = null;

        dom.canvasWrap.classList.remove("is-panning", "is-dragging-item", "is-resizing-item");

        if (mode === "panning") {
          if (
            moved < 4 &&
            !(
              ev.target.closest &&
              ev.target.closest(".flow-node, .flow-container, .flow-user-group, .flow-user-note, #inspector-card")
            )
          ) {
            state.selectedNodeId = null;
            state.selectedAnnotId = null;
            applyHighlightState();
            updateInspector();
            render();
          }
          return;
        }

        if (
          mode === "node_dragging" ||
          mode === "node_resizing" ||
          mode === "annot_dragging" ||
          mode === "annot_resizing" ||
          mode === "inspector_dragging" ||
          mode === "inspector_resizing"
        ) {
          state.lastPointerDragged = true;
          updateInspector();
          schedulePersistSandbox();
        }
      });

      dom.canvasWrap.addEventListener(
        "wheel",
        function (ev) {
          if (ev.target.closest && ev.target.closest("#inspector-card, #hidden-popover, #inline-editor-wrap")) {
            return;
          }
          ev.preventDefault();
          const rect = dom.canvasWrap.getBoundingClientRect();
          const mx = ev.clientX - rect.left;
          const my = ev.clientY - rect.top;
          const factor = ev.deltaY < 0 ? 1.1 : 1 / 1.1;
          const oldScale = state.panZoom.scale;
          const newScale = clamp(oldScale * factor, 0.1, 3.0);
          state.panZoom.x = mx - ((mx - state.panZoom.x) / oldScale) * newScale;
          state.panZoom.y = my - ((my - state.panZoom.y) / oldScale) * newScale;
          state.panZoom.scale = newScale;
          applyPanZoom();
        },
        { passive: false }
      );
    }

    window.addEventListener("message", function (event) {
      const msg = event && event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "loading") {
        setStatusBanner("loading", `Analyzing ${baseName(msg.file) || "Python file"}...`);
      } else if (msg.type === "graphData") {
        setStatusBanner(null);
        loadGraph(msg.payload, msg.state);
      } else if (msg.type === "analysisError") {
        setStatusBanner("error", msg.message || "Analysis failed", msg.details ? [String(msg.details)] : []);
      }
    });
  }

  document.addEventListener("DOMContentLoaded", function () {
    cacheDom();
    bindUIEvents();
    if (window.__INITIAL_FLOW_GRAPH__) {
      loadGraph(window.__INITIAL_FLOW_GRAPH__, {
        followImports: Boolean(window.__INITIAL_FLOW_GRAPH__.followImports),
        diffMode: window.__INITIAL_FLOW_GRAPH__.diffMode || "off",
        hasSnapshot: Boolean(window.__INITIAL_FLOW_GRAPH__.diffSummary),
        activeFile: window.__INITIAL_FLOW_GRAPH__.rootFile || ""
      });
    } else {
      render();
    }
    vscode.postMessage({ type: "ready" });
  });
})();
