import type { MeasurementGate, TabState, WaveformChannel } from '../types/models';
import { computeMeasurements } from './measurements';
import {
  formatEng,
  getTimeBoundsForView,
  resolveCursorMode,
  sampleChannelValueAtTime,
} from '../engine/canvasRenderer';

export type ScopeStatMetric =
  | 'max'
  | 'min'
  | 'average'
  | 'absAverage'
  | 'rms'
  | 'vpp'
  | 'frequency'
  | 'dutyCycle'
  | 'maxDutyCycle'
  | 'minDutyCycle';

export type ScopeReadTargetKind =
  | 'voltage'
  | 'current'
  | 'speed'
  | 'temperature'
  | 'power'
  | 'frequency'
  | 'duty'
  | 'duration';

export type ScopeSpeedUnitOverride = 'auto' | 'rpm' | 'krpm' | 'rad_s' | 'elec_hz';

export type ScopeFieldSourceMode =
  | 'stat_entire'
  | 'stat_view'
  | 'stat_cursors'
  | 'cursor_x1'
  | 'cursor_x2'
  | 'cursor_dv'
  | 'cursor_dt'
  | 'cursor_y1'
  | 'cursor_y2'
  | 'cursor_dy';

export type ScopeQuickToolAction =
  | 'measure'
  | 'math'
  | 'cursor_x'
  | 'cursor_y'
  | 'cursor_xy'
  | 'cursor_track';

export const SCOPE_QUICK_METRICS = ['average', 'max', 'min', 'absAverage'] as const;

export const SCOPE_RANGE_MODES = ['stat_entire', 'stat_view', 'stat_cursors'] as const;
const SCOPE_Y_MODES = ['cursor_y1', 'cursor_y2', 'cursor_dy'] as const;

export function scopeReadoutModes(kind: ScopeReadTargetKind): readonly ScopeFieldSourceMode[] {
  return kind === 'duration'
    ? [...SCOPE_RANGE_MODES, 'cursor_dt']
    : [...SCOPE_RANGE_MODES, ...SCOPE_Y_MODES];
}

export function initialScopeReadMode(tab: TabState | null, kind: ScopeReadTargetKind, gate?: string): ScopeFieldSourceMode {
  if (kind === 'duration' && tab && hasActiveXCursorWindow(tab)) return 'cursor_dt';
  if (gate === 'entire') return 'stat_entire';
  if (gate === 'view') return 'stat_view';
  if (gate === 'cursors') return 'stat_cursors';
  return tab && hasActiveXCursorWindow(tab) ? 'stat_cursors' : 'stat_entire';
}

export const SCOPE_STAT_SHORT: Record<ScopeStatMetric, string> = {
  average: '均值',
  max: '最大',
  min: '最小',
  absAverage: '均值 |x|',
  rms: 'RMS',
  vpp: '峰峰值',
  frequency: '频率',
  dutyCycle: '占空比',
  maxDutyCycle: '最大占空比',
  minDutyCycle: '最小占空比',
};

export function scopeReadoutRangeLabel(mode: ScopeFieldSourceMode, kind?: ScopeReadTargetKind): string {
  if (mode === 'stat_entire') return '整段';
  if (mode === 'stat_view') return '视口';
  if (mode === 'stat_cursors') return kind === 'duration' ? 'X1–X2' : '光标区间';
  if (mode === 'cursor_dt') return 'Δt';
  return SCOPE_SOURCE_MODE_LABELS[mode].split(' ')[0];
}

export function isScopeYReadMode(mode: ScopeFieldSourceMode): boolean {
  return mode === 'cursor_y1' || mode === 'cursor_y2' || mode === 'cursor_dy';
}

export function scopeChannelLabel(ch: WaveformChannel): string {
  const unit = ch.unit?.trim();
  return unit && !ch.name.toLowerCase().endsWith(`(${unit.toLowerCase()})`) &&
    !ch.name.toLowerCase().endsWith(`[${unit.toLowerCase()}]`) ? `${ch.name} (${unit})` : ch.name;
}

export function scopeBindingLabel(binding: ScopeFieldBinding): string {
  const { sourceMode, statMetric } = binding.query;
  const range = scopeReadoutRangeLabel(sourceMode, binding.target.kind);
  return sourceMode.startsWith('stat_')
    ? `${binding.capturedChannelName} · ${SCOPE_STAT_SHORT[statMetric ?? 'average']} · ${range}`
    : `${binding.capturedChannelName} · ${range}`;
}

export const SCOPE_SOURCE_MODE_LABELS: Record<ScopeFieldSourceMode, string> = {
  stat_entire: '整段统计',
  stat_view: '视口统计',
  stat_cursors: 'X1–X2 区间统计',
  cursor_x1: 'X1 单点值',
  cursor_x2: 'X2 单点值',
  cursor_dv: 'ΔV (X2−X1)',
  cursor_dt: 'ΔT (|X2−X1|)',
  cursor_y1: 'Y1 光标',
  cursor_y2: 'Y2 光标',
  cursor_dy: 'ΔY (|Y2−Y1|)',
};

export interface ScopeChannelQuickStats {
  valid: boolean;
  channelId: string;
  channelName: string;
  unit: string;
  gate: MeasurementGate;
  timeStart: number;
  timeEnd: number;
  sampleCount: number;
  max: number | null;
  min: number | null;
  average: number | null;
  absAverage: number | null;
  rms: number | null;
  vpp: number | null;
  frequency: number | null;
  dutyCycle: number | null;
  maxDutyCycle: number | null;
  minDutyCycle: number | null;
  error?: string;
}

export interface ScopeUnitConversionResult {
  valid: boolean;
  value: number | null;
  sourceUnit: string;
  targetUnit: string;
  scaleFactor: number;
  note?: string;
  error?: string;
}

export interface ScopeFieldTargetSpec {
  kind: ScopeReadTargetKind;
  targetUnit?: string;
  polePairs?: number;
  precision?: number;
}

export interface ScopeFieldQuery {
  sourceMode: ScopeFieldSourceMode;
  channelId: string;
  statMetric?: ScopeStatMetric;
  speedUnitOverride?: ScopeSpeedUnitOverride;
}

export interface ScopeFieldReadResult {
  timeRange?: readonly [number, number];
  valid: boolean;
  value: number | null;
  rawValue: number | null;
  sourceUnit: string;
  targetUnit: string;
  rawText: string;
  summary: string;
  signature: string;
  tabId: string;
  channelId: string;
  channelName: string;
  couplingNote?: string;
  note?: string;
  error?: string;
}

export interface ScopeFieldBinding {
  fieldId: string;
  groupId?: string;
  capturedTimeRange?: readonly [number, number];
  query: ScopeFieldQuery;
  target: ScopeFieldTargetSpec;
  capturedValue: number;
  capturedRawText: string;
  capturedSourceSummary: string;
  capturedSignature: string;
  capturedTabId: string;
  capturedChannelName: string;
}

export interface ScopeBindingEvaluation {
  state: 'synced' | 'stale' | 'invalid';
  currentResult: ScopeFieldReadResult;
  valueChanged: boolean;
  signatureChanged: boolean;
  tooltip: string;
  shortReason: string;
}

export function getDefaultTargetUnit(kind: ScopeReadTargetKind): string {
  switch (kind) {
    case 'voltage':
      return 'V';
    case 'current':
      return 'A';
    case 'speed':
      return 'RPM';
    case 'temperature':
      return '°C';
    case 'power':
      return 'W';
    case 'frequency':
      return 'Hz';
    case 'duty':
      return '%';
    case 'duration':
      return 's';
  }
}

/**
 * Checks whether a tab currently has usable X1/X2 cursors for 'cursors' gate reads.
 */
export function hasActiveXCursorWindow(tab: TabState): boolean {
  const mode = resolveCursorMode(tab);
  const xCursorEnabled = mode === 'x' || mode === 'xy' || mode === 'track';
  if (!xCursorEnabled) return false;
  const x1 = tab.cursors.x1;
  const x2 = tab.cursors.x2;
  return x1 !== null && x2 !== null && Number.isFinite(x1) && Number.isFinite(x2) && Math.abs(x2 - x1) > 0;
}

export function hasActiveXCursorPoint(tab: TabState, which: 'x1' | 'x2'): boolean {
  const mode = resolveCursorMode(tab);
  const xCursorEnabled = mode === 'x' || mode === 'xy' || mode === 'track';
  if (!xCursorEnabled) return false;
  const coord = which === 'x1' ? tab.cursors.x1 : tab.cursors.x2;
  return coord !== null && Number.isFinite(coord);
}

export function hasActiveYCursor(tab: TabState): boolean {
  const mode = resolveCursorMode(tab);
  if (mode !== 'y' && mode !== 'xy') return false;
  const y1 = tab.cursors.y1;
  const y2 = tab.cursors.y2;
  return (y1 !== null && Number.isFinite(y1)) || (y2 !== null && Number.isFinite(y2));
}

export function getYCursorReferenceChannel(tab: TabState | null | undefined): WaveformChannel | null {
  if (!tab) return null;
  const id = tab.cursors.trackingChannel || tab.activeChannelId || tab.drawOrder[0];
  return (id && tab.channels[id]) || tab.channels[tab.drawOrder[0]] || null;
}

export function selectableScopeChannels(channels: WaveformChannel[], kind: ScopeReadTargetKind): WaveformChannel[] {
  if (kind !== 'voltage' && kind !== 'current') return channels;
  return channels.filter(ch => convertScopeStatToTargetUnit(1, ch.unit, kind).valid);
}

export function guessScopeChannelForKind(
  channels: WaveformChannel[],
  kind: ScopeReadTargetKind
): string {
  channels = selectableScopeChannels(channels, kind);
  if (channels.length === 0) return '';
  if (kind === 'voltage') {
    const byName = channels.find((c) => /v_?bus|vbus|v_?meas|v_?dc|vdc|v_?bat|v_?ds|vds|volt/i.test(c.name));
    if (byName) return byName.id;
    return channels[0].id;
  }
  if (kind === 'current') {
    const byName = channels.find((c) => /i_?bus|ibus|i_?dc|idc|i_?bat|i_?in|i_?ds|ids|i_?ph|i_?q|curr/i.test(c.name));
    if (byName) return byName.id;
    return channels[0].id;
  }
  if (kind === 'speed') {
    const byName = channels.find((c) => /rpm|speed|omega|vel|转速|freq/i.test(c.name));
    if (byName) return byName.id;
    const byUnit = channels.find((c) => /^(rpm|krpm|rad\/s|hz|khz)$/i.test((c.unit || '').trim()));
    return byUnit?.id || '';
  }
  if (kind === 'temperature') {
    const byName = channels.find((c) => /temp|t_?amb|t_?j|t_?c|t_?coil|ntc|温度|结温|壳温/i.test(c.name));
    if (byName) return byName.id;
    const byUnit = channels.find((c) => /^(°c|℃|c|degc|k)$/i.test((c.unit || '').trim()));
    return byUnit?.id || '';
  }
  if (kind === 'power') {
    const byName = channels.find((c) => /pwr|power|p_?loss|p_?bus|功率|损耗/i.test(c.name));
    if (byName) return byName.id;
    const byUnit = channels.find((c) => /^(w|mw|kw|µw|uw)$/i.test((c.unit || '').trim()));
    return byUnit?.id || '';
  }
  if (kind === 'frequency') {
    const byName = channels.find((c) => /freq|f_?sw|pwm|gate|vgs|hz|频率/i.test(c.name));
    if (byName) return byName.id;
    const byUnit = channels.find((c) => /^(hz|khz|mhz|ghz)$/i.test((c.unit || '').trim()));
    return byUnit?.id || channels[0]?.id || '';
  }
  if (kind === 'duty') {
    const byName = channels.find((c) => /duty|pwm|gate|vgs|占空比/i.test(c.name));
    if (byName) return byName.id;
    const byUnit = channels.find((c) => /^(%|pct|percent)$/i.test((c.unit || '').trim()));
    return byUnit?.id || channels[0]?.id || '';
  }
  // duration
  return channels[0]?.id || '';
}

/**
 * Computes Max / Min / Mean (signed, time-weighted) / Abs Mean / RMS / Vpp
 * using the exact same Measure engine (`computeMeasurements`) used by the Scope Measure modal.
 */
export function computeScopeChannelQuickStats(
  tab: TabState | null | undefined,
  channelId: string,
  gate: MeasurementGate = 'entire'
): ScopeChannelQuickStats {
  const empty = (error: string, ch?: WaveformChannel): ScopeChannelQuickStats => ({
    valid: false,
    channelId,
    channelName: ch?.name || channelId,
    unit: ch?.unit ?? '',
    gate,
    timeStart: 0,
    timeEnd: 0,
    sampleCount: 0,
    max: null,
    min: null,
    average: null,
    absAverage: null,
    rms: null,
    vpp: null,
    frequency: null,
    dutyCycle: null,
    maxDutyCycle: null,
    minDutyCycle: null,
    error,
  });

  if (!tab) return empty('示波器尚无已加载波形。');
  const ch = tab.channels[channelId];
  if (!ch) return empty('未找到所选波形通道。');
  if (!ch.t || ch.t.length < 2) return empty('所选通道数据点不足（< 2 点）。', ch);

  if (gate === 'cursors') {
    if (!hasActiveXCursorWindow(tab)) {
      return empty('请先在画布上设定光标区间。', ch);
    }
  }

  let viewTimeBounds: { tStart: number; tEnd: number } | undefined;
  if (gate === 'view') {
    const bounds = getTimeBoundsForView(tab, ch);
    viewTimeBounds = { tStart: bounds.tStart, tEnd: bounds.tEnd };
  }

  const res = computeMeasurements(
    ch,
    gate,
    { startIndex: Math.max(0, tab.view.startIndex), endIndex: Math.min(ch.t.length - 1, tab.view.endIndex) },
    tab.cursors,
    viewTimeBounds
  );

  if (!res.valid || res.sampleCount < 2) {
    let reason = res.statusMessage || '当前区间无有效数据。';
    if (res.status === 'NO_OVERLAP') {
      reason = gate === 'cursors' ? '光标区间与通道无重叠。' : '当前视窗与该通道时间轴无重叠。';
    } else if (res.status === 'INSUFFICIENT_DATA') {
      reason = '选定时间区间内有效采样点不足（< 2 点）。';
    }
    return empty(reason, ch);
  }

  return {
    valid: true,
    channelId: ch.id,
    channelName: ch.name,
    unit: ch.unit ?? '',
    gate,
    timeStart: res.timeStart,
    timeEnd: res.timeEnd,
    sampleCount: res.sampleCount,
    max: res.max,
    min: res.min,
    average: res.average,
    absAverage: res.absAverage,
    rms: res.rms,
    vpp: res.vpp,
    frequency: res.frequency,
    dutyCycle: res.dutyCycle,
    maxDutyCycle: res.maxDutyCycle,
    minDutyCycle: res.minDutyCycle,
  };
}

export function pickScopeStatValue(stats: ScopeChannelQuickStats, metric: ScopeStatMetric): number | null {
  if (!stats.valid) return null;
  switch (metric) {
    case 'max':
      return stats.max;
    case 'min':
      return stats.min;
    case 'average':
      return stats.average;
    case 'absAverage':
      return stats.absAverage;
    case 'rms':
      return stats.rms;
    case 'vpp':
      return stats.vpp;
    case 'frequency':
      return stats.frequency;
    case 'dutyCycle':
      return stats.dutyCycle;
    case 'maxDutyCycle':
      return stats.maxDutyCycle;
    case 'minDutyCycle':
      return stats.minDutyCycle;
    default:
      return null;
  }
}

function normalizeUnitToken(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/μ/g, 'µ')
    .replace(/℃/g, '°C')
    .replace(/\s+/g, '');
}

function scaleLinearSiUnit(
  value: number,
  sourceToken: string,
  targetUnit: string,
  scaleMap: Record<string, number>,
  kindLabel: string
): ScopeUnitConversionResult {
  const srcLower = sourceToken.toLowerCase();
  const tgtToken = normalizeUnitToken(targetUnit);
  const tgtLower = tgtToken.toLowerCase();
  const tgtFactor = scaleMap[tgtLower] ?? 1;

  if (sourceToken === '') {
    return {
      valid: true,
      value,
      sourceUnit: tgtToken,
      targetUnit: tgtToken,
      scaleFactor: 1,
      note: `原通道未标单位，按 ${tgtToken} 读取`,
    };
  }

  const srcFactor = scaleMap[srcLower];
  if (srcFactor === undefined) {
    return {
      valid: false,
      value: null,
      sourceUnit: sourceToken,
      targetUnit: tgtToken,
      scaleFactor: 1,
      error: `通道单位「${sourceToken}」与${kindLabel} (${tgtToken}) 不兼容，请检查通道或修改导入单位。`,
    };
  }

  const ratio = srcFactor / tgtFactor;
  return {
    valid: true,
    value: value * ratio,
    sourceUnit: sourceToken,
    targetUnit: tgtToken,
    scaleFactor: ratio,
    note: Math.abs(ratio - 1) > 1e-12 ? `已由 ${sourceToken} 换算为 ${tgtToken}` : undefined,
  };
}

/**
 * Converts a Scope channel statistic or cursor reading into the physical target unit expected by FOC Dyno / MOS Thermal inputs.
 * Rejects clearly incompatible units with a clear diagnostic error.
 */
export function convertScopeStatToTargetUnit(
  value: number | null,
  rawUnit: string,
  targetKind: ScopeReadTargetKind,
  options?: {
    targetUnit?: string;
    speedUnitOverride?: ScopeSpeedUnitOverride;
    polePairs?: number;
  }
): ScopeUnitConversionResult {
  const token = normalizeUnitToken(rawUnit);
  const lower = token.toLowerCase();
  const targetUnit = normalizeUnitToken(options?.targetUnit || getDefaultTargetUnit(targetKind));

  if (value === null || !Number.isFinite(value)) {
    return {
      valid: false,
      value: null,
      sourceUnit: token,
      targetUnit,
      scaleFactor: 1,
      error: '统计值为空或非有限数值。',
    };
  }

  if (targetKind === 'voltage') {
    const map: Record<string, number> = {
      uv: 1e-6,
      'µv': 1e-6,
      mv: 1e-3,
      v: 1,
      volt: 1,
      volts: 1,
      vdc: 1,
      kv: 1e3,
    };
    return scaleLinearSiUnit(value, token, targetUnit || 'V', map, '电压');
  }

  if (targetKind === 'current') {
    const map: Record<string, number> = {
      ua: 1e-6,
      'µa': 1e-6,
      ma: 1e-3,
      a: 1,
      amp: 1,
      amps: 1,
      adc: 1,
      ka: 1e3,
    };
    return scaleLinearSiUnit(value, token, targetUnit || 'A', map, '电流');
  }

  if (targetKind === 'power') {
    const map: Record<string, number> = {
      uw: 1e-6,
      'µw': 1e-6,
      mw: 1e-3,
      w: 1,
      watt: 1,
      watts: 1,
      kw: 1e3,
    };
    return scaleLinearSiUnit(value, token, targetUnit || 'W', map, '功率');
  }

  if (targetKind === 'frequency') {
    const map: Record<string, number> = {
      hz: 1,
      khz: 1e3,
      mhz: 1e6,
      ghz: 1e9,
    };
    return scaleLinearSiUnit(value, token, targetUnit || 'Hz', map, '频率');
  }

  if (targetKind === 'duty') {
    if (token === '' || lower === '%' || lower === 'pct' || lower === 'percent') {
      return {
        valid: true,
        value,
        sourceUnit: token || '%',
        targetUnit: '%',
        scaleFactor: 1,
        note: token === '' ? '原通道未标单位，按 % 读取' : undefined,
      };
    }
    if (lower === 'pu' || lower === 'ratio' || lower === 'norm') {
      return {
        valid: true,
        value: value * 100,
        sourceUnit: token,
        targetUnit: '%',
        scaleFactor: 100,
        note: `已由 ${token} 换算为 %`,
      };
    }
    return {
      valid: false,
      value: null,
      sourceUnit: token,
      targetUnit: '%',
      scaleFactor: 1,
      error: `通道单位「${token}」与占空比 (%) 不兼容，请选用「占空比」统计项或修改通道单位。`,
    };
  }

  if (targetKind === 'duration') {
    const map: Record<string, number> = {
      ps: 1e-12,
      ns: 1e-9,
      us: 1e-6,
      'µs': 1e-6,
      ms: 1e-3,
      s: 1,
      sec: 1,
    };
    return scaleLinearSiUnit(value, token, targetUnit || 's', map, '时间');
  }

  if (targetKind === 'temperature') {
    if (token === '' || lower === '°c' || lower === 'c' || lower === 'degc' || lower === 'celsius') {
      return {
        valid: true,
        value,
        sourceUnit: token || '°C',
        targetUnit: '°C',
        scaleFactor: 1,
        note: token === '' ? '原通道未标单位，按 °C 读取' : undefined,
      };
    }
    if (lower === 'k' || lower === 'kelvin') {
      return {
        valid: true,
        value: value - 273.15,
        sourceUnit: token,
        targetUnit: '°C',
        scaleFactor: 1,
        note: '已由 K 换算为 °C (T − 273.15)',
      };
    }
    return {
      valid: false,
      value: null,
      sourceUnit: token,
      targetUnit: '°C',
      scaleFactor: 1,
      error: `通道单位「${token}」与温度 (°C) 不兼容，请检查通道或修改导入单位。`,
    };
  }

  // targetKind === 'speed'
  const override = options?.speedUnitOverride ?? 'auto';
  const polePairs = Math.max(1, Number(options?.polePairs) || 1);

  if (override === 'rpm') {
    return { valid: true, value, sourceUnit: token || 'RPM', targetUnit: 'RPM', scaleFactor: 1, note: '按手动指定 RPM 读取' };
  }
  if (override === 'krpm') {
    return { valid: true, value: value * 1e3, sourceUnit: token || 'kRPM', targetUnit: 'RPM', scaleFactor: 1e3, note: '已由 kRPM 换算为 RPM' };
  }
  if (override === 'rad_s') {
    const f = 60 / (2 * Math.PI);
    return { valid: true, value: value * f, sourceUnit: token || 'rad/s', targetUnit: 'RPM', scaleFactor: f, note: '已由机械角速度 rad/s 换算为 RPM' };
  }
  if (override === 'elec_hz') {
    const f = 60 / polePairs;
    return {
      valid: true,
      value: value * f,
      sourceUnit: token || 'Hz',
      targetUnit: 'RPM',
      scaleFactor: f,
      note: `已按极对数 p=${polePairs} 由电频率 Hz 换算为 RPM`,
    };
  }

  // Auto speed unit detection
  if (token === '' || lower === 'rpm' || lower === 'r/min' || lower === 'rev/min') {
    return {
      valid: true,
      value,
      sourceUnit: token || 'RPM',
      targetUnit: 'RPM',
      scaleFactor: 1,
      note: token === '' ? '原通道未标单位，按 RPM 读取' : undefined,
    };
  }
  if (lower === 'krpm') {
    return { valid: true, value: value * 1e3, sourceUnit: token, targetUnit: 'RPM', scaleFactor: 1e3, note: '已由 kRPM 换算为 RPM' };
  }
  if (lower === 'rad/s' || lower === 'rads' || lower === 'rad_s' || lower === 'rad/sec') {
    const f = 60 / (2 * Math.PI);
    return { valid: true, value: value * f, sourceUnit: token, targetUnit: 'RPM', scaleFactor: f, note: '已由 rad/s 换算为 RPM' };
  }
  if (lower === 'hz') {
    const f = 60 / polePairs;
    return {
      valid: true,
      value: value * f,
      sourceUnit: token,
      targetUnit: 'RPM',
      scaleFactor: f,
      note: `已按极对数 p=${polePairs} 由 Hz 换算为 RPM`,
    };
  }
  if (lower === 'khz') {
    const f = (60 * 1e3) / polePairs;
    return {
      valid: true,
      value: value * f,
      sourceUnit: token,
      targetUnit: 'RPM',
      scaleFactor: f,
      note: `已按极对数 p=${polePairs} 由 kHz 换算为 RPM`,
    };
  }

  return {
    valid: false,
    value: null,
    sourceUnit: token,
    targetUnit: 'RPM',
    scaleFactor: 1,
    error: `通道单位「${token}」无法自动换算为转速 (RPM)，请更换通道或手动指定转速单位。`,
  };
}

export function formatQuickStatValue(val: number | null, unit: string): string {
  if (val === null || !Number.isFinite(val)) return 'N/A';
  return formatEng(val, unit || '', 3);
}

export function formatTimeRangeSummary(tStart: number, tEnd: number): string {
  return `${formatEng(tStart, 's', 3)} ~ ${formatEng(tEnd, 's', 3)}`;
}

export function formatQuickMeasHoverTooltip(params: {
  metric: ScopeStatMetric;
  rawValue: number | null;
  unit: string;
  channelName: string;
  gateLabel: string;
  convertedText?: string;
  actionHint?: string;
}): string {
  const metricLabel = SCOPE_STAT_SHORT[params.metric];
  const valStr = formatQuickStatValue(params.rawValue, params.unit);
  const convSuffix = params.convertedText ? ` (${params.convertedText})` : '';
  const hint = params.actionHint ? `；${params.actionHint}` : '';
  return `已选：${metricLabel} = ${valStr}${convSuffix}（${params.channelName} · ${params.gateLabel}${hint}）`;
}

function formatSignatureNum(v: number): string {
  if (!Number.isFinite(v)) return 'NaN';
  if (Math.abs(v) < 1e-15) return '0';
  return Number(v.toPrecision(9)).toString();
}

function roundForTarget(value: number, target: ScopeFieldTargetSpec): number {
  const prec =
    typeof target.precision === 'number' && Number.isFinite(target.precision)
      ? Math.max(0, Math.min(8, Math.round(target.precision)))
      : target.kind === 'speed' || target.kind === 'temperature' || target.kind === 'duty'
      ? 2
      : 4;
  return Number(value.toFixed(prec));
}

function formatTargetDisplay(value: number, targetUnit: string, precision?: number): string {
  const prec = typeof precision === 'number' ? Math.max(0, Math.min(6, precision)) : 4;
  const trimmed = Number(value.toFixed(prec)).toString();
  return targetUnit ? `${trimmed} ${targetUnit}` : trimmed;
}

function buildCouplingNote(ch: WaveformChannel | null | undefined): string | undefined {
  if (!ch) return undefined;
  const flags: string[] = [];
  if (ch.coupling === 'AC') flags.push('AC耦合');
  if (ch.inverted) flags.push('反相');
  return flags.length > 0 ? `[${flags.join('·')}]` : undefined;
}

function isTimeWithinChannel(ch: WaveformChannel, t: number): boolean {
  if (!ch.t || ch.t.length === 0) return false;
  const t0 = ch.t[0];
  const t1 = ch.t[ch.t.length - 1];
  const span = Math.max(Math.abs(t1 - t0), 1e-12);
  const tol = span * 1e-9 + 1e-12;
  return t >= t0 - tol && t <= t1 + tol;
}

/**
 * Unified Scope parameter readout function shared by FOC Dyno Lab and MOS Thermal Workbench.
 * Supports:
 * - Measure stats (`stat_entire`, `stat_view`, `stat_cursors`) with Mean / |Mean| / RMS / Max / Min / Vpp
 * - X cursor point & delta readouts (`cursor_x1`, `cursor_x2`, `cursor_dv`, `cursor_dt`)
 * - Y cursor & delta readouts (`cursor_y1`, `cursor_y2`, `cursor_dy`)
 */
export function readScopeFieldValue(
  tab: TabState | null | undefined,
  query: ScopeFieldQuery,
  target: ScopeFieldTargetSpec
): ScopeFieldReadResult {
  return readScopeFieldValueWithStats(tab, query, target);
}

export function shareScopeReadRange(ranges: readonly (readonly [number, number] | undefined)[]): boolean {
  const first = ranges[0];
  if (ranges.length < 2) return true;
  if (!first) return false;
  return ranges.every(range => range && range.every((time, index) => {
    const t0 = first[index];
    return Math.abs(time - t0) <= Number.EPSILON * 8 * Math.max(Math.abs(time), Math.abs(t0), Number.MIN_VALUE);
  }));
}

export function readScopeFieldChoices(
  tab: TabState | null,
  query: ScopeFieldQuery,
  target: ScopeFieldTargetSpec
): { query: ScopeFieldQuery; result: ScopeFieldReadResult }[] {
  const isStat = query.sourceMode.startsWith('stat_');
  const gate = query.sourceMode === 'stat_cursors' ? 'cursors' : query.sourceMode === 'stat_view' ? 'view' : 'entire';
  const stats = isStat && tab && query.channelId ? computeScopeChannelQuickStats(tab, query.channelId, gate) : undefined;
  const statMetrics: readonly ScopeStatMetric[] =
    target.kind === 'frequency'
      ? ['frequency', 'average', 'max', 'min', 'rms', 'vpp']
      : target.kind === 'duty'
      ? ['dutyCycle', 'maxDutyCycle', 'minDutyCycle', 'average', 'max', 'min']
      : [...SCOPE_QUICK_METRICS, 'rms', 'vpp'];
  const queries = isStat
    ? statMetrics.map(statMetric => ({ ...query, statMetric }))
    : [query];
  return queries.map(query => ({ query, result: readScopeFieldValueWithStats(tab, query, target, stats) }));
}

function readScopeFieldValueWithStats(
  tab: TabState | null | undefined,
  query: ScopeFieldQuery,
  target: ScopeFieldTargetSpec,
  preparedStats?: ScopeChannelQuickStats
): ScopeFieldReadResult {
  const targetUnit = target.targetUnit || getDefaultTargetUnit(target.kind);
  const fail = (error: string, ch?: WaveformChannel | null): ScopeFieldReadResult => ({
    valid: false,
    value: null,
    rawValue: null,
    sourceUnit: ch?.unit ?? '',
    targetUnit,
    rawText: 'N/A',
    summary: ch ? `${ch.name} · ${SCOPE_SOURCE_MODE_LABELS[query.sourceMode]}` : SCOPE_SOURCE_MODE_LABELS[query.sourceMode],
    signature: `invalid:${tab?.id || ''}:${query.sourceMode}:${query.channelId}`,
    tabId: tab?.id || '',
    channelId: ch?.id || query.channelId,
    channelName: ch?.name || query.channelId || '',
    couplingNote: buildCouplingNote(ch),
    error,
  });

  if (!tab || tab.drawOrder.length === 0) {
    return fail('示波器尚无已加载波形，请先导入 CSV / Excel / LTspice / WFM 文件。');
  }

  const mode = query.sourceMode;

  // 1. X cursor ΔT = |X2 - X1| (time delta, channel-independent)
  if (mode === 'cursor_dt') {
    if (!hasActiveXCursorWindow(tab)) {
      return fail('请先在示波器开启 X / X+Y / 追踪游标并确保 X1 与 X2 不重合。');
    }
    const x1 = tab.cursors.x1!;
    const x2 = tab.cursors.x2!;
    const dt = Math.abs(x2 - x1);
    const conv = convertScopeStatToTargetUnit(dt, 's', target.kind, {
      targetUnit,
      polePairs: target.polePairs,
      speedUnitOverride: query.speedUnitOverride,
    });
    if (!conv.valid || conv.value === null) {
      return fail(conv.error || '无法换算 ΔT 单位。');
    }
    const val = roundForTarget(conv.value, target);
    const rangeStr = formatTimeRangeSummary(Math.min(x1, x2), Math.max(x1, x2));
    return {
      valid: true,
      value: val,
      rawValue: dt,
      sourceUnit: 's',
      targetUnit: conv.targetUnit,
      rawText: formatEng(dt, 's', 3),
      summary: `ΔT (${rangeStr})`,
      signature: `${tab.id}|cursor_dt|${formatSignatureNum(x1)}|${formatSignatureNum(x2)}`,
      tabId: tab.id,
      channelId: '',
      channelName: 'X1–X2 游标',
      note: conv.note,
    };
  }

  // 2. Y cursor readouts (Y1 / Y2 / ΔY)
  if (mode === 'cursor_y1' || mode === 'cursor_y2' || mode === 'cursor_dy') {
    const cursorMode = resolveCursorMode(tab);
    if (cursorMode !== 'y' && cursorMode !== 'xy') {
      return fail('请先开启 Y 光标。');
    }
    const refCh = getYCursorReferenceChannel(tab);
    if (query.channelId && query.channelId !== refCh?.id) return fail('Y 光标当前绑定到其他通道。', refCh);
    const srcUnit = refCh?.unit ?? '';
    const y1 = tab.cursors.y1;
    const y2 = tab.cursors.y2;

    let rawVal: number | null = null;
    let label = '';
    let sigCoords = '';

    if (mode === 'cursor_y1') {
      if (y1 === null || !Number.isFinite(y1)) return fail('Y1 游标尚未就绪。', refCh);
      rawVal = y1;
      label = `Y1=${formatQuickStatValue(y1, srcUnit)}`;
      sigCoords = formatSignatureNum(y1);
    } else if (mode === 'cursor_y2') {
      if (y2 === null || !Number.isFinite(y2)) return fail('Y2 游标尚未就绪。', refCh);
      rawVal = y2;
      label = `Y2=${formatQuickStatValue(y2, srcUnit)}`;
      sigCoords = formatSignatureNum(y2);
    } else {
      if (y1 === null || y2 === null || !Number.isFinite(y1) || !Number.isFinite(y2)) {
        return fail('Y1 或 Y2 游标尚未就绪。', refCh);
      }
      rawVal = Math.abs(y2 - y1);
      label = `ΔY=|Y2−Y1| (${formatQuickStatValue(y1, srcUnit)} ~ ${formatQuickStatValue(y2, srcUnit)})`;
      sigCoords = `${formatSignatureNum(y1)}|${formatSignatureNum(y2)}`;
    }

    const conv = convertScopeStatToTargetUnit(rawVal, srcUnit, target.kind, {
      targetUnit,
      polePairs: target.polePairs,
      speedUnitOverride: query.speedUnitOverride,
    });
    if (!conv.valid || conv.value === null) {
      return fail(conv.error || 'Y 游标单位与目标参数不兼容。', refCh);
    }
    const val = roundForTarget(conv.value, target);
    const refName = refCh?.name || 'Y 游标';
    return {
      valid: true,
      value: val,
      rawValue: rawVal,
      sourceUnit: srcUnit,
      targetUnit: conv.targetUnit,
      rawText: formatQuickStatValue(rawVal, srcUnit),
      summary: `${refName} · ${label}`,
      signature: `${tab.id}|${mode}|${refCh?.id || ''}|${sigCoords}`,
      tabId: tab.id,
      channelId: refCh?.id || '',
      channelName: refName,
      couplingNote: buildCouplingNote(refCh),
      note: conv.note,
    };
  }

  // Channel-backed modes below require a valid channel
  const ch = tab.channels[query.channelId];
  if (!ch) {
    return fail('未找到所选波形通道，请重新选择通道。');
  }

  // 3. X cursor single-point & ΔV readouts (ch(X1), ch(X2), ch(X2) - ch(X1))
  if (mode === 'cursor_x1' || mode === 'cursor_x2' || mode === 'cursor_dv') {
    const cursorMode = resolveCursorMode(tab);
    if (cursorMode !== 'x' && cursorMode !== 'xy' && cursorMode !== 'track') {
      return fail('示波器尚未启用 X / X+Y / 追踪游标，请先开启 X 光标。', ch);
    }

    let rawVal: number | null = null;
    let summary = '';
    let sigCoords = '';

    if (mode === 'cursor_x1' || mode === 'cursor_x2') {
      const xCoord = mode === 'cursor_x1' ? tab.cursors.x1 : tab.cursors.x2;
      const tag = mode === 'cursor_x1' ? 'X1' : 'X2';
      if (xCoord === null || !Number.isFinite(xCoord)) {
        return fail(`${tag} 光标尚未设置。`, ch);
      }
      if (!isTimeWithinChannel(ch, xCoord)) {
        return fail(`${tag}=${formatEng(xCoord, 's', 3)} 超出通道「${ch.name}」时间范围。`, ch);
      }
      rawVal = sampleChannelValueAtTime(ch, xCoord);
      if (rawVal === null || !Number.isFinite(rawVal)) {
        return fail(`通道「${ch.name}」在 ${tag} 处无有效采样值。`, ch);
      }
      summary = `${ch.name} · ${tag}=${formatEng(xCoord, 's', 3)}`;
      sigCoords = formatSignatureNum(xCoord);
    } else {
      const x1 = tab.cursors.x1;
      const x2 = tab.cursors.x2;
      if (x1 === null || x2 === null || !Number.isFinite(x1) || !Number.isFinite(x2)) {
        return fail('X1 或 X2 光标尚未设置。', ch);
      }
      if (!isTimeWithinChannel(ch, x1) || !isTimeWithinChannel(ch, x2)) {
        return fail(`X1/X2 光标超出通道「${ch.name}」时间范围。`, ch);
      }
      const v1 = sampleChannelValueAtTime(ch, x1);
      const v2 = sampleChannelValueAtTime(ch, x2);
      if (v1 === null || v2 === null || !Number.isFinite(v1) || !Number.isFinite(v2)) {
        return fail(`通道「${ch.name}」在 X1 或 X2 处无有效采样值。`, ch);
      }
      rawVal = v2 - v1;
      summary = `${ch.name} · ΔV (${formatEng(x1, 's', 3)} → ${formatEng(x2, 's', 3)})`;
      sigCoords = `${formatSignatureNum(x1)}|${formatSignatureNum(x2)}`;
    }

    const conv = convertScopeStatToTargetUnit(rawVal, ch.unit ?? '', target.kind, {
      targetUnit,
      polePairs: target.polePairs,
      speedUnitOverride: query.speedUnitOverride,
    });
    if (!conv.valid || conv.value === null) {
      return fail(conv.error || '通道单位与目标参数不兼容。', ch);
    }
    const val = roundForTarget(conv.value, target);
    return {
      valid: true,
      value: val,
      rawValue: rawVal,
      sourceUnit: ch.unit ?? '',
      targetUnit: conv.targetUnit,
      rawText: formatQuickStatValue(rawVal, ch.unit ?? ''),
      summary,
      signature: `${tab.id}|${mode}|${ch.id}|${ch.coupling}|${ch.inverted ? 1 : 0}|${sigCoords}`,
      tabId: tab.id,
      channelId: ch.id,
      channelName: ch.name,
      couplingNote: buildCouplingNote(ch),
      note: conv.note,
    };
  }

  // 4. Measure statistics (`stat_entire`, `stat_view`, `stat_cursors`)
  const gate: MeasurementGate =
    mode === 'stat_cursors' ? 'cursors' : mode === 'stat_view' ? 'view' : 'entire';
  const metric: ScopeStatMetric = query.statMetric || 'average';
  const stats = preparedStats ?? computeScopeChannelQuickStats(tab, ch.id, gate);
  if (!stats.valid) {
    return fail(stats.error || '当前区间无有效统计数据。', ch);
  }
  const rawVal = pickScopeStatValue(stats, metric);
  const isFrequencyMetric = metric === 'frequency';
  const isDutyMetric = metric === 'dutyCycle' || metric === 'maxDutyCycle' || metric === 'minDutyCycle';
  if (rawVal === null || !Number.isFinite(rawVal)) {
    if (isFrequencyMetric) {
      return fail('当前区间未检测到完整周期，无法计算波形频率。', ch);
    }
    if (isDutyMetric) {
      return fail('当前区间未检测到有效脉冲周期，无法计算占空比。', ch);
    }
  }
  const metricSourceUnit = isFrequencyMetric ? 'Hz' : isDutyMetric ? '%' : stats.unit;
  const conv = convertScopeStatToTargetUnit(rawVal, metricSourceUnit, target.kind, {
    targetUnit,
    polePairs: target.polePairs,
    speedUnitOverride: query.speedUnitOverride,
  });
  if (!conv.valid || conv.value === null) {
    return fail(conv.error || '通道单位与目标参数不兼容。', ch);
  }
  const val = roundForTarget(conv.value, target);
  const rangeStr = formatTimeRangeSummary(stats.timeStart, stats.timeEnd);
  const gateShort = scopeReadoutRangeLabel(mode, target.kind);
  return {
    valid: true,
    value: val,
    rawValue: rawVal,
    sourceUnit: metricSourceUnit,
    targetUnit: conv.targetUnit,
    rawText: formatQuickStatValue(rawVal, metricSourceUnit),
    summary: `${ch.name} · ${SCOPE_STAT_SHORT[metric]} · ${gateShort} (${rangeStr})`,
    signature: `${tab.id}|${mode}|${metric}|${ch.id}|${ch.coupling}|${ch.inverted ? 1 : 0}|${formatSignatureNum(stats.timeStart)}|${formatSignatureNum(stats.timeEnd)}`,
    tabId: tab.id,
    channelId: ch.id,
    channelName: ch.name,
    timeRange: [stats.timeStart, stats.timeEnd],
    couplingNote: buildCouplingNote(ch),
    note: conv.note,
  };
}

/**
 * Creates a frozen snapshot binding after a successful Scope readout.
 */
export function createScopeFieldBinding(
  fieldId: string,
  query: ScopeFieldQuery,
  target: ScopeFieldTargetSpec,
  readResult: ScopeFieldReadResult
): ScopeFieldBinding | null {
  if (!readResult.valid || readResult.value === null || !Number.isFinite(readResult.value)) {
    return null;
  }
  return {
    fieldId,
    query: { ...query },
    target: { ...target, targetUnit: readResult.targetUnit },
    capturedValue: readResult.value,
    capturedRawText: readResult.rawText,
    capturedSourceSummary: readResult.summary,
    capturedSignature: readResult.signature,
    capturedTabId: readResult.tabId,
    capturedChannelName: readResult.channelName,
    capturedTimeRange: readResult.timeRange,
  };
}

/**
 * Compares a field's frozen Scope snapshot against the live active Scope tab
 * WITHOUT mutating the field's value. Returns `synced`, `stale`, or `invalid`
 * along with an informative tooltip showing old vs current value for one-click manual refresh.
 */
export function evaluateScopeBindingStatus(
  binding: ScopeFieldBinding,
  tab: TabState | null | undefined,
  liveTargetOverride?: Partial<ScopeFieldTargetSpec>
): ScopeBindingEvaluation {
  const effectiveTarget: ScopeFieldTargetSpec = liveTargetOverride
    ? { ...binding.target, ...liveTargetOverride }
    : binding.target;
  const sameTab = tab?.id === binding.capturedTabId;
  const currentResult = readScopeFieldValue(sameTab ? tab : null, binding.query, effectiveTarget);
  if (tab && !sameTab) currentResult.error = '已切换波形，返回原标签页或重新取值。';
  const unit = effectiveTarget.targetUnit || getDefaultTargetUnit(effectiveTarget.kind);
  const oldValStr = formatTargetDisplay(binding.capturedValue, unit, effectiveTarget.precision);

  if (!currentResult.valid || currentResult.value === null) {
    const reason = currentResult.error || '当前示波器状态无法读取该来源';
    return {
      state: 'invalid',
      currentResult,
      valueChanged: false,
      signatureChanged: true,
      shortReason: '来源失效',
      tooltip: `已冻结值 ${oldValStr}（来源：${binding.capturedSourceSummary}）\n当前不可读取：${reason}\n点击读取图标可重新选择通道或开启光标。`,
    };
  }

  const tol = Math.max(1e-6, Math.abs(binding.capturedValue) * 1e-5);
  const valueChanged = Math.abs(currentResult.value - binding.capturedValue) > tol;
  const signatureChanged = currentResult.signature !== binding.capturedSignature;

  if (valueChanged || signatureChanged) {
    const newValStr = formatTargetDisplay(currentResult.value, currentResult.targetUnit, effectiveTarget.precision);
    return {
      state: 'stale',
      currentResult,
      valueChanged,
      signatureChanged,
      shortReason: '与当前光标不一致',
      tooltip:
        `已脱离当前光标/视口（未自动覆盖）\n` +
        `已冻结：${oldValStr}（${binding.capturedSourceSummary}）\n` +
        `当前最新：${newValStr}（${currentResult.summary}）\n` +
        `点击 ↻ 更新为当前最新值`,
    };
  }

  return {
    state: 'synced',
    currentResult,
    valueChanged: false,
    signatureChanged: false,
    shortReason: '已与当前光标同步',
    tooltip: `已同步：${oldValStr}\n来源：${binding.capturedSourceSummary}\n点击 ↻ 可随时手动重新同步`,
  };
}
