import { useFlowStore } from '../store/useFlowStore';
import type { Diagnostic } from '../types';

const EMPTY_DIAGNOSTICS: Diagnostic[] = [];

export function DiagnosticsDrawer() {
  const diagnosticsOpen = useFlowStore((s) => s.diagnosticsOpen);
  const setDiagnosticsOpen = useFlowStore((s) => s.setDiagnosticsOpen);
  const diagnostics = useFlowStore((s) => s.graph?.diagnostics) ?? EMPTY_DIAGNOSTICS;

  if (!diagnosticsOpen) {
    return null;
  }

  return (
    <aside className="bd-diagnostics-drawer" aria-label="Analyzer diagnostics">
      <div className="bd-drawer__header">
        <span>Diagnostics ({diagnostics.length})</span>
        <button
          type="button"
          className="bd-btn"
          onClick={() => setDiagnosticsOpen(false)}
          aria-label="Close diagnostics drawer"
        >
          Close
        </button>
      </div>
      <div className="bd-drawer__body">
        {diagnostics.length === 0 ? (
          <div className="bd-muted">No diagnostics reported for this graph.</div>
        ) : (
          diagnostics.map((diag, idx) => (
            <div key={`${diag.code}-${diag.file}-${diag.line ?? idx}-${idx}`} className="bd-diag-row">
              <span className={`bd-diag-pill bd-diag-pill--${diag.severity}`}>
                {diag.severity}
              </span>
              <span className="bd-diag-code">{diag.code}</span>
              <div>
                <span>{diag.message}</span>
                {diag.file && (
                  <span className="bd-diag-loc">
                    {diag.file}
                    {diag.line !== null ? `:${diag.line}` : ''}
                    {diag.col !== null ? `:${diag.col}` : ''}
                  </span>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
