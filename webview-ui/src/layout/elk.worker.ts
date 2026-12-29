import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';

export interface ElkWorkerRequest {
  id: number;
  graph: ElkNode;
}

export interface ElkWorkerResponse {
  id: number;
  layout?: ElkNode;
  error?: string;
}

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<ElkWorkerRequest>) => void) | null;
  postMessage: (message: ElkWorkerResponse) => void;
}

const workerSelf = globalThis as unknown as WorkerScopeLike;
const elk = new ELK();

workerSelf.onmessage = async (event: MessageEvent<ElkWorkerRequest>) => {
  const { id, graph } = event.data;
  try {
    const layout = await elk.layout(graph);
    workerSelf.postMessage({ id, layout });
  } catch (err: unknown) {
    workerSelf.postMessage({
      id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
