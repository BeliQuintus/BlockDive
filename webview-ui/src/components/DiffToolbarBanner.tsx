import { useMemo } from 'react';
import {
  hasLiveBridge,
  requestPinSnapshot,
  requestSetDiffMode,
  requestSetStrictContracts,
} from '../bridge/vscodeApi';
import etlFixture from '../fixtures/etl_pipeline.flowgraph.json';
import pidAgentDiffFixture from '../fixtures/pid_agent_diff.flowgraph.json';
import cppFlightFixture from '../fixtures/cpp_flight_controller.flowgraph.json';
import { useFlowStore } from '../store/useFlowStore';
import type { DiffSourceMode, DiffViewMode, FlowGraph, FlowNode } from '../types';

export interface BreakingContractEntry {
  nodeId: string;
  label: string;
  qualifiedName: string;
  contractChangeKind: string;
  incomingCallerCount: number;
  changedFields: string[];
}

/**
 * Collects active breaking-contract nodes from `nodeById`, respecting
 * Smart vs Strict contract mode and excluding dismissed diff node IDs.
 */
export function collectActiveBreakingContracts(
  nodeById: Record<string, FlowNode>,
  strictContracts: boolean,
  dismissedDiffNodeIds: readonly string[] = []
): BreakingContractEntry[] {
  const dismissed = new Set(dismissedDiffNodeIds);
  const results: BreakingContractEntry[] = [];

  for (const node of Object.values(nodeById)) {
    if (dismissed.has(node.id)) {
      continue;
    }
    const diff = node.diff;
    if (!diff || diff.status === 'unchanged') {
      continue;
    }
    const isBreaking = strictContracts
      ? Boolean(
          diff.isStrictBreakingContract ||
            diff.isBreakingContract ||
            diff.contractChangeKind === 'breaking'
        )
      : Boolean(diff.isBreakingContract || diff.contractChangeKind === 'breaking');

    if (isBreaking) {
      results.push({
        nodeId: node.id,
        label: node.label,
        qualifiedName: node.qualifiedName,
        contractChangeKind: diff.contractChangeKind ?? 'breaking',
        incomingCallerCount: diff.incomingCallerCount ?? 0,
        changedFields: diff.changedFields ?? [],
      });
    }
  }

  results.sort(
    (a, b) =>
      b.incomingCallerCount - a.incomingCallerCount || a.label.localeCompare(b.label)
  );
  return results;
}

const VIEW_MODES: Array<{ value: DiffViewMode; label: string }> = [
  { value: 'overlay', label: 'Overlay' },
  { value: 'side-by-side', label: 'Side-by-Side' },
  { value: 'toggle', label: 'Before ↔ After' },
];

const SOURCE_MODES: Array<{ value: DiffSourceMode; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'snapshot', label: 'Snapshot' },
  { value: 'git', label: 'Git' },
];

export function DiffToolbarBanner() {
  const graph = useFlowStore((s) => s.graph);
  const nodeById = useFlowStore((s) => s.nodeById);
  const diffViewMode = useFlowStore((s) => s.diffViewMode);
  const diffSliderValue = useFlowStore((s) => s.diffSliderValue);
  const diffChangesOnly = useFlowStore((s) => s.diffChangesOnly);
  const strictContracts = useFlowStore((s) => s.strictContracts);
  const dismissedDiffNodeIds = useFlowStore((s) => s.dismissedDiffNodeIds);
  const hostMeta = useFlowStore((s) => s.hostMeta);

  const setGraph = useFlowStore((s) => s.setGraph);
  const setDiffViewMode = useFlowStore((s) => s.setDiffViewMode);
  const setDiffSliderValue = useFlowStore((s) => s.setDiffSliderValue);
  const toggleDiffChangesOnly = useFlowStore((s) => s.toggleDiffChangesOnly);
  const setStrictContracts = useFlowStore((s) => s.setStrictContracts);
  const resetDismissedDiffNodes = useFlowStore((s) => s.resetDismissedDiffNodes);
  const jumpToNode = useFlowStore((s) => s.jumpToNode);

  const liveBridge = hasLiveBridge();
  const diffSummary = graph?.diffSummary ?? null;
  const activeFixture: 'etl' | 'pid-diff' | 'cpp-flight' =
    graph?.language === 'cpp' || graph?.language === 'c'
      ? 'cpp-flight'
      : diffSummary
        ? 'pid-diff'
        : 'etl';

  const breakingContracts = useMemo(
    () => collectActiveBreakingContracts(nodeById, strictContracts, dismissedDiffNodeIds),
    [nodeById, strictContracts, dismissedDiffNodeIds]
  );

  const handleToggleStrict = (next: boolean) => {
    setStrictContracts(next);
    if (liveBridge) {
      requestSetStrictContracts(next);
    }
  };

  const handleLoadFixture = (which: 'etl' | 'pid-diff' | 'cpp-flight') => {
    resetDismissedDiffNodes();
    if (which === 'pid-diff') {
      setGraph(pidAgentDiffFixture as unknown as FlowGraph);
    } else if (which === 'cpp-flight') {
      setGraph(cppFlightFixture as unknown as FlowGraph);
    } else {
      setGraph(etlFixture as unknown as FlowGraph);
    }
  };

  return (
    <section className="bd-diff-banner" aria-label="Diff and snapshot controls">
      <div className="bd-diff-row">
        {liveBridge ? (
          <div className="bd-toolbar__group">
            <span className="bd-toolbar__label">Diff Source</span>
            <button
              type="button"
              className="bd-btn"
              onClick={requestPinSnapshot}
              title="Pin current graph state as the Before snapshot"
            >
              Pin Snapshot
            </button>
            <div className="bd-seg-group" role="group" aria-label="Diff source mode">
              {SOURCE_MODES.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`bd-seg-btn${
                    (hostMeta?.diffMode ?? 'off') === opt.value ? ' bd-seg-btn--active' : ''
                  }`}
                  aria-pressed={(hostMeta?.diffMode ?? 'off') === opt.value}
                  onClick={() => requestSetDiffMode(opt.value)}
                  title={`Compare current graph against: ${opt.label}`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {hostMeta?.diffNotice && (
              <span className="bd-muted">{hostMeta.diffNotice}</span>
            )}
          </div>
        ) : (
          <div className="bd-toolbar__group">
            <span className="bd-toolbar__label">Demo Fixture</span>
            <div className="bd-seg-group" role="group" aria-label="Standalone demo fixture">
              <button
                type="button"
                className={`bd-seg-btn${activeFixture === 'etl' ? ' bd-seg-btn--active' : ''}`}
                aria-pressed={activeFixture === 'etl'}
                onClick={() => handleLoadFixture('etl')}
                title="Load standalone Python ETL Pipeline demo graph"
              >
                ETL Pipeline
              </button>
              <button
                type="button"
                className={`bd-seg-btn${activeFixture === 'pid-diff' ? ' bd-seg-btn--active' : ''}`}
                aria-pressed={activeFixture === 'pid-diff'}
                onClick={() => handleLoadFixture('pid-diff')}
                title="Load standalone PID Controller Agent Diff demo graph"
              >
                PID Agent Diff
              </button>
              <button
                type="button"
                className={`bd-seg-btn${activeFixture === 'cpp-flight' ? ' bd-seg-btn--active' : ''}`}
                aria-pressed={activeFixture === 'cpp-flight'}
                onClick={() => handleLoadFixture('cpp-flight')}
                title="Load standalone C++ Flight Controller demo graph (H↔CPP pairing, guardrails & telemetry)"
              >
                Flight Controller (C++)
              </button>
            </div>
          </div>
        )}

        {diffSummary && (
          <>
            <div className="bd-toolbar__group">
              <span className="bd-toolbar__label">Diff View</span>
              <div className="bd-seg-group" role="group" aria-label="Diff view mode">
                {VIEW_MODES.map((mode) => (
                  <button
                    key={mode.value}
                    type="button"
                    className={`bd-seg-btn${
                      diffViewMode === mode.value ? ' bd-seg-btn--active' : ''
                    }`}
                    aria-pressed={diffViewMode === mode.value}
                    onClick={() => setDiffViewMode(mode.value)}
                    title={`Render structural diff in ${mode.label} view`}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>

              {diffViewMode === 'toggle' && (
                <div className="bd-diff-slider" role="group" aria-label="Before and After cross-fade">
                  <button
                    type="button"
                    className={`bd-seg-btn${diffSliderValue === 0 ? ' bd-seg-btn--active' : ''}`}
                    onClick={() => setDiffSliderValue(0)}
                    title="Show only the Before baseline graph"
                  >
                    Before
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={diffSliderValue}
                    onChange={(e) => setDiffSliderValue(Number(e.target.value))}
                    aria-label="Before to After blend percentage"
                    title="Cross-fade between Before (0%) and After (100%)"
                  />
                  <button
                    type="button"
                    className={`bd-seg-btn${diffSliderValue === 100 ? ' bd-seg-btn--active' : ''}`}
                    onClick={() => setDiffSliderValue(100)}
                    title="Show only the After updated graph"
                  >
                    After
                  </button>
                  <span className="bd-horizon-value">{diffSliderValue}%</span>
                </div>
              )}
            </div>

            <div className="bd-toolbar__group">
              <span className="bd-diff-chip bd-diff-chip--added">
                +{diffSummary.addedNodes} Added
              </span>
              <span className="bd-diff-chip bd-diff-chip--modified">
                ~{diffSummary.modifiedNodes} Modified
              </span>
              <span className="bd-diff-chip bd-diff-chip--deleted">
                -{diffSummary.deletedNodes} Deleted
              </span>

              <button
                type="button"
                className={`bd-btn${diffChangesOnly ? ' bd-btn--active' : ''}`}
                aria-pressed={diffChangesOnly}
                onClick={toggleDiffChangesOnly}
                title="Dim unchanged blocks and edges"
              >
                Changes Only
              </button>

              <div className="bd-seg-group" role="group" aria-label="Contract strictness">
                <button
                  type="button"
                  className={`bd-seg-btn${!strictContracts ? ' bd-seg-btn--active' : ''}`}
                  aria-pressed={!strictContracts}
                  onClick={() => handleToggleStrict(false)}
                  title="Smart API checks: flag breaking signature/port changes"
                >
                  Smart API
                </button>
                <button
                  type="button"
                  className={`bd-seg-btn${strictContracts ? ' bd-seg-btn--active' : ''}`}
                  aria-pressed={strictContracts}
                  onClick={() => handleToggleStrict(true)}
                  title="Strict API checks: also flag compatible extensions"
                >
                  Strict API
                </button>
              </div>

              {dismissedDiffNodeIds.length > 0 && (
                <button
                  type="button"
                  className="bd-btn"
                  onClick={resetDismissedDiffNodes}
                  title="Restore dismissed diff review items"
                >
                  Reset Review ({dismissedDiffNodeIds.length})
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {diffSummary && breakingContracts.length > 0 && (
        <div className="bd-breaking-alert" role="alert">
          <div className="bd-breaking-alert__title">
            <span className="bd-diag-pill bd-diag-pill--error">!API</span>
            <strong>
              {breakingContracts.length} Breaking Contract
              {breakingContracts.length === 1 ? '' : 's'} Detected
            </strong>
            <span className="bd-muted">
              ({strictContracts ? 'Strict API mode' : 'Smart API mode'})
            </span>
          </div>
          <div className="bd-breaking-alert__jumps">
            {breakingContracts.map((entry) => (
              <button
                key={entry.nodeId}
                type="button"
                className="bd-btn bd-btn--danger"
                onClick={() => jumpToNode(entry.nodeId)}
                title={`${entry.qualifiedName}${
                  entry.changedFields.length > 0
                    ? ` · Changed: ${entry.changedFields.join(', ')}`
                    : ''
                }`}
              >
                {entry.label}
                {entry.incomingCallerCount > 0 ? ` (${entry.incomingCallerCount} callers)` : ''}
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
