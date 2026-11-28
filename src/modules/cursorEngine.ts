/**
 * Waveform Viewer Pro - Smart Oscilloscope Cursor Engine
 * Handles Viewport Boundary Clamping (2% edge margin) so cursors never get lost off-screen
 * during pan/zoom/scale operations, plus one-click Center Cursors (25% / 75%) recall.
 */

import { CursorMode, TabState } from '../types/models';
import {
  ensureChannelScaleOffset,
  syncChannelBoundsFromScaleOffset,
  getTabViewTimeBounds,
} from './oscilloscopeScale';

const EDGE_MARGIN_RATIO = 0.02; // Keep 2% viewport edge margin when clamping out-of-bounds cursors
const MIN_CLAMP_SEPARATION_RATIO = 0.08; // Prevent X1/X2 from collapsing onto one line if both hit same edge

function getEffectiveCursorMode(tab: TabState): CursorMode {
  if (!tab.cursors.enabled) return 'off';
  return tab.cursors.mode && tab.cursors.mode !== 'off' ? tab.cursors.mode : 'x';
}

function clampUnit(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Clamps active cursors (X1/X2, Y1/Y2) within the current viewport boundaries with a 2% margin,
 * using the exact same viewport time bounds as the canvas renderer, while preventing X1 & X2
 * from collapsing onto the same coordinate if both fall beyond the same viewport edge.
 */
function clampPairInsideBounds(
  v1: number | null,
  v2: number | null,
  minVal: number,
  maxVal: number,
  minSep: number
): [number | null, number | null] {
  if (minVal > maxVal) return [v1, v2];
  const prev1 = v1;
  const prev2 = v2;
  let c1 = v1 !== null ? Math.max(minVal, Math.min(maxVal, v1)) : null;
  let c2 = v2 !== null ? Math.max(minVal, Math.min(maxVal, v2)) : null;

  const clamped1 = prev1 !== null && c1 !== prev1;
  const clamped2 = prev2 !== null && c2 !== prev2;

  // Anti-collapse: whenever viewport clamping moves at least one cursor and squeezes the pair
  // closer than minSep, keep them cleanly separated inside [minVal, maxVal] while preserving order.
  if (c1 !== null && c2 !== null && (clamped1 || clamped2) && minSep > 0) {
    const gap = Math.abs(c2 - c1);
    if (gap < minSep) {
      const order = (prev2 ?? c2) - (prev1 ?? c1);
      const firstIs1 = order >= 0;
      const hitLeft = (prev1 !== null && prev1 <= minVal) || (prev2 !== null && prev2 <= minVal);
      const hitRight = (prev1 !== null && prev1 >= maxVal) || (prev2 !== null && prev2 >= maxVal);

      if (hitLeft && !hitRight) {
        if (firstIs1) {
          c1 = minVal;
          c2 = Math.min(maxVal, minVal + minSep);
        } else {
          c2 = minVal;
          c1 = Math.min(maxVal, minVal + minSep);
        }
      } else if (hitRight && !hitLeft) {
        if (firstIs1) {
          c2 = maxVal;
          c1 = Math.max(minVal, maxVal - minSep);
        } else {
          c1 = maxVal;
          c2 = Math.max(minVal, maxVal - minSep);
        }
      } else {
        const mid = (c1 + c2) / 2;
        const half = minSep / 2;
        let lo = Math.max(minVal, mid - half);
        let hi = Math.min(maxVal, lo + minSep);
        if (hi - lo < minSep) lo = Math.max(minVal, hi - minSep);
        if (firstIs1) {
          c1 = lo;
          c2 = hi;
        } else {
          c2 = lo;
          c1 = hi;
        }
      }
    }
  }

  return [c1, c2];
}

/**
 * Captures the current cursor positions as normalized viewport ratios [0..1]
 * so screen-anchored manual modes (X / Y / X+Y) keep their exact relative window
 * position across subsequent zoom/pan/scale operations.
 */
export function captureCursorViewportRatios(
  tab: TabState,
  options?: { axes?: 'both' | 'x' | 'y' }
): void {
  const axes = options?.axes ?? 'both';
  const targetId = tab.cursors.trackingChannel || tab.activeChannelId || tab.drawOrder[0];
  const targetCh = tab.channels[targetId] || tab.channels[tab.drawOrder[0]];
  if (!targetCh) return;

  if (axes === 'both' || axes === 'x') {
    const { tStart, tSpan } = getTabViewTimeBounds(tab, targetCh);
    if (tSpan > 0 && Number.isFinite(tSpan)) {
      if (tab.cursors.x1 !== null) {
        tab.cursors.x1Ratio = clampUnit((tab.cursors.x1 - tStart) / tSpan);
      }
      if (tab.cursors.x2 !== null) {
        tab.cursors.x2Ratio = clampUnit((tab.cursors.x2 - tStart) / tSpan);
      }
    }
  }

  if (axes === 'both' || axes === 'y') {
    ensureChannelScaleOffset(targetCh);
    syncChannelBoundsFromScaleOffset(targetCh);
    const vSpan = targetCh.vMax - targetCh.vMin;
    if (vSpan > 0 && Number.isFinite(vSpan)) {
      if (tab.cursors.y1 !== null) {
        tab.cursors.y1Ratio = clampUnit((tab.cursors.y1 - targetCh.vMin) / vSpan);
      }
      if (tab.cursors.y2 !== null) {
        tab.cursors.y2Ratio = clampUnit((tab.cursors.y2 - targetCh.vMin) / vSpan);
      }
    }
  }
}

/**
 * Synchronizes cursors whenever the viewport changes (zoom, pan, vertical scale/offset):
 * - Manual modes (`x`, `y`, `xy`): keeps cursors fixed at their relative window position
 *   inside the viewport (`x1Ratio`/`x2Ratio`, `y1Ratio`/`y2Ratio`) so they never drift or
 *   escape the visible plot area.
 * - Track mode (`track`): cursors remain anchored to fixed waveform time coordinates so
 *   they move with the waveform on zoom/pan and may travel outside the viewport unless
 *   `forceClampValues` is explicitly requested (e.g. initial activation).
 */
export function clampCursorsToViewport(
  tab: TabState,
  options?: { axes?: 'both' | 'x' | 'y'; forceClampValues?: boolean }
): void {
  const mode = getEffectiveCursorMode(tab);
  if (mode === 'off') return;

  const forceClampValues = Boolean(options?.forceClampValues);
  if (mode === 'track' && !forceClampValues) {
    return;
  }

  const axes = options?.axes ?? 'both';
  const targetId = tab.cursors.trackingChannel || tab.activeChannelId || tab.drawOrder[0];
  const targetCh = tab.channels[targetId] || tab.channels[tab.drawOrder[0]];
  if (!targetCh) return;

  if (axes === 'both' || axes === 'x') {
    const { tStart, tEnd, tSpan } = getTabViewTimeBounds(tab, targetCh);
    const hasXRatios =
      !forceClampValues &&
      typeof tab.cursors.x1Ratio === 'number' &&
      Number.isFinite(tab.cursors.x1Ratio) &&
      typeof tab.cursors.x2Ratio === 'number' &&
      Number.isFinite(tab.cursors.x2Ratio);

    if (hasXRatios && tSpan > 0 && Number.isFinite(tSpan)) {
      const r1 = clampUnit(tab.cursors.x1Ratio as number);
      const r2 = clampUnit(tab.cursors.x2Ratio as number);
      tab.cursors.x1Ratio = r1;
      tab.cursors.x2Ratio = r2;
      if (tab.cursors.x1 !== null) tab.cursors.x1 = tStart + r1 * tSpan;
      if (tab.cursors.x2 !== null) tab.cursors.x2 = tStart + r2 * tSpan;
    } else {
      const marginX = tSpan * EDGE_MARGIN_RATIO;
      const minX = tStart + marginX;
      const maxX = tEnd - marginX;
      const minSepX = Math.min(tSpan * MIN_CLAMP_SEPARATION_RATIO, Math.max(0, (maxX - minX) * 0.4));
      const [nx1, nx2] = clampPairInsideBounds(tab.cursors.x1, tab.cursors.x2, minX, maxX, minSepX);
      tab.cursors.x1 = nx1;
      tab.cursors.x2 = nx2;
      if (mode !== 'track' && tSpan > 0 && Number.isFinite(tSpan)) {
        if (nx1 !== null) tab.cursors.x1Ratio = clampUnit((nx1 - tStart) / tSpan);
        if (nx2 !== null) tab.cursors.x2Ratio = clampUnit((nx2 - tStart) / tSpan);
      }
    }
  }

  if (axes === 'both' || axes === 'y') {
    ensureChannelScaleOffset(targetCh);
    syncChannelBoundsFromScaleOffset(targetCh);
    const vSpan = targetCh.vMax - targetCh.vMin;
    if (vSpan > 0 && isFinite(vSpan)) {
      const hasYRatios =
        !forceClampValues &&
        typeof tab.cursors.y1Ratio === 'number' &&
        Number.isFinite(tab.cursors.y1Ratio) &&
        typeof tab.cursors.y2Ratio === 'number' &&
        Number.isFinite(tab.cursors.y2Ratio);

      if (hasYRatios) {
        const r1 = clampUnit(tab.cursors.y1Ratio as number);
        const r2 = clampUnit(tab.cursors.y2Ratio as number);
        tab.cursors.y1Ratio = r1;
        tab.cursors.y2Ratio = r2;
        if (tab.cursors.y1 !== null) tab.cursors.y1 = targetCh.vMin + r1 * vSpan;
        if (tab.cursors.y2 !== null) tab.cursors.y2 = targetCh.vMin + r2 * vSpan;
      } else {
        const marginY = vSpan * EDGE_MARGIN_RATIO;
        const minY = targetCh.vMin + marginY;
        const maxY = targetCh.vMax - marginY;
        const minSepY = Math.min(vSpan * MIN_CLAMP_SEPARATION_RATIO, Math.max(0, (maxY - minY) * 0.4));
        const [ny1, ny2] = clampPairInsideBounds(tab.cursors.y1, tab.cursors.y2, minY, maxY, minSepY);
        tab.cursors.y1 = ny1;
        tab.cursors.y2 = ny2;
        if (mode !== 'track') {
          if (ny1 !== null) tab.cursors.y1Ratio = clampUnit((ny1 - targetCh.vMin) / vSpan);
          if (ny2 !== null) tab.cursors.y2Ratio = clampUnit((ny2 - targetCh.vMin) / vSpan);
        }
      }
    }
  }
}

/**
 * Recalls cursors cleanly into the active viewport: X1 at 25%, X2 at 75%, Y1 at 72%, Y2 at 28%.
 * Automatically enables X+Y cursor mode if cursors were currently turned off.
 */
export function centerCursorsInViewport(tab: TabState): void {
  const targetId = tab.cursors.trackingChannel || tab.activeChannelId || tab.drawOrder[0];
  const targetCh = tab.channels[targetId] || tab.channels[tab.drawOrder[0]];
  if (!targetCh) return;

  if (!tab.cursors.enabled || tab.cursors.mode === 'off') {
    tab.cursors.mode = 'xy';
    tab.cursors.enabled = true;
  }
  tab.cursors.trackingChannel = targetCh.id;

  const mode = getEffectiveCursorMode(tab);
  const { tStart, tSpan } = getTabViewTimeBounds(tab, targetCh);
  tab.cursors.x1 = tStart + tSpan * 0.25;
  tab.cursors.x2 = tStart + tSpan * 0.75;

  ensureChannelScaleOffset(targetCh);
  syncChannelBoundsFromScaleOffset(targetCh);
  const vSpan = targetCh.vMax - targetCh.vMin;
  tab.cursors.y1 = targetCh.vMin + vSpan * 0.72;
  tab.cursors.y2 = targetCh.vMin + vSpan * 0.28;

  if (mode === 'track') {
    tab.cursors.x1Ratio = null;
    tab.cursors.x2Ratio = null;
    tab.cursors.y1Ratio = null;
    tab.cursors.y2Ratio = null;
  } else {
    tab.cursors.x1Ratio = 0.25;
    tab.cursors.x2Ratio = 0.75;
    tab.cursors.y1Ratio = 0.72;
    tab.cursors.y2Ratio = 0.28;
  }
}
