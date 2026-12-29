import { beforeEach, describe, expect, it } from 'vitest';
import sampleFixture from '../fixtures/etl_pipeline.flowgraph.json';
import {
  createDefaultIsolationState,
  createDefaultNoiseFilters,
  layerKeyOf,
  useFlowStore,
} from '../store/useFlowStore';
import type { FlowGraph } from '../types';

const fixtureGraph = sampleFixture as unknown as FlowGraph;

function resetStore() {
  useFlowStore.setState({
    graph: null,
    nodeById: {},
    layerPath: [],
    activeLayerId: null,
    viewportHistory: {},
    layoutOverrides: {},
    depthHorizon: 1,
    customGroups: {},
    flattenedFolderIds: [],
    isolation: createDefaultIsolationState(),
    isolationMode: 'dim',
    isolationFullChain: false,
    noiseFilters: createDefaultNoiseFilters(),
    selectedNodeId: null,
    hoveredNodeId: null,
    hoveredEdgeId: null,
    theme: 'dark',
    showMinimap: true,
    quickSearchOpen: false,
    diagnosticsOpen: false,
    codePreviewOpen: false,
    diffViewMode: 'overlay',
    diffSliderValue: 100,
    diffChangesOnly: false,
    strictContracts: false,
    dismissedDiffNodeIds: [],
    hostMeta: null,
    undoStack: [],
    redoStack: [],
  });
}

describe('useFlowStore', () => {
  beforeEach(() => {
    resetStore();
    useFlowStore.getState().setGraph(fixtureGraph);
  });

  it('indexes all recursive nodes on setGraph', () => {
    const state = useFlowStore.getState();
    expect(Object.keys(state.nodeById).length).toBe(fixtureGraph.summary.totalNodes);
    expect(state.activeLayerId).toBeNull();
    expect(state.layerPath).toEqual([]);
  });

  it('handles layer drill-down, breadcrumb navigation, and viewport history per layer', () => {
    const modNode = fixtureGraph.nodes.find((n) => n.kind === 'module')!;
    const childFn = modNode.children[0]!;
    expect(childFn).toBeDefined();

    // Drill directly into a depth-1 child -> builds full ancestor breadcrumb path
    useFlowStore.getState().drillInto(childFn.id, { x: 10, y: 20, zoom: 1.25 });

    let state = useFlowStore.getState();
    expect(state.layerPath).toEqual([modNode.id, childFn.id]);
    expect(state.activeLayerId).toBe(childFn.id);
    expect(state.getViewport(null)).toEqual({ x: 10, y: 20, zoom: 1.25 });

    // Unknown node id is a safe no-op
    useFlowStore.getState().drillInto('does-not-exist');
    expect(useFlowStore.getState().layerPath).toEqual([modNode.id, childFn.id]);

    // Navigate up saves child viewport and moves to module layer
    useFlowStore.getState().navigateUp({ x: 50, y: 60, zoom: 0.8 });
    state = useFlowStore.getState();
    expect(state.layerPath).toEqual([modNode.id]);
    expect(state.activeLayerId).toBe(modNode.id);
    expect(state.getViewport(childFn.id)).toEqual({ x: 50, y: 60, zoom: 0.8 });

    // Navigate to root (-1)
    useFlowStore.getState().navigateToBreadcrumb(-1, { x: 5, y: 5, zoom: 1 });
    state = useFlowStore.getState();
    expect(state.layerPath).toEqual([]);
    expect(state.activeLayerId).toBeNull();
    expect(state.getViewport(modNode.id)).toEqual({ x: 5, y: 5, zoom: 1 });
  });

  it('manages manual layout overrides and .blockdive.json export/import with undo/redo', () => {
    const targetId = fixtureGraph.nodes[0]!.id;

    useFlowStore.getState().setNodePosition(targetId, { x: 120, y: 240 });
    useFlowStore.getState().setNodeSize(targetId, { width: 300, height: 110 });

    const exported = useFlowStore.getState().exportLayoutFile();
    expect(exported.version).toBe('1.0');
    expect(exported.layers[layerKeyOf(null)]?.[targetId]).toEqual({
      x: 120,
      y: 240,
      width: 300,
      height: 110,
      pinned: true,
    });

    // Undo size change
    expect(useFlowStore.getState().canUndo()).toBe(true);
    useFlowStore.getState().undo();
    expect(useFlowStore.getState().layoutOverrides[layerKeyOf(null)]?.[targetId]).toEqual({
      x: 120,
      y: 240,
      pinned: true,
    });

    // Redo size change
    expect(useFlowStore.getState().canRedo()).toBe(true);
    useFlowStore.getState().redo();
    expect(useFlowStore.getState().layoutOverrides[layerKeyOf(null)]?.[targetId]?.width).toBe(300);

    // Reset layer layout & import back
    useFlowStore.getState().resetLayerLayout();
    expect(useFlowStore.getState().layoutOverrides[layerKeyOf(null)]).toBeUndefined();

    useFlowStore.getState().importLayoutFile(exported);
    expect(useFlowStore.getState().layoutOverrides[layerKeyOf(null)]?.[targetId]?.x).toBe(120);
  });

  it('manages isolation mode state and supports undo/redo', () => {
    const targetId = fixtureGraph.nodes[0]!.id;

    useFlowStore.getState().enterIsolation(targetId, { hops: 2, direction: 'upstream' });
    expect(useFlowStore.getState().isolation).toEqual({
      active: true,
      focusNodeId: targetId,
      hops: 2,
      direction: 'upstream',
    });

    // Clamps hops >= 1
    useFlowStore.getState().setIsolationHops(0);
    expect(useFlowStore.getState().isolation.hops).toBe(1);

    useFlowStore.getState().setIsolationDirection('downstream');
    expect(useFlowStore.getState().isolation.direction).toBe('downstream');

    useFlowStore.getState().exitIsolation();
    expect(useFlowStore.getState().isolation.active).toBe(false);
    expect(useFlowStore.getState().isolation.focusNodeId).toBeNull();

    // Undo restores active isolation
    useFlowStore.getState().undo();
    expect(useFlowStore.getState().isolation.active).toBe(true);
    expect(useFlowStore.getState().isolation.focusNodeId).toBe(targetId);
  });

  it('manages noise filters, hidden node deduplication, and clamping', () => {
    const targetId = fixtureGraph.nodes[0]!.id;

    useFlowStore.getState().setNoiseFilter('hideStdlib', true);
    useFlowStore.getState().setNoiseFilter('minImportance', 1.7);
    expect(useFlowStore.getState().noiseFilters.hideStdlib).toBe(true);
    expect(useFlowStore.getState().noiseFilters.minImportance).toBe(1);

    useFlowStore.getState().toggleEdgeKind('library_feed');
    expect(useFlowStore.getState().noiseFilters.edgeKinds.library_feed).toBe(false);

    useFlowStore.getState().hideNode(targetId);
    useFlowStore.getState().hideNode(targetId); // duplicate should be ignored
    expect(useFlowStore.getState().noiseFilters.hiddenNodeIds).toEqual([targetId]);
    expect(useFlowStore.getState().undoStack.length).toBe(1);

    useFlowStore.getState().undo();
    expect(useFlowStore.getState().noiseFilters.hiddenNodeIds).toEqual([]);

    useFlowStore.getState().redo();
    expect(useFlowStore.getState().noiseFilters.hiddenNodeIds).toEqual([targetId]);

    useFlowStore.getState().unhideAllNodes();
    expect(useFlowStore.getState().noiseFilters.hiddenNodeIds).toEqual([]);
  });

  it('keeps size-only overrides free of fabricated (0, 0) coordinates', () => {
    const targetId = fixtureGraph.nodes[0]!.id;

    useFlowStore.getState().setNodeSize(targetId, { width: 320, height: 120 });
    const override = useFlowStore.getState().layoutOverrides[layerKeyOf(null)]?.[targetId];
    expect(override).toEqual({ width: 320, height: 120 });
    expect(override?.x).toBeUndefined();
    expect(override?.y).toBeUndefined();

    // Non-finite or non-positive sizes/positions are ignored
    useFlowStore.getState().setNodeSize(targetId, { width: Number.NaN, height: 100 });
    useFlowStore.getState().setNodeSize(targetId, { width: -10, height: 100 });
    useFlowStore.getState().setNodePosition(targetId, { x: Number.NaN, y: 10 });
    expect(useFlowStore.getState().layoutOverrides[layerKeyOf(null)]?.[targetId]).toEqual({
      width: 320,
      height: 120,
    });
  });

  it('rebuilds a valid ancestor layerPath when setGraph reparents or drops an ancestor', () => {
    const modNode = fixtureGraph.nodes.find((n) => n.kind === 'module')!;
    const childFn = modNode.children[0]!;
    useFlowStore.getState().drillInto(childFn.id);
    expect(useFlowStore.getState().layerPath).toEqual([modNode.id, childFn.id]);

    // Simulate reload where childFn is moved under a new parent folder/module
    const reparentedChild = { ...childFn, parentId: 'mod:new_parent', children: [] };
    const newParent = {
      ...modNode,
      id: 'mod:new_parent',
      parentId: null,
      children: [reparentedChild],
    };
    useFlowStore.getState().setGraph({
      ...fixtureGraph,
      nodes: [newParent],
    });

    expect(useFlowStore.getState().layerPath).toEqual(['mod:new_parent', childFn.id]);
    expect(useFlowStore.getState().activeLayerId).toBe(childFn.id);
  });

  it('records undo snapshots on resetNoiseFilters/setNoiseFilter(hiddenNodeIds) and guards NaN/unknown isolation', () => {
    const targetId = fixtureGraph.nodes[0]!.id;

    // Unknown node isolation is a safe no-op when graph is loaded
    useFlowStore.getState().enterIsolation('does-not-exist');
    expect(useFlowStore.getState().isolation.active).toBe(false);
    expect(useFlowStore.getState().undoStack.length).toBe(0);

    // Non-finite hops and minImportance are safely ignored
    useFlowStore.getState().enterIsolation(targetId, { hops: Number.NaN });
    expect(useFlowStore.getState().isolation.hops).toBe(1);
    useFlowStore.getState().setIsolationHops(Number.POSITIVE_INFINITY);
    expect(useFlowStore.getState().isolation.hops).toBe(1);
    useFlowStore.getState().setNoiseFilter('minImportance', Number.NaN);
    expect(useFlowStore.getState().noiseFilters.minImportance).toBe(0);

    // resetNoiseFilters pushes undo snapshot when hiddenNodeIds was non-empty
    useFlowStore.getState().hideNode(targetId);
    useFlowStore.getState().resetNoiseFilters();
    expect(useFlowStore.getState().noiseFilters.hiddenNodeIds).toEqual([]);
    useFlowStore.getState().undo();
    expect(useFlowStore.getState().noiseFilters.hiddenNodeIds).toEqual([targetId]);

    // setNoiseFilter('hiddenNodeIds', ...) deduplicates and is undoable
    useFlowStore.getState().setNoiseFilter('hiddenNodeIds', [targetId, targetId, 'extra']);
    expect(useFlowStore.getState().noiseFilters.hiddenNodeIds).toEqual([targetId, 'extra']);
    useFlowStore.getState().undo();
    expect(useFlowStore.getState().noiseFilters.hiddenNodeIds).toEqual([targetId]);
  });

  it('sanitizes malformed .blockdive.json entries on importLayoutFile', () => {
    useFlowStore.getState().importLayoutFile({
      version: '1.0',
      layers: {
        [layerKeyOf(null)]: {
          valid: { x: 10, y: 20, width: 250, height: 90, pinned: true },
          corrupt: { x: Number.NaN, y: 50, width: -5, height: Number.POSITIVE_INFINITY },
        },
      },
    });

    const layer = useFlowStore.getState().layoutOverrides[layerKeyOf(null)];
    expect(layer?.valid).toEqual({ x: 10, y: 20, width: 250, height: 90, pinned: true });
    expect(layer?.corrupt).toBeUndefined();
  });

  it('clamps depthHorizon to 1..6 and ignores non-finite values', () => {
    expect(useFlowStore.getState().depthHorizon).toBe(1);
    useFlowStore.getState().setDepthHorizon(3);
    expect(useFlowStore.getState().depthHorizon).toBe(3);
    useFlowStore.getState().setDepthHorizon(0);
    expect(useFlowStore.getState().depthHorizon).toBe(1);
    useFlowStore.getState().setDepthHorizon(99);
    expect(useFlowStore.getState().depthHorizon).toBe(6);
    useFlowStore.getState().setDepthHorizon(Number.NaN);
    expect(useFlowStore.getState().depthHorizon).toBe(6);
  });

  it('wraps/ungroups custom groups and toggles flattened folders with undo/redo and persistence', () => {
    const first = fixtureGraph.nodes[0]!;
    const second = fixtureGraph.nodes[1] ?? first;

    const groupId = useFlowStore.getState().wrapNodesInGroup([first.id, second.id], 'Core Stage');
    expect(groupId).toBeTruthy();
    expect(useFlowStore.getState().customGroups[groupId!]?.label).toBe('Core Stage');
    expect(useFlowStore.getState().customGroups[groupId!]?.parentLayerKey).toBe(layerKeyOf(null));

    useFlowStore.getState().toggleFlattenFolder(first.id);
    expect(useFlowStore.getState().flattenedFolderIds).toEqual([first.id]);

    const exported = useFlowStore.getState().exportLayoutFile();
    expect(exported.customGroups?.[groupId!]?.label).toBe('Core Stage');
    expect(exported.flattenedFolderIds).toEqual([first.id]);

    // Undo flatten
    useFlowStore.getState().undo();
    expect(useFlowStore.getState().flattenedFolderIds).toEqual([]);

    // Undo wrap
    useFlowStore.getState().undo();
    expect(Object.keys(useFlowStore.getState().customGroups)).toHaveLength(0);

    // Redo wrap & ungroup
    useFlowStore.getState().redo();
    expect(useFlowStore.getState().customGroups[groupId!]?.label).toBe('Core Stage');
    useFlowStore.getState().ungroupCustomGroup(groupId!);
    expect(Object.keys(useFlowStore.getState().customGroups)).toHaveLength(0);

    // Re-import restores customGroups and flattenedFolderIds
    useFlowStore.getState().importLayoutFile(exported);
    expect(useFlowStore.getState().customGroups[groupId!]?.label).toBe('Core Stage');
    expect(useFlowStore.getState().flattenedFolderIds).toEqual([first.id]);
  });

  it('supports jumpToNode, hover, theme, minimap, and modal/drawer toggles', () => {
    const modNode = fixtureGraph.nodes.find((n) => n.kind === 'module')!;
    const childFn = modNode.children[0]!;

    useFlowStore.getState().jumpToNode(childFn.id);
    expect(useFlowStore.getState().layerPath).toEqual([modNode.id]);
    expect(useFlowStore.getState().activeLayerId).toBe(modNode.id);
    expect(useFlowStore.getState().selectedNodeId).toBe(childFn.id);

    // Jump to a root-level node
    useFlowStore.getState().jumpToNode(modNode.id);
    expect(useFlowStore.getState().layerPath).toEqual([]);
    expect(useFlowStore.getState().activeLayerId).toBeNull();
    expect(useFlowStore.getState().selectedNodeId).toBe(modNode.id);

    useFlowStore.getState().setHoveredNode(modNode.id);
    useFlowStore.getState().setHoveredEdge('edge-1');
    expect(useFlowStore.getState().hoveredNodeId).toBe(modNode.id);
    expect(useFlowStore.getState().hoveredEdgeId).toBe('edge-1');

    useFlowStore.getState().setTheme('high-contrast');
    expect(useFlowStore.getState().theme).toBe('high-contrast');

    const prevMinimap = useFlowStore.getState().showMinimap;
    useFlowStore.getState().toggleMinimap();
    expect(useFlowStore.getState().showMinimap).toBe(!prevMinimap);

    useFlowStore.getState().setQuickSearchOpen(true);
    useFlowStore.getState().setDiagnosticsOpen(true);
    useFlowStore.getState().setCodePreviewOpen(true);
    expect(useFlowStore.getState().quickSearchOpen).toBe(true);
    expect(useFlowStore.getState().diagnosticsOpen).toBe(true);
    expect(useFlowStore.getState().codePreviewOpen).toBe(true);
  });

  it('manages v0.2 diff view mode, slider clamping, strict contracts, dismissed nodes, and hostMeta', () => {
    expect(useFlowStore.getState().diffViewMode).toBe('overlay');
    expect(useFlowStore.getState().diffSliderValue).toBe(100);
    expect(useFlowStore.getState().diffChangesOnly).toBe(false);
    expect(useFlowStore.getState().strictContracts).toBe(false);

    useFlowStore.getState().setDiffViewMode('side-by-side');
    expect(useFlowStore.getState().diffViewMode).toBe('side-by-side');

    useFlowStore.getState().setDiffSliderValue(-20);
    expect(useFlowStore.getState().diffSliderValue).toBe(0);
    useFlowStore.getState().setDiffSliderValue(150);
    expect(useFlowStore.getState().diffSliderValue).toBe(100);
    useFlowStore.getState().setDiffSliderValue(42.6);
    expect(useFlowStore.getState().diffSliderValue).toBe(43);
    useFlowStore.getState().setDiffSliderValue(Number.NaN);
    expect(useFlowStore.getState().diffSliderValue).toBe(43);

    useFlowStore.getState().toggleDiffChangesOnly();
    expect(useFlowStore.getState().diffChangesOnly).toBe(true);

    useFlowStore.getState().setStrictContracts(true);
    expect(useFlowStore.getState().strictContracts).toBe(true);

    useFlowStore.getState().dismissDiffNode('ghost:fn:old');
    useFlowStore.getState().dismissDiffNode('ghost:fn:old');
    expect(useFlowStore.getState().dismissedDiffNodeIds).toEqual(['ghost:fn:old']);
    useFlowStore.getState().resetDismissedDiffNodes();
    expect(useFlowStore.getState().dismissedDiffNodeIds).toEqual([]);

    useFlowStore.getState().setHostMeta({
      followImports: true,
      diffMode: 'snapshot',
      strictContracts: false,
      hasSnapshot: true,
      snapshotAt: '2026-12-29T12:00:00Z',
      activeFile: 'pid_controller.py',
      diffNotice: '',
    });
    expect(useFlowStore.getState().hostMeta?.diffMode).toBe('snapshot');
    expect(useFlowStore.getState().strictContracts).toBe(false);
  });
});
