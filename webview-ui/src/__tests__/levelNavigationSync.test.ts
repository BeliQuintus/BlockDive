import { describe, expect, it } from 'vitest';
import etlFixture from '../fixtures/etl_pipeline.flowgraph.json';
import { computeElkLayoutAsync, getLatestLayoutRequestId, isLayoutCancelledError } from '../layout/elkClient';
import { projectLayerGraph } from '../layout/elkLayout';
import { createDefaultNoiseFilters, useFlowStore } from '../store/useFlowStore';
import type { FlowGraph } from '../types';

const graph = etlFixture as unknown as FlowGraph;

describe('Sub-Goal 5: Stale canvas prevention & latest-wins async layout guard', () => {
  it('increments navigationEpoch unconditionally on drill-down, step-up, root, and depth changes', () => {
    useFlowStore.getState().setGraph({ ...graph, rootFile: '__nav_epoch_test__.py' });
    const mod = graph.nodes.find((n) => n.kind === 'module')!;
    const e0 = useFlowStore.getState().navigationEpoch;

    useFlowStore.getState().drillInto(mod.id);
    const e1 = useFlowStore.getState().navigationEpoch;
    expect(e1).toBeGreaterThan(e0);

    useFlowStore.getState().setDepthHorizon(3);
    const e2 = useFlowStore.getState().navigationEpoch;
    expect(e2).toBeGreaterThan(e1);

    useFlowStore.getState().navigateUp();
    const e3 = useFlowStore.getState().navigationEpoch;
    expect(e3).toBeGreaterThan(e2);

    useFlowStore.getState().drillInto(mod.id);
    const e4 = useFlowStore.getState().navigationEpoch;
    useFlowStore.getState().navigateToRoot();
    const e5 = useFlowStore.getState().navigationEpoch;
    expect(e5).toBeGreaterThan(e4);
  });

  it('cancels stale in-flight layout requests during rapid drill-down -> navigate-up transitions', async () => {
    const mod = graph.nodes.find((n) => n.kind === 'module')!;
    const drilledProj = projectLayerGraph(graph, mod.id, createDefaultNoiseFilters(), {
      depthHorizon: 2,
    });
    const rootProj = projectLayerGraph(graph, null, createDefaultNoiseFilters(), {
      depthHorizon: 1,
    });

    const pStale = computeElkLayoutAsync(drilledProj, {}, { edgeType: 'flowEdge' });
    const reqAfterFirst = getLatestLayoutRequestId();
    const pLatest = computeElkLayoutAsync(rootProj, {}, { edgeType: 'flowEdge' });
    const reqAfterSecond = getLatestLayoutRequestId();

    expect(reqAfterSecond).toBeGreaterThan(reqAfterFirst);

    let staleCancelled = false;
    try {
      await pStale;
    } catch (err) {
      staleCancelled = isLayoutCancelledError(err);
    }
    const latestResult = await pLatest;

    expect(staleCancelled).toBe(true);
    expect(latestResult.nodes.map((n) => n.id)).toEqual(rootProj.nodes.map((n) => n.id));
  });
});
