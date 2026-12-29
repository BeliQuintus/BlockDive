/**
 * Pure TypeScript mirror of `python/blueprint_engine.py` for standalone static
 * browser mode (no dev server or VS Code host required).
 */

import type {
  AgentSuggestion,
  BlockDiveBlueprint,
  BlockVerificationItem,
  BlueprintVerificationReport,
  EdgeVerificationItem,
  FlowGraph,
  FlowNode,
  GhostBlock,
  InputParam,
  OutputParam,
  RemovalVerificationItem,
} from '../types';

const IO_ERROR_KEYWORDS = new Set([
  'fetch',
  'parse',
  'query',
  'auth',
  'verify',
  'load',
  'write',
  'api',
  'http',
  'db',
  'sql',
  'request',
  'save',
]);
const ERROR_HANDLING_KEYWORDS = new Set([
  'error',
  'exception',
  'retry',
  'fallback',
  'try',
  'result',
  'either',
]);
const CACHE_KEYWORDS = new Set(['fetch', 'query', 'search', 'compute', 'load']);
const CACHE_MENTION_KEYWORDS = new Set([
  'cache',
  'cached',
  'caching',
  'memo',
  'memoize',
  'lru',
  'ttl',
  'store',
]);
const STOPWORDS = new Set(['a', 'an', 'the', 'of', 'to', 'for', 'with', 'from', 'by', 'in', 'on', 'get', 'set']);

function splitIdentTokens(text: string): Set<string> {
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const parts = spaced.toLowerCase().split(/[^a-z0-9]+/);
  return new Set(parts.filter((p) => p.length > 1 && !STOPWORDS.has(p)));
}

function normalizeStem(label: string): string {
  let s = label.trim().toLowerCase();
  if (s.endsWith('.py')) {
    s = s.slice(0, -3);
  }
  return s.replace(/[^a-z0-9]+/g, '');
}

function tokenJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) {
      inter += 1;
    }
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let buf = '';
  for (const ch of text) {
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      if (buf.trim()) parts.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function normalizeTypeVariants(typeStr: string | undefined): Set<string> | null {
  if (!typeStr) return null;
  const raw = typeStr.trim();
  if (!raw || ['any', 'typing.any', 'object', 'unknown'].includes(raw.toLowerCase())) {
    return null;
  }

  const expand = (t: string): Set<string> => {
    const s = t.trim();
    const low = s.toLowerCase();
    if (!s || ['any', 'typing.any', 'object', 'unknown'].includes(low)) {
      return new Set();
    }
    if (low === 'none') {
      return new Set(['none']);
    }
    const unionParts = splitTopLevel(s, '|');
    if (unionParts.length > 1) {
      const out = new Set<string>();
      for (const p of unionParts) {
        for (const v of expand(p)) out.add(v);
      }
      return out;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_.]*)\[(.*)\]$/.exec(s);
    if (match) {
      const head = (match[1] ?? '').split('.').pop() ?? '';
      const inner = match[2] ?? '';
      if (head === 'Optional') {
        const out = expand(inner);
        out.add('none');
        return out;
      }
      if (head === 'Union') {
        const out = new Set<string>();
        for (const p of splitTopLevel(inner, ',')) {
          for (const v of expand(p)) out.add(v);
        }
        return out;
      }
      if (head === 'Annotated' || head === 'Final' || head === 'ClassVar') {
        const first = splitTopLevel(inner, ',')[0] ?? '';
        return expand(first);
      }
      return new Set([head.toLowerCase()]);
    }
    const tail = s.split('.').pop() ?? s;
    return new Set([tail.toLowerCase()]);
  };

  const variants = expand(raw);
  return variants.size === 0 ? null : variants;
}

function typesCompatible(
  outType: string | undefined,
  inType: string | undefined
): { ok: boolean; outT: string; inT: string } {
  const outVars = normalizeTypeVariants(outType);
  const inVars = normalizeTypeVariants(inType);
  if (!outVars || !inVars) {
    return { ok: true, outT: outType || 'any', inT: inType || 'any' };
  }
  const expanded = new Set(outVars);
  if (expanded.has('int')) {
    expanded.add('float');
  }
  for (const v of expanded) {
    if (inVars.has(v)) {
      return { ok: true, outT: outType ?? '', inT: inType ?? '' };
    }
  }
  return { ok: false, outT: outType ?? '', inT: inType ?? '' };
}

function flattenGraph(graph: FlowGraph): {
  byId: Map<string, FlowNode>;
  childrenMap: Map<string, string[]>;
} {
  const byId = new Map<string, FlowNode>();
  const childrenMap = new Map<string, string[]>();
  const walk = (nodes: FlowNode[]) => {
    for (const node of nodes) {
      byId.set(node.id, node);
      childrenMap.set(
        node.id,
        node.children.map((c) => c.id)
      );
      if (node.children.length > 0) {
        walk(node.children);
      }
    }
  };
  walk(graph.nodes);
  return { byId, childrenMap };
}

function collectDescendants(nodeId: string, childrenMap: Map<string, string[]>): Set<string> {
  const result = new Set<string>([nodeId]);
  const stack = [nodeId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const childId of childrenMap.get(cur) ?? []) {
      if (!result.has(childId)) {
        result.add(childId);
        stack.push(childId);
      }
    }
  }
  return result;
}

function hasAny(tokens: Set<string>, candidates: Set<string>): boolean {
  for (const t of tokens) {
    if (candidates.has(t)) return true;
  }
  return false;
}

interface NodeLike {
  id: string;
  label: string;
  docstring?: string;
  notes?: string[];
  inputs: InputParam[];
  outputs: OutputParam[];
}

export function reviewBlueprintLocally(
  blueprint: BlockDiveBlueprint,
  graph: FlowGraph
): AgentSuggestion[] {
  const { byId: realById } = flattenGraph(graph);
  const ghostById = new Map<string, GhostBlock>();
  const allNodes = new Map<string, NodeLike>();

  for (const [id, node] of realById.entries()) {
    allNodes.set(id, {
      id,
      label: node.label,
      docstring: node.docstring,
      inputs: node.inputs,
      outputs: node.outputs,
    });
  }
  for (const g of blueprint.ghostBlocks) {
    ghostById.set(g.id, g);
    allNodes.set(g.id, {
      id: g.id,
      label: g.label,
      notes: g.notes,
      inputs: g.inputs,
      outputs: g.outputs,
    });
  }

  const suggestions: AgentSuggestion[] = [];
  const seenIds = new Set<string>();
  const push = (sug: AgentSuggestion) => {
    if (!seenIds.has(sug.id)) {
      seenIds.add(sug.id);
      suggestions.push(sug);
    }
  };

  // 1. Reuse alerts
  const reusable = Array.from(realById.values()).filter((n) =>
    ['class', 'function', 'method', 'module'].includes(n.kind)
  );
  for (const ghost of blueprint.ghostBlocks) {
    const gStem = normalizeStem(ghost.label);
    const gTokens = splitIdentTokens(ghost.label);
    for (const real of reusable) {
      const exact = ghost.label.trim().toLowerCase() === real.label.trim().toLowerCase();
      const stemMatch = Boolean(gStem && gStem === normalizeStem(real.label));
      const jaccard = tokenJaccard(gTokens, splitIdentTokens(real.label));
      if (exact || stemMatch || jaccard >= 0.6) {
        push({
          id: `sug:reuse:${ghost.id}:${real.id}`,
          category: 'reuse_alert',
          severity: 'warning',
          title: `Potential reuse: '${real.label}'`,
          message: `Planned ${ghost.kind} '${ghost.label}' resembles existing ${real.kind} '${real.qualifiedName || real.label}'. Consider reusing or extending it.`,
          targetNodeIds: [ghost.id],
          relatedNodeIds: [real.id],
          visible: true,
          dismissed: false,
        });
      }
    }
  }

  // 2. Type mismatches on planned edges
  const incomingCounts = new Map<string, number>();
  const plannedNeighbors = new Map<string, string[]>();
  for (const pe of blueprint.plannedEdges) {
    incomingCounts.set(pe.target, (incomingCounts.get(pe.target) ?? 0) + 1);
    const sNbr = plannedNeighbors.get(pe.source) ?? [];
    sNbr.push(pe.target);
    plannedNeighbors.set(pe.source, sNbr);
    const tNbr = plannedNeighbors.get(pe.target) ?? [];
    tNbr.push(pe.source);
    plannedNeighbors.set(pe.target, tNbr);

    const src = allNodes.get(pe.source);
    const tgt = allNodes.get(pe.target);
    if (!src || !tgt) continue;
    const outPort = pe.sourcePort
      ? src.outputs.find((o) => o.name === pe.sourcePort) ?? src.outputs[0]
      : src.outputs[0];
    const inPort = pe.targetPort
      ? tgt.inputs.find((i) => i.name === pe.targetPort) ?? tgt.inputs[0]
      : tgt.inputs[0];
    if (!outPort || !inPort) continue;
    const cmp = typesCompatible(outPort.type, inPort.type);
    if (!cmp.ok) {
      push({
        id: `sug:type:${pe.id}`,
        category: 'type_mismatch',
        severity: 'error',
        title: `Type mismatch: ${cmp.outT} -> ${cmp.inT}`,
        message: `Planned edge '${pe.label || pe.id}' connects ${src.label}.${outPort.name} (${cmp.outT}) to ${tgt.label}.${inPort.name} (${cmp.inT}).`,
        targetNodeIds: [pe.source, pe.target],
        relatedNodeIds: [],
        visible: true,
        dismissed: false,
      });
    }
  }

  // 3. Missing error paths on ghost blocks
  for (const ghost of blueprint.ghostBlocks) {
    const notesText = ghost.notes.join(' ');
    const intentText = (blueprint.intentNotes[ghost.id] ?? []).join(' ');
    const outputsText = ghost.outputs.map((o) => `${o.name} ${o.type}`).join(' ');
    const tokens = splitIdentTokens(`${ghost.label} ${notesText} ${intentText}`);
    const errTokens = splitIdentTokens(`${notesText} ${intentText} ${outputsText}`);
    if (hasAny(tokens, IO_ERROR_KEYWORDS) && !hasAny(errTokens, ERROR_HANDLING_KEYWORDS)) {
      push({
        id: `sug:err:${ghost.id}`,
        category: 'missing_error_path',
        severity: 'warning',
        title: `Missing error path on '${ghost.label}'`,
        message: `'${ghost.label}' appears to perform I/O, parsing, DB, or auth work without documented error, retry, or fallback handling.`,
        targetNodeIds: [ghost.id],
        relatedNodeIds: [],
        visible: true,
        dismissed: false,
      });
    }
  }

  // 3b. Removal impact warnings
  for (const remId of blueprint.removalMarks.nodeIds) {
    const real = realById.get(remId);
    if (!real) continue;
    const callers = graph.edges
      .filter((e) => e.target === remId && e.kind === 'call_flow')
      .map((e) => e.source);
    const uniqueCallers = Array.from(new Set(callers));
    if (real.metrics.inDegree > 0 || real.metrics.externalInDegree > 0 || uniqueCallers.length > 0) {
      const labels = uniqueCallers
        .map((id) => realById.get(id)?.label ?? id)
        .slice(0, 4);
      const summary =
        labels.length > 0
          ? `Callers: ${labels.join(', ')}${uniqueCallers.length > 4 ? ` (+${uniqueCallers.length - 4} more)` : ''}`
          : `inDegree=${real.metrics.inDegree}, externalInDegree=${real.metrics.externalInDegree}`;
      push({
        id: `sug:remove_impact:${remId}`,
        category: 'missing_error_path',
        severity: 'warning',
        title: `Removal breaks callers of '${real.label}'`,
        message: `Real ${real.kind} '${real.qualifiedName || real.label}' is marked for removal while still referenced (${summary}).`,
        targetNodeIds: [remId],
        relatedNodeIds: uniqueCallers,
        visible: true,
        dismissed: false,
      });
    }
  }

  // 4. Missing cache / batching paths
  const isCacheLike = (n: NodeLike) =>
    hasAny(
      splitIdentTokens(`${n.label} ${(n.notes ?? []).join(' ')} ${n.docstring ?? ''}`),
      CACHE_MENTION_KEYWORDS
    );
  for (const ghost of blueprint.ghostBlocks) {
    const notesText = ghost.notes.join(' ');
    const intentText = (blueprint.intentNotes[ghost.id] ?? []).join(' ');
    const tokens = splitIdentTokens(`${ghost.label} ${notesText} ${intentText}`);
    const inCount = incomingCounts.get(ghost.id) ?? 0;
    if (inCount < 2 && !hasAny(tokens, CACHE_KEYWORDS)) continue;
    const hasMention = hasAny(tokens, CACHE_MENTION_KEYWORDS);
    const hasNeighbor = (plannedNeighbors.get(ghost.id) ?? []).some((nid) => {
      const nbr = allNodes.get(nid);
      return nbr ? isCacheLike(nbr) : false;
    });
    if (!hasMention && !hasNeighbor) {
      push({
        id: `sug:cache:${ghost.id}`,
        category: 'missing_cache_path',
        severity: 'info',
        title: `Consider caching/batching for '${ghost.label}'`,
        message: `'${ghost.label}' has ${inCount} incoming planned connector(s) or data-loading semantics with no adjacent cache/store block.`,
        targetNodeIds: [ghost.id],
        relatedNodeIds: [],
        visible: true,
        dismissed: false,
      });
    }
  }

  return suggestions;
}

export function verifyBlueprintLocally(
  blueprint: BlockDiveBlueprint,
  actualGraph: FlowGraph
): BlueprintVerificationReport {
  const { byId: realById, childrenMap } = flattenGraph(actualGraph);
  const actualEdgeIds = new Set(actualGraph.edges.map((e) => e.id));
  const kindRank: Record<string, number> = {
    folder: 0,
    module: 1,
    class: 2,
    function: 3,
    method: 4,
  };
  const ordered = [...blueprint.ghostBlocks].sort(
    (a, b) => (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9)
  );
  const matchedGhostToActual = new Map<string, string>();
  const blocks: BlockVerificationItem[] = [];

  for (const ghost of ordered) {
    const gLabel = ghost.label.trim().toLowerCase();
    const gQname = ghost.qualifiedName.trim().toLowerCase();
    const gStem = normalizeStem(ghost.label);
    const expectedParent = ghost.parentId
      ? realById.has(ghost.parentId)
        ? ghost.parentId
        : matchedGhostToActual.get(ghost.parentId) ?? null
      : null;

    let best: { score: number; node: FlowNode } | null = null;
    for (const real of realById.values()) {
      if (real.kind !== ghost.kind) continue;
      const rLabel = real.label.trim().toLowerCase();
      const rQname = real.qualifiedName.trim().toLowerCase();
      let score = 0;
      if (rQname === gQname) score = 100;
      else if (rLabel === gLabel) score = 80;
      else if (gStem && normalizeStem(rLabel) === gStem) score = 60;
      else continue;
      if (expectedParent && real.parentId === expectedParent) score += 25;
      if (!best || score > best.score) {
        best = { score, node: real };
      }
    }

    if (!best) {
      blocks.push({
        id: ghost.id,
        label: ghost.label,
        kind: ghost.kind,
        status: 'missing',
        matchedNodeId: null,
        portMismatches: [],
      });
      continue;
    }

    matchedGhostToActual.set(ghost.id, best.node.id);
    const mismatches: string[] = [];
    const actualInputs = new Map(best.node.inputs.map((i) => [i.name, i]));
    for (const gp of ghost.inputs) {
      const actualIn = actualInputs.get(gp.name);
      if (!actualIn) {
        mismatches.push(`Missing input parameter '${gp.name}'`);
        continue;
      }
      const cmp = typesCompatible(gp.type, actualIn.type);
      if (!cmp.ok) {
        mismatches.push(`Input '${gp.name}' type mismatch: planned ${cmp.outT}, actual ${cmp.inT}`);
      }
    }
    for (let i = 0; i < ghost.outputs.length; i += 1) {
      const go = ghost.outputs[i]!;
      const actualOut =
        best.node.outputs.find((o) => o.name === go.name) ?? best.node.outputs[i];
      if (!actualOut) {
        mismatches.push(`Missing output '${go.name}'`);
        continue;
      }
      const cmp = typesCompatible(go.type, actualOut.type);
      if (!cmp.ok) {
        mismatches.push(`Output '${go.name}' type mismatch: planned ${cmp.outT}, actual ${cmp.inT}`);
      }
    }

    blocks.push({
      id: ghost.id,
      label: ghost.label,
      kind: ghost.kind,
      status: 'implemented',
      matchedNodeId: best.node.id,
      portMismatches: mismatches,
    });
  }

  const edges: EdgeVerificationItem[] = blueprint.plannedEdges.map((pe) => {
    const srcId = matchedGhostToActual.get(pe.source) ?? (realById.has(pe.source) ? pe.source : null);
    const tgtId = matchedGhostToActual.get(pe.target) ?? (realById.has(pe.target) ? pe.target : null);
    let matchedEdgeId: string | null = null;
    if (srcId && tgtId) {
      const srcSet = collectDescendants(srcId, childrenMap);
      const tgtSet = collectDescendants(tgtId, childrenMap);
      const found = actualGraph.edges.find((e) => srcSet.has(e.source) && tgtSet.has(e.target));
      if (found) matchedEdgeId = found.id;
    }
    return {
      id: pe.id,
      source: pe.source,
      target: pe.target,
      label: pe.label,
      status: matchedEdgeId ? 'implemented' : 'missing',
      matchedEdgeId,
    };
  });

  const removals: RemovalVerificationItem[] = [
    ...blueprint.removalMarks.nodeIds.map((id) => ({
      targetType: 'node' as const,
      id,
      status: realById.has(id) ? ('still_present' as const) : ('removed' as const),
    })),
    ...blueprint.removalMarks.edgeIds.map((id) => ({
      targetType: 'edge' as const,
      id,
      status: actualEdgeIds.has(id) ? ('still_present' as const) : ('removed' as const),
    })),
  ];

  const implementedBlocks = blocks.filter((b) => b.status === 'implemented').length;
  const missingBlocks = blocks.filter((b) => b.status === 'missing').length;
  const portMismatchBlocks = blocks.filter((b) => b.portMismatches.length > 0).length;
  const implementedEdges = edges.filter((e) => e.status === 'implemented').length;
  const missingEdges = edges.filter((e) => e.status === 'missing').length;
  const completedRemovals = removals.filter((r) => r.status === 'removed').length;
  const remainingRemovals = removals.filter((r) => r.status === 'still_present').length;

  return {
    verifiedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    blueprintLocked: blueprint.locked,
    summary: {
      totalPlannedBlocks: blocks.length,
      implementedBlocks,
      missingBlocks,
      portMismatchBlocks,
      totalPlannedEdges: edges.length,
      implementedEdges,
      missingEdges,
      totalMarkedRemovals: removals.length,
      completedRemovals,
      remainingRemovals,
      passed:
        missingBlocks === 0 &&
        portMismatchBlocks === 0 &&
        missingEdges === 0 &&
        remainingRemovals === 0,
    },
    blocks,
    edges,
    removals,
  };
}
