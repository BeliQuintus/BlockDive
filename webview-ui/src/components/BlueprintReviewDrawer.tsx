import { useFlowStore } from '../store/useFlowStore';
import type { BlueprintDrawerTab } from '../types';

const TABS: Array<{ id: BlueprintDrawerTab; label: string }> = [
  { id: 'suggestions', label: 'Suggestions' },
  { id: 'verify', label: 'Post-Build Verify' },
  { id: 'notes', label: 'Intent Notes' },
];

export function BlueprintReviewDrawer() {
  const open = useFlowStore((s) => s.blueprintDrawerOpen);
  const tab = useFlowStore((s) => s.blueprintDrawerTab);
  const blueprint = useFlowStore((s) => s.blueprint);
  const verification = useFlowStore((s) => s.blueprintVerification);
  const nodeById = useFlowStore((s) => s.nodeById);

  const setOpen = useFlowStore((s) => s.setBlueprintDrawerOpen);
  const setTab = useFlowStore((s) => s.setBlueprintDrawerTab);
  const toggleSuggestionVisible = useFlowStore((s) => s.toggleSuggestionVisible);
  const dismissSuggestion = useFlowStore((s) => s.dismissSuggestion);
  const removeIntentNote = useFlowStore((s) => s.removeIntentNote);
  const jumpToNode = useFlowStore((s) => s.jumpToNode);
  const selectNode = useFlowStore((s) => s.selectNode);

  if (!open) {
    return null;
  }

  const activeSuggestions = blueprint.suggestions.filter((s) => !s.dismissed);
  const noteEntries = Object.entries(blueprint.intentNotes);

  const handleJump = (targetId: string) => {
    if (nodeById[targetId]) {
      jumpToNode(targetId);
    } else {
      selectNode(targetId);
    }
  };

  return (
    <aside className="bd-drawer bd-blueprint-drawer" role="region" aria-label="Blueprint Review Drawer">
      <div className="bd-drawer__header">
        <span className="bd-drawer__title">Blueprint Review</span>
        <button
          type="button"
          className="bd-btn"
          onClick={() => setOpen(false)}
          aria-label="Close blueprint review drawer"
        >
          ×
        </button>
      </div>

      <div className="bd-drawer__tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`bd-drawer__tab${tab === t.id ? ' bd-drawer__tab--active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
            {t.id === 'suggestions' && activeSuggestions.length > 0 && (
              <span className="bd-badge">{activeSuggestions.length}</span>
            )}
          </button>
        ))}
      </div>

      <div className="bd-drawer__body">
        {tab === 'suggestions' && (
          <div className="bd-bp-list" data-tab="suggestions">
            {activeSuggestions.length === 0 ? (
              <div className="bd-drawer__empty">
                No active review suggestions. Click &ldquo;Ask Agent to Review&rdquo; in Design Mode.
              </div>
            ) : (
              activeSuggestions.map((sug) => (
                <div
                  key={sug.id}
                  className={`bd-bp-card bd-bp-card--${sug.severity}`}
                  data-suggestion-id={sug.id}
                >
                  <div className="bd-bp-card__head">
                    <span className={`bd-badge bd-badge--${sug.severity}`}>
                      {sug.severity.toUpperCase()}
                    </span>
                    <span className="bd-bp-card__cat">{sug.category.replace(/_/g, ' ')}</span>
                  </div>
                  <div className="bd-bp-card__title">{sug.title}</div>
                  <div className="bd-bp-card__msg">{sug.message}</div>
                  <div className="bd-bp-card__actions">
                    <button
                      type="button"
                      className="bd-btn"
                      onClick={() => toggleSuggestionVisible(sug.id)}
                    >
                      {sug.visible ? 'Hide' : 'Show'}
                    </button>
                    {sug.targetNodeIds[0] && (
                      <button
                        type="button"
                        className="bd-btn"
                        onClick={() => handleJump(sug.targetNodeIds[0]!)}
                      >
                        Jump
                      </button>
                    )}
                    <button
                      type="button"
                      className="bd-btn"
                      onClick={() => dismissSuggestion(sug.id)}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'verify' && (
          <div className="bd-bp-list" data-tab="verify">
            {!verification ? (
              <div className="bd-drawer__empty">
                No verification run yet. Lock the blueprint and click &ldquo;Verify Post-Build&rdquo;.
              </div>
            ) : (
              <>
                <div
                  className={`bd-bp-summary ${verification.summary.passed ? 'bd-bp-summary--pass' : 'bd-bp-summary--fail'}`}
                  data-verify-passed={verification.summary.passed ? 'true' : 'false'}
                >
                  <strong>
                    {verification.summary.passed ? '✓ Blueprint Passed' : '⚠ Verification Gaps Found'}
                  </strong>
                  <div className="bd-bp-summary__grid">
                    <span>
                      Blocks: {verification.summary.implementedBlocks}/
                      {verification.summary.totalPlannedBlocks}
                    </span>
                    <span>
                      Edges: {verification.summary.implementedEdges}/
                      {verification.summary.totalPlannedEdges}
                    </span>
                    <span>
                      Removals: {verification.summary.completedRemovals}/
                      {verification.summary.totalMarkedRemovals}
                    </span>
                    <span>Port mismatches: {verification.summary.portMismatchBlocks}</span>
                  </div>
                </div>

                {verification.blocks.map((b) => (
                  <div
                    key={b.id}
                    className={`bd-bp-card ${b.status === 'implemented' && b.portMismatches.length === 0 ? 'bd-bp-card--info' : 'bd-bp-card--warning'}`}
                  >
                    <div className="bd-bp-card__head">
                      <span className="bd-badge">
                        {b.status === 'implemented' ? 'IMPL' : 'MISSING'}
                      </span>
                      <span className="bd-bp-card__cat">{b.kind}</span>
                    </div>
                    <div className="bd-bp-card__title">{b.label}</div>
                    {b.portMismatches.length > 0 && (
                      <ul className="bd-bp-card__mismatches">
                        {b.portMismatches.map((m, idx) => (
                          <li key={idx}>{m}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}

                {verification.edges.map((e) => (
                  <div
                    key={e.id}
                    className={`bd-bp-card ${e.status === 'implemented' ? 'bd-bp-card--info' : 'bd-bp-card--warning'}`}
                  >
                    <div className="bd-bp-card__head">
                      <span className="bd-badge">
                        {e.status === 'implemented' ? 'EDGE OK' : 'EDGE MISSING'}
                      </span>
                    </div>
                    <div className="bd-bp-card__title">
                      {e.source} → {e.target} {e.label ? `(${e.label})` : ''}
                    </div>
                  </div>
                ))}

                {verification.removals.map((r) => (
                  <div
                    key={`${r.targetType}:${r.id}`}
                    className={`bd-bp-card ${r.status === 'removed' ? 'bd-bp-card--info' : 'bd-bp-card--error'}`}
                  >
                    <div className="bd-bp-card__head">
                      <span className="bd-badge">
                        {r.status === 'removed' ? 'REMOVED' : 'STILL PRESENT'}
                      </span>
                      <span className="bd-bp-card__cat">{r.targetType}</span>
                    </div>
                    <div className="bd-bp-card__title">{r.id}</div>
                  </div>
                ))}
              </>
            )}
          </div>
        )}

        {tab === 'notes' && (
          <div className="bd-bp-list" data-tab="notes">
            {noteEntries.length === 0 ? (
              <div className="bd-drawer__empty">
                No intent notes attached yet. Select any block in Design Mode to add a note.
              </div>
            ) : (
              noteEntries.map(([nid, notes]) => {
                const ghostLabel = blueprint.ghostBlocks.find((g) => g.id === nid)?.label;
                const display = nodeById[nid]?.label ?? ghostLabel ?? nid;
                return (
                  <div key={nid} className="bd-bp-card bd-bp-card--info">
                    <div className="bd-bp-card__head">
                      <button
                        type="button"
                        className="bd-btn"
                        onClick={() => handleJump(nid)}
                      >
                        {display}
                      </button>
                    </div>
                    <ul className="bd-bp-card__notes">
                      {notes.map((n, idx) => (
                        <li key={idx}>
                          <span>{n}</span>
                          <button
                            type="button"
                            className="bd-port-chip__x"
                            aria-label="Remove note"
                            onClick={() => removeIntentNote(nid, idx)}
                          >
                            ×
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
