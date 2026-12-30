import { describe, expect, it } from 'vitest';
import { projectLayerGraph } from '../layout/elkLayout';
import { createDefaultNoiseFilters } from '../store/useFlowStore';
import type { FlowGraph, FlowNode } from '../types';
import { createDefaultKindVisibility } from './kindVisibility';

function nodeBase(partial: Partial<FlowNode> & Pick<FlowNode, 'id' | 'kind' | 'label'>): FlowNode {
  return {
    parentId: null,
    subkind: partial.kind === 'logic_step' ? 'call_step' : null,
    qualifiedName: partial.label,
    file: 'mod.py',
    line: 1,
    endLine: 5,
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
      loc: 5,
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

function buildTestGraph(): FlowGraph {
  const stepNode = nodeBase({ id: 'step:1', parentId: 'meth:run', kind: 'logic_step', label: 'call helper', depth: 3 });
  const methRun = nodeBase({ id: 'meth:run', parentId: 'cls:Svc', kind: 'method', label: 'run', depth: 2, children: [stepNode] });
  const clsSvc = nodeBase({ id: 'cls:Svc', parentId: 'mod:app', kind: 'class', label: 'Svc', depth: 1, children: [methRun] });
  const modApp = nodeBase({ id: 'mod:app', parentId: null, kind: 'module', label: 'app.py', depth: 0, children: [clsSvc] });
  const extOut = nodeBase({ id: 'ext:db', parentId: null, kind: 'ext_output', label: 'db.write', depth: 0 });

  return {
    schemaVersion: '1.0',
    language: 'python',
    rootFile: 'app.py',
    analyzedFiles: ['app.py'],
    followImports: false,
    maxDepthConfigured: 0,
    generatedAt: '2026-12-29T00:00:00Z',
    diagnostics: [],
    nodes: [modApp, extOut],
    edges: [
      {
        id: 'e:step_io',
        source: 'step:1',
        target: 'ext:db',
        kind: 'io_sink',
        label: 'write',
        is_feedback: false,
        weight: 1,
        metadata: {},
      },
      {
        id: 'e:meth_io',
        source: 'meth:run',
        target: 'ext:db',
        kind: 'io_sink',
        label: 'save',
        is_feedback: false,
        weight: 1,
        metadata: {},
      },
    ],
    summary: {
      totalFiles: 1,
      totalNodes: 5,
      totalEdges: 2,
      maxDepthObserved: 3,
      feedbackEdgeCount: 0,
      kindCounts: {},
    },
  };
}

describe('Sub-Goal 3: Per-kind node visibility toggles', () => {
  it('toggling STEP off removes logic_step nodes and their incident edges', () => {
    const graph = buildTestGraph();
    const kinds = { ...createDefaultKindVisibility(), STEP: false };
    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      depthHorizon: 4,
      visibleKinds: kinds,
    });
    expect(projected.nodes.some((n) => n.id === 'step:1')).toBe(false);
    expect(projected.edges.some((e) => e.source === 'step:1' || e.target === 'step:1')).toBe(false);
    // Ensure method->ext:db direct edge remains intact while step:1's edge did NOT lift onto meth:run
    const methToDb = projected.edges.filter((e) => e.source === 'meth:run' && e.target === 'ext:db');
    expect(methToDb).toHaveLength(1);
    expect(methToDb[0]?.weight).toBe(1);
  });

  it('toggling CLS off hides class container while keeping method children visible and re-parented to module', () => {
    const graph = buildTestGraph();
    const kinds = { ...createDefaultKindVisibility(), CLS: false };
    const projected = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      depthHorizon: 4,
      visibleKinds: kinds,
    });
    expect(projected.nodes.some((n) => n.id === 'cls:Svc')).toBe(false);
    expect(projected.nodes.some((n) => n.id === 'meth:run')).toBe(true);
    expect(projected.parentByNodeId['meth:run']).toBe('mod:app');
  });
});
