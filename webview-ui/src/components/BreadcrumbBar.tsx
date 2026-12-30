import { useState } from 'react';
import { requestOpenFolder } from '../bridge/vscodeApi';
import { useFlowStore } from '../store/useFlowStore';

export interface BreadcrumbSegment {
  id: string | null;
  label: string;
}

export interface CollapsedBreadcrumbResult {
  leading: BreadcrumbSegment[];
  hidden: BreadcrumbSegment[];
  trailing: BreadcrumbSegment[];
  isCollapsed: boolean;
}

/**
 * Collapses middle breadcrumb segments when depth > 4 (i.e. > 5 total segments
 * including Root), keeping Root at the front and the last 3 segments at the end.
 */
export function collapseBreadcrumbs(
  segments: BreadcrumbSegment[],
  maxVisible = 5
): CollapsedBreadcrumbResult {
  const safeMax = Math.max(3, maxVisible);
  if (segments.length <= safeMax) {
    return {
      leading: segments,
      hidden: [],
      trailing: [],
      isCollapsed: false,
    };
  }

  const trailingCount = Math.max(1, safeMax - 2);
  const leading = segments.slice(0, 1);
  const trailing = segments.slice(segments.length - trailingCount);
  const hidden = segments.slice(1, segments.length - trailingCount);

  return {
    leading,
    hidden,
    trailing,
    isCollapsed: hidden.length > 0,
  };
}

export function BreadcrumbBar() {
  const layerPath = useFlowStore((s) => s.layerPath);
  const nodeById = useFlowStore((s) => s.nodeById);
  const depthHorizon = useFlowStore((s) => s.depthHorizon);
  const isolation = useFlowStore((s) => s.isolation);
  const isolationMode = useFlowStore((s) => s.isolationMode);
  const isolationFullChain = useFlowStore((s) => s.isolationFullChain);
  const showMinimap = useFlowStore((s) => s.showMinimap);
  const canUndo = useFlowStore((s) => s.undoStack.length > 0);
  const canRedo = useFlowStore((s) => s.redoStack.length > 0);

  const navigateToRoot = useFlowStore((s) => s.navigateToRoot);
  const navigateToLayer = useFlowStore((s) => s.navigateToLayer);
  const setDepthHorizon = useFlowStore((s) => s.setDepthHorizon);
  const setIsolationHops = useFlowStore((s) => s.setIsolationHops);
  const setIsolationFullChain = useFlowStore((s) => s.setIsolationFullChain);
  const setIsolationMode = useFlowStore((s) => s.setIsolationMode);
  const exitIsolation = useFlowStore((s) => s.exitIsolation);
  const undo = useFlowStore((s) => s.undo);
  const redo = useFlowStore((s) => s.redo);
  const resetLayoutForLayer = useFlowStore((s) => s.resetLayoutForLayer);
  const toggleMinimap = useFlowStore((s) => s.toggleMinimap);

  const [ellipsisOpen, setEllipsisOpen] = useState(false);

  const segments: BreadcrumbSegment[] = [
    { id: null, label: 'Root' },
    ...layerPath.map((id) => ({
      id,
      label: nodeById[id]?.label ?? id,
    })),
  ];

  const collapsed = collapseBreadcrumbs(segments, 5);
  const activeSegmentId = segments[segments.length - 1]?.id ?? null;

  const handleCrumbClick = (id: string | null) => {
    setEllipsisOpen(false);
    if (id === null) {
      navigateToRoot();
    } else {
      navigateToLayer(id);
    }
  };

  const isolatedNodeLabel = isolation.focusNodeId
    ? nodeById[isolation.focusNodeId]?.label ?? isolation.focusNodeId
    : 'Block';

  return (
    <nav className="bd-breadcrumb-bar" aria-label="Layer breadcrumbs">
      <div className="bd-breadcrumbs">
        {collapsed.leading.map((seg, idx) => {
          const isActive = !collapsed.isCollapsed && idx === collapsed.leading.length - 1;
          return (
            <span key={seg.id ?? '__root__'} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {idx > 0 && <span className="bd-crumb-sep">/</span>}
              <button
                type="button"
                className={`bd-crumb-btn${isActive ? ' bd-crumb-btn--active' : ''}`}
                onClick={() => handleCrumbClick(seg.id)}
                title={seg.label}
              >
                {seg.label}
              </button>
            </span>
          );
        })}

        {collapsed.isCollapsed && (
          <>
            <span className="bd-crumb-sep">/</span>
            <span className="bd-crumb-ellipsis">
              <button
                type="button"
                className="bd-crumb-btn"
                aria-label="Show collapsed breadcrumb levels"
                aria-expanded={ellipsisOpen}
                onClick={() => setEllipsisOpen((prev) => !prev)}
              >
                …
              </button>
              {ellipsisOpen && (
                <div className="bd-crumb-dropdown" role="menu">
                  {collapsed.hidden.map((seg) => (
                    <button
                      key={seg.id ?? '__hidden__'}
                      type="button"
                      role="menuitem"
                      onClick={() => handleCrumbClick(seg.id)}
                    >
                      {seg.label}
                    </button>
                  ))}
                </div>
              )}
            </span>
            {collapsed.trailing.map((seg) => {
              const isActive = seg.id === activeSegmentId;
              return (
                <span key={seg.id ?? '__trailing__'} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span className="bd-crumb-sep">/</span>
                  <button
                    type="button"
                    className={`bd-crumb-btn${isActive ? ' bd-crumb-btn--active' : ''}`}
                    onClick={() => handleCrumbClick(seg.id)}
                    title={seg.label}
                  >
                    {seg.label}
                  </button>
                </span>
              );
            })}
          </>
        )}
      </div>

      <div className="bd-breadcrumb-controls">
        <button
          type="button"
          className="bd-btn"
          data-action="open-folder"
          onClick={() => requestOpenFolder()}
          title="Open a workspace or folder as a multi-file architecture map"
        >
          Open Folder…
        </button>

        {isolation.active && (
          <div className="bd-isolation-pill" role="region" aria-label="Isolation mode controls">
            <span className="bd-isolation-pill__label" title={isolatedNodeLabel}>
              Isolated: {isolatedNodeLabel}
            </span>
            <div className="bd-seg-group" role="group" aria-label="Isolation hop depth">
              <button
                type="button"
                className={`bd-seg-btn${!isolationFullChain ? ' bd-seg-btn--active' : ''}`}
                title="Show only direct 1-hop neighbors"
                onClick={() => {
                  setIsolationFullChain(false);
                  setIsolationHops(1);
                }}
              >
                Direct (1 hop)
              </button>
              <button
                type="button"
                className={`bd-seg-btn${isolationFullChain ? ' bd-seg-btn--active' : ''}`}
                title="Trace the full upstream and downstream chain"
                onClick={() => setIsolationFullChain(true)}
              >
                Full Chain
              </button>
            </div>
            <div className="bd-seg-group" role="group" aria-label="Isolation display mode">
              <button
                type="button"
                className={`bd-seg-btn${isolationMode === 'dim' ? ' bd-seg-btn--active' : ''}`}
                title="Dim unrelated blocks while keeping context visible"
                onClick={() => setIsolationMode('dim')}
              >
                Dim
              </button>
              <button
                type="button"
                className={`bd-seg-btn${isolationMode === 'solo' ? ' bd-seg-btn--active' : ''}`}
                title="Hide unrelated blocks and arrange flow cleanly"
                onClick={() => setIsolationMode('solo')}
              >
                Solo
              </button>
            </div>
            <button
              type="button"
              className="bd-btn bd-btn--danger"
              onClick={exitIsolation}
              title="Exit isolation mode (Esc)"
            >
              Exit (Esc)
            </button>
          </div>
        )}

        <label className="bd-horizon-control" title="Number of nested levels to render simultaneously">
          <span>Depth</span>
          <input
            type="range"
            min={1}
            max={4}
            step={1}
            value={Math.min(4, Math.max(1, depthHorizon))}
            onChange={(e) => setDepthHorizon(Number(e.target.value))}
            aria-label="Depth Horizon"
            title="Expand nested hierarchy depth (1 to 4 levels)"
          />
          <span className="bd-horizon-value">{Math.min(4, Math.max(1, depthHorizon))}</span>
        </label>

        <button
          type="button"
          className="bd-btn"
          onClick={undo}
          disabled={!canUndo}
          title="Undo (Ctrl+Z)"
        >
          Undo
        </button>
        <button
          type="button"
          className="bd-btn"
          onClick={redo}
          disabled={!canRedo}
          title="Redo (Ctrl+Shift+Z)"
        >
          Redo
        </button>
        <button
          type="button"
          className="bd-btn"
          onClick={() => resetLayoutForLayer()}
          title="Reset manual positions in current layer"
        >
          Tidy Layout
        </button>
        <button
          type="button"
          className={`bd-btn${showMinimap ? ' bd-btn--active' : ''}`}
          onClick={toggleMinimap}
          aria-pressed={showMinimap}
          title="Toggle canvas minimap"
        >
          Minimap
        </button>
      </div>
    </nav>
  );
}
