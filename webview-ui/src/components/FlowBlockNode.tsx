import { memo, useCallback, useMemo, type CSSProperties, type MouseEvent } from 'react';
import {
  Handle,
  NodeToolbar,
  Position,
  useStore,
  type Node,
  type NodeProps,
  type ReactFlowState,
} from '@xyflow/react';
import { useFlowStore } from '../store/useFlowStore';
import { requestJumpToSource } from '../bridge/vscodeApi';
import { getHandlePositions } from '../layout/layoutModes';
import type {
  AgentSuggestion,
  DiffViewMode,
  EdgeDiffStatus,
  FlowNode,
  InputParam,
  NodeDiff,
  NodeDiffStatus,
  NodeKind,
  OutputParam,
  SemanticZoomTier,
} from '../types';
import '../styles/canvas.css';

export type NodeIsolationRole = 'target' | 'upstream' | 'downstream' | 'unrelated';

export interface FlowBlockNodeData extends Record<string, unknown> {
  flowNode: FlowNode;
  childCount: number;
  isolationRole?: NodeIsolationRole;
  isCustomGroup?: boolean;
  isGroupContainer?: boolean;
  /** Optional adjacency list of connected node IDs in the active layer for O(1) hover highlighting. */
  connectedNodeIds?: readonly string[];
  /** Optional precomputed hover relation flag from the canvas. */
  isHoverRelated?: boolean;
  /** Optional v0.2 diff flags forwarded from projection to minimize subscriptions. */
  diffChangesOnly?: boolean;
  strictContracts?: boolean;
  /** Optional v0.3 Design Mode annotations forwarded from projection. */
  isPlannedGhost?: boolean;
  markedForRemoval?: boolean;
  intentNotes?: string[];
  activeSuggestions?: AgentSuggestion[];
}

export type FlowBlockRFNode = Node<FlowBlockNodeData, 'flowBlock'>;

export interface KindBadgeInfo {
  text: string;
  accent: string;
}

export const MAX_VISIBLE_PORTS = 6;

const KIND_BADGE_MAP: Record<NodeKind, KindBadgeInfo> = {
  folder: { text: 'DIR', accent: '#38bdf8' },
  module: { text: 'MOD', accent: '#6366f1' },
  class: { text: 'CLS', accent: '#a855f7' },
  function: { text: 'FN', accent: '#22c55e' },
  method: { text: 'MTH', accent: '#10b981' },
  logic_step: { text: 'STEP', accent: '#64748b' },
  library: { text: 'LIB', accent: '#0ea5e9' },
  ext_input: { text: 'IN', accent: '#14b8a6' },
  ext_output: { text: 'OUT', accent: '#f59e0b' },
};

const CUSTOM_GROUP_BADGE: KindBadgeInfo = { text: 'GROUP', accent: '#8b5cf6' };

/**
 * Quantizes continuous React Flow zoom into 3 discrete semantic tiers.
 * Returns a primitive string so `useStore(selectZoomTier)` only re-renders
 * when crossing 0.45 or 0.95 thresholds (never on every pan/zoom frame).
 */
export function quantizeZoomTier(zoom: number): SemanticZoomTier {
  if (zoom < 0.45) {
    return 'far';
  }
  if (zoom < 0.95) {
    return 'medium';
  }
  return 'close';
}

export const selectZoomTier = (state: ReactFlowState): SemanticZoomTier =>
  quantizeZoomTier(state.transform[2]);

/**
 * Resolves whether a node's diff represents a breaking contract under either
 * Smart mode (`isBreakingContract` / `contractChangeKind === 'breaking'`) or
 * Strict mode (`isStrictBreakingContract`).
 */
export function resolveBreakingContract(
  diff: NodeDiff | undefined,
  strictContracts: boolean
): boolean {
  if (!diff) {
    return false;
  }
  if (strictContracts) {
    return Boolean(
      diff.isStrictBreakingContract ||
        diff.isBreakingContract ||
        diff.contractChangeKind === 'breaking'
    );
  }
  return Boolean(diff.isBreakingContract || diff.contractChangeKind === 'breaking');
}

/**
 * Computes cross-fade opacity in Diff `'toggle'` mode (`0` = Before, `100` = After).
 * Returns `undefined` when not in `'toggle'` mode or for items unaffected by cross-fade.
 */
export function computeDiffToggleOpacity(
  diffStatus: NodeDiffStatus | EdgeDiffStatus | undefined,
  diffViewMode: DiffViewMode,
  diffSliderValue: number
): number | undefined {
  if (diffViewMode !== 'toggle') {
    return undefined;
  }
  const clamped = Number.isFinite(diffSliderValue)
    ? Math.min(100, Math.max(0, diffSliderValue))
    : 100;
  const t = clamped / 100;
  if (diffStatus === 'deleted') {
    return Math.round((1 - t) * 100) / 100;
  }
  if (diffStatus === 'added') {
    return Math.round(t * 100) / 100;
  }
  return undefined;
}

export function isCustomGroupNode(flowNode: FlowNode, isCustomGroupFlag?: boolean): boolean {
  return Boolean(isCustomGroupFlag || flowNode.subkind === 'custom_group');
}

export function getKindBadge(flowNode: FlowNode, isCustomGroupFlag?: boolean): KindBadgeInfo {
  if (isCustomGroupNode(flowNode, isCustomGroupFlag)) {
    return CUSTOM_GROUP_BADGE;
  }
  if (flowNode.kind === 'folder') {
    return {
      text: flowNode.subkind === 'package' ? 'PKG' : 'DIR',
      accent: KIND_BADGE_MAP.folder.accent,
    };
  }
  return KIND_BADGE_MAP[flowNode.kind];
}

export function formatInputPortTooltip(port: InputParam): string {
  const typePart = port.type ? `: ${port.type}` : '';
  const defaultPart = port.default !== null && port.default !== '' ? ` = ${port.default}` : '';
  return `${port.name}${typePart}${defaultPart}`;
}

export function formatOutputPortTooltip(port: OutputParam): string {
  const typePart = port.type ? `: ${port.type}` : '';
  const exprPart = port.expr !== null && port.expr !== '' ? ` ← ${port.expr}` : '';
  return `${port.name}${typePart}${exprPart}`;
}

/**
 * Computes evenly spaced vertical percentage offsets (in 20%..82%) for port handles.
 */
export function computePortOffsets(count: number): number[] {
  if (count <= 0) {
    return [];
  }
  if (count === 1) {
    return [50];
  }
  const minPct = 20;
  const maxPct = 82;
  const step = (maxPct - minPct) / (count - 1);
  return Array.from({ length: count }, (_, idx) => Math.round((minPct + idx * step) * 10) / 10);
}

export interface NodeDimInput {
  nodeId: string;
  hoveredNodeId: string | null;
  isolationActive: boolean;
  isolationMode: 'dim' | 'solo';
  isolationFocusNodeId: string | null;
  isolationRole?: NodeIsolationRole;
  connectedNodeIds?: readonly string[];
  isHoverRelated?: boolean;
  calls?: readonly string[];
}

export interface NodeDimResult {
  dimmedByHover: boolean;
  dimmedByIsolation: boolean;
  effectiveRole: NodeIsolationRole | null;
}

/**
 * Pure helper computing hover dimming (~25% opacity) and isolation dimming (~15% opacity)
 * plus isolation role highlighting (`target`, `upstream`, `downstream`).
 */
export function computeNodeDimState(input: NodeDimInput): NodeDimResult {
  const {
    nodeId,
    hoveredNodeId,
    isolationActive,
    isolationMode,
    isolationFocusNodeId,
    isolationRole,
    connectedNodeIds,
    isHoverRelated,
    calls,
  } = input;

  const effectiveRole: NodeIsolationRole | null = isolationActive
    ? (isolationRole ?? (isolationFocusNodeId === nodeId ? 'target' : 'unrelated'))
    : null;

  const dimmedByIsolation =
    isolationActive && isolationMode === 'dim' && effectiveRole === 'unrelated';

  let dimmedByHover = false;
  if (hoveredNodeId !== null && hoveredNodeId !== nodeId) {
    if (isHoverRelated !== undefined) {
      dimmedByHover = !isHoverRelated;
    } else if (connectedNodeIds !== undefined) {
      dimmedByHover = !connectedNodeIds.includes(hoveredNodeId);
    } else if (calls !== undefined && calls.includes(hoveredNodeId)) {
      dimmedByHover = false;
    } else {
      dimmedByHover = true;
    }
  }

  return {
    dimmedByHover,
    dimmedByIsolation,
    effectiveRole,
  };
}

function FlowBlockNodeComponent({ data, selected }: NodeProps<FlowBlockRFNode>) {
  const {
    flowNode,
    childCount,
    isolationRole,
    isCustomGroup,
    connectedNodeIds,
    isHoverRelated,
    diffChangesOnly: propDiffChangesOnly,
    strictContracts: propStrictContracts,
    isPlannedGhost,
    markedForRemoval,
    intentNotes,
    activeSuggestions,
  } = data;
  const nodeId = flowNode.id;

  // Quantized 3-tier semantic zoom (primitive selector: no per-frame re-renders)
  const zoomTier = useStore(selectZoomTier);

  // Narrow Zustand selectors (strict 60 FPS rule: never subscribe to full nodes array)
  const drillInto = useFlowStore((s) => s.drillInto);
  const enterIsolation = useFlowStore((s) => s.enterIsolation);
  const exitIsolation = useFlowStore((s) => s.exitIsolation);
  const toggleFlattenFolder = useFlowStore((s) => s.toggleFlattenFolder);
  const hideNode = useFlowStore((s) => s.hideNode);
  const setHoveredNode = useFlowStore((s) => s.setHoveredNode);
  const designMode = useFlowStore((s) => s.designMode);
  const toggleRemovalMarkNode = useFlowStore((s) => s.toggleRemovalMarkNode);
  const deleteGhostBlock = useFlowStore((s) => s.deleteGhostBlock);
  const setBlueprintDrawerOpen = useFlowStore((s) => s.setBlueprintDrawerOpen);
  const setBlueprintDrawerTab = useFlowStore((s) => s.setBlueprintDrawerTab);

  const hoveredNodeId = useFlowStore((s) => s.hoveredNodeId);
  const isolationActive = useFlowStore((s) => s.isolation.active);
  const isolationFocusNodeId = useFlowStore((s) => s.isolation.focusNodeId);
  const isolationMode = useFlowStore((s) => s.isolationMode);
  const isFlattened = useFlowStore((s) => s.flattenedFolderIds.includes(nodeId));
  const activeLens = useFlowStore((s) => s.activeLens);
  const layoutDirection = useFlowStore((s) => s.layoutDirection);
  const handlePos = getHandlePositions(layoutDirection);

  // v0.2 Diff selectors
  const diffViewMode = useFlowStore((s) => s.diffViewMode);
  const diffSliderValue = useFlowStore((s) => s.diffSliderValue);
  const storeDiffChangesOnly = useFlowStore((s) => s.diffChangesOnly);
  const storeStrictContracts = useFlowStore((s) => s.strictContracts);

  const diffChangesOnly = propDiffChangesOnly ?? storeDiffChangesOnly;
  const strictContracts = propStrictContracts ?? storeStrictContracts;

  const customGroup = isCustomGroupNode(flowNode, isCustomGroup);
  const effectiveChildCount = Math.max(childCount ?? 0, flowNode.children.length);
  const isContainer = effectiveChildCount > 0 || customGroup;
  const isFolder = flowNode.kind === 'folder' && !customGroup;
  const isHovered = hoveredNodeId === nodeId;
  const isIsolatedTarget = isolationActive && isolationFocusNodeId === nodeId;

  const badge = useMemo(() => getKindBadge(flowNode, isCustomGroup), [flowNode, isCustomGroup]);

  const { dimmedByHover, dimmedByIsolation, effectiveRole } = useMemo(
    () =>
      computeNodeDimState({
        nodeId,
        hoveredNodeId,
        isolationActive,
        isolationMode,
        isolationFocusNodeId,
        isolationRole,
        connectedNodeIds,
        isHoverRelated,
        calls: flowNode.calls,
      }),
    [
      nodeId,
      hoveredNodeId,
      isolationActive,
      isolationMode,
      isolationFocusNodeId,
      isolationRole,
      connectedNodeIds,
      isHoverRelated,
      flowNode.calls,
    ]
  );

  const visibleInputs = useMemo(
    () => flowNode.inputs.slice(0, MAX_VISIBLE_PORTS),
    [flowNode.inputs]
  );
  const visibleOutputs = useMemo(
    () => flowNode.outputs.slice(0, MAX_VISIBLE_PORTS),
    [flowNode.outputs]
  );
  const inputOffsets = useMemo(
    () => computePortOffsets(visibleInputs.length),
    [visibleInputs.length]
  );
  const outputOffsets = useMemo(
    () => computePortOffsets(visibleOutputs.length),
    [visibleOutputs.length]
  );

  const hiddenInputsCount = Math.max(0, flowNode.inputs.length - visibleInputs.length);
  const hiddenOutputsCount = Math.max(0, flowNode.outputs.length - visibleOutputs.length);

  const diffStatus: NodeDiffStatus | undefined =
    flowNode.diff?.status ?? (flowNode.isGhostDeleted ? 'deleted' : undefined);
  const isBreakingApi = resolveBreakingContract(flowNode.diff, strictContracts);
  const isUnchangedDimmed = diffChangesOnly && (!diffStatus || diffStatus === 'unchanged');
  const toggleOpacity = computeDiffToggleOpacity(diffStatus, diffViewMode, diffSliderValue);

  const handleDoubleClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!isContainer) {
        return;
      }
      event.stopPropagation();
      drillInto(nodeId);
    },
    [drillInto, isContainer, nodeId]
  );

  const handleMouseEnter = useCallback(() => {
    setHoveredNode(nodeId);
  }, [nodeId, setHoveredNode]);

  const handleMouseLeave = useCallback(() => {
    setHoveredNode(null);
  }, [setHoveredNode]);

  const handleIsolateClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      if (isIsolatedTarget) {
        exitIsolation();
      } else {
        enterIsolation(nodeId);
      }
    },
    [enterIsolation, exitIsolation, isIsolatedTarget, nodeId]
  );

  const handleDrillClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      drillInto(nodeId);
    },
    [drillInto, nodeId]
  );

  const handleFlattenClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      toggleFlattenFolder(nodeId);
    },
    [nodeId, toggleFlattenFolder]
  );

  const handleHideClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      hideNode(nodeId);
    },
    [hideNode, nodeId]
  );

  const handleToggleRemovalMark = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      toggleRemovalMarkNode(nodeId);
    },
    [nodeId, toggleRemovalMarkNode]
  );

  const handleDeleteGhost = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      deleteGhostBlock(nodeId);
    },
    [deleteGhostBlock, nodeId]
  );

  const handleOpenNotes = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      setBlueprintDrawerTab('notes');
      setBlueprintDrawerOpen(true);
    },
    [setBlueprintDrawerOpen, setBlueprintDrawerTab]
  );

  const canJumpToCode =
    !isPlannedGhost &&
    !customGroup &&
    Boolean(flowNode.file) &&
    (flowNode.kind === 'module' ||
      flowNode.kind === 'class' ||
      flowNode.kind === 'function' ||
      flowNode.kind === 'method' ||
      flowNode.kind === 'logic_step');

  const handleJumpToCode = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      if (!canJumpToCode) {
        return;
      }
      requestJumpToSource(flowNode.file, flowNode.line, flowNode.endLine);
    },
    [canJumpToCode, flowNode.file, flowNode.line, flowNode.endLine]
  );

  const rootClassNames = [
    'flow-block',
    selected ? 'flow-block--selected' : '',
    isHovered ? 'flow-block--hovered' : '',
    isContainer ? 'flow-block--container' : '',
    data.isGroupContainer ? 'flow-block--group-container' : '',
    customGroup ? 'flow-block--custom-group' : '',
    isPlannedGhost ? 'flow-block--planned-ghost' : '',
    markedForRemoval ? 'flow-block--marked-removal' : '',
    dimmedByIsolation
      ? 'flow-block--dimmed-isolation'
      : dimmedByHover
        ? 'flow-block--dimmed-hover'
        : isUnchangedDimmed
          ? 'flow-block--diff-unchanged-dim'
          : '',
    effectiveRole === 'target' ? 'flow-block--role-target' : '',
    effectiveRole === 'upstream' ? 'flow-block--role-upstream' : '',
    effectiveRole === 'downstream' ? 'flow-block--role-downstream' : '',
    diffStatus && diffStatus !== 'unchanged' ? `flow-block--diff-${diffStatus}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const isCppPaired = Boolean(flowNode.declarationFile && flowNode.usr);
  const gitTel = flowNode.telemetry?.git;
  const rtTel = flowNode.telemetry?.runtime;

  // Deterministic author hue for ownership lens
  const ownershipColor = useMemo(() => {
    const author = gitTel?.primaryAuthor;
    if (!author) return null;
    let hash = 0;
    for (let i = 0; i < author.length; i += 1) {
      hash = (hash * 31 + author.charCodeAt(i)) >>> 0;
    }
    const palette = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#22d3ee', '#c084fc'];
    return palette[hash % palette.length];
  }, [gitTel?.primaryAuthor]);

  let lensBorderColor: string | undefined;
  let lensBgTint: string | undefined;
  let lensPillText: string | null = null;
  if (activeLens === 'git-churn' && gitTel) {
    const s = gitTel.churnScore;
    lensBorderColor = s >= 0.7 ? '#ef4444' : s >= 0.4 ? '#f59e0b' : '#22c55e';
    lensBgTint =
      s >= 0.7
        ? 'rgba(239, 68, 68, 0.14)'
        : s >= 0.4
          ? 'rgba(245, 158, 11, 0.11)'
          : 'rgba(34, 197, 94, 0.08)';
    lensPillText = `${gitTel.commits}c`;
  } else if (activeLens === 'ownership' && gitTel && ownershipColor) {
    lensBorderColor = ownershipColor;
    lensBgTint = `${ownershipColor}1a`;
    lensPillText = gitTel.primaryAuthor.split(' ')[0] ?? gitTel.primaryAuthor;
  } else if (activeLens === 'runtime-pulse' && rtTel) {
    const h = rtTel.heatScore;
    lensBorderColor = h >= 0.7 ? '#f43f5e' : h >= 0.3 ? '#f59e0b' : '#06b6d4';
    lensBgTint =
      h >= 0.7
        ? 'rgba(244, 63, 94, 0.16)'
        : h >= 0.3
          ? 'rgba(245, 158, 11, 0.12)'
          : 'rgba(6, 182, 212, 0.10)';
    lensPillText = `${rtTel.hitCount}×`;
  }

  const rootStyle: CSSProperties = {
    borderColor: selected ? undefined : (lensBorderColor ?? badge.accent),
    ...(lensBgTint ? { backgroundColor: lensBgTint } : {}),
  };
  if (toggleOpacity !== undefined) {
    rootStyle.opacity = toggleOpacity;
    if (toggleOpacity <= 0.02) {
      rootStyle.pointerEvents = 'none';
    }
  }

  const hasPorts = visibleInputs.length > 0 || visibleOutputs.length > 0;
  const hasStateAccess = flowNode.stateReads.length > 0 || flowNode.stateWrites.length > 0;

  return (
    <div
      className={rootClassNames}
      style={rootStyle}
      data-node-kind={customGroup ? 'custom_group' : flowNode.kind}
      data-node-id={nodeId}
      data-zoom-tier={zoomTier}
      data-diff-status={diffStatus ?? 'unchanged'}
      data-isolation-role={effectiveRole ?? undefined}
      data-planned-ghost={isPlannedGhost ? 'true' : undefined}
      data-marked-removal={markedForRemoval ? 'true' : undefined}
      data-cpp-paired={isCppPaired ? 'true' : undefined}
      data-active-lens={activeLens !== 'none' ? activeLens : undefined}
      onDoubleClick={handleDoubleClick}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      {/* Floating Node Toolbar when selected */}
      <NodeToolbar isVisible={Boolean(selected)} position={Position.Top} offset={8}>
        <div className="flow-node-toolbar" role="toolbar" aria-label={`Actions for ${flowNode.label}`}>
          <button
            type="button"
            className={`flow-node-toolbar__btn${isIsolatedTarget ? ' flow-node-toolbar__btn--active' : ''}`}
            onClick={handleIsolateClick}
            title={isIsolatedTarget ? 'Exit isolation (I)' : 'Isolate block (I)'}
          >
            <span>{isIsolatedTarget ? 'Unisolate' : 'Isolate'}</span>
            <kbd className="flow-node-toolbar__kbd">I</kbd>
          </button>

          {isContainer && (
            <button
              type="button"
              className="flow-node-toolbar__btn"
              onClick={handleDrillClick}
              title="Drill into container (Enter)"
            >
              <span>Drill In</span>
              <kbd className="flow-node-toolbar__kbd">Enter</kbd>
            </button>
          )}

          {isFolder && (
            <button
              type="button"
              className={`flow-node-toolbar__btn${isFlattened ? ' flow-node-toolbar__btn--active' : ''}`}
              onClick={handleFlattenClick}
              title={isFlattened ? 'Unflatten folder' : 'Flatten folder into parent layer'}
            >
              <span>{isFlattened ? 'Unflatten' : 'Flatten'}</span>
            </button>
          )}

          {designMode && !isPlannedGhost && (
            <button
              type="button"
              className={`flow-node-toolbar__btn${markedForRemoval ? ' flow-node-toolbar__btn--danger flow-node-toolbar__btn--active' : ''}`}
              onClick={handleToggleRemovalMark}
              title={markedForRemoval ? 'Unmark removal' : 'Mark block for removal'}
            >
              <span>{markedForRemoval ? 'Unmark' : 'Mark Remove'}</span>
            </button>
          )}

          {designMode && isPlannedGhost && (
            <button
              type="button"
              className="flow-node-toolbar__btn flow-node-toolbar__btn--danger"
              onClick={handleDeleteGhost}
              title="Delete planned ghost block"
            >
              <span>Delete Ghost</span>
            </button>
          )}

          {designMode && (
            <button
              type="button"
              className="flow-node-toolbar__btn"
              onClick={handleOpenNotes}
              title="Open intent notes drawer"
            >
              <span>Notes</span>
            </button>
          )}

          {canJumpToCode && (
            <button
              type="button"
              className="flow-node-toolbar__btn"
              data-action="toolbar-jump-to-code"
              onClick={handleJumpToCode}
              title={`Open ${flowNode.file}:${flowNode.line} in VS Code editor`}
            >
              <span>Jump to Code</span>
            </button>
          )}

          <button
            type="button"
            className="flow-node-toolbar__btn flow-node-toolbar__btn--danger"
            onClick={handleHideClick}
            title="Hide block from canvas"
          >
            <span>Hide</span>
          </button>
        </div>
      </NodeToolbar>

      {/* Input Port Handles (or fallback default target handle) */}
      {visibleInputs.length > 0 ? (
        visibleInputs.map((port, idx) => (
          <Handle
            key={`in:${port.name}:${idx}`}
            id={`in:${port.name}`}
            type="target"
            position={handlePos.target}
            className="flow-handle flow-handle--in"
            style={
              handlePos.isVertical
                ? { left: `${inputOffsets[idx] ?? 50}%` }
                : { top: `${inputOffsets[idx] ?? 50}%` }
            }
            title={formatInputPortTooltip(port)}
          />
        ))
      ) : (
        <Handle
          type="target"
          position={handlePos.target}
          className="flow-handle flow-handle--fallback"
        />
      )}

      {/* Header: kind badge, subkind (medium/close), diff / !API badges, child count */}
      <div className="flow-block__header">
        <span className="flow-block__kind" style={{ backgroundColor: badge.accent }}>
          {badge.text}
        </span>
        {zoomTier !== 'far' && flowNode.subkind && flowNode.subkind !== 'custom_group' && (
          <span className="flow-block__subkind" title={flowNode.subkind}>
            {flowNode.subkind}
          </span>
        )}

        <div className="flow-block__badges-right">
          {canJumpToCode && (
            <button
              type="button"
              className="nodrag nopan flow-block__jump-btn"
              data-action="jump-to-code"
              onClick={handleJumpToCode}
              title={`Open ${flowNode.file}:${flowNode.line} in VS Code editor`}
              aria-label={`Jump to code for ${flowNode.label}`}
            >
              ↗
            </button>
          )}
          {isCppPaired && (
            <span
              className="flow-block__cpp-badge"
              title={`Paired declaration: ${flowNode.declarationFile}:${flowNode.declarationLine ?? 1}\nUSR: ${flowNode.usr}`}
            >
              H↔CPP
            </span>
          )}
          {lensPillText && (
            <span
              className={`flow-block__lens-badge flow-block__lens-badge--${activeLens}`}
              title={`Active lens (${activeLens}): ${lensPillText}`}
            >
              {lensPillText}
            </span>
          )}
          {isPlannedGhost && (
            <span className="flow-block__planned-badge" title="Planned ghost block">
              PLANNED
            </span>
          )}
          {markedForRemoval && (
            <span className="flow-block__removal-badge" title="Marked for removal in blueprint">
              REMOVE
            </span>
          )}
          {intentNotes && intentNotes.length > 0 && (
            <span
              className="flow-block__note-badge"
              title={`${intentNotes.length} intent note(s)`}
            >
              📝 {intentNotes.length}
            </span>
          )}
          {activeSuggestions && activeSuggestions.length > 0 && (
            <span
              className="flow-block__suggestion-badge"
              title={`${activeSuggestions.length} active agent suggestion(s)`}
            >
              💡 {activeSuggestions.length}
            </span>
          )}
          {diffStatus && diffStatus !== 'unchanged' && (
            <span
              className={`flow-block__diff-badge flow-block__diff-badge--${diffStatus}`}
              title={`Diff status: ${diffStatus}`}
            >
              {diffStatus === 'added' ? '+ADD' : diffStatus === 'modified' ? '~MOD' : '-DEL'}
            </span>
          )}
          {isBreakingApi && (
            <span
              className="flow-block__breaking-badge"
              title={`Breaking contract change (${flowNode.diff?.incomingCallerCount ?? 0} incoming callers)`}
            >
              !API
            </span>
          )}
          {zoomTier !== 'far' && effectiveChildCount > 0 && (
            <span
              className="flow-block__children"
              title={`${effectiveChildCount} direct child nodes — double-click to drill in`}
            >
              +{effectiveChildCount}
            </span>
          )}
        </div>
      </div>

      {/* Block Label */}
      <div className="flow-block__label" title={flowNode.qualifiedName || flowNode.label}>
        {flowNode.label}
      </div>

      {/* Close tier: signature preview & docstring excerpt */}
      {zoomTier === 'close' && flowNode.signature && (
        <div className="flow-block__signature" title={flowNode.signature}>
          {flowNode.signature}
        </div>
      )}

      {zoomTier === 'close' && flowNode.docstring && (
        <p className="flow-block__docstring">{flowNode.docstring}</p>
      )}

      {/* Medium tier: compact typed port dots */}
      {zoomTier === 'medium' && hasPorts && (
        <div className="flow-block__ports-dots">
          <span className="flow-block__ports-dots-group" title={`${flowNode.inputs.length} input ports`}>
            {visibleInputs.map((port, idx) => (
              <span
                key={`dot-in-${port.name}-${idx}`}
                className="flow-block__port-dot flow-block__port-dot--in"
                title={formatInputPortTooltip(port)}
              />
            ))}
            {flowNode.inputs.length > 0 && <span>{flowNode.inputs.length} in</span>}
          </span>
          <span className="flow-block__ports-dots-group" title={`${flowNode.outputs.length} output ports`}>
            {flowNode.outputs.length > 0 && <span>{flowNode.outputs.length} out</span>}
            {visibleOutputs.map((port, idx) => (
              <span
                key={`dot-out-${port.name}-${idx}`}
                className="flow-block__port-dot flow-block__port-dot--out"
                title={formatOutputPortTooltip(port)}
              />
            ))}
          </span>
        </div>
      )}

      {/* Close tier: full FlowBlueprint-style named typed ports */}
      {zoomTier === 'close' && hasPorts && (
        <div className="flow-block__ports">
          <div className="flow-block__ports-col flow-block__ports-col--in">
            {visibleInputs.map((port, idx) => (
              <div
                key={`port-in-${port.name}-${idx}`}
                className="flow-block__port flow-block__port--in"
                title={formatInputPortTooltip(port)}
              >
                <span className="flow-block__port-dot flow-block__port-dot--in" />
                <span className="flow-block__port-name">{port.name}</span>
                {port.type && <span className="flow-block__port-type">{port.type}</span>}
              </div>
            ))}
            {hiddenInputsCount > 0 && (
              <span className="flow-block__ports-more">+{hiddenInputsCount} in</span>
            )}
          </div>

          <div className="flow-block__ports-col flow-block__ports-col--out">
            {visibleOutputs.map((port, idx) => (
              <div
                key={`port-out-${port.name}-${idx}`}
                className="flow-block__port flow-block__port--out"
                title={formatOutputPortTooltip(port)}
              >
                {port.type && <span className="flow-block__port-type">{port.type}</span>}
                <span className="flow-block__port-name">{port.name}</span>
                <span className="flow-block__port-dot flow-block__port-dot--out" />
              </div>
            ))}
            {hiddenOutputsCount > 0 && (
              <span className="flow-block__ports-more">+{hiddenOutputsCount} out</span>
            )}
          </div>
        </div>
      )}

      {/* Footer: external coupling, close-tier self.* state counts & unresolved calls */}
      {zoomTier !== 'far' && (
        <div className="flow-block__meta">
          <span
            className="flow-block__coupling"
            title={`External coupling: ${flowNode.metrics.externalInDegree} in / ${flowNode.metrics.externalOutDegree} out (Total: ${flowNode.metrics.inDegree} in / ${flowNode.metrics.outDegree} out)`}
          >
            <span>in:{flowNode.metrics.externalInDegree}</span>
            <span>out:{flowNode.metrics.externalOutDegree}</span>
          </span>

          {zoomTier === 'close' && hasStateAccess && (
            <span
              className="flow-block__state"
              title={`State reads (${flowNode.stateReads.length}): ${flowNode.stateReads.join(', ') || 'none'} | writes (${flowNode.stateWrites.length}): ${flowNode.stateWrites.join(', ') || 'none'}`}
            >
              self R:{flowNode.stateReads.length}/W:{flowNode.stateWrites.length}
            </span>
          )}

          {flowNode.unresolvedCalls.length > 0 && (
            <span
              className="flow-block__unresolved"
              title={`Unresolved calls: ${flowNode.unresolvedCalls.join(', ')}`}
            >
              ?{flowNode.unresolvedCalls.length}
            </span>
          )}
        </div>
      )}

      {/* Output Port Handles (or fallback default source handle) */}
      {visibleOutputs.length > 0 ? (
        visibleOutputs.map((port, idx) => (
          <Handle
            key={`out:${port.name}:${idx}`}
            id={`out:${port.name}`}
            type="source"
            position={handlePos.source}
            className="flow-handle flow-handle--out"
            style={
              handlePos.isVertical
                ? { left: `${outputOffsets[idx] ?? 50}%` }
                : { top: `${outputOffsets[idx] ?? 50}%` }
            }
            title={formatOutputPortTooltip(port)}
          />
        ))
      ) : (
        <Handle
          type="source"
          position={handlePos.source}
          className="flow-handle flow-handle--fallback"
        />
      )}
    </div>
  );
}

export const FlowBlockNode = memo(FlowBlockNodeComponent);
