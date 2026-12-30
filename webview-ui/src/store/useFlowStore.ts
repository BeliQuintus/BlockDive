import { create } from 'zustand';
import {
  getPersistedWebviewState,
  hasLiveBridge,
  isEmbeddedInVsCode,
  requestSaveBlueprint,
  savePersistedWebviewState,
} from '../bridge/vscodeApi';
import {
  ROOT_LAYER_KEY,
  createEmptyBlueprint,
  type ActiveLens,
  type AgentSuggestion,
  type ArchRule,
  type ArchRulesConfig,
  type BlockDiveBlueprint,
  type BlockDiveLayoutFile,
  type BlueprintDrawerTab,
  type BlueprintVerificationReport,
  type CustomGroup,
  type DiffViewMode,
  type EdgeKind,
  type EdgeOffset,
  type EdgeRouteStyle,
  type FileSourcePayload,
  type FlowGraph,
  type FlowNode,
  type GhostBlock,
  type GhostBlockKind,
  type HostStateMeta,
  type IsolationDirection,
  type IsolationMode,
  type IsolationState,
  type LayerLayoutOverrides,
  type LayoutDirection,
  type NoiseFilters,
  type ThemeMode,
  type UndoableSnapshot,
  type ViewportState,
} from '../types';
import {
  DEFAULT_LAYOUT_DIRECTION,
  DEFAULT_LAYOUT_SPACING,
  clampLayoutSpacing,
  isValidLayoutDirection,
} from '../layout/layoutModes';
import {
  DEFAULT_EDGE_STYLE,
  isValidEdgeRouteStyle,
} from '../utils/edgeRouting';
import {
  createDefaultKindVisibility,
  type KindGroupKey,
  type KindVisibilityMap,
} from '../utils/kindVisibility';
import { evaluateGuardrailsLocally } from '../utils/guardrailsLocal';

const MAX_UNDO_HISTORY = 50;
const MIN_DEPTH_HORIZON = 1;
const MAX_DEPTH_HORIZON = 6;

export function layerKeyOf(layerId: string | null): string {
  return layerId ?? ROOT_LAYER_KEY;
}

export function createDefaultNoiseFilters(): NoiseFilters {
  return {
    hideStdlib: false,
    hideThirdParty: false,
    hideLogging: false,
    hideIO: false,
    hideDunders: false,
    hideTests: false,
    edgeKinds: {
      library_feed: true,
      call_flow: true,
      state_feedback: true,
      io_sink: true,
      control_flow: true,
    },
    minImportance: 0,
    hiddenNodeIds: [],
  };
}

/**
 * Clean UI initial filter state: hides stdlib and third-party libraries by default.
 */
export function createInitialUiNoiseFilters(): NoiseFilters {
  return {
    ...createDefaultNoiseFilters(),
    hideStdlib: true,
    hideThirdParty: true,
  };
}

export function createDefaultIsolationState(): IsolationState {
  return {
    active: false,
    focusNodeId: null,
    hops: 1,
    direction: 'both',
  };
}

function indexNodes(nodes: FlowNode[], map: Record<string, FlowNode> = {}): Record<string, FlowNode> {
  for (const node of nodes) {
    map[node.id] = node;
    if (node.children.length > 0) {
      indexNodes(node.children, map);
    }
  }
  return map;
}

function buildAncestorPath(nodeId: string, nodeById: Record<string, FlowNode>): string[] {
  const path: string[] = [];
  const visited = new Set<string>();
  let current: FlowNode | undefined = nodeById[nodeId];
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    path.unshift(current.id);
    current = current.parentId ? nodeById[current.parentId] : undefined;
  }
  return path;
}

function sanitizeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function sanitizeHops(value: unknown, fallback = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.floor(value));
}

function sanitizeDepthHorizon(value: unknown, fallback = MIN_DEPTH_HORIZON): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(MAX_DEPTH_HORIZON, Math.max(MIN_DEPTH_HORIZON, Math.floor(value)));
}

function sanitizeDiffSliderValue(value: unknown, fallback = 100): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(100, Math.max(0, Math.round(value)));
}

const STANDALONE_PREFS_KEY = 'blockdive.uiPrefs.v1';

function readStandalonePrefs(): {
  layoutDirection?: LayoutDirection;
  layoutSpacing?: number;
  edgeStyle?: EdgeRouteStyle;
} {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(STANDALONE_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      layoutDirection: isValidLayoutDirection(parsed.layoutDirection) ? parsed.layoutDirection : undefined,
      layoutSpacing: typeof parsed.layoutSpacing === 'number' ? clampLayoutSpacing(parsed.layoutSpacing) : undefined,
      edgeStyle: isValidEdgeRouteStyle(parsed.edgeStyle) ? parsed.edgeStyle : undefined,
    };
  } catch {
    return {};
  }
}

function saveStandalonePrefs(prefs: {
  layoutDirection: LayoutDirection;
  layoutSpacing: number;
  edgeStyle: EdgeRouteStyle;
}): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STANDALONE_PREFS_KEY, JSON.stringify(prefs));
    }
  } catch {
    // Ignore storage quota/access errors
  }
}

function isMultiModuleGraph(graph: FlowGraph): boolean {
  let modCount = 0;
  function walk(nodes: FlowNode[]): void {
    for (const n of nodes) {
      if (n.kind === 'module') {
        modCount += 1;
        if (modCount > 1) return;
      }
      if (n.children.length > 0) {
        walk(n.children);
        if (modCount > 1) return;
      }
    }
  }
  walk(graph.nodes);
  return modCount > 1;
}

function loadInitialPersistedState() {
  const persisted = getPersistedWebviewState();
  const standalone = isEmbeddedInVsCode() ? {} : readStandalonePrefs();
  const layerPath = Array.isArray(persisted?.layerPath)
    ? persisted.layerPath.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  const activeLayerId = layerPath.length > 0 ? (layerPath[layerPath.length - 1] ?? null) : null;
  const viewportHistory: Record<string, ViewportState> =
    persisted?.viewportHistory && typeof persisted.viewportHistory === 'object'
      ? { ...persisted.viewportHistory }
      : {};
  const theme: ThemeMode =
    persisted?.theme === 'light' ||
    persisted?.theme === 'high-contrast' ||
    persisted?.theme === 'dark'
      ? persisted.theme
      : 'dark';
  const diffViewMode: DiffViewMode =
    persisted?.diffViewMode === 'side-by-side' ||
    persisted?.diffViewMode === 'toggle' ||
    persisted?.diffViewMode === 'overlay'
      ? persisted.diffViewMode
      : 'overlay';
  const layoutDirection: LayoutDirection = isValidLayoutDirection(persisted?.layoutDirection)
    ? persisted.layoutDirection
    : (standalone.layoutDirection ?? DEFAULT_LAYOUT_DIRECTION);
  const layoutSpacing: number = clampLayoutSpacing(
    persisted?.layoutSpacing ?? standalone.layoutSpacing,
    DEFAULT_LAYOUT_SPACING
  );
  const edgeStyle: EdgeRouteStyle = isValidEdgeRouteStyle(persisted?.edgeStyle)
    ? persisted.edgeStyle
    : (standalone.edgeStyle ?? DEFAULT_EDGE_STYLE);

  return {
    layerPath,
    activeLayerId,
    viewportHistory,
    theme,
    diffViewMode,
    layoutDirection,
    layoutSpacing,
    edgeStyle,
  };
}

function cloneCustomGroups(
  groups: Record<string, CustomGroup> | null | undefined
): Record<string, CustomGroup> {
  if (!groups || typeof groups !== 'object') {
    return {};
  }
  const copy: Record<string, CustomGroup> = {};
  for (const [key, entry] of Object.entries(groups)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const id = typeof entry.id === 'string' && entry.id.trim().length > 0 ? entry.id.trim() : key;
    const label = typeof entry.label === 'string' && entry.label.trim().length > 0 ? entry.label.trim() : id;
    const parentLayerKey =
      typeof entry.parentLayerKey === 'string' && entry.parentLayerKey.length > 0
        ? entry.parentLayerKey
        : ROOT_LAYER_KEY;
    const memberIds = Array.isArray(entry.memberIds)
      ? Array.from(new Set(entry.memberIds.filter((m): m is string => typeof m === 'string' && m.length > 0)))
      : [];
    if (id.length > 0 && memberIds.length > 0) {
      copy[id] = {
        id,
        label,
        parentLayerKey,
        memberIds,
      };
    }
  }
  return copy;
}

function cloneFlattenedFolderIds(ids: string[] | null | undefined): string[] {
  if (!Array.isArray(ids)) {
    return [];
  }
  return Array.from(new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0)));
}

function cloneLayoutOverrides(
  overrides: Record<string, LayerLayoutOverrides> | null | undefined
): Record<string, LayerLayoutOverrides> {
  if (!overrides || typeof overrides !== 'object') {
    return {};
  }
  const copy: Record<string, LayerLayoutOverrides> = {};
  for (const [layerKey, nodes] of Object.entries(overrides)) {
    if (!nodes || typeof nodes !== 'object') {
      continue;
    }
    const layerCopy: LayerLayoutOverrides = {};
    for (const [nodeId, entry] of Object.entries(nodes)) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const x = sanitizeFinite(entry.x);
      const y = sanitizeFinite(entry.y);
      const width = sanitizeFinite(entry.width);
      const height = sanitizeFinite(entry.height);
      const nextEntry: LayerLayoutOverrides[string] = {};
      if (x !== undefined && y !== undefined) {
        nextEntry.x = x;
        nextEntry.y = y;
      }
      if (width !== undefined && width > 0) {
        nextEntry.width = width;
      }
      if (height !== undefined && height > 0) {
        nextEntry.height = height;
      }
      if (typeof entry.pinned === 'boolean') {
        nextEntry.pinned = entry.pinned;
      }
      if (Object.keys(nextEntry).length > 0) {
        layerCopy[nodeId] = nextEntry;
      }
    }
    if (Object.keys(layerCopy).length > 0) {
      copy[layerKey] = layerCopy;
    }
  }
  return copy;
}

function cloneBlueprint(bp: BlockDiveBlueprint): BlockDiveBlueprint {
  return {
    version: '1.0',
    locked: Boolean(bp.locked),
    lockedAt: bp.lockedAt ?? null,
    ghostBlocks: bp.ghostBlocks.map((g) => ({
      ...g,
      inputs: g.inputs.map((i) => ({ ...i })),
      outputs: g.outputs.map((o) => ({ ...o })),
      notes: [...g.notes],
      position: g.position ? { x: g.position.x, y: g.position.y } : undefined,
    })),
    plannedEdges: bp.plannedEdges.map((e) => ({ ...e })),
    removalMarks: {
      nodeIds: [...bp.removalMarks.nodeIds],
      edgeIds: [...bp.removalMarks.edgeIds],
    },
    intentNotes: Object.fromEntries(
      Object.entries(bp.intentNotes).map(([k, list]) => [k, [...list]])
    ),
    suggestions: bp.suggestions.map((s) => ({
      ...s,
      targetNodeIds: [...s.targetNodeIds],
      relatedNodeIds: [...s.relatedNodeIds],
    })),
  };
}

let ghostSeq = 1;
let plannedEdgeSeq = 1;

function captureSnapshot(state: FlowStoreState): UndoableSnapshot {
  return {
    layoutOverrides: cloneLayoutOverrides(state.layoutOverrides),
    hiddenNodeIds: [...state.noiseFilters.hiddenNodeIds],
    isolation: { ...state.isolation },
    customGroups: cloneCustomGroups(state.customGroups),
    flattenedFolderIds: [...state.flattenedFolderIds],
    blueprint: cloneBlueprint(state.blueprint),
  };
}

function pushUndoStack(
  undoStack: UndoableSnapshot[],
  snapshot: UndoableSnapshot
): UndoableSnapshot[] {
  const next = [...undoStack, snapshot];
  return next.length > MAX_UNDO_HISTORY ? next.slice(next.length - MAX_UNDO_HISTORY) : next;
}

export interface FlowStoreState {
  // Graph data
  graph: FlowGraph | null;
  nodeById: Record<string, FlowNode>;

  // Active layer & breadcrumb path
  layerPath: string[];
  activeLayerId: string | null;

  // Viewport history keyed by layerKeyOf(layerId)
  viewportHistory: Record<string, ViewportState>;

  // Manual layout overrides persisted to `.blockdive.json`
  layoutOverrides: Record<string, LayerLayoutOverrides>;

  // Multi-depth horizon (1..6)
  depthHorizon: number;

  // User-defined custom groups & flattened folders (persisted to `.blockdive.json`)
  customGroups: Record<string, CustomGroup>;
  flattenedFolderIds: string[];

  // Isolation mode state
  isolation: IsolationState;
  isolationMode: IsolationMode;
  isolationFullChain: boolean;

  // Noise filters
  noiseFilters: NoiseFilters;

  // Selection & hover
  selectedNodeId: string | null;
  hoveredNodeId: string | null;
  hoveredEdgeId: string | null;

  // UI & Theme state
  theme: ThemeMode;
  showMinimap: boolean;
  quickSearchOpen: boolean;
  diagnosticsOpen: boolean;
  codePreviewOpen: boolean;

  // v0.2 Structural Diff & Host state
  diffViewMode: DiffViewMode;
  diffSliderValue: number;
  diffChangesOnly: boolean;
  strictContracts: boolean;
  dismissedDiffNodeIds: string[];
  hostMeta: HostStateMeta | null;

  // v0.3 Design Mode & Blueprint state
  designMode: boolean;
  blueprint: BlockDiveBlueprint;
  blueprintVerification: BlueprintVerificationReport | null;
  blueprintDrawerOpen: boolean;
  blueprintDrawerTab: BlueprintDrawerTab;

  // v0.4 Guardrails & Telemetry Lenses state
  activeLens: ActiveLens;
  guardrailRules: ArchRulesConfig;
  lensesDrawerOpen: boolean;
  lensesDrawerTab: 'guardrails' | 'telemetry' | 'pr-diff';

  // UI/UX Polish: Layout modes, spacing multiplier & per-kind visibility
  layoutDirection: LayoutDirection;
  layoutSpacing: number;
  visibleKinds: KindVisibilityMap;

  // Release Polish: Edge routing, level-nav epoch & code viewer cache
  edgeStyle: EdgeRouteStyle;
  edgeOffsets: Record<string, EdgeOffset>;
  selectedEdgeId: string | null;
  navigationEpoch: number;
  fileSourceCache: Record<string, FileSourcePayload>;
  fileSourceErrors: Record<string, string>;
  fileSourceLoading: string | null;

  // Actions — v0.4 Guardrails & Telemetry Lenses
  setActiveLens: (lens: ActiveLens) => void;
  setGuardrailRules: (config: ArchRulesConfig, reevaluate?: boolean) => void;
  addGuardrailRule: (rule: ArchRule) => void;
  removeGuardrailRule: (ruleId: string) => void;
  toggleGuardrailRule: (ruleId: string) => void;
  setLensesDrawerOpen: (open: boolean) => void;
  setLensesDrawerTab: (tab: 'guardrails' | 'telemetry' | 'pr-diff') => void;

  // Actions — Layout modes, spacing & per-kind visibility
  setLayoutDirection: (direction: LayoutDirection) => void;
  setLayoutSpacing: (spacing: number) => void;
  toggleKindVisibility: (key: KindGroupKey) => void;
  setVisibleKinds: (map: Partial<KindVisibilityMap>) => void;
  resetKindVisibility: () => void;

  // Actions — Edge routing & offsets
  setEdgeStyle: (style: EdgeRouteStyle) => void;
  setEdgeOffset: (edgeId: string, offset: EdgeOffset) => void;
  resetEdgeOffset: (edgeId: string) => void;
  clearAllEdgeOffsets: () => void;
  selectEdge: (edgeId: string | null) => void;

  // Actions — Code viewer source cache
  setFileSourceLoaded: (payload: FileSourcePayload) => void;
  setFileSourceError: (file: string, error: string) => void;
  setFileSourceLoading: (file: string | null) => void;

  // Undo / redo history
  undoStack: UndoableSnapshot[];
  redoStack: UndoableSnapshot[];

  // Actions — Graph
  setGraph: (graph: FlowGraph) => void;

  // Actions — Layer / Breadcrumbs
  drillInto: (nodeId: string, currentViewport?: ViewportState) => void;
  navigateToBreadcrumb: (index: number, currentViewport?: ViewportState) => void;
  navigateToLayer: (layerId: string | null, currentViewport?: ViewportState) => void;
  navigateToRoot: (currentViewport?: ViewportState) => void;
  navigateUp: (currentViewport?: ViewportState) => void;
  jumpToNode: (nodeId: string, currentViewport?: ViewportState) => void;

  // Actions — Depth Horizon
  setDepthHorizon: (depth: number) => void;

  // Actions — Custom Groups & Flattened Folders
  wrapNodesInGroup: (nodeIds: string[], label?: string) => string | null;
  ungroupCustomGroup: (groupId: string) => void;
  toggleFlattenFolder: (folderId: string) => void;
  unflattenAllFolders: () => void;

  // Actions — Viewport History
  saveViewport: (layerId: string | null, viewport: ViewportState) => void;
  getViewport: (layerId: string | null) => ViewportState | undefined;

  // Actions — Manual Layout Overrides (.blockdive.json)
  setNodePosition: (
    nodeId: string,
    position: { x: number; y: number },
    layerId?: string | null
  ) => void;
  setNodeSize: (
    nodeId: string,
    size: { width: number; height: number },
    layerId?: string | null
  ) => void;
  clearNodeOverride: (nodeId: string, layerId?: string | null) => void;
  resetLayerLayout: (layerId?: string | null) => void;
  resetLayoutForLayer: (layerId?: string | null) => void;
  importLayoutFile: (file: BlockDiveLayoutFile) => void;
  exportLayoutFile: () => BlockDiveLayoutFile;

  // Actions — Isolation Mode
  enterIsolation: (
    nodeId: string,
    options?: { hops?: number; direction?: IsolationDirection }
  ) => void;
  exitIsolation: () => void;
  setIsolationHops: (hops: number) => void;
  setIsolationDirection: (direction: IsolationDirection) => void;
  setIsolationMode: (mode: IsolationMode) => void;
  setIsolationFullChain: (fullChain: boolean) => void;

  // Actions — Noise Filters
  setNoiseFilter: <K extends keyof NoiseFilters>(key: K, value: NoiseFilters[K]) => void;
  toggleEdgeKind: (kind: EdgeKind) => void;
  hideNode: (nodeId: string) => void;
  unhideNode: (nodeId: string) => void;
  unhideAllNodes: () => void;
  resetNoiseFilters: () => void;

  // Actions — Selection & Hover
  selectNode: (nodeId: string | null) => void;
  hoverNode: (nodeId: string | null) => void;
  setHoveredNode: (nodeId: string | null) => void;
  setHoveredEdge: (edgeId: string | null) => void;

  // Actions — UI & Theme
  setTheme: (theme: ThemeMode) => void;
  toggleMinimap: () => void;
  setQuickSearchOpen: (open: boolean) => void;
  setDiagnosticsOpen: (open: boolean) => void;
  setCodePreviewOpen: (open: boolean) => void;

  // Actions — v0.2 Structural Diff & Host Meta
  setDiffViewMode: (mode: DiffViewMode) => void;
  setDiffSliderValue: (value: number) => void;
  toggleDiffChangesOnly: () => void;
  setStrictContracts: (strict: boolean) => void;
  dismissDiffNode: (nodeId: string) => void;
  resetDismissedDiffNodes: () => void;
  setHostMeta: (meta: HostStateMeta | null) => void;

  // Actions — v0.3 Design Mode & Blueprints
  setDesignMode: (enabled: boolean) => void;
  toggleDesignMode: () => void;
  setBlueprintDrawerOpen: (open: boolean) => void;
  setBlueprintDrawerTab: (tab: BlueprintDrawerTab) => void;
  addGhostBlock: (
    kind: GhostBlockKind,
    label?: string,
    position?: { x: number; y: number }
  ) => string;
  updateGhostBlock: (id: string, patch: Partial<Omit<GhostBlock, 'id'>>) => void;
  deleteGhostBlock: (id: string) => void;
  addGhostPort: (
    ghostId: string,
    direction: 'input' | 'output',
    name: string,
    type?: string
  ) => void;
  removeGhostPort: (ghostId: string, direction: 'input' | 'output', index: number) => void;
  addPlannedEdge: (source: string, target: string, label?: string, kind?: string) => string | null;
  deletePlannedEdge: (edgeId: string) => void;
  toggleRemovalMarkNode: (nodeId: string) => void;
  toggleRemovalMarkEdge: (edgeId: string) => void;
  addIntentNote: (nodeId: string, note: string) => void;
  removeIntentNote: (nodeId: string, index: number) => void;
  setBlueprintSuggestions: (suggestions: AgentSuggestion[]) => void;
  toggleSuggestionVisible: (id: string) => void;
  toggleAllSuggestions: (visible: boolean) => void;
  dismissSuggestion: (id: string) => void;
  setBlueprintLocked: (locked: boolean) => void;
  setBlueprintVerification: (report: BlueprintVerificationReport | null) => void;
  importBlueprint: (bp: BlockDiveBlueprint) => void;
  exportBlueprint: () => BlockDiveBlueprint;
  clearBlueprint: () => void;

  // Actions — Undo / Redo
  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
  clearHistory: () => void;
}

const initialPersisted = loadInitialPersistedState();

export const useFlowStore = create<FlowStoreState>((set, get) => ({
  graph: null,
  nodeById: {},

  layerPath: initialPersisted.layerPath,
  activeLayerId: initialPersisted.activeLayerId,

  viewportHistory: initialPersisted.viewportHistory,
  layoutOverrides: {},

  depthHorizon: 2,
  customGroups: {},
  flattenedFolderIds: [],

  isolation: createDefaultIsolationState(),
  isolationMode: 'dim',
  isolationFullChain: false,
  noiseFilters: createInitialUiNoiseFilters(),

  selectedNodeId: null,
  hoveredNodeId: null,
  hoveredEdgeId: null,

  theme: initialPersisted.theme,
  showMinimap: true,
  quickSearchOpen: false,
  diagnosticsOpen: false,
  codePreviewOpen: false,

  diffViewMode: initialPersisted.diffViewMode,
  diffSliderValue: 100,
  diffChangesOnly: false,
  strictContracts: false,
  dismissedDiffNodeIds: [],
  hostMeta: null,

  designMode: false,
  blueprint: createEmptyBlueprint(),
  blueprintVerification: null,
  blueprintDrawerOpen: false,
  blueprintDrawerTab: 'suggestions',

  activeLens: 'none',
  guardrailRules: { version: '1.0', rules: [] },
  lensesDrawerOpen: false,
  lensesDrawerTab: 'guardrails',

  layoutDirection: initialPersisted.layoutDirection,
  layoutSpacing: initialPersisted.layoutSpacing,
  visibleKinds: createDefaultKindVisibility(),

  edgeStyle: initialPersisted.edgeStyle,
  edgeOffsets: {},
  selectedEdgeId: null,
  navigationEpoch: 0,
  fileSourceCache: {},
  fileSourceErrors: {},
  fileSourceLoading: null,

  undoStack: [],
  redoStack: [],

  setGraph: (graph) =>
    set((state) => {
      const nodeById = indexNodes(graph.nodes);
      let deepestSurviving: string | null = null;
      for (let i = state.layerPath.length - 1; i >= 0; i -= 1) {
        const candidate = state.layerPath[i];
        if (candidate && nodeById[candidate]) {
          deepestSurviving = candidate;
          break;
        }
      }
      const validPath = deepestSurviving ? buildAncestorPath(deepestSurviving, nodeById) : [];
      const activeLayerId = validPath.length > 0 ? (validPath[validPath.length - 1] ?? null) : null;
      const selectedNodeId =
        state.selectedNodeId && nodeById[state.selectedNodeId] ? state.selectedNodeId : null;
      const hoveredNodeId =
        state.hoveredNodeId && nodeById[state.hoveredNodeId] ? state.hoveredNodeId : null;
      const isolation =
        state.isolation.focusNodeId && !nodeById[state.isolation.focusNodeId]
          ? createDefaultIsolationState()
          : state.isolation;

      const isNewRoot = state.graph?.rootFile !== graph.rootFile;
      const isMultiMod = isMultiModuleGraph(graph);
      const hasTopFolders = graph.nodes.some((n) => n.kind === 'folder');
      const nextDepthHorizon =
        isNewRoot && validPath.length === 0
          ? isMultiMod
            ? (hasTopFolders ? 2 : 1)
            : 2
          : state.depthHorizon;
      const nextNoiseFilters =
        isNewRoot && isMultiMod && validPath.length === 0
          ? {
              ...state.noiseFilters,
              hideStdlib: true,
              hideThirdParty: true,
            }
          : state.noiseFilters;
      const nextDiagnosticsOpen =
        isNewRoot && graph.diagnostics.length === 0 ? false : state.diagnosticsOpen;

      const layerChanged = activeLayerId !== state.activeLayerId;
      return {
        graph,
        nodeById,
        layerPath: validPath,
        activeLayerId,
        depthHorizon: nextDepthHorizon,
        noiseFilters: nextNoiseFilters,
        diagnosticsOpen: nextDiagnosticsOpen,
        selectedNodeId,
        hoveredNodeId,
        hoveredEdgeId: null,
        isolation,
        navigationEpoch: isNewRoot || layerChanged ? state.navigationEpoch + 1 : state.navigationEpoch,
        fileSourceCache: isNewRoot ? {} : state.fileSourceCache,
        fileSourceErrors: isNewRoot ? {} : state.fileSourceErrors,
      };
    }),

  drillInto: (nodeId, currentViewport) =>
    set((state) => {
      const customGroup = state.customGroups[nodeId];
      if (!state.nodeById[nodeId] && !customGroup) {
        return state;
      }
      const viewportHistory = currentViewport
        ? {
            ...state.viewportHistory,
            [layerKeyOf(state.activeLayerId)]: { ...currentViewport },
          }
        : state.viewportHistory;

      let nextPath: string[];
      if (state.nodeById[nodeId]) {
        nextPath = buildAncestorPath(nodeId, state.nodeById);
      } else if (customGroup) {
        const parentPath =
          customGroup.parentLayerKey !== ROOT_LAYER_KEY && state.nodeById[customGroup.parentLayerKey]
            ? buildAncestorPath(customGroup.parentLayerKey, state.nodeById)
            : [];
        nextPath = [...parentPath, nodeId];
      } else {
        nextPath = [];
      }
      const nextActive = nextPath.length > 0 ? (nextPath[nextPath.length - 1] ?? null) : null;
      const targetNode = state.nodeById[nodeId];
      const nextDepthHorizon =
        targetNode && (targetNode.kind === 'module' || targetNode.kind === 'class')
          ? Math.max(2, state.depthHorizon)
          : state.depthHorizon;

      return {
        layerPath: nextPath,
        activeLayerId: nextActive,
        depthHorizon: nextDepthHorizon,
        viewportHistory,
        selectedNodeId: null,
        selectedEdgeId: null,
        navigationEpoch: state.navigationEpoch + 1,
      };
    }),

  navigateToBreadcrumb: (index, currentViewport) =>
    set((state) => {
      const viewportHistory = currentViewport
        ? {
            ...state.viewportHistory,
            [layerKeyOf(state.activeLayerId)]: { ...currentViewport },
          }
        : state.viewportHistory;

      if (index < 0) {
        return {
          layerPath: [],
          activeLayerId: null,
          viewportHistory,
          selectedNodeId: null,
          selectedEdgeId: null,
          navigationEpoch: state.navigationEpoch + 1,
        };
      }

      const clamped = Math.min(index, state.layerPath.length - 1);
      const nextPath = state.layerPath.slice(0, clamped + 1);
      const nextActive = nextPath.length > 0 ? (nextPath[nextPath.length - 1] ?? null) : null;
      const targetNode = nextActive ? state.nodeById[nextActive] : undefined;
      const nextDepthHorizon =
        targetNode && (targetNode.kind === 'module' || targetNode.kind === 'class')
          ? Math.max(2, state.depthHorizon)
          : state.depthHorizon;

      return {
        layerPath: nextPath,
        activeLayerId: nextActive,
        depthHorizon: nextDepthHorizon,
        viewportHistory,
        selectedNodeId: null,
        selectedEdgeId: null,
        navigationEpoch: state.navigationEpoch + 1,
      };
    }),

  navigateUp: (currentViewport) => {
    const { layerPath, navigateToBreadcrumb } = get();
    if (layerPath.length === 0) {
      return;
    }
    navigateToBreadcrumb(layerPath.length - 2, currentViewport);
  },

  navigateToLayer: (layerId, currentViewport) => {
    if (layerId === null) {
      get().navigateToBreadcrumb(-1, currentViewport);
      return;
    }
    get().drillInto(layerId, currentViewport);
  },

  navigateToRoot: (currentViewport) => {
    get().navigateToBreadcrumb(-1, currentViewport);
  },

  jumpToNode: (nodeId, currentViewport) =>
    set((state) => {
      const target = state.nodeById[nodeId];
      if (!target) {
        return state;
      }
      const viewportHistory = currentViewport
        ? {
            ...state.viewportHistory,
            [layerKeyOf(state.activeLayerId)]: { ...currentViewport },
          }
        : state.viewportHistory;

      const nextPath =
        target.parentId && state.nodeById[target.parentId]
          ? buildAncestorPath(target.parentId, state.nodeById)
          : [];
      const nextActive = nextPath.length > 0 ? (nextPath[nextPath.length - 1] ?? null) : null;

      return {
        layerPath: nextPath,
        activeLayerId: nextActive,
        viewportHistory,
        selectedNodeId: nodeId,
        selectedEdgeId: null,
        navigationEpoch: state.navigationEpoch + 1,
      };
    }),

  setDepthHorizon: (depth) =>
    set((state) => ({
      depthHorizon: sanitizeDepthHorizon(depth, state.depthHorizon),
      navigationEpoch: state.navigationEpoch + 1,
    })),

  wrapNodesInGroup: (nodeIds, label) => {
    const state = get();
    const filtered = Array.from(
      new Set(
        nodeIds.filter(
          (id): id is string =>
            typeof id === 'string' &&
            id.length > 0 &&
            (state.graph === null || Boolean(state.nodeById[id]))
        )
      )
    );
    if (filtered.length === 0) {
      return null;
    }

    const parentLayerKey = layerKeyOf(state.activeLayerId);
    const snapshot = captureSnapshot(state);
    const nextGroups = cloneCustomGroups(state.customGroups);

    // Remove members from any existing custom groups in the same layer to avoid duplicates
    const memberSet = new Set(filtered);
    for (const [existingId, group] of Object.entries(nextGroups)) {
      if (group.parentLayerKey !== parentLayerKey) {
        continue;
      }
      const remaining = group.memberIds.filter((id) => !memberSet.has(id));
      if (remaining.length === 0) {
        delete nextGroups[existingId];
      } else if (remaining.length !== group.memberIds.length) {
        nextGroups[existingId] = { ...group, memberIds: remaining };
      }
    }

    let counter = Object.keys(nextGroups).length + 1;
    let groupId = `custom-group:${parentLayerKey}:${counter}`;
    while (groupId in nextGroups) {
      counter += 1;
      groupId = `custom-group:${parentLayerKey}:${counter}`;
    }

    const resolvedLabel = label && label.trim().length > 0 ? label.trim() : `Group ${counter}`;
    nextGroups[groupId] = {
      id: groupId,
      label: resolvedLabel,
      parentLayerKey,
      memberIds: filtered,
    };

    set({
      customGroups: nextGroups,
      undoStack: pushUndoStack(state.undoStack, snapshot),
      redoStack: [],
    });
    return groupId;
  },

  ungroupCustomGroup: (groupId) =>
    set((state) => {
      if (!(groupId in state.customGroups)) {
        return state;
      }
      const snapshot = captureSnapshot(state);
      const nextGroups = cloneCustomGroups(state.customGroups);
      delete nextGroups[groupId];
      return {
        customGroups: nextGroups,
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  toggleFlattenFolder: (folderId) =>
    set((state) => {
      if (!folderId) {
        return state;
      }
      const snapshot = captureSnapshot(state);
      const exists = state.flattenedFolderIds.includes(folderId);
      const nextFlattened = exists
        ? state.flattenedFolderIds.filter((id) => id !== folderId)
        : [...state.flattenedFolderIds, folderId];
      return {
        flattenedFolderIds: nextFlattened,
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  unflattenAllFolders: () =>
    set((state) => {
      if (state.flattenedFolderIds.length === 0) {
        return state;
      }
      const snapshot = captureSnapshot(state);
      return {
        flattenedFolderIds: [],
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  saveViewport: (layerId, viewport) =>
    set((state) => ({
      viewportHistory: {
        ...state.viewportHistory,
        [layerKeyOf(layerId)]: { ...viewport },
      },
    })),

  getViewport: (layerId) => get().viewportHistory[layerKeyOf(layerId)],

  setNodePosition: (nodeId, position, layerId) =>
    set((state) => {
      if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) {
        return state;
      }
      const key = layerKeyOf(layerId === undefined ? state.activeLayerId : layerId);
      const existingLayer = state.layoutOverrides[key] ?? {};
      const existing = existingLayer[nodeId];

      if (existing && existing.x === position.x && existing.y === position.y && existing.pinned) {
        return state;
      }

      const snapshot = captureSnapshot(state);
      const nextOverrides = cloneLayoutOverrides(state.layoutOverrides);
      const targetLayer = nextOverrides[key] ?? {};
      targetLayer[nodeId] = {
        ...existing,
        x: position.x,
        y: position.y,
        pinned: true,
      };
      nextOverrides[key] = targetLayer;

      return {
        layoutOverrides: nextOverrides,
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  setNodeSize: (nodeId, size, layerId) =>
    set((state) => {
      if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) {
        return state;
      }
      const key = layerKeyOf(layerId === undefined ? state.activeLayerId : layerId);
      const existingLayer = state.layoutOverrides[key] ?? {};
      const existing = existingLayer[nodeId];

      if (existing && existing.width === size.width && existing.height === size.height) {
        return state;
      }

      const snapshot = captureSnapshot(state);
      const nextOverrides = cloneLayoutOverrides(state.layoutOverrides);
      const targetLayer = nextOverrides[key] ?? {};
      targetLayer[nodeId] = {
        ...existing,
        width: size.width,
        height: size.height,
      };
      nextOverrides[key] = targetLayer;

      return {
        layoutOverrides: nextOverrides,
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  clearNodeOverride: (nodeId, layerId) =>
    set((state) => {
      const key = layerKeyOf(layerId === undefined ? state.activeLayerId : layerId);
      const existingLayer = state.layoutOverrides[key];
      if (!existingLayer || !(nodeId in existingLayer)) {
        return state;
      }

      const snapshot = captureSnapshot(state);
      const nextOverrides = cloneLayoutOverrides(state.layoutOverrides);
      const targetLayer = nextOverrides[key];
      if (targetLayer) {
        delete targetLayer[nodeId];
        if (Object.keys(targetLayer).length === 0) {
          delete nextOverrides[key];
        }
      }

      return {
        layoutOverrides: nextOverrides,
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  resetLayerLayout: (layerId) =>
    set((state) => {
      const key = layerKeyOf(layerId === undefined ? state.activeLayerId : layerId);
      if (!state.layoutOverrides[key]) {
        return state;
      }

      const snapshot = captureSnapshot(state);
      const nextOverrides = cloneLayoutOverrides(state.layoutOverrides);
      delete nextOverrides[key];

      return {
        layoutOverrides: nextOverrides,
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  resetLayoutForLayer: (layerId) => {
    get().resetLayerLayout(layerId);
  },

  importLayoutFile: (file) =>
    set((state) => {
      const snapshot = captureSnapshot(state);
      return {
        layoutOverrides: cloneLayoutOverrides(file.layers ?? {}),
        customGroups: cloneCustomGroups(file.customGroups ?? {}),
        flattenedFolderIds: cloneFlattenedFolderIds(file.flattenedFolderIds ?? []),
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  exportLayoutFile: () => {
    const state = get();
    return {
      version: '1.0',
      layers: cloneLayoutOverrides(state.layoutOverrides),
      customGroups: cloneCustomGroups(state.customGroups),
      flattenedFolderIds: [...state.flattenedFolderIds],
    };
  },

  enterIsolation: (nodeId, options) =>
    set((state) => {
      if (state.graph !== null && !state.nodeById[nodeId]) {
        return state;
      }
      const snapshot = captureSnapshot(state);
      const hops = sanitizeHops(options?.hops ?? state.isolation.hops, 1);
      const direction = options?.direction ?? state.isolation.direction ?? 'both';
      return {
        isolation: {
          active: true,
          focusNodeId: nodeId,
          hops,
          direction,
        },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  exitIsolation: () =>
    set((state) => {
      if (!state.isolation.active && state.isolation.focusNodeId === null) {
        return state;
      }
      const snapshot = captureSnapshot(state);
      return {
        isolation: {
          ...state.isolation,
          active: false,
          focusNodeId: null,
        },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  setIsolationHops: (hops) =>
    set((state) => ({
      isolation: {
        ...state.isolation,
        hops: sanitizeHops(hops, state.isolation.hops),
      },
      isolationFullChain: false,
    })),

  setIsolationDirection: (direction) =>
    set((state) => ({
      isolation: {
        ...state.isolation,
        direction,
      },
    })),

  setIsolationMode: (mode) => set({ isolationMode: mode }),

  setIsolationFullChain: (fullChain) => set({ isolationFullChain: fullChain }),

  setNoiseFilter: (key, value) =>
    set((state) => {
      if (key === 'hiddenNodeIds' && Array.isArray(value)) {
        const deduped = Array.from(new Set(value));
        const same =
          deduped.length === state.noiseFilters.hiddenNodeIds.length &&
          deduped.every((id, idx) => id === state.noiseFilters.hiddenNodeIds[idx]);
        if (same) {
          return state;
        }
        const snapshot = captureSnapshot(state);
        return {
          noiseFilters: {
            ...state.noiseFilters,
            hiddenNodeIds: deduped,
          },
          undoStack: pushUndoStack(state.undoStack, snapshot),
          redoStack: [],
        };
      }

      let normalized = value;
      if (key === 'minImportance' && typeof value === 'number') {
        const clamped = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : state.noiseFilters.minImportance;
        normalized = clamped as NoiseFilters[typeof key];
      }
      return {
        noiseFilters: {
          ...state.noiseFilters,
          [key]: normalized,
        },
      };
    }),

  toggleEdgeKind: (kind) =>
    set((state) => ({
      noiseFilters: {
        ...state.noiseFilters,
        edgeKinds: {
          ...state.noiseFilters.edgeKinds,
          [kind]: !state.noiseFilters.edgeKinds[kind],
        },
      },
    })),

  hideNode: (nodeId) =>
    set((state) => {
      if (state.noiseFilters.hiddenNodeIds.includes(nodeId)) {
        return state;
      }
      const snapshot = captureSnapshot(state);
      return {
        noiseFilters: {
          ...state.noiseFilters,
          hiddenNodeIds: [...state.noiseFilters.hiddenNodeIds, nodeId],
        },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  unhideNode: (nodeId) =>
    set((state) => {
      if (!state.noiseFilters.hiddenNodeIds.includes(nodeId)) {
        return state;
      }
      const snapshot = captureSnapshot(state);
      return {
        noiseFilters: {
          ...state.noiseFilters,
          hiddenNodeIds: state.noiseFilters.hiddenNodeIds.filter((id) => id !== nodeId),
        },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  unhideAllNodes: () =>
    set((state) => {
      if (state.noiseFilters.hiddenNodeIds.length === 0) {
        return state;
      }
      const snapshot = captureSnapshot(state);
      return {
        noiseFilters: {
          ...state.noiseFilters,
          hiddenNodeIds: [],
        },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  resetNoiseFilters: () =>
    set((state) => {
      const hadHidden = state.noiseFilters.hiddenNodeIds.length > 0;
      if (!hadHidden) {
        return {
          noiseFilters: createDefaultNoiseFilters(),
        };
      }
      const snapshot = captureSnapshot(state);
      return {
        noiseFilters: createDefaultNoiseFilters(),
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  selectNode: (nodeId) => set({ selectedNodeId: nodeId }),

  hoverNode: (nodeId) => set({ hoveredNodeId: nodeId }),

  setHoveredNode: (nodeId) => set({ hoveredNodeId: nodeId }),

  setHoveredEdge: (edgeId) => set({ hoveredEdgeId: edgeId }),

  setTheme: (theme) => set({ theme }),

  toggleMinimap: () => set((state) => ({ showMinimap: !state.showMinimap })),

  setQuickSearchOpen: (open) => set({ quickSearchOpen: open }),

  setDiagnosticsOpen: (open) => set({ diagnosticsOpen: open }),

  setCodePreviewOpen: (open) => set({ codePreviewOpen: open }),

  setDiffViewMode: (diffViewMode) => set({ diffViewMode }),

  setDiffSliderValue: (value) =>
    set((state) => ({
      diffSliderValue: sanitizeDiffSliderValue(value, state.diffSliderValue),
    })),

  toggleDiffChangesOnly: () =>
    set((state) => ({ diffChangesOnly: !state.diffChangesOnly })),

  setStrictContracts: (strictContracts) => set({ strictContracts }),

  dismissDiffNode: (nodeId) =>
    set((state) => {
      if (!nodeId || state.dismissedDiffNodeIds.includes(nodeId)) {
        return state;
      }
      return {
        dismissedDiffNodeIds: [...state.dismissedDiffNodeIds, nodeId],
      };
    }),

  resetDismissedDiffNodes: () => set({ dismissedDiffNodeIds: [] }),

  setHostMeta: (hostMeta) =>
    set((state) => ({
      hostMeta,
      strictContracts:
        hostMeta && typeof hostMeta.strictContracts === 'boolean'
          ? hostMeta.strictContracts
          : state.strictContracts,
    })),

  // v0.3 Design Mode & Blueprint actions
  setDesignMode: (enabled) => set({ designMode: Boolean(enabled) }),

  toggleDesignMode: () => set((state) => ({ designMode: !state.designMode })),

  setBlueprintDrawerOpen: (open) => set({ blueprintDrawerOpen: Boolean(open) }),

  setBlueprintDrawerTab: (tab) => set({ blueprintDrawerTab: tab }),

  addGhostBlock: (kind, label, position) => {
    const state = get();
    const defaultNames: Record<GhostBlockKind, string> = {
      folder: 'new_package',
      module: 'new_module.py',
      class: 'NewService',
      function: 'new_function',
      method: 'new_method',
    };
    const finalLabel = (label && label.trim()) || `${defaultNames[kind]}_${ghostSeq}`;
    let id = `ghost:${kind}:${ghostSeq++}`;
    const existingIds = new Set(state.blueprint.ghostBlocks.map((g) => g.id));
    while (existingIds.has(id)) {
      id = `ghost:${kind}:${ghostSeq++}`;
    }
    const parentNode = state.activeLayerId ? state.nodeById[state.activeLayerId] : undefined;
    const qualifiedName = parentNode
      ? `${parentNode.qualifiedName}.${finalLabel}`
      : finalLabel;
    const nextGhost: GhostBlock = {
      id,
      parentId: state.activeLayerId,
      kind,
      label: finalLabel,
      qualifiedName,
      inputs: [],
      outputs: [],
      notes: [],
      position:
        position && Number.isFinite(position.x) && Number.isFinite(position.y)
          ? { x: position.x, y: position.y }
          : undefined,
    };
    const snapshot = captureSnapshot(state);
    set({
      blueprint: {
        ...state.blueprint,
        ghostBlocks: [...state.blueprint.ghostBlocks, nextGhost],
      },
      selectedNodeId: id,
      undoStack: pushUndoStack(state.undoStack, snapshot),
      redoStack: [],
    });
    return id;
  },

  updateGhostBlock: (id, patch) =>
    set((state) => {
      const idx = state.blueprint.ghostBlocks.findIndex((g) => g.id === id);
      if (idx < 0) return state;
      const snapshot = captureSnapshot(state);
      const nextGhosts = state.blueprint.ghostBlocks.map((g) => {
        if (g.id !== id) return g;
        const nextLabel =
          typeof patch.label === 'string' && patch.label.trim().length > 0
            ? patch.label.trim()
            : g.label;
        return {
          ...g,
          ...patch,
          id: g.id,
          label: nextLabel,
          qualifiedName:
            typeof patch.qualifiedName === 'string' && patch.qualifiedName.trim().length > 0
              ? patch.qualifiedName.trim()
              : g.parentId && state.nodeById[g.parentId]
                ? `${state.nodeById[g.parentId]!.qualifiedName}.${nextLabel}`
                : nextLabel,
        };
      });
      return {
        blueprint: { ...state.blueprint, ghostBlocks: nextGhosts },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  deleteGhostBlock: (id) =>
    set((state) => {
      const exists = state.blueprint.ghostBlocks.some((g) => g.id === id);
      if (!exists) return state;
      const snapshot = captureSnapshot(state);

      // Cascade to any transitive child ghost blocks whose parentId is being removed
      const removedIds = new Set<string>([id]);
      let added = true;
      while (added) {
        added = false;
        for (const g of state.blueprint.ghostBlocks) {
          if (!removedIds.has(g.id) && g.parentId && removedIds.has(g.parentId)) {
            removedIds.add(g.id);
            added = true;
          }
        }
      }

      const nextNotes = { ...state.blueprint.intentNotes };
      for (const rid of removedIds) {
        delete nextNotes[rid];
      }

      const nextOverrides = cloneLayoutOverrides(state.layoutOverrides);
      for (const layerKey of Object.keys(nextOverrides)) {
        const layerMap = nextOverrides[layerKey];
        if (!layerMap) continue;
        for (const rid of removedIds) {
          delete layerMap[rid];
        }
        if (Object.keys(layerMap).length === 0) {
          delete nextOverrides[layerKey];
        }
      }

      const nextSuggestions = state.blueprint.suggestions
        .map((s) => ({
          ...s,
          targetNodeIds: s.targetNodeIds.filter((tid) => !removedIds.has(tid)),
          relatedNodeIds: s.relatedNodeIds.filter((rid) => !removedIds.has(rid)),
        }))
        .filter((s) => s.targetNodeIds.length > 0 || !state.blueprint.suggestions.some((orig) => orig.id === s.id && orig.targetNodeIds.some((tid) => removedIds.has(tid))));

      const nextBlueprint: BlockDiveBlueprint = {
        ...state.blueprint,
        ghostBlocks: state.blueprint.ghostBlocks.filter((g) => !removedIds.has(g.id)),
        plannedEdges: state.blueprint.plannedEdges.filter(
          (e) => !removedIds.has(e.source) && !removedIds.has(e.target)
        ),
        removalMarks: {
          ...state.blueprint.removalMarks,
          nodeIds: state.blueprint.removalMarks.nodeIds.filter((nid) => !removedIds.has(nid)),
        },
        intentNotes: nextNotes,
        suggestions: nextSuggestions,
      };

      if (hasLiveBridge()) {
        void requestSaveBlueprint(nextBlueprint).catch(() => {});
      }

      return {
        blueprint: nextBlueprint,
        layoutOverrides: nextOverrides,
        selectedNodeId:
          state.selectedNodeId && removedIds.has(state.selectedNodeId)
            ? null
            : state.selectedNodeId,
        hoveredNodeId:
          state.hoveredNodeId && removedIds.has(state.hoveredNodeId)
            ? null
            : state.hoveredNodeId,
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  addGhostPort: (ghostId, direction, name, type = 'any') =>
    set((state) => {
      const trimmedName = name.trim();
      if (!trimmedName) return state;
      const trimmedType = type.trim() || 'any';
      const exists = state.blueprint.ghostBlocks.some((g) => g.id === ghostId);
      if (!exists) return state;
      const snapshot = captureSnapshot(state);
      const nextGhosts = state.blueprint.ghostBlocks.map((g) => {
        if (g.id !== ghostId) return g;
        if (direction === 'input') {
          return {
            ...g,
            inputs: [...g.inputs, { name: trimmedName, type: trimmedType, default: null }],
          };
        }
        return {
          ...g,
          outputs: [...g.outputs, { name: trimmedName, type: trimmedType, expr: null }],
        };
      });
      return {
        blueprint: { ...state.blueprint, ghostBlocks: nextGhosts },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  removeGhostPort: (ghostId, direction, index) =>
    set((state) => {
      const exists = state.blueprint.ghostBlocks.some((g) => g.id === ghostId);
      if (!exists || index < 0) return state;
      const snapshot = captureSnapshot(state);
      const nextGhosts = state.blueprint.ghostBlocks.map((g) => {
        if (g.id !== ghostId) return g;
        if (direction === 'input') {
          return { ...g, inputs: g.inputs.filter((_, idx) => idx !== index) };
        }
        return { ...g, outputs: g.outputs.filter((_, idx) => idx !== index) };
      });
      return {
        blueprint: { ...state.blueprint, ghostBlocks: nextGhosts },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  addPlannedEdge: (source, target, label = '', kind = 'call_flow') => {
    if (!source || !target || source === target) return null;
    const state = get();
    const dup = state.blueprint.plannedEdges.find(
      (e) => e.source === source && e.target === target && e.kind === kind
    );
    if (dup) return dup.id;
    let id = `pedge:${plannedEdgeSeq++}`;
    const existingIds = new Set(state.blueprint.plannedEdges.map((e) => e.id));
    while (existingIds.has(id)) {
      id = `pedge:${plannedEdgeSeq++}`;
    }
    const snapshot = captureSnapshot(state);
    set({
      blueprint: {
        ...state.blueprint,
        plannedEdges: [
          ...state.blueprint.plannedEdges,
          { id, source, target, kind, label: label.trim() },
        ],
      },
      undoStack: pushUndoStack(state.undoStack, snapshot),
      redoStack: [],
    });
    return id;
  },

  deletePlannedEdge: (edgeId) =>
    set((state) => {
      if (!state.blueprint.plannedEdges.some((e) => e.id === edgeId)) return state;
      const snapshot = captureSnapshot(state);
      const nextBlueprint: BlockDiveBlueprint = {
        ...state.blueprint,
        plannedEdges: state.blueprint.plannedEdges.filter((e) => e.id !== edgeId),
      };
      if (hasLiveBridge()) {
        void requestSaveBlueprint(nextBlueprint).catch(() => {});
      }
      return {
        blueprint: nextBlueprint,
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  toggleRemovalMarkNode: (nodeId) =>
    set((state) => {
      if (!nodeId) return state;
      const snapshot = captureSnapshot(state);
      const exists = state.blueprint.removalMarks.nodeIds.includes(nodeId);
      const nodeIds = exists
        ? state.blueprint.removalMarks.nodeIds.filter((id) => id !== nodeId)
        : [...state.blueprint.removalMarks.nodeIds, nodeId];
      return {
        blueprint: {
          ...state.blueprint,
          removalMarks: { ...state.blueprint.removalMarks, nodeIds },
        },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  toggleRemovalMarkEdge: (edgeId) =>
    set((state) => {
      if (!edgeId) return state;
      const snapshot = captureSnapshot(state);
      const exists = state.blueprint.removalMarks.edgeIds.includes(edgeId);
      const edgeIds = exists
        ? state.blueprint.removalMarks.edgeIds.filter((id) => id !== edgeId)
        : [...state.blueprint.removalMarks.edgeIds, edgeId];
      return {
        blueprint: {
          ...state.blueprint,
          removalMarks: { ...state.blueprint.removalMarks, edgeIds },
        },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  addIntentNote: (nodeId, note) =>
    set((state) => {
      const trimmed = note.trim();
      if (!nodeId || !trimmed) return state;
      const snapshot = captureSnapshot(state);
      const current = state.blueprint.intentNotes[nodeId] ?? [];
      return {
        blueprint: {
          ...state.blueprint,
          intentNotes: {
            ...state.blueprint.intentNotes,
            [nodeId]: [...current, trimmed],
          },
        },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  removeIntentNote: (nodeId, index) =>
    set((state) => {
      const current = state.blueprint.intentNotes[nodeId];
      if (!current || index < 0 || index >= current.length) return state;
      const snapshot = captureSnapshot(state);
      const nextList = current.filter((_, idx) => idx !== index);
      const nextNotes = { ...state.blueprint.intentNotes };
      if (nextList.length > 0) {
        nextNotes[nodeId] = nextList;
      } else {
        delete nextNotes[nodeId];
      }
      return {
        blueprint: {
          ...state.blueprint,
          intentNotes: nextNotes,
        },
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  setBlueprintSuggestions: (suggestions) =>
    set((state) => ({
      blueprint: {
        ...state.blueprint,
        suggestions: suggestions.map((s) => ({
          ...s,
          targetNodeIds: [...s.targetNodeIds],
          relatedNodeIds: [...s.relatedNodeIds],
        })),
      },
    })),

  toggleSuggestionVisible: (id) =>
    set((state) => ({
      blueprint: {
        ...state.blueprint,
        suggestions: state.blueprint.suggestions.map((s) =>
          s.id === id ? { ...s, visible: !s.visible } : s
        ),
      },
    })),

  toggleAllSuggestions: (visible) =>
    set((state) => ({
      blueprint: {
        ...state.blueprint,
        suggestions: state.blueprint.suggestions.map((s) => ({ ...s, visible })),
      },
    })),

  dismissSuggestion: (id) =>
    set((state) => ({
      blueprint: {
        ...state.blueprint,
        suggestions: state.blueprint.suggestions.map((s) =>
          s.id === id ? { ...s, dismissed: true, visible: false } : s
        ),
      },
    })),

  setBlueprintLocked: (locked) =>
    set((state) => ({
      blueprint: {
        ...state.blueprint,
        locked: Boolean(locked),
        lockedAt: locked ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') : null,
      },
    })),

  setBlueprintVerification: (blueprintVerification) => set({ blueprintVerification }),

  importBlueprint: (bp) =>
    set((state) => {
      const snapshot = captureSnapshot(state);
      return {
        blueprint: cloneBlueprint({
          ...createEmptyBlueprint(),
          ...bp,
          version: '1.0',
          removalMarks: {
            nodeIds: Array.isArray(bp?.removalMarks?.nodeIds) ? bp.removalMarks.nodeIds : [],
            edgeIds: Array.isArray(bp?.removalMarks?.edgeIds) ? bp.removalMarks.edgeIds : [],
          },
          ghostBlocks: Array.isArray(bp?.ghostBlocks) ? bp.ghostBlocks : [],
          plannedEdges: Array.isArray(bp?.plannedEdges) ? bp.plannedEdges : [],
          intentNotes: bp?.intentNotes && typeof bp.intentNotes === 'object' ? bp.intentNotes : {},
          suggestions: Array.isArray(bp?.suggestions) ? bp.suggestions : [],
        }),
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  exportBlueprint: () => cloneBlueprint(get().blueprint),

  clearBlueprint: () =>
    set((state) => {
      const snapshot = captureSnapshot(state);
      return {
        blueprint: createEmptyBlueprint(),
        blueprintVerification: null,
        undoStack: pushUndoStack(state.undoStack, snapshot),
        redoStack: [],
      };
    }),

  undo: () =>
    set((state) => {
      if (state.undoStack.length === 0) {
        return state;
      }
      const previous = state.undoStack[state.undoStack.length - 1];
      if (!previous) {
        return state;
      }
      const current = captureSnapshot(state);
      return {
        layoutOverrides: cloneLayoutOverrides(previous.layoutOverrides),
        noiseFilters: {
          ...state.noiseFilters,
          hiddenNodeIds: [...previous.hiddenNodeIds],
        },
        isolation: { ...previous.isolation },
        customGroups: cloneCustomGroups(previous.customGroups),
        flattenedFolderIds: [...previous.flattenedFolderIds],
        blueprint: previous.blueprint ? cloneBlueprint(previous.blueprint) : state.blueprint,
        undoStack: state.undoStack.slice(0, -1),
        redoStack: [...state.redoStack, current],
      };
    }),

  redo: () =>
    set((state) => {
      if (state.redoStack.length === 0) {
        return state;
      }
      const next = state.redoStack[state.redoStack.length - 1];
      if (!next) {
        return state;
      }
      const current = captureSnapshot(state);
      return {
        layoutOverrides: cloneLayoutOverrides(next.layoutOverrides),
        noiseFilters: {
          ...state.noiseFilters,
          hiddenNodeIds: [...next.hiddenNodeIds],
        },
        isolation: { ...next.isolation },
        customGroups: cloneCustomGroups(next.customGroups),
        flattenedFolderIds: [...next.flattenedFolderIds],
        blueprint: next.blueprint ? cloneBlueprint(next.blueprint) : state.blueprint,
        undoStack: pushUndoStack(state.undoStack, current),
        redoStack: state.redoStack.slice(0, -1),
      };
    }),

  canUndo: () => get().undoStack.length > 0,

  canRedo: () => get().redoStack.length > 0,

  clearHistory: () => set({ undoStack: [], redoStack: [] }),

  setActiveLens: (lens) => set({ activeLens: lens }),

  setGuardrailRules: (config, reevaluate = true) =>
    set((state) => {
      const normalized: ArchRulesConfig = {
        version: '1.0',
        rules: Array.isArray(config.rules) ? [...config.rules] : [],
      };
      if (reevaluate && state.graph) {
        const nextGraph = evaluateGuardrailsLocally(state.graph, normalized);
        return {
          guardrailRules: normalized,
          graph: nextGraph,
          nodeById: indexNodes(nextGraph.nodes),
        };
      }
      return { guardrailRules: normalized };
    }),

  addGuardrailRule: (rule) =>
    set((state) => {
      const nextConfig: ArchRulesConfig = {
        version: '1.0',
        rules: [...state.guardrailRules.rules, rule],
      };
      if (state.graph) {
        const nextGraph = evaluateGuardrailsLocally(state.graph, nextConfig);
        return {
          guardrailRules: nextConfig,
          graph: nextGraph,
          nodeById: indexNodes(nextGraph.nodes),
        };
      }
      return { guardrailRules: nextConfig };
    }),

  removeGuardrailRule: (ruleId) =>
    set((state) => {
      const nextConfig: ArchRulesConfig = {
        version: '1.0',
        rules: state.guardrailRules.rules.filter((r) => r.id !== ruleId),
      };
      if (state.graph) {
        const nextGraph = evaluateGuardrailsLocally(state.graph, nextConfig);
        return {
          guardrailRules: nextConfig,
          graph: nextGraph,
          nodeById: indexNodes(nextGraph.nodes),
        };
      }
      return { guardrailRules: nextConfig };
    }),

  toggleGuardrailRule: (ruleId) =>
    set((state) => {
      const nextConfig: ArchRulesConfig = {
        version: '1.0',
        rules: state.guardrailRules.rules.map((r) =>
          r.id === ruleId ? { ...r, enabled: r.enabled === false ? true : false } : r
        ),
      };
      if (state.graph) {
        const nextGraph = evaluateGuardrailsLocally(state.graph, nextConfig);
        return {
          guardrailRules: nextConfig,
          graph: nextGraph,
          nodeById: indexNodes(nextGraph.nodes),
        };
      }
      return { guardrailRules: nextConfig };
    }),

  setLensesDrawerOpen: (open) => set({ lensesDrawerOpen: open }),

  setLensesDrawerTab: (tab) => set({ lensesDrawerTab: tab }),

  setLayoutDirection: (direction) =>
    set(() => ({
      layoutDirection: isValidLayoutDirection(direction) ? direction : DEFAULT_LAYOUT_DIRECTION,
    })),

  setLayoutSpacing: (spacing) =>
    set(() => ({
      layoutSpacing: clampLayoutSpacing(spacing, DEFAULT_LAYOUT_SPACING),
    })),

  toggleKindVisibility: (key) =>
    set((state) => ({
      visibleKinds: {
        ...state.visibleKinds,
        [key]: !state.visibleKinds[key],
      },
    })),

  setVisibleKinds: (map) =>
    set((state) => ({
      visibleKinds: {
        ...state.visibleKinds,
        ...map,
      },
    })),

  resetKindVisibility: () => set({ visibleKinds: createDefaultKindVisibility() }),

  setEdgeStyle: (style) =>
    set(() => ({
      edgeStyle: isValidEdgeRouteStyle(style) ? style : DEFAULT_EDGE_STYLE,
    })),

  setEdgeOffset: (edgeId, offset) =>
    set((state) => {
      if (!edgeId || !Number.isFinite(offset.dx) || !Number.isFinite(offset.dy)) {
        return state;
      }
      return {
        edgeOffsets: {
          ...state.edgeOffsets,
          [edgeId]: {
            dx: Math.round(offset.dx),
            dy: Math.round(offset.dy),
          },
        },
      };
    }),

  resetEdgeOffset: (edgeId) =>
    set((state) => {
      if (!(edgeId in state.edgeOffsets)) return state;
      const next = { ...state.edgeOffsets };
      delete next[edgeId];
      return { edgeOffsets: next };
    }),

  clearAllEdgeOffsets: () => set({ edgeOffsets: {} }),

  selectEdge: (edgeId) =>
    set((state) => ({
      selectedEdgeId: edgeId,
      selectedNodeId: edgeId ? null : state.selectedNodeId,
    })),

  setFileSourceLoaded: (payload) =>
    set((state) => {
      const nextErrors = { ...state.fileSourceErrors };
      delete nextErrors[payload.file];
      return {
        fileSourceCache: {
          ...state.fileSourceCache,
          [payload.file]: payload,
        },
        fileSourceErrors: nextErrors,
        fileSourceLoading:
          state.fileSourceLoading === payload.file ? null : state.fileSourceLoading,
      };
    }),

  setFileSourceError: (file, error) =>
    set((state) => ({
      fileSourceErrors: {
        ...state.fileSourceErrors,
        [file]: error,
      },
      fileSourceLoading: state.fileSourceLoading === file ? null : state.fileSourceLoading,
    })),

  setFileSourceLoading: (file) => set({ fileSourceLoading: file }),
}));

// Persist key navigation & view preferences (VS Code Webview state or localStorage)
useFlowStore.subscribe((state, prev) => {
  if (
    state.layoutDirection !== prev.layoutDirection ||
    state.layoutSpacing !== prev.layoutSpacing ||
    state.edgeStyle !== prev.edgeStyle
  ) {
    if (!isEmbeddedInVsCode()) {
      saveStandalonePrefs({
        layoutDirection: state.layoutDirection,
        layoutSpacing: state.layoutSpacing,
        edgeStyle: state.edgeStyle,
      });
    }
  }
  if (!isEmbeddedInVsCode()) {
    return;
  }
  if (
    state.layerPath !== prev.layerPath ||
    state.viewportHistory !== prev.viewportHistory ||
    state.theme !== prev.theme ||
    state.diffViewMode !== prev.diffViewMode ||
    state.layoutDirection !== prev.layoutDirection ||
    state.layoutSpacing !== prev.layoutSpacing ||
    state.edgeStyle !== prev.edgeStyle
  ) {
    savePersistedWebviewState({
      layerPath: state.layerPath,
      viewportHistory: state.viewportHistory,
      theme: state.theme,
      diffViewMode: state.diffViewMode,
      layoutDirection: state.layoutDirection,
      layoutSpacing: state.layoutSpacing,
      edgeStyle: state.edgeStyle,
    });
  }
});
