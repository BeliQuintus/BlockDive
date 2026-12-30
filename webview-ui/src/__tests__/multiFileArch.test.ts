import { describe, expect, it } from 'vitest';
import { projectLayerGraph } from '../layout/elkLayout';
import { createDefaultNoiseFilters, useFlowStore } from '../store/useFlowStore';
import type { FlowGraph, FlowNode } from '../types';

function mkNode(partial: Partial<FlowNode> & Pick<FlowNode, 'id' | 'kind' | 'label'>): FlowNode {
  return {
    parentId: null,
    subkind: null,
    qualifiedName: partial.label,
    file: partial.label,
    line: 1,
    endLine: 10,
    col: 0,
    depth: 0,
    importance: 0.5,
    docstring: '',
    signature: '',
    inputs: [],
    outputs: [],
    stateReads: [],
    stateWrites: [],
    calls: [],
    unresolvedCalls: [],
    metrics: {
      loc: 10,
      complexity: 1,
      inDegree: 0,
      outDegree: 0,
      externalInDegree: 0,
      externalOutDegree: 0,
    },
    children: [],
    ...partial,
  } as FlowNode;
}

function buildMultiModuleGraph(): FlowGraph {
  const fnA1 = mkNode({ id: 'fn:a1', parentId: 'mod:a', kind: 'function', label: 'a1', depth: 1 });
  const fnA2 = mkNode({ id: 'fn:a2', parentId: 'mod:a', kind: 'function', label: 'a2', depth: 1 });
  const modA = mkNode({ id: 'mod:a', parentId: null, kind: 'module', label: 'a.py', depth: 0, children: [fnA1, fnA2] });

  const fnB1 = mkNode({ id: 'fn:b1', parentId: 'mod:b', kind: 'function', label: 'b1', depth: 1 });
  const fnB2 = mkNode({ id: 'fn:b2', parentId: 'mod:b', kind: 'function', label: 'b2', depth: 1 });
  const modB = mkNode({ id: 'mod:b', parentId: null, kind: 'module', label: 'b.py', depth: 0, children: [fnB1, fnB2] });

  const libOs = mkNode({ id: 'lib:os', parentId: null, kind: 'library', subkind: 'stdlib', label: 'os', depth: 0 });

  return {
    schemaVersion: '1.0',
    language: 'python',
    rootFile: '__multi_file_arch_test__',
    analyzedFiles: ['a.py', 'b.py'],
    followImports: true,
    maxDepthConfigured: 0,
    generatedAt: '2026-12-29T00:00:00Z',
    diagnostics: [],
    nodes: [modA, modB, libOs],
    edges: [
      { id: 'e1', source: 'fn:a1', target: 'fn:b1', kind: 'call_flow', label: 'b1()', is_feedback: false, weight: 1, metadata: {} },
      { id: 'e2', source: 'fn:a1', target: 'fn:b2', kind: 'call_flow', label: 'b2()', is_feedback: false, weight: 1, metadata: {} },
      { id: 'e3', source: 'fn:a2', target: 'fn:b1', kind: 'call_flow', label: 'b1()', is_feedback: false, weight: 1, metadata: {} },
    ],
    summary: {
      totalFiles: 2,
      totalNodes: 7,
      totalEdges: 3,
      maxDepthObserved: 1,
      feedbackEdgeCount: 0,
      kindCounts: { module: 2, function: 4, library: 1 },
    },
  };
}

describe('Sub-Goal 4: Multi-file architecture view & drill-down', () => {
  it('defaults multi-module graphs to File-Map layer with Hide Libraries ON and aggregates calls', () => {
    const graph = buildMultiModuleGraph();
    useFlowStore.getState().setGraph(graph);

    const state = useFlowStore.getState();
    expect(state.depthHorizon).toBe(1);
    expect(state.noiseFilters.hideStdlib).toBe(true);
    expect(state.noiseFilters.hideThirdParty).toBe(true);

    const projected = projectLayerGraph(graph, null, state.noiseFilters, {
      depthHorizon: state.depthHorizon,
    });
    expect(projected.nodes.map((n) => n.id)).toEqual(['mod:a', 'mod:b']);
    expect(projected.edges).toHaveLength(1);
    expect(projected.edges[0]?.source).toBe('mod:a');
    expect(projected.edges[0]?.target).toBe('mod:b');
    expect(projected.edges[0]?.weight).toBe(3);
    expect(projected.edges[0]?.label).toBe('3 calls');
  });

  it('drills into a module showing internals and returns cleanly to multi-file map', () => {
    const graph = buildMultiModuleGraph();
    useFlowStore.getState().setGraph(graph);
    useFlowStore.getState().drillInto('mod:a');

    const drilledState = useFlowStore.getState();
    expect(drilledState.activeLayerId).toBe('mod:a');
    expect(drilledState.layerPath).toEqual(['mod:a']);
    expect(drilledState.depthHorizon).toBeGreaterThanOrEqual(2);

    const drilledProj = projectLayerGraph(graph, drilledState.activeLayerId, createDefaultNoiseFilters(), {
      depthHorizon: drilledState.depthHorizon,
    });
    expect(drilledProj.nodes.map((n) => n.id).sort()).toEqual(['fn:a1', 'fn:a2']);

    useFlowStore.getState().navigateToRoot();
    expect(useFlowStore.getState().activeLayerId).toBeNull();
    expect(useFlowStore.getState().layerPath).toEqual([]);
  });
});
