import { describe, expect, it } from 'vitest';
import {
  collapseBreadcrumbs,
  type BreadcrumbSegment,
} from '../components/BreadcrumbBar';
import { parseUnifiedDiffLines } from '../components/CodePreviewDrawer';
import { collectActiveBreakingContracts } from '../components/DiffToolbarBanner';
import { searchFlowNodes } from '../components/QuickSearchModal';
import {
  parseBlockDiveLayout,
  serializeBlockDiveLayout,
} from '../utils/exportGraph';
import type { BlockDiveLayoutFile, FlowNode } from '../types';

function makeNode(overrides: Partial<FlowNode> & { id: string; label: string }): FlowNode {
  return {
    id: overrides.id,
    parentId: overrides.parentId ?? null,
    kind: (overrides.kind as 'function') ?? 'function',
    subkind: null,
    label: overrides.label,
    qualifiedName: overrides.qualifiedName ?? overrides.label,
    file: overrides.file ?? 'app/pipeline.py',
    line: overrides.line ?? 1,
    endLine: overrides.endLine ?? 10,
    col: overrides.col ?? 0,
    depth: overrides.depth ?? 1,
    importance: overrides.importance ?? 0.5,
    docstring: overrides.docstring ?? '',
    signature: overrides.signature ?? `def ${overrides.label}()`,
    inputs: overrides.inputs ?? [],
    outputs: overrides.outputs ?? [],
    stateReads: overrides.stateReads ?? [],
    stateWrites: overrides.stateWrites ?? [],
    calls: overrides.calls ?? [],
    unresolvedCalls: overrides.unresolvedCalls ?? [],
    metrics: overrides.metrics ?? {
      loc: 10,
      complexity: 1,
      inDegree: 0,
      outDegree: 0,
      externalInDegree: 0,
      externalOutDegree: 0,
    },
    children: overrides.children ?? [],
    ...(overrides.diff ? { diff: overrides.diff } : {}),
  };
}

describe('BreadcrumbBar collapseBreadcrumbs', () => {
  it('does not collapse when depth <= 4 (<= 5 segments including Root)', () => {
    const segments: BreadcrumbSegment[] = [
      { id: null, label: 'Root' },
      { id: 'pkg', label: 'pkg' },
      { id: 'mod', label: 'pipeline.py' },
      { id: 'cls', label: 'Runner' },
      { id: 'mth', label: 'execute' },
    ];
    const result = collapseBreadcrumbs(segments, 5);
    expect(result.isCollapsed).toBe(false);
    expect(result.leading).toHaveLength(5);
    expect(result.hidden).toHaveLength(0);
    expect(result.trailing).toHaveLength(0);
  });

  it('collapses middle segments when depth > 4', () => {
    const segments: BreadcrumbSegment[] = [
      { id: null, label: 'Root' },
      { id: 'a', label: 'src' },
      { id: 'b', label: 'etl' },
      { id: 'c', label: 'pipeline.py' },
      { id: 'd', label: 'Runner' },
      { id: 'e', label: 'execute' },
    ];
    const result = collapseBreadcrumbs(segments, 5);
    expect(result.isCollapsed).toBe(true);
    expect(result.leading.map((s) => s.label)).toEqual(['Root']);
    expect(result.hidden.map((s) => s.label)).toEqual(['src', 'etl']);
    expect(result.trailing.map((s) => s.label)).toEqual(['pipeline.py', 'Runner', 'execute']);
  });
});

describe('QuickSearchModal searchFlowNodes', () => {
  const nodeById: Record<string, FlowNode> = {
    n1: makeNode({
      id: 'n1',
      label: 'load',
      qualifiedName: 'etl.loader.load',
      file: 'etl/loader.py',
      importance: 0.9,
    }),
    n2: makeNode({
      id: 'n2',
      label: 'load_config',
      qualifiedName: 'etl.config.load_config',
      file: 'etl/config.py',
      importance: 0.6,
    }),
    n3: makeNode({
      id: 'n3',
      label: 'transform_records',
      qualifiedName: 'etl.loader.transform_records',
      file: 'etl/transform.py',
      importance: 0.8,
    }),
    n4: makeNode({
      id: 'n4',
      label: 'Pipeline',
      kind: 'class',
      qualifiedName: 'etl.runner.Pipeline',
      file: 'etl/runner.py',
      importance: 0.7,
    }),
  };

  it('ranks exact label match above prefix match and qualifiedName match', () => {
    const results = searchFlowNodes(nodeById, 'load');
    expect(results.map((r) => r.node.id)).toEqual(['n1', 'n2', 'n3']);
    expect(results[0]?.matchedField).toBe('label');
    expect(results[2]?.matchedField).toBe('qualifiedName');
  });

  it('matches by kind and file path', () => {
    const byKind = searchFlowNodes(nodeById, 'class');
    expect(byKind.map((r) => r.node.id)).toEqual(['n4']);
    expect(byKind[0]?.matchedField).toBe('kind');

    const byFile = searchFlowNodes(nodeById, 'runner.py');
    expect(byFile.map((r) => r.node.id)).toEqual(['n4']);
    expect(byFile[0]?.matchedField).toBe('file');
  });

  it('returns importance-sorted nodes when query is empty', () => {
    const results = searchFlowNodes(nodeById, '   ');
    expect(results.map((r) => r.node.id)).toEqual(['n1', 'n3', 'n4', 'n2']);
  });
});

describe('exportGraph .blockdive.json helpers', () => {
  it('round-trips a valid BlockDiveLayoutFile including customGroups and flattenedFolderIds', () => {
    const layout: BlockDiveLayoutFile = {
      version: '1.0',
      layers: {
        __root__: {
          'mod:app': { x: 120, y: 80, pinned: true },
        },
      },
      customGroups: {
        'custom-group:__root__:1': {
          id: 'custom-group:__root__:1',
          label: 'Core ETL',
          parentLayerKey: '__root__',
          memberIds: ['mod:app', 'mod:db'],
        },
      },
      flattenedFolderIds: ['folder:utils'],
    };

    const json = serializeBlockDiveLayout(layout);
    const parsed = parseBlockDiveLayout(json);
    expect(parsed).toEqual(layout);
  });

  it('rejects invalid JSON, wrong version, or missing layers', () => {
    expect(() => parseBlockDiveLayout('{not json')).toThrow(/Invalid JSON/i);
    expect(() => parseBlockDiveLayout(JSON.stringify({ version: '2.0', layers: {} }))).toThrow(
      /Unsupported .blockdive.json version/i
    );
    expect(() => parseBlockDiveLayout(JSON.stringify({ version: '1.0', layers: null }))).toThrow(
      /"layers" must be an object/i
    );
  });
});

describe('DiffToolbarBanner collectActiveBreakingContracts', () => {
  const nodeById: Record<string, FlowNode> = {
    strictOnly: makeNode({
      id: 'strictOnly',
      label: 'extend_params',
      qualifiedName: 'pid.extend_params',
      diff: {
        status: 'modified',
        changedFields: ['inputs'],
        beforeCode: '',
        afterCode: '',
        unifiedDiff: '',
        isBreakingContract: false,
        isStrictBreakingContract: true,
        contractChangeKind: 'compatible_extension',
        incomingCallerCount: 2,
      },
    }),
    breaking: makeNode({
      id: 'breaking',
      label: 'compute',
      qualifiedName: 'pid.PIDController.compute',
      diff: {
        status: 'modified',
        changedFields: ['inputs', 'outputs'],
        beforeCode: '',
        afterCode: '',
        unifiedDiff: '',
        isBreakingContract: true,
        isStrictBreakingContract: true,
        contractChangeKind: 'breaking',
        incomingCallerCount: 5,
      },
    }),
    deletedBreaking: makeNode({
      id: 'deletedBreaking',
      label: 'reset_integral',
      qualifiedName: 'pid.PIDController.reset_integral',
      diff: {
        status: 'deleted',
        changedFields: ['deleted'],
        beforeCode: '',
        afterCode: '',
        unifiedDiff: '',
        isBreakingContract: true,
        isStrictBreakingContract: true,
        contractChangeKind: 'breaking',
        incomingCallerCount: 1,
      },
    }),
  };

  it('counts smart vs strict breaking contracts and respects dismissedDiffNodeIds', () => {
    const smart = collectActiveBreakingContracts(nodeById, false, []);
    expect(smart.map((e) => e.nodeId)).toEqual(['breaking', 'deletedBreaking']);

    const strict = collectActiveBreakingContracts(nodeById, true, []);
    expect(strict.map((e) => e.nodeId)).toEqual(['breaking', 'strictOnly', 'deletedBreaking']);

    const afterDismiss = collectActiveBreakingContracts(nodeById, true, ['deletedBreaking']);
    expect(afterDismiss.map((e) => e.nodeId)).toEqual(['breaking', 'strictOnly']);
  });
});

describe('CodePreviewDrawer parseUnifiedDiffLines', () => {
  it('classifies headers, hunks, additions, deletions, and context lines', () => {
    const sample = [
      '--- before/pid.py',
      '+++ after/pid.py',
      '@@ -10,3 +10,3 @@ def compute(self, error):',
      ' def compute(self, error):',
      '-    return self.kp * error',
      '+    return self.kp * error + self.ki',
    ].join('\n');

    const lines = parseUnifiedDiffLines(sample);
    expect(lines.map((l) => l.kind)).toEqual([
      'header',
      'header',
      'hunk',
      'context',
      'del',
      'add',
    ]);
    expect(lines[4]?.text).toBe('-    return self.kp * error');
    expect(lines[5]?.text).toBe('+    return self.kp * error + self.ki');
  });

  it('returns empty array for empty diff', () => {
    expect(parseUnifiedDiffLines('')).toEqual([]);
  });
});

describe('Zustand selector stability (VS Code black-screen regression)', () => {
  it('keeps DiagnosticsDrawer selector reference-stable when graph is null', async () => {
    const { useFlowStore } = await import('../store/useFlowStore');
    const prev = useFlowStore.getState().graph;
    useFlowStore.setState({ graph: null });
    try {
      const a = useFlowStore.getState().graph?.diagnostics;
      const b = useFlowStore.getState().graph?.diagnostics;
      expect(a).toBeUndefined();
      expect(Object.is(a, b)).toBe(true);
    } finally {
      useFlowStore.setState({ graph: prev });
    }
  });
});
