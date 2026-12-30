import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Position } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { shouldShowEdgeLabel } from '../components/FlowEdge';
import { ToolbarControls } from '../components/ToolbarControls';
import { useFlowStore } from '../store/useFlowStore';
import { computeRoutedEdgePath } from '../utils/edgeRouting';

describe('Sub-Goals 3 & 4: Adjustable edge routing, offsets & label readability', () => {
  it('updates edgeStyle and manages per-edge offsets cleanly', () => {
    const store = useFlowStore.getState();
    store.setEdgeStyle('bezier');
    expect(useFlowStore.getState().edgeStyle).toBe('bezier');
    store.setEdgeStyle('straight');
    expect(useFlowStore.getState().edgeStyle).toBe('straight');
    store.setEdgeStyle('smoothstep');
    expect(useFlowStore.getState().edgeStyle).toBe('smoothstep');

    store.setEdgeOffset('e:1', { dx: 42.4, dy: -18.7 });
    expect(useFlowStore.getState().edgeOffsets['e:1']).toEqual({ dx: 42, dy: -19 });
    store.resetEdgeOffset('e:1');
    expect(useFlowStore.getState().edgeOffsets['e:1']).toBeUndefined();
  });

  it('produces valid distinct SVG paths across routing styles and manual offsets', () => {
    const base = {
      sourceX: 0,
      sourceY: 0,
      targetX: 200,
      targetY: 80,
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
    };
    const [ortho] = computeRoutedEdgePath({ ...base, style: 'smoothstep' });
    const [bezier] = computeRoutedEdgePath({ ...base, style: 'bezier' });
    const [straight] = computeRoutedEdgePath({ ...base, style: 'straight' });
    const [shifted, wx, wy] = computeRoutedEdgePath({
      ...base,
      style: 'smoothstep',
      offset: { dx: 30, dy: -40 },
    });

    expect(ortho.startsWith('M')).toBe(true);
    expect(bezier.startsWith('M')).toBe(true);
    expect(straight.startsWith('M')).toBe(true);
    expect(ortho).not.toBe(bezier);
    expect(bezier).not.toBe(straight);
    expect(shifted).toContain('M');
    expect(wx).toBe(130);
    expect(wy).toBe(0);
  });

  it('hides edge labels at far zoom unless hovered, selected, violation, or runtime pulse', () => {
    expect(
      shouldShowEdgeLabel({
        displayLabel: '3 calls',
        zoomTier: 'far',
        isHovered: false,
        isSelected: false,
      })
    ).toBe(false);

    expect(
      shouldShowEdgeLabel({
        displayLabel: '3 calls',
        zoomTier: 'far',
        isHovered: true,
        isSelected: false,
      })
    ).toBe(true);

    expect(
      shouldShowEdgeLabel({
        displayLabel: '3 calls',
        zoomTier: 'far',
        isHovered: false,
        isSelected: true,
      })
    ).toBe(true);

    expect(
      shouldShowEdgeLabel({
        displayLabel: '3 calls',
        zoomTier: 'medium',
        isHovered: false,
        isSelected: false,
      })
    ).toBe(true);
  });

  it('renders edge-style selector in ToolbarControls with accessible label and tooltip', () => {
    const html = renderToStaticMarkup(React.createElement(ToolbarControls));
    expect(html).toContain('data-control="edge-style"');
    expect(html).toContain('aria-label="Edge routing style"');
    expect(html).toContain('Edge: Ortho');
    expect(html).toContain('Edge: Curved');
    expect(html).toContain('Edge: Straight');
  });
});
