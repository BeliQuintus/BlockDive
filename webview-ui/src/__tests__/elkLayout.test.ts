import { afterEach, describe, expect, it } from 'vitest';
import sampleFixture from '../fixtures/etl_pipeline.flowgraph.json';
import {
  computeElkLayoutAsync,
  isLayoutCancelledError,
  terminateElkWorker,
} from '../layout/elkClient';
import {
  applyNodeOverridesAndSelection,
  computeElkLayout,
  extractLayoutPositionOverrides,
  projectLayerGraph,
} from '../layout/elkLayout';
import { createDefaultNoiseFilters } from '../store/useFlowStore';
import { ROOT_LAYER_KEY, type CustomGroup, type FlowEdge, type FlowGraph, type FlowNode } from '../types';

const fixtureGraph = sampleFixture as unknown as FlowGraph;

function makeNode(
  id: string,
  overrides: Partial<FlowNode> & { kind?: FlowNode['kind'] } = {}
): FlowNode {
  const kind = overrides.kind ?? 'module';
  const base = {
    id,
    parentId: null,
    label: id,
    qualifiedName: id,
    file: `${id}.py`,
    line: 1,
    endLine: 10,
    col: 0,
    depth: 0,
    importance: 1,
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
  };

  if (kind === 'folder') {
    return {
      ...base,
      ...overrides,
      kind: 'folder',
      subkind: (overrides.subkind as 'package' | 'directory') ?? 'directory',
    };
  }
  if (kind === 'logic_step') {
    return {
      ...base,
      ...overrides,
      kind: 'logic_step',
      subkind: (overrides.subkind as 'call_step') ?? 'call_step',
    };
  }
  return {
    ...base,
    ...overrides,
    kind,
    subkind: (overrides.subkind as string | null) ?? null,
  };
}

function makeEdge(
  id: string,
  source: string,
  target: string,
  overrides: Partial<FlowEdge> = {}
): FlowEdge {
  return {
    id,
    source,
    target,
    kind: 'call_flow',
    label: '',
    is_feedback: false,
    weight: 1,
    metadata: {},
    ...overrides,
  };
}

function makeGraph(nodes: FlowNode[], edges: FlowEdge[]): FlowGraph {
  return {
    schemaVersion: '1.0',
    language: 'python',
    rootFile: 'main.py',
    analyzedFiles: ['main.py'],
    followImports: true,
    maxDepthConfigured: 4,
    generatedAt: '2026-01-01T00:00:00Z',
    diagnostics: [],
    nodes,
    edges,
    summary: {
      totalFiles: 1,
      totalNodes: nodes.length,
      totalEdges: edges.length,
      maxDepthObserved: 2,
      feedbackEdgeCount: edges.filter((e) => e.is_feedback).length,
      kindCounts: {},
    },
  };
}

afterEach(() => {
  terminateElkWorker();
});

describe('ELK layout & depth-0 projection', () => {
  it('projects depth-0 nodes and lifts descendant edges cleanly on etl_pipeline fixture', async () => {
    const filters = createDefaultNoiseFilters();
    const projected = projectLayerGraph(fixtureGraph, null, filters);

    expect(projected.nodes.length).toBe(fixtureGraph.nodes.length);
    // Descendant edges connecting ext_input/library -> module -> ext_output should be lifted
    expect(projected.edges.length).toBeGreaterThan(0);

    // Every projected edge endpoint must exist in projected.nodes
    const nodeIds = new Set(projected.nodes.map((n) => n.id));
    for (const edge of projected.edges) {
      expect(nodeIds.has(edge.source)).toBe(true);
      expect(nodeIds.has(edge.target)).toBe(true);
    }

    const layout = await computeElkLayout(projected);
    expect(layout.nodes.length).toBe(projected.nodes.length);
    expect(layout.edges.length).toBe(projected.edges.length);

    for (const node of layout.nodes) {
      expect(Number.isFinite(node.position.x)).toBe(true);
      expect(Number.isFinite(node.position.y)).toBe(true);
    }
  });

  it('applies manual layout overrides on top of ELK layout', async () => {
    const projected = projectLayerGraph(fixtureGraph, null, createDefaultNoiseFilters());
    const firstId = projected.nodes[0]!.id;

    const layout = await computeElkLayout(projected, {
      [firstId]: { x: 999, y: 777, width: 320, height: 100, pinned: true },
    });

    const overridden = layout.nodes.find((n) => n.id === firstId);
    expect(overridden?.position).toEqual({ x: 999, y: 777 });
    expect(overridden?.style?.width).toBe(320);
  });

  it('handles empty graphs without error', async () => {
    const layout = await computeElkLayout({ nodes: [], edges: [] });
    expect(layout).toEqual({ nodes: [], edges: [] });
  });

  it('respects hideStdlib, hideLogging, hideDunders, hideTests, and hiddenNodeIds noise filters', () => {
    const filters = createDefaultNoiseFilters();
    filters.hideStdlib = true;

    const projected = projectLayerGraph(fixtureGraph, null, filters);
    expect(projected.nodes.some((n) => n.kind === 'library' && n.subkind === 'stdlib')).toBe(false);

    const logFilters = createDefaultNoiseFilters();
    logFilters.hideLogging = true;
    const projectedNoLog = projectLayerGraph(fixtureGraph, null, logFilters);
    expect(projectedNoLog.nodes.some((n) => n.kind === 'library' && n.label === 'logging')).toBe(
      false
    );

    const synthetic = makeGraph(
      [
        makeNode('fn:init', { kind: 'method', label: '__init__', file: 'app/service.py' }),
        makeNode('fn:run', { kind: 'method', label: 'run', file: 'app/service.py' }),
        makeNode('mod:test_service', {
          kind: 'module',
          label: 'test_service',
          file: 'tests/test_service.py',
        }),
      ],
      []
    );

    const dunderTestFilters = createDefaultNoiseFilters();
    dunderTestFilters.hideDunders = true;
    dunderTestFilters.hideTests = true;
    const filtered = projectLayerGraph(synthetic, null, dunderTestFilters);
    expect(filtered.nodes.map((n) => n.id)).toEqual(['fn:run']);
  });

  it('preserves ELK auto-position when only size overrides are provided', async () => {
    const projected = projectLayerGraph(fixtureGraph, null, createDefaultNoiseFilters());
    const baseLayout = await computeElkLayout(projected);
    const nonOrigin = baseLayout.nodes.find((n) => n.position.x !== 0 || n.position.y !== 0)!;
    expect(nonOrigin).toBeDefined();

    const resizedLayout = await computeElkLayout(projected, {
      [nonOrigin.id]: { width: 340, height: 110 },
    });
    const resized = resizedLayout.nodes.find((n) => n.id === nonOrigin.id)!;
    expect(resized.style?.width).toBe(340);
    expect(resized.position.x !== 0 || resized.position.y !== 0).toBe(true);
  });

  it('overlays manual positions and selection synchronously via applyNodeOverridesAndSelection', async () => {
    const projected = projectLayerGraph(fixtureGraph, null, createDefaultNoiseFilters());
    const baseLayout = await computeElkLayout(projected);
    const firstId = baseLayout.nodes[0]!.id;

    const updated = applyNodeOverridesAndSelection(
      baseLayout.nodes,
      { [firstId]: { x: 420, y: 310, pinned: true } },
      firstId
    );
    const target = updated.find((n) => n.id === firstId)!;
    expect(target.position).toEqual({ x: 420, y: 310 });
    expect(target.selected).toBe(true);
    expect(updated.filter((n) => n.selected).length).toBe(1);
  });

  it('keeps edges with distinct diffStatus separate during parallel edge merging', () => {
    const modNode = fixtureGraph.nodes.find((n) => n.kind === 'module')!;
    const libNode = fixtureGraph.nodes.find((n) => n.kind === 'library')!;
    const diffGraph: FlowGraph = {
      ...fixtureGraph,
      nodes: [libNode, modNode],
      edges: [
        makeEdge('e-del', libNode.id, modNode.id, {
          kind: 'library_feed',
          label: 'old',
          diffStatus: 'deleted',
        }),
        makeEdge('e-add', libNode.id, modNode.id, {
          kind: 'library_feed',
          label: 'new',
          diffStatus: 'added',
        }),
      ],
    };

    const projected = projectLayerGraph(diffGraph, null, createDefaultNoiseFilters());
    expect(projected.edges.length).toBe(2);
    expect(projected.edges.map((e) => e.diffStatus).sort()).toEqual(['added', 'deleted']);
  });
});

describe('Depth Horizon (depthHorizon > 1)', () => {
  it('includes nested descendants up to depthHorizon, preserves parent-before-child order, and lifts deeper edges', async () => {
    const leafStep = makeNode('step:1', {
      kind: 'logic_step',
      parentId: 'fn:extract',
      depth: 2,
    });
    const fnExtract = makeNode('fn:extract', {
      kind: 'function',
      parentId: 'mod:etl',
      depth: 1,
      children: [leafStep],
    });
    const fnLoad = makeNode('fn:load', {
      kind: 'function',
      parentId: 'mod:etl',
      depth: 1,
    });
    const modEtl = makeNode('mod:etl', {
      kind: 'module',
      depth: 0,
      children: [fnExtract, fnLoad],
    });
    const outSink = makeNode('out:db', { kind: 'ext_output', depth: 0 });

    const graph = makeGraph(
      [modEtl, outSink],
      [
        // Edge from depth-2 leafStep -> depth-1 fnLoad (should lift to fn:extract -> fn:load at depthHorizon=2)
        makeEdge('e1', 'step:1', 'fn:load'),
        // Edge from depth-1 fnLoad -> depth-0 out:db
        makeEdge('e2', 'fn:load', 'out:db', { kind: 'io_sink' }),
      ]
    );

    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      depthHorizon: 2,
    });

    const ids = projected.nodes.map((n) => n.id);
    expect(ids).toEqual(['mod:etl', 'fn:extract', 'fn:load', 'out:db']);
    expect(projected.parentByNodeId).toEqual({
      'fn:extract': 'mod:etl',
      'fn:load': 'mod:etl',
    });
    expect(projected.containerNodeIds).toEqual(['mod:etl']);
    // Deeper edge from step:1 -> fn:load is lifted to fn:extract -> fn:load
    expect(projected.edges.some((e) => e.source === 'fn:extract' && e.target === 'fn:load')).toBe(
      true
    );
    expect(projected.edges.some((e) => e.source === 'fn:load' && e.target === 'out:db')).toBe(true);

    const layout = await computeElkLayout(projected);
    const parentIdx = layout.nodes.findIndex((n) => n.id === 'mod:etl');
    const childIdx = layout.nodes.findIndex((n) => n.id === 'fn:extract');
    expect(parentIdx).toBeLessThan(childIdx);

    const parentRf = layout.nodes[parentIdx]!;
    const childRf = layout.nodes[childIdx]!;
    expect(parentRf.data.isGroupContainer).toBe(true);
    expect(childRf.parentId).toBe('mod:etl');
    expect(typeof parentRf.style?.width).toBe('number');
    expect(typeof parentRf.style?.height).toBe('number');
  });
});

describe('Custom User Layers (customGroups & flattenedFolderIds)', () => {
  it('wraps member nodes in a virtual custom_group, lifts boundary edges, and supports drilling in', async () => {
    const a = makeNode('mod:a');
    const b = makeNode('mod:b');
    const c = makeNode('mod:c');
    const graph = makeGraph(
      [a, b, c],
      [
        makeEdge('e-internal', 'mod:a', 'mod:b'),
        makeEdge('e-out', 'mod:b', 'mod:c'),
      ]
    );

    const customGroups: Record<string, CustomGroup> = {
      'cg:pipeline': {
        id: 'cg:pipeline',
        label: 'Ingestion Stage',
        parentLayerKey: ROOT_LAYER_KEY,
        memberIds: ['mod:a', 'mod:b'],
      },
    };

    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      customGroups,
    });

    expect(projected.nodes.map((n) => n.id)).toEqual(['cg:pipeline', 'mod:c']);
    expect(projected.customGroupIds).toEqual(['cg:pipeline']);
    // Internal edge mod:a -> mod:b suppressed; boundary edge lifted to cg:pipeline -> mod:c
    expect(projected.edges.length).toBe(1);
    expect(projected.edges[0]?.source).toBe('cg:pipeline');
    expect(projected.edges[0]?.target).toBe('mod:c');

    const layout = await computeElkLayout(projected);
    const groupNode = layout.nodes.find((n) => n.id === 'cg:pipeline');
    expect(groupNode?.data.isCustomGroup).toBe(true);
    expect(groupNode?.data.childCount).toBe(2);

    // Drilling into the custom group reveals its members and internal edge
    const drilled = projectLayerGraph(graph, 'cg:pipeline', createDefaultNoiseFilters(), {
      customGroups,
    });
    expect(drilled.nodes.map((n) => n.id)).toEqual(['mod:a', 'mod:b']);
    expect(drilled.edges.length).toBe(1);
    expect(drilled.edges[0]?.source).toBe('mod:a');
    expect(drilled.edges[0]?.target).toBe('mod:b');
  });

  it('pulls contents of flattened folders up into the parent layer', () => {
    const innerMod = makeNode('mod:inner', { parentId: 'dir:sub' });
    const subDir = makeNode('dir:sub', {
      kind: 'folder',
      parentId: 'dir:pkg',
      children: [innerMod],
    });
    const pkgDir = makeNode('dir:pkg', {
      kind: 'folder',
      children: [subDir],
    });
    const otherMod = makeNode('mod:other');

    const graph = makeGraph(
      [pkgDir, otherMod],
      [makeEdge('e1', 'mod:inner', 'mod:other')]
    );

    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      flattenedFolderIds: ['dir:pkg', 'dir:sub'],
    });

    expect(projected.nodes.map((n) => n.id)).toEqual(['mod:inner', 'mod:other']);
    expect(projected.edges.length).toBe(1);
    expect(projected.edges[0]?.source).toBe('mod:inner');
    expect(projected.edges[0]?.target).toBe('mod:other');
  });
});

describe('Block Isolation Mode', () => {
  const chainGraph = makeGraph(
    [
      makeNode('n:src2'),
      makeNode('n:src1'),
      makeNode('n:target'),
      makeNode('n:dst1'),
      makeNode('n:dst2'),
      makeNode('n:unrelated'),
    ],
    [
      makeEdge('e1', 'n:src2', 'n:src1'),
      makeEdge('e2', 'n:src1', 'n:target'),
      makeEdge('e3', 'n:target', 'n:dst1'),
      makeEdge('e4', 'n:dst1', 'n:dst2'),
    ]
  );

  it('tags 1-hop upstream/downstream/target/unrelated roles in dim mode', () => {
    const projected = projectLayerGraph(chainGraph, null, createDefaultNoiseFilters(), {
      isolation: {
        active: true,
        targetNodeId: 'n:target',
        hops: 1,
        mode: 'dim',
      },
    });

    expect(projected.nodes.length).toBe(6);
    expect(projected.nodeIsolationRoles).toEqual({
      'n:src2': 'unrelated',
      'n:src1': 'upstream',
      'n:target': 'target',
      'n:dst1': 'downstream',
      'n:dst2': 'unrelated',
      'n:unrelated': 'unrelated',
    });

    const e1Role = projected.edges.find((e) => e.source === 'n:src2');
    const e2Role = projected.edges.find((e) => e.source === 'n:src1');
    const e3Role = projected.edges.find((e) => e.source === 'n:target');
    expect(projected.edgeIsolationRoles[e1Role!.id]).toBe('unrelated');
    expect(projected.edgeIsolationRoles[e2Role!.id]).toBe('upstream');
    expect(projected.edgeIsolationRoles[e3Role!.id]).toBe('downstream');
  });

  it('computes full-chain reachability (hops: "all") and arranges solo mode left-to-right', async () => {
    const projected = projectLayerGraph(chainGraph, null, createDefaultNoiseFilters(), {
      isolation: {
        active: true,
        targetNodeId: 'n:target',
        hops: 'all',
        mode: 'solo',
      },
    });

    // Unrelated node is filtered out in solo mode
    expect(projected.nodes.map((n) => n.id)).toEqual([
      'n:src2',
      'n:src1',
      'n:target',
      'n:dst1',
      'n:dst2',
    ]);
    expect(projected.edges.length).toBe(4);

    const layout = await computeElkLayout(projected, {}, { edgeType: 'flowEdge' });
    const xById = new Map(layout.nodes.map((n) => [n.id, n.position.x]));

    // Strict left-to-right Inputs -> Selected Block -> Outputs ordering
    expect(xById.get('n:src2')!).toBeLessThan(xById.get('n:src1')!);
    expect(xById.get('n:src1')!).toBeLessThan(xById.get('n:target')!);
    expect(xById.get('n:target')!).toBeLessThan(xById.get('n:dst1')!);
    expect(xById.get('n:dst1')!).toBeLessThan(xById.get('n:dst2')!);

    // Isolation roles propagate into React Flow node/edge data
    expect(layout.nodes.find((n) => n.id === 'n:target')?.data.isolationRole).toBe('target');
    expect(layout.nodes.find((n) => n.id === 'n:src1')?.data.isolationRole).toBe('upstream');
    expect(layout.edges[0]?.type).toBe('flowEdge');
  });
});

describe('Large-Layer Guard & Edge Animation Throttling', () => {
  it('caps layers > 100 items deterministically by importance and returns truncatedCount', () => {
    const nodes: FlowNode[] = [];
    for (let i = 0; i < 125; i++) {
      nodes.push(makeNode(`n:${String(i).padStart(3, '0')}`, { importance: i }));
    }
    const graph = makeGraph(nodes, []);

    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters());
    expect(projected.nodes.length).toBe(100);
    expect(projected.truncatedCount).toBe(25);
    // Highest importance nodes (25..124) should be kept; lowest (0..24) omitted
    expect(projected.nodes.some((n) => n.id === 'n:124')).toBe(true);
    expect(projected.nodes.some((n) => n.id === 'n:000')).toBe(false);

    // Passing Infinity disables truncation
    const expanded = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      maxItems: Number.POSITIVE_INFINITY,
    });
    expect(expanded.nodes.length).toBe(125);
    expect(expanded.truncatedCount).toBe(0);
  });

  it('sets throttleAnimations = true when projected edges >= 50', async () => {
    const nodes = [makeNode('n:hub')];
    const edges: FlowEdge[] = [];
    for (let i = 0; i < 55; i++) {
      const id = `n:leaf-${i}`;
      nodes.push(makeNode(id));
      edges.push(makeEdge(`e:${i}`, 'n:hub', id, { is_feedback: true }));
    }
    const graph = makeGraph(nodes, edges);

    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters());
    expect(projected.edges.length).toBe(55);
    expect(projected.throttleAnimations).toBe(true);

    const layout = await computeElkLayout(projected);
    expect(layout.edges.every((e) => e.data?.throttleAnimations === true)).toBe(true);
    expect(layout.edges.every((e) => e.animated === false)).toBe(true);
  });
});

describe('elkClient async layout & request cancellation', () => {
  it('falls back cleanly to main-thread ELK when Worker is undefined', async () => {
    const projected = projectLayerGraph(fixtureGraph, null, createDefaultNoiseFilters());
    const result = await computeElkLayoutAsync(projected);
    expect(result.nodes.length).toBe(projected.nodes.length);
    expect(result.edges.length).toBe(projected.edges.length);
  });

  it('cancels stale in-flight requests when a newer layout request is issued', async () => {
    // Provide a mock Worker that delays responses so we can verify request-ID cancellation
    const posted: Array<{ id: number; graph: unknown }> = [];
    let activeMockWorker: MockWorker | null = null;

    class MockWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      terminated = false;

      constructor() {
        activeMockWorker = this;
      }

      postMessage(msg: { id: number; graph: unknown }) {
        posted.push(msg);
      }

      terminate() {
        this.terminated = true;
      }
    }

    const originalWorker = globalThis.Worker;
    (globalThis as unknown as { Worker: unknown }).Worker = MockWorker;

    try {
      const projected = projectLayerGraph(fixtureGraph, null, createDefaultNoiseFilters());
      const p1 = computeElkLayoutAsync(projected);
      const p2 = computeElkLayoutAsync(projected);

      await expect(p1).rejects.toSatisfy((err: unknown) => isLayoutCancelledError(err));

      expect(posted.length).toBe(2);
      const secondReq = posted[1]!;

      // Stale response for request 1 should be ignored without throwing
      activeMockWorker!.onmessage?.({
        data: { id: posted[0]!.id, layout: { id: 'root', children: [] } },
      } as MessageEvent);

      // Response for request 2 resolves p2 cleanly
      activeMockWorker!.onmessage?.({
        data: {
          id: secondReq.id,
          layout: {
            id: 'root',
            children: projected.nodes.map((n, idx) => ({
              id: n.id,
              x: idx * 250,
              y: 0,
              width: 220,
              height: 76,
            })),
          },
        },
      } as MessageEvent);

      const res2 = await p2;
      expect(res2.nodes.length).toBe(projected.nodes.length);
      expect(res2.nodes[1]?.position.x).toBe(250);
    } finally {
      terminateElkWorker();
      (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
    }
  });
});

describe('v0.2 Diff Projection (diffFilter, dismissedDiffNodeIds, shared Before/After layout)', () => {
  function makeDiffGraph(): FlowGraph {
    const unchanged = makeNode('fn:keep', {
      kind: 'function',
      diff: {
        status: 'unchanged',
        changedFields: [],
        beforeCode: 'def keep(): pass',
        afterCode: 'def keep(): pass',
        unifiedDiff: '',
      },
    });
    const modified = makeNode('fn:mod', {
      kind: 'function',
      diff: {
        status: 'modified',
        changedFields: ['inputs'],
        beforeCode: 'def mod(a): pass',
        afterCode: 'def mod(a, b): pass',
        unifiedDiff: '-def mod(a):\n+def mod(a, b):',
        isBreakingContract: true,
        isStrictBreakingContract: true,
      },
    });
    const added = makeNode('fn:added', {
      kind: 'function',
      diff: {
        status: 'added',
        changedFields: [],
        beforeCode: '',
        afterCode: 'def added(): pass',
        unifiedDiff: '+def added(): pass',
      },
    });
    const deletedGhost = makeNode('fn:deleted', {
      kind: 'function',
      isGhostDeleted: true,
      diff: {
        status: 'deleted',
        changedFields: [],
        beforeCode: 'def deleted(): pass',
        afterCode: '',
        unifiedDiff: '-def deleted(): pass',
      },
    });

    return makeGraph(
      [unchanged, modified, added, deletedGhost],
      [
        makeEdge('e-keep-mod', 'fn:keep', 'fn:mod', { diffStatus: 'unchanged' }),
        makeEdge('e-mod-del', 'fn:mod', 'fn:deleted', { diffStatus: 'deleted' }),
        makeEdge('e-mod-add', 'fn:mod', 'fn:added', { diffStatus: 'added' }),
      ]
    );
  }

  it('slices diff graphs cleanly for before, after, and all diffFilter modes', () => {
    const graph = makeDiffGraph();
    const filters = createDefaultNoiseFilters();

    const allProj = projectLayerGraph(graph, null, filters, { diffFilter: 'all' });
    expect(allProj.nodes.map((n) => n.id)).toEqual(['fn:keep', 'fn:mod', 'fn:added', 'fn:deleted']);
    expect(allProj.edges.length).toBe(3);

    const beforeProj = projectLayerGraph(graph, null, filters, { diffFilter: 'before' });
    expect(beforeProj.nodes.map((n) => n.id)).toEqual(['fn:keep', 'fn:mod', 'fn:deleted']);
    expect(beforeProj.edges.some((e) => e.diffStatus === 'added')).toBe(false);
    expect(beforeProj.edges.length).toBe(2);

    const afterProj = projectLayerGraph(graph, null, filters, { diffFilter: 'after' });
    expect(afterProj.nodes.map((n) => n.id)).toEqual(['fn:keep', 'fn:mod', 'fn:added']);
    expect(afterProj.edges.some((e) => e.diffStatus === 'deleted')).toBe(false);
    expect(afterProj.edges.length).toBe(2);
  });

  it('excludes dismissed deleted ghost nodes and touching edges while keeping accepted added nodes', () => {
    const graph = makeDiffGraph();
    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      diffFilter: 'all',
      dismissedDiffNodeIds: ['fn:deleted', 'fn:added'],
    });

    // Deleted ghost is removed, accepted added node remains visible
    expect(projected.nodes.map((n) => n.id)).toEqual(['fn:keep', 'fn:mod', 'fn:added']);
    expect(projected.edges.some((e) => e.target === 'fn:deleted')).toBe(false);
    expect(projected.edges.some((e) => e.target === 'fn:added')).toBe(true);
  });

  it('forwards diffChangesOnly and strictContracts into ProjectedLayer and React Flow node/edge data', async () => {
    const graph = makeDiffGraph();
    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      diffChangesOnly: true,
      strictContracts: true,
    });

    expect(projected.diffChangesOnly).toBe(true);
    expect(projected.strictContracts).toBe(true);

    const layout = await computeElkLayout(projected);
    expect(layout.nodes.every((n) => n.data.diffChangesOnly === true)).toBe(true);
    expect(layout.nodes.every((n) => n.data.strictContracts === true)).toBe(true);
    expect(layout.edges.every((e) => e.data?.diffChangesOnly === true)).toBe(true);
    expect(layout.edges.every((e) => e.data?.strictContracts === true)).toBe(true);
  });

  it('aligns matching blocks identically across Before and After projections using shared layout coordinates', async () => {
    const graph = makeDiffGraph();
    const filters = createDefaultNoiseFilters();

    const allProjected = projectLayerGraph(graph, null, filters, { diffFilter: 'all' });
    const allLayout = await computeElkLayout(allProjected);
    const sharedOverrides = extractLayoutPositionOverrides(allLayout.nodes);

    const beforeProjected = projectLayerGraph(graph, null, filters, { diffFilter: 'before' });
    const afterProjected = projectLayerGraph(graph, null, filters, { diffFilter: 'after' });

    const beforeLayout = await computeElkLayout(beforeProjected, sharedOverrides);
    const afterLayout = await computeElkLayout(afterProjected, sharedOverrides);

    const beforeById = new Map(beforeLayout.nodes.map((n) => [n.id, n.position]));
    const afterById = new Map(afterLayout.nodes.map((n) => [n.id, n.position]));

    expect(beforeById.get('fn:keep')).toEqual(afterById.get('fn:keep'));
    expect(beforeById.get('fn:mod')).toEqual(afterById.get('fn:mod'));
    expect(beforeById.has('fn:deleted')).toBe(true);
    expect(afterById.has('fn:deleted')).toBe(false);
    expect(beforeById.has('fn:added')).toBe(false);
    expect(afterById.has('fn:added')).toBe(true);
  });
});
