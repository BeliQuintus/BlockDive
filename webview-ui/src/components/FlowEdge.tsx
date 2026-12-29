import { memo, useCallback, useMemo, type CSSProperties } from 'react';
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
} from '@xyflow/react';
import { useFlowStore } from '../store/useFlowStore';
import type { EdgeDiffStatus, EdgeKind } from '../types';
import { computeDiffToggleOpacity } from './FlowBlockNode';
import '../styles/canvas.css';

export type EdgeIsolationRole = 'upstream' | 'downstream' | 'unrelated';

export interface FlowEdgeData extends Record<string, unknown> {
  kind?: EdgeKind;
  isFeedback?: boolean;
  is_feedback?: boolean;
  weight?: number;
  label?: string;
  diffStatus?: EdgeDiffStatus;
  isolationRole?: EdgeIsolationRole;
  throttleAnimations?: boolean;
  sourceLabel?: string;
  targetLabel?: string;
  diffChangesOnly?: boolean;
  strictContracts?: boolean;
  isPlannedEdge?: boolean;
  markedForRemoval?: boolean;
}

export type FlowCustomRFEdge = Edge<FlowEdgeData>;

export function computeEdgeStrokeWidth(weight: number, isHovered = false): number {
  const safeWeight = Number.isFinite(weight) && weight > 0 ? weight : 1;
  const base = Math.min(4.2, 1.5 + Math.log2(safeWeight) * 0.75);
  return Math.round((isHovered ? base + 1 : base) * 100) / 100;
}

export function formatEdgeLabel(label: string | undefined, weight: number): string | null {
  const trimmed = label?.trim() ?? '';
  if (weight > 1) {
    return trimmed ? `${trimmed} (×${weight})` : `×${weight}`;
  }
  return trimmed || null;
}

export interface EdgeAnimationInput {
  throttleAnimations: boolean;
  isHovered: boolean;
  isSelected: boolean;
  isolationRole?: EdgeIsolationRole;
  diffStatus?: EdgeDiffStatus;
}

/**
 * Determines whether an edge should run its directional flow dash animation.
 * When `throttleAnimations` is true (50+ edges in layer), only hovered,
 * selected, or actively isolated (upstream/downstream) edges animate.
 */
export function shouldAnimateEdge(input: EdgeAnimationInput): boolean {
  if (input.diffStatus === 'deleted') {
    return false;
  }
  if (!input.throttleAnimations) {
    return true;
  }
  return (
    input.isHovered ||
    input.isSelected ||
    input.isolationRole === 'upstream' ||
    input.isolationRole === 'downstream'
  );
}

export function resolveEdgeStrokeColor(options: {
  kind: EdgeKind;
  isFeedback: boolean;
  diffStatus?: EdgeDiffStatus;
  isolationRole?: EdgeIsolationRole;
  isolationActive: boolean;
}): string {
  const { kind, isFeedback, diffStatus, isolationRole, isolationActive } = options;

  if (diffStatus === 'added') {
    return '#22c55e';
  }
  if (diffStatus === 'deleted') {
    return '#ef4444';
  }
  if (isolationActive) {
    if (isolationRole === 'upstream') {
      return '#10b981';
    }
    if (isolationRole === 'downstream') {
      return '#f59e0b';
    }
  }
  if (isFeedback || kind === 'state_feedback') {
    return '#a855f7';
  }
  switch (kind) {
    case 'library_feed':
      return '#38bdf8';
    case 'io_sink':
      return '#f59e0b';
    case 'call_flow':
      return '#22c55e';
    case 'control_flow':
      return '#94a3b8';
  }
}

function buildSelfLoopPath(
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number
): [path: string, labelX: number, labelY: number] {
  const loopHeight = 52;
  const loopSpread = 44;
  const midX = (sourceX + targetX) / 2;
  const topY = Math.min(sourceY, targetY) - loopHeight;
  const path = `M ${sourceX} ${sourceY} C ${sourceX + loopSpread} ${topY}, ${targetX - loopSpread} ${topY}, ${targetX} ${targetY}`;
  return [path, midX, topY - 4];
}

function FlowEdgeComponent({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  label,
  selected,
  markerEnd,
  style,
  data,
}: EdgeProps<FlowCustomRFEdge>) {
  // Narrow Zustand selectors (strict 60 FPS rule)
  const setHoveredEdge = useFlowStore((s) => s.setHoveredEdge);
  const isHovered = useFlowStore((s) => s.hoveredEdgeId === id);
  const hoveredNodeId = useFlowStore((s) => s.hoveredNodeId);
  const isolationActive = useFlowStore((s) => s.isolation.active);
  const isolationMode = useFlowStore((s) => s.isolationMode);

  // v0.2 Diff selectors
  const diffViewMode = useFlowStore((s) => s.diffViewMode);
  const diffSliderValue = useFlowStore((s) => s.diffSliderValue);
  const storeDiffChangesOnly = useFlowStore((s) => s.diffChangesOnly);
  const designMode = useFlowStore((s) => s.designMode);
  const toggleRemovalMarkEdge = useFlowStore((s) => s.toggleRemovalMarkEdge);
  const deletePlannedEdge = useFlowStore((s) => s.deletePlannedEdge);

  const kind: EdgeKind = data?.kind ?? 'call_flow';
  const isFeedback = Boolean(data?.isFeedback ?? data?.is_feedback ?? kind === 'state_feedback');
  const weight = typeof data?.weight === 'number' && data.weight > 0 ? data.weight : 1;
  const diffStatus = data?.diffStatus;
  const isPlannedEdge = Boolean(data?.isPlannedEdge);
  const markedForRemoval = Boolean(data?.markedForRemoval);
  const isolationRole = data?.isolationRole;
  const throttleAnimations = Boolean(data?.throttleAnimations);
  const diffChangesOnly = data?.diffChangesOnly ?? storeDiffChangesOnly;

  const [edgePath, labelX, labelY] = useMemo(() => {
    if (source === target) {
      return buildSelfLoopPath(sourceX, sourceY, targetX, targetY);
    }
    if (isFeedback) {
      return getBezierPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
        curvature: 0.42,
      });
    }
    return getSmoothStepPath({
      sourceX,
      sourceY,
      sourcePosition,
      targetX,
      targetY,
      targetPosition,
      borderRadius: 10,
    });
  }, [source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, isFeedback]);

  const strokeColor = useMemo(
    () =>
      markedForRemoval
        ? '#ef4444'
        : isPlannedEdge
          ? '#06b6d4'
          : resolveEdgeStrokeColor({
              kind,
              isFeedback,
              diffStatus,
              isolationRole,
              isolationActive,
            }),
    [kind, isFeedback, diffStatus, isolationRole, isolationActive, isPlannedEdge, markedForRemoval]
  );

  const strokeWidth = useMemo(
    () => computeEdgeStrokeWidth(weight, isHovered || Boolean(selected)),
    [weight, isHovered, selected]
  );

  const animated = shouldAnimateEdge({
    throttleAnimations,
    isHovered,
    isSelected: Boolean(selected),
    isolationRole,
    diffStatus,
  });

  const isDimmedByIsolation =
    isolationActive && isolationMode === 'dim' && isolationRole === 'unrelated';
  const isDimmedByNodeHover =
    hoveredNodeId !== null && hoveredNodeId !== source && hoveredNodeId !== target;
  const isUnchangedDimmed = diffChangesOnly && (!diffStatus || diffStatus === 'unchanged');
  const isDimmed = isDimmedByIsolation || (!isHovered && isDimmedByNodeHover);
  const toggleOpacity = computeDiffToggleOpacity(diffStatus, diffViewMode, diffSliderValue);

  const rawLabel =
    typeof data?.label === 'string' ? data.label : typeof label === 'string' ? label : undefined;
  const displayLabel = useMemo(() => formatEdgeLabel(rawLabel, weight), [rawLabel, weight]);

  const strokeDasharray =
    diffStatus === 'deleted' || markedForRemoval
      ? '4 4'
      : isPlannedEdge
        ? '6 4'
        : isFeedback
          ? '7 5'
          : animated
            ? '8 4'
            : undefined;

  const pathClassName = [
    'flow-edge-path',
    animated ? 'flow-edge-path--animated' : '',
    isFeedback ? 'flow-edge-path--feedback' : '',
    isDimmed ? 'flow-edge-path--dimmed' : isUnchangedDimmed ? 'flow-edge-path--diff-unchanged-dim' : '',
    isHovered ? 'flow-edge-path--hovered' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const labelClassName = [
    'flow-edge-label',
    isFeedback ? 'flow-edge-label--feedback' : '',
    diffStatus === 'added' ? 'flow-edge-label--added' : '',
    diffStatus === 'deleted' ? 'flow-edge-label--deleted' : '',
    isolationActive && isolationRole === 'upstream' ? 'flow-edge-label--upstream' : '',
    isolationActive && isolationRole === 'downstream' ? 'flow-edge-label--downstream' : '',
    isDimmed ? 'flow-edge-label--dimmed' : isUnchangedDimmed ? 'flow-edge-label--diff-unchanged-dim' : '',
    isHovered ? 'flow-edge-label--hovered' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const edgeStyle: CSSProperties = {
    ...style,
    stroke: strokeColor,
    strokeWidth,
    strokeDasharray,
  };
  if (toggleOpacity !== undefined) {
    edgeStyle.opacity = toggleOpacity;
  }

  const labelStyle: CSSProperties = {
    transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
  };
  if (toggleOpacity !== undefined) {
    labelStyle.opacity = toggleOpacity;
    if (toggleOpacity <= 0.02) {
      labelStyle.pointerEvents = 'none';
    }
  }

  const handleMouseEnter = useCallback(() => {
    setHoveredEdge(id);
  }, [id, setHoveredEdge]);

  const handleMouseLeave = useCallback(() => {
    setHoveredEdge(null);
  }, [setHoveredEdge]);

  const handleEdgeClick = useCallback(() => {
    if (!designMode) return;
    if (isPlannedEdge) {
      deletePlannedEdge(id);
    } else {
      toggleRemovalMarkEdge(id);
    }
  }, [designMode, isPlannedEdge, deletePlannedEdge, toggleRemovalMarkEdge, id]);

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        className={pathClassName}
        style={edgeStyle}
      />
      {/* Wide transparent hit area for reliable hover detection */}
      <path
        d={edgePath}
        className="flow-edge-interaction"
        style={{
          cursor: designMode ? 'pointer' : undefined,
          ...(toggleOpacity !== undefined && toggleOpacity <= 0.02 ? { pointerEvents: 'none' } : {}),
        }}
        onClick={handleEdgeClick}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      />
      {displayLabel && (
        <EdgeLabelRenderer>
          <div
            className={labelClassName}
            style={labelStyle}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            data-edge-id={id}
          >
            {displayLabel}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

export const FlowEdge = memo(FlowEdgeComponent);
