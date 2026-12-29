import { describe, expect, it } from 'vitest';
import {
  computeDiffToggleOpacity,
  computeNodeDimState,
  computePortOffsets,
  formatInputPortTooltip,
  formatOutputPortTooltip,
  getKindBadge,
  isCustomGroupNode,
  quantizeZoomTier,
  resolveBreakingContract,
} from '../components/FlowBlockNode';
import {
  computeEdgeStrokeWidth,
  formatEdgeLabel,
  resolveEdgeStrokeColor,
  shouldAnimateEdge,
} from '../components/FlowEdge';
import { formatSourceLocation } from '../components/HoverDetailCard';
import type { FlowNode, NodeDiff } from '../types';

function makeNode(overrides: Partial<FlowNode> = {}): FlowNode {
  return {
    id: 'n1',
    parentId: null,
    kind: 'function',
    subkind: null,
    label: 'process_data',
    qualifiedName: 'pkg.mod.process_data',
    file: 'pkg/mod.py',
    line: 10,
    endLine: 25,
    col: 0,
    depth: 1,
    importance: 0.8,
    docstring: 'Processes incoming rows.',
    signature: 'def process_data(rows: list[str], limit: int = 10) -> dict',
    inputs: [],
    outputs: [],
    stateReads: [],
    stateWrites: [],
    calls: [],
    unresolvedCalls: [],
    metrics: {
      loc: 16,
      complexity: 3,
      inDegree: 2,
      outDegree: 1,
      externalInDegree: 1,
      externalOutDegree: 1,
    },
    children: [],
    ...overrides,
  } as FlowNode;
}

describe('FlowBlockNode helpers', () => {
  it('maps every NodeKind, folder subkind, and virtual custom_group to the expected badge', () => {
    expect(getKindBadge(makeNode({ kind: 'folder', subkind: 'package' })).text).toBe('PKG');
    expect(getKindBadge(makeNode({ kind: 'folder', subkind: 'directory' })).text).toBe('DIR');
    expect(getKindBadge(makeNode({ kind: 'module' })).text).toBe('MOD');
    expect(getKindBadge(makeNode({ kind: 'class' })).text).toBe('CLS');
    expect(getKindBadge(makeNode({ kind: 'function' })).text).toBe('FN');
    expect(getKindBadge(makeNode({ kind: 'method' })).text).toBe('MTH');
    expect(getKindBadge(makeNode({ kind: 'logic_step', subkind: 'decision' })).text).toBe('STEP');
    expect(getKindBadge(makeNode({ kind: 'library' })).text).toBe('LIB');
    expect(getKindBadge(makeNode({ kind: 'ext_input' })).text).toBe('IN');
    expect(getKindBadge(makeNode({ kind: 'ext_output' })).text).toBe('OUT');

    const groupBySubkind = makeNode({ kind: 'module', subkind: 'custom_group' });
    expect(isCustomGroupNode(groupBySubkind)).toBe(true);
    expect(getKindBadge(groupBySubkind).text).toBe('GROUP');

    const groupByFlag = makeNode({ kind: 'module', subkind: null });
    expect(isCustomGroupNode(groupByFlag, true)).toBe(true);
    expect(getKindBadge(groupByFlag, true).text).toBe('GROUP');
  });

  it('computes evenly spaced vertical offsets for typed port handles', () => {
    expect(computePortOffsets(0)).toEqual([]);
    expect(computePortOffsets(1)).toEqual([50]);
    const two = computePortOffsets(2);
    expect(two).toEqual([20, 82]);
    const four = computePortOffsets(4);
    expect(four.length).toBe(4);
    expect(four[0]).toBe(20);
    expect(four[3]).toBe(82);
    expect(four[1]! < four[2]!).toBe(true);
  });

  it('formats input and output port tooltips cleanly', () => {
    expect(formatInputPortTooltip({ name: 'rows', type: 'list[str]', default: null })).toBe(
      'rows: list[str]'
    );
    expect(formatInputPortTooltip({ name: 'limit', type: 'int', default: '10' })).toBe(
      'limit: int = 10'
    );
    expect(formatInputPortTooltip({ name: 'ctx', type: '', default: null })).toBe('ctx');

    expect(formatOutputPortTooltip({ name: 'result', type: 'dict', expr: 'build()' })).toBe(
      'result: dict ← build()'
    );
    expect(formatOutputPortTooltip({ name: 'ok', type: 'bool', expr: null })).toBe('ok: bool');
  });

  it('computes hover dimming and isolation dimming/roles accurately', () => {
    // No hover, no isolation
    expect(
      computeNodeDimState({
        nodeId: 'a',
        hoveredNodeId: null,
        isolationActive: false,
        isolationMode: 'dim',
        isolationFocusNodeId: null,
      })
    ).toEqual({
      dimmedByHover: false,
      dimmedByIsolation: false,
      effectiveRole: null,
    });

    // Hovering another node dims unrelated node, but not connected node
    expect(
      computeNodeDimState({
        nodeId: 'a',
        hoveredNodeId: 'b',
        isolationActive: false,
        isolationMode: 'dim',
        isolationFocusNodeId: null,
        connectedNodeIds: ['c'],
      }).dimmedByHover
    ).toBe(true);

    expect(
      computeNodeDimState({
        nodeId: 'a',
        hoveredNodeId: 'b',
        isolationActive: false,
        isolationMode: 'dim',
        isolationFocusNodeId: null,
        connectedNodeIds: ['b', 'c'],
      }).dimmedByHover
    ).toBe(false);

    // Isolation dim mode dims unrelated, preserves target/upstream/downstream
    expect(
      computeNodeDimState({
        nodeId: 'a',
        hoveredNodeId: null,
        isolationActive: true,
        isolationMode: 'dim',
        isolationFocusNodeId: 'target-1',
        isolationRole: 'unrelated',
      })
    ).toEqual({
      dimmedByHover: false,
      dimmedByIsolation: true,
      effectiveRole: 'unrelated',
    });

    expect(
      computeNodeDimState({
        nodeId: 'up-1',
        hoveredNodeId: null,
        isolationActive: true,
        isolationMode: 'dim',
        isolationFocusNodeId: 'target-1',
        isolationRole: 'upstream',
      })
    ).toEqual({
      dimmedByHover: false,
      dimmedByIsolation: false,
      effectiveRole: 'upstream',
    });

    // Isolation solo mode does not dim (unrelated nodes are filtered by layout)
    expect(
      computeNodeDimState({
        nodeId: 'a',
        hoveredNodeId: null,
        isolationActive: true,
        isolationMode: 'solo',
        isolationFocusNodeId: 'target-1',
        isolationRole: 'unrelated',
      }).dimmedByIsolation
    ).toBe(false);
  });
});

describe('FlowEdge helpers', () => {
  it('scales stroke width monotonically with weight and boosts on hover', () => {
    const w1 = computeEdgeStrokeWidth(1, false);
    const w4 = computeEdgeStrokeWidth(4, false);
    const w32 = computeEdgeStrokeWidth(32, false);
    const w1Hover = computeEdgeStrokeWidth(1, true);

    expect(w1).toBe(1.5);
    expect(w4).toBeGreaterThan(w1);
    expect(w32).toBeLessThanOrEqual(4.2);
    expect(w1Hover).toBe(w1 + 1);
  });

  it('formats edge labels with weight multipliers', () => {
    expect(formatEdgeLabel('', 1)).toBeNull();
    expect(formatEdgeLabel('calls', 1)).toBe('calls');
    expect(formatEdgeLabel('calls', 3)).toBe('calls (×3)');
    expect(formatEdgeLabel('', 5)).toBe('×5');
  });

  it('throttles edge animations when throttleAnimations is enabled (50+ edges)', () => {
    // Normal layer: animate everything except deleted
    expect(
      shouldAnimateEdge({
        throttleAnimations: false,
        isHovered: false,
        isSelected: false,
      })
    ).toBe(true);

    expect(
      shouldAnimateEdge({
        throttleAnimations: false,
        isHovered: true,
        isSelected: true,
        diffStatus: 'deleted',
      })
    ).toBe(false);

    // Throttled layer: idle/unrelated edges stop animating
    expect(
      shouldAnimateEdge({
        throttleAnimations: true,
        isHovered: false,
        isSelected: false,
        isolationRole: 'unrelated',
      })
    ).toBe(false);

    // Throttled layer: hovered, selected, or isolated upstream/downstream animate
    expect(
      shouldAnimateEdge({
        throttleAnimations: true,
        isHovered: true,
        isSelected: false,
      })
    ).toBe(true);
    expect(
      shouldAnimateEdge({
        throttleAnimations: true,
        isHovered: false,
        isSelected: true,
      })
    ).toBe(true);
    expect(
      shouldAnimateEdge({
        throttleAnimations: true,
        isHovered: false,
        isSelected: false,
        isolationRole: 'upstream',
      })
    ).toBe(true);
    expect(
      shouldAnimateEdge({
        throttleAnimations: true,
        isHovered: false,
        isSelected: false,
        isolationRole: 'downstream',
      })
    ).toBe(true);
  });

  it('resolves stroke colors for diffStatus, isolation roles, feedback cycles, and edge kinds', () => {
    expect(
      resolveEdgeStrokeColor({
        kind: 'call_flow',
        isFeedback: false,
        diffStatus: 'added',
        isolationActive: false,
      })
    ).toBe('#22c55e');

    expect(
      resolveEdgeStrokeColor({
        kind: 'call_flow',
        isFeedback: false,
        diffStatus: 'deleted',
        isolationActive: false,
      })
    ).toBe('#ef4444');

    expect(
      resolveEdgeStrokeColor({
        kind: 'call_flow',
        isFeedback: false,
        isolationRole: 'upstream',
        isolationActive: true,
      })
    ).toBe('#10b981');

    expect(
      resolveEdgeStrokeColor({
        kind: 'call_flow',
        isFeedback: false,
        isolationRole: 'downstream',
        isolationActive: true,
      })
    ).toBe('#f59e0b');

    expect(
      resolveEdgeStrokeColor({
        kind: 'call_flow',
        isFeedback: true,
        isolationActive: false,
      })
    ).toBe('#a855f7');

    expect(
      resolveEdgeStrokeColor({
        kind: 'library_feed',
        isFeedback: false,
        isolationActive: false,
      })
    ).toBe('#38bdf8');
  });
});

describe('HoverDetailCard helpers', () => {
  it('formats source file:line-endLine locations cleanly', () => {
    expect(formatSourceLocation({ file: 'src/app.py', line: 12, endLine: 40 })).toBe(
      'src/app.py:12-40'
    );
    expect(formatSourceLocation({ file: 'src/app.py', line: 12, endLine: 12 })).toBe(
      'src/app.py:12'
    );
    expect(formatSourceLocation({ file: 'src/app.py', line: 0, endLine: 0 })).toBe('src/app.py');
    expect(formatSourceLocation({ file: '', line: 10, endLine: 20 })).toBeNull();
  });
});

describe('BlockDive v0.2 semantic zoom & diff helpers', () => {
  it('quantizes continuous zoom into far, medium, and close semantic tiers', () => {
    expect(quantizeZoomTier(0.15)).toBe('far');
    expect(quantizeZoomTier(0.449)).toBe('far');
    expect(quantizeZoomTier(0.45)).toBe('medium');
    expect(quantizeZoomTier(0.75)).toBe('medium');
    expect(quantizeZoomTier(0.949)).toBe('medium');
    expect(quantizeZoomTier(0.95)).toBe('close');
    expect(quantizeZoomTier(1.5)).toBe('close');
  });

  it('computes cross-fade opacity in toggle mode for added and deleted items', () => {
    // Non-toggle modes return undefined
    expect(computeDiffToggleOpacity('added', 'overlay', 50)).toBeUndefined();
    expect(computeDiffToggleOpacity('deleted', 'side-by-side', 50)).toBeUndefined();

    // Deleted ghosts fade from 1 (Before, slider=0) to 0 (After, slider=100)
    expect(computeDiffToggleOpacity('deleted', 'toggle', 0)).toBe(1);
    expect(computeDiffToggleOpacity('deleted', 'toggle', 50)).toBe(0.5);
    expect(computeDiffToggleOpacity('deleted', 'toggle', 100)).toBe(0);

    // Added items fade from 0 (Before, slider=0) to 1 (After, slider=100)
    expect(computeDiffToggleOpacity('added', 'toggle', 0)).toBe(0);
    expect(computeDiffToggleOpacity('added', 'toggle', 50)).toBe(0.5);
    expect(computeDiffToggleOpacity('added', 'toggle', 100)).toBe(1);

    // Modified and unchanged items are unaffected
    expect(computeDiffToggleOpacity('modified', 'toggle', 50)).toBeUndefined();
    expect(computeDiffToggleOpacity('unchanged', 'toggle', 50)).toBeUndefined();

    // Out-of-range slider values are clamped
    expect(computeDiffToggleOpacity('added', 'toggle', 150)).toBe(1);
    expect(computeDiffToggleOpacity('deleted', 'toggle', -20)).toBe(1);
  });

  it('resolves breaking-contract badges differently under Smart vs Strict mode', () => {
    const baseDiff: NodeDiff = {
      status: 'modified',
      changedFields: ['inputs'],
      beforeCode: 'def f(a): pass',
      afterCode: 'def f(a, b=1): pass',
      unifiedDiff: '',
      isBreakingContract: false,
      isStrictBreakingContract: true,
      contractChangeKind: 'compatible_extension',
      incomingCallerCount: 3,
    };

    // Smart mode ignores compatible extensions
    expect(resolveBreakingContract(baseDiff, false)).toBe(false);
    // Strict mode flags any signature/contract change
    expect(resolveBreakingContract(baseDiff, true)).toBe(true);

    // Hard breaking change flags in both modes
    const hardBreaking: NodeDiff = {
      ...baseDiff,
      isBreakingContract: true,
      contractChangeKind: 'breaking',
    };
    expect(resolveBreakingContract(hardBreaking, false)).toBe(true);
    expect(resolveBreakingContract(hardBreaking, true)).toBe(true);

    // Undefined diff is never breaking
    expect(resolveBreakingContract(undefined, false)).toBe(false);
    expect(resolveBreakingContract(undefined, true)).toBe(false);
  });
});
