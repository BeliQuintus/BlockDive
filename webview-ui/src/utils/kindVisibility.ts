import type { FlowNode, NodeKind } from '../types';

export type KindGroupKey = 'DIR' | 'MOD' | 'CLS' | 'FN' | 'STEP' | 'IN' | 'OUT' | 'LIB';

export type KindVisibilityMap = Record<KindGroupKey, boolean>;

export interface KindGroupMeta {
  key: KindGroupKey;
  label: string;
  tooltip: string;
  isContainer: boolean;
  defaultVisible: boolean;
}

export const KIND_GROUPS: readonly KindGroupMeta[] = [
  { key: 'DIR', label: 'DIR', tooltip: 'Folders & packages (hiding promotes contents up)', isContainer: true, defaultVisible: true },
  { key: 'MOD', label: 'MOD', tooltip: 'Files / modules (hiding promotes classes & functions up)', isContainer: true, defaultVisible: true },
  { key: 'CLS', label: 'CLS', tooltip: 'Classes & structs (hiding promotes methods up)', isContainer: true, defaultVisible: true },
  { key: 'FN', label: 'FN', tooltip: 'Functions & methods', isContainer: false, defaultVisible: true },
  { key: 'STEP', label: 'STEP', tooltip: 'Internal logic steps (hidden by default for clarity)', isContainer: false, defaultVisible: false },
  { key: 'IN', label: 'IN', tooltip: 'External input boundaries', isContainer: false, defaultVisible: true },
  { key: 'OUT', label: 'OUT', tooltip: 'External output boundaries', isContainer: false, defaultVisible: true },
  { key: 'LIB', label: 'LIB', tooltip: 'Stdlib & third-party library nodes (hidden by default for clarity)', isContainer: false, defaultVisible: false },
];

export function nodeKindToGroup(kind: NodeKind): KindGroupKey {
  switch (kind) {
    case 'folder':
      return 'DIR';
    case 'module':
      return 'MOD';
    case 'class':
      return 'CLS';
    case 'function':
    case 'method':
      return 'FN';
    case 'logic_step':
      return 'STEP';
    case 'ext_input':
      return 'IN';
    case 'ext_output':
      return 'OUT';
    case 'library':
      return 'LIB';
  }
}

export function isContainerKindGroup(group: KindGroupKey): boolean {
  return group === 'DIR' || group === 'MOD' || group === 'CLS';
}

export function createDefaultKindVisibility(): KindVisibilityMap {
  return {
    DIR: true,
    MOD: true,
    CLS: true,
    FN: true,
    STEP: false,
    IN: true,
    OUT: true,
    LIB: false,
  };
}

export function resolveKindVisibility(
  partial?: Partial<KindVisibilityMap>
): KindVisibilityMap {
  if (!partial) {
    return createDefaultKindVisibility();
  }
  return {
    DIR: partial.DIR ?? true,
    MOD: partial.MOD ?? true,
    CLS: partial.CLS ?? true,
    FN: partial.FN ?? true,
    STEP: partial.STEP ?? false,
    IN: partial.IN ?? true,
    OUT: partial.OUT ?? true,
    LIB: partial.LIB ?? false,
  };
}

export function countHiddenKinds(map: KindVisibilityMap): number {
  let count = 0;
  for (const meta of KIND_GROUPS) {
    if (!map[meta.key]) {
      count += 1;
    }
  }
  return count;
}

/**
 * Expands a sibling list applying both flattened folder IDs and per-kind visibility:
 * - If a leaf kind (`STEP`, `IN`, `OUT`, `LIB`, or `FN`) is toggled OFF, it is omitted.
 * - If a container kind (`DIR`, `MOD`, `CLS`) is toggled OFF (or the node is a flattened folder),
 *   its children are promoted recursively to the current level so subtrees are never blanked out.
 */
export function expandNodesWithKindVisibility(
  nodes: FlowNode[],
  visibleKinds: KindVisibilityMap,
  flattenedSet: Set<string>
): FlowNode[] {
  const result: FlowNode[] = [];
  const visited = new Set<string>();

  function visit(items: FlowNode[]): void {
    for (const node of items) {
      if (visited.has(node.id)) {
        continue;
      }
      visited.add(node.id);

      const isFlattenedFolder =
        node.kind === 'folder' && flattenedSet.has(node.id) && node.children.length > 0;
      const group = nodeKindToGroup(node.kind);
      const isVisible = visibleKinds[group];

      if (isFlattenedFolder) {
        visit(node.children);
        continue;
      }

      if (!isVisible) {
        // Container kinds promote children up; leaf kinds hide completely
        if (isContainerKindGroup(group) && node.children.length > 0) {
          visit(node.children);
        }
        continue;
      }

      result.push(node);
    }
  }

  visit(nodes);
  return result;
}
