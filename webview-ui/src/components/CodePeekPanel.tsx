import { useEffect, useMemo, useRef } from 'react';
import { hasLiveBridge, requestFileSource, requestJumpToSource } from '../bridge/vscodeApi';
import { useFlowStore } from '../store/useFlowStore';
import type { FileSourcePayload, FlowNode } from '../types';

export interface CodePeekPanelProps {
  node: FlowNode;
  /** Optional source override (used by tests or embedded previews). */
  sourceOverride?: FileSourcePayload | null;
}

/**
 * Scrollable module source viewer embedded in the Inspector / CodePreviewDrawer.
 * Uses `nowheel nodrag` so mouse-wheel scrolling scrolls code instead of zooming the canvas,
 * highlights `[node.line .. node.endLine]`, and auto-scrolls to `node.line`.
 */
export function CodePeekPanel({ node, sourceOverride }: CodePeekPanelProps) {
  const filePath = node.file || '';
  const storeCached = useFlowStore((s) => (filePath ? s.fileSourceCache[filePath] ?? null : null));
  const cached = sourceOverride !== undefined ? sourceOverride : storeCached;
  const loadingFile = useFlowStore((s) => s.fileSourceLoading);
  const errorMsg = useFlowStore((s) => (filePath ? s.fileSourceErrors[filePath] ?? null : null));
  const setFileSourceLoading = useFlowStore((s) => s.setFileSourceLoading);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeLineRef = useRef<HTMLDivElement | null>(null);

  const liveBridge = hasLiveBridge();

  useEffect(() => {
    if (!filePath || cached || errorMsg) {
      return;
    }
    if (!liveBridge) {
      return;
    }
    setFileSourceLoading(filePath);
    requestFileSource(filePath);
  }, [filePath, cached, errorMsg, liveBridge, setFileSourceLoading]);

  const startLine = Math.max(1, Number(node.line) || 1);
  const endLine = Math.max(startLine, Number(node.endLine) || startLine);

  const lines = useMemo(() => {
    if (cached) {
      return cached.content.split(/\r?\n/);
    }
    return null;
  }, [cached]);

  useEffect(() => {
    if (lines && activeLineRef.current && typeof activeLineRef.current.scrollIntoView === 'function') {
      activeLineRef.current.scrollIntoView({ block: 'center', behavior: 'auto' });
    }
  }, [node.id, startLine, lines]);

  const handleOpenInEditor = () => {
    if (!filePath) return;
    requestJumpToSource(filePath, startLine, endLine);
  };

  return (
    <section
      className="bd-code-section bd-code-peek-section"
      aria-label="Scrollable module code viewer"
    >
      <div className="bd-code-peek__header">
        <span className="bd-code-section__title" style={{ margin: 0 }}>
          Code Context
          {cached ? ` (${cached.lineCount} lines${cached.truncated ? ', truncated' : ''})` : ''}
        </span>
        <button
          type="button"
          className="bd-btn bd-btn--primary"
          disabled={!filePath}
          onClick={handleOpenInEditor}
          title={filePath ? `Open ${filePath}:${startLine} in editor` : 'No source file'}
        >
          Open in Editor
        </button>
      </div>

      <div
        ref={containerRef}
        className="bd-code-peek nowheel nodrag"
        data-code-peek="true"
        onWheel={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {!filePath && (
          <div className="bd-muted" style={{ padding: 10 }}>
            No source file associated with this block.
          </div>
        )}

        {filePath && !lines && loadingFile === filePath && (
          <div className="bd-muted" style={{ padding: 10 }}>
            Loading source for <code>{filePath}</code>…
          </div>
        )}

        {filePath && !lines && errorMsg && (
          <div className="bd-muted" role="alert" style={{ padding: 10, color: '#f87171' }}>
            {errorMsg}
          </div>
        )}

        {filePath && !lines && !errorMsg && loadingFile !== filePath && (
          <div className="bd-muted" style={{ padding: 10 }}>
            {liveBridge
              ? 'Source preview unavailable for this file.'
              : 'Full file preview requires VS Code or dev_server.py; showing node signature below.'}
            {node.signature && (
              <pre className="bd-code-peek__fallback">{node.signature}</pre>
            )}
          </div>
        )}

        {lines &&
          lines.map((lineText, idx) => {
            const lineNum = idx + 1;
            const isActive = lineNum >= startLine && lineNum <= endLine;
            const isFirstActive = lineNum === startLine;
            return (
              <div
                key={lineNum}
                ref={isFirstActive ? activeLineRef : undefined}
                className={`bd-code-peek__line${isActive ? ' bd-code-peek__line--active' : ''}`}
                data-line-number={lineNum}
                data-line-active={isActive ? 'true' : undefined}
              >
                <span className="bd-code-peek__num">{lineNum}</span>
                <span className="bd-code-peek__text">{lineText || ' '}</span>
              </div>
            );
          })}
      </div>
    </section>
  );
}
