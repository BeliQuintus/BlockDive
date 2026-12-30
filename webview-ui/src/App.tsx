import { useEffect, useRef, useState } from 'react';
import { BlueprintReviewDrawer } from './components/BlueprintReviewDrawer';
import { BreadcrumbBar } from './components/BreadcrumbBar';
import { CodePreviewDrawer } from './components/CodePreviewDrawer';
import { DesignModeToolbar } from './components/DesignModeToolbar';
import { DiagnosticsDrawer } from './components/DiagnosticsDrawer';
import { DiffToolbarBanner } from './components/DiffToolbarBanner';
import { FlowCanvas } from './components/FlowCanvas';
import { LensesDrawer } from './components/LensesDrawer';
import { QuickSearchModal } from './components/QuickSearchModal';
import { SideBySideDiffCanvas } from './components/SideBySideDiffCanvas';
import { ToolbarControls } from './components/ToolbarControls';
import { getDevApiBase, isEmbeddedInVsCode, postHostMessage } from './bridge/vscodeApi';
import { useFlowStore } from './store/useFlowStore';
import sampleFixture from './fixtures/etl_pipeline.flowgraph.json';
import type {
  AgentSuggestion,
  ArchRulesConfig,
  BlockDiveBlueprint,
  BlockDiveLayoutFile,
  BlueprintVerificationReport,
  FileSourcePayload,
  FlowGraph,
  HostStateMeta,
} from './types';
import './styles/panels.css';

interface AnalysisErrorState {
  message: string;
  file?: string;
  details?: string;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

function baseFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function App() {
  const theme = useFlowStore((s) => s.theme);
  const hasGraph = useFlowStore((s) => s.graph !== null);
  const diffViewMode = useFlowStore((s) => s.diffViewMode);
  const designMode = useFlowStore((s) => s.designMode);
  const hasDiffSummary = useFlowStore((s) => Boolean(s.graph?.diffSummary));
  const setGraph = useFlowStore((s) => s.setGraph);
  const setHostMeta = useFlowStore((s) => s.setHostMeta);
  const importLayoutFile = useFlowStore((s) => s.importLayoutFile);
  const importBlueprint = useFlowStore((s) => s.importBlueprint);
  const setBlueprintSuggestions = useFlowStore((s) => s.setBlueprintSuggestions);
  const setBlueprintVerification = useFlowStore((s) => s.setBlueprintVerification);
  const setBlueprintDrawerOpen = useFlowStore((s) => s.setBlueprintDrawerOpen);
  const setBlueprintDrawerTab = useFlowStore((s) => s.setBlueprintDrawerTab);
  const setGuardrailRules = useFlowStore((s) => s.setGuardrailRules);
  const setFileSourceLoaded = useFlowStore((s) => s.setFileSourceLoaded);
  const setFileSourceError = useFlowStore((s) => s.setFileSourceError);

  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [analysisError, setAnalysisError] = useState<AnalysisErrorState | null>(null);
  const [loadingFile, setLoadingFile] = useState<string | null>(() =>
    typeof window !== 'undefined' && isEmbeddedInVsCode() && !window.__INITIAL_FLOW_GRAPH__
      ? 'Analyzing…'
      : null
  );

  // Sync theme attribute to document root for consistent styling
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // Load initial FlowGraph (injected, standalone fixture, or VS Code host)
  useEffect(() => {
    const embeddedGraph = window.__INITIAL_FLOW_GRAPH__;
    if (embeddedGraph) {
      setGraph(embeddedGraph);
    } else if (!isEmbeddedInVsCode()) {
      setGraph(sampleFixture as unknown as FlowGraph);
    } else {
      postHostMessage({ type: 'ready' });
    }

    // Load persisted .blockdive.json from local dev server bridge when present
    const apiBase = getDevApiBase();
    if (apiBase !== null && typeof fetch === 'function') {
      void fetch(`${apiBase}/api/layout`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { layout?: BlockDiveLayoutFile | null } | BlockDiveLayoutFile | null) => {
          const layout =
            data && 'version' in data
              ? data
              : data && 'layout' in data && data.layout
                ? data.layout
                : null;
          if (layout && layout.version === '1.0') {
            importLayoutFile(layout);
          }
        })
        .catch(() => {
          // Non-fatal if no .blockdive.json exists yet
        });

      void fetch(`${apiBase}/api/blueprint`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { exists?: boolean; blueprint?: BlockDiveBlueprint | null } | null) => {
          if (data && data.exists && data.blueprint) {
            importBlueprint(data.blueprint);
          }
        })
        .catch(() => {
          // Non-fatal if no .blockdive.blueprint.json exists yet
        });

      void fetch(`${apiBase}/api/rules`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { exists?: boolean; config?: ArchRulesConfig | null } | null) => {
          if (data && data.exists && data.config) {
            setGuardrailRules(data.config, false);
          }
        })
        .catch(() => {
          // Non-fatal if no .blockdive.rules.json exists yet
        });
    }

    const onMessage = (event: MessageEvent) => {
      const msg = event.data as
        | {
            type?: string;
            payload?:
              | FlowGraph
              | BlockDiveLayoutFile
              | BlockDiveBlueprint
              | BlueprintVerificationReport
              | { suggestions?: AgentSuggestion[]; blueprint?: BlockDiveBlueprint };
            state?: HostStateMeta;
            message?: string;
            file?: string;
            details?: string;
          }
        | null;
      if (!msg?.type) {
        return;
      }
      if (msg.type === 'loading') {
        setAnalysisError(null);
        setLoadingFile(msg.file || 'Python file');
      } else if (msg.type === 'graphData' && msg.payload) {
        setAnalysisError(null);
        setLoadingFile(null);
        setGraph(msg.payload as FlowGraph);
        if (msg.state && typeof msg.state === 'object') {
          setHostMeta(msg.state);
        }
      } else if (msg.type === 'layoutFile' && msg.payload) {
        importLayoutFile(msg.payload as BlockDiveLayoutFile);
      } else if (msg.type === 'blueprintData' && msg.payload) {
        importBlueprint(msg.payload as BlockDiveBlueprint);
      } else if (msg.type === 'blueprintSuggestions' && msg.payload) {
        const res = msg.payload as { suggestions?: AgentSuggestion[] };
        if (Array.isArray(res.suggestions)) {
          setBlueprintSuggestions(res.suggestions);
          setBlueprintDrawerTab('suggestions');
          setBlueprintDrawerOpen(true);
        }
      } else if (msg.type === 'blueprintVerification' && msg.payload) {
        setBlueprintVerification(msg.payload as BlueprintVerificationReport);
        setBlueprintDrawerTab('verify');
        setBlueprintDrawerOpen(true);
      } else if (msg.type === 'fileSourceLoaded' && msg.payload) {
        const src = msg.payload as unknown as FileSourcePayload;
        if (src && typeof src.file === 'string' && typeof src.content === 'string') {
          setFileSourceLoaded(src);
        }
      } else if (msg.type === 'fileSourceError' && msg.payload) {
        const errP = msg.payload as unknown as { file?: string; error?: string };
        if (errP && typeof errP.file === 'string') {
          setFileSourceError(errP.file, errP.error || 'Failed to read source file.');
        }
      } else if (msg.type === 'analysisError') {
        setLoadingFile(null);
        setAnalysisError({
          message: msg.message || 'Analysis failed.',
          file: msg.file,
          details: msg.details,
        });
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [
    setGraph,
    setHostMeta,
    importLayoutFile,
    importBlueprint,
    setBlueprintSuggestions,
    setBlueprintVerification,
    setBlueprintDrawerOpen,
    setBlueprintDrawerTab,
    setGuardrailRules,
    setFileSourceLoaded,
    setFileSourceError,
  ]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const state = useFlowStore.getState();
      const ctrlOrMeta = event.ctrlKey || event.metaKey;
      const key = event.key;

      // Ctrl+K / Cmd+K: Quick Search Modal
      if (ctrlOrMeta && key.toLowerCase() === 'k') {
        event.preventDefault();
        state.setQuickSearchOpen(!state.quickSearchOpen);
        return;
      }

      // Escape: close modals/drawers first, then exit isolation
      if (key === 'Escape') {
        if (state.quickSearchOpen) {
          event.preventDefault();
          state.setQuickSearchOpen(false);
          return;
        }
        if (state.diagnosticsOpen) {
          event.preventDefault();
          state.setDiagnosticsOpen(false);
          return;
        }
        if (state.codePreviewOpen) {
          event.preventDefault();
          state.setCodePreviewOpen(false);
          return;
        }
        if (state.blueprintDrawerOpen) {
          event.preventDefault();
          state.setBlueprintDrawerOpen(false);
          return;
        }
        if (state.lensesDrawerOpen) {
          event.preventDefault();
          state.setLensesDrawerOpen(false);
          return;
        }
        if (state.isolation.active) {
          event.preventDefault();
          state.exitIsolation();
          return;
        }
        return;
      }

      // Ignore remaining shortcuts while typing in inputs/modals
      if (isEditableElement(event.target) || state.quickSearchOpen) {
        return;
      }

      // Undo / Redo (Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y)
      if (ctrlOrMeta && key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) {
          state.redo();
        } else {
          state.undo();
        }
        return;
      }
      if (ctrlOrMeta && key.toLowerCase() === 'y') {
        event.preventDefault();
        state.redo();
        return;
      }

      // Alt+Left or Backspace: go up one layer
      if (
        (event.altKey && key === 'ArrowLeft') ||
        (!ctrlOrMeta && !event.altKey && key === 'Backspace')
      ) {
        if (state.layerPath.length > 0) {
          event.preventDefault();
          state.navigateUp();
        }
        return;
      }

      if (ctrlOrMeta || event.altKey) {
        return;
      }

      // Enter: drill into selected container node
      if (key === 'Enter' && state.selectedNodeId) {
        const node = state.nodeById[state.selectedNodeId];
        const isContainer =
          Boolean(node && node.children.length > 0) ||
          Boolean(state.customGroups[state.selectedNodeId]);
        if (isContainer) {
          event.preventDefault();
          state.drillInto(state.selectedNodeId);
        }
        return;
      }

      // D: toggle Blueprint Design Mode
      if (key.toLowerCase() === 'd') {
        event.preventDefault();
        state.toggleDesignMode();
        return;
      }

      // G: toggle Guardrails & Telemetry Lenses drawer
      if (key.toLowerCase() === 'g') {
        event.preventDefault();
        state.setLensesDrawerOpen(!state.lensesDrawerOpen);
        return;
      }

      // F: fit current layer
      if (key.toLowerCase() === 'f') {
        event.preventDefault();
        setFitTrigger((n) => n + 1);
        return;
      }

      // I: isolate selected block (or toggle off if already isolating it)
      if (key.toLowerCase() === 'i' && state.selectedNodeId) {
        event.preventDefault();
        if (state.isolation.active && state.isolation.focusNodeId === state.selectedNodeId) {
          state.exitIsolation();
        } else {
          state.enterIsolation(state.selectedNodeId);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const showSideBySide = hasDiffSummary && diffViewMode === 'side-by-side';

  return (
    <div className="app-shell" data-theme={theme}>
      <BreadcrumbBar />
      <ToolbarControls
        canvasContainerRef={canvasContainerRef}
        selectedNodeIds={selectedNodeIds}
      />
      {designMode && <DesignModeToolbar />}
      <DiffToolbarBanner />
      <main className="app-main">
        {!hasGraph && loadingFile && !analysisError && (
          <div className="canvas-banner" role="status">
            <span>
              {loadingFile === 'Analyzing…'
                ? 'Analyzing…'
                : `Analyzing ${baseFileName(loadingFile)}…`}
            </span>
          </div>
        )}
        {analysisError && (
          <div className="canvas-banner" role="alert">
            <span>
              <strong>{analysisError.message}</strong>
              {analysisError.file ? ` (${analysisError.file})` : ''}
              {analysisError.details ? ` — ${analysisError.details.split('\n')[0]}` : ''}
            </span>
            <button
              type="button"
              className="canvas-banner__action"
              onClick={() => setAnalysisError(null)}
            >
              Dismiss
            </button>
          </div>
        )}
        {showSideBySide ? (
          <div className="canvas-wrapper" ref={canvasContainerRef}>
            <SideBySideDiffCanvas />
          </div>
        ) : (
          <FlowCanvas
            canvasContainerRef={canvasContainerRef}
            fitTrigger={fitTrigger}
            onSelectionChange={setSelectedNodeIds}
          />
        )}
        <DiagnosticsDrawer />
        <CodePreviewDrawer />
        <BlueprintReviewDrawer />
        <LensesDrawer />
      </main>
      <QuickSearchModal />
    </div>
  );
}
