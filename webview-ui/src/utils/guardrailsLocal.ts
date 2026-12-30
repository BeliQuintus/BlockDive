/**
 * Pure client-side architectural guardrail evaluator mirroring
 * `python/telemetry_lenses.py:evaluate_guardrails`.
 *
 * Used in standalone demo mode (and for instant preview before saving
 * `.blockdive.rules.json` via the dev server or VS Code host).
 */

import type { ArchRule, ArchRulesConfig, Diagnostic, FlowEdge, FlowGraph, FlowNode } from '../types';

function globToRegex(pattern: string): RegExp {
  const pat = (pattern || '').replace(/\\/g, '/').trim();
  let re = '^';
  let i = 0;
  while (i < pat.length) {
    const c = pat[i] ?? '';
    if (c === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (c === '?') {
      re += '[^/]';
      i += 1;
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re);
}

function getNodeMatchKeys(node: FlowNode): string[] {
  const keys = new Set<string>();
  if (node.label) {
    keys.add(node.label);
  }
  if (node.qualifiedName) {
    keys.add(node.qualifiedName);
    keys.add(node.qualifiedName.replace(/::/g, '/'));
  }
  if (node.kind === 'library') {
    const clean = node.label.replace(/^<|>$/g, '');
    keys.add(`lib:${node.label}`);
    keys.add(`lib:${clean}`);
    keys.add(clean);
    return Array.from(keys);
  }
  if (node.kind === 'ext_input' || node.kind === 'ext_output') {
    return Array.from(keys);
  }
  if (node.file) {
    const fpath = node.file.replace(/\\/g, '/');
    keys.add(fpath);
    const parts = fpath.split('/').filter(Boolean);
    const lastPart = parts[parts.length - 1];
    if (lastPart) {
      keys.add(lastPart);
    }
    for (let k = 1; k <= Math.min(parts.length, 5); k += 1) {
      keys.add(parts.slice(-k).join('/'));
    }
  }
  if (node.kind === 'folder' && node.qualifiedName) {
    const q = node.qualifiedName.replace(/\/+$/, '');
    keys.add(q);
    keys.add(`${q}/`);
  }
  return Array.from(keys);
}

function nodeMatchesPattern(node: FlowNode, pattern: string, rx: RegExp): boolean {
  const pat = (pattern || '').replace(/\\/g, '/').trim();
  if (!pat) {
    return false;
  }
  const hasWildcard = pat.includes('*') || pat.includes('?');
  for (const key of getNodeMatchKeys(node)) {
    if (rx.test(key)) {
      return true;
    }
    if (pat.endsWith('/') && key.startsWith(pat)) {
      return true;
    }
    if (!hasWildcard && key.startsWith(`${pat.replace(/\/+$/, '')}/`)) {
      return true;
    }
    if (pat.includes('/') && key.endsWith(`/${pat.replace(/^\/+/, '')}`)) {
      return true;
    }
  }
  return false;
}

function indexAllNodes(nodes: FlowNode[], map: Record<string, FlowNode> = {}): Record<string, FlowNode> {
  for (const n of nodes) {
    map[n.id] = n;
    if (n.children.length > 0) {
      indexAllNodes(n.children, map);
    }
  }
  return map;
}

export function evaluateGuardrailsLocally(
  graph: FlowGraph,
  config: ArchRulesConfig,
  rulesFile = '.blockdive.rules.json'
): FlowGraph {
  const nodeById = indexAllNodes(graph.nodes);
  const activeRules: Array<{ rule: ArchRule; fromRx: RegExp; toRx: RegExp }> = [];
  for (const rule of config.rules) {
    if (rule.enabled === false) {
      continue;
    }
    const fromPat = (rule.from || '').trim();
    const toPat = (rule.to || '').trim();
    if (!fromPat || !toPat) {
      continue;
    }
    activeRules.push({
      rule,
      fromRx: globToRegex(fromPat),
      toRx: globToRegex(toPat),
    });
  }

  const getAncestorChain = (nodeId: string): FlowNode[] => {
    const chain: FlowNode[] = [];
    const seen = new Set<string>();
    let cur: FlowNode | undefined = nodeById[nodeId];
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(cur);
      cur = cur.parentId ? nodeById[cur.parentId] : undefined;
    }
    return chain;
  };

  let violationCount = 0;
  let errorCount = 0;
  let warningCount = 0;
  const newDiags: Diagnostic[] = graph.diagnostics.filter((d) => d.code !== 'ARCH_RULE_VIOLATION');

  const nextEdges: FlowEdge[] = graph.edges.map((edge) => {
    const srcChain = getAncestorChain(edge.source);
    const tgtChain = getAncestorChain(edge.target);
    let matched: ArchRule | null = null;
    if (srcChain.length > 0 && tgtChain.length > 0) {
      for (const entry of activeRules) {
        if (
          srcChain.some((sn) => nodeMatchesPattern(sn, entry.rule.from, entry.fromRx)) &&
          tgtChain.some((tn) => nodeMatchesPattern(tn, entry.rule.to, entry.toRx))
        ) {
          matched = entry.rule;
          break;
        }
      }
    }

    if (!matched) {
      if (!edge.violation) {
        return edge;
      }
      const { violation: _drop, ...rest } = edge;
      return rest;
    }

    const sev = matched.severity === 'warning' ? 'warning' : 'error';
    const msg =
      matched.message || `Forbidden dependency: ${matched.from} -> ${matched.to}`;
    violationCount += 1;
    if (sev === 'warning') {
      warningCount += 1;
    } else {
      errorCount += 1;
    }
    const srcNode = srcChain[0]!;
    const tgtNode = tgtChain[0]!;
    newDiags.push({
      severity: sev,
      code: 'ARCH_RULE_VIOLATION',
      message: `[${matched.id}] ${msg} (${srcNode.label} -> ${tgtNode.label})`,
      file: srcNode.file,
      line: srcNode.line,
      col: srcNode.col,
    });
    return {
      ...edge,
      violation: {
        ruleId: matched.id,
        severity: sev,
        message: msg,
        fromPattern: matched.from,
        toPattern: matched.to,
      },
    };
  });

  return {
    ...graph,
    edges: nextEdges,
    diagnostics: newDiags,
    guardrails: {
      ruleCount: activeRules.length,
      violationCount,
      errorCount,
      warningCount,
      rulesFile,
    },
  };
}
