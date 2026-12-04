/**
 * Pure UX & layout helper functions for Waveform Viewer Pro:
 * - Unit-based automatic pane grouping (e.g. 3-phase currents together, Vbus/Hall/Temp in separate panes)
 * - Channel drag-and-drop drawOrder reordering
 * - Default import action recommendation (raw load for uniform sampling, resample for non-uniform)
 * - Per-channel cursor amplitude readout calculation
 * - FOC Dyno operating-condition speed-group segmentation (no sawtooth jumps across speed bands)
 */

import { SamplingMetadata, TabState, WaveformChannel } from '../types/models';

export type ScopeLayoutMode = 'overlap' | 'unit-group' | 'separate';

export interface UnitPaneGroup {
  key: string;
  label: string;
  unit: string;
  channels: WaveformChannel[];
}

/**
 * Resolves the effective layout mode for a tab, staying backward compatible
 * with legacy tabs that only set `separateView: boolean`.
 */
export function resolveTabLayoutMode(tab: Pick<TabState, 'separateView' | 'layoutMode'>): ScopeLayoutMode {
  if (tab.layoutMode === 'overlap' || tab.layoutMode === 'unit-group' || tab.layoutMode === 'separate') {
    return tab.layoutMode;
  }
  return tab.separateView ? 'separate' : 'overlap';
}

const HALL_OR_DIGITAL_NAME_RE = /(?:^|[\s_\-.(])(hall|h[a-c]|h[1-3]|hall[_\s-]?[a-c1-3]|enc|encoder|index|z[_\s-]?pulse|fg|tach|dir|fault|enable|en|rst|cs|sck|mosi|miso|sda|scl|gpio|din|dout|logic)(?:$|[\s_\-.)0-9])/i;
const DIGITAL_UNIT_RE = /^(?:bit|bits|bool|logic|dig|digital|state|level|cnt|count)$/i;
const TEMP_NAME_RE = /(?:^|[\s_\-.(])(temp|temperature|t[_\s-]?(?:mos|fet|coil|amb|case|j|ntc|pcb|sink|motor)|ntc|pt100|pt1000|tj|tc|ta|温度|结温|壳温)(?:$|[\s_\-.)0-9])/i;
const SPEED_NAME_RE = /(?:^|[\s_\-.(])(rpm|speed|vel|omega|spd|转速)(?:$|[\s_\-.)0-9])/i;

/**
 * Classifies a channel into a canonical physical-unit pane group key & display label.
 * - Three-phase currents (A, mA, µA) group into 'A'
 * - Bus/phase voltages (V, mV, kV) group into 'V'
 * - Hall / digital logic signals separate cleanly from analog bus voltage even if recorded in V or unitless
 * - Temperature (°C, C, K), Speed (RPM), Torque (N·m), Power (W), Frequency (Hz), Duty (%) each get distinct groups
 */
export function classifyChannelPaneGroup(ch: Pick<WaveformChannel, 'name' | 'unit' | 'compareGroupId'>): {
  key: string;
  label: string;
  unit: string;
} {
  const rawUnit = (ch.unit || '').trim();
  const normUnit = rawUnit.replace(/μ/g, 'µ');
  const lowerUnit = normUnit.toLowerCase();
  const name = (ch.name || '').trim();

  // Digital / Hall signals should not merge with analog power bus voltage (e.g. 48V Vbus vs 5V Hall)
  if (DIGITAL_UNIT_RE.test(lowerUnit) || HALL_OR_DIGITAL_NAME_RE.test(name)) {
    const isHall = /hall|^h[a-c1-3]$/i.test(name);
    return {
      key: isHall ? 'group:hall' : 'group:digital',
      label: isHall ? 'Hall' : '数字/逻辑',
      unit: rawUnit,
    };
  }

  // Canonical physical unit families
  if (/^(?:p|n|u|µ|m|k|M)?a$|^amp(?:s|ere|eres)?$/i.test(lowerUnit)) {
    return { key: 'unit:A', label: '电流 (A)', unit: rawUnit || 'A' };
  }
  if (/^(?:p|n|u|µ|m|k|M)?v$|^volt(?:s)?$/i.test(lowerUnit)) {
    return { key: 'unit:V', label: '电压 (V)', unit: rawUnit || 'V' };
  }
  if (/^(?:°c|℃|degc|c|°f|℉|k|kelvin)$/i.test(lowerUnit) || (!rawUnit && TEMP_NAME_RE.test(name))) {
    return { key: 'unit:temp', label: '温度 (°C)', unit: rawUnit || '°C' };
  }
  if (/^(?:rpm|krpm|rad\/s|deg\/s)$/i.test(lowerUnit) || (!rawUnit && SPEED_NAME_RE.test(name))) {
    return { key: 'unit:speed', label: '转速', unit: rawUnit || 'RPM' };
  }
  if (/^(?:n[·.*-]?m|mn[·.*-]?m|kgf[·.*-]?cm)$/i.test(lowerUnit)) {
    return { key: 'unit:torque', label: '扭矩', unit: rawUnit || 'N·m' };
  }
  if (/^(?:p|n|u|µ|m|k|M)?w$|^watt(?:s)?$/i.test(lowerUnit)) {
    return { key: 'unit:W', label: '功率 (W)', unit: rawUnit || 'W' };
  }
  if (/^(?:m|k|M|G)?hz$/i.test(lowerUnit)) {
    return { key: 'unit:Hz', label: '频率 (Hz)', unit: rawUnit || 'Hz' };
  }
  if (/^(?:%|pct|percent)$/i.test(lowerUnit)) {
    return { key: 'unit:pct', label: '占空比 (%)', unit: '%' };
  }
  if (/^(?:p|n|u|µ|m)?s$|^sec$/i.test(lowerUnit)) {
    return { key: 'unit:time', label: '时间 (s)', unit: rawUnit || 's' };
  }
  if (/^(?:deg|°|rad)$/i.test(lowerUnit)) {
    return { key: 'unit:angle', label: '角度', unit: rawUnit || '°' };
  }
  if (/^(?:db|dbv|dbm|dba)$/i.test(lowerUnit)) {
    return { key: 'unit:dB', label: 'dB', unit: rawUnit };
  }

  if (rawUnit) {
    return { key: `unit:${lowerUnit}`, label: rawUnit, unit: rawUnit };
  }

  // Fallback for unitless channels: group together under a generic unitless pane
  return { key: 'unit:none', label: '无量纲', unit: '' };
}

/**
 * Groups visible channels into ordered panes by their canonical physical unit,
 * preserving first-appearance order from `visibleChannels`.
 */
export function computeUnitPaneGroups(visibleChannels: WaveformChannel[]): UnitPaneGroup[] {
  const byKey = new Map<string, UnitPaneGroup>();
  const ordered: UnitPaneGroup[] = [];

  for (const ch of visibleChannels) {
    const info = classifyChannelPaneGroup(ch);
    let grp = byKey.get(info.key);
    if (!grp) {
      grp = {
        key: info.key,
        label: info.label,
        unit: info.unit,
        channels: [],
      };
      byKey.set(info.key, grp);
      ordered.push(grp);
    }
    grp.channels.push(ch);
  }

  return ordered;
}

/**
 * Determines whether a newly imported channel set benefits from automatic
 * unit-grouped pane splitting (true when >= 2 distinct physical unit groups exist).
 */
export function shouldAutoUnitGroup(channels: WaveformChannel[]): boolean {
  const visible = channels.filter((c) => c && c.visible !== false);
  if (visible.length <= 1) return false;
  return computeUnitPaneGroups(visible).length > 1;
}

/**
 * Recommends whether an import dialog's primary action should be raw original load
 * or resample load: uniform sampling defaults to raw original load (`resample: false`).
 */
export function shouldDefaultToResample(quality: SamplingMetadata | null | undefined): boolean {
  if (!quality) return false;
  if (quality.isUniformSampling) return false;
  return quality.qualityStatus === 'non-uniform' || quality.qualityStatus === 'severe-jitter';
}

/**
 * Reorders a drawOrder array by moving `draggedId` to the position of `targetId`.
 * Returns a new array if changed, or null if no change / invalid IDs.
 */
export function reorderDrawOrder(
  drawOrder: string[],
  draggedId: string,
  targetId: string
): string[] | null {
  if (!draggedId || !targetId || draggedId === targetId) return null;
  const fromIdx = drawOrder.indexOf(draggedId);
  const toIdx = drawOrder.indexOf(targetId);
  if (fromIdx < 0 || toIdx < 0) return null;
  const next = [...drawOrder];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

export interface CursorChannelAmplitudeRow {
  channelId: string;
  name: string;
  unit: string;
  color: string;
  isActive: boolean;
  v1: number | null;
  v2: number | null;
  delta: number | null;
}

function sampleChannelAtTime(ch: WaveformChannel, targetTime: number): number | null {
  const n = ch.t.length;
  if (n === 0 || ch.v.length === 0) return null;

  let mean = 0;
  if (ch.coupling === 'AC') {
    let sum = 0;
    let cnt = 0;
    const stride = n > 8192 ? Math.ceil(n / 8192) : 1;
    for (let i = 0; i < n; i += stride) {
      const val = ch.v[i];
      if (Number.isFinite(val)) {
        sum += val;
        cnt++;
      }
    }
    mean = cnt > 0 ? sum / cnt : 0;
  }

  const readVal = (idx: number): number => {
    const raw = ch.v[idx];
    if (!Number.isFinite(raw)) return NaN;
    const centered = ch.coupling === 'AC' ? raw - mean : raw;
    return ch.inverted ? -centered : centered;
  };

  if (targetTime <= ch.t[0]) {
    const val = readVal(0);
    return Number.isFinite(val) ? val : null;
  }
  if (targetTime >= ch.t[n - 1]) {
    const val = readVal(n - 1);
    return Number.isFinite(val) ? val : null;
  }

  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ch.t[mid] <= targetTime) lo = mid;
    else hi = mid;
  }

  const vLo = readVal(lo);
  const vHi = readVal(hi);
  if (!Number.isFinite(vLo) || !Number.isFinite(vHi)) {
    return Number.isFinite(vLo) ? vLo : Number.isFinite(vHi) ? vHi : null;
  }
  const dt = ch.t[hi] - ch.t[lo];
  const frac = dt > 0 ? (targetTime - ch.t[lo]) / dt : 0;
  return vLo + frac * (vHi - vLo);
}

/**
 * Samples all visible channels at cursor times X1 and X2 and computes ΔY = Y(X2) - Y(X1).
 */
export function computeCursorChannelReadouts(
  tab: TabState,
  x1: number | null,
  x2: number | null,
  maxChannels: number = 12
): CursorChannelAmplitudeRow[] {
  if (x1 === null && x2 === null) return [];
  const visible = tab.drawOrder
    .map((id) => tab.channels[id])
    .filter((ch): ch is WaveformChannel => Boolean(ch && ch.visible));

  const rows: CursorChannelAmplitudeRow[] = [];
  for (const ch of visible.slice(0, maxChannels)) {
    const v1 = x1 !== null ? sampleChannelAtTime(ch, x1) : null;
    const v2 = x2 !== null ? sampleChannelAtTime(ch, x2) : null;
    const delta = v1 !== null && v2 !== null ? v2 - v1 : null;
    rows.push({
      channelId: ch.id,
      name: ch.name,
      unit: ch.unit || '',
      color: ch.color,
      isActive: ch.id === tab.activeChannelId,
      v1,
      v2,
      delta,
    });
  }
  return rows;
}

export interface SpeedPointGroup<T extends { nRpm: number }> {
  speedLabelRpm: number;
  startIndex: number;
  endIndex: number;
  points: T[];
}

/**
 * Segments speed-sorted dynamometer points into discrete operating-condition speed groups
 * so line charts break cleanly between speed bands instead of drawing sawtooth return lines.
 */
export function groupDynoPointsBySpeed<T extends { nRpm: number }>(
  sortedPoints: T[]
): SpeedPointGroup<T>[] {
  if (sortedPoints.length === 0) return [];
  const groups: SpeedPointGroup<T>[] = [];
  let current: T[] = [sortedPoints[0]];
  let startIndex = 0;

  for (let i = 1; i < sortedPoints.length; i++) {
    const prev = sortedPoints[i - 1];
    const curr = sortedPoints[i];
    const tol = Math.max(25, Math.abs(prev.nRpm) * 0.04);
    if (Math.abs(curr.nRpm - prev.nRpm) > tol) {
      const avgRpm = current.reduce((s, p) => s + p.nRpm, 0) / current.length;
      groups.push({
        speedLabelRpm: Math.round(avgRpm),
        startIndex,
        endIndex: i - 1,
        points: current,
      });
      current = [curr];
      startIndex = i;
    } else {
      current.push(curr);
    }
  }

  const avgRpm = current.reduce((s, p) => s + p.nRpm, 0) / current.length;
  groups.push({
    speedLabelRpm: Math.round(avgRpm),
    startIndex,
    endIndex: sortedPoints.length - 1,
    points: current,
  });

  return groups;
}

export interface EditCursorShiftDeltas {
  cursorMode: 'off' | 'x' | 'y' | 'xy' | 'track';
  hasX: boolean;
  dxAbs: number | null;
  dxSigned: number | null;
  x1: number | null;
  x2: number | null;
  hasY: boolean;
  dyAbs: number | null;
  dySigned: number | null;
  y1: number | null;
  y2: number | null;
  ySource: 'y-cursor' | 'track' | 'none';
  yUnit: string;
}

/**
 * Computes active X-cursor span (ΔX) and Y-cursor span (ΔY) for one-click
 * horizontal time-shift and vertical offset editing inside the Waveform Edit drawer.
 * - X span is available in 'x', 'xy', and 'track' modes when both X1 and X2 are set.
 * - Y span is available in 'y' and 'xy' modes from Y1/Y2, and in 'track' mode from
 *   the target channel's sampled values at X1 and X2.
 */
export function computeEditCursorShiftDeltas(
  tab: TabState,
  targetChannelId?: string | null
): EditCursorShiftDeltas {
  const cursors = tab.cursors;
  const cursorMode: 'off' | 'x' | 'y' | 'xy' | 'track' = !cursors?.enabled
    ? 'off'
    : cursors.mode || 'x';

  const x1 = cursors?.x1 ?? null;
  const x2 = cursors?.x2 ?? null;
  const xModeActive = cursorMode === 'x' || cursorMode === 'xy' || cursorMode === 'track';
  const hasX =
    xModeActive &&
    x1 !== null &&
    x2 !== null &&
    Number.isFinite(x1) &&
    Number.isFinite(x2) &&
    Math.abs(x2 - x1) > 1e-18;
  const dxSigned = hasX ? (x2 as number) - (x1 as number) : null;
  const dxAbs = dxSigned !== null ? Math.abs(dxSigned) : null;

  const targetCh =
    (targetChannelId ? tab.channels[targetChannelId] : null) ||
    (cursors?.trackingChannel ? tab.channels[cursors.trackingChannel] : null) ||
    (tab.activeChannelId ? tab.channels[tab.activeChannelId] : null) ||
    (tab.drawOrder[0] ? tab.channels[tab.drawOrder[0]] : null);

  let hasY = false;
  let dyAbs: number | null = null;
  let dySigned: number | null = null;
  let y1: number | null = null;
  let y2: number | null = null;
  let ySource: 'y-cursor' | 'track' | 'none' = 'none';
  let yUnit = targetCh?.unit || '';

  if (cursorMode === 'y' || cursorMode === 'xy') {
    const cy1 = cursors?.y1 ?? null;
    const cy2 = cursors?.y2 ?? null;
    if (
      cy1 !== null &&
      cy2 !== null &&
      Number.isFinite(cy1) &&
      Number.isFinite(cy2) &&
      Math.abs(cy2 - cy1) > 1e-18
    ) {
      hasY = true;
      y1 = cy1;
      y2 = cy2;
      dySigned = cy2 - cy1;
      dyAbs = Math.abs(dySigned);
      ySource = 'y-cursor';
      const yTrackCh =
        (cursors.trackingChannel ? tab.channels[cursors.trackingChannel] : null) || targetCh;
      yUnit = yTrackCh?.unit || '';
    }
  } else if (cursorMode === 'track' && x1 !== null && x2 !== null && targetCh) {
    const sv1 = sampleChannelAtTime(targetCh, x1);
    const sv2 = sampleChannelAtTime(targetCh, x2);
    if (sv1 !== null && sv2 !== null && Math.abs(sv2 - sv1) > 1e-18) {
      hasY = true;
      y1 = sv1;
      y2 = sv2;
      dySigned = sv2 - sv1;
      dyAbs = Math.abs(dySigned);
      ySource = 'track';
      yUnit = targetCh.unit || '';
    }
  }

  return {
    cursorMode,
    hasX,
    dxAbs,
    dxSigned,
    x1,
    x2,
    hasY,
    dyAbs,
    dySigned,
    y1,
    y2,
    ySource,
    yUnit,
  };
}

