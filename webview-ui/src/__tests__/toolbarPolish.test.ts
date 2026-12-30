import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BreadcrumbBar } from '../components/BreadcrumbBar';
import { DiffToolbarBanner } from '../components/DiffToolbarBanner';
import { ToolbarControls } from '../components/ToolbarControls';
import { useFlowStore } from '../store/useFlowStore';

describe('Sub-Goal 5: Toolbar cleanup & hover tooltips', () => {
  it('renders ToolbarControls with non-empty accessible tooltips on every key button and control', () => {
    const html = renderToStaticMarkup(React.createElement(ToolbarControls));
    expect(html).toContain('data-action="toggle-filters-popover"');
    expect(html).toContain('data-action="toggle-kinds-popover"');
    expect(html).toContain('data-layout-mode="RIGHT"');
    expect(html).toContain('data-layout-mode="DOWN"');
    expect(html).toContain('data-layout-mode="UP"');
    expect(html).toContain('data-layout-mode="FORCE"');
    expect(html).toContain('data-control="layout-spacing"');

    // Every button in ToolbarControls must carry a non-empty title attribute
    const buttonTags = html.match(/<button\b[^>]*>/g) ?? [];
    expect(buttonTags.length).toBeGreaterThan(8);
    for (const tag of buttonTags) {
      const m = tag.match(/title="([^"]*)"/);
      expect(m && m[1] && m[1].trim().length > 0, `Missing tooltip on: ${tag}`).toBe(true);
    }
  });

  it('renders BreadcrumbBar with Open Folder… button and tooltips on controls', () => {
    const html = renderToStaticMarkup(React.createElement(BreadcrumbBar));
    expect(html).toContain('data-action="open-folder"');
    expect(html).toContain('Open Folder');
    const buttonTags = html.match(/<button\b[^>]*>/g) ?? [];
    expect(buttonTags.length).toBeGreaterThanOrEqual(5);
    for (const tag of buttonTags) {
      const m = tag.match(/title="([^"]*)"/);
      expect(m && m[1] && m[1].trim().length > 0, `Missing tooltip on: ${tag}`).toBe(true);
    }
  });

  it('renders DiffToolbarBanner with non-empty tooltips on demo fixture controls', () => {
    const html = renderToStaticMarkup(React.createElement(DiffToolbarBanner));
    const buttonTags = html.match(/<button\b[^>]*>/g) ?? [];
    expect(buttonTags.length).toBeGreaterThanOrEqual(3);
    for (const tag of buttonTags) {
      const m = tag.match(/title="([^"]*)"/);
      expect(m && m[1] && m[1].trim().length > 0, `Missing tooltip on: ${tag}`).toBe(true);
    }
  });

  it('supports store updates for layout mode, spacing, and kind visibility', () => {
    const s = useFlowStore.getState();
    s.setLayoutDirection('DOWN');
    expect(useFlowStore.getState().layoutDirection).toBe('DOWN');
    s.setLayoutSpacing(1.8);
    expect(useFlowStore.getState().layoutSpacing).toBe(1.8);
    s.toggleKindVisibility('STEP');
    expect(useFlowStore.getState().visibleKinds.STEP).toBe(true);
    s.resetKindVisibility();
    expect(useFlowStore.getState().visibleKinds.STEP).toBe(false);
    // Restore defaults
    s.setLayoutDirection('RIGHT');
    s.setLayoutSpacing(1.0);
  });
});
