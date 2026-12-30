import { useEffect, useRef, useState } from 'react';
import { hasLiveBridge, requestSaveLayoutFile } from '../bridge/vscodeApi';
import {
  DEFAULT_LAYOUT_SPACING,
  LAYOUT_MODE_OPTIONS,
  LAYOUT_SPACING_STEP,
  MAX_LAYOUT_SPACING,
  MIN_LAYOUT_SPACING,
} from '../layout/layoutModes';
import { useFlowStore } from '../store/useFlowStore';
import type { ActiveLens, EdgeRouteStyle, ThemeMode } from '../types';
import { EDGE_STYLE_OPTIONS } from '../utils/edgeRouting';
import {
  downloadFlowGraphJson,
  downloadLayoutFile,
  exportCanvasAsPng,
  exportCanvasAsSvg,
  readLayoutFileFromInput,
} from '../utils/exportGraph';
import { KIND_GROUPS, countHiddenKinds } from '../utils/kindVisibility';

export interface ToolbarControlsProps {
  /** Optional ref to the canvas wrapper element for SVG/PNG export. */
  canvasContainerRef?: React.RefObject<HTMLElement | null>;
  /** Optional multi-selected node IDs; falls back to `selectedNodeId` from store. */
  selectedNodeIds?: string[];
}

const THEME_OPTIONS: Array<{ value: ThemeMode; label: string; tooltip: string }> = [
  { value: 'dark', label: 'Dark', tooltip: 'Switch to Dark theme' },
  { value: 'light', label: 'Light', tooltip: 'Switch to Light theme' },
  { value: 'high-contrast', label: 'HC', tooltip: 'Switch to High-Contrast theme' },
];

export function ToolbarControls({
  canvasContainerRef,
  selectedNodeIds,
}: ToolbarControlsProps = {}) {
  const graph = useFlowStore((s) => s.graph);
  const noiseFilters = useFlowStore((s) => s.noiseFilters);
  const visibleKinds = useFlowStore((s) => s.visibleKinds);
  const layoutDirection = useFlowStore((s) => s.layoutDirection);
  const layoutSpacing = useFlowStore((s) => s.layoutSpacing);
  const edgeStyle = useFlowStore((s) => s.edgeStyle);
  const theme = useFlowStore((s) => s.theme);
  const selectedNodeId = useFlowStore((s) => s.selectedNodeId);
  const flattenedFolderIds = useFlowStore((s) => s.flattenedFolderIds);
  const diagnosticsOpen = useFlowStore((s) => s.diagnosticsOpen);
  const codePreviewOpen = useFlowStore((s) => s.codePreviewOpen);
  const designMode = useFlowStore((s) => s.designMode);
  const activeLens = useFlowStore((s) => s.activeLens);
  const lensesDrawerOpen = useFlowStore((s) => s.lensesDrawerOpen);

  const setNoiseFilter = useFlowStore((s) => s.setNoiseFilter);
  const unhideAllNodes = useFlowStore((s) => s.unhideAllNodes);
  const toggleKindVisibility = useFlowStore((s) => s.toggleKindVisibility);
  const setVisibleKinds = useFlowStore((s) => s.setVisibleKinds);
  const resetKindVisibility = useFlowStore((s) => s.resetKindVisibility);
  const setLayoutDirection = useFlowStore((s) => s.setLayoutDirection);
  const setLayoutSpacing = useFlowStore((s) => s.setLayoutSpacing);
  const setEdgeStyle = useFlowStore((s) => s.setEdgeStyle);
  const setTheme = useFlowStore((s) => s.setTheme);
  const wrapNodesInGroup = useFlowStore((s) => s.wrapNodesInGroup);
  const unflattenAllFolders = useFlowStore((s) => s.unflattenAllFolders);
  const exportLayoutFile = useFlowStore((s) => s.exportLayoutFile);
  const importLayoutFile = useFlowStore((s) => s.importLayoutFile);
  const setQuickSearchOpen = useFlowStore((s) => s.setQuickSearchOpen);
  const setDiagnosticsOpen = useFlowStore((s) => s.setDiagnosticsOpen);
  const setCodePreviewOpen = useFlowStore((s) => s.setCodePreviewOpen);
  const toggleDesignMode = useFlowStore((s) => s.toggleDesignMode);
  const setActiveLens = useFlowStore((s) => s.setActiveLens);
  const setLensesDrawerOpen = useFlowStore((s) => s.setLensesDrawerOpen);

  const [filtersOpen, setFiltersOpen] = useState(false);
  const [kindsOpen, setKindsOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [spacingDraft, setSpacingDraft] = useState(layoutSpacing);
  const spacingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setSpacingDraft(layoutSpacing);
  }, [layoutSpacing]);

  useEffect(
    () => () => {
      if (spacingTimerRef.current) {
        clearTimeout(spacingTimerRef.current);
      }
    },
    []
  );

  const hideLibrariesActive =
    (noiseFilters.hideStdlib && noiseFilters.hideThirdParty) || !visibleKinds.LIB;
  const hiddenCount = noiseFilters.hiddenNodeIds.length;
  const activeFilterCount =
    (hideLibrariesActive ? 1 : 0) +
    (noiseFilters.hideLogging ? 1 : 0) +
    (noiseFilters.hideDunders ? 1 : 0) +
    (noiseFilters.hideTests ? 1 : 0) +
    (hiddenCount > 0 ? 1 : 0);
  const hiddenKindsCount = countHiddenKinds(visibleKinds);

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
    setVisibleKinds({ LIB: !next });
  };

  const handleToggleKind = (key: (typeof KIND_GROUPS)[number]['key']) => {
    if (key === 'LIB') {
      const nextShowLib = !visibleKinds.LIB;
      setVisibleKinds({ LIB: nextShowLib });
      setNoiseFilter('hideStdlib', !nextShowLib);
      setNoiseFilter('hideThirdParty', !nextShowLib);
      return;
    }
    toggleKindVisibility(key);
  };

  const handleSpacingChange = (value: number) => {
    setSpacingDraft(value);
    if (spacingTimerRef.current) {
      clearTimeout(spacingTimerRef.current);
    }
    spacingTimerRef.current = setTimeout(() => {
      setLayoutSpacing(value);
    }, 120);
  };

  const handleSpacingReset = () => {
    if (spacingTimerRef.current) {
      clearTimeout(spacingTimerRef.current);
    }
    setSpacingDraft(DEFAULT_LAYOUT_SPACING);
    setLayoutSpacing(DEFAULT_LAYOUT_SPACING);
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
    <div className="bd-toolbar bd-toolbar--compact" role="toolbar" aria-label="Flow graph controls">
      <div className="bd-toolbar__group">
        {/* Filters collapsible popover */}
        <div className="bd-dropdown">
          <button
            type="button"
            className={`bd-btn${filtersOpen || activeFilterCount > 0 ? ' bd-btn--active' : ''}`}
            aria-expanded={filtersOpen}
            aria-haspopup="menu"
            data-action="toggle-filters-popover"
            onClick={() => {
              setFiltersOpen((prev) => !prev);
              setKindsOpen(false);
              setExportMenuOpen(false);
            }}
            title="Filter out libraries, loggers, dunders, and test files"
          >
            <span>Filters</span>
            {activeFilterCount > 0 && <span className="bd-badge">{activeFilterCount}</span>}
            <span>▾</span>
          </button>
          {filtersOpen && (
            <div className="bd-dropdown__menu bd-popover-panel" role="menu">
              <button
                type="button"
                className={`bd-dropdown__item${hideLibrariesActive ? ' bd-dropdown__item--active' : ''}`}
                role="menuitemcheckbox"
                aria-checked={hideLibrariesActive}
                onClick={handleToggleLibraries}
                title="Hide standard library and third-party external blocks"
              >
                {hideLibrariesActive ? '✓ ' : ''}Hide Libraries
              </button>
              <button
                type="button"
                className={`bd-dropdown__item${noiseFilters.hideLogging ? ' bd-dropdown__item--active' : ''}`}
                role="menuitemcheckbox"
                aria-checked={noiseFilters.hideLogging}
                onClick={() => setNoiseFilter('hideLogging', !noiseFilters.hideLogging)}
                title="Hide logging calls and logger blocks"
              >
                {noiseFilters.hideLogging ? '✓ ' : ''}Hide Loggers
              </button>
              <button
                type="button"
                className={`bd-dropdown__item${noiseFilters.hideDunders ? ' bd-dropdown__item--active' : ''}`}
                role="menuitemcheckbox"
                aria-checked={noiseFilters.hideDunders}
                onClick={() => setNoiseFilter('hideDunders', !noiseFilters.hideDunders)}
                title="Hide dunder methods and trivial getters/setters"
              >
                {noiseFilters.hideDunders ? '✓ ' : ''}Hide Dunders/Getters
              </button>
              <button
                type="button"
                className={`bd-dropdown__item${noiseFilters.hideTests ? ' bd-dropdown__item--active' : ''}`}
                role="menuitemcheckbox"
                aria-checked={noiseFilters.hideTests}
                onClick={() => setNoiseFilter('hideTests', !noiseFilters.hideTests)}
                title="Hide test modules and files (tests/, test_*.py)"
              >
                {noiseFilters.hideTests ? '✓ ' : ''}Hide Tests
              </button>
              {hiddenCount > 0 && (
                <>
                  <div className="bd-dropdown__divider" />
                  <button
                    type="button"
                    className="bd-dropdown__item"
                    role="menuitem"
                    onClick={unhideAllNodes}
                    title="Restore all manually hidden blocks"
                  >
                    Restore Hidden ({hiddenCount})
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* Per-kind visibility collapsible popover */}
        <div className="bd-dropdown">
          <button
            type="button"
            className={`bd-btn${kindsOpen ? ' bd-btn--active' : ''}`}
            aria-expanded={kindsOpen}
            aria-haspopup="menu"
            data-action="toggle-kinds-popover"
            onClick={() => {
              setKindsOpen((prev) => !prev);
              setFiltersOpen(false);
              setExportMenuOpen(false);
            }}
            title="Show or hide specific node kinds (hiding containers promotes their children up)"
          >
            <span>Kinds</span>
            {hiddenKindsCount > 0 && (
              <span className="bd-badge">{KIND_GROUPS.length - hiddenKindsCount}/{KIND_GROUPS.length}</span>
            )}
            <span>▾</span>
          </button>
          {kindsOpen && (
            <div className="bd-dropdown__menu bd-popover-panel bd-kind-popover" role="menu">
              <div className="bd-kind-grid">
                {KIND_GROUPS.map((meta) => {
                  const isOn = visibleKinds[meta.key];
                  return (
                    <button
                      key={meta.key}
                      type="button"
                      className={`bd-kind-pill${isOn ? ' bd-kind-pill--active' : ''}`}
                      aria-pressed={isOn}
                      data-kind-toggle={meta.key}
                      onClick={() => handleToggleKind(meta.key)}
                      title={meta.tooltip}
                    >
                      {meta.label}
                    </button>
                  );
                })}
              </div>
              <div className="bd-dropdown__divider" />
              <button
                type="button"
                className="bd-dropdown__item"
                role="menuitem"
                onClick={resetKindVisibility}
                title="Reset node kind visibility to defaults (STEP hidden)"
              >
                Reset Kinds
              </button>
            </div>
          )}
        </div>

        {/* Layout display mode switcher */}
        <div className="bd-seg-group" role="group" aria-label="Layout display mode">
          {LAYOUT_MODE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`bd-seg-btn${layoutDirection === opt.value ? ' bd-seg-btn--active' : ''}`}
              aria-pressed={layoutDirection === opt.value}
              data-layout-mode={opt.value}
              onClick={() => setLayoutDirection(opt.value)}
              title={opt.tooltip}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {/* Compact Spacing / Gravity slider */}
        <label
          className="bd-horizon-control bd-spacing-control"
          title="Adjust node spacing (double-click slider to reset to 1.0×)"
        >
          <span>Spacing</span>
          <input
            type="range"
            min={MIN_LAYOUT_SPACING}
            max={MAX_LAYOUT_SPACING}
            step={LAYOUT_SPACING_STEP}
            value={spacingDraft}
            data-control="layout-spacing"
            aria-label="Layout spacing multiplier"
            title="Compact ↔ Spread spacing multiplier (double-click to reset to 1.0)"
            onChange={(e) => handleSpacingChange(Number(e.target.value))}
            onDoubleClick={handleSpacingReset}
          />
          <span className="bd-horizon-value">{spacingDraft.toFixed(1)}×</span>
        </label>
      </div>

      <div className="bd-toolbar__group">
        {effectiveSelectedIds.length > 0 && (
          <button
            type="button"
            className="bd-btn"
            onClick={handleWrapSelected}
            title="Group selected block(s) into a custom virtual container"
          >
            Wrap
          </button>
        )}

        {flattenedFolderIds.length > 0 && (
          <button
            type="button"
            className="bd-btn bd-btn--active"
            onClick={unflattenAllFolders}
            title="Restore all flattened folders"
          >
            Unflatten ({flattenedFolderIds.length})
          </button>
        )}

        <button
          type="button"
          className="bd-btn"
          onClick={() => setQuickSearchOpen(true)}
          title="Quick search blocks (Ctrl+K)"
        >
          Search
        </button>

        <div className="bd-seg-group" role="group" aria-label="Theme">
          {THEME_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`bd-seg-btn${theme === opt.value ? ' bd-seg-btn--active' : ''}`}
              aria-pressed={theme === opt.value}
              onClick={() => setTheme(opt.value)}
              title={opt.tooltip}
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
            onClick={() => {
              setExportMenuOpen((prev) => !prev);
              setFiltersOpen(false);
              setKindsOpen(false);
            }}
            title="Export diagram as SVG, PNG, JSON, or save/load .blockdive.json"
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
                title="Export current view as vector SVG"
              >
                Export SVG
              </button>
              <button
                type="button"
                className="bd-dropdown__item"
                role="menuitem"
                onClick={() => void handleExportPng()}
                title="Export current view as PNG image"
              >
                Export PNG
              </button>
              <button
                type="button"
                className="bd-dropdown__item"
                role="menuitem"
                disabled={!graph}
                onClick={handleExportJson}
                title="Download raw FlowGraph JSON IR"
              >
                Export FlowGraph JSON
              </button>
              <div className="bd-dropdown__divider" />
              <button
                type="button"
                className="bd-dropdown__item"
                role="menuitem"
                onClick={handleSaveLayout}
                title="Persist manual positions and groups to .blockdive.json"
              >
                Save .blockdive.json
              </button>
              <button
                type="button"
                className="bd-dropdown__item"
                role="menuitem"
                onClick={handleTriggerLoadLayout}
                title="Load manual positions and groups from .blockdive.json"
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

        <select
          className="bd-select"
          aria-label="Edge routing style"
          data-control="edge-style"
          value={edgeStyle}
          onChange={(e) => setEdgeStyle(e.target.value as EdgeRouteStyle)}
          title="Switch connector routing style (Orthogonal, Curved, or Straight)"
        >
          {EDGE_STYLE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              Edge: {opt.label}
            </option>
          ))}
        </select>

        <select
          className="bd-select"
          aria-label="Active lens overlay"
          data-control="active-lens"
          value={activeLens}
          onChange={(e) => setActiveLens(e.target.value as ActiveLens)}
          title="Select Guardrails or Telemetry Lens overlay"
        >
          <option value="none">Lens: Standard</option>
          <option value="guardrails">Lens: Guardrails</option>
          <option value="git-churn">Lens: Git Churn</option>
          <option value="ownership">Lens: Ownership</option>
          <option value="runtime-pulse">Lens: Runtime Pulse</option>
        </select>

        <button
          type="button"
          className={`bd-btn${lensesDrawerOpen ? ' bd-btn--active' : ''}`}
          aria-pressed={lensesDrawerOpen}
          data-action="toggle-lenses-drawer"
          onClick={() => setLensesDrawerOpen(!lensesDrawerOpen)}
          title="Open Guardrails, Telemetry & PR Diff drawer (G)"
        >
          <span>Lenses</span>
          {(graph?.guardrails?.violationCount ?? 0) > 0 && (
            <span className="bd-badge bd-badge--error">
              {graph!.guardrails!.violationCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className={`bd-btn${diagnosticsOpen ? ' bd-btn--active' : ''}`}
          aria-pressed={diagnosticsOpen}
          onClick={() => setDiagnosticsOpen(!diagnosticsOpen)}
          title="Toggle analyzer diagnostics drawer"
        >
          <span>Diag</span>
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
          Design
        </button>

        <button
          type="button"
          className={`bd-btn${codePreviewOpen ? ' bd-btn--active' : ''}`}
          aria-pressed={codePreviewOpen}
          onClick={() => setCodePreviewOpen(!codePreviewOpen)}
          title="Toggle code & metadata preview drawer"
        >
          Code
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
