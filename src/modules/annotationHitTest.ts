import type { AnnotationItem, TabState } from '../types/models';
import { dataToScreen, formatEng, getChannelPlotArea, type PlotArea } from '../engine/canvasRenderer';

export type TextWidthMeasurer = (text: string, fontSize?: number) => number;

const defaultMeasureText: TextWidthMeasurer = (text: string, fontSize: number = 12) => {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      cp >= 0x20000
    ) {
      width += fontSize * 1.04;
    } else if ('il1.,:;|\'"`! '.includes(ch)) {
      width += fontSize * 0.48;
    } else {
      width += fontSize * 0.62;
    }
  }
  return width;
};

export const DEFAULT_TEXT_ANNOTATION_FONT_SIZE = 12;
export const MIN_TEXT_ANNOTATION_FONT_SIZE = 9;
export const MAX_TEXT_ANNOTATION_FONT_SIZE = 48;

export function clampTextAnnotationFontSize(size?: number): number {
  if (typeof size !== 'number' || !Number.isFinite(size)) return DEFAULT_TEXT_ANNOTATION_FONT_SIZE;
  return Math.max(MIN_TEXT_ANNOTATION_FONT_SIZE, Math.min(MAX_TEXT_ANNOTATION_FONT_SIZE, Math.round(size)));
}

export interface TextAnnotationLayout {
  channelId: string;
  area: PlotArea;
  fontSize: number;
  placement: 'free' | 'callout';
  label: string;
  anchorX: number;
  anchorY: number;
  boxX: number;
  boxY: number;
  boxWidth: number;
  boxHeight: number;
  padX: number;
  padY: number;
  leaderEndX: number;
  leaderEndY: number;
}

function clamp(v: number, min: number, max: number): number {
  return max >= min ? Math.max(min, Math.min(max, v)) : min;
}

/**
 * Computes exact screen-space box and anchor geometry for a text annotation.
 * Shared by canvas rendering, SVG export, dragging, and hit-testing.
 */
export function getTextAnnotationLayout(
  ann: AnnotationItem,
  tab: TabState,
  p: PlotArea,
  measureText: TextWidthMeasurer = defaultMeasureText
): TextAnnotationLayout | null {
  if (ann.type !== 'text') return null;
  const chId = ann.channelId || tab.activeChannelId || tab.drawOrder[0];
  const ch = tab.channels[chId];
  if (!ch) return null;

  const area = getChannelPlotArea(tab, ch.id, p);
  const pt = dataToScreen({ time: ann.x, voltage: ann.y }, tab, ch.id, area);
  const placement: 'free' | 'callout' = ann.placement === 'free' ? 'free' : 'callout';

  // Keep off-screen annotations hidden when panned out of the plot viewport
  const margin = placement === 'free' ? 4 : 0;
  if (
    pt.x < area.x - margin ||
    pt.x > area.x + area.width + margin ||
    pt.y < area.y - margin ||
    pt.y > area.y + area.height + margin
  ) {
    return null;
  }

  const fontSize = clampTextAnnotationFontSize(ann.fontSize);
  const label = ann.text || 'Note';
  const tw = measureText(label, fontSize);
  const padX = Math.max(4, Math.round(fontSize * 0.4));
  const padY = Math.max(2, Math.round(fontSize * 0.22));
  const boxWidth = Math.max(18, Math.ceil(tw + padX * 2));
  const boxHeight = Math.max(16, Math.round(fontSize * 1.22 + padY * 2));

  let boxX: number;
  let boxY: number;

  if (placement === 'free') {
    const rawX = pt.x - boxWidth / 2;
    const rawY = pt.y - boxHeight / 2;
    boxX = clamp(rawX, area.x + 2, area.x + area.width - boxWidth - 2);
    boxY = clamp(rawY, area.y + 2, area.y + area.height - boxHeight - 2);
  } else {
    const dx = typeof ann.labelDx === 'number' && Number.isFinite(ann.labelDx) ? ann.labelDx : 6;
    const dy =
      typeof ann.labelDy === 'number' && Number.isFinite(ann.labelDy) ? ann.labelDy : -(boxHeight + 11);
    boxX = clamp(pt.x + dx, area.x + 4, area.x + area.width - boxWidth - 4);
    boxY = clamp(pt.y + dy, area.y + 4, area.y + area.height - boxHeight - 4);
  }

  // Nearest border point on the box to the anchor (pt.x, pt.y) for clean callout leader lines
  const leaderEndX = clamp(pt.x, boxX, boxX + boxWidth);
  const leaderEndY = clamp(pt.y, boxY, boxY + boxHeight);

  return {
    channelId: ch.id,
    area,
    fontSize,
    placement,
    label,
    anchorX: pt.x,
    anchorY: pt.y,
    boxX,
    boxY,
    boxWidth,
    boxHeight,
    padX,
    padY,
    leaderEndX,
    leaderEndY,
  };
}

function pointToSegmentDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/**
 * Pure hit-testing for Point, Text, and Area annotations matching `drawAnnotations`
 * geometry in `canvasRenderer.ts`. Iterates in reverse drawing order so the topmost
 * (most recently added) annotation wins when annotations overlap.
 */
export function hitTestAnnotation(
  tab: TabState,
  p: PlotArea,
  x: number,
  y: number,
  measureText: TextWidthMeasurer = defaultMeasureText
): AnnotationItem | null {
  if (!tab.annotationsVisible || tab.annotations.length === 0 || tab.plotMode !== 'time') {
    return null;
  }

  for (let i = tab.annotations.length - 1; i >= 0; i--) {
    const ann = tab.annotations[i];
    const chId = ann.channelId || tab.activeChannelId || tab.drawOrder[0];
    const ch = tab.channels[chId];
    if (!ch) continue;
    const area = getChannelPlotArea(tab, ch.id, p);

    if (ann.type === 'point') {
      const pt = dataToScreen({ time: ann.x, voltage: ann.y }, tab, ch.id, area);
      if (pt.x < area.x || pt.x > area.x + area.width || pt.y < area.y || pt.y > area.y + area.height) {
        continue;
      }
      if (Math.hypot(x - pt.x, y - pt.y) <= 8) {
        return ann;
      }
      const label = `${formatEng(ann.x, 's', 3)}, ${formatEng(ann.y, ch.unit, 2)}`;
      const tw = measureText(label, 11);
      const lx = Math.min(pt.x + 8, area.x + area.width - tw - 8);
      const ly = Math.max(area.y + 18, pt.y - 8);
      const bx = lx - 3;
      const by = ly - 11;
      const bw = tw + 6;
      const bh = 14;
      if (x >= bx - 2 && x <= bx + bw + 2 && y >= by - 2 && y <= by + bh + 2) {
        return ann;
      }
    } else if (ann.type === 'text') {
      const layout = getTextAnnotationLayout(ann, tab, p, measureText);
      if (!layout) continue;

      if (
        x >= layout.boxX - 3 &&
        x <= layout.boxX + layout.boxWidth + 3 &&
        y >= layout.boxY - 3 &&
        y <= layout.boxY + layout.boxHeight + 3
      ) {
        return ann;
      }
      if (layout.placement === 'callout') {
        if (Math.hypot(x - layout.anchorX, y - layout.anchorY) <= 7) {
          return ann;
        }
        if (pointToSegmentDist(x, y, layout.anchorX, layout.anchorY, layout.leaderEndX, layout.leaderEndY) <= 6) {
          return ann;
        }
      }
    } else if (ann.type === 'area' && ann.x2 !== undefined && ann.y2 !== undefined) {
      const p1 = dataToScreen({ time: ann.x, voltage: ann.y }, tab, ch.id, area);
      const p2 = dataToScreen({ time: ann.x2, voltage: ann.y2 }, tab, ch.id, area);
      const rx = Math.max(area.x, Math.min(p1.x, p2.x));
      const ry = Math.max(area.y, Math.min(p1.y, p2.y));
      const rw = Math.min(area.x + area.width, Math.max(p1.x, p2.x)) - rx;
      const rh = Math.min(area.y + area.height, Math.max(p1.y, p2.y)) - ry;
      if (rw <= 2 || rh <= 2) continue;

      if (x >= rx - 2 && x <= rx + rw + 2 && y >= ry - 2 && y <= ry + rh + 2) {
        return ann;
      }
      const dT = Math.abs(ann.x2 - ann.x);
      const dV = Math.abs(ann.y2 - ann.y);
      const lbl = `ΔT:${formatEng(dT, 's', 2)} ΔV:${formatEng(dV, ch.unit, 2)}`;
      const tw = measureText(lbl, 11);
      const lx = Math.min(rx + 4, area.x + area.width - tw - 6);
      const ly = Math.max(area.y + 14, ry + 14);
      const bx = lx - 2;
      const by = ly - 10;
      const bw = tw + 6;
      const bh = 13;
      if (x >= bx - 2 && x <= bx + bw + 2 && y >= by - 2 && y <= by + bh + 2) {
        return ann;
      }
    }
  }

  return null;
}
