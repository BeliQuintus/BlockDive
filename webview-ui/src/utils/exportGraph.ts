import type { BlockDiveLayoutFile, FlowGraph } from '../types';

function sanitizeFilenameBase(raw: string): string {
  const parts = raw.split(/[\\/]/);
  const base = parts[parts.length - 1] || 'blockdive';
  return base.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9._-]+/g, '_') || 'blockdive';
}

export function serializeBlockDiveLayout(layout: BlockDiveLayoutFile): string {
  return JSON.stringify(layout, null, 2);
}

export function parseBlockDiveLayout(raw: string): BlockDiveLayoutFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in .blockdive.json: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid .blockdive.json: root value must be an object.');
  }

  const record = parsed as Record<string, unknown>;
  if (record.version !== '1.0') {
    throw new Error(
      `Unsupported .blockdive.json version: ${String(record.version ?? 'missing')} (expected "1.0").`
    );
  }

  if (!record.layers || typeof record.layers !== 'object' || Array.isArray(record.layers)) {
    throw new Error('Invalid .blockdive.json: "layers" must be an object.');
  }

  return record as unknown as BlockDiveLayoutFile;
}

export function downloadTextFile(
  filename: string,
  content: string,
  mimeType = 'application/json;charset=utf-8'
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return;
  }
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadFlowGraphJson(graph: FlowGraph, filename?: string): void {
  const targetName = filename ?? `${sanitizeFilenameBase(graph.rootFile)}.flowgraph.json`;
  downloadTextFile(targetName, JSON.stringify(graph, null, 2), 'application/json;charset=utf-8');
}

export function downloadLayoutFile(
  layout: BlockDiveLayoutFile,
  filename = '.blockdive.json'
): void {
  downloadTextFile(filename, serializeBlockDiveLayout(layout), 'application/json;charset=utf-8');
}

export async function readLayoutFileFromInput(file: File): Promise<BlockDiveLayoutFile> {
  const text =
    typeof file.text === 'function'
      ? await file.text()
      : await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ''));
          reader.onerror = () => reject(reader.error ?? new Error('Failed to read file.'));
          reader.readAsText(file);
        });
  return parseBlockDiveLayout(text);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Builds a clean, self-contained vector SVG snapshot of the current React Flow
 * canvas (edges + block cards) that can be downloaded directly or rasterized
 * onto an offscreen canvas for PNG export without CORS/taint issues.
 */
export function buildStandaloneSvg(container: HTMLElement): string | null {
  const root =
    (container.classList.contains('react-flow')
      ? container
      : container.querySelector<HTMLElement>('.react-flow')) ?? container;

  const rootRect = root.getBoundingClientRect();
  const nodeEls = Array.from(root.querySelectorAll<HTMLElement>('.react-flow__node'));

  const padding = 32;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const nodeSnapshots: Array<{
    x: number;
    y: number;
    width: number;
    height: number;
    bg: string;
    border: string;
    borderWidth: number;
    radius: number;
    opacity: string;
    kindText: string;
    labelText: string;
    metaText: string;
    textColor: string;
    mutedColor: string;
  }> = [];

  for (const el of nodeEls) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      continue;
    }
    const x = rect.left - rootRect.left;
    const y = rect.top - rootRect.top;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + rect.width);
    maxY = Math.max(maxY, y + rect.height);

    const card = el.querySelector<HTMLElement>('.flow-block') ?? el;
    const cardStyle = window.getComputedStyle(card);
    const kindEl = card.querySelector<HTMLElement>('.flow-block__kind');
    const labelEl = card.querySelector<HTMLElement>('.flow-block__label');
    const metaEl = card.querySelector<HTMLElement>('.flow-block__meta');

    nodeSnapshots.push({
      x,
      y,
      width: rect.width,
      height: rect.height,
      bg: cardStyle.backgroundColor || '#1e293b',
      border: cardStyle.borderColor || '#475569',
      borderWidth: parseFloat(cardStyle.borderTopWidth) || 1.5,
      radius: parseFloat(cardStyle.borderTopLeftRadius) || 8,
      opacity: cardStyle.opacity || '1',
      kindText: kindEl?.textContent?.trim() ?? '',
      labelText: labelEl?.textContent?.trim() ?? el.textContent?.trim() ?? '',
      metaText: metaEl?.textContent?.trim() ?? '',
      textColor: labelEl ? window.getComputedStyle(labelEl).color : cardStyle.color || '#f8fafc',
      mutedColor: metaEl ? window.getComputedStyle(metaEl).color : '#94a3b8',
    });
  }

  if (nodeSnapshots.length === 0) {
    if (rootRect.width <= 0 || rootRect.height <= 0) {
      return null;
    }
    minX = 0;
    minY = 0;
    maxX = rootRect.width;
    maxY = rootRect.height;
  }

  const width = Math.max(320, Math.ceil(maxX - minX + padding * 2));
  const height = Math.max(200, Math.ceil(maxY - minY + padding * 2));
  const offsetX = -minX + padding;
  const offsetY = -minY + padding;

  const rootStyle = window.getComputedStyle(root);
  const bg =
    rootStyle.getPropertyValue('--bd-bg').trim() ||
    (rootStyle.backgroundColor && rootStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
      ? rootStyle.backgroundColor
      : '#0f172a');

  // Capture rendered edge paths from the React Flow viewport transform
  const edgePaths: string[] = [];
  const viewportEl = root.querySelector<HTMLElement>('.react-flow__viewport');
  const viewportStyle = viewportEl ? window.getComputedStyle(viewportEl) : null;
  const transform = viewportStyle?.transform && viewportStyle.transform !== 'none'
    ? viewportStyle.transform
    : '';

  const pathEls = Array.from(root.querySelectorAll<SVGPathElement>('.react-flow__edge-path'));
  for (const pathEl of pathEls) {
    const d = pathEl.getAttribute('d');
    if (!d) {
      continue;
    }
    const style = window.getComputedStyle(pathEl);
    const stroke = style.stroke && style.stroke !== 'none' ? style.stroke : '#64748b';
    const strokeWidth = style.strokeWidth || '1.5';
    const dash = style.strokeDasharray && style.strokeDasharray !== 'none' ? style.strokeDasharray : '';
    const opacity = style.opacity || '1';
    const dashAttr = dash ? ` stroke-dasharray="${escapeXml(dash)}"` : '';
    edgePaths.push(
      `<path d="${escapeXml(d)}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${escapeXml(
        strokeWidth
      )}" opacity="${escapeXml(opacity)}"${dashAttr} />`
    );
  }

  const nodeSvgs = nodeSnapshots.map((node) => {
    const nx = node.x + offsetX;
    const ny = node.y + offsetY;
    const labelY = node.kindText ? ny + 34 : ny + 26;
    const metaY = ny + node.height - 10;
    const parts: string[] = [
      `<g opacity="${escapeXml(node.opacity)}">`,
      `<rect x="${nx.toFixed(1)}" y="${ny.toFixed(1)}" width="${node.width.toFixed(
        1
      )}" height="${node.height.toFixed(1)}" rx="${node.radius.toFixed(
        1
      )}" fill="${escapeXml(node.bg)}" stroke="${escapeXml(node.border)}" stroke-width="${node.borderWidth.toFixed(
        1
      )}" />`,
    ];
    if (node.kindText) {
      parts.push(
        `<text x="${(nx + 10).toFixed(1)}" y="${(ny + 17).toFixed(
          1
        )}" font-size="10" font-weight="700" font-family="ui-sans-serif, system-ui, sans-serif" fill="${escapeXml(
          node.mutedColor
        )}">${escapeXml(node.kindText)}</text>`
      );
    }
    if (node.labelText) {
      parts.push(
        `<text x="${(nx + 10).toFixed(1)}" y="${labelY.toFixed(
          1
        )}" font-size="12.5" font-weight="600" font-family="ui-sans-serif, system-ui, sans-serif" fill="${escapeXml(
          node.textColor
        )}">${escapeXml(node.labelText)}</text>`
      );
    }
    if (node.metaText) {
      parts.push(
        `<text x="${(nx + 10).toFixed(1)}" y="${metaY.toFixed(
          1
        )}" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif" fill="${escapeXml(
          node.mutedColor
        )}">${escapeXml(node.metaText)}</text>`
      );
    }
    parts.push('</g>');
    return parts.join('');
  });

  const edgesGroup =
    edgePaths.length > 0
      ? `<g transform="translate(${offsetX.toFixed(1)}, ${offsetY.toFixed(1)})">${
          transform
            ? `<g style="transform: ${escapeXml(transform)}; transform-origin: 0 0;">${edgePaths.join(
                ''
              )}</g>`
            : edgePaths.join('')
        }</g>`
      : '';

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="${escapeXml(bg)}" />`,
    edgesGroup,
    `<g>${nodeSvgs.join('')}</g>`,
    '</svg>',
  ].join('\n');
}

export function exportCanvasAsSvg(
  container: HTMLElement | null,
  filename = 'blockdive-graph.svg'
): boolean {
  if (!container) {
    return false;
  }
  const svg = buildStandaloneSvg(container);
  if (!svg) {
    return false;
  }
  downloadTextFile(filename, svg, 'image/svg+xml;charset=utf-8');
  return true;
}

export async function exportCanvasAsPng(
  container: HTMLElement | null,
  filename = 'blockdive-graph.png',
  scale = 2
): Promise<boolean> {
  if (!container || typeof document === 'undefined' || typeof Image === 'undefined') {
    return false;
  }
  const svg = buildStandaloneSvg(container);
  if (!svg) {
    return false;
  }

  const widthMatch = svg.match(/width="(\d+)"/);
  const heightMatch = svg.match(/height="(\d+)"/);
  const width = widthMatch ? Number(widthMatch[1]) : 1200;
  const height = heightMatch ? Number(heightMatch[1]) : 800;

  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Failed to load SVG into image for PNG export.'));
      image.src = url;
    });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return false;
    }
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);

    const pngUrl = canvas.toDataURL('image/png');
    const anchor = document.createElement('a');
    anchor.href = pngUrl;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    return true;
  } finally {
    URL.revokeObjectURL(url);
  }
}
