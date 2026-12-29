import { describe, expect, it } from 'vitest';
import sampleFixture from '../fixtures/etl_pipeline.flowgraph.json';
import {
  isFolderNode,
  isLogicStepNode,
  type FlowGraph,
  type FolderFlowNode,
  type LogicStepFlowNode,
} from '../types';

describe('FlowGraph TypeScript types', () => {
  it('loads the real tests/fixtures/etl_pipeline.py FlowGraph JSON cleanly', () => {
    const graph = sampleFixture as unknown as FlowGraph;

    expect(graph.schemaVersion).toBe('1.0');
    expect(graph.language).toBe('python');
    expect(graph.nodes.length).toBeGreaterThan(0);
    expect(graph.edges.length).toBeGreaterThan(0);
    expect(graph.summary.totalNodes).toBeGreaterThan(0);

    const modNode = graph.nodes.find((n) => n.kind === 'module');
    expect(modNode).toBeDefined();
    expect(typeof modNode?.metrics.externalInDegree).toBe('number');
    expect(typeof modNode?.metrics.externalOutDegree).toBe('number');
    expect(Array.isArray(modNode?.unresolvedCalls)).toBe(true);
    expect(Array.isArray(modNode?.inputs)).toBe(true);
    expect(Array.isArray(modNode?.outputs)).toBe(true);
  });

  it('supports folder nodes, logic_step subkinds, typed ports, and optional v0.2 diff fields', () => {
    const stepNode: LogicStepFlowNode = {
      id: 'step:fn:pkg/mod.py:run:decision:1',
      parentId: 'folder:pkg',
      kind: 'logic_step',
      subkind: 'decision',
      label: 'if valid',
      qualifiedName: 'pkg.mod.run.if_valid',
      file: 'pkg/mod.py',
      line: 10,
      endLine: 14,
      col: 4,
      depth: 1,
      importance: 0.5,
      docstring: '',
      signature: '',
      inputs: [{ name: 'x', type: 'int', default: '0' }],
      outputs: [{ name: 'result', type: 'bool', expr: 'x > 0' }],
      stateReads: [],
      stateWrites: [],
      calls: ['helper'],
      unresolvedCalls: ['callback()'],
      metrics: {
        loc: 5,
        complexity: 2,
        inDegree: 1,
        outDegree: 1,
        externalInDegree: 0,
        externalOutDegree: 0,
      },
      children: [],
    };

    const folderNode: FolderFlowNode = {
      id: 'folder:pkg',
      parentId: null,
      kind: 'folder',
      subkind: 'package',
      label: 'pkg',
      qualifiedName: 'pkg',
      file: 'pkg/__init__.py',
      line: 1,
      endLine: 1,
      col: 0,
      depth: 0,
      importance: 0.8,
      docstring: '',
      signature: '',
      inputs: [],
      outputs: [],
      stateReads: [],
      stateWrites: [],
      calls: [],
      unresolvedCalls: ['callback()'],
      metrics: {
        loc: 20,
        complexity: 3,
        inDegree: 1,
        outDegree: 2,
        externalInDegree: 1,
        externalOutDegree: 2,
      },
      children: [stepNode],
      isGhostDeleted: false,
      originalBeforeId: 'folder:pkg',
      diff: {
        status: 'modified',
        changedFields: ['inputs'],
        hasChildChanges: true,
        beforeCode: 'def run(x: int): ...',
        afterCode: 'def run(x: int, y: str): ...',
        unifiedDiff: '@@ -1 +1 @@',
        brokenInCount: 1,
        brokenOutCount: 0,
        isBreakingContract: true,
        isStrictBreakingContract: true,
        contractChangeKind: 'breaking',
        incomingCallerCount: 2,
        restorePatch: null,
        revertPatch: {
          action: 'replace',
          targetFile: 'pkg/mod.py',
          startLine: 1,
          endLine: 5,
          text: 'def run(x: int): pass',
        },
        removePatch: null,
      },
    };

    const diffGraph: FlowGraph = {
      schemaVersion: '1.0',
      language: 'python',
      rootFile: 'pkg',
      analyzedFiles: ['pkg/__init__.py', 'pkg/mod.py'],
      followImports: true,
      maxDepthConfigured: 0,
      generatedAt: '2026-12-29T12:00:00Z',
      diagnostics: [],
      diffMode: 'snapshot',
      strictContracts: true,
      diffSummary: {
        addedNodes: 0,
        modifiedNodes: 1,
        deletedNodes: 0,
        unchangedNodes: 1,
        addedEdges: 0,
        deletedEdges: 0,
        breakingContractCount: 1,
        strictBreakingContractCount: 1,
        hasChanges: true,
      },
      nodes: [folderNode],
      edges: [
        {
          id: 'e1',
          source: 'folder:pkg',
          target: 'step:fn:pkg/mod.py:run:decision:1',
          kind: 'control_flow',
          label: 'enter',
          is_feedback: false,
          weight: 1,
          metadata: {},
          diffStatus: 'unchanged',
        },
      ],
      summary: {
        totalFiles: 2,
        totalNodes: 2,
        totalEdges: 1,
        maxDepthObserved: 1,
        feedbackEdgeCount: 0,
        kindCounts: { folder: 1, logic_step: 1 },
      },
    };

    expect(isFolderNode(folderNode)).toBe(true);
    expect(isLogicStepNode(stepNode)).toBe(true);
    expect(diffGraph.diffSummary?.breakingContractCount).toBe(1);
    expect(folderNode.diff?.revertPatch?.action).toBe('replace');
  });
});
