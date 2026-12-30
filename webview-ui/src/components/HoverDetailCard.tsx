import { memo, useMemo } from 'react';
import { useFlowStore } from '../store/useFlowStore';
import type { EdgeDiffStatus, EdgeKind, FlowNode, RuleViolation } from '../types';
import { getKindBadge, resolveBreakingContract } from './FlowBlockNode';
import type { FlowCustomRFEdge } from './FlowEdge';
import '../styles/canvas.css';

export interface HoverDetailCardProps {
  /**
   * Optional rendered React Flow edges for the active layer.
   * Passing this enables hover cards for lifted/merged edges whose IDs
   * are synthesized during layer projection (`lifted:...`).
   */
  edges?: readonly FlowCustomRFEdge[];
}

export interface ResolvedHoverEdge {
  id: string;
  source: string;
  target: string;
  sourceName: string;
  targetName: string;
  kind: EdgeKind;
  label: string;
  weight: number;
  isFeedback: boolean;
  diffStatus?: EdgeDiffStatus;
  violation?: RuleViolation;
  runtimeCount?: number;
}

export function formatSourceLocation(node: Pick<FlowNode, 'file' | 'line' | 'endLine'>): string | null {
  if (!node.file) {
    return null;
  }
  if (node.line > 0) {
    if (node.endLine > node.line) {
      return `${node.file}:${node.line}-${node.endLine}`;
    }
    return `${node.file}:${node.line}`;
  }
  return node.file;
}

function resolveHoveredEdge(
  hoveredEdgeId: string | null,
  rfEdges: readonly FlowCustomRFEdge[] | undefined,
  graphEdges: readonly {
    id: string;
    source: string;
    target: string;
    kind: EdgeKind;
    label: string;
    weight: number;
    is_feedback: boolean;
    diffStatus?: EdgeDiffStatus;
  }[] | undefined,
  nodeById: Record<string, FlowNode>
): ResolvedHoverEdge | null {
  if (!hoveredEdgeId) {
    return null;
  }

  const rendered = rfEdges?.find((e) => e.id === hoveredEdgeId);
  if (rendered) {
    const kind: EdgeKind = rendered.data?.kind ?? 'call_flow';
    const isFeedback = Boolean(
      rendered.data?.isFeedback ?? rendered.data?.is_feedback ?? kind === 'state_feedback'
    );
    const weight =
      typeof rendered.data?.weight === 'number' && rendered.data.weight > 0
        ? rendered.data.weight
        : 1;
    const label =
      typeof rendered.data?.label === 'string'
        ? rendered.data.label
        : typeof rendered.label === 'string'
          ? rendered.label
          : '';
    return {
      id: rendered.id,
      source: rendered.source,
      target: rendered.target,
      sourceName: rendered.data?.sourceLabel ?? nodeById[rendered.source]?.label ?? rendered.source,
      targetName: rendered.data?.targetLabel ?? nodeById[rendered.target]?.label ?? rendered.target,
      kind,
      label,
      weight,
      isFeedback,
      diffStatus: rendered.data?.diffStatus,
      violation: rendered.data?.violation,
      runtimeCount: rendered.data?.runtimeCount,
    };
  }

  const raw = graphEdges?.find((e) => e.id === hoveredEdgeId);
  if (raw) {
    return {
      id: raw.id,
      source: raw.source,
      target: raw.target,
      sourceName: nodeById[raw.source]?.label ?? raw.source,
      targetName: nodeById[raw.target]?.label ?? raw.target,
      kind: raw.kind,
      label: raw.label,
      weight: raw.weight,
      isFeedback: raw.is_feedback,
      diffStatus: raw.diffStatus,
    };
  }

  return null;
}

function HoverDetailCardComponent({ edges }: HoverDetailCardProps) {
  const hoveredNodeId = useFlowStore((s) => s.hoveredNodeId);
  const hoveredEdgeId = useFlowStore((s) => s.hoveredEdgeId);
  const nodeById = useFlowStore((s) => s.nodeById);
  const graphEdges = useFlowStore((s) => s.graph?.edges);
  const strictContracts = useFlowStore((s) => s.strictContracts);
  const blueprint = useFlowStore((s) => s.blueprint);

  const hoveredNode = useMemo(() => {
    if (!hoveredNodeId) return null;
    const real = nodeById[hoveredNodeId];
    if (real) return real;
    const ghost = blueprint.ghostBlocks.find((g) => g.id === hoveredNodeId);
    if (!ghost) return null;
    return {
      id: ghost.id,
      parentId: ghost.parentId,
      kind: ghost.kind === 'folder' ? 'folder' : ghost.kind,
      subkind: ghost.kind === 'folder' ? 'package' : 'planned_ghost',
      label: ghost.label,
      qualifiedName: ghost.qualifiedName,
      file: '',
      line: 0,
      endLine: 0,
      col: 0,
      depth: 0,
      importance: 0.75,
      docstring: ghost.notes.join('\n'),
      signature: '',
      inputs: ghost.inputs,
      outputs: ghost.outputs,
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
    } as FlowNode;
  }, [hoveredNodeId, nodeById, blueprint.ghostBlocks]);
  const hoveredEdge = useMemo(
    () =>
      hoveredNode
        ? null
        : resolveHoveredEdge(hoveredEdgeId, edges, graphEdges, nodeById),
    [hoveredNode, hoveredEdgeId, edges, graphEdges, nodeById]
  );

  if (!hoveredNode && !hoveredEdge) {
    return null;
  }

  if (hoveredNode) {
    const badge = getKindBadge(hoveredNode);
    const location = formatSourceLocation(hoveredNode);
    const diff = hoveredNode.diff;
    const diffStatus = diff?.status ?? (hoveredNode.isGhostDeleted ? 'deleted' : undefined);
    const isBreaking = resolveBreakingContract(diff, strictContracts);

    return (
      <aside className="hover-detail-card" role="status" aria-live="polite" data-hover-type="node">
        <div className="hover-detail-card__header">
          <span className="hover-detail-card__kind" style={{ backgroundColor: badge.accent }}>
            {badge.text}
          </span>
          {hoveredNode.subkind && (
            <span className="hover-detail-card__subkind">{hoveredNode.subkind}</span>
          )}
          {diffStatus && diffStatus !== 'unchanged' && (
            <span className={`flow-block__diff-badge flow-block__diff-badge--${diffStatus}`}>
              {diffStatus === 'added' ? '+ADD' : diffStatus === 'modified' ? '~MOD' : '-DEL'}
            </span>
          )}
        </div>

        <div className="hover-detail-card__title">{hoveredNode.label}</div>

        {location && <div className="hover-detail-card__location">{location}</div>}
        {hoveredNode.declarationFile && (
          <div className="hover-detail-card__location" data-cpp-decl="true">
            Decl: {hoveredNode.declarationFile}:{hoveredNode.declarationLine ?? 1}
          </div>
        )}
        {hoveredNode.usr && (
          <div className="hover-detail-card__location" style={{ opacity: 0.72 }}>
            USR: {hoveredNode.usr}
          </div>
        )}

        {isBreaking && diff && (
          <div className="hover-detail-card__breaking-banner" data-breaking-contract="true">
            <div className="hover-detail-card__breaking-title">
              <span>!API Breaking Contract</span>
              {strictContracts && diff.isStrictBreakingContract && !diff.isBreakingContract && (
                <span>(Strict)</span>
              )}
            </div>
            <div className="hover-detail-card__breaking-meta">
              {diff.contractChangeKind && diff.contractChangeKind !== 'none' && (
                <div>Kind: {diff.contractChangeKind.replace('_', ' ')}</div>
              )}
              {typeof diff.incomingCallerCount === 'number' && (
                <div>
                  Impacts {diff.incomingCallerCount}{' '}
                  {diff.incomingCallerCount === 1 ? 'incoming caller' : 'incoming callers'}
                </div>
              )}
              {diff.changedFields.length > 0 && (
                <div className="hover-detail-card__changed-fields">
                  Changed: {diff.changedFields.join(', ')}
                </div>
              )}
            </div>
          </div>
        )}

        {!isBreaking && diff && diffStatus && diffStatus !== 'unchanged' && (
          <div className="hover-detail-card__diff-banner" data-diff-summary="true">
            <span>Diff: {diffStatus}</span>
            {diff.changedFields.length > 0 && (
              <span className="hover-detail-card__changed-fields">
                ({diff.changedFields.join(', ')})
              </span>
            )}
          </div>
        )}

        {hoveredNode.signature && (
          <pre className="hover-detail-card__signature">{hoveredNode.signature}</pre>
        )}

        {hoveredNode.docstring && (
          <p className="hover-detail-card__docstring">{hoveredNode.docstring}</p>
        )}

        <div className="hover-detail-card__metrics">
          <div className="hover-detail-card__metric">
            <span className="hover-detail-card__metric-label">LOC</span>
            <span className="hover-detail-card__metric-value">{hoveredNode.metrics.loc}</span>
          </div>
          <div className="hover-detail-card__metric">
            <span className="hover-detail-card__metric-label">Complexity</span>
            <span className="hover-detail-card__metric-value">
              {hoveredNode.metrics.complexity}
            </span>
          </div>
          <div className="hover-detail-card__metric">
            <span className="hover-detail-card__metric-label">In / Out</span>
            <span className="hover-detail-card__metric-value">
              {hoveredNode.metrics.inDegree} / {hoveredNode.metrics.outDegree}
            </span>
          </div>
          <div className="hover-detail-card__metric">
            <span className="hover-detail-card__metric-label">Ext In</span>
            <span className="hover-detail-card__metric-value">
              {hoveredNode.metrics.externalInDegree}
            </span>
          </div>
          <div className="hover-detail-card__metric">
            <span className="hover-detail-card__metric-label">Ext Out</span>
            <span className="hover-detail-card__metric-value">
              {hoveredNode.metrics.externalOutDegree}
            </span>
          </div>
          <div className="hover-detail-card__metric">
            <span className="hover-detail-card__metric-label">Children</span>
            <span className="hover-detail-card__metric-value">{hoveredNode.children.length}</span>
          </div>
        </div>

        {hoveredNode.unresolvedCalls.length > 0 && (
          <div className="hover-detail-card__unresolved">
            <div className="hover-detail-card__unresolved-title">
              Unresolved Calls ({hoveredNode.unresolvedCalls.length})
            </div>
            <ul className="hover-detail-card__unresolved-list">
              {hoveredNode.unresolvedCalls.slice(0, 8).map((call, idx) => (
                <li key={`${call}-${idx}`}>{call}</li>
              ))}
              {hoveredNode.unresolvedCalls.length > 8 && (
                <li>+{hoveredNode.unresolvedCalls.length - 8} more</li>
              )}
            </ul>
          </div>
        )}

        {(hoveredNode.telemetry?.git || hoveredNode.telemetry?.runtime) && (
          <div className="hover-detail-card__unresolved">
            <div className="hover-detail-card__unresolved-title">Telemetry</div>
            <ul className="hover-detail-card__unresolved-list">
              {hoveredNode.telemetry?.git && (
                <li>
                  Git: {hoveredNode.telemetry.git.commits} commits (+
                  {hoveredNode.telemetry.git.linesAdded}/-{hoveredNode.telemetry.git.linesDeleted})
                  · {hoveredNode.telemetry.git.primaryAuthor}
                </li>
              )}
              {hoveredNode.telemetry?.runtime && (
                <li>
                  Runtime: {hoveredNode.telemetry.runtime.hitCount} hits ·{' '}
                  {hoveredNode.telemetry.runtime.totalMs.toFixed(2)} ms total
                </li>
              )}
            </ul>
          </div>
        )}

        {(blueprint.intentNotes[hoveredNode.id]?.length ?? 0) > 0 && (
          <div className="hover-detail-card__unresolved">
            <div className="hover-detail-card__unresolved-title">
              Intent Notes ({blueprint.intentNotes[hoveredNode.id]!.length})
            </div>
            <ul className="hover-detail-card__unresolved-list">
              {blueprint.intentNotes[hoveredNode.id]!.slice(0, 5).map((note, idx) => (
                <li key={`${idx}-${note}`}>{note}</li>
              ))}
            </ul>
          </div>
        )}

        {blueprint.suggestions.filter(
          (s) => s.visible && !s.dismissed && s.targetNodeIds.includes(hoveredNode.id)
        ).length > 0 && (
          <div className="hover-detail-card__unresolved">
            <div className="hover-detail-card__unresolved-title">
              Agent Review Suggestions
            </div>
            <ul className="hover-detail-card__unresolved-list">
              {blueprint.suggestions
                .filter((s) => s.visible && !s.dismissed && s.targetNodeIds.includes(hoveredNode.id))
                .slice(0, 4)
                .map((sug) => (
                  <li key={sug.id}>
                    <strong>[{sug.severity.toUpperCase()}]</strong> {sug.title}
                  </li>
                ))}
            </ul>
          </div>
        )}
      </aside>
    );
  }

  // Edge hover card
  return (
    <aside className="hover-detail-card" role="status" aria-live="polite" data-hover-type="edge">
      <div className="hover-detail-card__header">
        <span className="hover-detail-card__kind">{hoveredEdge!.kind.replace('_', ' ')}</span>
        {hoveredEdge!.isFeedback && (
          <span className="hover-detail-card__pill hover-detail-card__pill--feedback">
            Feedback Cycle
          </span>
        )}
        {hoveredEdge!.diffStatus && hoveredEdge!.diffStatus !== 'unchanged' && (
          <span className="hover-detail-card__pill">{hoveredEdge!.diffStatus}</span>
        )}
      </div>

      {hoveredEdge!.label && (
        <div className="hover-detail-card__title">{hoveredEdge!.label}</div>
      )}

      <div className="hover-detail-card__edge-route">
        <span>{hoveredEdge!.sourceName}</span>
        <span className="hover-detail-card__edge-arrow">→</span>
        <span>{hoveredEdge!.targetName}</span>
      </div>

      <div className="hover-detail-card__edge-meta">
        <span className="hover-detail-card__pill">Weight: ×{hoveredEdge!.weight}</span>
        <span className="hover-detail-card__pill">
          Feedback: {hoveredEdge!.isFeedback ? 'Yes' : 'No'}
        </span>
        {typeof hoveredEdge!.runtimeCount === 'number' && hoveredEdge!.runtimeCount > 0 && (
          <span className="hover-detail-card__pill">
            ⚡ {hoveredEdge!.runtimeCount} runtime hits
          </span>
        )}
      </div>

      {hoveredEdge!.violation && (
        <div className="hover-detail-card__breaking-banner" data-rule-violation="true">
          <div className="hover-detail-card__breaking-title">
            <span>⛔ Architectural Rule Violation</span>
            <span>({hoveredEdge!.violation.ruleId})</span>
          </div>
          <div className="hover-detail-card__breaking-meta">
            <div>{hoveredEdge!.violation.message}</div>
            <div>
              {hoveredEdge!.violation.fromPattern} → {hoveredEdge!.violation.toPattern}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}

export const HoverDetailCard = memo(HoverDetailCardComponent);
