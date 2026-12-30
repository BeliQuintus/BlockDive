import { describe, expect, it } from 'vitest';
import { computeElkLayout } from './elkLayout';
import type { FlowNode } from '../types';

function makeNode(id: string, label: string): FlowNode {
  return {
    id,
    parentId: null,
    kind: 'function',
    subkind: null,
    label,
    qualifiedName: label,
    file: 'demo.py',
    line: 1,
    endLine: 5,
    col: 0,
    depth: 0,
    importance: 0.5,
    docstring: '',
    signature: '() -> None',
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
  };
}

const simpleProjected = {
  nodes: [makeNode('A', 'Node A'), makeNode('B', 'Node B')],
  edges: [
    {
      id: 'e1',
      source: 'A',
      target: 'B',
      kind: 'call_flow' as const,
      label: 'calls',
      is_feedback: false,
      weight: 1,
      metadata: {},
    },
  ],
};

function distance(
  a: { x: number; y: number },
  b: { x: number; y: number }
): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

describe('Sub-Goal 2: Layout display modes and spacing multiplier', () => {
  it('lays out DOWN with increasing Y along A -> B', async () => {
    const res = await computeElkLayout(simpleProjected, {}, { layoutDirection: 'DOWN', layoutSpacing: 1.0 });
    const a = res.nodes.find((n) => n.id === 'A')!;
    const b = res.nodes.find((n) => n.id === 'B')!;
    expect(b.position.y).toBeGreaterThan(a.position.y);
  });

  it('lays out UP with decreasing Y along A -> B', async () => {
    const res = await computeElkLayout(simpleProjected, {}, { layoutDirection: 'UP', layoutSpacing: 1.0 });
    const a = res.nodes.find((n) => n.id === 'A')!;
    const b = res.nodes.find((n) => n.id === 'B')!;
    expect(b.position.y).toBeLessThan(a.position.y);
  });

  it('scales Euclidean distance with layoutSpacing in layered RIGHT mode', async () => {
    const compact = await computeElkLayout(simpleProjected, {}, { layoutDirection: 'RIGHT', layoutSpacing: 0.5 });
    const spread = await computeElkLayout(simpleProjected, {}, { layoutDirection: 'RIGHT', layoutSpacing: 2.0 });
    const distCompact = distance(
      compact.nodes.find((n) => n.id === 'A')!.position,
      compact.nodes.find((n) => n.id === 'B')!.position
    );
    const distSpread = distance(
      spread.nodes.find((n) => n.id === 'A')!.position,
      spread.nodes.find((n) => n.id === 'B')!.position
    );
    expect(distSpread).toBeGreaterThan(distCompact);
  });

  it('scales Euclidean distance with layoutSpacing in FORCE (stress) mode', async () => {
    const compact = await computeElkLayout(simpleProjected, {}, { layoutDirection: 'FORCE', layoutSpacing: 0.5 });
    const spread = await computeElkLayout(simpleProjected, {}, { layoutDirection: 'FORCE', layoutSpacing: 2.0 });
    const distCompact = distance(
      compact.nodes.find((n) => n.id === 'A')!.position,
      compact.nodes.find((n) => n.id === 'B')!.position
    );
    const distSpread = distance(
      spread.nodes.find((n) => n.id === 'A')!.position,
      spread.nodes.find((n) => n.id === 'B')!.position
    );
    expect(distSpread).toBeGreaterThan(distCompact);
  });

  it('orders IN -> ModA -> ModB -> OUT strictly left-to-right in RIGHT mode', async () => {
    const inNode: FlowNode = { ...makeNode('IN', 'env.read'), kind: 'ext_input' };
    const modA: FlowNode = { ...makeNode('ModA', 'mod_a.py'), kind: 'module' };
    const modB: FlowNode = { ...makeNode('ModB', 'mod_b.py'), kind: 'module' };
    const outNode: FlowNode = { ...makeNode('OUT', 'db.write'), kind: 'ext_output' };

    const res = await computeElkLayout(
      {
        nodes: [outNode, modB, modA, inNode],
        edges: [
          { id: 'e1', source: 'IN', target: 'ModA', kind: 'io_sink', label: 'cfg', is_feedback: false, weight: 1, metadata: {} },
          { id: 'e2', source: 'ModA', target: 'ModB', kind: 'call_flow', label: 'run', is_feedback: false, weight: 1, metadata: {} },
          { id: 'e3', source: 'ModB', target: 'OUT', kind: 'io_sink', label: 'save', is_feedback: false, weight: 1, metadata: {} },
        ],
      },
      {},
      { layoutDirection: 'RIGHT', layoutSpacing: 1.0 }
    );

    const xOf = (id: string) => res.nodes.find((n) => n.id === id)!.position.x;
    expect(xOf('IN')).toBeLessThan(xOf('ModA'));
    expect(xOf('ModA')).toBeLessThan(xOf('ModB'));
    expect(xOf('ModB')).toBeLessThan(xOf('OUT'));
  });
});
