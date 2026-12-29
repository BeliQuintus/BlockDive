import { useEffect, useMemo, useRef, useState } from 'react';
import { useFlowStore } from '../store/useFlowStore';
import type { FlowNode } from '../types';

export interface QuickSearchMatch {
  node: FlowNode;
  score: number;
  matchedField: 'label' | 'qualifiedName' | 'kind' | 'file' | 'default';
}

/**
 * Searches and ranks FlowNodes by `label`, `qualifiedName`, `kind`, and `file`.
 * Higher score = better match.
 */
export function searchFlowNodes(
  nodeById: Record<string, FlowNode>,
  rawQuery: string,
  limit = 40
): QuickSearchMatch[] {
  const nodes = Object.values(nodeById);
  const query = rawQuery.trim().toLowerCase();

  if (!query) {
    return nodes
      .slice()
      .sort((a, b) => b.importance - a.importance || a.label.localeCompare(b.label))
      .slice(0, limit)
      .map((node) => ({
        node,
        score: node.importance,
        matchedField: 'default' as const,
      }));
  }

  const matches: QuickSearchMatch[] = [];

  for (const node of nodes) {
    const label = node.label.toLowerCase();
    const qname = node.qualifiedName.toLowerCase();
    const kind = node.kind.toLowerCase();
    const file = node.file.toLowerCase();

    let score = 0;
    let matchedField: QuickSearchMatch['matchedField'] | null = null;

    if (label === query) {
      score = 1000;
      matchedField = 'label';
    } else if (label.startsWith(query)) {
      score = 800;
      matchedField = 'label';
    } else if (label.includes(query)) {
      score = 600;
      matchedField = 'label';
    } else if (qname.includes(query)) {
      score = 450;
      matchedField = 'qualifiedName';
    } else if (kind === query || kind.startsWith(query)) {
      score = 320;
      matchedField = 'kind';
    } else if (file.includes(query)) {
      score = 240;
      matchedField = 'file';
    }

    if (matchedField !== null) {
      matches.push({
        node,
        score: score + node.importance * 10 - Math.min(label.length, 60) * 0.1,
        matchedField,
      });
    }
  }

  matches.sort((a, b) => b.score - a.score || a.node.label.localeCompare(b.node.label));
  return matches.slice(0, limit);
}

export function QuickSearchModal() {
  const quickSearchOpen = useFlowStore((s) => s.quickSearchOpen);
  const setQuickSearchOpen = useFlowStore((s) => s.setQuickSearchOpen);
  const nodeById = useFlowStore((s) => s.nodeById);
  const jumpToNode = useFlowStore((s) => s.jumpToNode);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const results = useMemo(() => searchFlowNodes(nodeById, query, 40), [nodeById, query]);

  useEffect(() => {
    if (quickSearchOpen) {
      setQuery('');
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [quickSearchOpen]);

  useEffect(() => {
    if (activeIndex >= results.length) {
      setActiveIndex(0);
    }
  }, [activeIndex, results.length]);

  if (!quickSearchOpen) {
    return null;
  }

  const handleSelect = (nodeId: string) => {
    jumpToNode(nodeId);
    setQuickSearchOpen(false);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (results.length > 0) {
        setActiveIndex((prev) => (prev + 1) % results.length);
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (results.length > 0) {
        setActiveIndex((prev) => (prev - 1 + results.length) % results.length);
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = results[activeIndex];
      if (target) {
        handleSelect(target.node.id);
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setQuickSearchOpen(false);
    }
  };

  return (
    <div
      className="bd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Quick search nodes"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          setQuickSearchOpen(false);
        }
      }}
    >
      <div className="bd-search-modal">
        <div className="bd-search-modal__input-row">
          <input
            ref={inputRef}
            type="text"
            className="bd-search-modal__input"
            placeholder="Search blocks by name, qualified name, kind, or file..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            aria-label="Quick search query"
          />
          <span className="bd-search-modal__kbd">Esc</span>
        </div>

        <div className="bd-search-modal__list" role="listbox">
          {results.length === 0 ? (
            <div className="bd-search-modal__empty">No matching blocks found.</div>
          ) : (
            results.map((item, idx) => (
              <button
                key={item.node.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={`bd-search-modal__item${
                  idx === activeIndex ? ' bd-search-modal__item--active' : ''
                }`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => handleSelect(item.node.id)}
              >
                <div className="bd-search-modal__main">
                  <span className="bd-search-modal__title">{item.node.label}</span>
                  <span className="bd-search-modal__sub">
                    {item.node.qualifiedName || item.node.id}
                    {item.node.file ? ` · ${item.node.file}:${item.node.line}` : ''}
                  </span>
                </div>
                <span className="bd-search-modal__kind">{item.node.kind}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
