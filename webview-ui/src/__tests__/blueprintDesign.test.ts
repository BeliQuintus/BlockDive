import { beforeEach, describe, expect, it } from 'vitest';
import sampleFixture from '../fixtures/etl_pipeline.flowgraph.json';
import { projectLayerGraph } from '../layout/elkLayout';
import { createDefaultNoiseFilters, useFlowStore } from '../store/useFlowStore';
import { createEmptyBlueprint, type FlowGraph } from '../types';
import { reviewBlueprintLocally, verifyBlueprintLocally } from '../utils/blueprintLocal';

const sampleGraph = sampleFixture as unknown as FlowGraph;

describe('BlockDive v0.3 Design Mode & Blueprints', () => {
  beforeEach(() => {
    useFlowStore.setState({
      graph: null,
      nodeById: {},
      layerPath: [],
      activeLayerId: null,
      selectedNodeId: null,
      designMode: false,
      blueprint: createEmptyBlueprint(),
      blueprintVerification: null,
      blueprintDrawerOpen: false,
      blueprintDrawerTab: 'suggestions',
      undoStack: [],
      redoStack: [],
    });
    useFlowStore.getState().setGraph(sampleGraph);
  });

  it('supports ghost blocks, custom ports, planned edges, removal marks, intent notes, lock, and undo/redo', () => {
    const store = useFlowStore.getState();
    store.toggleDesignMode();
    expect(useFlowStore.getState().designMode).toBe(true);

    // Drop ghost inside a nested module layer
    const modNode = sampleGraph.nodes.find((n) => n.kind === 'module')!;
    store.drillInto(modNode.id);
    const gid = useFlowStore.getState().addGhostBlock('function', 'fetch_metrics');
    expect(useFlowStore.getState().blueprint.ghostBlocks).toHaveLength(1);
    expect(useFlowStore.getState().blueprint.ghostBlocks[0]?.parentId).toBe(modNode.id);

    // Custom typed ports
    useFlowStore.getState().addGhostPort(gid, 'input', 'user_id', 'int');
    useFlowStore.getState().addGhostPort(gid, 'output', 'return', 'dict');
    expect(useFlowStore.getState().blueprint.ghostBlocks[0]?.inputs).toHaveLength(1);
    expect(useFlowStore.getState().blueprint.ghostBlocks[0]?.outputs).toHaveLength(1);

    // Add second ghost and connect via planned edge
    const gid2 = useFlowStore.getState().addGhostBlock('class', 'MetricsCache');
    const peId = useFlowStore.getState().addPlannedEdge(gid, gid2, 'cache lookup');
    expect(peId).not.toBeNull();
    expect(useFlowStore.getState().blueprint.plannedEdges).toHaveLength(1);

    // Removal mark + intent note
    const realTarget = modNode.children[0]!;
    useFlowStore.getState().toggleRemovalMarkNode(realTarget.id);
    useFlowStore.getState().addIntentNote(realTarget.id, 'Retire after v0.4');
    expect(useFlowStore.getState().blueprint.removalMarks.nodeIds).toContain(realTarget.id);
    expect(useFlowStore.getState().blueprint.intentNotes[realTarget.id]).toEqual([
      'Retire after v0.4',
    ]);

    // Undo / redo reverses intent note
    useFlowStore.getState().undo();
    expect(useFlowStore.getState().blueprint.intentNotes[realTarget.id]).toBeUndefined();
    useFlowStore.getState().redo();
    expect(useFlowStore.getState().blueprint.intentNotes[realTarget.id]).toEqual([
      'Retire after v0.4',
    ]);

    // Lock, export, clear, and import
    useFlowStore.getState().setBlueprintLocked(true);
    const exported = useFlowStore.getState().exportBlueprint();
    expect(exported.locked).toBe(true);
    useFlowStore.getState().clearBlueprint();
    expect(useFlowStore.getState().blueprint.ghostBlocks).toHaveLength(0);
    useFlowStore.getState().importBlueprint(exported);
    expect(useFlowStore.getState().blueprint.ghostBlocks).toHaveLength(2);
    expect(useFlowStore.getState().blueprint.locked).toBe(true);
  });

  it('projects ghost blocks, planned edges, removal marks, and active suggestions into layer view', () => {
    const modNode = sampleGraph.nodes.find((n) => n.kind === 'module')!;
    const realChild = modNode.children[0]!;
    const bp = createEmptyBlueprint();
    bp.ghostBlocks = [
      {
        id: 'ghost:fn:new_step',
        parentId: modNode.id,
        kind: 'function',
        label: 'new_step',
        qualifiedName: 'new_step',
        inputs: [{ name: 'x', type: 'str', default: null }],
        outputs: [{ name: 'return', type: 'int', expr: null }],
        notes: [],
      },
    ];
    bp.plannedEdges = [
      {
        id: 'pedge:test',
        source: 'ghost:fn:new_step',
        target: realChild.id,
        kind: 'call_flow',
        label: 'feeds',
      },
    ];
    bp.removalMarks = { nodeIds: [realChild.id], edgeIds: [] };
    bp.intentNotes = { [realChild.id]: ['Refactor planned'] };
    bp.suggestions = [
      {
        id: 'sug:1',
        category: 'architecture_note',
        severity: 'warning',
        title: 'Check edge cases',
        message: 'Add fallback.',
        targetNodeIds: ['ghost:fn:new_step'],
        relatedNodeIds: [],
        visible: true,
        dismissed: false,
      },
    ];

    const projected = projectLayerGraph(sampleGraph, modNode.id, createDefaultNoiseFilters(), {
      blueprint: bp,
    });
    expect(projected.plannedGhostIds).toContain('ghost:fn:new_step');
    expect(projected.plannedEdgeIds).toContain('pedge:test');
    expect(projected.markedRemovalNodeIds).toContain(realChild.id);
    expect(projected.intentNotesByNodeId?.[realChild.id]).toEqual(['Refactor planned']);
    expect(projected.suggestionsByNodeId?.['ghost:fn:new_step']).toHaveLength(1);
  });

  it('runs local blueprint review and post-build verification cleanly', () => {
    const bp = createEmptyBlueprint();
    bp.ghostBlocks = [
      {
        id: 'ghost:fn:a',
        parentId: null,
        kind: 'function',
        label: 'fetch_records',
        qualifiedName: 'fetch_records',
        inputs: [],
        outputs: [{ name: 'return', type: 'str', expr: NoneVal() }],
        notes: [],
      },
      {
        id: 'ghost:fn:b',
        parentId: null,
        kind: 'function',
        label: 'save_summary',
        qualifiedName: 'save_summary',
        inputs: [{ name: 'count', type: 'int', default: null }],
        outputs: [],
        notes: [],
      },
    ];
    bp.plannedEdges = [
      {
        id: 'pe:1',
        source: 'ghost:fn:a',
        target: 'ghost:fn:b',
        kind: 'call_flow',
        label: 'bad type',
      },
    ];

    const suggestions = reviewBlueprintLocally(bp, sampleGraph);
    expect(suggestions.some((s) => s.category === 'type_mismatch')).toBe(true);
    expect(suggestions.some((s) => s.category === 'missing_error_path')).toBe(true);
    expect(suggestions.some((s) => s.category === 'missing_cache_path')).toBe(true);

    const report = verifyBlueprintLocally(bp, sampleGraph);
    expect(report.summary.passed).toBe(false);
    expect(report.summary.missingBlocks).toBe(2);
    expect(report.summary.missingEdges).toBe(1);
  });
});

function NoneVal(): null {
  return null;
}
