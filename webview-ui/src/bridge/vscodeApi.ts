import type {
  AgentSuggestion,
  BlockDiveBlueprint,
  BlockDiveLayoutFile,
  BlueprintVerificationReport,
  DiffSourceMode,
  DiffViewMode,
  FlowGraph,
  Patch,
  ThemeMode,
  ViewportState,
} from '../types';

export interface VsCodeWebviewApi<TState = unknown> {
  postMessage(message: unknown): void;
  getState(): TState | undefined;
  setState(newState: TState): void;
}

export interface PersistedWebviewState {
  layerPath?: string[];
  viewportHistory?: Record<string, ViewportState>;
  theme?: ThemeMode;
  diffViewMode?: DiffViewMode;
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
export function getVsCodeApi(): VsCodeWebviewApi | null {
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

/**
 * Resets cached VS Code API handle (intended for unit tests).
 */
export function resetVsCodeApiCache(): void {
  cachedApi = undefined;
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

export function requestJumpToSource(file: string, line?: number, endLine?: number): void {
  postHostMessage({ type: 'jumpToSource', file, line, endLine });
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

export function requestToggleFollowImports(followImports: boolean): void {
  postHostMessage({ type: 'toggleFollowImports', followImports });
}

export function requestPickFile(): void {
  postHostMessage({ type: 'pickFile' });
}

export function requestRefresh(): void {
  postHostMessage({ type: 'refresh' });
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
