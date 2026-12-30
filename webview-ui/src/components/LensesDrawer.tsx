import { useMemo, useRef, useState } from 'react';
import {
  hasLiveBridge,
  requestApplyRuntimeTrace,
  requestGitTelemetry,
  requestPrDiff,
  requestSaveGuardrailRules,
} from '../bridge/vscodeApi';
import { useFlowStore } from '../store/useFlowStore';
import type { ActiveLens, ArchRule } from '../types';

const LENS_OPTIONS: Array<{ value: ActiveLens; label: string; desc: string }> = [
  { value: 'none', label: 'Standard', desc: 'Default architectural view' },
  { value: 'guardrails', label: 'Guardrails', desc: 'Highlight forbidden No-Go rule violations in red' },
  { value: 'git-churn', label: 'Git Churn', desc: 'Heat-tint blocks by commit churn score' },
  { value: 'ownership', label: 'Ownership', desc: 'Color blocks deterministically by primary author' },
  { value: 'runtime-pulse', label: 'Runtime Pulse', desc: 'Highlight hot call paths and runtime hit counts' },
];

export function LensesDrawer() {
  const open = useFlowStore((s) => s.lensesDrawerOpen);
  const tab = useFlowStore((s) => s.lensesDrawerTab);
  const activeLens = useFlowStore((s) => s.activeLens);
  const graph = useFlowStore((s) => s.graph);
  const guardrailRules = useFlowStore((s) => s.guardrailRules);

  const setOpen = useFlowStore((s) => s.setLensesDrawerOpen);
  const setTab = useFlowStore((s) => s.setLensesDrawerTab);
  const setActiveLens = useFlowStore((s) => s.setActiveLens);
  const addGuardrailRule = useFlowStore((s) => s.addGuardrailRule);
  const removeGuardrailRule = useFlowStore((s) => s.removeGuardrailRule);
  const toggleGuardrailRule = useFlowStore((s) => s.toggleGuardrailRule);
  const setGraph = useFlowStore((s) => s.setGraph);

  const [fromPat, setFromPat] = useState('**/flight_loop.cpp');
  const [toPat, setToPat] = useState('**/*pid*');
  const [ruleSeverity, setRuleSeverity] = useState<'error' | 'warning'>('error');
  const [ruleMessage, setRuleMessage] = useState('Forbidden cross-module dependency');
  const [baseRef, setBaseRef] = useState('HEAD~1');
  const [headRef, setHeadRef] = useState('HEAD');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const traceInputRef = useRef<HTMLInputElement | null>(null);

  const violations = useMemo(() => {
    if (!graph) return [];
    return graph.edges.filter((e) => Boolean(e.violation));
  }, [graph]);

  if (!open) {
    return null;
  }

  const liveBridge = hasLiveBridge();

  const handleAddRule = async (event: React.FormEvent) => {
    event.preventDefault();
    const from = fromPat.trim();
    const to = toPat.trim();
    if (!from || !to) return;
    const rule: ArchRule = {
      id: `rule-${Date.now()}`,
      from,
      to,
      severity: ruleSeverity,
      message: ruleMessage.trim() || `Forbidden: ${from} -> ${to}`,
      enabled: true,
    };
    addGuardrailRule(rule);
    setActiveLens('guardrails');
    setStatusMsg(`Added rule "${rule.id}".`);
    if (liveBridge) {
      const nextCfg = {
        version: '1.0' as const,
        rules: [...guardrailRules.rules, rule],
      };
      try {
        await requestSaveGuardrailRules(nextCfg, useFlowStore.getState().graph);
      } catch (err) {
        setStatusMsg(err instanceof Error ? err.message : 'Failed to save .blockdive.rules.json');
      }
    }
  };

  const handleCollectGit = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const updated = await requestGitTelemetry(graph);
      if (updated) {
        setGraph(updated);
      }
      setActiveLens('git-churn');
      setStatusMsg(updated ? 'Git churn & ownership telemetry refreshed.' : 'Requested Git telemetry from host.');
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Git telemetry failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleLoadTraceFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const updated = await requestApplyRuntimeTrace(parsed, graph);
      if (updated) {
        setGraph(updated);
      }
      setActiveLens('runtime-pulse');
      setStatusMsg(updated ? 'Runtime trace applied.' : 'Sent runtime trace to host.');
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Invalid trace JSON file.');
    } finally {
      setBusy(false);
    }
  };

  const handleRunPrDiff = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const diffGraph = await requestPrDiff({ baseRef, headRef, target: '.' });
      if (diffGraph) {
        setGraph(diffGraph);
        setStatusMsg(`Loaded PR diff ${baseRef} → ${headRef}.`);
      } else {
        setStatusMsg(`Requested PR diff ${baseRef} → ${headRef} from host.`);
      }
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'PR diff failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="bd-code-drawer bd-lenses-drawer" aria-label="Guardrails, telemetry lenses, and PR diff">
      <div className="bd-drawer__header">
        <span>Guardrails &amp; Telemetry Lenses</span>
        <button
          type="button"
          className="bd-btn"
          onClick={() => setOpen(false)}
          aria-label="Close lenses drawer"
        >
          Close
        </button>
      </div>

      <div className="bd-lenses-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'guardrails'}
          className={`bd-seg-btn${tab === 'guardrails' ? ' bd-seg-btn--active' : ''}`}
          onClick={() => setTab('guardrails')}
        >
          No-Go ({violations.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'telemetry'}
          className={`bd-seg-btn${tab === 'telemetry' ? ' bd-seg-btn--active' : ''}`}
          onClick={() => setTab('telemetry')}
        >
          Telemetry
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'pr-diff'}
          className={`bd-seg-btn${tab === 'pr-diff' ? ' bd-seg-btn--active' : ''}`}
          onClick={() => setTab('pr-diff')}
        >
          PR Diff
        </button>
      </div>

      <div className="bd-drawer__body">
        {statusMsg && (
          <div className="bd-muted" role="status" style={{ marginBottom: 8 }}>
            {statusMsg}
          </div>
        )}

        {tab === 'guardrails' && (
          <>
            <div className="bd-code-section">
              <div className="bd-code-section__title">Add No-Go Rule</div>
              <form className="bd-lenses-form" onSubmit={(e) => void handleAddRule(e)}>
                <label className="bd-lenses-field">
                  <span>From (glob)</span>
                  <input
                    type="text"
                    value={fromPat}
                    onChange={(e) => setFromPat(e.target.value)}
                    placeholder="**/api/**"
                  />
                </label>
                <label className="bd-lenses-field">
                  <span>To (glob)</span>
                  <input
                    type="text"
                    value={toPat}
                    onChange={(e) => setToPat(e.target.value)}
                    placeholder="**/*db*"
                  />
                </label>
                <label className="bd-lenses-field">
                  <span>Severity</span>
                  <select
                    value={ruleSeverity}
                    onChange={(e) => setRuleSeverity(e.target.value === 'warning' ? 'warning' : 'error')}
                  >
                    <option value="error">Error</option>
                    <option value="warning">Warning</option>
                  </select>
                </label>
                <label className="bd-lenses-field">
                  <span>Message</span>
                  <input
                    type="text"
                    value={ruleMessage}
                    onChange={(e) => setRuleMessage(e.target.value)}
                  />
                </label>
                <button type="submit" className="bd-btn bd-btn--primary" data-action="add-guardrail-rule">
                  Add Rule
                </button>
              </form>
            </div>

            <div className="bd-code-section">
              <div className="bd-code-section__title">
                Active Violations ({violations.length})
              </div>
              {violations.length === 0 ? (
                <div className="bd-muted">No rule violations on the current graph.</div>
              ) : (
                <div className="bd-lenses-list">
                  {violations.map((edge) => (
                    <div key={edge.id} className="bd-lenses-card bd-lenses-card--violation">
                      <div>
                        <strong>⛔ {edge.violation?.ruleId}</strong>
                      </div>
                      <div className="bd-muted" style={{ fontSize: 11 }}>
                        {edge.violation?.message}
                      </div>
                      <code style={{ fontSize: 11 }}>
                        {edge.source} → {edge.target}
                      </code>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bd-code-section">
              <div className="bd-code-section__title">
                Configured Rules ({guardrailRules.rules.length})
              </div>
              {guardrailRules.rules.length === 0 ? (
                <div className="bd-muted">
                  No custom rules saved yet (add one above or edit <code>.blockdive.rules.json</code>).
                </div>
              ) : (
                <div className="bd-lenses-list">
                  {guardrailRules.rules.map((r) => (
                    <div key={r.id} className="bd-lenses-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                        <code>
                          {r.from} → {r.to}
                        </code>
                        <span className="bd-chip">{r.severity}</span>
                      </div>
                      <div className="bd-muted" style={{ fontSize: 11 }}>
                        {r.message}
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                        <button
                          type="button"
                          className="bd-btn"
                          onClick={() => toggleGuardrailRule(r.id)}
                        >
                          {r.enabled === false ? 'Enable' : 'Disable'}
                        </button>
                        <button
                          type="button"
                          className="bd-btn bd-btn--danger"
                          onClick={() => removeGuardrailRule(r.id)}
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {tab === 'telemetry' && (
          <>
            <div className="bd-code-section">
              <div className="bd-code-section__title">Active Lens Overlay</div>
              <div className="bd-lenses-list">
                {LENS_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`bd-btn${activeLens === opt.value ? ' bd-btn--active' : ''}`}
                    style={{ justifyContent: 'space-between', textAlign: 'left' }}
                    onClick={() => setActiveLens(opt.value)}
                  >
                    <span>
                      <strong>{opt.label}</strong> — <span className="bd-muted">{opt.desc}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="bd-code-section">
              <div className="bd-code-section__title">Git Churn &amp; Ownership</div>
              {graph?.telemetrySummary?.git ? (
                <div className="bd-muted" style={{ fontSize: 12, marginBottom: 6 }}>
                  {graph.telemetrySummary.git.commitsScanned} commits scanned ·{' '}
                  {graph.telemetrySummary.git.filesWithHistory} files matched · Top:{' '}
                  {graph.telemetrySummary.git.topAuthors.join(', ') || '—'}
                </div>
              ) : (
                <div className="bd-muted" style={{ fontSize: 12, marginBottom: 6 }}>
                  No Git telemetry loaded yet.
                </div>
              )}
              <button
                type="button"
                className="bd-btn"
                disabled={busy || !liveBridge}
                onClick={() => void handleCollectGit()}
                title={liveBridge ? 'Scan git history' : 'Requires VS Code host or dev_server.py'}
              >
                Refresh Git Telemetry
              </button>
            </div>

            <div className="bd-code-section">
              <div className="bd-code-section__title">Runtime Execution Pulse</div>
              {graph?.telemetrySummary?.runtime ? (
                <div className="bd-muted" style={{ fontSize: 12, marginBottom: 6 }}>
                  Source: <code>{graph.telemetrySummary.runtime.source}</code> ·{' '}
                  {graph.telemetrySummary.runtime.totalCalls} calls ·{' '}
                  {graph.telemetrySummary.runtime.matchedNodes} nodes
                </div>
              ) : (
                <div className="bd-muted" style={{ fontSize: 12, marginBottom: 6 }}>
                  Import a BlockDive trace JSON or Clang <code>-ftime-trace</code> / Chrome trace.
                </div>
              )}
              <button
                type="button"
                className="bd-btn"
                disabled={busy || !liveBridge}
                onClick={() => traceInputRef.current?.click()}
                title={liveBridge ? 'Upload trace JSON' : 'Requires VS Code host or dev_server.py'}
              >
                Import Trace JSON…
              </button>
              <input
                ref={traceInputRef}
                type="file"
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={(e) => void handleLoadTraceFile(e)}
              />
            </div>
          </>
        )}

        {tab === 'pr-diff' && (
          <div className="bd-code-section">
            <div className="bd-code-section__title">Compare Git Refs (PR Snapshot)</div>
            <div className="bd-lenses-form">
              <label className="bd-lenses-field">
                <span>Base ref</span>
                <input type="text" value={baseRef} onChange={(e) => setBaseRef(e.target.value)} />
              </label>
              <label className="bd-lenses-field">
                <span>Head ref</span>
                <input type="text" value={headRef} onChange={(e) => setHeadRef(e.target.value)} />
              </label>
              <button
                type="button"
                className="bd-btn bd-btn--primary"
                disabled={busy || !liveBridge}
                onClick={() => void handleRunPrDiff()}
                title={liveBridge ? 'Diff base vs head git refs' : 'Requires VS Code host or dev_server.py'}
              >
                Generate PR Diff Snapshot
              </button>
            </div>
            {graph?.prDiffMeta && (
              <div className="bd-muted" style={{ marginTop: 8, fontSize: 12 }}>
                Active snapshot: <code>{graph.prDiffMeta.baseRef}</code> →{' '}
                <code>{graph.prDiffMeta.headRef}</code>
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
