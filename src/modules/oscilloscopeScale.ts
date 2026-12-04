/**
 * Waveform Viewer Pro - Oscilloscope Scale, Offset, Timebase & Subplot Layout Engine
 * Provides authentic 1-2-5 step sequences for vertical (V/div) and horizontal (s/div) scales,
 * vertical offset/position management, AC/DC coupling & inversion helpers,
 * and unified subplot geometry for Overlap and Separate views.
 */

import { WaveformChannel, TabState, ViewState } from '../types/models';
import { getAnalyticalSeries, inspectTimebase } from './timeSync';
import { scopeAxisStep } from './scopeAxis';
import { computeUnitPaneGroups, ScopeLayoutMode } from './scopeUxHelpers';

export interface PlotArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SubplotRect {
  channel: WaveformChannel;
  area: PlotArea;
  index: number;
  paneIndex?: number;
  paneCount?: number;
  paneLabel?: string;
}

export const VERTICAL_DIVISIONS = 8;
export const HORIZONTAL_DIVISIONS = 10;

// Clean list of standard 1-2-5 steps from 1 ps/div (or pV/div) to 50 ks/div (or kV/div)
export const STANDARD_125_VALUES: number[] = (() => {
  const vals: number[] = [];
  for (let exp = -12; exp <= 4; exp++) {
    const base = Math.pow(10, exp);
    for (const mant of [1, 2, 5]) {
      vals.push(Number((mant * base).toPrecision(6)));
    }
  }
  return vals;
})();

/**
 * Snaps a positive value to the nearest standard 1-2-5 step.
 */
export function snapScale125(val: number): number {
  if (!isFinite(val) || val <= 0) return 1.0;
  let best = STANDARD_125_VALUES[0];
  let bestRatio = Infinity;
  for (const cand of STANDARD_125_VALUES) {
    const ratio = Math.max(val / cand, cand / val);
    if (ratio < bestRatio) {
      bestRatio = ratio;
      best = cand;
    }
  }
  return best;
}

/**
 * Steps a scale value up (direction = 1, coarser/larger V/div) or down (direction = -1, finer/smaller V/div)
 * along the exact 1-2-5 sequence.
 */
export function stepScale125(current: number, direction: 1 | -1): number {
  const snapped = snapScale125(current);
  const idx = STANDARD_125_VALUES.indexOf(snapped);
  if (idx === -1) return snapped;
  const nextIdx = Math.max(0, Math.min(STANDARD_125_VALUES.length - 1, idx + direction));
  return STANDARD_125_VALUES[nextIdx];
}

const channelMeans = new WeakMap<
  WaveformChannel,
  { t: Float64Array; v: Float32Array; version: number | undefined; gapFactor: number; mean: number }
>();

/** Computes the full-record time mean for AC coupling, using the same analytical series and gap rule as Measure. */
export function computeChannelMean(ch: WaveformChannel): number {
  const series = getAnalyticalSeries(ch);
  const { t, v, gapFactor } = series;
  const version = ch.dataVersion;
  if (!t || !v || t.length !== v.length || !v.length) return 0;
  const cached = channelMeans.get(ch);
  if (cached?.t === t && cached.v === v && cached.version === version && cached.gapFactor === gapFactor) {
    return cached.mean;
  }

  const timebase = inspectTimebase(t, 0, t.length - 1, gapFactor);
  let area = 0;
  let duration = 0;
  if (timebase.monotonic) {
    for (let i = 1; i < v.length; i++) {
      const dt = t[i] - t[i - 1];
      if ((Number.isFinite(timebase.gapThresholdSec) && dt > timebase.gapThresholdSec) || !Number.isFinite(v[i - 1]) || !Number.isFinite(v[i])) continue;
      area += 0.5 * (v[i - 1] + v[i]) * dt;
      duration += dt;
    }
  }
  const mean = duration > 0 ? area / duration : v.length === 1 && Number.isFinite(v[0]) ? v[0] : 0;
  channelMeans.set(ch, { t, v, version, gapFactor, mean });
  return mean;
}

/**
 * Returns the displayed voltage value at index i accounting for AC coupling and Inversion.
 */
export function getChannelDisplayValue(ch: WaveformChannel, idx: number, cachedMean?: number): number {
  let val = ch.v[idx];
  if (isNaN(val)) return NaN;
  if (ch.coupling === 'AC') {
    const mean = cachedMean !== undefined ? cachedMean : computeChannelMean(ch);
    val -= mean;
  }
  if (ch.inverted) {
    val = -val;
  }
  return val;
}

/**
 * Ensures voltsPerDiv and vOffset are initialized from existing vMin / vMax.
 */
export function ensureChannelScaleOffset(ch: WaveformChannel): { voltsPerDiv: number; vOffset: number } {
  if (
    ch.voltsPerDiv !== undefined &&
    isFinite(ch.voltsPerDiv) &&
    ch.voltsPerDiv > 0 &&
    ch.vOffset !== undefined &&
    isFinite(ch.vOffset)
  ) {
    return { voltsPerDiv: ch.voltsPerDiv, vOffset: ch.vOffset };
  }

  const span = ch.vMax - ch.vMin;
  const voltsPerDiv = span > 0 && isFinite(span) ? span / VERTICAL_DIVISIONS : 1.0;
  const center = (ch.vMax + ch.vMin) / 2;
  // Center = -vOffset => vOffset = -center
  const vOffset = isFinite(center) ? -center : 0;

  ch.voltsPerDiv = voltsPerDiv;
  ch.vOffset = vOffset;
  return { voltsPerDiv, vOffset };
}

/**
 * Updates vMin and vMax cleanly from voltsPerDiv and vOffset (8 vertical divisions).
 * Convention:
 *   - 0V ground reference is at screen center when vOffset = 0.
 *   - Positive vOffset moves 0V and the waveform UP on screen.
 *   - Screen bottom = -4 * V/div - vOffset; Screen top = +4 * V/div - vOffset.
 */
export function syncChannelBoundsFromScaleOffset(ch: WaveformChannel): void {
  const { voltsPerDiv, vOffset } = ensureChannelScaleOffset(ch);
  const halfSpan = (VERTICAL_DIVISIONS / 2) * voltsPerDiv; // 4 * V/div
  ch.vMin = -halfSpan - vOffset;
  ch.vMax = halfSpan - vOffset;
}

/** Returns a new vertical scale with the value at the pointer's height held in place. */
export function zoomChannelScaleAtFraction(ch: WaveformChannel, yFraction: number, factor: number) {
  const { voltsPerDiv, vOffset } = ensureChannelScaleOffset(ch);
  const divisionsFromCenter = (0.5 - Math.max(0, Math.min(1, yFraction))) * VERTICAL_DIVISIONS;
  const anchor = divisionsFromCenter * voltsPerDiv - vOffset;
  const minScale = Math.min(voltsPerDiv, Math.max(STANDARD_125_VALUES[0], Math.abs(anchor) * Number.EPSILON * 2));
  const maxScale = Math.max(voltsPerDiv, STANDARD_125_VALUES[STANDARD_125_VALUES.length - 1]);
  const nextScale = Math.max(minScale, Math.min(maxScale, voltsPerDiv * factor));
  if (nextScale === voltsPerDiv) return null;
  return { voltsPerDiv: nextScale, vOffset: vOffset + divisionsFromCenter * (nextScale - voltsPerDiv) };
}

/**
 * Auto-fits a channel using clean 1-2-5 V/div steps and centers it vertically.
 */
export function fitChannelTo125(ch: WaveformChannel): void {
  const v = ch.v;
  const n = v.length;
  if (n === 0) return;

  const mean = ch.coupling === 'AC' ? computeChannelMean(ch) : 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    const val = getChannelDisplayValue(ch, i, mean);
    if (!isNaN(val) && isFinite(val)) {
      if (val < min) min = val;
      if (val > max) max = val;
    }
  }

  if (!isFinite(min) || !isFinite(max)) {
    ch.voltsPerDiv = 1.0;
    ch.vOffset = 0;
    syncChannelBoundsFromScaleOffset(ch);
    return;
  }

  const span = max - min;
  const rawVPerDiv = span > 1e-9 ? span / 6 : Math.max(Math.abs(max) / 2, 0.5);
  ch.voltsPerDiv = snapScale125(rawVPerDiv);
  const center = (max + min) / 2;
  // Place center of signal at screen vertical center (vOffset = -center)
  ch.vOffset = Math.abs(center) < ch.voltsPerDiv * 0.05 ? 0 : -center;
  syncChannelBoundsFromScaleOffset(ch);
}

/**
 * Computes global min/max index bounds (relative to the primary channel's grid)
 * across all channels in a tab, supporting negative indices and extended end indices
 * when Compare/shifted traces span beyond the primary waveform.
 */
export function getTabGlobalIndexBounds(tab: TabState): {
  minIdx: number;
  maxIdx: number;
  tMin: number;
  tMax: number;
} {
  const primaryCh = tab.channels[tab.drawOrder[0]] || Object.values(tab.channels)[0];
  if (!primaryCh || primaryCh.t.length === 0) {
    return { minIdx: 0, maxIdx: 0, tMin: 0, tMax: 0.01 };
  }

  const refT =
    primaryCh.timeShiftBaseT && primaryCh.timeShiftBaseT.length === primaryCh.t.length
      ? primaryCh.timeShiftBaseT
      : primaryCh.t;
  const n = refT.length;
  const dt = primaryCh.dt || (n > 1 ? (refT[n - 1] - refT[0]) / (n - 1) : 1e-4);
  const safeDt = dt > 0 && isFinite(dt) ? dt : 1e-4;

  let globalTMin = refT[0];
  let globalTMax = refT[n - 1];

  for (const id of tab.drawOrder) {
    const ch = tab.channels[id];
    if (!ch || !ch.t || ch.t.length === 0) continue;
    const t0 = ch.t[0];
    const t1 = ch.t[ch.t.length - 1];
    if (isFinite(t0) && t0 < globalTMin) globalTMin = t0;
    if (isFinite(t1) && t1 > globalTMax) globalTMax = t1;
  }

  const minIdx = globalTMin < refT[0] ? Math.floor((globalTMin - refT[0]) / safeDt) : 0;
  const extraRight =
    globalTMax > refT[n - 1] ? Math.ceil((globalTMax - refT[n - 1]) / safeDt) : 0;
  const maxIdx = Math.max(primaryCh.v.length, n + extraRight);

  return {
    minIdx,
    maxIdx,
    tMin: globalTMin,
    tMax: globalTMax,
  };
}

/**
 * Automatically extends tab.view bounds so the longest / widest waveform fits cleanly.
 */
export function extendTabViewToLongestChannel(tab: TabState): boolean {
  const bounds = getTabGlobalIndexBounds(tab);
  let changed = false;
  if (bounds.minIdx < tab.view.startIndex) {
    tab.view.startIndex = bounds.minIdx;
    changed = true;
  }
  if (bounds.maxIdx > tab.view.endIndex) {
    tab.view.endIndex = bounds.maxIdx;
    changed = true;
  }
  if (changed) delete tab.view.timeRangeSec;
  return changed;
}

export function findTimeIndexRange(
  t: Float64Array,
  tStart: number,
  tEnd: number,
): { startIdx: number; endIdx: number } {
  const n = t.length;
  if (!n || tEnd < t[0] || tStart > t[n - 1]) return { startIdx: 0, endIdx: 0 };

  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] < tStart) lo = mid + 1;
    else hi = mid;
  }
  const startIdx = lo;
  hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] <= tEnd) lo = mid + 1;
    else hi = mid;
  }
  return { startIdx, endIdx: lo };
}

/** Keeps viewport edges in seconds and updates the legacy index range for index-based callers. */
export function viewForTimeRange(tab: TabState, requestedStart: number, requestedEnd: number): ViewState {
  const ch = tab.channels[tab.drawOrder[0]] || Object.values(tab.channels)[0];
  if (!ch?.t.length || !Number.isFinite(requestedStart) || !Number.isFinite(requestedEnd) || requestedStart >= requestedEnd) return tab.view;
  const { tMin, tMax, minIdx, maxIdx } = getTabGlobalIndexBounds(tab);
  if (!(tMax > tMin)) return tab.view;
  const span = Math.min(requestedEnd - requestedStart, tMax - tMin);
  const start = Math.max(tMin, Math.min(requestedStart, tMax - span));
  const end = Math.min(tMax, start + span);
  if (end <= start) return tab.view;

  const refT = ch.timeShiftBaseT?.length === ch.t.length ? ch.timeShiftBaseT : ch.t;
  const { startIdx, endIdx } = findTimeIndexRange(refT, start, end);
  // Existing index consumers keep a valid range even if the window lies between primary samples.
  const startIndex = start < refT[0]
    ? minIdx
    : start > refT[refT.length - 1] ? refT.length - 1 : startIdx;
  const endIndex = end > refT[refT.length - 1] ? maxIdx : Math.max(startIndex + 1, endIdx);
  return { ...tab.view, startIndex, endIndex, timeRangeSec: { start, end } };
}

/**
 * Single source of truth for computing visible time-window bounds of a tab.
 * Used identically by canvas rendering, axis labels, timebase telemetry, and cursor engine.
 */
export function getTabViewTimeBounds(
  tab: TabState,
  ch?: WaveformChannel
): { tStart: number; tEnd: number; tSpan: number; dt: number } {
  const primaryCh = tab.channels[tab.drawOrder[0]] || Object.values(tab.channels)[0];
  const refCh = primaryCh || ch;
  if (!refCh || refCh.t.length === 0) {
    return { tStart: 0, tEnd: 0.01, tSpan: 0.01, dt: 1e-4 };
  }
  const refT =
    refCh.timeShiftBaseT && refCh.timeShiftBaseT.length === refCh.t.length
      ? refCh.timeShiftBaseT
      : refCh.t;
  const n = refT.length;
  const dt = refCh.dt || (n > 1 ? (refT[n - 1] - refT[0]) / (n - 1) : 1e-4);
  const safeDt = dt > 0 && isFinite(dt) ? dt : 1e-4;
  const exact = tab.view.timeRangeSec;
  if (exact && Number.isFinite(exact.start) && Number.isFinite(exact.end) && exact.end > exact.start) {
    return { tStart: exact.start, tEnd: exact.end, tSpan: exact.end - exact.start, dt: safeDt };
  }
  let sIdx = tab.view.startIndex;
  const eIdx = Math.max(sIdx + 1, tab.view.endIndex);
  if (n >= 2 && eIdx === n && sIdx >= n - 1) {
    sIdx = n - 2;
  }

  let tStart: number;
  if (sIdx < 0) {
    tStart = refT[0] + sIdx * safeDt;
  } else if (sIdx < n) {
    tStart = refT[sIdx];
  } else {
    tStart = refT[n - 1] + (sIdx - n + 1) * safeDt;
  }

  let tEnd: number;
  if (eIdx <= 0) {
    tEnd = refT[0] + eIdx * safeDt;
  } else if (eIdx < n) {
    tEnd = refT[eIdx];
  } else if (n >= 2) {
    tEnd = refT[n - 1] + (eIdx - n) * safeDt;
  } else {
    tEnd = refT[0] + eIdx * safeDt;
  }

  const tSpan = Math.max(safeDt * 1e-3, tEnd - tStart);
  return { tStart, tEnd: tStart + tSpan, tSpan, dt: safeDt };
}

/**
 * Computes horizontal timebase parameters for the active tab (10 horizontal divisions).
 */
export function getTimebaseInfo(tab: TabState): {
  secPerDiv: number;
  totalSpanSec: number;
  tStartSec: number;
  tEndSec: number;
  centerTimeSec: number;
  sampleRate: number | null;
  visiblePoints: number;
  totalPoints: number;
} {
  const primaryCh = tab.channels[tab.drawOrder[0]] || Object.values(tab.channels)[0];
  if (!primaryCh || primaryCh.t.length === 0) {
    return {
      secPerDiv: 1e-3,
      totalSpanSec: 1e-2,
      tStartSec: 0,
      tEndSec: 1e-2,
      centerTimeSec: 5e-3,
      sampleRate: null,
      visiblePoints: 0,
      totalPoints: 0,
    };
  }

  const bounds = getTabGlobalIndexBounds(tab);
  const totalPoints = Math.max(primaryCh.v.length, bounds.maxIdx - bounds.minIdx);

  const startIdx = tab.view.startIndex;
  const endIdx = Math.max(startIdx + 1, tab.view.endIndex);
  const visiblePoints = Math.max(1, endIdx - startIdx);

  const { tStart: tStartSec, tEnd: tEndSec, tSpan: totalSpanSec } = getTabViewTimeBounds(tab, primaryCh);
  const secPerDiv = totalSpanSec / HORIZONTAL_DIVISIONS;

  return {
    secPerDiv,
    totalSpanSec,
    tStartSec,
    tEndSec,
    centerTimeSec: (tStartSec + tEndSec) / 2,
    sampleRate: primaryCh.fs,
    visiblePoints,
    totalPoints,
  };
}

/**
 * Steps the horizontal timebase in 1-2-5 sequence around the view center.
 */
export function stepTimebase125(tab: TabState, direction: 1 | -1): ViewState {
  const primaryCh = tab.channels[tab.drawOrder[0]] || Object.values(tab.channels)[0];
  if (!primaryCh || primaryCh.v.length < 2) return tab.view;

  const { tStart, tEnd, tSpan, dt } = getTabViewTimeBounds(tab, primaryCh);
  const current = tab.plotMode === 'time' ? scopeAxisStep(tStart, tEnd, HORIZONTAL_DIVISIONS) : tSpan / HORIZONTAL_DIVISIONS;
  const span = stepScale125(current, direction) * HORIZONTAL_DIVISIONS;
  const nextSpan = Math.max(Math.min(dt, tSpan), span);
  const center = tStart + tSpan / 2;
  return viewForTimeRange(tab, center - nextSpan / 2, center + nextSpan / 2);
}

/**
 * Pans horizontal view by a fractional number of divisions (e.g. -1 or +1).
 */
export function panHorizontalDivs(tab: TabState, divs: number): ViewState {
  const { tStart, tEnd, tSpan } = getTabViewTimeBounds(tab);
  const division = tab.plotMode === 'time' ? scopeAxisStep(tStart, tEnd, HORIZONTAL_DIVISIONS) : tSpan / HORIZONTAL_DIVISIONS;
  const delta = division * divs;
  return viewForTimeRange(tab, tStart + delta, tEnd + delta);
}

/** Zooms around the time at a horizontal fraction of the viewport. */
export function zoomTimebaseAtFraction(tab: TabState, mouseFrac: number, factor: number): ViewState {
  const { tStart, tSpan, dt } = getTabViewTimeBounds(tab);
  const frac = Math.max(0, Math.min(1, mouseFrac));
  const anchor = tStart + frac * tSpan;
  const nextSpan = Math.max(Math.min(dt, tSpan), tSpan * factor);
  if (nextSpan === tSpan) return tab.view;
  return viewForTimeRange(tab, anchor - frac * nextSpan, anchor + (1 - frac) * nextSpan);
}

/**
 * Computes exact subplot bounding boxes for Overlap or Separate view modes.
 * Used identically by rendering, axis labeling, GND handles, trigger handles, cursors, and hit-testing.
 */
export function getSubplotRects(
  p: PlotArea,
  visibleChannels: WaveformChannel[],
  separateView: boolean,
  layoutMode?: ScopeLayoutMode
): SubplotRect[] {
  if (visibleChannels.length === 0) return [];

  const effectiveMode: ScopeLayoutMode =
    layoutMode === 'overlap' || layoutMode === 'unit-group' || layoutMode === 'separate'
      ? layoutMode
      : separateView
      ? 'separate'
      : 'overlap';

  if (effectiveMode === 'overlap' || visibleChannels.length === 1) {
    return visibleChannels.map((ch, idx) => ({
      channel: ch,
      area: { ...p },
      index: idx,
      paneIndex: 0,
      paneCount: 1,
    }));
  }

  const gap = 10;

  if (effectiveMode === 'unit-group') {
    const groups = computeUnitPaneGroups(visibleChannels);
    if (groups.length <= 1) {
      return visibleChannels.map((ch, idx) => ({
        channel: ch,
        area: { ...p },
        index: idx,
        paneIndex: 0,
        paneCount: 1,
        paneLabel: groups[0]?.label,
      }));
    }

    const paneCount = groups.length;
    const totalGap = (paneCount - 1) * gap;
    const subH = Math.max(24, (p.height - totalGap) / paneCount);
    const channelPaneMap = new Map<string, { area: PlotArea; paneIndex: number; paneLabel: string }>();
    groups.forEach((grp, pIdx) => {
      const area: PlotArea = {
        x: p.x,
        y: p.y + pIdx * (subH + gap),
        width: p.width,
        height: subH,
      };
      for (const ch of grp.channels) {
        channelPaneMap.set(ch.id, { area, paneIndex: pIdx, paneLabel: grp.label });
      }
    });

    return visibleChannels.map((ch, idx) => {
      const info = channelPaneMap.get(ch.id);
      return {
        channel: ch,
        area: info ? { ...info.area } : { ...p },
        index: idx,
        paneIndex: info?.paneIndex ?? 0,
        paneCount,
        paneLabel: info?.paneLabel,
      };
    });
  }

  const count = visibleChannels.length;
  const totalGap = (count - 1) * gap;
  const subH = Math.max(24, (p.height - totalGap) / count);

  return visibleChannels.map((ch, idx) => ({
    channel: ch,
    area: {
      x: p.x,
      y: p.y + idx * (subH + gap),
      width: p.width,
      height: subH,
    },
    index: idx,
    paneIndex: idx,
    paneCount: count,
  }));
}

export interface SyncSameUnitResult {
  unit: string;
  targetVoltsPerDiv: number;
  targetVOffset: number;
  syncedCount: number;
  driverChannelName: string;
  syncedChannelIds: string[];
}

/**
 * Unifies vertical scale (V/div), ground baseline, and vertical offset across all visible
 * channels sharing the active channel's unit. The channel with the largest peak-to-peak span
 * (or peak magnitude) determines the unified 1-2-5 V/div and baseline offset.
 */
export function syncSameUnitChannelsScale(
  tab: TabState,
  referenceChannelId?: string
): SyncSameUnitResult | null {
  const visibleChs = tab.drawOrder
    .map((id) => tab.channels[id])
    .filter((c) => c && c.visible && c.v.length > 0);
  if (visibleChs.length === 0) return null;

  const refCh =
    (referenceChannelId ? tab.channels[referenceChannelId] : null) ||
    (tab.activeChannelId ? tab.channels[tab.activeChannelId] : null) ||
    visibleChs[0];
  const rawUnit = (refCh.unit || 'V').trim();
  const normUnit = rawUnit.toUpperCase();

  const sameUnitChs = visibleChs.filter(
    (c) => (c.unit || 'V').trim().toUpperCase() === normUnit
  );
  if (sameUnitChs.length === 0) return null;

  let driverCh = sameUnitChs[0];
  let driverScore = -1;
  let driverMin = 0;
  let driverMax = 0;

  for (const ch of sameUnitChs) {
    const n = ch.v.length;
    const step = n > 100000 ? Math.floor(n / 50000) : 1;
    const mean = ch.coupling === 'AC' ? computeChannelMean(ch) : 0;
    let cMin = Infinity;
    let cMax = -Infinity;
    for (let i = 0; i < n; i += step) {
      const val = getChannelDisplayValue(ch, i, mean);
      if (!isNaN(val) && isFinite(val)) {
        if (val < cMin) cMin = val;
        if (val > cMax) cMax = val;
      }
    }
    if (!isFinite(cMin) || !isFinite(cMax)) continue;
    const span = cMax - cMin;
    const absPeak = Math.max(Math.abs(cMin), Math.abs(cMax));
    const score = span > 1e-12 ? span : absPeak;
    if (score > driverScore) {
      driverScore = score;
      driverCh = ch;
      driverMin = cMin;
      driverMax = cMax;
    }
  }

  if (driverScore < 0) return null;

  const driverSpan = driverMax - driverMin;
  const driverCenter = (driverMax + driverMin) / 2;
  const driverAbsPeak = Math.max(Math.abs(driverMin), Math.abs(driverMax));

  const rawVPerDiv =
    driverSpan > 1e-9
      ? driverSpan / 6
      : Math.max(driverAbsPeak / 2, 0.5);
  let targetVPerDiv = snapScale125(rawVPerDiv);

  // Align ground (0V) to center when the driving signal is roughly symmetric around 0V
  const targetVOffset =
    Math.abs(driverCenter) < targetVPerDiv * 0.25 ? 0 : -driverCenter;

  // Ensure the driving signal never clips outside the 8 vertical divisions
  for (let guard = 0; guard < 4; guard++) {
    const vMin = -(VERTICAL_DIVISIONS / 2) * targetVPerDiv - targetVOffset;
    const vMax = (VERTICAL_DIVISIONS / 2) * targetVPerDiv - targetVOffset;
    if (driverMin >= vMin && driverMax <= vMax) break;
    targetVPerDiv = stepScale125(targetVPerDiv, 1);
  }

  for (const ch of sameUnitChs) {
    ch.voltsPerDiv = targetVPerDiv;
    ch.vOffset = targetVOffset;
    syncChannelBoundsFromScaleOffset(ch);
  }

  return {
    unit: rawUnit,
    targetVoltsPerDiv: targetVPerDiv,
    targetVOffset,
    syncedCount: sameUnitChs.length,
    driverChannelName: driverCh.name,
    syncedChannelIds: sameUnitChs.map((c) => c.id),
  };
}
