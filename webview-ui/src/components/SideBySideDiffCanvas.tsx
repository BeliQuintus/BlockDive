import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  ReactFlowProvider,
  type ReactFlowInstance,
  type Viewport,
} from '@xyflow/react';
import { computeElkLayoutAsync, isLayoutCancelledError } from '../layout/elkClient';
import {
  applyNodeOverridesAndSelection,
  extractLayoutPositionOverrides,
  projectLayerGraph,
  type FlowCanvasEdge,
  type FlowCanvasNode,
  type ProjectLayerOptions,
} from '../layout/elkLayout';
import { layerKeyOf, useFlowStore } from '../store/useFlowStore';
import { FlowBlockNode } from './FlowBlockNode';
import { FlowEdge } from './FlowEdge';
import { HoverDetailCard } from './HoverDetailCard';
import '../styles/canvas.css';

const nodeTypes = {
  flowBlock: FlowBlockNode,
};

const edgeTypes = {
  flowEdge: FlowEdge,
};

interface SideBySidePaneProps {
  side: 'before' | 'after';
  title: string;
  nodes: FlowCanvasNode[];
  edges: FlowCanvasEdge[];
  onInit: (instance: ReactFlowInstance<FlowCanvasNode, FlowCanvasEdge>) => void;
  onMove: (viewport: Viewport) => void;
  onSelectNode: (nodeId: string | null) => void;
}

const SideBySidePane = memo(function SideBySidePaneComponent({
  side,
  title,
  nodes,
  edges,
  onInit,
  onMove,
  onSelectNode,
}: SideBySidePaneProps) {
  const handleMove = useCallback(
    (_event: MouseEvent | TouchEvent | null, viewport: Viewport) => {
      onMove(viewport);
    },
    [onMove]
  );

  return (
    <div className="sbs-diff-pane" data-diff-pane={side}>
      <div className="sbs-diff-pane__header">
        <span className={`sbs-diff-pane__badge sbs-diff-pane__badge--${side}`}>{title}</span>
        <span className="sbs-diff-pane__count">
          {nodes.length} blocks · {edges.length} edges
        </span>
      </div>
      <div className="sbs-diff-pane__canvas">
        <ReactFlowProvider>
          <ReactFlow<FlowCanvasNode, FlowCanvasEdge>
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onInit={onInit}
            onMove={handleMove}
            onNodeClick={(_event, node) => onSelectNode(node.id)}
            onPaneClick={() => onSelectNode(null)}
            onlyRenderVisibleElements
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
              color="var(--bd-canvas-dot, #334155)"
            />
            <Controls showInteractive={false} />
          </ReactFlow>
        </ReactFlowProvider>
      </div>
    </div>
  );
});

/**
 * Dual synchronized React Flow canvas for BlockDive v0.2 Side-by-Side Diff mode.
 * Left pane projects `diffFilter: 'before'`, right pane projects `diffFilter: 'after'`.
 * Both panes share ELK coordinates computed from the combined `'all'` projection so
 * matching blocks stay aligned; pan/zoom and selection stay synchronized without loops.
 */
function SideBySideDiffCanvasComponent() {
  const graph = useFlowStore((s) => s.graph);
  const activeLayerId = useFlowStore((s) => s.activeLayerId);
  const noiseFilters = useFlowStore((s) => s.noiseFilters);
  const layoutOverrides = useFlowStore((s) => s.layoutOverrides);
  const depthHorizon = useFlowStore((s) => s.depthHorizon);
  const customGroups = useFlowStore((s) => s.customGroups);
  const flattenedFolderIds = useFlowStore((s) => s.flattenedFolderIds);
  const isolation = useFlowStore((s) => s.isolation);
  const isolationMode = useFlowStore((s) => s.isolationMode);
  const isolationFullChain = useFlowStore((s) => s.isolationFullChain);
  const selectedNodeId = useFlowStore((s) => s.selectedNodeId);
  const selectNode = useFlowStore((s) => s.selectNode);
  const diffChangesOnly = useFlowStore((s) => s.diffChangesOnly);
  const strictContracts = useFlowStore((s) => s.strictContracts);
  const dismissedDiffNodeIds = useFlowStore((s) => s.dismissedDiffNodeIds);

  const [beforeBaseNodes, setBeforeBaseNodes] = useState<FlowCanvasNode[]>([]);
  const [beforeEdges, setBeforeEdges] = useState<FlowCanvasEdge[]>([]);
  const [afterBaseNodes, setAfterBaseNodes] = useState<FlowCanvasNode[]>([]);
  const [afterEdges, setAfterEdges] = useState<FlowCanvasEdge[]>([]);
  const [layoutError, setLayoutError] = useState<string | null>(null);

  const leftInstanceRef = useRef<ReactFlowInstance<FlowCanvasNode, FlowCanvasEdge> | null>(null);
  const rightInstanceRef = useRef<ReactFlowInstance<FlowCanvasNode, FlowCanvasEdge> | null>(null);
  const syncingSourceRef = useRef<'before' | 'after' | null>(null);
  const syncReleaseRafRef = useRef<number | null>(null);

  const layerKey = layerKeyOf(activeLayerId);
  const layerOverrides = layoutOverrides[layerKey];

  const baseProjectOptions = useMemo<ProjectLayerOptions>(
    () => ({
      depthHorizon,
      customGroups,
      flattenedFolderIds,
      isolation: isolation.active
        ? {
            active: true,
            focusNodeId: isolation.focusNodeId,
            hops: isolationFullChain ? 'all' : isolation.hops,
            mode: isolationMode,
            direction: isolation.direction,
          }
        : null,
      dismissedDiffNodeIds,
      diffChangesOnly,
      strictContracts,
    }),
    [
      depthHorizon,
      customGroups,
      flattenedFolderIds,
      isolation,
      isolationFullChain,
      isolationMode,
      dismissedDiffNodeIds,
      diffChangesOnly,
      strictContracts,
    ]
  );

  // Project combined, before, and after graphs
  const projections = useMemo(() => {
    if (!graph) {
      return null;
    }
    const allProjected = projectLayerGraph(graph, activeLayerId, noiseFilters, {
      ...baseProjectOptions,
      diffFilter: 'all',
    });
    const beforeProjected = projectLayerGraph(graph, activeLayerId, noiseFilters, {
      ...baseProjectOptions,
      diffFilter: 'before',
    });
    const afterProjected = projectLayerGraph(graph, activeLayerId, noiseFilters, {
      ...baseProjectOptions,
      diffFilter: 'after',
    });
    return { allProjected, beforeProjected, afterProjected };
  }, [graph, activeLayerId, noiseFilters, baseProjectOptions]);

  // Compute shared ELK layout on 'all', then align 'before' and 'after' to the shared coordinates
  useEffect(() => {
    if (!projections) {
      setBeforeBaseNodes([]);
      setBeforeEdges([]);
      setAfterBaseNodes([]);
      setAfterEdges([]);
      return;
    }

    let cancelled = false;
    setLayoutError(null);

    const sizeOnlyOverrides = Object.fromEntries(
      Object.entries(layerOverrides ?? {})
        .filter(([, entry]) => entry.width !== undefined || entry.height !== undefined)
        .map(([id, entry]) => [id, { width: entry.width, height: entry.height }])
    );

    computeElkLayoutAsync(projections.allProjected, sizeOnlyOverrides, { edgeType: 'flowEdge' })
      .then((sharedLayout) => {
        if (cancelled) {
          return;
        }
        const sharedCoords = extractLayoutPositionOverrides(sharedLayout.nodes);
        const beforeNodeIds = new Set(projections.beforeProjected.nodes.map((n) => n.id));
        const afterNodeIds = new Set(projections.afterProjected.nodes.map((n) => n.id));
        const beforeEdgeIds = new Set(projections.beforeProjected.edges.map((e) => e.id));
        const afterEdgeIds = new Set(projections.afterProjected.edges.map((e) => e.id));

        // Reuse exact shared ELK node positions/styles for matching blocks
        const nextBeforeNodes = applyNodeOverridesAndSelection(
          sharedLayout.nodes.filter((n) => beforeNodeIds.has(n.id)),
          sharedCoords,
          null
        );
        const nextAfterNodes = applyNodeOverridesAndSelection(
          sharedLayout.nodes.filter((n) => afterNodeIds.has(n.id)),
          sharedCoords,
          null
        );

        setBeforeBaseNodes(nextBeforeNodes);
        setBeforeEdges(sharedLayout.edges.filter((e) => beforeEdgeIds.has(e.id)));
        setAfterBaseNodes(nextAfterNodes);
        setAfterEdges(sharedLayout.edges.filter((e) => afterEdgeIds.has(e.id)));
      })
      .catch((err: unknown) => {
        if (!cancelled && !isLayoutCancelledError(err)) {
          setLayoutError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [projections, layerOverrides]);

  const beforeNodes = useMemo(
    () => applyNodeOverridesAndSelection(beforeBaseNodes, layerOverrides ?? {}, selectedNodeId),
    [beforeBaseNodes, layerOverrides, selectedNodeId]
  );

  const afterNodes = useMemo(
    () => applyNodeOverridesAndSelection(afterBaseNodes, layerOverrides ?? {}, selectedNodeId),
    [afterBaseNodes, layerOverrides, selectedNodeId]
  );

  const allRenderedEdges = useMemo(
    () => [...beforeEdges, ...afterEdges],
    [beforeEdges, afterEdges]
  );

  // Ref-guarded bidirectional viewport sync
  const syncViewportFrom = useCallback((source: 'before' | 'after', viewport: Viewport) => {
    if (syncingSourceRef.current !== null && syncingSourceRef.current !== source) {
      return;
    }
    const targetInstance =
      source === 'before' ? rightInstanceRef.current : leftInstanceRef.current;
    if (!targetInstance) {
      return;
    }

    syncingSourceRef.current = source;
    void targetInstance.setViewport(viewport, { duration: 0 });

    if (syncReleaseRafRef.current !== null) {
      cancelAnimationFrame(syncReleaseRafRef.current);
    }
    syncReleaseRafRef.current = requestAnimationFrame(() => {
      syncingSourceRef.current = null;
      syncReleaseRafRef.current = null;
    });
  }, []);

  useEffect(() => {
    return () => {
      if (syncReleaseRafRef.current !== null) {
        cancelAnimationFrame(syncReleaseRafRef.current);
      }
    };
  }, []);

  const handleLeftInit = useCallback(
    (instance: ReactFlowInstance<FlowCanvasNode, FlowCanvasEdge>) => {
      leftInstanceRef.current = instance;
    },
    []
  );

  const handleRightInit = useCallback(
    (instance: ReactFlowInstance<FlowCanvasNode, FlowCanvasEdge>) => {
      rightInstanceRef.current = instance;
    },
    []
  );

  const handleLeftMove = useCallback(
    (viewport: Viewport) => {
      syncViewportFrom('before', viewport);
    },
    [syncViewportFrom]
  );

  const handleRightMove = useCallback(
    (viewport: Viewport) => {
      syncViewportFrom('after', viewport);
    },
    [syncViewportFrom]
  );

  if (layoutError) {
    return <div className="canvas-status canvas-status--error">ELK layout error: {layoutError}</div>;
  }

  return (
    <div className="sbs-diff-container" data-testid="side-by-side-diff-canvas">
      <SideBySidePane
        side="before"
        title="Before"
        nodes={beforeNodes}
        edges={beforeEdges}
        onInit={handleLeftInit}
        onMove={handleLeftMove}
        onSelectNode={selectNode}
      />
      <div className="sbs-diff-divider" />
      <SideBySidePane
        side="after"
        title="After"
        nodes={afterNodes}
        edges={afterEdges}
        onInit={handleRightInit}
        onMove={handleRightMove}
        onSelectNode={selectNode}
      />
      <HoverDetailCard edges={allRenderedEdges} />
    </div>
  );
}

export const SideBySideDiffCanvas = memo(SideBySideDiffCanvasComponent);
