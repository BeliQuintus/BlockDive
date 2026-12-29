import { useRef, useState } from 'react';
import {
  hasLiveBridge,
  requestReviewBlueprint,
  requestSaveBlueprint,
  requestVerifyBlueprint,
} from '../bridge/vscodeApi';
import { useFlowStore } from '../store/useFlowStore';
import type { BlockDiveBlueprint, GhostBlockKind } from '../types';
import { reviewBlueprintLocally, verifyBlueprintLocally } from '../utils/blueprintLocal';

function downloadJson(filename: string, data: unknown): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const GHOST_BUTTONS: Array<{ kind: GhostBlockKind; label: string }> = [
  { kind: 'folder', label: '+ Folder' },
  { kind: 'module', label: '+ File' },
  { kind: 'class', label: '+ Class' },
  { kind: 'function', label: '+ Function' },
];

export function DesignModeToolbar() {
  const graph = useFlowStore((s) => s.graph);
  const blueprint = useFlowStore((s) => s.blueprint);
  const selectedNodeId = useFlowStore((s) => s.selectedNodeId);
  const nodeById = useFlowStore((s) => s.nodeById);
  const blueprintDrawerOpen = useFlowStore((s) => s.blueprintDrawerOpen);

  const addGhostBlock = useFlowStore((s) => s.addGhostBlock);
  const updateGhostBlock = useFlowStore((s) => s.updateGhostBlock);
  const deleteGhostBlock = useFlowStore((s) => s.deleteGhostBlock);
  const addGhostPort = useFlowStore((s) => s.addGhostPort);
  const removeGhostPort = useFlowStore((s) => s.removeGhostPort);
  const toggleRemovalMarkNode = useFlowStore((s) => s.toggleRemovalMarkNode);
  const addIntentNote = useFlowStore((s) => s.addIntentNote);
  const setBlueprintSuggestions = useFlowStore((s) => s.setBlueprintSuggestions);
  const toggleAllSuggestions = useFlowStore((s) => s.toggleAllSuggestions);
  const setBlueprintLocked = useFlowStore((s) => s.setBlueprintLocked);
  const setBlueprintVerification = useFlowStore((s) => s.setBlueprintVerification);
  const setBlueprintDrawerOpen = useFlowStore((s) => s.setBlueprintDrawerOpen);
  const setBlueprintDrawerTab = useFlowStore((s) => s.setBlueprintDrawerTab);
  const importBlueprint = useFlowStore((s) => s.importBlueprint);
  const exportBlueprint = useFlowStore((s) => s.exportBlueprint);

  const [portName, setPortName] = useState('');
  const [portType, setPortType] = useState('str');
  const [portDir, setPortDir] = useState<'input' | 'output'>('input');
  const [noteInput, setNoteInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const selectedGhost = selectedNodeId
    ? blueprint.ghostBlocks.find((g) => g.id === selectedNodeId) ?? null
    : null;
  const selectedReal = selectedNodeId ? nodeById[selectedNodeId] ?? null : null;
  const selectedMarkedRemoval = Boolean(
    selectedNodeId && blueprint.removalMarks.nodeIds.includes(selectedNodeId)
  );

  const activeSuggestions = blueprint.suggestions.filter((s) => !s.dismissed);
  const anySuggestionVisible = activeSuggestions.some((s) => s.visible);

  const handleAddPort = () => {
    if (!selectedGhost || !portName.trim()) return;
    addGhostPort(selectedGhost.id, portDir, portName.trim(), portType.trim() || 'any');
    setPortName('');
  };

  const handleAddNote = () => {
    if (!selectedNodeId || !noteInput.trim()) return;
    addIntentNote(selectedNodeId, noteInput.trim());
    setNoteInput('');
  };

  const handleAskAgentReview = async () => {
    if (!graph) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const bp = exportBlueprint();
      if (hasLiveBridge()) {
        const res = await requestReviewBlueprint(bp, graph);
        if (res) {
          setBlueprintSuggestions(res.suggestions);
        }
      } else {
        const localSuggestions = reviewBlueprintLocally(bp, graph);
        setBlueprintSuggestions(localSuggestions);
      }
      setBlueprintDrawerTab('suggestions');
      setBlueprintDrawerOpen(true);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Review failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyPostBuild = async () => {
    if (!graph) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const bp = exportBlueprint();
      if (hasLiveBridge()) {
        const report = await requestVerifyBlueprint(bp);
        if (report) {
          setBlueprintVerification(report);
        }
      } else {
        const report = verifyBlueprintLocally(bp, graph);
        setBlueprintVerification(report);
      }
      setBlueprintDrawerTab('verify');
      setBlueprintDrawerOpen(true);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveBlueprint = async () => {
    const bp = exportBlueprint();
    if (hasLiveBridge()) {
      try {
        await requestSaveBlueprint(bp);
        setStatusMsg('Saved .blockdive.blueprint.json');
      } catch (err) {
        setStatusMsg(err instanceof Error ? err.message : 'Failed to save blueprint.');
      }
    } else {
      downloadJson('.blockdive.blueprint.json', bp);
      setStatusMsg('Downloaded .blockdive.blueprint.json');
    }
  };

  const handleLoadFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as BlockDiveBlueprint;
      importBlueprint(parsed);
      setStatusMsg('Loaded blueprint');
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Invalid blueprint JSON');
    }
  };

  return (
    <div className="bd-design-bar" role="toolbar" aria-label="Design Mode Blueprint Toolbar">
      <div className="bd-design-bar__row">
        <div className="bd-toolbar__group">
          <span className="bd-design-bar__badge">DESIGN MODE</span>
          {GHOST_BUTTONS.map((btn) => (
            <button
              key={btn.kind}
              type="button"
              className="bd-btn bd-btn--ghost-drop"
              data-ghost-drop={btn.kind}
              onClick={() => addGhostBlock(btn.kind)}
              title={`Drop planned ${btn.kind} Ghost Block into current layer`}
            >
              {btn.label}
            </button>
          ))}
        </div>

        <div className="bd-toolbar__group">
          <button
            type="button"
            className="bd-btn bd-btn--accent"
            data-action="ask-agent-review"
            disabled={busy || !graph}
            onClick={() => void handleAskAgentReview()}
            title="Review planned blueprint against current codebase"
          >
            Ask Agent to Review
          </button>

          {activeSuggestions.length > 0 && (
            <button
              type="button"
              className={`bd-btn${anySuggestionVisible ? ' bd-btn--active' : ''}`}
              onClick={() => toggleAllSuggestions(!anySuggestionVisible)}
              title="Toggle visibility of agent review suggestions on canvas"
            >
              {anySuggestionVisible ? 'Hide' : 'Show'} Suggestions ({activeSuggestions.length})
            </button>
          )}

          <button
            type="button"
            className={`bd-btn${blueprint.locked ? ' bd-btn--active' : ''}`}
            aria-pressed={blueprint.locked}
            data-action="lock-blueprint"
            onClick={() => setBlueprintLocked(!blueprint.locked)}
            title="Lock blueprint before building / verifying implementation"
          >
            {blueprint.locked ? '🔒 Blueprint Locked' : 'Lock Blueprint'}
          </button>

          <button
            type="button"
            className="bd-btn"
            data-action="verify-post-build"
            disabled={busy || !graph}
            onClick={() => void handleVerifyPostBuild()}
            title="Re-parse and verify actual code against blueprint"
          >
            Verify Post-Build
          </button>

          <button
            type="button"
            className={`bd-btn${blueprintDrawerOpen ? ' bd-btn--active' : ''}`}
            onClick={() => setBlueprintDrawerOpen(!blueprintDrawerOpen)}
            title="Open Blueprint Review Drawer"
          >
            Blueprint Drawer
          </button>

          <button
            type="button"
            className="bd-btn"
            onClick={() => void handleSaveBlueprint()}
            title="Save .blockdive.blueprint.json"
          >
            Save Blueprint
          </button>

          <button
            type="button"
            className="bd-btn"
            onClick={() => fileInputRef.current?.click()}
            title="Load .blockdive.blueprint.json"
          >
            Load
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={(e) => void handleLoadFile(e)}
          />
        </div>
      </div>

      {/* Selected block editing strip */}
      {(selectedGhost || selectedReal) && (
        <div className="bd-design-bar__row bd-design-bar__row--detail">
          {selectedGhost && (
            <div className="bd-toolbar__group">
              <label className="bd-toolbar__label" htmlFor="bd-ghost-label-input">
                Ghost Label
              </label>
              <input
                id="bd-ghost-label-input"
                type="text"
                className="bd-input"
                value={selectedGhost.label}
                onChange={(e) => updateGhostBlock(selectedGhost.id, { label: e.target.value })}
              />

              <select
                className="bd-select"
                aria-label="Port direction"
                value={portDir}
                onChange={(e) => setPortDir(e.target.value as 'input' | 'output')}
              >
                <option value="input">Input Port</option>
                <option value="output">Output Port</option>
              </select>
              <input
                type="text"
                className="bd-input bd-input--sm"
                placeholder="name"
                aria-label="Port name"
                value={portName}
                onChange={(e) => setPortName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleAddPort();
                }}
              />
              <input
                type="text"
                className="bd-input bd-input--xs"
                placeholder="type"
                aria-label="Port type"
                value={portType}
                onChange={(e) => setPortType(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleAddPort();
                }}
              />
              <button
                type="button"
                className="bd-btn"
                data-action="add-ghost-port"
                onClick={handleAddPort}
              >
                + Port
              </button>

              <button
                type="button"
                className="bd-btn bd-btn--danger"
                onClick={() => deleteGhostBlock(selectedGhost.id)}
              >
                Delete Ghost
              </button>
            </div>
          )}

          {selectedGhost && (selectedGhost.inputs.length > 0 || selectedGhost.outputs.length > 0) && (
            <div className="bd-port-chips">
              {selectedGhost.inputs.map((p, idx) => (
                <span key={`in-${p.name}-${idx}`} className="bd-port-chip bd-port-chip--in">
                  in {p.name}: {p.type}
                  <button
                    type="button"
                    className="bd-port-chip__x"
                    aria-label={`Remove input port ${p.name}`}
                    onClick={() => removeGhostPort(selectedGhost.id, 'input', idx)}
                  >
                    ×
                  </button>
                </span>
              ))}
              {selectedGhost.outputs.map((p, idx) => (
                <span key={`out-${p.name}-${idx}`} className="bd-port-chip bd-port-chip--out">
                  out {p.name}: {p.type}
                  <button
                    type="button"
                    className="bd-port-chip__x"
                    aria-label={`Remove output port ${p.name}`}
                    onClick={() => removeGhostPort(selectedGhost.id, 'output', idx)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          {selectedReal && (
            <button
              type="button"
              className={`bd-btn${selectedMarkedRemoval ? ' bd-btn--danger bd-btn--active' : ''}`}
              data-action="toggle-mark-removal"
              onClick={() => toggleRemovalMarkNode(selectedReal.id)}
            >
              {selectedMarkedRemoval ? 'Unmark Removal' : 'Mark for Removal'}
            </button>
          )}

          <div className="bd-toolbar__group">
            <input
              type="text"
              className="bd-input bd-input--wide"
              placeholder="Add constraint or intent note..."
              aria-label="Intent note"
              value={noteInput}
              onChange={(e) => setNoteInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleAddNote();
              }}
            />
            <button type="button" className="bd-btn" onClick={handleAddNote}>
              + Note
            </button>
          </div>
        </div>
      )}

      {statusMsg && (
        <div className="bd-design-bar__status" role="status">
          {statusMsg}
        </div>
      )}
    </div>
  );
}
