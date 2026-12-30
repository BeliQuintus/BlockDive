import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodePeekPanel } from '../components/CodePeekPanel';
import { useFlowStore } from '../store/useFlowStore';
import type { FlowNode } from '../types';

const sampleNode: FlowNode = {
  id: 'fn:demo',
  parentId: null,
  kind: 'function',
  subkind: null,
  label: 'compute',
  qualifiedName: 'mod.compute',
  file: 'src/mod.py',
  line: 3,
  endLine: 5,
  col: 0,
  depth: 1,
  importance: 0.6,
  docstring: 'Compute total',
  signature: '(x: int) -> int',
  inputs: [],
  outputs: [],
  stateReads: [],
  stateWrites: [],
  calls: [],
  unresolvedCalls: [],
  metrics: {
    loc: 3,
    complexity: 1,
    inDegree: 0,
    outDegree: 0,
    externalInDegree: 0,
    externalOutDegree: 0,
  },
  children: [],
};

describe('Sub-Goal 6: Scrollable CodePeekPanel', () => {
  it('renders line numbers, highlights active start..end line range, and applies nowheel nodrag', () => {
    const source = [
      'import math',
      '',
      'def compute(x: int) -> int:',
      '    y = x * 2',
      '    return y',
      '',
      'print(compute(3))',
    ].join('\n');

    const payload = {
      ok: true as const,
      file: sampleNode.file,
      content: source,
      lineCount: 7,
      truncated: false,
    };
    useFlowStore.getState().setFileSourceLoaded(payload);
    expect(useFlowStore.getState().fileSourceCache[sampleNode.file]).toEqual(payload);

    const html = renderToStaticMarkup(
      React.createElement(CodePeekPanel, { node: sampleNode, sourceOverride: payload })
    );

    expect(html).toContain('nowheel');
    expect(html).toContain('nodrag');
    expect(html).toContain('Open in Editor');
    expect(html).toContain('data-line-number="1"');
    expect(html).toContain('data-line-number="7"');
    expect(html).toContain('data-line-number="3" data-line-active="true"');
    expect(html).toContain('data-line-number="4" data-line-active="true"');
    expect(html).toContain('data-line-number="5" data-line-active="true"');
    expect(html).not.toContain('data-line-number="2" data-line-active="true"');
  });

  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('dispatches jumpToSource with exact filePath, line, and endLine', async () => {
    const posted: unknown[] = [];
    (globalThis as { window?: unknown }).window = {
      acquireVsCodeApi: () => ({
        postMessage: (msg: unknown) => posted.push(msg),
        getState: () => undefined,
        setState: () => {},
      }),
    };

    vi.resetModules();
    const { requestJumpToSource } = await import('../bridge/vscodeApi');
    requestJumpToSource(sampleNode.file, sampleNode.line, sampleNode.endLine);

    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual({
      type: 'jumpToSource',
      filePath: 'src/mod.py',
      file: 'src/mod.py',
      line: 3,
      endLine: 5,
    });
  });
});
