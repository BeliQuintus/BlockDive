import type { ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { LayerLayoutOverrides } from '../types';
import type { ElkWorkerRequest, ElkWorkerResponse } from './elk.worker';
import {
  buildElkGraph,
  computeElkLayout,
  materializeElkLayout,
  type ComputeElkLayoutOptions,
  type ElkLayoutResult,
  type ProjectedLayerInput,
} from './elkLayout';

export class LayoutCancelledError extends Error {
  readonly requestId: number;

  constructor(requestId: number) {
    super(`ELK layout request #${requestId} was superseded`);
    this.name = 'LayoutCancelledError';
    this.requestId = requestId;
  }
}

export function isLayoutCancelledError(err: unknown): err is LayoutCancelledError {
  return err instanceof LayoutCancelledError;
}

interface PendingRequest {
  id: number;
  resolve: (layout: ElkNode) => void;
  reject: (err: unknown) => void;
}

let workerInstance: Worker | null = null;
let workerUnavailable = false;
let latestRequestId = 0;
const pendingRequests = new Map<number, PendingRequest>();

function rejectSupersededRequests(upToExcludedId: number): void {
  for (const [id, pending] of pendingRequests.entries()) {
    if (id < upToExcludedId) {
      pendingRequests.delete(id);
      pending.reject(new LayoutCancelledError(id));
    }
  }
}

function getOrCreateWorker(): Worker | null {
  if (workerUnavailable || typeof Worker === 'undefined') {
    return null;
  }
  if (workerInstance) {
    return workerInstance;
  }

  try {
    const workerUrl = new URL('./elk.worker.ts', import.meta.url);
    if (
      typeof window !== 'undefined' &&
      window.location?.origin &&
      workerUrl.origin !== window.location.origin
    ) {
      workerUnavailable = true;
      return null;
    }

    const worker = new Worker(workerUrl, {
      type: 'module',
    });

    worker.onmessage = (event: MessageEvent<ElkWorkerResponse>) => {
      const { id, layout, error } = event.data;
      const pending = pendingRequests.get(id);
      if (!pending) {
        // Stale or already-cancelled response — ignore cleanly
        return;
      }
      pendingRequests.delete(id);

      if (id < latestRequestId) {
        pending.reject(new LayoutCancelledError(id));
        return;
      }

      if (error || !layout) {
        pending.reject(new Error(error ?? 'ELK worker returned an empty layout'));
      } else {
        pending.resolve(layout);
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      // Fall back to main-thread ELK if worker crashes or is blocked by CSP
      workerUnavailable = true;
      worker.terminate();
      workerInstance = null;

      const err = new Error(event.message || 'ELK Web Worker error');
      for (const [id, pending] of pendingRequests.entries()) {
        pendingRequests.delete(id);
        pending.reject(err);
      }
    };

    workerInstance = worker;
    return worker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

function runWorkerLayout(requestId: number, graph: ElkNode, worker: Worker): Promise<ElkNode> {
  return new Promise<ElkNode>((resolve, reject) => {
    pendingRequests.set(requestId, { id: requestId, resolve, reject });
    const message: ElkWorkerRequest = { id: requestId, graph };
    try {
      worker.postMessage(message);
    } catch (err: unknown) {
      pendingRequests.delete(requestId);
      reject(err);
    }
  });
}

/**
 * Cancels any currently pending ELK layout requests.
 */
function cancelPendingElkLayout(): void {
  const nextId = ++latestRequestId;
  rejectSupersededRequests(nextId);
}

/**
 * Returns the monotonic ID of the most recently dispatched ELK layout request.
 */
export function getLatestLayoutRequestId(): number {
  return latestRequestId;
}

/**
 * Terminates the active ELK Web Worker (e.g. for cleanup or tests) and resets state.
 */
export function terminateElkWorker(): void {
  cancelPendingElkLayout();
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
  }
  workerUnavailable = false;
}

/**
 * Computes ELK layout off the main thread via Vite module Web Worker with
 * request-ID cancellation (superseding stale in-flight requests) and automatic
 * main-thread fallback when `Worker` is unavailable (e.g. Vitest/Node or strict CSP).
 */
export async function computeElkLayoutAsync(
  projected: ProjectedLayerInput,
  sizeOverrides: LayerLayoutOverrides = {},
  options: ComputeElkLayoutOptions = {}
): Promise<ElkLayoutResult> {
  const requestId = ++latestRequestId;
  rejectSupersededRequests(requestId);

  if (projected.nodes.length === 0) {
    return { nodes: [], edges: [] };
  }

  const worker = getOrCreateWorker();
  if (!worker) {
    const result = await computeElkLayout(projected, sizeOverrides, options);
    if (requestId < latestRequestId) {
      throw new LayoutCancelledError(requestId);
    }
    return result;
  }

  const elkGraph = buildElkGraph(projected, sizeOverrides, options);
  try {
    const laidOut = await runWorkerLayout(requestId, elkGraph, worker);
    if (requestId < latestRequestId) {
      throw new LayoutCancelledError(requestId);
    }
    return materializeElkLayout(projected, laidOut, sizeOverrides, options);
  } catch (err: unknown) {
    if (isLayoutCancelledError(err)) {
      throw err;
    }
    // If worker failed due to CSP/runtime error, fall back to main thread once
    if (workerUnavailable) {
      const fallback = await computeElkLayout(projected, sizeOverrides, options);
      if (requestId < latestRequestId) {
        throw new LayoutCancelledError(requestId);
      }
      return fallback;
    }
    throw err;
  }
}
