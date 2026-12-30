import {
  getBezierPath,
  getSmoothStepPath,
  getStraightPath,
  type Position,
} from '@xyflow/react';

export type EdgeRouteStyle = 'smoothstep' | 'bezier' | 'straight';

export interface EdgeOffset {
  dx: number;
  dy: number;
}

export interface EdgeStyleOption {
  value: EdgeRouteStyle;
  label: string;
  tooltip: string;
}

export const DEFAULT_EDGE_STYLE: EdgeRouteStyle = 'smoothstep';

export const EDGE_STYLE_OPTIONS: readonly EdgeStyleOption[] = [
  { value: 'smoothstep', label: 'Ortho', tooltip: 'Orthogonal rounded right-angle connectors' },
  { value: 'bezier', label: 'Curved', tooltip: 'Smooth curved Bezier connectors' },
  { value: 'straight', label: 'Straight', tooltip: 'Direct straight line connectors' },
];

export function isValidEdgeRouteStyle(value: unknown): value is EdgeRouteStyle {
  return value === 'smoothstep' || value === 'bezier' || value === 'straight';
}

export interface RouteEdgePathInput {
  style: EdgeRouteStyle;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: Position;
  targetPosition: Position;
  isSelfLoop?: boolean;
  isFeedback?: boolean;
  offset?: EdgeOffset | null;
}

function buildSelfLoopPath(
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
  offset?: EdgeOffset | null
): [path: string, labelX: number, labelY: number] {
  const dx = offset?.dx ?? 0;
  const dy = offset?.dy ?? 0;
  const loopHeight = 52 - dy;
  const loopSpread = 44;
  const midX = (sourceX + targetX) / 2 + dx;
  const topY = Math.min(sourceY, targetY) - loopHeight;
  const path = `M ${sourceX} ${sourceY} C ${sourceX + loopSpread + dx} ${topY}, ${targetX - loopSpread + dx} ${topY}, ${targetX} ${targetY}`;
  return [path, midX, topY - 4];
}

function hasNonZeroOffset(offset?: EdgeOffset | null): offset is EdgeOffset {
  return Boolean(
    offset &&
      Number.isFinite(offset.dx) &&
      Number.isFinite(offset.dy) &&
      (Math.abs(offset.dx) >= 0.5 || Math.abs(offset.dy) >= 0.5)
  );
}

/**
 * Computes an SVG path and label/handle anchor for an edge using the active
 * global routing style (`smoothstep`, `bezier`, `straight`) plus an optional
 * per-edge manual mid-point offset `{ dx, dy }`.
 */
export function computeRoutedEdgePath(
  input: RouteEdgePathInput
): [path: string, labelX: number, labelY: number] {
  const {
    style,
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    isSelfLoop,
    isFeedback,
    offset,
  } = input;

  if (isSelfLoop) {
    return buildSelfLoopPath(sourceX, sourceY, targetX, targetY, offset);
  }

  const baseMidX = (sourceX + targetX) / 2;
  const baseMidY = (sourceY + targetY) / 2;

  if (!hasNonZeroOffset(offset)) {
    if (style === 'straight') {
      const [p, lx, ly] = getStraightPath({ sourceX, sourceY, targetX, targetY });
      return [p, lx, ly];
    }
    if (style === 'bezier' || isFeedback) {
      const [p, lx, ly] = getBezierPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
        curvature: isFeedback ? 0.42 : 0.25,
      });
      return [p, lx, ly];
    }
    const [p, lx, ly] = getSmoothStepPath({
      sourceX,
      sourceY,
      sourcePosition,
      targetX,
      targetY,
      targetPosition,
      borderRadius: 10,
    });
    return [p, lx, ly];
  }

  const wx = Math.round((baseMidX + offset.dx) * 10) / 10;
  const wy = Math.round((baseMidY + offset.dy) * 10) / 10;

  if (style === 'straight') {
    const path = `M ${sourceX} ${sourceY} L ${wx} ${wy} L ${targetX} ${targetY}`;
    return [path, wx, wy];
  }

  if (style === 'bezier' || isFeedback) {
    const cx1 = sourceX + (wx - sourceX) * 0.9;
    const cx2 = targetX + (wx - targetX) * 0.9;
    // Quadratic pair passing exactly through waypoint (wx, wy)
    const path = `M ${sourceX} ${sourceY} Q ${cx1} ${sourceY} ${wx} ${wy} Q ${cx2} ${targetY} ${targetX} ${targetY}`;
    return [path, wx, wy];
  }

  // Orthogonal smoothstep routed through manual waypoint (wx, wy)
  const r = 8;
  const dirX1 = wx >= sourceX ? 1 : -1;
  const dirY1 = wy >= sourceY ? 1 : -1;
  const dirX2 = targetX >= wx ? 1 : -1;
  const dirY2 = targetY >= wy ? 1 : -1;
  const sx1 = Math.min(r, Math.abs(wx - sourceX) / 2, Math.abs(wy - sourceY) / 2);
  const sy2 = Math.min(r, Math.abs(targetX - wx) / 2, Math.abs(targetY - wy) / 2);

  if (sx1 < 1 && sy2 < 1) {
    const path = `M ${sourceX} ${sourceY} L ${wx} ${sourceY} L ${wx} ${wy} L ${targetX} ${wy} L ${targetX} ${targetY}`;
    return [path, wx, wy];
  }

  const path = [
    `M ${sourceX} ${sourceY}`,
    `L ${wx - dirX1 * sx1} ${sourceY}`,
    `Q ${wx} ${sourceY} ${wx} ${sourceY + dirY1 * sx1}`,
    `L ${wx} ${wy - dirY1 * sx1}`,
    `Q ${wx} ${wy} ${wx + dirX2 * sy2} ${wy}`,
    `L ${targetX - dirX2 * sy2} ${wy}`,
    `Q ${targetX} ${wy} ${targetX} ${wy + dirY2 * sy2}`,
    `L ${targetX} ${targetY}`,
  ].join(' ');
  return [path, wx, wy];
}
