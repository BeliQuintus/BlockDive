import { memo, useCallback, useMemo, useRef, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import {
  BaseEdge,
  EdgeLabelRenderer,
  useStore,
  type Edge,
  type EdgeProps,
  type ReactFlowState,
} from '@xyflow/react';
import { useFlowStore } from '../store/useFlowStore';
import type { EdgeDiffStatus, EdgeKind, RuleViolation, SemanticZoomTier } from '../types';
import { computeRoutedEdgePath } from '../utils/edgeRouting';
import { computeDiffToggleOpacity, selectZoomTier } from './FlowBlockNode';
import '../styles/canvas.css';

const selectZoomFactor = (state: ReactFlowState): number => state.transform[2] || 1;

export interface ShouldShowEdgeLabelInput {
  displayLabel: string | null | undefined;
  zoomTier: SemanticZoomTier;
  isHovered: boolean;
  isSelected: boolean;
  highlightViolation?: boolean;
  highlightPulse?: boolean;
}

export function shouldShowEdgeLabel(input: ShouldShowEdgeLabelInput): boolean {
  if (!input.displayLabel) {
    return false;
  }
  return (
    input.zoomTier !== 'far' ||
    input.isHovered ||
    input.isSelected ||
    Boolean(input.highlightViolation) ||
    Boolean(input.highlightPulse)
  );
}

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
  violation?: RuleViolation;
  runtimeCount?: number;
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
  const isStoreSelected = useFlowStore((s) => s.selectedEdgeId === id);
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
  const activeLens = useFlowStore((s) => s.activeLens);
  const edgeStyleMode = useFlowStore((s) => s.edgeStyle);
  const edgeOffset = useFlowStore((s) => s.edgeOffsets[id]);
  const setEdgeOffset = useFlowStore((s) => s.setEdgeOffset);
  const resetEdgeOffset = useFlowStore((s) => s.resetEdgeOffset);
  const selectEdge = useFlowStore((s) => s.selectEdge);
  const zoomTier = useStore(selectZoomTier);
  const zoomFactor = useStore(selectZoomFactor);

  const isEdgeSelected = Boolean(selected) || isStoreSelected;
  const dragRef = useRef<{ startX: number; startY: number; origDx: number; origDy: number } | null>(null);

  const kind: EdgeKind = data?.kind ?? 'call_flow';
  const isFeedback = Boolean(data?.isFeedback ?? data?.is_feedback ?? kind === 'state_feedback');
  const weight = typeof data?.weight === 'number' && data.weight > 0 ? data.weight : 1;
  const diffStatus = data?.diffStatus;
  const isPlannedEdge = Boolean(data?.isPlannedEdge);
  const markedForRemoval = Boolean(data?.markedForRemoval);
  const violation = data?.violation;
  const runtimeCount = typeof data?.runtimeCount === 'number' ? data.runtimeCount : 0;
  const highlightViolation = Boolean(violation && (activeLens === 'guardrails' || activeLens === 'none'));
  const highlightPulse = activeLens === 'runtime-pulse' && runtimeCount > 0;
  const isolationRole = data?.isolationRole;
  const throttleAnimations = Boolean(data?.throttleAnimations);
  const diffChangesOnly = data?.diffChangesOnly ?? storeDiffChangesOnly;

  const [edgePath, labelX, labelY] = useMemo(
    () =>
      computeRoutedEdgePath({
        style: edgeStyleMode,
        sourceX,
        sourceY,
        targetX,
        targetY,
        sourcePosition,
        targetPosition,
        isSelfLoop: source === target,
        isFeedback,
        offset: edgeOffset,
      }),
    [
      edgeStyleMode,
      source,
      target,
      sourceX,
      sourceY,
      targetX,
      targetY,
      sourcePosition,
      targetPosition,
      isFeedback,
      edgeOffset,
    ]
  );

  const strokeColor = useMemo(
    () =>
      highlightViolation || markedForRemoval
        ? '#ef4444'
        : highlightPulse
          ? '#f43f5e'
          : isPlannedEdge
            ? '#06b6d4'
            : resolveEdgeStrokeColor({
                kind,
                isFeedback,
                diffStatus,
                isolationRole,
                isolationActive,
              }),
    [kind, isFeedback, diffStatus, isolationRole, isolationActive, isPlannedEdge, markedForRemoval, highlightViolation, highlightPulse]
  );

  const strokeWidth = useMemo(() => {
    const base = computeEdgeStrokeWidth(weight, isHovered || isEdgeSelected);
    if (highlightPulse) {
      return Math.min(5.5, base + Math.log10(runtimeCount + 1) * 0.9);
    }
    return highlightViolation ? base + 0.8 : base;
  }, [weight, isHovered, isEdgeSelected, highlightPulse, runtimeCount, highlightViolation]);

  const animated = shouldAnimateEdge({
    throttleAnimations,
    isHovered,
    isSelected: isEdgeSelected,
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
  const baseDisplayLabel = useMemo(() => formatEdgeLabel(rawLabel, weight), [rawLabel, weight]);
  const displayLabel = highlightViolation
    ? `⛔ NO-GO${baseDisplayLabel ? ` · ${baseDisplayLabel}` : ''}`
    : highlightPulse
      ? `⚡ ${runtimeCount}×${baseDisplayLabel ? ` · ${baseDisplayLabel}` : ''}`
      : baseDisplayLabel;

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
    animated || highlightPulse ? 'flow-edge-path--animated' : '',
    isFeedback ? 'flow-edge-path--feedback' : '',
    highlightViolation ? 'flow-edge-path--violation' : '',
    isDimmed ? 'flow-edge-path--dimmed' : isUnchangedDimmed ? 'flow-edge-path--diff-unchanged-dim' : '',
    isHovered ? 'flow-edge-path--hovered' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const labelClassName = [
    'flow-edge-label',
    isFeedback ? 'flow-edge-label--feedback' : '',
    highlightViolation ? 'flow-edge-label--violation' : '',
    highlightPulse ? 'flow-edge-label--pulse' : '',
    diffStatus === 'added' ? 'flow-edge-label--added' : '',
    diffStatus === 'deleted' ? 'flow-edge-label--deleted' : '',
    isolationActive && isolationRole === 'upstream' ? 'flow-edge-label--upstream' : '',
    isolationActive && isolationRole === 'downstream' ? 'flow-edge-label--downstream' : '',
    isDimmed ? 'flow-edge-label--dimmed' : isUnchangedDimmed ? 'flow-edge-label--diff-unchanged-dim' : '',
    isHovered ? 'flow-edge-label--hovered' : '',
    isEdgeSelected ? 'flow-edge-label--selected' : '',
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
    if (designMode) {
      if (isPlannedEdge) {
        deletePlannedEdge(id);
      } else {
        toggleRemovalMarkEdge(id);
      }
      return;
    }
    selectEdge(id);
  }, [designMode, isPlannedEdge, deletePlannedEdge, toggleRemovalMarkEdge, selectEdge, id]);

  const handleEdgeDoubleClick = useCallback(() => {
    resetEdgeOffset(id);
  }, [resetEdgeOffset, id]);

  const handleDragPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      dragRef.current = {
        startX: event.clientX,
        startY: event.clientY,
        origDx: edgeOffset?.dx ?? 0,
        origDy: edgeOffset?.dy ?? 0,
      };
    },
    [edgeOffset]
  );

  const handleDragPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (!dragRef.current) return;
      event.stopPropagation();
      const dx = dragRef.current.origDx + (event.clientX - dragRef.current.startX) / zoomFactor;
      const dy = dragRef.current.origDy + (event.clientY - dragRef.current.startY) / zoomFactor;
      setEdgeOffset(id, { dx, dy });
    },
    [id, setEdgeOffset, zoomFactor]
  );

  const handleDragPointerUp = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!dragRef.current) return;
    event.stopPropagation();
    dragRef.current = null;
  }, []);

  const showEdgeLabel = shouldShowEdgeLabel({
    displayLabel,
    zoomTier,
    isHovered,
    isSelected: isEdgeSelected,
    highlightViolation,
    highlightPulse,
  });

  const labelTooltip = violation
    ? `[${violation.ruleId}] ${violation.message}${baseDisplayLabel ? ` · ${baseDisplayLabel}` : ''}`
    : (displayLabel ?? undefined);

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        className={pathClassName}
        style={edgeStyle}
      />
      {/* Wide transparent hit area for reliable hover, selection, and double-click reset */}
      <path
        d={edgePath}
        className="flow-edge-interaction"
        style={{
          cursor: 'pointer',
          ...(toggleOpacity !== undefined && toggleOpacity <= 0.02 ? { pointerEvents: 'none' } : {}),
        }}
        onClick={handleEdgeClick}
        onDoubleClick={handleEdgeDoubleClick}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      />
      {showEdgeLabel && (
        <EdgeLabelRenderer>
          <div
            className={labelClassName}
            style={labelStyle}
            onClick={handleEdgeClick}
            onDoubleClick={handleEdgeDoubleClick}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            data-edge-id={id}
            data-rule-violation={violation ? 'true' : undefined}
            title={labelTooltip}
          >
            {displayLabel}
          </div>
        </EdgeLabelRenderer>
      )}
      {isEdgeSelected && !designMode && (
        <EdgeLabelRenderer>
          <button
            type="button"
            className="nodrag nopan flow-edge-drag-handle"
            data-edge-drag-handle={id}
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY + (showEdgeLabel ? 18 : 0)}px)`,
            }}
            title="Drag to reroute arrow (double-click to reset)"
            aria-label="Drag to reroute edge"
            onPointerDown={handleDragPointerDown}
            onPointerMove={handleDragPointerMove}
            onPointerUp={handleDragPointerUp}
            onPointerCancel={handleDragPointerUp}
            onDoubleClick={(e) => {
              e.stopPropagation();
              resetEdgeOffset(id);
            }}
          />
        </EdgeLabelRenderer>
      )}
    </>
  );
}

export const FlowEdge = memo(FlowEdgeComponent);
