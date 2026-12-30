import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  applyNodeChanges,
  type Connection,
  type NodeChange,
  type OnNodeDrag,
  type OnSelectionChangeParams,
  type ReactFlowInstance,
  type Viewport,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { computeElkLayoutAsync, isLayoutCancelledError } from '../layout/elkClient';
import {
  applyNodeOverridesAndSelection,
  projectLayerGraph,
  type FlowCanvasEdge,
  type FlowCanvasNode,
} from '../layout/elkLayout';
import { layerKeyOf, useFlowStore } from '../store/useFlowStore';
import { FlowBlockNode } from './FlowBlockNode';
import { FlowEdge, type FlowCustomRFEdge } from './FlowEdge';
import { HoverDetailCard } from './HoverDetailCard';

const nodeTypes = {
  flowBlock: FlowBlockNode,
};

const edgeTypes = {
  flowEdge: FlowEdge,
};

export interface FlowCanvasProps {
  canvasContainerRef?: React.RefObject<HTMLDivElement | null>;
  fitTrigger?: number;
  onSelectionChange?: (selectedIds: string[]) => void;
}

function computeSizeSignature(
  overrides: Record<string, { width?: number; height?: number }> | undefined
): string {
  if (!overrides) {
    return '';
  }
  return Object.entries(overrides)
    .filter(([, entry]) => entry.width !== undefined || entry.height !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, entry]) => `${id}:${entry.width ?? ''}x${entry.height ?? ''}`)
    .join('|');
}

export function FlowCanvas({
  canvasContainerRef,
  fitTrigger = 0,
  onSelectionChange,
}: FlowCanvasProps = {}) {
  const graph = useFlowStore((s) => s.graph);
  const activeLayerId = useFlowStore((s) => s.activeLayerId);
  const depthHorizon = useFlowStore((s) => s.depthHorizon);
  const customGroups = useFlowStore((s) => s.customGroups);
  const flattenedFolderIds = useFlowStore((s) => s.flattenedFolderIds);
  const isolation = useFlowStore((s) => s.isolation);
  const isolationMode = useFlowStore((s) => s.isolationMode);
  const isolationFullChain = useFlowStore((s) => s.isolationFullChain);
  const noiseFilters = useFlowStore((s) => s.noiseFilters);
  const layoutOverrides = useFlowStore((s) => s.layoutOverrides);
  const selectedNodeId = useFlowStore((s) => s.selectedNodeId);
  const showMinimap = useFlowStore((s) => s.showMinimap);
  const diffChangesOnly = useFlowStore((s) => s.diffChangesOnly);
  const strictContracts = useFlowStore((s) => s.strictContracts);
  const dismissedDiffNodeIds = useFlowStore((s) => s.dismissedDiffNodeIds);
  const designMode = useFlowStore((s) => s.designMode);
  const blueprint = useFlowStore((s) => s.blueprint);
  const layoutDirection = useFlowStore((s) => s.layoutDirection);
  const layoutSpacing = useFlowStore((s) => s.layoutSpacing);
  const visibleKinds = useFlowStore((s) => s.visibleKinds);
  const navigationEpoch = useFlowStore((s) => s.navigationEpoch);

  const setNodePosition = useFlowStore((s) => s.setNodePosition);
  const saveViewport = useFlowStore((s) => s.saveViewport);
  const getViewport = useFlowStore((s) => s.getViewport);
  const selectNode = useFlowStore((s) => s.selectNode);
  const selectEdge = useFlowStore((s) => s.selectEdge);
  const resetEdgeOffset = useFlowStore((s) => s.resetEdgeOffset);
  const setHoveredNode = useFlowStore((s) => s.setHoveredNode);
  const setHoveredEdge = useFlowStore((s) => s.setHoveredEdge);
  const drillInto = useFlowStore((s) => s.drillInto);
  const addPlannedEdge = useFlowStore((s) => s.addPlannedEdge);
  const deleteGhostBlock = useFlowStore((s) => s.deleteGhostBlock);
  const deletePlannedEdge = useFlowStore((s) => s.deletePlannedEdge);

  const [baseNodes, setBaseNodes] = useState<FlowCanvasNode[]>([]);
  const [rfNodes, setRfNodes] = useState<FlowCanvasNode[]>([]);
  const [rfEdges, setRfEdges] = useState<FlowCanvasEdge[]>([]);
  const [layoutError, setLayoutError] = useState<string | null>(null);
  const [expandLargeLayer, setExpandLargeLayer] = useState(false);

  const rfInstanceRef = useRef<ReactFlowInstance<FlowCanvasNode, FlowCanvasEdge> | null>(null);
  const [rfReady, setRfReady] = useState(false);
  const layoutSeqRef = useRef(0);
  const lastFittedEpochRef = useRef<number>(-1);
  const lastDirectionRef = useRef(layoutDirection);
  const lastFittedHorizonRef = useRef(depthHorizon);

  const layerKey = layerKeyOf(activeLayerId);
  const layerOverrides = layoutOverrides[layerKey];
  const sizeSignature = useMemo(() => computeSizeSignature(layerOverrides), [layerOverrides]);

  // Reset large-layer expansion when switching layers
  useEffect(() => {
    setExpandLargeLayer(false);
  }, [layerKey]);

  const projected = useMemo(() => {
    if (!graph) {
      return {
        nodes: [],
        edges: [],
        truncatedCount: 0,
        throttleAnimations: false,
      };
    }
    return projectLayerGraph(graph, activeLayerId, noiseFilters, {
      depthHorizon,
      customGroups,
      flattenedFolderIds,
      diffFilter: 'all',
      dismissedDiffNodeIds,
      diffChangesOnly,
      strictContracts,
      blueprint,
      visibleKinds,
      isolation: isolation.active
        ? {
            active: true,
            focusNodeId: isolation.focusNodeId,
            hops: isolationFullChain ? 'all' : isolation.hops,
            mode: isolationMode,
            direction: isolation.direction,
          }
        : null,
      maxItems: expandLargeLayer ? Number.POSITIVE_INFINITY : 100,
    });
  }, [
    graph,
    activeLayerId,
    noiseFilters,
    depthHorizon,
    customGroups,
    flattenedFolderIds,
    dismissedDiffNodeIds,
    diffChangesOnly,
    strictContracts,
    blueprint,
    visibleKinds,
    isolation,
    isolationFullChain,
    isolationMode,
    expandLargeLayer,
  ]);

  // Run Web Worker ELK layout unconditionally on every level/depth/direction/spacing change
  // with a monotonic request ID so stale async layouts can never overwrite newer navigation state.
  useEffect(() => {
    let cancelled = false;
    const reqId = ++layoutSeqRef.current;
    setLayoutError(null);

    const sizeOnlyOverrides = Object.fromEntries(
      Object.entries(layerOverrides ?? {})
        .filter(([, entry]) => entry.width !== undefined || entry.height !== undefined)
        .map(([id, entry]) => [id, { width: entry.width, height: entry.height }])
    );

    computeElkLayoutAsync(projected, sizeOnlyOverrides, {
      edgeType: 'flowEdge',
      layoutDirection,
      layoutSpacing,
    })
      .then((result) => {
        if (cancelled || reqId !== layoutSeqRef.current) {
          return;
        }
        setBaseNodes(result.nodes);
        setRfEdges(result.edges);

        const epochChanged = lastFittedEpochRef.current !== navigationEpoch;
        const directionChanged = lastDirectionRef.current !== layoutDirection;
        const horizonChanged = lastFittedHorizonRef.current !== depthHorizon;
        if (epochChanged || directionChanged || horizonChanged) {
          lastFittedEpochRef.current = navigationEpoch;
          lastDirectionRef.current = layoutDirection;
          lastFittedHorizonRef.current = depthHorizon;
          const saved = !directionChanged && !horizonChanged ? getViewport(activeLayerId) : undefined;
          requestAnimationFrame(() => {
            const instance = rfInstanceRef.current;
            if (!instance || result.nodes.length === 0) return;
            if (saved) {
              void instance.setViewport(saved, { duration: 0 });
            } else {
              void instance.fitView({ padding: 0.16, duration: 180 });
            }
          });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled && reqId === layoutSeqRef.current && !isLayoutCancelledError(err)) {
          setLayoutError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      cancelled = true;
    };
    // `sizeSignature` captures all size-related changes in `layerOverrides`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projected, sizeSignature, layoutDirection, layoutSpacing, navigationEpoch, depthHorizon, activeLayerId, getViewport]);

  // Precompute neighbor IDs per node for hover dimming in FlowBlockNode
  const connectedByNodeId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const edge of rfEdges) {
      let srcList = map.get(edge.source);
      if (!srcList) {
        srcList = [];
        map.set(edge.source, srcList);
      }
      if (!srcList.includes(edge.target)) {
        srcList.push(edge.target);
      }

      let tgtList = map.get(edge.target);
      if (!tgtList) {
        tgtList = [];
        map.set(edge.target, tgtList);
      }
      if (!tgtList.includes(edge.source)) {
        tgtList.push(edge.source);
      }
    }
    return map;
  }, [rfEdges]);

  // Synchronously overlay manual positions + selection + neighbor map without re-running ELK
  useEffect(() => {
    setRfNodes((prev) => {
      const measuredById = new Map(prev.map((n) => [n.id, n.measured]));
      return applyNodeOverridesAndSelection(baseNodes, layerOverrides ?? {}, selectedNodeId).map(
        (node) => {
          const measured = measuredById.get(node.id);
          const connectedNodeIds = connectedByNodeId.get(node.id) ?? [];
          const nextData = {
            ...node.data,
            connectedNodeIds,
          };
          return measured
            ? { ...node, data: nextData, measured }
            : { ...node, data: nextData };
        }
      );
    });
  }, [baseNodes, layerOverrides, selectedNodeId, connectedByNodeId]);

  // Ensure initial mount fits once React Flow instance is ready
  useEffect(() => {
    const instance = rfInstanceRef.current;
    if (!rfReady || !instance || baseNodes.length === 0) {
      return;
    }
    if (lastFittedEpochRef.current < 0) {
      lastFittedEpochRef.current = navigationEpoch;
      const saved = getViewport(activeLayerId);
      if (saved) {
        void instance.setViewport(saved, { duration: 0 });
      } else {
        void instance.fitView({ padding: 0.16, duration: 0 });
      }
    }
  }, [rfReady, activeLayerId, baseNodes, navigationEpoch, getViewport]);

  // Fit current layer on explicit keyboard shortcut (`F`)
  useEffect(() => {
    if (fitTrigger <= 0) {
      return;
    }
    const instance = rfInstanceRef.current;
    if (instance) {
      void instance.fitView({ padding: 0.16, duration: 200 });
    }
  }, [fitTrigger]);

  const handleNodesChange = useCallback(
    (changes: NodeChange<FlowCanvasNode>[]) => {
      const ghostIds = new Set(useFlowStore.getState().blueprint.ghostBlocks.map((g) => g.id));
      const allowedChanges: NodeChange<FlowCanvasNode>[] = [];
      for (const ch of changes) {
        if (ch.type === 'remove') {
          if (ghostIds.has(ch.id)) {
            deleteGhostBlock(ch.id);
            allowedChanges.push(ch);
          }
          // Ignore React Flow 'remove' for real (non-ghost) code nodes so store stays in sync
          continue;
        }
        allowedChanges.push(ch);
      }
      if (allowedChanges.length > 0) {
        setRfNodes((prev) => applyNodeChanges(allowedChanges, prev));
      }
    },
    [deleteGhostBlock]
  );

  const handleEdgesDelete = useCallback(
    (edges: FlowCanvasEdge[]) => {
      const plannedIds = new Set(useFlowStore.getState().blueprint.plannedEdges.map((e) => e.id));
      for (const edge of edges) {
        if (plannedIds.has(edge.id)) {
          deletePlannedEdge(edge.id);
        }
      }
    },
    [deletePlannedEdge]
  );

  // Intercept Delete/Backspace in capture phase when a planned ghost block is selected
  // so App.tsx's Backspace -> navigateUp() does not hijack planned-block deletion.
  useEffect(() => {
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== 'Delete' && event.key !== 'Backspace') {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const state = useFlowStore.getState();
      const selId = state.selectedNodeId;
      if (!selId) return;
      if (state.blueprint.ghostBlocks.some((g) => g.id === selId)) {
        event.preventDefault();
        event.stopPropagation();
        state.deleteGhostBlock(selId);
      }
    };
    window.addEventListener('keydown', onKeyDownCapture, true);
    return () => window.removeEventListener('keydown', onKeyDownCapture, true);
  }, []);

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (!designMode || !connection.source || !connection.target) {
        return;
      }
      addPlannedEdge(connection.source, connection.target, '', 'call_flow');
    },
    [designMode, addPlannedEdge]
  );

  const handleNodeDragStop: OnNodeDrag<FlowCanvasNode> = useCallback(
    (_event, node) => {
      setNodePosition(node.id, {
        x: Math.round(node.position.x),
        y: Math.round(node.position.y),
      });
    },
    [setNodePosition]
  );

  const handleNodeDoubleClick = useCallback(
    (_event: React.MouseEvent, node: FlowCanvasNode) => {
      const flowNode = node.data?.flowNode;
      const isContainer =
        Boolean(flowNode && flowNode.children.length > 0) || Boolean(customGroups[node.id]);
      if (!isContainer) {
        return;
      }
      const viewport = rfInstanceRef.current?.getViewport();
      drillInto(node.id, viewport);
    },
    [customGroups, drillInto]
  );

  const handleSelectionChange = useCallback(
    (params: OnSelectionChangeParams) => {
      if (onSelectionChange) {
        onSelectionChange(params.nodes.map((n) => n.id));
      }
    },
    [onSelectionChange]
  );

  const handleMoveEnd = useCallback(
    (_event: MouseEvent | TouchEvent | null, viewport: Viewport) => {
      saveViewport(activeLayerId, {
        x: viewport.x,
        y: viewport.y,
        zoom: viewport.zoom,
      });
    },
    [activeLayerId, saveViewport]
  );

  if (layoutError) {
    return <div className="canvas-status canvas-status--error">ELK layout error: {layoutError}</div>;
  }

  return (
    <div className="canvas-wrapper" ref={canvasContainerRef}>
      {projected.truncatedCount > 0 && (
        <div className="canvas-banner" role="status">
          <span>
            Large layer guard: showing top {projected.nodes.length} blocks (
            {projected.truncatedCount} hidden for 60 FPS).
          </span>
          <button
            type="button"
            className="canvas-banner__action"
            onClick={() => setExpandLargeLayer(true)}
          >
            Show All
          </button>
        </div>
      )}

      <ReactFlow<FlowCanvasNode, FlowCanvasEdge>
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onlyRenderVisibleElements
        onInit={(instance) => {
          rfInstanceRef.current = instance;
          setRfReady(true);
        }}
        onNodesChange={handleNodesChange}
        onEdgesDelete={handleEdgesDelete}
        deleteKeyCode={['Delete', 'Backspace']}
        onConnect={designMode ? handleConnect : undefined}
        onNodeDragStop={handleNodeDragStop}
        onNodeDoubleClick={handleNodeDoubleClick}
        onSelectionChange={handleSelectionChange}
        onMoveEnd={handleMoveEnd}
        onNodeClick={(_event, node) => {
          selectEdge(null);
          selectNode(node.id);
        }}
        onEdgeClick={(_event, edge) => {
          if (!designMode) {
            selectEdge(edge.id);
          }
        }}
        onEdgeDoubleClick={(_event, edge) => {
          resetEdgeOffset(edge.id);
        }}
        onNodeMouseEnter={(_event, node) => setHoveredNode(node.id)}
        onNodeMouseLeave={() => setHoveredNode(null)}
        onEdgeMouseEnter={(_event, edge) => setHoveredEdge(edge.id)}
        onEdgeMouseLeave={() => setHoveredEdge(null)}
        onPaneClick={() => {
          selectNode(null);
          selectEdge(null);
          setHoveredNode(null);
          setHoveredEdge(null);
        }}
        fitView
        fitViewOptions={{ padding: 0.16 }}
        minZoom={0.15}
        maxZoom={2.5}
        proOptions={{ hideAttribution: true }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1}
          color="var(--bd-canvas-dot)"
        />
        <Controls />
        {showMinimap && (
          <MiniMap
            pannable
            zoomable
            nodeColor="var(--bd-minimap-node)"
            maskColor="var(--bd-minimap-mask)"
          />
        )}
      </ReactFlow>

      <HoverDetailCard edges={rfEdges as unknown as FlowCustomRFEdge[]} />
    </div>
  );
}
