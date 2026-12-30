import type {
  AgentSuggestion,
  ArchRulesConfig,
  BlockDiveBlueprint,
  BlockDiveLayoutFile,
  BlueprintVerificationReport,
  DiffSourceMode,
  DiffViewMode,
  EdgeRouteStyle,
  FlowGraph,
  LayoutDirection,
  Patch,
  ThemeMode,
  ViewportState,
} from '../types';

interface VsCodeWebviewApi<TState = unknown> {
  postMessage(message: unknown): void;
  getState(): TState | undefined;
  setState(newState: TState): void;
}

interface PersistedWebviewState {
  layerPath?: string[];
  viewportHistory?: Record<string, ViewportState>;
  theme?: ThemeMode;
  diffViewMode?: DiffViewMode;
  layoutDirection?: LayoutDirection;
  layoutSpacing?: number;
  edgeStyle?: EdgeRouteStyle;
}

declare global {
  interface Window {
    acquireVsCodeApi?: <TState = unknown>() => VsCodeWebviewApi<TState>;
    __INITIAL_FLOW_GRAPH__?: FlowGraph;
    __BLOCKDIVE_API_BASE__?: string;
  }
}

let cachedApi: VsCodeWebviewApi | null | undefined;

/**
 * Returns the VS Code Webview API when embedded inside VS Code,
 * or `null` when running standalone in a local browser.
 */
function getVsCodeApi(): VsCodeWebviewApi | null {
  if (cachedApi !== undefined) {
    return cachedApi;
  }
  if (typeof window !== 'undefined' && typeof window.acquireVsCodeApi === 'function') {
    cachedApi = window.acquireVsCodeApi();
  } else {
    cachedApi = null;
  }
  return cachedApi;
}

export function isEmbeddedInVsCode(): boolean {
  return getVsCodeApi() !== null;
}

/**
 * Returns the local dev server API base URL when running under `python/dev_server.py`
 * (which injects `window.__BLOCKDIVE_API_BASE__ = ""`), or `null` otherwise.
 */
export function getDevApiBase(): string | null {
  if (typeof window !== 'undefined' && typeof window.__BLOCKDIVE_API_BASE__ === 'string') {
    return window.__BLOCKDIVE_API_BASE__;
  }
  return null;
}

export function hasLiveBridge(): boolean {
  return isEmbeddedInVsCode() || getDevApiBase() !== null;
}

export function postHostMessage(message: unknown): void {
  const api = getVsCodeApi();
  if (api) {
    api.postMessage(message);
  }
}

export function getPersistedWebviewState(): PersistedWebviewState | null {
  const api = getVsCodeApi();
  if (!api || typeof api.getState !== 'function') {
    return null;
  }
  const raw = api.getState();
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  return raw as PersistedWebviewState;
}

export function savePersistedWebviewState(state: PersistedWebviewState): void {
  const api = getVsCodeApi();
  if (!api || typeof api.setState !== 'function') {
    return;
  }
  api.setState(state);
}

// ---------------------------------------------------------------------------
// Typed VS Code / Dev-Bridge Host Message Helpers
// ---------------------------------------------------------------------------

export function requestPinSnapshot(): void {
  postHostMessage({ type: 'pinSnapshot' });
}

export function requestSetDiffMode(diffMode: DiffSourceMode): void {
  postHostMessage({ type: 'setDiffMode', diffMode });
}

export function requestSetStrictContracts(strictContracts: boolean): void {
  postHostMessage({ type: 'setStrictContracts', strictContracts });
}

export function requestApplyDiffAction(
  patch: Patch,
  options?: { action?: 'restore' | 'revert' | 'remove'; nodeId?: string }
): void {
  if (isEmbeddedInVsCode()) {
    postHostMessage({
      type: 'applyDiffAction',
      patch,
      action: options?.action,
      nodeId: options?.nodeId,
    });
    return;
  }
  const apiBase = getDevApiBase();
  if (apiBase !== null && typeof fetch === 'function') {
    void fetch(`${apiBase}/api/apply-patch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch }),
    });
  }
}

export function requestOpenVscodeDiff(file?: string): void {
  postHostMessage({ type: 'openVscodeDiff', file });
}

export function requestJumpToSource(filePath: string, line?: number, endLine?: number): void {
  postHostMessage({ type: 'jumpToSource', filePath, file: filePath, line, endLine });
}

export function requestSaveLayoutFile(payload: BlockDiveLayoutFile): void {
  if (isEmbeddedInVsCode()) {
    postHostMessage({ type: 'saveLayoutFile', payload });
    return;
  }
  const apiBase = getDevApiBase();
  if (apiBase !== null && typeof fetch === 'function') {
    void fetch(`${apiBase}/api/layout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }
}

export function requestOpenFolder(): void {
  postHostMessage({ type: 'openFolder' });
}

export function requestFileSource(file: string): void {
  if (!file) return;
  postHostMessage({ type: 'requestFileSource', file });
}

export async function requestSaveBlueprint(blueprint: BlockDiveBlueprint): Promise<boolean> {
  if (isEmbeddedInVsCode()) {
    postHostMessage({ type: 'saveBlueprint', blueprint });
    return true;
  }
  const apiBase = getDevApiBase();
  if (apiBase !== null && typeof fetch === 'function') {
    const resp = await fetch(`${apiBase}/api/blueprint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blueprint }),
    });
    return resp.ok;
  }
  return false;
}

export async function requestReviewBlueprint(
  blueprint: BlockDiveBlueprint,
  graph?: FlowGraph | null
): Promise<{ suggestions: AgentSuggestion[]; blueprint: BlockDiveBlueprint } | null> {
  if (isEmbeddedInVsCode()) {
    postHostMessage({ type: 'reviewBlueprint', blueprint });
    return null;
  }
  const apiBase = getDevApiBase();
  if (apiBase !== null && typeof fetch === 'function') {
    const resp = await fetch(`${apiBase}/api/blueprint/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blueprint, graph: graph ?? undefined }),
    });
    if (!resp.ok) {
      throw new Error(`Blueprint review failed (${resp.status})`);
    }
    return (await resp.json()) as { suggestions: AgentSuggestion[]; blueprint: BlockDiveBlueprint };
  }
  return null;
}

export async function requestVerifyBlueprint(
  blueprint: BlockDiveBlueprint,
  path = '.'
): Promise<BlueprintVerificationReport | null> {
  if (isEmbeddedInVsCode()) {
    postHostMessage({ type: 'verifyBlueprint', blueprint });
    return null;
  }
  const apiBase = getDevApiBase();
  if (apiBase !== null && typeof fetch === 'function') {
    const resp = await fetch(`${apiBase}/api/blueprint/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blueprint, path }),
    });
    if (!resp.ok) {
      throw new Error(`Blueprint verification failed (${resp.status})`);
    }
    return (await resp.json()) as BlueprintVerificationReport;
  }
  return null;
}

// ---------------------------------------------------------------------------
// v0.4 Guardrails, Telemetry Lenses & PR Diff Host Helpers
// ---------------------------------------------------------------------------

export async function requestSaveGuardrailRules(
  config: ArchRulesConfig,
  graph?: FlowGraph | null
): Promise<{ config: ArchRulesConfig; graph?: FlowGraph } | null> {
  if (isEmbeddedInVsCode()) {
    postHostMessage({ type: 'saveGuardrailRules', config });
    return null;
  }
  const apiBase = getDevApiBase();
  if (apiBase !== null && typeof fetch === 'function') {
    const resp = await fetch(`${apiBase}/api/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config, graph: graph ?? undefined }),
    });
    if (!resp.ok) {
      throw new Error(`Saving rules failed (${resp.status})`);
    }
    return (await resp.json()) as { config: ArchRulesConfig; graph?: FlowGraph };
  }
  return null;
}

export async function requestGitTelemetry(
  graph?: FlowGraph | null,
  maxCommits = 200
): Promise<FlowGraph | null> {
  if (isEmbeddedInVsCode()) {
    postHostMessage({ type: 'collectGitTelemetry', maxCommits });
    return null;
  }
  const apiBase = getDevApiBase();
  if (apiBase !== null && typeof fetch === 'function') {
    const resp = await fetch(`${apiBase}/api/telemetry/git`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ graph: graph ?? undefined, maxCommits }),
    });
    if (!resp.ok) {
      throw new Error(`Git telemetry failed (${resp.status})`);
    }
    return (await resp.json()) as FlowGraph;
  }
  return null;
}

export async function requestApplyRuntimeTrace(
  trace: Record<string, unknown>,
  graph?: FlowGraph | null
): Promise<FlowGraph | null> {
  if (isEmbeddedInVsCode()) {
    postHostMessage({ type: 'applyRuntimeTrace', trace });
    return null;
  }
  const apiBase = getDevApiBase();
  if (apiBase !== null && typeof fetch === 'function') {
    const resp = await fetch(`${apiBase}/api/telemetry/trace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trace, graph: graph ?? undefined }),
    });
    if (!resp.ok) {
      throw new Error(`Applying runtime trace failed (${resp.status})`);
    }
    return (await resp.json()) as FlowGraph;
  }
  return null;
}

export async function requestPrDiff(options: {
  baseRef: string;
  headRef: string;
  target?: string;
  strictContracts?: boolean;
  htmlOut?: string;
}): Promise<FlowGraph | null> {
  if (isEmbeddedInVsCode()) {
    postHostMessage({ type: 'runPrDiff', ...options });
    return null;
  }
  const apiBase = getDevApiBase();
  if (apiBase !== null && typeof fetch === 'function') {
    const resp = await fetch(`${apiBase}/api/pr-diff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options),
    });
    if (!resp.ok) {
      throw new Error(`PR diff failed (${resp.status})`);
    }
    return (await resp.json()) as FlowGraph;
  }
  return null;
}
