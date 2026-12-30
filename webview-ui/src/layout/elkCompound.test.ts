import { describe, expect, it } from 'vitest';
import etlFixture from '../fixtures/etl_pipeline.flowgraph.json';
import cppFlightFixture from '../fixtures/cpp_flight_controller.flowgraph.json';
import { computeElkLayout, projectLayerGraph } from './elkLayout';
import { createDefaultNoiseFilters, useFlowStore } from '../store/useFlowStore';
import type { FlowGraph } from '../types';

function assertChildrenStrictlyInsideParents(nodes: Awaited<ReturnType<typeof computeElkLayout>>['nodes']) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  let checkedChildren = 0;

  for (const child of nodes) {
    if (!child.parentId) continue;
    const parent = byId.get(child.parentId);
    expect(parent, `Missing parent ${child.parentId} for ${child.id}`).toBeDefined();
    if (!parent) continue;

    const cw = typeof child.style?.width === 'number' ? child.style.width : 220;
    const ch =
      typeof child.style?.height === 'number'
        ? child.style.height
        : typeof child.style?.minHeight === 'number'
          ? child.style.minHeight
          : 76;
    const pw = typeof parent.style?.width === 'number' ? parent.style.width : 0;
    const ph = typeof parent.style?.height === 'number' ? parent.style.height : 0;

    expect(child.position.x).toBeGreaterThanOrEqual(0);
    expect(child.position.y).toBeGreaterThanOrEqual(40);
    expect(child.position.x + cw).toBeLessThanOrEqual(pw);
    expect(child.position.y + ch).toBeLessThanOrEqual(ph);
    expect(child.extent).toBe('parent');
    checkedChildren += 1;
  }

  return checkedChildren;
}

describe('Sub-Goal 1: ELK compound container bounds & clean defaults', () => {
  it('wraps every nested child strictly inside its parent container (etl_pipeline)', async () => {
    const graph = etlFixture as unknown as FlowGraph;
    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      depthHorizon: 2,
    });
    const laidOut = await computeElkLayout(projected);
    const count = assertChildrenStrictlyInsideParents(laidOut.nodes);
    expect(count).toBeGreaterThan(0);
  });

  it('wraps deeply nested C++ folder/module/class/method containers cleanly', async () => {
    const graph = cppFlightFixture as unknown as FlowGraph;
    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      depthHorizon: 4,
    });
    const laidOut = await computeElkLayout(projected);
    const count = assertChildrenStrictlyInsideParents(laidOut.nodes);
    expect(count).toBeGreaterThan(5);
  });

  it('uses clean defaults: Dark theme, Depth 2, and Diagnostics drawer closed when empty', () => {
    const state = useFlowStore.getState();
    expect(state.theme).toBe('dark');
    expect(state.diagnosticsOpen).toBe(false);
    // Reset to fresh root load on empty-diagnostics graph
    const emptyDiagGraph: FlowGraph = {
      ...(etlFixture as unknown as FlowGraph),
      rootFile: '__clean_defaults_test__.py',
      diagnostics: [],
    };
    state.setGraph(emptyDiagGraph);
    expect(useFlowStore.getState().depthHorizon).toBe(2);
    expect(useFlowStore.getState().diagnosticsOpen).toBe(false);
    expect(useFlowStore.getState().visibleKinds.LIB).toBe(false);
    expect(useFlowStore.getState().visibleKinds.STEP).toBe(false);
    expect(useFlowStore.getState().noiseFilters.hideStdlib).toBe(true);
    expect(useFlowStore.getState().noiseFilters.hideThirdParty).toBe(true);
  });

  it('prevents overlapping sibling MOD containers and keeps top-level functions inside MOD', async () => {
    const makeFn = (id: string, parentId: string, label: string) => ({
      id,
      parentId,
      kind: 'function' as const,
      subkind: null,
      label,
      qualifiedName: label,
      file: `${parentId}.py`,
      line: 1,
      endLine: 4,
      col: 0,
      depth: 1,
      importance: 0.5,
      docstring: '',
      signature: '() -> None',
      inputs: [],
      outputs: [],
      stateReads: [],
      stateWrites: [],
      calls: [],
      unresolvedCalls: [],
      metrics: { loc: 4, complexity: 1, inDegree: 0, outDegree: 0, externalInDegree: 0, externalOutDegree: 0 },
      children: [],
    });
    const makeMod = (id: string, label: string, fns: ReturnType<typeof makeFn>[]) => ({
      id,
      parentId: null,
      kind: 'module' as const,
      subkind: null,
      label,
      qualifiedName: label,
      file: label,
      line: 1,
      endLine: 20,
      col: 0,
      depth: 0,
      importance: 0.7,
      docstring: '',
      signature: label,
      inputs: [],
      outputs: [],
      stateReads: [],
      stateWrites: [],
      calls: [],
      unresolvedCalls: [],
      metrics: { loc: 20, complexity: 1, inDegree: 0, outDegree: 0, externalInDegree: 0, externalOutDegree: 0 },
      children: fns,
    });
    const multiModGraph: FlowGraph = {
      schemaVersion: '1.0',
      language: 'python',
      rootFile: '__overlap_guard_test__',
      analyzedFiles: ['m1.py', 'm2.py', 'm3.py'],
      followImports: false,
      maxDepthConfigured: 0,
      generatedAt: '2026-12-30T00:00:00Z',
      diagnostics: [],
      nodes: [
        makeMod('mod:1', 'm1.py', [makeFn('fn:1a', 'mod:1', 'f1a'), makeFn('fn:1b', 'mod:1', 'f1b')]),
        makeMod('mod:2', 'm2.py', [makeFn('fn:2a', 'mod:2', 'f2a')]),
        makeMod('mod:3', 'm3.py', [makeFn('fn:3a', 'mod:3', 'f3a')]),
      ],
      edges: [],
      summary: { totalFiles: 3, totalNodes: 7, totalEdges: 0, maxDepthObserved: 1, feedbackEdgeCount: 0, kindCounts: {} },
    };

    const projected = projectLayerGraph(multiModGraph, null, createDefaultNoiseFilters(), {
      depthHorizon: 2,
    });
    const laidOut = await computeElkLayout(projected);
    assertChildrenStrictlyInsideParents(laidOut.nodes);

    const mods = laidOut.nodes.filter((n) => n.data.flowNode.kind === 'module');
    expect(mods).toHaveLength(3);
    for (let i = 0; i < mods.length; i += 1) {
      for (let j = i + 1; j < mods.length; j += 1) {
        const a = mods[i]!;
        const b = mods[j]!;
        const aw = typeof a.style?.width === 'number' ? a.style.width : 220;
        const ah = typeof a.style?.height === 'number' ? a.style.height : 76;
        const bw = typeof b.style?.width === 'number' ? b.style.width : 220;
        const bh = typeof b.style?.height === 'number' ? b.style.height : 76;
        const overlaps =
          a.position.x < b.position.x + bw &&
          a.position.x + aw > b.position.x &&
          a.position.y < b.position.y + bh &&
          a.position.y + ah > b.position.y;
        expect(overlaps, `Expected ${a.id} and ${b.id} not to overlap`).toBe(false);
      }
    }
  });
});
