import { useRef, useState } from 'react';
import { hasLiveBridge, requestSaveLayoutFile } from '../bridge/vscodeApi';
import { useFlowStore } from '../store/useFlowStore';
import type { ThemeMode } from '../types';
import {
  downloadFlowGraphJson,
  downloadLayoutFile,
  exportCanvasAsPng,
  exportCanvasAsSvg,
  readLayoutFileFromInput,
} from '../utils/exportGraph';

export interface ToolbarControlsProps {
  /** Optional ref to the canvas wrapper element for SVG/PNG export. */
  canvasContainerRef?: React.RefObject<HTMLElement | null>;
  /** Optional multi-selected node IDs; falls back to `selectedNodeId` from store. */
  selectedNodeIds?: string[];
}

const THEME_OPTIONS: Array<{ value: ThemeMode; label: string }> = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'high-contrast', label: 'High-Contrast' },
];

export function ToolbarControls({
  canvasContainerRef,
  selectedNodeIds,
}: ToolbarControlsProps = {}) {
  const graph = useFlowStore((s) => s.graph);
  const noiseFilters = useFlowStore((s) => s.noiseFilters);
  const theme = useFlowStore((s) => s.theme);
  const selectedNodeId = useFlowStore((s) => s.selectedNodeId);
  const flattenedFolderIds = useFlowStore((s) => s.flattenedFolderIds);
  const diagnosticsOpen = useFlowStore((s) => s.diagnosticsOpen);
  const codePreviewOpen = useFlowStore((s) => s.codePreviewOpen);
  const designMode = useFlowStore((s) => s.designMode);

  const setNoiseFilter = useFlowStore((s) => s.setNoiseFilter);
  const unhideAllNodes = useFlowStore((s) => s.unhideAllNodes);
  const setTheme = useFlowStore((s) => s.setTheme);
  const wrapNodesInGroup = useFlowStore((s) => s.wrapNodesInGroup);
  const unflattenAllFolders = useFlowStore((s) => s.unflattenAllFolders);
  const exportLayoutFile = useFlowStore((s) => s.exportLayoutFile);
  const importLayoutFile = useFlowStore((s) => s.importLayoutFile);
  const setQuickSearchOpen = useFlowStore((s) => s.setQuickSearchOpen);
  const setDiagnosticsOpen = useFlowStore((s) => s.setDiagnosticsOpen);
  const setCodePreviewOpen = useFlowStore((s) => s.setCodePreviewOpen);
  const toggleDesignMode = useFlowStore((s) => s.toggleDesignMode);

  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const hideLibrariesActive = noiseFilters.hideStdlib && noiseFilters.hideThirdParty;
  const hiddenCount = noiseFilters.hiddenNodeIds.length;
  const diagnostics = graph?.diagnostics ?? [];
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;
  const totalDiagCount = diagnostics.length;

  const effectiveSelectedIds =
    selectedNodeIds && selectedNodeIds.length > 0
      ? selectedNodeIds
      : selectedNodeId
        ? [selectedNodeId]
        : [];

  const getCanvasContainer = (): HTMLElement | null => {
    if (canvasContainerRef?.current) {
      return canvasContainerRef.current;
    }
    if (typeof document !== 'undefined') {
      return document.querySelector<HTMLElement>('.react-flow');
    }
    return null;
  };

  const handleToggleLibraries = () => {
    const next = !hideLibrariesActive;
    setNoiseFilter('hideStdlib', next);
    setNoiseFilter('hideThirdParty', next);
  };

  const handleWrapSelected = () => {
    if (effectiveSelectedIds.length === 0) {
      return;
    }
    wrapNodesInGroup(effectiveSelectedIds);
  };

  const handleExportSvg = () => {
    setExportMenuOpen(false);
    exportCanvasAsSvg(getCanvasContainer());
  };

  const handleExportPng = async () => {
    setExportMenuOpen(false);
    await exportCanvasAsPng(getCanvasContainer());
  };

  const handleExportJson = () => {
    setExportMenuOpen(false);
    if (graph) {
      downloadFlowGraphJson(graph);
    }
  };

  const handleSaveLayout = () => {
    setExportMenuOpen(false);
    const layout = exportLayoutFile();
    if (hasLiveBridge()) {
      requestSaveLayoutFile(layout);
    } else {
      downloadLayoutFile(layout);
    }
  };

  const handleTriggerLoadLayout = () => {
    setExportMenuOpen(false);
    setImportError(null);
    fileInputRef.current?.click();
  };

  const handleLayoutFileSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) {
      return;
    }
    try {
      const parsed = await readLayoutFileFromInput(file);
      importLayoutFile(parsed);
      setImportError(null);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Failed to load .blockdive.json');
    }
  };

  return (
    <div className="bd-toolbar" role="toolbar" aria-label="Flow graph controls">
      <div className="bd-toolbar__group">
        <span className="bd-toolbar__label">Filters</span>
        <button
          type="button"
          className={`bd-btn${hideLibrariesActive ? ' bd-btn--active' : ''}`}
          aria-pressed={hideLibrariesActive}
          onClick={handleToggleLibraries}
          title="Hide standard library and third-party external blocks"
        >
          Hide Libraries
        </button>
        <button
          type="button"
          className={`bd-btn${noiseFilters.hideLogging ? ' bd-btn--active' : ''}`}
          aria-pressed={noiseFilters.hideLogging}
          onClick={() => setNoiseFilter('hideLogging', !noiseFilters.hideLogging)}
          title="Hide logging calls and logger blocks"
        >
          Hide Loggers
        </button>
        <button
          type="button"
          className={`bd-btn${noiseFilters.hideDunders ? ' bd-btn--active' : ''}`}
          aria-pressed={noiseFilters.hideDunders}
          onClick={() => setNoiseFilter('hideDunders', !noiseFilters.hideDunders)}
          title="Hide dunder methods and trivial getters/setters"
        >
          Hide Dunders/Getters
        </button>
        <button
          type="button"
          className={`bd-btn${noiseFilters.hideTests ? ' bd-btn--active' : ''}`}
          aria-pressed={noiseFilters.hideTests}
          onClick={() => setNoiseFilter('hideTests', !noiseFilters.hideTests)}
          title="Hide test modules and files (tests/, test_*.py)"
        >
          Hide Tests
        </button>

        {hiddenCount > 0 && (
          <button
            type="button"
            className="bd-btn bd-btn--active"
            onClick={unhideAllNodes}
            title="Restore all manually hidden blocks"
          >
            Hidden: {hiddenCount} · Restore All
          </button>
        )}
      </div>

      <div className="bd-toolbar__group">
        {effectiveSelectedIds.length > 0 && (
          <button
            type="button"
            className="bd-btn"
            onClick={handleWrapSelected}
            title="Group selected block(s) into a custom container"
          >
            Wrap Selected in Block
          </button>
        )}

        {flattenedFolderIds.length > 0 && (
          <button
            type="button"
            className="bd-btn bd-btn--active"
            onClick={unflattenAllFolders}
            title="Restore all flattened folders"
          >
            Unflatten All ({flattenedFolderIds.length})
          </button>
        )}

        <button
          type="button"
          className="bd-btn"
          onClick={() => setQuickSearchOpen(true)}
          title="Quick search blocks (Ctrl+K)"
        >
          Search (Ctrl+K)
        </button>

        <div className="bd-seg-group" role="group" aria-label="Theme">
          {THEME_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`bd-seg-btn${theme === opt.value ? ' bd-seg-btn--active' : ''}`}
              aria-pressed={theme === opt.value}
              onClick={() => setTheme(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="bd-dropdown">
          <button
            type="button"
            className={`bd-btn${exportMenuOpen ? ' bd-btn--active' : ''}`}
            aria-expanded={exportMenuOpen}
            aria-haspopup="menu"
            onClick={() => setExportMenuOpen((prev) => !prev)}
          >
            Export ▾
          </button>
          {exportMenuOpen && (
            <div className="bd-dropdown__menu" role="menu">
              <button
                type="button"
                className="bd-dropdown__item"
                role="menuitem"
                onClick={handleExportSvg}
              >
                Export SVG
              </button>
              <button
                type="button"
                className="bd-dropdown__item"
                role="menuitem"
                onClick={() => void handleExportPng()}
              >
                Export PNG
              </button>
              <button
                type="button"
                className="bd-dropdown__item"
                role="menuitem"
                disabled={!graph}
                onClick={handleExportJson}
              >
                Export FlowGraph JSON
              </button>
              <div className="bd-dropdown__divider" />
              <button
                type="button"
                className="bd-dropdown__item"
                role="menuitem"
                onClick={handleSaveLayout}
              >
                Save .blockdive.json
              </button>
              <button
                type="button"
                className="bd-dropdown__item"
                role="menuitem"
                onClick={handleTriggerLoadLayout}
              >
                Load .blockdive.json
              </button>
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,.blockdive.json,application/json"
            style={{ display: 'none' }}
            onChange={(e) => void handleLayoutFileSelected(e)}
          />
        </div>

        <button
          type="button"
          className={`bd-btn${diagnosticsOpen ? ' bd-btn--active' : ''}`}
          aria-pressed={diagnosticsOpen}
          onClick={() => setDiagnosticsOpen(!diagnosticsOpen)}
          title="Toggle analyzer diagnostics drawer"
        >
          <span>Diagnostics</span>
          <span
            className={`bd-badge${
              errorCount > 0
                ? ' bd-badge--error'
                : warningCount > 0
                  ? ' bd-badge--warning'
                  : ''
            }`}
          >
            {totalDiagCount}
          </span>
        </button>

        <button
          type="button"
          className={`bd-btn${designMode ? ' bd-btn--accent bd-btn--active' : ''}`}
          aria-pressed={designMode}
          data-action="toggle-design-mode"
          onClick={toggleDesignMode}
          title="Toggle Blueprint Design Mode (D)"
        >
          Design Mode
        </button>

        <button
          type="button"
          className={`bd-btn${codePreviewOpen ? ' bd-btn--active' : ''}`}
          aria-pressed={codePreviewOpen}
          onClick={() => setCodePreviewOpen(!codePreviewOpen)}
          title="Toggle code & metadata preview drawer"
        >
          Code Preview
        </button>
      </div>

      {importError && (
        <div className="bd-muted" role="alert" style={{ width: '100%', color: '#f87171' }}>
          {importError}
        </div>
      )}
    </div>
  );
}
