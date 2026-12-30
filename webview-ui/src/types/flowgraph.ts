/**
 * Canonical TypeScript definitions matching `flowgraph.schema.json`
 * (BlockDive FlowGraph v1.0 IR + optional v0.2 structural diff extensions).
 */

export type FlowGraphLanguage = 'python' | 'c' | 'cpp';

export type DiffMode = 'snapshot' | 'git';

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export interface Diagnostic {
  severity: DiagnosticSeverity;
  code: string;
  message: string;
  file: string;
  line: number | null;
  col: number | null;
}

export interface InputParam {
  name: string;
  type: string;
  default: string | null;
}

export interface OutputParam {
  name: string;
  type: string;
  expr: string | null;
}

export interface NodeMetrics {
  loc: number;
  complexity: number;
  inDegree: number;
  outDegree: number;
  externalInDegree: number;
  externalOutDegree: number;
}

export type PatchAction = 'insert' | 'replace' | 'delete';

export interface Patch {
  action: PatchAction;
  targetFile: string;
  insertAfterLine?: number;
  beforeStartLine?: number;
  beforeEndLine?: number;
  startLine?: number;
  endLine?: number;
  text?: string;
  replaceWithPass?: boolean;
  indent?: string;
  restoresEnclosingBlock?: boolean;
}

export type NodeDiffStatus = 'unchanged' | 'added' | 'modified' | 'deleted';

export type ContractChangeKind = 'none' | 'compatible_extension' | 'breaking';

export interface NodeDiff {
  status: NodeDiffStatus;
  changedFields: string[];
  hasChildChanges?: boolean;
  beforeCode: string;
  afterCode: string;
  unifiedDiff: string;
  brokenInCount?: number;
  brokenOutCount?: number;
  isBreakingContract?: boolean;
  isStrictBreakingContract?: boolean;
  contractChangeKind?: ContractChangeKind;
  incomingCallerCount?: number;
  restorePatch?: Patch | null;
  revertPatch?: Patch | null;
  removePatch?: Patch | null;
}

export type NodeKind =
  | 'folder'
  | 'module'
  | 'class'
  | 'function'
  | 'method'
  | 'logic_step'
  | 'library'
  | 'ext_input'
  | 'ext_output';

export type FolderSubkind = 'package' | 'directory';

export type LogicStepSubkind =
  | 'params'
  | 'decision'
  | 'loop'
  | 'try_block'
  | 'call_step'
  | 'state_update'
  | 'compute_group'
  | 'return_step';

export type StandardNodeKind = Exclude<NodeKind, 'folder' | 'logic_step'>;

export interface FlowNodeBase {
  id: string;
  parentId: string | null;
  label: string;
  qualifiedName: string;
  file: string;
  line: number;
  endLine: number;
  col: number;
  depth: number;
  importance: number;
  docstring: string;
  signature: string;
  inputs: InputParam[];
  outputs: OutputParam[];
  stateReads: string[];
  stateWrites: string[];
  calls: string[];
  unresolvedCalls: string[];
  metrics: NodeMetrics;
  children: FlowNode[];
  /** Optional v0.2 diff extensions */
  isGhostDeleted?: boolean;
  originalBeforeId?: string;
  diff?: NodeDiff;
  /** Optional v0.4 C/C++ USR pairing & telemetry extensions */
  usr?: string;
  declarationFile?: string;
  declarationLine?: number;
  telemetry?: NodeTelemetry;
}

export interface FolderFlowNode extends FlowNodeBase {
  kind: 'folder';
  subkind: FolderSubkind;
}

export interface LogicStepFlowNode extends FlowNodeBase {
  kind: 'logic_step';
  subkind: LogicStepSubkind;
}

export interface StandardFlowNode extends FlowNodeBase {
  kind: StandardNodeKind;
  subkind: string | null;
}

export type FlowNode = FolderFlowNode | LogicStepFlowNode | StandardFlowNode;

export type EdgeKind =
  | 'library_feed'
  | 'call_flow'
  | 'state_feedback'
  | 'io_sink'
  | 'control_flow';

export type EdgeDiffStatus = 'unchanged' | 'added' | 'deleted';

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  label: string;
  is_feedback: boolean;
  weight: number;
  metadata: Record<string, unknown>;
  /** Optional v0.2 diff extension */
  diffStatus?: EdgeDiffStatus;
  /** Optional v0.4 guardrail violation & runtime telemetry extensions */
  violation?: RuleViolation;
  runtimeCount?: number;
}

export interface FlowGraphSummary {
  totalFiles: number;
  totalNodes: number;
  totalEdges: number;
  maxDepthObserved: number;
  feedbackEdgeCount: number;
  kindCounts: Record<string, number>;
}

export interface DiffSummary {
  addedNodes: number;
  modifiedNodes: number;
  deletedNodes: number;
  unchangedNodes: number;
  addedEdges: number;
  deletedEdges: number;
  breakingContractCount: number;
  strictBreakingContractCount: number;
  hasChanges: boolean;
}

export interface RuleViolation {
  ruleId: string;
  severity: 'error' | 'warning';
  message: string;
  fromPattern: string;
  toPattern: string;
}

export interface GitChurnTelemetry {
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  churnScore: number;
  primaryAuthor: string;
  lastModified: string;
  authorCount: number;
}

export interface RuntimeTelemetry {
  hitCount: number;
  totalMs: number;
  avgMs: number;
  heatScore: number;
}

export interface NodeTelemetry {
  git?: GitChurnTelemetry;
  runtime?: RuntimeTelemetry;
}

export interface GuardrailsSummary {
  ruleCount: number;
  violationCount: number;
  errorCount: number;
  warningCount: number;
  rulesFile: string;
}

export interface GitTelemetrySummary {
  commitsScanned: number;
  filesWithHistory: number;
  topAuthors: string[];
}

export interface RuntimeTelemetrySummary {
  source: string;
  totalCalls: number;
  matchedNodes: number;
  maxHitCount: number;
}

export interface TelemetrySummary {
  git?: GitTelemetrySummary;
  runtime?: RuntimeTelemetrySummary;
}

export interface PrDiffMeta {
  baseRef: string;
  headRef: string;
  repoRoot: string;
  generatedAt: string;
}

export interface FlowGraph {
  schemaVersion: '1.0';
  language: FlowGraphLanguage;
  rootFile: string;
  analyzedFiles: string[];
  followImports: boolean;
  maxDepthConfigured: number;
  generatedAt: string;
  diagnostics: Diagnostic[];
  /** Optional v0.2 diff extensions */
  diffMode?: DiffMode;
  strictContracts?: boolean;
  diffSummary?: DiffSummary;
  /** Optional v0.4 guardrails, telemetry & PR diff extensions */
  guardrails?: GuardrailsSummary;
  telemetrySummary?: TelemetrySummary;
  prDiffMeta?: PrDiffMeta;
  nodes: FlowNode[];
  edges: FlowEdge[];
  summary: FlowGraphSummary;
}

export function isFolderNode(node: FlowNode): node is FolderFlowNode {
  return node.kind === 'folder';
}

export function isLogicStepNode(node: FlowNode): node is LogicStepFlowNode {
  return node.kind === 'logic_step';
}
