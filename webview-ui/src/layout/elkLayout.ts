import ELK, { type ElkExtendedEdge, type ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { Edge, Node } from '@xyflow/react';
import {
  ROOT_LAYER_KEY,
  type AgentSuggestion,
  type BlockDiveBlueprint,
  type CustomGroup,
  type EdgeDiffStatus,
  type EdgeKind,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  type FolderFlowNode,
  type GhostBlock,
  type IsolationDirection,
  type IsolationMode,
  type LayerLayoutOverrides,
  type NoiseFilters,
  type RuleViolation,
} from '../types';
import {
  DEFAULT_LAYOUT_DIRECTION,
  DEFAULT_LAYOUT_SPACING,
  buildElkLayoutOptions,
  type LayoutDirection,
} from './layoutModes';
import {
  expandNodesWithKindVisibility,
  isContainerKindGroup,
  nodeKindToGroup,
  resolveKindVisibility,
  type KindVisibilityMap,
} from '../utils/kindVisibility';

export type IsolationRole = 'target' | 'upstream' | 'downstream' | 'unrelated';
export type EdgeIsolationRole = 'upstream' | 'downstream' | 'unrelated';
export type DiffProjectionFilter = 'all' | 'before' | 'after';

export interface ProjectionIsolationOptions {
  active: boolean;
  /** Target node ID (accepts either `targetNodeId` or `focusNodeId` from store). */
  targetNodeId?: string | null;
  focusNodeId?: string | null;
  /** Number of hops (`1`, `2`, ...) or `'all'` for full transitive chain. */
  hops: number | 'all';
  mode?: IsolationMode;
  direction?: IsolationDirection;
}

export interface ProjectLayerOptions {
  /** Number of nested hierarchy levels to render (default `1`). */
  depthHorizon?: number;
  /** User-defined virtual container groups keyed by group ID. */
  customGroups?: Record<string, CustomGroup>;
  /** Folder node IDs whose contents are pulled up into their parent layer. */
  flattenedFolderIds?: string[];
  /** Block Isolation Mode configuration. */
  isolation?: ProjectionIsolationOptions | null;
  /** Maximum number of nodes to render before truncating (default `100`; `Infinity` or `<= 0` disables). */
  maxItems?: number;
  /** Diff slice filter: `'before'` hides added items, `'after'` hides deleted/ghost items, `'all'` keeps all. */
  diffFilter?: DiffProjectionFilter;
  /** Node IDs dismissed during diff review (excludes dismissed deleted/ghost nodes and edges touching them). */
  dismissedDiffNodeIds?: string[];
  /** When true, marks unchanged nodes/edges so UI can dim them without extra store subscriptions. */
  diffChangesOnly?: boolean;
  /** When true, uses strict contract breaking detection in node/edge data. */
  strictContracts?: boolean;
  /** Optional v0.3 Design Mode blueprint overlay (ghost blocks, planned edges, removal marks, suggestions). */
  blueprint?: BlockDiveBlueprint | null;
  /** Optional per-kind visibility map (container kinds unwrap children; leaf kinds hide). */
  visibleKinds?: Partial<KindVisibilityMap>;
}

export interface FlowBlockNodeData extends Record<string, unknown> {
  flowNode: FlowNode;
  childCount: number;
  isCustomGroup?: boolean;
  isGroupContainer?: boolean;
  isolationRole?: IsolationRole;
  isolationMode?: IsolationMode;
  diffChangesOnly?: boolean;
  strictContracts?: boolean;
  /** v0.3 Design Mode metadata */
  isPlannedGhost?: boolean;
  markedForRemoval?: boolean;
  intentNotes?: string[];
  activeSuggestions?: AgentSuggestion[];
}

export interface FlowCanvasEdgeData extends Record<string, unknown> {
  kind: EdgeKind;
  isFeedback: boolean;
  weight: number;
  label?: string;
  diffStatus?: EdgeDiffStatus;
  isolationRole?: EdgeIsolationRole;
  isolationMode?: IsolationMode;
  throttleAnimations?: boolean;
  sourceLabel?: string;
  targetLabel?: string;
  diffChangesOnly?: boolean;
  strictContracts?: boolean;
  /** v0.3 Design Mode metadata */
  isPlannedEdge?: boolean;
  markedForRemoval?: boolean;
  /** v0.4 Guardrails & telemetry */
  violation?: RuleViolation;
  runtimeCount?: number;
}

export type FlowCanvasNode = Node<FlowBlockNodeData, 'flowBlock'>;
export type FlowCanvasEdge = Edge<FlowCanvasEdgeData>;

export interface ProjectedLayer {
  nodes: FlowNode[];
  edges: FlowEdge[];
  /** Number of nodes omitted by the large-layer guard (`0` if not truncated). */
  truncatedCount: number;
  /** True when `edges.length >= 50` so UI can throttle edge animations. */
  throttleAnimations: boolean;
  /** Immediate projected parent container ID for nested nodes when `depthHorizon > 1`. */
  parentByNodeId: Record<string, string>;
  /** IDs of projected nodes that act as expanded visual containers in this projection. */
  containerNodeIds: string[];
  /** IDs of virtual `custom_group` container nodes present in this projection. */
  customGroupIds: string[];
  /** Per-node isolation role when isolation mode is active. */
  nodeIsolationRoles: Record<string, IsolationRole>;
  /** Per-edge isolation role when isolation mode is active. */
  edgeIsolationRoles: Record<string, EdgeIsolationRole>;
  /** Active isolation mode (`'dim'` or `'solo'`), if isolation is active. */
  isolationMode?: IsolationMode;
  /** Active diff slice filter (`'all' | 'before' | 'after'`). */
  diffFilter: DiffProjectionFilter;
  /** Forwarded diff changes-only flag for dimming unchanged nodes/edges. */
  diffChangesOnly: boolean;
  /** Forwarded strict-contracts flag for breaking-contract highlighting. */
  strictContracts: boolean;
  /** v0.3 Design Mode blueprint annotations computed per projected node/edge. */
  plannedGhostIds?: string[];
  plannedEdgeIds?: string[];
  markedRemovalNodeIds?: string[];
  markedRemovalEdgeIds?: string[];
  intentNotesByNodeId?: Record<string, string[]>;
  suggestionsByNodeId?: Record<string, AgentSuggestion[]>;
}

/** Minimal input accepted by `computeElkLayout` (backwards-compatible with `{ nodes, edges }`). */
export type ProjectedLayerInput = Pick<ProjectedLayer, 'nodes' | 'edges'> &
  Partial<Omit<ProjectedLayer, 'nodes' | 'edges'>>;

export interface ComputeElkLayoutOptions {
  /** React Flow edge type to assign (defaults to `'smoothstep'`; pass `'flowEdge'` when registered). */
  edgeType?: string;
  /** Layout direction / algorithm mode (`'RIGHT' | 'DOWN' | 'UP' | 'FORCE'`). */
  layoutDirection?: LayoutDirection;
  /** Spacing / gravity multiplier (`0.5`–`2.5`, default `1.0`). */
  layoutSpacing?: number;
}

export interface ElkLayoutResult {
  nodes: FlowCanvasNode[];
  edges: FlowCanvasEdge[];
}

export const DEFAULT_MAX_LAYER_ITEMS = 100;
export const EDGE_ANIMATION_THROTTLE_THRESHOLD = 50;

const DEFAULT_NODE_WIDTH = 220;
const DEFAULT_NODE_HEIGHT = 76;
const CONTAINER_MIN_HEADER_Y = 40;
const CONTAINER_SIDE_PAD = 18;
const CONTAINER_PADDING = '[top=52,left=18,bottom=18,right=18]';

const elk = new ELK();

const LOGGING_LIBRARIES = new Set(['logging', 'loguru', 'structlog']);
const DUNDER_NAME_RE = /^__.+__$/;
const TEST_PATH_RE = /(^|\/)tests?(\/|$)/i;
const TEST_FILE_RE = /(^|\/)(test_[^/]+\.py|[^/]+_test\.py)$/i;

function isTestNode(node: FlowNode): boolean {
  const normalizedFile = (node.file || '').replace(/\\/g, '/');
  if (normalizedFile && (TEST_PATH_RE.test(normalizedFile) || TEST_FILE_RE.test(normalizedFile))) {
    return true;
  }
  if (node.kind === 'folder' && /^tests?$/i.test(node.label)) {
    return true;
  }
  if (
    node.kind === 'module' &&
    (/^test_/i.test(node.label) || /_test$/i.test(node.label))
  ) {
    return true;
  }
  return false;
}

function isDeletedGhostNode(node: FlowNode): boolean {
  return Boolean(node.isGhostDeleted || node.diff?.status === 'deleted');
}

function shouldExcludeByDiff(
  node: FlowNode,
  diffFilter: DiffProjectionFilter,
  dismissedSet: Set<string>
): boolean {
  if (diffFilter === 'before' && node.diff?.status === 'added') {
    return true;
  }
  if (diffFilter === 'after' && isDeletedGhostNode(node)) {
    return true;
  }
  if (dismissedSet.size > 0 && isDeletedGhostNode(node) && dismissedSet.has(node.id)) {
    return true;
  }
  return false;
}

function shouldExcludeEdgeByDiff(
  edge: FlowEdge,
  diffFilter: DiffProjectionFilter,
  dismissedDeletedIds: Set<string>
): boolean {
  if (diffFilter === 'before' && edge.diffStatus === 'added') {
    return true;
  }
  if (diffFilter === 'after' && edge.diffStatus === 'deleted') {
    return true;
  }
  if (
    dismissedDeletedIds.size > 0 &&
    (dismissedDeletedIds.has(edge.source) || dismissedDeletedIds.has(edge.target))
  ) {
    return true;
  }
  return false;
}

function shouldHideNode(
  node: FlowNode,
  filters: NoiseFilters,
  hiddenSet: Set<string>,
  diffFilter: DiffProjectionFilter = 'all',
  dismissedSet: Set<string> = new Set()
): boolean {
  if (shouldExcludeByDiff(node, diffFilter, dismissedSet)) {
    return true;
  }
  if (hiddenSet.has(node.id)) {
    return true;
  }
  if (filters.hideStdlib && node.kind === 'library' && node.subkind === 'stdlib') {
    return true;
  }
  if (filters.hideThirdParty && node.kind === 'library' && node.subkind === 'third_party') {
    return true;
  }
  if (
    filters.hideLogging &&
    ((node.kind === 'library' &&
      (LOGGING_LIBRARIES.has(node.label) || LOGGING_LIBRARIES.has(node.qualifiedName))) ||
      node.subkind === 'logging')
  ) {
    return true;
  }
  if (filters.hideIO && (node.kind === 'ext_input' || node.kind === 'ext_output')) {
    return true;
  }
  if (
    filters.hideDunders &&
    (node.kind === 'method' || node.kind === 'function') &&
    DUNDER_NAME_RE.test(node.label)
  ) {
    return true;
  }
  if (filters.hideTests && isTestNode(node)) {
    return true;
  }
  if (filters.minImportance > 0 && node.importance < filters.minImportance) {
    return true;
  }
  return false;
}

function indexAllNodes(nodes: FlowNode[], map: Map<string, FlowNode> = new Map()): Map<string, FlowNode> {
  for (const node of nodes) {
    map.set(node.id, node);
    if (node.children.length > 0) {
      indexAllNodes(node.children, map);
    }
  }
  return map;
}

function findNodeById(nodes: FlowNode[], id: string): FlowNode | null {
  for (const node of nodes) {
    if (node.id === id) {
      return node;
    }
    if (node.children.length > 0) {
      const found = findNodeById(node.children, id);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function expandFlattenedNodes(
  nodes: FlowNode[],
  flattenedSet: Set<string>,
  visited: Set<string> = new Set()
): FlowNode[] {
  if (flattenedSet.size === 0) {
    return nodes;
  }
  const result: FlowNode[] = [];
  for (const node of nodes) {
    if (
      node.kind === 'folder' &&
      flattenedSet.has(node.id) &&
      !visited.has(node.id)
    ) {
      visited.add(node.id);
      result.push(...expandFlattenedNodes(node.children, flattenedSet, visited));
    } else {
      result.push(node);
    }
  }
  return result;
}

function createVirtualCustomGroupNode(
  group: CustomGroup,
  members: FlowNode[],
  parentId: string | null
): FolderFlowNode {
  let loc = 0;
  let complexity = 0;
  let inDegree = 0;
  let outDegree = 0;
  let externalInDegree = 0;
  let externalOutDegree = 0;
  let maxImportance = 0;

  for (const m of members) {
    loc += m.metrics.loc;
    complexity += m.metrics.complexity;
    inDegree += m.metrics.inDegree;
    outDegree += m.metrics.outDegree;
    externalInDegree += m.metrics.externalInDegree;
    externalOutDegree += m.metrics.externalOutDegree;
    if (m.importance > maxImportance) {
      maxImportance = m.importance;
    }
  }

  return {
    id: group.id,
    parentId,
    label: group.label,
    qualifiedName: group.label,
    kind: 'folder',
    subkind: 'directory',
    file: members[0]?.file ?? '',
    line: 1,
    endLine: 1,
    col: 0,
    depth: members[0]?.depth ?? 0,
    importance: maxImportance,
    docstring: `Custom group (${members.length} items)`,
    signature: '',
    inputs: [],
    outputs: [],
    stateReads: [],
    stateWrites: [],
    calls: [],
    unresolvedCalls: [],
    metrics: {
      loc,
      complexity,
      inDegree,
      outDegree,
      externalInDegree,
      externalOutDegree,
    },
    children: members,
  };
}

function applyCustomGroups(
  layerNodes: FlowNode[],
  activeLayerId: string | null,
  customGroups: Record<string, CustomGroup> | undefined
): { nodes: FlowNode[]; customGroupIds: Set<string> } {
  const customGroupIds = new Set<string>();
  if (!customGroups) {
    return { nodes: layerNodes, customGroupIds };
  }

  const layerKey = activeLayerId ?? ROOT_LAYER_KEY;
  const relevantGroups = Object.values(customGroups).filter(
    (g) => g.parentLayerKey === layerKey && g.memberIds.length > 0
  );
  if (relevantGroups.length === 0) {
    return { nodes: layerNodes, customGroupIds };
  }

  const nodeById = new Map(layerNodes.map((n) => [n.id, n]));
  const claimedNodeIds = new Set<string>();
  const firstMemberIndexToGroup = new Map<number, FolderFlowNode>();

  for (const group of relevantGroups) {
    const members: FlowNode[] = [];
    let firstIndex = Infinity;
    for (const memberId of group.memberIds) {
      if (claimedNodeIds.has(memberId)) {
        continue;
      }
      const memberNode = nodeById.get(memberId);
      if (memberNode) {
        members.push(memberNode);
        const idx = layerNodes.indexOf(memberNode);
        if (idx >= 0 && idx < firstIndex) {
          firstIndex = idx;
        }
      }
    }
    if (members.length === 0) {
      continue;
    }
    for (const m of members) {
      claimedNodeIds.add(m.id);
    }
    const virtualNode = createVirtualCustomGroupNode(group, members, activeLayerId);
    customGroupIds.add(virtualNode.id);
    firstMemberIndexToGroup.set(firstIndex, virtualNode);
  }

  if (customGroupIds.size === 0) {
    return { nodes: layerNodes, customGroupIds };
  }

  const result: FlowNode[] = [];
  for (let i = 0; i < layerNodes.length; i++) {
    const groupNode = firstMemberIndexToGroup.get(i);
    if (groupNode) {
      result.push(groupNode);
    }
    const node = layerNodes[i]!;
    if (!claimedNodeIds.has(node.id)) {
      result.push(node);
    }
  }

  return { nodes: result, customGroupIds };
}

function buildHierarchicalAncestorMap(
  visibleNodes: FlowNode[],
  visibleSet: Set<string>,
  visibleKinds?: KindVisibilityMap | null
): Map<string, string> {
  const descendantToVisible = new Map<string, string>();

  function assign(node: FlowNode, nearestVisibleId: string): void {
    const isVisible = visibleSet.has(node.id);
    if (!isVisible && visibleKinds) {
      const grp = nodeKindToGroup(node.kind);
      if (!visibleKinds[grp] && !isContainerKindGroup(grp)) {
        // Hidden leaf kind: do not lift its edges onto an ancestor
        return;
      }
    }
    const activeVisible = isVisible ? node.id : nearestVisibleId;
    descendantToVisible.set(node.id, activeVisible);
    for (const child of node.children) {
      assign(child, activeVisible);
    }
  }

  // Start from top-level visible roots (those whose children may also be visible)
  for (const node of visibleNodes) {
    assign(node, node.id);
  }

  return descendantToVisible;
}

function computeIsolationRoles(
  nodes: FlowNode[],
  edges: FlowEdge[],
  isolation: ProjectionIsolationOptions,
  ancestorMap: Map<string, string>
): {
  nodeRoles: Record<string, IsolationRole>;
  edgeRoles: Record<string, EdgeIsolationRole>;
  resolvedTargetId: string | null;
} {
  const nodeRoles: Record<string, IsolationRole> = {};
  const edgeRoles: Record<string, EdgeIsolationRole> = {};

  const rawTargetId = isolation.targetNodeId ?? isolation.focusNodeId ?? null;
  if (!isolation.active || !rawTargetId) {
    return { nodeRoles, edgeRoles, resolvedTargetId: null };
  }

  const visibleIds = new Set(nodes.map((n) => n.id));
  const resolvedTargetId = visibleIds.has(rawTargetId)
    ? rawTargetId
    : (ancestorMap.get(rawTargetId) ?? null);

  if (!resolvedTargetId || !visibleIds.has(resolvedTargetId)) {
    for (const node of nodes) {
      nodeRoles[node.id] = 'unrelated';
    }
    for (const edge of edges) {
      edgeRoles[edge.id] = 'unrelated';
    }
    return { nodeRoles, edgeRoles, resolvedTargetId: null };
  }

  const maxHops =
    isolation.hops === 'all'
      ? Number.POSITIVE_INFINITY
      : Math.max(1, Math.floor(Number.isFinite(isolation.hops) ? isolation.hops : 1));
  const direction: IsolationDirection = isolation.direction ?? 'both';

  const incoming = new Map<string, Array<{ neighbor: string; edgeId: string }>>();
  const outgoing = new Map<string, Array<{ neighbor: string; edgeId: string }>>();

  for (const edge of edges) {
    const outList = outgoing.get(edge.source) ?? [];
    outList.push({ neighbor: edge.target, edgeId: edge.id });
    outgoing.set(edge.source, outList);

    const inList = incoming.get(edge.target) ?? [];
    inList.push({ neighbor: edge.source, edgeId: edge.id });
    incoming.set(edge.target, inList);
  }

  const upstreamNodes = new Set<string>();
  const upstreamEdges = new Set<string>();
  if (direction === 'both' || direction === 'upstream') {
    const visited = new Set<string>([resolvedTargetId]);
    const queue: Array<{ id: string; depth: number }> = [{ id: resolvedTargetId, depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth >= maxHops) {
        continue;
      }
      for (const link of incoming.get(current.id) ?? []) {
        upstreamEdges.add(link.edgeId);
        if (!visited.has(link.neighbor)) {
          visited.add(link.neighbor);
          upstreamNodes.add(link.neighbor);
          queue.push({ id: link.neighbor, depth: current.depth + 1 });
        }
      }
    }
  }

  const downstreamNodes = new Set<string>();
  const downstreamEdges = new Set<string>();
  if (direction === 'both' || direction === 'downstream') {
    const visited = new Set<string>([resolvedTargetId]);
    const queue: Array<{ id: string; depth: number }> = [{ id: resolvedTargetId, depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth >= maxHops) {
        continue;
      }
      for (const link of outgoing.get(current.id) ?? []) {
        downstreamEdges.add(link.edgeId);
        if (!visited.has(link.neighbor)) {
          visited.add(link.neighbor);
          downstreamNodes.add(link.neighbor);
          queue.push({ id: link.neighbor, depth: current.depth + 1 });
        }
      }
    }
  }

  for (const node of nodes) {
    if (node.id === resolvedTargetId) {
      nodeRoles[node.id] = 'target';
    } else if (upstreamNodes.has(node.id)) {
      nodeRoles[node.id] = 'upstream';
    } else if (downstreamNodes.has(node.id)) {
      nodeRoles[node.id] = 'downstream';
    } else {
      nodeRoles[node.id] = 'unrelated';
    }
  }

  for (const edge of edges) {
    if (upstreamEdges.has(edge.id)) {
      edgeRoles[edge.id] = 'upstream';
    } else if (downstreamEdges.has(edge.id)) {
      edgeRoles[edge.id] = 'downstream';
    } else {
      edgeRoles[edge.id] = 'unrelated';
    }
  }

  return { nodeRoles, edgeRoles, resolvedTargetId };
}

function ghostToFlowNode(ghost: GhostBlock): FlowNode {
  const base = {
    id: ghost.id,
    parentId: ghost.parentId,
    label: ghost.label,
    qualifiedName: ghost.qualifiedName || ghost.label,
    file: '',
    line: 0,
    endLine: 0,
    col: 0,
    depth: 0,
    importance: 0.75,
    docstring: ghost.notes.join('\n'),
    signature: '',
    inputs: ghost.inputs.map((i) => ({ ...i })),
    outputs: ghost.outputs.map((o) => ({ ...o })),
    stateReads: [],
    stateWrites: [],
    calls: [],
    unresolvedCalls: [],
    metrics: {
      loc: 0,
      complexity: 1,
      inDegree: 0,
      outDegree: 0,
      externalInDegree: 0,
      externalOutDegree: 0,
    },
    children: [],
  };
  if (ghost.kind === 'folder') {
    return { ...base, kind: 'folder', subkind: 'package' };
  }
  return { ...base, kind: ghost.kind, subkind: 'planned_ghost' };
}

/**
 * Projects a canonical recursive FlowGraph onto an active layer (`null` = depth 0 root),
 * supporting:
 * - Depth Horizon (`depthHorizon >= 1`) nested expansion
 * - Custom User Groups (`customGroups`) and Flattened Folders (`flattenedFolderIds`)
 * - Block Isolation Mode (`dim` / `solo`, 1-hop or full chain)
 * - Deterministic Large-Layer Guard (`maxItems`, default 100)
 * - Edge Animation Throttle metadata (`throttleAnimations` when >= 50 edges)
 */
export function projectLayerGraph(
  graph: FlowGraph,
  activeLayerId: string | null,
  noiseFilters: NoiseFilters,
  options: ProjectLayerOptions = {}
): ProjectedLayer {
  const depthHorizon = Math.max(1, Math.floor(options.depthHorizon ?? 1));
  const flattenedSet = new Set(options.flattenedFolderIds ?? []);
  const hiddenSet = new Set(noiseFilters.hiddenNodeIds);
  const diffFilter: DiffProjectionFilter = options.diffFilter ?? 'all';
  const dismissedSet = new Set(options.dismissedDiffNodeIds ?? []);
  const diffChangesOnly = Boolean(options.diffChangesOnly);
  const strictContracts = Boolean(options.strictContracts);

  // Track dismissed deleted/ghost node IDs across the whole graph so edges touching them are excluded
  const dismissedDeletedIds = new Set<string>();
  if (dismissedSet.size > 0) {
    const allIndexed = indexAllNodes(graph.nodes);
    for (const id of dismissedSet) {
      const candidate = allIndexed.get(id);
      if (candidate && isDeletedGhostNode(candidate)) {
        dismissedDeletedIds.add(id);
      }
    }
  }

  // Resolve raw top-level nodes for the active layer (supporting drilling into a CustomGroup)
  let rawTopNodes: FlowNode[];
  if (activeLayerId === null) {
    rawTopNodes = graph.nodes;
  } else {
    const matchingCustomGroup = options.customGroups?.[activeLayerId];
    if (matchingCustomGroup) {
      const allById = indexAllNodes(graph.nodes);
      rawTopNodes = matchingCustomGroup.memberIds
        .map((id) => allById.get(id))
        .filter((n): n is FlowNode => n !== undefined);
    } else {
      rawTopNodes = findNodeById(graph.nodes, activeLayerId)?.children ?? [];
    }
  }

  // 1. Expand flattened folders & per-kind visibility at the current layer
  const resolvedKinds = options.visibleKinds ? resolveKindVisibility(options.visibleKinds) : null;
  const expandedTopNodes = resolvedKinds
    ? expandNodesWithKindVisibility(rawTopNodes, resolvedKinds, flattenedSet)
    : expandFlattenedNodes(rawTopNodes, flattenedSet);

  // 2. Apply noise filters & diff slicing at the top level
  const filteredTopNodes = expandedTopNodes.filter(
    (node) => !shouldHideNode(node, noiseFilters, hiddenSet, diffFilter, dismissedSet)
  );

  // 2b. Inject v0.3 planned Ghost Blocks belonging to the active layer
  const blueprint = options.blueprint ?? null;
  const plannedGhostIdSet = new Set<string>();
  const ghostTopNodes: FlowNode[] = [];
  if (blueprint && blueprint.ghostBlocks.length > 0) {
    for (const ghost of blueprint.ghostBlocks) {
      if ((ghost.parentId ?? null) === activeLayerId) {
        plannedGhostIdSet.add(ghost.id);
        ghostTopNodes.push(ghostToFlowNode(ghost));
      }
    }
  }
  const combinedTopNodes =
    ghostTopNodes.length > 0 ? [...filteredTopNodes, ...ghostTopNodes] : filteredTopNodes;

  // 3. Apply custom groups belonging to this layer
  const { nodes: groupedTopNodes, customGroupIds } = applyCustomGroups(
    combinedTopNodes,
    activeLayerId,
    options.customGroups
  );

  // 4. Expand descendants up to `depthHorizon` (parent-before-child topological order)
  const visibleNodes: FlowNode[] = [];
  const parentByNodeId: Record<string, string> = {};
  const containerSet = new Set<string>();

  function collectLevel(nodesAtLevel: FlowNode[], currentDepth: number, projectedParentId: string | null): void {
    for (const node of nodesAtLevel) {
      visibleNodes.push(node);
      if (projectedParentId !== null) {
        parentByNodeId[node.id] = projectedParentId;
      }

      if (currentDepth < depthHorizon && node.children.length > 0) {
        const expandedChildren = resolvedKinds
          ? expandNodesWithKindVisibility(node.children, resolvedKinds, flattenedSet)
          : expandFlattenedNodes(node.children, flattenedSet);
        const visibleChildren = expandedChildren.filter(
          (child) => !shouldHideNode(child, noiseFilters, hiddenSet, diffFilter, dismissedSet)
        );
        if (visibleChildren.length > 0) {
          containerSet.add(node.id);
          collectLevel(visibleChildren, currentDepth + 1, node.id);
        }
      }
    }
  }

  collectLevel(groupedTopNodes, 1, null);

  // 5. Large-layer guard (deterministic cap prioritizing higher `importance`)
  const maxItems =
    options.maxItems === undefined
      ? DEFAULT_MAX_LAYER_ITEMS
      : options.maxItems <= 0
        ? Number.POSITIVE_INFINITY
        : options.maxItems;

  let truncatedCount = 0;
  let finalNodes = visibleNodes;
  const isolationTargetHint = options.isolation?.active
    ? (options.isolation.targetNodeId ?? options.isolation.focusNodeId ?? null)
    : null;

  if (visibleNodes.length > maxItems) {
    truncatedCount = visibleNodes.length - maxItems;
    const ranked = [...visibleNodes].sort((a, b) => {
      if (isolationTargetHint) {
        if (a.id === isolationTargetHint) return -1;
        if (b.id === isolationTargetHint) return 1;
      }
      if (b.importance !== a.importance) {
        return b.importance - a.importance;
      }
      return a.id.localeCompare(b.id);
    });

    const keepIds = new Set(ranked.slice(0, maxItems).map((n) => n.id));
    // Ensure any kept child's projected parent is also kept (replacing lowest-ranked non-ancestor if needed)
    for (const id of Array.from(keepIds)) {
      let p = parentByNodeId[id];
      while (p) {
        keepIds.add(p);
        p = parentByNodeId[p];
      }
    }
    finalNodes = visibleNodes.filter((n) => keepIds.has(n.id));
    truncatedCount = Math.max(0, visibleNodes.length - finalNodes.length);
  }

  const finalNodeIdSet = new Set(finalNodes.map((n) => n.id));

  // Clean up parentByNodeId & containerSet after any truncation
  for (const childId of Object.keys(parentByNodeId)) {
    const parentId = parentByNodeId[childId];
    if (!finalNodeIdSet.has(childId) || !parentId || !finalNodeIdSet.has(parentId)) {
      delete parentByNodeId[childId];
    }
  }
  const activeContainers = new Set<string>(Object.values(parentByNodeId));

  // 6. Build ancestor map for edge lifting
  const ancestorMap = buildHierarchicalAncestorMap(finalNodes, finalNodeIdSet, resolvedKinds);
  const finalNodeById = new Map(finalNodes.map((n) => [n.id, n]));

  // 7. Lift & merge edges
  const mergedEdges = new Map<string, FlowEdge>();
  for (const edge of graph.edges) {
    if (!noiseFilters.edgeKinds[edge.kind]) {
      continue;
    }
    if (shouldExcludeEdgeByDiff(edge, diffFilter, dismissedDeletedIds)) {
      continue;
    }

    const liftedSource = ancestorMap.get(edge.source);
    const liftedTarget = ancestorMap.get(edge.target);
    if (!liftedSource || !liftedTarget) {
      continue;
    }

    if (liftedSource === liftedTarget && !edge.is_feedback) {
      continue;
    }

    const mergeKey = `${liftedSource}::${liftedTarget}::${edge.kind}::${edge.is_feedback ? '1' : '0'}::${edge.diffStatus ?? 'none'}`;
    const existing = mergedEdges.get(mergeKey);
    if (existing) {
      existing.weight += edge.weight;
      if (!existing.label && edge.label) {
        existing.label = edge.label;
      }
      if (edge.violation) {
        if (!existing.violation || (existing.violation.severity !== 'error' && edge.violation.severity === 'error')) {
          existing.violation = edge.violation;
        }
      }
      if (typeof edge.runtimeCount === 'number' && edge.runtimeCount > 0) {
        existing.runtimeCount = (existing.runtimeCount ?? 0) + edge.runtimeCount;
      }
    } else {
      mergedEdges.set(mergeKey, {
        ...edge,
        id: `lifted:${mergeKey}`,
        source: liftedSource,
        target: liftedTarget,
      });
    }
  }

  let finalEdges = Array.from(mergedEdges.values()).map((edge) => {
    const srcNode = finalNodeById.get(edge.source);
    const tgtNode = finalNodeById.get(edge.target);
    const isFileOrFolderPair =
      srcNode &&
      tgtNode &&
      (srcNode.kind === 'module' || srcNode.kind === 'folder') &&
      (tgtNode.kind === 'module' || tgtNode.kind === 'folder');
    if (isFileOrFolderPair && edge.weight > 1) {
      if (edge.kind === 'call_flow') {
        return { ...edge, label: `${edge.weight} calls` };
      }
      if (edge.kind === 'library_feed') {
        return { ...edge, label: `${edge.weight} imports` };
      }
    }
    return edge;
  });

  // 7b. Inject v0.3 planned edges whose endpoints are visible (or lift into visible ancestors)
  const plannedEdgeIdSet = new Set<string>();
  if (blueprint && blueprint.plannedEdges.length > 0) {
    for (const pe of blueprint.plannedEdges) {
      const liftedSource = finalNodeIdSet.has(pe.source)
        ? pe.source
        : ancestorMap.get(pe.source);
      const liftedTarget = finalNodeIdSet.has(pe.target)
        ? pe.target
        : ancestorMap.get(pe.target);
      if (!liftedSource || !liftedTarget) {
        continue;
      }
      if (liftedSource === liftedTarget) {
        continue;
      }
      plannedEdgeIdSet.add(pe.id);
      const validKind: EdgeKind = (
        ['library_feed', 'call_flow', 'state_feedback', 'io_sink', 'control_flow'].includes(pe.kind)
          ? pe.kind
          : 'call_flow'
      ) as EdgeKind;
      finalEdges.push({
        id: pe.id,
        source: liftedSource,
        target: liftedTarget,
        kind: validKind,
        label: pe.label || '',
        is_feedback: false,
        weight: 1,
        metadata: { planned: true, note: pe.note },
      });
    }
  }

  // Compute v0.3 blueprint annotation maps for visible nodes/edges
  const markedRemovalNodeIds: string[] = [];
  const markedRemovalEdgeIds: string[] = [];
  const intentNotesByNodeId: Record<string, string[]> = {};
  const suggestionsByNodeId: Record<string, AgentSuggestion[]> = {};

  if (blueprint) {
    for (const nid of blueprint.removalMarks.nodeIds) {
      if (finalNodeIdSet.has(nid)) {
        markedRemovalNodeIds.push(nid);
      }
    }
    const finalEdgeIdSet = new Set(finalEdges.map((e) => e.id));
    for (const eid of blueprint.removalMarks.edgeIds) {
      if (finalEdgeIdSet.has(eid)) {
        markedRemovalEdgeIds.push(eid);
      } else {
        for (const fe of finalEdges) {
          if (fe.metadata?.originalEdgeId === eid && !markedRemovalEdgeIds.includes(fe.id)) {
            markedRemovalEdgeIds.push(fe.id);
          }
        }
      }
    }
    for (const [nid, notes] of Object.entries(blueprint.intentNotes)) {
      if (finalNodeIdSet.has(nid) && notes.length > 0) {
        intentNotesByNodeId[nid] = [...notes];
      }
    }
    for (const sug of blueprint.suggestions) {
      if (!sug.visible || sug.dismissed) {
        continue;
      }
      for (const tid of sug.targetNodeIds) {
        if (!finalNodeIdSet.has(tid)) continue;
        const list = suggestionsByNodeId[tid] ?? [];
        list.push(sug);
        suggestionsByNodeId[tid] = list;
      }
    }
  }

  // 8. Block Isolation Mode
  let nodeIsolationRoles: Record<string, IsolationRole> = {};
  let edgeIsolationRoles: Record<string, EdgeIsolationRole> = {};
  let isolationMode: IsolationMode | undefined;

  if (options.isolation?.active) {
    isolationMode = options.isolation.mode ?? 'dim';
    const { nodeRoles, edgeRoles } = computeIsolationRoles(
      finalNodes,
      finalEdges,
      options.isolation,
      ancestorMap
    );
    nodeIsolationRoles = nodeRoles;
    edgeIsolationRoles = edgeRoles;

    if (isolationMode === 'solo') {
      const keptIds = new Set<string>();
      for (const node of finalNodes) {
        if (nodeRoles[node.id] && nodeRoles[node.id] !== 'unrelated') {
          keptIds.add(node.id);
          let p = parentByNodeId[node.id];
          while (p) {
            keptIds.add(p);
            p = parentByNodeId[p];
          }
        }
      }

      finalNodes = finalNodes.filter((n) => keptIds.has(n.id));
      finalEdges = finalEdges.filter(
        (e) =>
          edgeRoles[e.id] !== 'unrelated' &&
          keptIds.has(e.source) &&
          keptIds.has(e.target)
      );

      for (const childId of Object.keys(parentByNodeId)) {
        const parentId = parentByNodeId[childId];
        if (!keptIds.has(childId) || !parentId || !keptIds.has(parentId)) {
          delete parentByNodeId[childId];
        }
      }
    }
  }

  const finalContainerIds = Array.from(new Set(Object.values(parentByNodeId))).filter((id) =>
    activeContainers.has(id)
  );
  const finalCustomGroupIds = Array.from(customGroupIds).filter((id) =>
    finalNodes.some((n) => n.id === id)
  );

  return {
    nodes: finalNodes,
    edges: finalEdges,
    truncatedCount,
    throttleAnimations: finalEdges.length >= EDGE_ANIMATION_THROTTLE_THRESHOLD,
    parentByNodeId,
    containerNodeIds: finalContainerIds,
    customGroupIds: finalCustomGroupIds,
    nodeIsolationRoles,
    edgeIsolationRoles,
    isolationMode,
    diffFilter,
    diffChangesOnly,
    strictContracts,
    plannedGhostIds: Array.from(plannedGhostIdSet),
    plannedEdgeIds: Array.from(plannedEdgeIdSet),
    markedRemovalNodeIds,
    markedRemovalEdgeIds,
    intentNotesByNodeId,
    suggestionsByNodeId,
  };
}

function edgeColor(kind: EdgeKind, isFeedback: boolean): string {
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

/**
 * Builds the pure JSON-serializable ELK input graph for a projected layer.
 * Shared by both main-thread `computeElkLayout` and Web Worker `computeElkLayoutAsync`.
 */
export function buildElkGraph(
  projected: ProjectedLayerInput,
  overrides: LayerLayoutOverrides = {},
  options: ComputeElkLayoutOptions = {}
): ElkNode {
  const parentByNodeId = projected.parentByNodeId ?? {};
  const containerSet = new Set(projected.containerNodeIds ?? Object.values(parentByNodeId));
  const hasHierarchy = containerSet.size > 0;
  const isSoloIsolation = projected.isolationMode === 'solo';
  const nodeRoles = projected.nodeIsolationRoles ?? {};
  const direction = options.layoutDirection ?? DEFAULT_LAYOUT_DIRECTION;
  const spacing = options.layoutSpacing ?? DEFAULT_LAYOUT_SPACING;

  // Group children by their projected parent
  const childrenByParent = new Map<string | null, FlowNode[]>();
  for (const node of projected.nodes) {
    const parentId = parentByNodeId[node.id] ?? null;
    const list = childrenByParent.get(parentId) ?? [];
    list.push(node);
    childrenByParent.set(parentId, list);
  }

  const projectedNodeById = new Map(projected.nodes.map((n) => [n.id, n]));

  function toElkNode(node: FlowNode): ElkNode {
    const manual = overrides[node.id];
    const nestedChildren = childrenByParent.get(node.id) ?? [];

    if (nestedChildren.length > 0) {
      return {
        id: node.id,
        layoutOptions: buildElkLayoutOptions({
          direction,
          spacing,
          isSoloIsolation,
          isContainer: true,
          padding: CONTAINER_PADDING,
        }),
        children: nestedChildren.map(toElkNode),
      };
    }

    const leafOpts: Record<string, string> = {};
    if (direction !== 'FORCE') {
      if (node.kind === 'ext_input') {
        leafOpts['elk.layered.layering.layerConstraint'] = 'FIRST_SEPARATE';
      } else if (node.kind === 'ext_output') {
        leafOpts['elk.layered.layering.layerConstraint'] = 'LAST_SEPARATE';
      }
    }

    const elkNode: ElkNode = {
      id: node.id,
      width: manual?.width ?? DEFAULT_NODE_WIDTH,
      height: manual?.height ?? DEFAULT_NODE_HEIGHT,
    };
    if (Object.keys(leafOpts).length > 0) {
      elkNode.layoutOptions = leafOpts;
    }
    return elkNode;
  }

  const topLevelNodes = childrenByParent.get(null) ?? [];
  const elkChildren: ElkNode[] = topLevelNodes.map(toElkNode);

  // Filter edges for ELK rank assignment:
  // - Exclude self-loops (ELK layered handles non-self-loops cleanest)
  // - Orient edges as IN -> consumer and producer -> OUT for strict layering
  // - In solo isolation mode, omit feedback/reverse edges so left-to-right rank
  //   strictly orders Inputs (upstream) -> Selected Block (target) -> Outputs (downstream).
  const elkEdges: ElkExtendedEdge[] = projected.edges
    .filter((edge) => {
      if (edge.source === edge.target) {
        return false;
      }
      if (isSoloIsolation) {
        if (edge.is_feedback) {
          return false;
        }
        const srcRole = nodeRoles[edge.source];
        const tgtRole = nodeRoles[edge.target];
        if (srcRole === 'downstream' && (tgtRole === 'target' || tgtRole === 'upstream')) {
          return false;
        }
        if (srcRole === 'target' && tgtRole === 'upstream') {
          return false;
        }
      }
      return true;
    })
    .map((edge) => {
      const srcNode = projectedNodeById.get(edge.source);
      const tgtNode = projectedNodeById.get(edge.target);
      const shouldReverse =
        (srcNode?.kind === 'ext_output' && tgtNode?.kind !== 'ext_output') ||
        (tgtNode?.kind === 'ext_input' && srcNode?.kind !== 'ext_input');
      const e: ElkExtendedEdge = {
        id: edge.id,
        sources: [shouldReverse ? edge.target : edge.source],
        targets: [shouldReverse ? edge.source : edge.target],
      };
      if (edge.label) {
        e.labels = [
          {
            text: edge.label,
            width: Math.min(180, Math.max(36, edge.label.length * 6 + 16)),
            height: 20,
          },
        ];
      }
      return e;
    });

  const rootLayoutOptions = buildElkLayoutOptions({
    direction,
    spacing,
    isSoloIsolation,
    hasHierarchy,
    isContainer: false,
  });

  return {
    id: 'root',
    layoutOptions: rootLayoutOptions,
    children: elkChildren,
    edges: elkEdges,
  };
}

/**
 * Converts a laid-out ELK tree back into React Flow nodes and edges,
 * preserving parent-before-child ordering and applying manual overrides.
 */
export function materializeElkLayout(
  projected: ProjectedLayerInput,
  laidOut: ElkNode,
  overrides: LayerLayoutOverrides = {},
  options: ComputeElkLayoutOptions = {}
): ElkLayoutResult {
  const positionById = new Map<string, { x: number; y: number; width: number; height: number }>();

  function collectPositions(node: ElkNode): void {
    for (const child of node.children ?? []) {
      positionById.set(child.id, {
        x: child.x ?? 0,
        y: child.y ?? 0,
        width: child.width ?? DEFAULT_NODE_WIDTH,
        height: child.height ?? DEFAULT_NODE_HEIGHT,
      });
      if (child.children && child.children.length > 0) {
        collectPositions(child);
      }
    }
  }

  collectPositions(laidOut);

  const parentByNodeId = projected.parentByNodeId ?? {};
  const containerSet = new Set(projected.containerNodeIds ?? Object.values(parentByNodeId));
  const customGroupSet = new Set(projected.customGroupIds ?? []);
  const plannedGhostSet = new Set(projected.plannedGhostIds ?? []);
  const plannedEdgeSet = new Set(projected.plannedEdgeIds ?? []);
  const markedRemovalNodeSet = new Set(projected.markedRemovalNodeIds ?? []);
  const markedRemovalEdgeSet = new Set(projected.markedRemovalEdgeIds ?? []);
  const intentNotesByNodeId = projected.intentNotesByNodeId ?? {};
  const suggestionsByNodeId = projected.suggestionsByNodeId ?? {};
  const nodeRoles = projected.nodeIsolationRoles ?? {};
  const edgeRoles = projected.edgeIsolationRoles ?? {};
  const isolationMode = projected.isolationMode;
  const diffChangesOnly = projected.diffChangesOnly;
  const strictContracts = projected.strictContracts;
  const throttleAnimations =
    projected.throttleAnimations ?? projected.edges.length >= EDGE_ANIMATION_THROTTLE_THRESHOLD;
  const edgeType = options.edgeType ?? 'smoothstep';

  const labelByNodeId = new Map(projected.nodes.map((n) => [n.id, n.label]));

  const rfNodes: FlowCanvasNode[] = projected.nodes.map((flowNode) => {
    const autoPos = positionById.get(flowNode.id) ?? {
      x: 0,
      y: 0,
      width: DEFAULT_NODE_WIDTH,
      height: DEFAULT_NODE_HEIGHT,
    };
    const manual = overrides[flowNode.id];
    const hasManualPos =
      typeof manual?.x === 'number' &&
      Number.isFinite(manual.x) &&
      typeof manual?.y === 'number' &&
      Number.isFinite(manual.y);

    const isContainer = containerSet.has(flowNode.id);
    const parentId = parentByNodeId[flowNode.id];

    const rfNode: FlowCanvasNode = {
      id: flowNode.id,
      type: 'flowBlock',
      position: {
        x: hasManualPos ? manual.x! : autoPos.x,
        y: hasManualPos ? manual.y! : autoPos.y,
      },
      data: {
        flowNode,
        childCount: flowNode.children.length,
        isCustomGroup: customGroupSet.has(flowNode.id) || undefined,
        isGroupContainer: isContainer || undefined,
        isolationRole: nodeRoles[flowNode.id],
        isolationMode,
        diffChangesOnly,
        strictContracts,
        isPlannedGhost: plannedGhostSet.has(flowNode.id) || undefined,
        markedForRemoval: markedRemovalNodeSet.has(flowNode.id) || undefined,
        intentNotes: intentNotesByNodeId[flowNode.id],
        activeSuggestions: suggestionsByNodeId[flowNode.id],
      },
      style: isContainer
        ? {
            width: manual?.width ?? autoPos.width,
            height: manual?.height ?? autoPos.height,
          }
        : {
            width: manual?.width ?? autoPos.width,
            minHeight: manual?.height ?? autoPos.height,
          },
    };

    if (parentId) {
      rfNode.parentId = parentId;
      rfNode.extent = 'parent';
    }

    return rfNode;
  });

  // Post-pass: guarantee every child node sits strictly inside its parent container
  // below the header bar (x >= 0, y >= 40, x + w <= parent.w, y + h <= parent.h).
  const rfById = new Map(rfNodes.map((n) => [n.id, n]));
  const childrenMap = new Map<string, FlowCanvasNode[]>();
  for (const n of rfNodes) {
    if (n.parentId && rfById.has(n.parentId)) {
      const list = childrenMap.get(n.parentId) ?? [];
      list.push(n);
      childrenMap.set(n.parentId, list);
    }
  }
  const visitedPad = new Set<string>();
  function enforceParentBounds(nodeId: string): void {
    if (visitedPad.has(nodeId)) return;
    visitedPad.add(nodeId);
    const kids = childrenMap.get(nodeId);
    const parent = rfById.get(nodeId);
    if (!kids || !parent || kids.length === 0) return;
    for (const k of kids) {
      enforceParentBounds(k.id);
    }
    let minX = Infinity;
    let minY = Infinity;
    for (const k of kids) {
      minX = Math.min(minX, k.position.x);
      minY = Math.min(minY, k.position.y);
    }
    const shiftX = minX < 0 ? -minX + CONTAINER_SIDE_PAD : 0;
    const shiftY = minY < CONTAINER_MIN_HEADER_Y ? CONTAINER_MIN_HEADER_Y - minY : 0;
    let maxRight = 0;
    let maxBottom = 0;
    for (const k of kids) {
      if (shiftX !== 0 || shiftY !== 0) {
        k.position = {
          x: k.position.x + shiftX,
          y: k.position.y + shiftY,
        };
      }
      const kw = typeof k.style?.width === 'number' ? k.style.width : DEFAULT_NODE_WIDTH;
      const kh =
        typeof k.style?.height === 'number'
          ? k.style.height
          : typeof k.style?.minHeight === 'number'
            ? k.style.minHeight
            : DEFAULT_NODE_HEIGHT;
      maxRight = Math.max(maxRight, k.position.x + kw + CONTAINER_SIDE_PAD);
      maxBottom = Math.max(maxBottom, k.position.y + kh + CONTAINER_SIDE_PAD);
    }
    const curW = typeof parent.style?.width === 'number' ? parent.style.width : DEFAULT_NODE_WIDTH;
    const curH = typeof parent.style?.height === 'number' ? parent.style.height : DEFAULT_NODE_HEIGHT;
    parent.style = {
      ...parent.style,
      width: Math.max(curW, maxRight),
      height: Math.max(curH, maxBottom),
    };
  }
  for (const parentId of childrenMap.keys()) {
    enforceParentBounds(parentId);
  }

  // Top-level sibling overlap guard (guarantees no two MOD/DIR/top-level boxes overlap)
  const direction = options.layoutDirection ?? DEFAULT_LAYOUT_DIRECTION;
  const spacing = options.layoutSpacing ?? DEFAULT_LAYOUT_SPACING;
  const overlapGap = Math.max(16, Math.round(32 * spacing));
  const topNodes = rfNodes
    .filter((n) => !n.parentId)
    .sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y || a.id.localeCompare(b.id));

  const nodeSize = (n: FlowCanvasNode) => ({
    w: typeof n.style?.width === 'number' ? n.style.width : DEFAULT_NODE_WIDTH,
    h:
      typeof n.style?.height === 'number'
        ? n.style.height
        : typeof n.style?.minHeight === 'number'
          ? n.style.minHeight
          : DEFAULT_NODE_HEIGHT,
  });

  const pushVertical = direction === 'RIGHT' || direction === 'FORCE';
  for (let pass = 0; pass < 8; pass += 1) {
    let moved = false;
    for (let i = 0; i < topNodes.length; i += 1) {
      const a = topNodes[i]!;
      const sa = nodeSize(a);
      for (let j = i + 1; j < topNodes.length; j += 1) {
        const b = topNodes[j]!;
        const sb = nodeSize(b);
        const overlapX = a.position.x < b.position.x + sb.w + overlapGap && a.position.x + sa.w + overlapGap > b.position.x;
        const overlapY = a.position.y < b.position.y + sb.h + overlapGap && a.position.y + sa.h + overlapGap > b.position.y;
        if (overlapX && overlapY) {
          if (pushVertical) {
            b.position = { x: b.position.x, y: a.position.y + sa.h + overlapGap };
          } else {
            b.position = { x: a.position.x + sa.w + overlapGap, y: b.position.y };
          }
          moved = true;
        }
      }
    }
    if (!moved) break;
  }

  const rfEdges: FlowCanvasEdge[] = projected.edges.map((flowEdge) => {
    const stroke = edgeColor(flowEdge.kind, flowEdge.is_feedback);
    const labelText =
      flowEdge.weight > 1
        ? flowEdge.label
          ? `${flowEdge.label} (×${flowEdge.weight})`
          : `×${flowEdge.weight}`
        : flowEdge.label || undefined;

    return {
      id: flowEdge.id,
      source: flowEdge.source,
      target: flowEdge.target,
      type: edgeType,
      animated: !throttleAnimations && flowEdge.is_feedback,
      label: labelText,
      style: {
        stroke,
        strokeWidth: Math.min(3.5, 1.5 + Math.log2(flowEdge.weight)),
        strokeDasharray: flowEdge.is_feedback ? '6 4' : undefined,
      },
      labelStyle: {
        fill: '#cbd5e1',
        fontSize: 10,
      },
      labelBgStyle: {
        fill: '#0f172a',
        fillOpacity: 0.85,
      },
      data: {
        kind: flowEdge.kind,
        isFeedback: flowEdge.is_feedback,
        weight: flowEdge.weight,
        label: flowEdge.label || undefined,
        diffStatus: flowEdge.diffStatus,
        isolationRole: edgeRoles[flowEdge.id],
        isolationMode,
        throttleAnimations,
        sourceLabel: labelByNodeId.get(flowEdge.source),
        targetLabel: labelByNodeId.get(flowEdge.target),
        diffChangesOnly,
        strictContracts,
        isPlannedEdge: plannedEdgeSet.has(flowEdge.id) || undefined,
        markedForRemoval: markedRemovalEdgeSet.has(flowEdge.id) || undefined,
        violation: flowEdge.violation,
        runtimeCount: flowEdge.runtimeCount,
      },
    };
  });

  return { nodes: rfNodes, edges: rfEdges };
}

/**
 * Runs ELK.js layout on the main thread (used directly or as fallback when Web Workers
 * are unavailable, such as in Node/Vitest or restricted CSP environments).
 */
export async function computeElkLayout(
  projected: ProjectedLayerInput,
  overrides: LayerLayoutOverrides = {},
  options: ComputeElkLayoutOptions = {}
): Promise<ElkLayoutResult> {
  if (projected.nodes.length === 0) {
    return { nodes: [], edges: [] };
  }

  const elkGraph = buildElkGraph(projected, overrides, options);
  const laidOut = await elk.layout(elkGraph);
  return materializeElkLayout(projected, laidOut, overrides, options);
}

/**
 * Extracts position/size overrides from a computed ELK layout so Before/After
 * side-by-side diff panes can share identical coordinates for matching blocks.
 */
export function extractLayoutPositionOverrides(
  nodes: readonly FlowCanvasNode[]
): LayerLayoutOverrides {
  const overrides: LayerLayoutOverrides = {};
  for (const node of nodes) {
    const width = typeof node.style?.width === 'number' ? node.style.width : undefined;
    const height =
      typeof node.style?.height === 'number'
        ? node.style.height
        : typeof node.style?.minHeight === 'number'
          ? node.style.minHeight
          : undefined;
    overrides[node.id] = {
      x: node.position.x,
      y: node.position.y,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    };
  }
  return overrides;
}

/**
 * Synchronously overlays manual position overrides and selection state onto
 * previously computed ELK nodes without re-running ELK layout.
 */
export function applyNodeOverridesAndSelection(
  baseNodes: FlowCanvasNode[],
  overrides: LayerLayoutOverrides = {},
  selectedNodeId: string | null = null
): FlowCanvasNode[] {
  return baseNodes.map((node) => {
    const manual = overrides[node.id];
    const hasManualPos =
      typeof manual?.x === 'number' &&
      Number.isFinite(manual.x) &&
      typeof manual?.y === 'number' &&
      Number.isFinite(manual.y);

    return {
      ...node,
      selected: node.id === selectedNodeId,
      position: hasManualPos
        ? { x: manual.x!, y: manual.y! }
        : { x: node.position.x, y: node.position.y },
    };
  });
}
