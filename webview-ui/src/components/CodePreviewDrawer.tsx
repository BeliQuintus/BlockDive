import {
  requestApplyDiffAction,
  requestJumpToSource,
  requestOpenVscodeDiff,
} from '../bridge/vscodeApi';
import { CodePeekPanel } from './CodePeekPanel';
import { useFlowStore } from '../store/useFlowStore';

export type UnifiedDiffLineKind = 'header' | 'hunk' | 'add' | 'del' | 'context';

export interface UnifiedDiffLine {
  kind: UnifiedDiffLineKind;
  text: string;
}

/**
 * Classifies unified diff lines for syntax-colored rendering.
 */
export function parseUnifiedDiffLines(unifiedDiff: string): UnifiedDiffLine[] {
  if (!unifiedDiff) {
    return [];
  }
  return unifiedDiff.split(/\r?\n/).map((line) => {
    if (line.startsWith('+++') || line.startsWith('---')) {
      return { kind: 'header', text: line };
    }
    if (line.startsWith('@@')) {
      return { kind: 'hunk', text: line };
    }
    if (line.startsWith('+')) {
      return { kind: 'add', text: line };
    }
    if (line.startsWith('-')) {
      return { kind: 'del', text: line };
    }
    return { kind: 'context', text: line };
  });
}

export function CodePreviewDrawer() {
  const codePreviewOpen = useFlowStore((s) => s.codePreviewOpen);
  const setCodePreviewOpen = useFlowStore((s) => s.setCodePreviewOpen);
  const selectedNodeId = useFlowStore((s) => s.selectedNodeId);
  const strictContracts = useFlowStore((s) => s.strictContracts);
  const dismissDiffNode = useFlowStore((s) => s.dismissDiffNode);
  const selectedNode = useFlowStore((s) =>
    s.selectedNodeId ? s.nodeById[s.selectedNodeId] ?? null : null
  );

  if (!codePreviewOpen) {
    return null;
  }

  const handleJumpToDefinition = () => {
    if (!selectedNode || !selectedNode.file) {
      return;
    }
    requestJumpToSource(selectedNode.file, selectedNode.line, selectedNode.endLine);
  };

  const diff = selectedNode?.diff;
  const hasActionableDiff =
    diff !== undefined &&
    (diff.status === 'added' || diff.status === 'modified' || diff.status === 'deleted');
  const isBreaking = Boolean(
    diff &&
      (strictContracts
        ? diff.isStrictBreakingContract ||
          diff.isBreakingContract ||
          diff.contractChangeKind === 'breaking'
        : diff.isBreakingContract || diff.contractChangeKind === 'breaking')
  );
  const diffLines = diff?.unifiedDiff ? parseUnifiedDiffLines(diff.unifiedDiff) : [];

  return (
    <aside className="bd-code-drawer" aria-label="Code and metadata preview">
      <div className="bd-drawer__header">
        <span>
          {selectedNode ? selectedNode.label : 'Code Preview'}
          {selectedNode ? ` (${selectedNode.kind})` : ''}
        </span>
        <button
          type="button"
          className="bd-btn"
          onClick={() => setCodePreviewOpen(false)}
          aria-label="Close code preview drawer"
        >
          Close
        </button>
      </div>

      <div className="bd-drawer__body">
        {!selectedNode ? (
          <div className="bd-muted">
            {selectedNodeId
              ? 'Selected block is no longer present in the graph.'
              : 'Select a block on the canvas to inspect its signature, ports, and source metadata.'}
          </div>
        ) : (
          <>
            <div className="bd-code-section">
              <div className="bd-code-section__title">Source Location</div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className="bd-diag-code">
                  {selectedNode.file
                    ? `${selectedNode.file}:${selectedNode.line}-${selectedNode.endLine}`
                    : 'No source file'}
                </span>
                <button
                  type="button"
                  className="bd-btn bd-btn--primary"
                  disabled={!selectedNode.file}
                  onClick={handleJumpToDefinition}
                >
                  Jump to Definition
                </button>
              </div>
              {selectedNode.declarationFile && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 6 }}>
                  <span className="bd-diag-code">
                    {selectedNode.declarationFile}:{selectedNode.declarationLine ?? 1}
                  </span>
                  <button
                    type="button"
                    className="bd-btn"
                    onClick={() =>
                      requestJumpToSource(
                        selectedNode.declarationFile!,
                        selectedNode.declarationLine ?? 1,
                        selectedNode.declarationLine ?? 1
                      )
                    }
                  >
                    Jump to Header
                  </button>
                </div>
              )}
              {selectedNode.usr && (
                <div className="bd-muted" style={{ fontSize: 11, marginTop: 4, wordBreak: 'break-all' }}>
                  USR: <code>{selectedNode.usr}</code>
                </div>
              )}
            </div>

            <CodePeekPanel node={selectedNode} />

            {hasActionableDiff && diff && (
              <div className="bd-code-section bd-diff-review" aria-label="Agent diff review">
                <div className="bd-code-section__title">
                  Agent Diff Review · {diff.status.toUpperCase()}
                </div>

                {isBreaking && (
                  <div className="bd-diff-callout" role="alert">
                    <div className="bd-diff-callout__head">
                      <span className="bd-diag-pill bd-diag-pill--error">!API Breaking</span>
                      <span>{diff.contractChangeKind ?? 'breaking'}</span>
                      {typeof diff.incomingCallerCount === 'number' && (
                        <span className="bd-muted">
                          {diff.incomingCallerCount} incoming caller
                          {diff.incomingCallerCount === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                    {diff.changedFields.length > 0 && (
                      <div className="bd-chip-list">
                        {diff.changedFields.map((field) => (
                          <span key={field} className="bd-chip bd-chip--warn">
                            {field}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <div className="bd-diff-actions">
                  {diff.status === 'deleted' && (
                    <>
                      <button
                        type="button"
                        className="bd-btn bd-btn--primary"
                        disabled={!diff.restorePatch}
                        onClick={() => {
                          if (diff.restorePatch) {
                            requestApplyDiffAction(diff.restorePatch, {
                              action: 'restore',
                              nodeId: selectedNode.id,
                            });
                          }
                        }}
                      >
                        Restore Deleted Code
                      </button>
                      <button
                        type="button"
                        className="bd-btn bd-btn--danger"
                        onClick={() => dismissDiffNode(selectedNode.id)}
                      >
                        Confirm Delete
                      </button>
                    </>
                  )}

                  {diff.status === 'modified' && (
                    <>
                      <button
                        type="button"
                        className="bd-btn bd-btn--danger"
                        disabled={!diff.revertPatch}
                        onClick={() => {
                          if (diff.revertPatch) {
                            requestApplyDiffAction(diff.revertPatch, {
                              action: 'revert',
                              nodeId: selectedNode.id,
                            });
                          }
                        }}
                      >
                        Revert to Before
                      </button>
                      <button
                        type="button"
                        className="bd-btn"
                        disabled={!selectedNode.file}
                        onClick={() => requestOpenVscodeDiff(selectedNode.file)}
                      >
                        Open VS Code Diff
                      </button>
                    </>
                  )}

                  {diff.status === 'added' && (
                    <>
                      <button
                        type="button"
                        className="bd-btn bd-btn--danger"
                        disabled={!diff.removePatch}
                        onClick={() => {
                          if (diff.removePatch) {
                            requestApplyDiffAction(diff.removePatch, {
                              action: 'remove',
                              nodeId: selectedNode.id,
                            });
                          }
                        }}
                      >
                        Remove Added Code
                      </button>
                      <button
                        type="button"
                        className="bd-btn bd-btn--primary"
                        onClick={() => dismissDiffNode(selectedNode.id)}
                      >
                        Accept Addition
                      </button>
                    </>
                  )}
                </div>

                {diffLines.length > 0 && (
                  <div className="bd-diff-viewer" role="region" aria-label="Unified diff">
                    {diffLines.map((line, idx) => (
                      <div
                        key={idx}
                        className={`bd-diff-line bd-diff-line--${line.kind}`}
                      >
                        {line.text || ' '}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {selectedNode.signature && (
              <div className="bd-code-section">
                <div className="bd-code-section__title">Signature</div>
                <pre className="bd-code-block">{selectedNode.signature}</pre>
              </div>
            )}

            {selectedNode.docstring && (
              <div className="bd-code-section">
                <div className="bd-code-section__title">Docstring</div>
                <pre className="bd-code-block">{selectedNode.docstring}</pre>
              </div>
            )}

            <div className="bd-code-section">
              <div className="bd-code-section__title">Inputs ({selectedNode.inputs.length})</div>
              {selectedNode.inputs.length === 0 ? (
                <div className="bd-muted">None</div>
              ) : (
                <div className="bd-chip-list">
                  {selectedNode.inputs.map((inp, idx) => (
                    <span key={`${inp.name}-${idx}`} className="bd-chip">
                      {inp.name}
                      {inp.type ? `: ${inp.type}` : ''}
                      {inp.default !== null ? ` = ${inp.default}` : ''}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="bd-code-section">
              <div className="bd-code-section__title">Outputs ({selectedNode.outputs.length})</div>
              {selectedNode.outputs.length === 0 ? (
                <div className="bd-muted">None</div>
              ) : (
                <div className="bd-chip-list">
                  {selectedNode.outputs.map((out, idx) => (
                    <span key={`${out.name}-${idx}`} className="bd-chip">
                      {out.name}
                      {out.type ? `: ${out.type}` : ''}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {(selectedNode.stateReads.length > 0 || selectedNode.stateWrites.length > 0) && (
              <div className="bd-code-section">
                <div className="bd-code-section__title">State Access</div>
                {selectedNode.stateReads.length > 0 && (
                  <div className="bd-chip-list">
                    <span className="bd-muted">Reads:</span>
                    {selectedNode.stateReads.map((s) => (
                      <span key={`r-${s}`} className="bd-chip">
                        {s}
                      </span>
                    ))}
                  </div>
                )}
                {selectedNode.stateWrites.length > 0 && (
                  <div className="bd-chip-list">
                    <span className="bd-muted">Writes:</span>
                    {selectedNode.stateWrites.map((s) => (
                      <span key={`w-${s}`} className="bd-chip">
                        {s}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {(selectedNode.telemetry?.git || selectedNode.telemetry?.runtime) && (
              <div className="bd-code-section">
                <div className="bd-code-section__title">Telemetry</div>
                <div className="bd-chip-list">
                  {selectedNode.telemetry?.git && (
                    <>
                      <span className="bd-chip">
                        {selectedNode.telemetry.git.commits} commits (+
                        {selectedNode.telemetry.git.linesAdded}/-
                        {selectedNode.telemetry.git.linesDeleted})
                      </span>
                      <span className="bd-chip">
                        Owner: {selectedNode.telemetry.git.primaryAuthor}
                      </span>
                      <span className="bd-chip">
                        Churn: {Math.round(selectedNode.telemetry.git.churnScore * 100)}%
                      </span>
                    </>
                  )}
                  {selectedNode.telemetry?.runtime && (
                    <>
                      <span className="bd-chip">
                        Hits: {selectedNode.telemetry.runtime.hitCount}
                      </span>
                      <span className="bd-chip">
                        Total: {selectedNode.telemetry.runtime.totalMs.toFixed(2)} ms
                      </span>
                      <span className="bd-chip">
                        Avg: {selectedNode.telemetry.runtime.avgMs.toFixed(3)} ms
                      </span>
                    </>
                  )}
                </div>
              </div>
            )}

            {(selectedNode.calls.length > 0 || selectedNode.unresolvedCalls.length > 0) && (
              <div className="bd-code-section">
                <div className="bd-code-section__title">Calls</div>
                {selectedNode.calls.length > 0 && (
                  <div className="bd-chip-list">
                    {selectedNode.calls.map((c, idx) => (
                      <span key={`call-${c}-${idx}`} className="bd-chip">
                        {c}
                      </span>
                    ))}
                  </div>
                )}
                {selectedNode.unresolvedCalls.length > 0 && (
                  <div className="bd-chip-list" style={{ marginTop: 4 }}>
                    <span className="bd-muted">Unresolved:</span>
                    {selectedNode.unresolvedCalls.map((c, idx) => (
                      <span key={`unres-${c}-${idx}`} className="bd-chip bd-chip--warn">
                        {c}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
