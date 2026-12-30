import type { BlockDiveBlueprint } from './blueprint';
import type { EdgeKind } from './flowgraph';
import type { LayoutDirection } from '../layout/layoutModes';
import type { EdgeOffset, EdgeRouteStyle } from '../utils/edgeRouting';

export type { EdgeOffset, EdgeRouteStyle, LayoutDirection };

export interface FileSourcePayload {
  ok: true;
  file: string;
  content: string;
  lineCount: number;
  truncated?: boolean;
}

export const ROOT_LAYER_KEY = '__root__';

export type ThemeMode = 'dark' | 'light' | 'high-contrast';

export type DiffViewMode = 'overlay' | 'side-by-side' | 'toggle';

export type DiffSourceMode = 'off' | 'snapshot' | 'git';

export type SemanticZoomTier = 'far' | 'medium' | 'close';

export interface HostStateMeta {
  followImports: boolean;
  diffMode: DiffSourceMode;
  strictContracts: boolean;
  hasSnapshot: boolean;
  snapshotAt: string | null;
  activeFile: string;
  diffNotice: string;
}

export interface ViewportState {
  x: number;
  y: number;
  zoom: number;
}

export interface NodeLayoutOverride {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  pinned?: boolean;
}

export type LayerLayoutOverrides = Record<string, NodeLayoutOverride>;

export interface CustomGroup {
  id: string;
  label: string;
  parentLayerKey: string;
  memberIds: string[];
}

/**
 * Persisted `.blockdive.json` schema for manual layout overrides,
 * custom user groups, and flattened folders.
 * Keys inside `layers` are either `ROOT_LAYER_KEY` (`"__root__"`) or a
 * stable, line-number-independent `FlowNode.id`.
 */
export interface BlockDiveLayoutFile {
  version: '1.0';
  layers: Record<string, LayerLayoutOverrides>;
  customGroups?: Record<string, CustomGroup>;
  flattenedFolderIds?: string[];
}

export type IsolationDirection = 'both' | 'upstream' | 'downstream';
export type IsolationMode = 'dim' | 'solo';

export interface IsolationState {
  active: boolean;
  focusNodeId: string | null;
  hops: number;
  direction: IsolationDirection;
}

export interface NoiseFilters {
  hideStdlib: boolean;
  hideThirdParty: boolean;
  hideLogging: boolean;
  hideIO: boolean;
  hideDunders: boolean;
  hideTests: boolean;
  edgeKinds: Record<EdgeKind, boolean>;
  minImportance: number;
  hiddenNodeIds: string[];
}

export type NoiseFilterState = NoiseFilters;

export interface UndoableSnapshot {
  layoutOverrides: Record<string, LayerLayoutOverrides>;
  hiddenNodeIds: string[];
  isolation: IsolationState;
  customGroups: Record<string, CustomGroup>;
  flattenedFolderIds: string[];
  blueprint?: BlockDiveBlueprint;
}
