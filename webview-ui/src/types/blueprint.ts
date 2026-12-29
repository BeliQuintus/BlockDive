/**
 * Canonical TypeScript types for BlockDive v0.3 Design Mode Blueprints
 * (`.blockdive.blueprint.json`, version `"1.0"`).
 */

import type { InputParam, OutputParam } from './flowgraph';

export type GhostBlockKind = 'folder' | 'module' | 'class' | 'function' | 'method';

export interface GhostBlock {
  id: string;
  parentId: string | null;
  kind: GhostBlockKind;
  label: string;
  qualifiedName: string;
  inputs: InputParam[];
  outputs: OutputParam[];
  notes: string[];
  position?: { x: number; y: number };
}

export interface PlannedEdge {
  id: string;
  source: string;
  target: string;
  kind: string;
  label: string;
  sourcePort?: string;
  targetPort?: string;
  note?: string;
}

export interface RemovalMarks {
  nodeIds: string[];
  edgeIds: string[];
}

export type SuggestionCategory =
  | 'reuse_alert'
  | 'type_mismatch'
  | 'missing_error_path'
  | 'missing_cache_path'
  | 'architecture_note';

export type SuggestionSeverity = 'info' | 'warning' | 'error';

export interface AgentSuggestion {
  id: string;
  category: SuggestionCategory;
  severity: SuggestionSeverity;
  title: string;
  message: string;
  targetNodeIds: string[];
  relatedNodeIds: string[];
  visible: boolean;
  dismissed: boolean;
}

export interface BlockDiveBlueprint {
  version: '1.0';
  locked: boolean;
  lockedAt: string | null;
  ghostBlocks: GhostBlock[];
  plannedEdges: PlannedEdge[];
  removalMarks: RemovalMarks;
  intentNotes: Record<string, string[]>;
  suggestions: AgentSuggestion[];
}

export interface BlockVerificationItem {
  id: string;
  label: string;
  kind: GhostBlockKind;
  status: 'implemented' | 'missing';
  matchedNodeId: string | null;
  portMismatches: string[];
}

export interface EdgeVerificationItem {
  id: string;
  source: string;
  target: string;
  label: string;
  status: 'implemented' | 'missing';
  matchedEdgeId: string | null;
}

export interface RemovalVerificationItem {
  targetType: 'node' | 'edge';
  id: string;
  status: 'removed' | 'still_present';
}

export interface BlueprintVerificationSummary {
  totalPlannedBlocks: number;
  implementedBlocks: number;
  missingBlocks: number;
  portMismatchBlocks: number;
  totalPlannedEdges: number;
  implementedEdges: number;
  missingEdges: number;
  totalMarkedRemovals: number;
  completedRemovals: number;
  remainingRemovals: number;
  passed: boolean;
}

export interface BlueprintVerificationReport {
  verifiedAt: string;
  blueprintLocked: boolean;
  summary: BlueprintVerificationSummary;
  blocks: BlockVerificationItem[];
  edges: EdgeVerificationItem[];
  removals: RemovalVerificationItem[];
}

export type BlueprintDrawerTab = 'suggestions' | 'verify' | 'notes';

export function createEmptyBlueprint(): BlockDiveBlueprint {
  return {
    version: '1.0',
    locked: false,
    lockedAt: null,
    ghostBlocks: [],
    plannedEdges: [],
    removalMarks: { nodeIds: [], edgeIds: [] },
    intentNotes: {},
    suggestions: [],
  };
}
