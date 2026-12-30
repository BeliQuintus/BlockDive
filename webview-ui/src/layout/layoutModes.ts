import { Position } from '@xyflow/react';

export type LayoutDirection = 'RIGHT' | 'DOWN' | 'UP' | 'FORCE';

export interface LayoutModeOption {
  value: LayoutDirection;
  label: string;
  shortLabel: string;
  tooltip: string;
}

export const DEFAULT_LAYOUT_DIRECTION: LayoutDirection = 'RIGHT';
export const DEFAULT_LAYOUT_SPACING = 1.0;
export const MIN_LAYOUT_SPACING = 0.5;
export const MAX_LAYOUT_SPACING = 2.5;
export const LAYOUT_SPACING_STEP = 0.1;

export const LAYOUT_MODE_OPTIONS: readonly LayoutModeOption[] = [
  {
    value: 'RIGHT',
    label: '→ Flow',
    shortLabel: 'Flow',
    tooltip: 'Left-to-right layered data-flow layout',
  },
  {
    value: 'DOWN',
    label: '↓ River',
    shortLabel: 'River',
    tooltip: 'Top-to-bottom layered waterfall layout',
  },
  {
    value: 'UP',
    label: '↑ Tree',
    shortLabel: 'Tree',
    tooltip: 'Bottom-to-top layered hierarchy layout',
  },
  {
    value: 'FORCE',
    label: '✦ Force',
    shortLabel: 'Force',
    tooltip: 'Stress / force-directed layout scaled by spacing',
  },
];

export function isValidLayoutDirection(value: unknown): value is LayoutDirection {
  return value === 'RIGHT' || value === 'DOWN' || value === 'UP' || value === 'FORCE';
}

export function clampLayoutSpacing(value: unknown, fallback = DEFAULT_LAYOUT_SPACING): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const clamped = Math.min(MAX_LAYOUT_SPACING, Math.max(MIN_LAYOUT_SPACING, value));
  return Math.round(clamped * 10) / 10;
}

export function getHandlePositions(direction: LayoutDirection): {
  target: Position;
  source: Position;
  isVertical: boolean;
} {
  if (direction === 'DOWN') {
    return { target: Position.Top, source: Position.Bottom, isVertical: true };
  }
  if (direction === 'UP') {
    return { target: Position.Bottom, source: Position.Top, isVertical: true };
  }
  return { target: Position.Left, source: Position.Right, isVertical: false };
}

export interface BuildElkOptionsInput {
  direction: LayoutDirection;
  spacing: number;
  isSoloIsolation?: boolean;
  hasHierarchy?: boolean;
  isContainer?: boolean;
  padding?: string;
}

export function buildElkLayoutOptions(input: BuildElkOptionsInput): Record<string, string> {
  const s = clampLayoutSpacing(input.spacing);
  const direction = input.direction;
  const isContainer = Boolean(input.isContainer);

  const nodeNode = Math.round((isContainer ? 32 : 56) * s);
  const componentComponent = Math.round((isContainer ? 40 : 76) * s);
  const betweenLayers = Math.round(
    (isContainer ? 76 : input.isSoloIsolation ? 120 : 104) * s
  );
  const edgeNode = Math.round((isContainer ? 18 : 28) * s);
  const edgeEdge = Math.round((isContainer ? 14 : 20) * s);
  const edgeLabel = Math.round(10 * s);

  if (direction === 'FORCE') {
    const opts: Record<string, string> = {
      'elk.algorithm': 'stress',
      'org.eclipse.elk.stress.desiredEdgeLength': String(Math.round(140 * s)),
      'elk.spacing.nodeNode': String(nodeNode),
      'elk.spacing.componentComponent': String(componentComponent),
      'elk.spacing.edgeNode': String(edgeNode),
      'elk.spacing.edgeEdge': String(edgeEdge),
      'elk.spacing.edgeLabel': String(edgeLabel),
      'elk.edgeLabels.placement': 'CENTER',
    };
    if (isContainer && input.padding) {
      opts['elk.padding'] = input.padding;
      opts['elk.nodeSize.constraints'] = 'MINIMUM_SIZE';
      opts['elk.nodeSize.minimum'] = '(220, 96)';
    }
    if (!isContainer && input.hasHierarchy) {
      opts['elk.hierarchyHandling'] = 'INCLUDE_CHILDREN';
    }
    return opts;
  }

  const opts: Record<string, string> = {
    'elk.algorithm': 'layered',
    'elk.direction': direction,
    'elk.spacing.nodeNode': String(nodeNode),
    'elk.spacing.componentComponent': String(componentComponent),
    'elk.layered.spacing.nodeNodeBetweenLayers': String(betweenLayers),
    'elk.spacing.edgeNode': String(edgeNode),
    'elk.spacing.edgeEdge': String(edgeEdge),
    'elk.spacing.edgeLabel': String(edgeLabel),
    'elk.edgeLabels.placement': 'CENTER',
    'elk.edgeRouting': 'ORTHOGONAL',
  };

  if (isContainer) {
    if (input.padding) {
      opts['elk.padding'] = input.padding;
    }
    opts['elk.nodeSize.constraints'] = 'MINIMUM_SIZE';
    opts['elk.nodeSize.minimum'] = '(220, 96)';
  } else {
    opts['elk.layered.nodePlacement.strategy'] = 'NETWORK_SIMPLEX';
    if (input.hasHierarchy) {
      opts['elk.hierarchyHandling'] = 'INCLUDE_CHILDREN';
    }
  }

  return opts;
}
