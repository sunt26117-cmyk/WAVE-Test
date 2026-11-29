/**
 * Waveform Viewer Pro - Oscilloscope Automated Measurements Engine
 * Computes 18 built-in engineering parameters plus extensible custom user metrics:
 *   Voltage: Max, Min, Vpp, Mean, |V| Mean (Abs Mean), RMS, Vtop, Vbase, Overshoot (%)
 *   Timing:  Frequency, Period, Rise Time (10-90%), Fall Time (90-10%), +Width, -Width, Duty Cycle, Max Duty, Min Duty (%)
 * Integrates the piecewise-linear waveform over the selected time window.
 */

import {
  ChannelMeasurements,
  CustomMeasurementDefinition,
  CycleStatSummary,
  MeasurementGate,
  MeasurementMetricKey,
  WaveformChannel,
  CursorsState,
} from '../types/models';
import { computeChannelMean } from './oscilloscopeScale';
import { evaluateRPN, tokenizeMath, toRPN } from './mathParser';
import { getAnalyticalSeries, inspectTimebase, validateChannelIntegrity } from './timeSync';

export interface MeasurementDefinition {
  key: MeasurementMetricKey;
  group: 'voltage' | 'timing';
  label: string;
  shortLabel: string;
  unitType: 'signal' | 'freq' | 'time' | 'percent' | 'slew';
}

export const MEASUREMENT_DEFINITIONS: MeasurementDefinition[] = [
  // Voltage / Amplitude
  { key: 'max', group: 'voltage', label: 'Max (Vmax)', shortLabel: 'Vmax', unitType: 'signal' },
  { key: 'min', group: 'voltage', label: 'Min (Vmin)', shortLabel: 'Vmin', unitType: 'signal' },
  { key: 'vpp', group: 'voltage', label: 'Peak-to-Peak (Vpp)', shortLabel: 'Vpp', unitType: 'signal' },
  { key: 'average', group: 'voltage', label: 'Mean (Vmean)', shortLabel: 'Vmean', unitType: 'signal' },
  { key: 'absAverage', group: 'voltage', label: 'Abs Mean (|V|avg)', shortLabel: '|V|avg', unitType: 'signal' },
  { key: 'rms', group: 'voltage', label: 'RMS (Vrms)', shortLabel: 'Vrms', unitType: 'signal' },
  { key: 'vtop', group: 'voltage', label: 'Top (Vtop)', shortLabel: 'Vtop', unitType: 'signal' },
  { key: 'vbase', group: 'voltage', label: 'Base (Vbase)', shortLabel: 'Vbase', unitType: 'signal' },
  { key: 'overshoot', group: 'voltage', label: 'Overshoot (%)', shortLabel: 'Ovsh', unitType: 'percent' },
  { key: 'undershoot', group: 'voltage', label: 'Undershoot (%)', shortLabel: 'Unsh', unitType: 'percent' },
  // Timing / Frequency / Slew
  { key: 'frequency', group: 'timing', label: 'Frequency', shortLabel: 'Freq', unitType: 'freq' },
  { key: 'period', group: 'timing', label: 'Period', shortLabel: 'Period', unitType: 'time' },
  { key: 'riseTime', group: 'timing', label: 'Rise Time (10-90%)', shortLabel: 'Rise', unitType: 'time' },
  { key: 'fallTime', group: 'timing', label: 'Fall Time (90-10%)', shortLabel: 'Fall', unitType: 'time' },
  { key: 'slewRateRise', group: 'timing', label: '+Slew Rate (10-90% dv/dt)', shortLabel: '+dv/dt', unitType: 'slew' },
  { key: 'slewRateFall', group: 'timing', label: '-Slew Rate (90-10% dv/dt)', shortLabel: '-dv/dt', unitType: 'slew' },
  { key: 'posWidth', group: 'timing', label: '+Width (50%)', shortLabel: '+Width', unitType: 'time' },
  { key: 'negWidth', group: 'timing', label: '-Width (50%)', shortLabel: '-Width', unitType: 'time' },
  { key: 'dutyCycle', group: 'timing', label: 'Duty Cycle (%)', shortLabel: 'Duty', unitType: 'percent' },
  { key: 'maxDutyCycle', group: 'timing', label: 'Max Duty Cycle (%)', shortLabel: 'DutyMax', unitType: 'percent' },
  { key: 'minDutyCycle', group: 'timing', label: 'Min Duty Cycle (%)', shortLabel: 'DutyMin', unitType: 'percent' },
];

export const CUSTOM_MEASUREMENT_PRESETS: Array<Omit<CustomMeasurementDefinition, 'id'>> = [
  { label: 'Crest Factor (Peak/RMS)', shortLabel: 'CF', expression: 'peak / vrms', unitType: 'ratio' },
  { label: 'AC Ripple RMS', shortLabel: 'Vac_rms', expression: 'sqrt(vrms^2 - vmean^2)', unitType: 'signal' },
  { label: 'Form Factor (RMS/|Avg|)', shortLabel: 'FF', expression: 'vrms / absmean', unitType: 'ratio' },
  { label: 'Duty Spread (Max-Min)', shortLabel: 'ΔDuty', expression: 'maxduty - minduty', unitType: 'percent' },
  { label: 'Slew Symmetry (+dv/dt ÷ -dv/dt)', shortLabel: 'SlewSym', expression: 'dvdt_rise / dvdt_fall', unitType: 'ratio' },
];

export type MeasurementStatus = 'OK' | 'INVALID' | 'INSUFFICIENT_DATA' | 'NO_OVERLAP';

/**
 * Computes Welford numerically-stable mean, min, max, and unbiased sample standard deviation.
 */
export function summarizeCycleDistribution(values: number[]): CycleStatSummary | undefined {
  let count = 0;
  let mean = 0;
  let m2 = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    count++;
    if (v < min) min = v;
    if (v > max) max = v;
    const delta = v - mean;
    mean += delta / count;
    const delta2 = v - mean;
    m2 += delta * delta2;
  }
  if (count === 0) return undefined;
  return {
    count,
    mean,
    min,
    max,
    stdDev: count >= 2 ? Math.sqrt(Math.max(0, m2 / (count - 1))) : null,
  };
}

export interface CustomMeasurementDetailedResult {
  value: number | null;
  valid: boolean;
  status: MeasurementStatus | 'EVAL_ERROR';
  reason?: string;
}

interface GatedSampleSlice {
  hasOverlap: boolean;
  status: MeasurementStatus;
  t: Float64Array;
  v: Float32Array;
  requestedDuration: number;
  reason?: string;
}

function interpolateWindowEndpoint(
  t: Float64Array,
  valAt: (idx: number) => number,
  leftIdx: number,
  rightIdx: number,
  qTime: number,
  gapThreshold: number
): number | null {
  if (leftIdx < 0 || rightIdx >= t.length || leftIdx >= rightIdx) return null;
  const t0 = t[leftIdx];
  const t1 = t[rightIdx];
  const dt = t1 - t0;
  if (!Number.isFinite(dt) || dt <= 0) return null;
  if (Number.isFinite(gapThreshold) && dt > gapThreshold) return null;
  const v0 = valAt(leftIdx);
  const v1 = valAt(rightIdx);
  if (!Number.isFinite(v0) || !Number.isFinite(v1)) return null;
  const frac = Math.max(0, Math.min(1, (qTime - t0) / dt));
  return v0 + (v1 - v0) * frac;
}

function extractGatedSamples(
  t: Float64Array,
  valAt: (idx: number) => number,
  totalN: number,
  gate: MeasurementGate,
  viewIndices: { startIndex: number; endIndex: number },
  cursors: CursorsState,
  gapThreshold: number,
  viewTimeBounds?: { tStart: number; tEnd: number }
): GatedSampleSlice {
  const mkFail = (status: MeasurementStatus, reason: string): GatedSampleSlice => ({
    hasOverlap: false,
    status,
    t: new Float64Array(0),
    v: new Float32Array(0),
    requestedDuration: 0,
    reason,
  });

  if (totalN === 0) {
    return mkFail('INSUFFICIENT_DATA', 'Empty channel data.');
  }

  let wStart: number | null = null;
  let wEnd: number | null = null;

  if (gate === 'view') {
    if (viewTimeBounds) {
      wStart = viewTimeBounds.tStart;
      wEnd = viewTimeBounds.tEnd;
    } else {
      if (
        viewIndices.endIndex < 0 ||
        viewIndices.startIndex >= totalN ||
        viewIndices.endIndex < viewIndices.startIndex
      ) {
        return mkFail('NO_OVERLAP', 'Selected view index window has no overlap with waveform.');
      }
      const s = Math.max(0, viewIndices.startIndex);
      const e = Math.min(totalN - 1, viewIndices.endIndex);
      if (e < s) return mkFail('NO_OVERLAP', 'Empty view window.');
      const outT = new Float64Array(e - s + 1);
      const outV = new Float32Array(e - s + 1);
      for (let i = s; i <= e; i++) {
        outT[i - s] = t[i];
        outV[i - s] = valAt(i);
      }
      return { hasOverlap: true, status: 'OK', t: outT, v: outV, requestedDuration: t[e] - t[s] };
    }
  } else if (gate === 'cursors') {
    if (!cursors.enabled || cursors.mode === 'off' || cursors.mode === 'y' || cursors.x1 === null || cursors.x2 === null) {
      return mkFail('NO_OVERLAP', 'Cursors gate active, but X cursors are disabled or unset.');
    }
    wStart = Math.min(cursors.x1, cursors.x2);
    wEnd = Math.max(cursors.x1, cursors.x2);
  } else {
    const outT = new Float64Array(totalN);
    const outV = new Float32Array(totalN);
    for (let i = 0; i < totalN; i++) {
      outT[i] = t[i];
      outV[i] = valAt(i);
    }
    return { hasOverlap: true, status: 'OK', t: outT, v: outV, requestedDuration: t[totalN - 1] - t[0] };
  }

  if (wStart === null || wEnd === null || !Number.isFinite(wStart) || !Number.isFinite(wEnd) || wEnd < wStart) {
    return mkFail('INVALID', 'Invalid gate window bounds.');
  }
  if (wStart === wEnd) return mkFail('INSUFFICIENT_DATA', 'Selected gate has zero duration.');
  const tFirst = t[0];
  const tLast = t[totalN - 1];
  if (wEnd < tFirst || wStart > tLast) {
    return mkFail('NO_OVERLAP', 'Selected gate window has no overlap with waveform time range.');
  }

  let lo = 0;
  let hi = totalN;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] < wStart) lo = mid + 1;
    else hi = mid;
  }
  const firstIn = lo;

  lo = firstIn;
  hi = totalN;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] <= wEnd) lo = mid + 1;
    else hi = mid;
  }
  const lastIn = lo - 1;

  const startValue = wStart < t[firstIn]
    ? interpolateWindowEndpoint(t, valAt, firstIn - 1, firstIn, wStart, gapThreshold)
    : null;
  const endValue = wEnd > t[lastIn]
    ? interpolateWindowEndpoint(t, valAt, lastIn, lastIn + 1, wEnd, gapThreshold)
    : null;
  const length = lastIn - firstIn + 1 + Number(startValue !== null) + Number(endValue !== null);
  if (length === 0) {
    return mkFail('NO_OVERLAP', 'No valid contiguous samples overlap the selected gate window.');
  }
  const outT = new Float64Array(length);
  const outV = new Float32Array(length);
  let index = 0;
  if (startValue !== null) {
    outT[index] = wStart;
    outV[index++] = startValue;
  }
  for (let i = firstIn; i <= lastIn; i++) {
    outT[index] = t[i];
    outV[index++] = valAt(i);
  }
  if (endValue !== null) {
    outT[index] = wEnd;
    outV[index] = endValue;
  }
  return {
    hasOverlap: true,
    status: 'OK',
    t: outT,
    v: outV,
    requestedDuration: wEnd - wStart,
  };
}

/**
 * Estimates steady-state Vtop and Vbase via 64-bin amplitude histogram modal clustering.
 * Falls back gracefully to min/max for purely continuous/linear ramps or sinusoids.
 */
function estimateHistogramTopBase(
  valAt: (idx: number) => number,
  startIdx: number,
  endIdx: number,
  min: number,
  max: number
): { vtop: number; vbase: number } {
  const span = max - min;
  if (!isFinite(span) || span <= 1e-12) {
    return { vtop: max, vbase: min };
  }

  const bins = 128;
  const counts = new Uint32Array(bins);
  const sums = new Float64Array(bins);
  const step = Math.max(1, Math.floor((endIdx - startIdx + 1) / 20000));
  let totalSampled = 0;

  for (let i = startIdx; i <= endIdx; i += step) {
    const val = valAt(i);
    if (isNaN(val) || !isFinite(val)) continue;
    let b = Math.floor(((val - min) / span) * (bins - 1));
    b = Math.max(0, Math.min(bins - 1, b));
    counts[b]++;
    sums[b] += val;
    totalSampled++;
  }

  if (totalSampled < 4) {
    return { vtop: max, vbase: min };
  }

  const minSep = Math.max(6, Math.floor(bins * 0.08));

  // First find strongest amplitude plateau mode across the entire span
  let mode1Bin = 0;
  let mode1Count = 0;
  for (let b = 0; b < bins; b++) {
    if (counts[b] > mode1Count) {
      mode1Count = counts[b];
      mode1Bin = b;
    }
  }

  const clusterMean = (centerBin: number): number | null => {
    let s = 0;
    let c = 0;
    for (let b = Math.max(0, centerBin - 1); b <= Math.min(bins - 1, centerBin + 1); b++) {
      s += sums[b];
      c += counts[b];
    }
    return c > 0 ? s / c : null;
  };

  const clusterCount = (centerBin: number): number => {
    let c = 0;
    for (let b = Math.max(0, centerBin - 1); b <= Math.min(bins - 1, centerBin + 1); b++) {
      c += counts[b];
    }
    return c;
  };

  // Find strongest secondary plateau mode well-separated from mode1Bin using 3-bin cluster energy
  // (immune to >100% overshoot spikes pulling max high and handles low-duty PWM down to ~1-2%)
  let mode2Bin = -1;
  let mode2ClusterScore = 0;
  for (let b = 0; b < bins; b++) {
    if (Math.abs(b - mode1Bin) < minSep) continue;
    const sc = clusterCount(b);
    if (sc > mode2ClusterScore || (sc === mode2ClusterScore && counts[b] > (mode2Bin >= 0 ? counts[mode2Bin] : -1))) {
      mode2ClusterScore = sc;
      mode2Bin = b;
    }
  }

  const avgPerBin = totalSampled / bins;
  const minPrimaryCluster = Math.max(3, totalSampled * 0.012);
  const minSecondaryCluster = Math.max(2, totalSampled * 0.008);

  // If mode2Bin landed on an intermediate shelf (e.g. Miller plateau, dead-time Vbus/2 shelf, or ripple peak),
  // check if there is a further-out genuine plateau rail on the same side with substantial steady-state dwell.
  if (mode2Bin >= 0) {
    const dir = mode2Bin > mode1Bin ? 1 : -1;
    const minOuterRailCluster = Math.max(3, totalSampled * 0.02);
    let outerBin = -1;
    let outerScore = 0;
    for (let b = mode2Bin + dir * Math.max(4, Math.floor(minSep * 0.6)); b >= 0 && b < bins; b += dir) {
      const sc = clusterCount(b);
      if (sc >= minOuterRailCluster && sc > avgPerBin * 1.6 && sc >= mode2ClusterScore * 0.25) {
        if (sc > outerScore) {
          outerScore = sc;
          outerBin = b;
        }
      }
    }
    if (outerBin >= 0) {
      mode2Bin = outerBin;
      mode2ClusterScore = outerScore;
    }
  }

  if (
    mode2Bin >= 0 &&
    clusterCount(mode1Bin) >= minPrimaryCluster &&
    mode2ClusterScore >= minSecondaryCluster &&
    mode2ClusterScore > avgPerBin * 1.35
  ) {
    const baseBin = Math.min(mode1Bin, mode2Bin);
    const topBin = Math.max(mode1Bin, mode2Bin);
    const estBase = clusterMean(baseBin) ?? min;
    const estTop = clusterMean(topBin) ?? max;
    if (estTop > estBase) {
      return { vtop: estTop, vbase: estBase };
    }
  }

  const midBin = Math.floor(bins / 2);

  // Upper half modal peak (Vtop) fallback
  let topPeakBin = bins - 1;
  let topMaxCount = 0;
  for (let b = midBin; b < bins; b++) {
    if (counts[b] > topMaxCount) {
      topMaxCount = counts[b];
      topPeakBin = b;
    }
  }

  // Lower half modal peak (Vbase) fallback
  let basePeakBin = 0;
  let baseMaxCount = 0;
  for (let b = 0; b < midBin; b++) {
    if (counts[b] > baseMaxCount) {
      baseMaxCount = counts[b];
      basePeakBin = b;
    }
  }

  const vtop =
    topMaxCount > avgPerBin * 2.5 ? (clusterMean(topPeakBin) ?? max) : max;
  const vbase =
    baseMaxCount > avgPerBin * 2.5 ? (clusterMean(basePeakBin) ?? min) : min;

  return vtop > vbase ? { vtop, vbase } : { vtop: max, vbase: min };
}

function emptyMeasurements(
  channel: WaveformChannel | undefined,
  gate: MeasurementGate,
  statusMessage: string,
  valid = false,
  timeStart = 0,
  timeEnd = 0,
  sampleCount = 0,
  status: MeasurementStatus = valid ? 'OK' : 'INSUFFICIENT_DATA'
): ChannelMeasurements {
  return {
    channelId: channel?.id || '',
    channelName: channel?.name || '',
    unit: channel?.unit || 'V',
    gate,
    sampleCount,
    timeStart,
    timeEnd,
    max: null,
    min: null,
    average: null,
    absAverage: null,
    rms: null,
    vpp: null,
    peak: null,
    vtop: null,
    vbase: null,
    overshoot: null,
    undershoot: null,
    period: null,
    frequency: null,
    dutyCycle: null,
    maxDutyCycle: null,
    minDutyCycle: null,
    riseTime: null,
    fallTime: null,
    slewRateRise: null,
    slewRateFall: null,
    posWidth: null,
    negWidth: null,
    cycleCount: 0,
    cycleStats: {},
    valid,
    status,
    coveragePct: 0,
    gapCount: 0,
    invalidSampleCount: 0,
    statusMessage,
  };
}

/**
 * Computes comprehensive oscilloscope measurements for a channel within the gated range.
 */
export function computeMeasurements(
  channel: WaveformChannel,
  gate: MeasurementGate,
  viewIndices: { startIndex: number; endIndex: number },
  cursors: CursorsState,
  viewTimeBounds?: { tStart: number; tEnd: number }
): ChannelMeasurements {
  const series = getAnalyticalSeries(channel);
  const integrity = validateChannelIntegrity(channel, 1, series.gapFactor);
  if (!integrity.valid) {
    return emptyMeasurements(
      channel,
      gate,
      integrity.invalidReason || 'Invalid channel data.',
      false,
      0,
      0,
      0,
      'INVALID'
    );
  }

  let tRaw = channel.t;
  let vRaw = channel.v;
  let analyticalTimebase = integrity.timebase;
  let usingRawSeries = false;
  if (series.isRaw) {
    const rawTb = inspectTimebase(series.t, 0, series.t.length - 1, series.gapFactor);
    if (rawTb.monotonic) {
      tRaw = series.t;
      vRaw = series.v;
      analyticalTimebase = rawTb;
      usingRawSeries = true;
    }
  }
  const totalN = tRaw.length;
  const gapThreshold = analyticalTimebase.gapThresholdSec;

  // When measuring the raw analytical series under 'view' gate without explicit viewTimeBounds,
  // map display-grid viewIndices onto physical time bounds so slicing rawT matches the visible window.
  let effectiveViewTimeBounds = viewTimeBounds;
  if (gate === 'view' && !effectiveViewTimeBounds && usingRawSeries) {
    const dispLen = channel.t.length;
    if (
      dispLen === 0 ||
      viewIndices.endIndex < 0 ||
      viewIndices.startIndex >= dispLen ||
      viewIndices.endIndex < viewIndices.startIndex
    ) {
      return emptyMeasurements(
        channel,
        gate,
        'Selected view index window has no overlap with waveform.',
        false,
        0,
        0,
        0,
        'NO_OVERLAP'
      );
    }
    const sDisp = Math.max(0, viewIndices.startIndex);
    const eDisp = Math.min(dispLen - 1, viewIndices.endIndex);
    effectiveViewTimeBounds = { tStart: channel.t[sDisp], tEnd: channel.t[eDisp] };
  }

  const isAC = channel.coupling === 'AC';
  const isInv = !!channel.inverted;
  const cachedMean = isAC ? computeChannelMean(channel) : 0;
  const valAtRaw = (idx: number) => {
    let val = vRaw[idx];
    if (isNaN(val)) return NaN;
    if (isAC) val -= cachedMean;
    if (isInv) val = -val;
    return val;
  };

  const gated = extractGatedSamples(
    tRaw,
    valAtRaw,
    totalN,
    gate,
    viewIndices,
    cursors,
    gapThreshold,
    effectiveViewTimeBounds
  );
  if (!gated.hasOverlap) {
    return emptyMeasurements(
      channel,
      gate,
      gated.reason || 'Gate window has no overlap with waveform.',
      false,
      0,
      0,
      0,
      gated.status
    );
  }

  const t = gated.t;
  const sliceV = gated.v;
  const valAt = (idx: number) => sliceV[idx];
  const sampleCount = t.length;
  const startIdx = 0;
  const endIdx = sampleCount - 1;
  const timeStart = t[0];
  const timeEnd = t[endIdx];

  if (sampleCount < 2) {
    return {
      ...emptyMeasurements(
        channel,
        gate,
        'Insufficient points (<2) in selected gate range.',
        false,
        timeStart,
        timeEnd,
        sampleCount,
        'INSUFFICIENT_DATA'
      ),
      invalidSampleCount: Number(!isFinite(valAt(0))),
    };
  }

  // Pass 1: Segmented statistics + time-weighted trapezoidal integrals (never integrate across gaps or NaNs)
  let min = Infinity;
  let max = -Infinity;
  let validCount = 0;
  let invalidSampleCount = 0;
  let gapCount = 0;

  let trapSum = 0;
  let trapAbsSum = 0;
  let trapSqSum = 0;
  let totalDtWeight = 0;
  let prevValidVal: number | null = null;
  let prevValidTime: number | null = null;

  for (let i = startIdx; i <= endIdx; i++) {
    const val = valAt(i);
    const ti = t[i];
    if (isFinite(val) && isFinite(ti)) {
      if (val < min) min = val;
      if (val > max) max = val;
      validCount++;

      if (prevValidVal !== null && prevValidTime !== null) {
        const dt = ti - prevValidTime;
        if (dt > 0) {
          if (Number.isFinite(gapThreshold) && dt > gapThreshold) {
            // Sampling gap: break segment continuity, do not integrate across missing region
            gapCount++;
          } else {
            trapSum += 0.5 * (prevValidVal + val) * dt;
            // Exact integral of |linear(t)| across segment
            if ((prevValidVal >= 0 && val >= 0) || (prevValidVal <= 0 && val <= 0)) {
              trapAbsSum += 0.5 * (Math.abs(prevValidVal) + Math.abs(val)) * dt;
            } else {
              const abs0 = Math.abs(prevValidVal);
              const abs1 = Math.abs(val);
              trapAbsSum += 0.5 * (abs0 * abs0 + abs1 * abs1) / (abs0 + abs1) * dt;
            }
            // Exact integral of linear^2(t) over [a, b]: (a^2 + a*b + b^2) / 3 * dt
            trapSqSum += ((prevValidVal * prevValidVal + prevValidVal * val + val * val) / 3) * dt;
            totalDtWeight += dt;
          }
        }
      }
      prevValidVal = val;
      prevValidTime = ti;
    } else {
      invalidSampleCount++;
      prevValidVal = null;
      prevValidTime = null;
    }
  }

  if (validCount < 2 || !isFinite(min) || !isFinite(max)) {
    return {
      ...emptyMeasurements(
        channel,
        gate,
        validCount === 0 ? 'No valid numeric samples in range.' : 'Insufficient finite samples (<2) in range.',
        false,
        timeStart,
        timeEnd,
        validCount,
        'INSUFFICIENT_DATA'
      ),
      invalidSampleCount,
      gapCount,
    };
  }

  const coveragePct = gated.requestedDuration > 0 ? Math.min(100, (totalDtWeight / gated.requestedDuration) * 100) : 0;
  const average = totalDtWeight > 0 ? trapSum / totalDtWeight : null;
  const absAverage = totalDtWeight > 0 ? trapAbsSum / totalDtWeight : null;
  const rms = totalDtWeight > 0 ? Math.sqrt(Math.max(0, trapSqSum / totalDtWeight)) : null;
  const vpp = max - min;
  const peak = Math.max(Math.abs(max), Math.abs(min));
  const { vtop, vbase } = estimateHistogramTopBase(valAt, startIdx, endIdx, min, max);

  const baseAmp = vtop - vbase;
  let overshoot: number | null = null;
  let undershoot: number | null = null;
  if (baseAmp > 1e-12) {
    overshoot = Math.max(0, ((max - vtop) / baseAmp) * 100);
    undershoot = Math.max(0, ((vbase - min) / baseAmp) * 100);
  }

  // Segmented Timing analysis: Frequency, Period, +Width, -Width, Duty, Max Duty, Min Duty, Rise/Fall Time, ±dv/dt & Multi-cycle stats
  let period: number | null = null;
  let frequency: number | null = null;
  let dutyCycle: number | null = null;
  let maxDutyCycle: number | null = null;
  let minDutyCycle: number | null = null;
  let riseTime: number | null = null;
  let fallTime: number | null = null;
  let slewRateRise: number | null = null;
  let slewRateFall: number | null = null;
  let posWidth: number | null = null;
  let negWidth: number | null = null;
  let cycleCount = 0;
  const cycleStats: Partial<Record<MeasurementMetricKey, CycleStatSummary>> = {};
  const statusNotes: string[] = [];

  if (totalDtWeight === 0) statusNotes.push('No continuous time interval for Mean, Abs Mean or RMS.');

  if (gapCount > 0) {
    statusNotes.push(`Detected ${gapCount} sampling gap(s); segmented integration & edge detection applied.`);
  }
  if (invalidSampleCount > 0) {
    statusNotes.push(`Excluded ${invalidSampleCount} NaN/Inf sample(s).`);
  }

  if (vpp > 1e-12) {
    const effBase = baseAmp > 1e-12 ? vbase : min;
    const effTop = baseAmp > 1e-12 ? vtop : max;
    const effAmp = effTop - effBase > 1e-12 ? effTop - effBase : vpp;
    const midLevel = (effTop + effBase) / 2;
    // Wide plateau-anchored Schmitt band (25%..75% of plateau) rejects Miller shelves,
    // dead-time steps, and ringing spikes without disturbing sub-sample 50% backtracking.
    const hysteresis = 0.25 * effAmp;
    const midHigh = midLevel + hysteresis;
    const midLow = midLevel - hysteresis;

    let events: Array<{ type: 'rise' | 'fall'; time: number; segmentId: number; sampleIdx: number }> = [];
    let risingEdges: Array<{ time: number; segmentId: number; sampleIdx: number }> = [];
    let fallingEdges: Array<{ time: number; segmentId: number }> = [];

    let segmentId = 0;
    let firstValidIdx = startIdx;
    while (firstValidIdx <= endIdx && !isFinite(valAt(firstValidIdx))) firstValidIdx++;
    let state: 'low' | 'high' = firstValidIdx <= endIdx && valAt(firstValidIdx) >= midLevel ? 'high' : 'low';
    let needReseed = false;

    let segStartIdx = firstValidIdx;
    for (let i = firstValidIdx + 1; i <= endIdx; i++) {
      const vPrev = valAt(i - 1);
      const vCurr = valAt(i);
      const tPrev = t[i - 1];
      const tCurr = t[i];
      const dtStep = tCurr - tPrev;

      if (!isFinite(vCurr)) {
        segmentId++;
        needReseed = true;
        segStartIdx = i + 1;
        continue;
      }
      if (!isFinite(vPrev) || (Number.isFinite(gapThreshold) && dtStep > gapThreshold)) {
        if (isFinite(vPrev)) segmentId++;
        state = vCurr >= midLevel ? 'high' : 'low';
        needReseed = false;
        segStartIdx = i;
        continue;
      }
      if (needReseed) {
        state = vCurr >= midLevel ? 'high' : 'low';
        needReseed = false;
        segStartIdx = i;
        continue;
      }

      if (state === 'low' && vCurr >= midHigh) {
        // Backtrack within the current continuous segment to the true midLevel crossing bracket
        let j = i;
        while (j > segStartIdx && valAt(j - 1) > midLevel) {
          j--;
        }
        const vjPrev = j > segStartIdx ? valAt(j - 1) : vPrev;
        const vjCurr = j > segStartIdx ? valAt(j) : vCurr;
        const tjPrev = j > segStartIdx ? t[j - 1] : tPrev;
        const tjCurr = j > segStartIdx ? t[j] : tCurr;
        const dvj = vjCurr - vjPrev;
        const frac = Math.abs(dvj) > 1e-15 ? Math.max(0, Math.min(1, (midLevel - vjPrev) / dvj)) : 0.5;
        const cTime = tjPrev + frac * (tjCurr - tjPrev);
        risingEdges.push({ time: cTime, segmentId, sampleIdx: j });
        events.push({ type: 'rise', time: cTime, segmentId, sampleIdx: j });
        state = 'high';
        segStartIdx = i;
      } else if (state === 'high' && vCurr <= midLow) {
        let j = i;
        while (j > segStartIdx && valAt(j - 1) < midLevel) {
          j--;
        }
        const vjPrev = j > segStartIdx ? valAt(j - 1) : vPrev;
        const vjCurr = j > segStartIdx ? valAt(j) : vCurr;
        const tjPrev = j > segStartIdx ? t[j - 1] : tPrev;
        const tjCurr = j > segStartIdx ? t[j] : tCurr;
        const dvj = vjCurr - vjPrev;
        const frac = Math.abs(dvj) > 1e-15 ? Math.max(0, Math.min(1, (midLevel - vjPrev) / dvj)) : 0.5;
        const cTime = tjPrev + frac * (tjCurr - tjPrev);
        fallingEdges.push({ time: cTime, segmentId });
        events.push({ type: 'fall', time: cTime, segmentId, sampleIdx: j });
        state = 'low';
        segStartIdx = i;
      }
    }

    // Preserve complete threshold-crossing rising/falling pairs for pulse-width & high-time measurement.
    // Repetition-period / cycle-start identification runs on a separate copy (`cycleEvents` / `cycleRisingEdges`)
    // so collapsing multi-pulse cycles (e.g. double-pulse H-bridge power traces) NEVER deletes valid falling edges.
    const pulseEvents = events.slice();
    let cycleEvents = events.slice();
    let cycleRisingEdges = risingEdges.slice();
    let cycleFallingEdges = fallingEdges.slice();

    // Pass A (cycle detection only): prune narrow ringing bounces/glitches or secondary sub-cycle spikes
    // when finding fundamental repetition cycles, preventing 2x frequency doubling while keeping pulseEvents intact.
    if (cycleEvents.length >= 4) {
      const upperQuantile = (arr: number[], q: number) => {
        if (arr.length === 0) return 0;
        const s = arr.slice().sort((a, b) => a - b);
        return s[Math.min(s.length - 1, Math.ceil((s.length - 1) * q))];
      };
      const highRailTarget = effBase + 0.65 * effAmp;
      const lowRailTarget = effBase + 0.35 * effAmp;

      let changed = true;
      let pass = 0;
      while (changed && pass < 6 && cycleEvents.length >= 4) {
        changed = false;
        pass++;
        const highDurs: number[] = [];
        const lowDurs: number[] = [];
        const allDurs: number[] = [];
        for (let k = 0; k + 1 < cycleEvents.length; k++) {
          if (cycleEvents[k].segmentId !== cycleEvents[k + 1].segmentId) continue;
          const d = cycleEvents[k + 1].time - cycleEvents[k].time;
          if (!(d > 0)) continue;
          allDurs.push(d);
          if (cycleEvents[k].type === 'rise' && cycleEvents[k + 1].type === 'fall') highDurs.push(d);
          else if (cycleEvents[k].type === 'fall' && cycleEvents[k + 1].type === 'rise') lowDurs.push(d);
        }
        const refHigh = upperQuantile(highDurs, 0.85);
        const refLow = upperQuantile(lowDurs, 0.85);
        const refPhase = upperQuantile(allDurs, 0.85);
        if (!(refPhase > 0)) break;

        const nextEvents: typeof cycleEvents = [];
        let k = 0;
        while (k < cycleEvents.length) {
          if (k + 1 < cycleEvents.length && cycleEvents[k].segmentId === cycleEvents[k + 1].segmentId) {
            const dur = cycleEvents[k + 1].time - cycleEvents[k].time;
            const isHigh = cycleEvents[k].type === 'rise' && cycleEvents[k + 1].type === 'fall';
            const samePolarityRef = isHigh ? refHigh : refLow;
            const oppositePolarityRef = isHigh ? refLow : refHigh;
            const prevDur =
              k > 0 && cycleEvents[k - 1].segmentId === cycleEvents[k].segmentId
                ? cycleEvents[k].time - cycleEvents[k - 1].time
                : Infinity;
            const nextDur =
              k + 2 < cycleEvents.length && cycleEvents[k + 1].segmentId === cycleEvents[k + 2].segmentId
                ? cycleEvents[k + 2].time - cycleEvents[k + 1].time
                : Infinity;

            // Check whether this interior half-cycle fails to reach the opposite steady-state rail region
            let failsRailExcursion = false;
            if (k > 0 && k + 1 < cycleEvents.length - 1) {
              const s0 = Math.max(startIdx, Math.min(cycleEvents[k].sampleIdx, cycleEvents[k + 1].sampleIdx) - 1);
              const s1 = Math.min(endIdx, Math.max(cycleEvents[k].sampleIdx, cycleEvents[k + 1].sampleIdx) + 1);
              if (isHigh) {
                let pMax = -Infinity;
                for (let m = s0; m <= s1; m++) {
                  const vm = valAt(m);
                  if (isFinite(vm) && vm > pMax) pMax = vm;
                }
                if (isFinite(pMax) && pMax < highRailTarget) failsRailExcursion = true;
              } else {
                let pMin = Infinity;
                for (let m = s0; m <= s1; m++) {
                  const vm = valAt(m);
                  if (isFinite(vm) && vm < pMin) pMin = vm;
                }
                if (isFinite(pMin) && pMin > lowRailTarget) failsRailExcursion = true;
              }
            }

            const isShortPair =
              failsRailExcursion ||
              (samePolarityRef > 0 && dur < samePolarityRef * 0.22 && (prevDur > dur * 2.2 || nextDur > dur * 2.2)) ||
              (samePolarityRef > 0 &&
                oppositePolarityRef > 0 &&
                dur < samePolarityRef * 0.45 &&
                ((prevDur < oppositePolarityRef * 0.14 && prevDur <= nextDur) ||
                  (nextDur < oppositePolarityRef * 0.14 && nextDur <= prevDur)));
            if (isShortPair) {
              k += 2;
              changed = true;
              continue;
            }
          }
          nextEvents.push(cycleEvents[k]);
          k++;
        }
        if (changed && nextEvents.length >= 2) {
          cycleEvents = nextEvents;
        } else {
          break;
        }
      }
      cycleRisingEdges = cycleEvents
        .filter((ev) => ev.type === 'rise')
        .map((ev) => ({ time: ev.time, segmentId: ev.segmentId, sampleIdx: ev.sampleIdx }));
      cycleFallingEdges = cycleEvents
        .filter((ev) => ev.type === 'fall')
        .map((ev) => ({ time: ev.time, segmentId: ev.segmentId }));
    }

    // Pass B (cycle detection only): collapse systematic alternating sub-cycle period-doubling [d_a, d_b, d_a, d_b]
    // such as double-pulse-per-period power waveforms or bounce/shelf pulses so same-phase edges determine T_true.
    // Note: pulseEvents is NEVER mutated, so valid falling edges inside each cycle remain intact.
    if (cycleRisingEdges.length >= 4) {
      const pulseWidthForRise = (rIdx: number): number => {
        const r0 = cycleRisingEdges[rIdx];
        const r1 = cycleRisingEdges[rIdx + 1];
        if (!r0 || !r1 || r0.segmentId !== r1.segmentId) return 0;
        const fe = cycleFallingEdges.find((f) => f.segmentId === r0.segmentId && f.time > r0.time && f.time < r1.time);
        return fe ? fe.time - r0.time : (r1.time - r0.time) * 0.5;
      };
      const intervals: Array<{ idx: number; dt: number; width: number; seg: number }> = [];
      for (let k = 0; k + 1 < cycleRisingEdges.length; k++) {
        if (cycleRisingEdges[k].segmentId === cycleRisingEdges[k + 1].segmentId) {
          const dt = cycleRisingEdges[k + 1].time - cycleRisingEdges[k].time;
          if (dt > 0) intervals.push({ idx: k, dt, width: pulseWidthForRise(k), seg: cycleRisingEdges[k].segmentId });
        }
      }
      if (intervals.length >= 3) {
        const sampleDt =
          analyticalTimebase.dtMedian && analyticalTimebase.dtMedian > 0
            ? analyticalTimebase.dtMedian
            : endIdx > startIdx
            ? Math.abs(t[endIdx] - t[startIdx]) / Math.max(1, endIdx - startIdx)
            : 0;
        let altTriples = 0;
        let validTriples = 0;
        const altPairPeriods: number[] = [];
        const altShortRatios: number[] = [];
        for (let k = 0; k + 2 < intervals.length; k++) {
          const a = intervals[k];
          const b = intervals[k + 1];
          const c = intervals[k + 2];
          if (a.seg !== b.seg || b.seg !== c.seg) continue;
          validTriples++;
          const pair1 = a.dt + b.dt;
          const pair2 = b.dt + c.dt;
          const pairRelDiff = Math.abs(pair1 - pair2) / Math.max(pair1, pair2);
          const pairConsistent = pairRelDiff <= 0.16;
          const pairStrictConsistent = pairRelDiff <= 0.05;
          const maxW = Math.max(a.width, b.width);
          const minW = Math.min(a.width, b.width);
          const maxDt = Math.max(a.dt, b.dt);
          const minDt = Math.min(a.dt, b.dt);
          const dtAlternates = (a.dt - b.dt) * (b.dt - c.dt) < 0 && Math.abs(a.dt - b.dt) > 2.2 * sampleDt;
          const wAlternates = (a.width - b.width) * (b.width - c.width) < 0 && maxW > 2.2 * sampleDt;
          const dtSeverelyAlternates =
            dtAlternates &&
            ((minDt < maxDt * 0.40 && minW < maxW * 0.65) ||
              (pairStrictConsistent && minDt < maxDt * 0.45) ||
              (pairStrictConsistent && minDt < maxDt * 0.85 && wAlternates && minW < maxW * 0.65));
          const widthAlternates =
            wAlternates &&
            (minW < maxW * 0.30 || (pairStrictConsistent && minW < maxW * 0.55));
          if (pairConsistent && (dtSeverelyAlternates || widthAlternates)) {
            altTriples++;
            altPairPeriods.push(0.5 * (pair1 + pair2));
            if (maxDt > 0) altShortRatios.push(minDt / maxDt);
          }
        }
        if (validTriples >= 1 && altTriples / validTriples >= 0.65) {
          const sortedRatios = altShortRatios.slice().sort((x, y) => x - y);
          const medianShortRatio =
            sortedRatios.length > 0 ? sortedRatios[Math.floor(sortedRatios.length / 2)] : 1;
          const sortedPairT = altPairPeriods.slice().sort((x, y) => x - y);
          const refPairPeriod =
            sortedPairT.length > 0 ? sortedPairT[Math.floor(sortedPairT.length / 2)] : 0;

          if (refPairPeriod > 0 && medianShortRatio < 0.45) {
            // Spacing-based suppression: immune to parity flips when occasional cycles miss a sub-pulse
            // (e.g. LTspice waveform compression omitting one spike in a double-pulse power cycle).
            const minCycleSpacing = refPairPeriod * 0.45;
            const filteredRising: typeof cycleRisingEdges = [cycleRisingEdges[0]];
            for (let k = 1; k < cycleRisingEdges.length; k++) {
              const prevKept = filteredRising[filteredRising.length - 1];
              const curr = cycleRisingEdges[k];
              if (curr.segmentId === prevKept.segmentId && curr.time - prevKept.time < minCycleSpacing) {
                continue;
              }
              filteredRising.push(curr);
            }
            if (filteredRising.length >= 2) {
              cycleRisingEdges = filteredRising;
            }
          } else {
            // Symmetric-spacing alternating-width case: pick the dominant phase by width / spacing
            let evenScore = 0;
            let oddScore = 0;
            for (let k = 0; k < intervals.length; k++) {
              const score = intervals[k].width > 0 ? intervals[k].width : intervals[k].dt;
              if (k % 2 === 0) evenScore += score;
              else oddScore += score;
            }
            const dropOddRise = evenScore >= oddScore;
            const filteredRising: typeof cycleRisingEdges = [];
            for (let k = 0; k < cycleRisingEdges.length; k++) {
              const shouldDrop = dropOddRise ? k % 2 === 1 : k > 0 && k % 2 === 0;
              if (shouldDrop && filteredRising.length > 0 && filteredRising[filteredRising.length - 1].segmentId === cycleRisingEdges[k].segmentId) {
                continue;
              }
              filteredRising.push(cycleRisingEdges[k]);
            }
            if (filteredRising.length >= 2) {
              cycleRisingEdges = filteredRising;
            }
          }
        }
      }
    }

    // Pass C (cycle detection only): suppress remaining sub-cycle rising edges using ceiling quantile (safe on >= 2 periods)
    if (cycleRisingEdges.length >= 3) {
      const rawPeriods: number[] = [];
      for (let k = 0; k + 1 < cycleRisingEdges.length; k++) {
        if (cycleRisingEdges[k].segmentId === cycleRisingEdges[k + 1].segmentId) {
          const p = cycleRisingEdges[k + 1].time - cycleRisingEdges[k].time;
          if (p > 0) rawPeriods.push(p);
        }
      }
      if (rawPeriods.length >= 2) {
        const sortedP = rawPeriods.slice().sort((a, b) => a - b);
        const upperRefPeriod = sortedP[Math.min(sortedP.length - 1, Math.ceil((sortedP.length - 1) * 0.80))];
        const minValidPeriod = upperRefPeriod * 0.35;
        const filteredRising: typeof cycleRisingEdges = [cycleRisingEdges[0]];
        for (let k = 1; k < cycleRisingEdges.length; k++) {
          const prevKept = filteredRising[filteredRising.length - 1];
          const curr = cycleRisingEdges[k];
          if (curr.segmentId === prevKept.segmentId && curr.time - prevKept.time < minValidPeriod) {
            const next = cycleRisingEdges[k + 1];
            const mergedMatchesUpper =
              next &&
              next.segmentId === prevKept.segmentId &&
              next.time - prevKept.time <= upperRefPeriod * 1.45;
            if (mergedMatchesUpper || (k === cycleRisingEdges.length - 1 && curr.time - prevKept.time < upperRefPeriod * 0.25)) {
              continue;
            }
          }
          filteredRising.push(curr);
        }
        if (filteredRising.length >= 2) {
          cycleRisingEdges = filteredRising;
        }
      }
    }

    // Period, per-cycle amplitude stats, and exact accumulated above-threshold duty cycle
    // across consecutive same-phase rising edges within the SAME continuous segment.
    const segmentPeriods: number[] = [];
    const segmentFreqs: number[] = [];
    const cycMaxArr: number[] = [];
    const cycMinArr: number[] = [];
    const cycVppArr: number[] = [];
    const cycRmsArr: number[] = [];
    const cycOvshArr: number[] = [];
    const cycUnshArr: number[] = [];
    const cycleDuties: number[] = [];

    for (let k = 0; k + 1 < cycleRisingEdges.length; k++) {
      const r0 = cycleRisingEdges[k];
      const r1 = cycleRisingEdges[k + 1];
      if (r0.segmentId === r1.segmentId && r1.time > r0.time) {
        const pSec = r1.time - r0.time;
        segmentPeriods.push(pSec);
        segmentFreqs.push(1 / pSec);

        // O(N) non-overlapping per-cycle scan for amplitude stats + exact piecewise-linear time above midLevel
        const idxA = Math.max(startIdx, r0.sampleIdx);
        const idxB = Math.min(endIdx, r1.sampleIdx);
        if (idxB > idxA) {
          let cMin = midLevel;
          let cMax = midLevel;
          let cSqInt = 0;
          let highDur = 0;
          let prevTime = r0.time;
          let prevValue = midLevel;
          for (let idx = idxA; idx <= idxB; idx++) {
            // The crossing ends the cycle inside the last sample interval.
            const vCur = idx === idxB ? midLevel : valAt(idx);
            const currentTime = idx === idxB ? r1.time : t[idx];
            const dt = currentTime - prevTime;
            if (dt > 0 && isFinite(prevValue) && isFinite(vCur)) {
              cSqInt += ((prevValue * prevValue + prevValue * vCur + vCur * vCur) / 3) * dt;
              // Exact piecewise-linear time spent at or above midLevel on this segment
              const prevAbove = prevValue >= midLevel;
              const curAbove = vCur >= midLevel;
              if (prevAbove && curAbove) {
                highDur += dt;
              } else if (prevAbove !== curAbove) {
                const dv = vCur - prevValue;
                if (Math.abs(dv) > 1e-15) {
                  const crossFrac = Math.max(0, Math.min(1, (midLevel - prevValue) / dv));
                  highDur += prevAbove ? crossFrac * dt : (1 - crossFrac) * dt;
                }
              }
            }
            if (vCur < cMin) cMin = vCur;
            if (vCur > cMax) cMax = vCur;
            prevTime = currentTime;
            prevValue = vCur;
          }
          if (isFinite(cSqInt)) {
            cycMaxArr.push(cMax);
            cycMinArr.push(cMin);
            cycVppArr.push(cMax - cMin);
            cycRmsArr.push(Math.sqrt(Math.max(0, cSqInt / pSec)));
            cycleDuties.push(Math.max(0, Math.min(100, (highDur / pSec) * 100)));
            if (baseAmp > 1e-12) {
              cycOvshArr.push(Math.max(0, ((cMax - vtop) / baseAmp) * 100));
              cycUnshArr.push(Math.max(0, ((vbase - cMin) / baseAmp) * 100));
            }
          }
        }
      }
    }

    cycleCount = segmentPeriods.length;
    if (segmentPeriods.length >= 1) {
      period = segmentPeriods.reduce((a, b) => a + b, 0) / segmentPeriods.length;
      if (period > 0) {
        frequency = 1 / period;
      }
      const pStat = summarizeCycleDistribution(segmentPeriods);
      const fStat = summarizeCycleDistribution(segmentFreqs);
      if (pStat) cycleStats.period = pStat;
      if (fStat) cycleStats.frequency = fStat;
    } else {
      statusNotes.push('Insufficient continuous cycles in range for period/frequency detection');
    }

    const maxStat = summarizeCycleDistribution(cycMaxArr);
    const minStat = summarizeCycleDistribution(cycMinArr);
    const vppStat = summarizeCycleDistribution(cycVppArr);
    const rmsStat = summarizeCycleDistribution(cycRmsArr);
    const ovshStat = summarizeCycleDistribution(cycOvshArr);
    const unshStat = summarizeCycleDistribution(cycUnshArr);
    if (maxStat) cycleStats.max = maxStat;
    if (minStat) cycleStats.min = minStat;
    if (vppStat) cycleStats.vpp = vppStat;
    if (rmsStat) cycleStats.rms = rmsStat;
    if (ovshStat) cycleStats.overshoot = ovshStat;
    if (unshStat) cycleStats.undershoot = unshStat;

    // +Width & -Width across consecutive alternating threshold crossings from uncorrupted pulseEvents
    const posWidths: number[] = [];
    const negWidths: number[] = [];
    for (let k = 0; k + 1 < pulseEvents.length; k++) {
      const e1 = pulseEvents[k];
      const e2 = pulseEvents[k + 1];
      if (e1.segmentId !== e2.segmentId) continue;
      const dur = e2.time - e1.time;
      if (dur > 0) {
        if (e1.type === 'rise' && e2.type === 'fall') posWidths.push(dur);
        else if (e1.type === 'fall' && e2.type === 'rise') negWidths.push(dur);
      }
    }
    if (posWidths.length > 0) {
      posWidth = posWidths.reduce((a, b) => a + b, 0) / posWidths.length;
      const pwStat = summarizeCycleDistribution(posWidths);
      if (pwStat) cycleStats.posWidth = pwStat;
    }
    if (negWidths.length > 0) {
      negWidth = negWidths.reduce((a, b) => a + b, 0) / negWidths.length;
      const nwStat = summarizeCycleDistribution(negWidths);
      if (nwStat) cycleStats.negWidth = nwStat;
    }

    const dStat = summarizeCycleDistribution(cycleDuties);
    if (dStat) {
      maxDutyCycle = dStat.max;
      minDutyCycle = dStat.min;
      dutyCycle = dStat.mean;
      cycleStats.dutyCycle = dStat;
    } else if (posWidth !== null && period !== null && period > 0) {
      dutyCycle = Math.max(0, Math.min(100, (posWidth / period) * 100));
    }

    // Rise Time (10% to 90%), Fall Time (90% to 10%), and ±Slew Rate (10-90% dv/dt or di/dt) strictly within continuous segments
    const refLow = baseAmp > 1e-12 ? vbase : min;
    const refSpan = baseAmp > 1e-12 ? baseAmp : vpp;
    const v10 = refLow + 0.1 * refSpan;
    const v90 = refLow + 0.9 * refSpan;
    const dv1090 = v90 - v10;

    const riseTimes: number[] = [];
    const fallTimes: number[] = [];
    const riseSlews: number[] = [];
    const fallSlews: number[] = [];

    let riseStartT: number | null = null;
    let fallStartT: number | null = null;

    for (let i = firstValidIdx + 1; i <= endIdx; i++) {
      const vp = valAt(i - 1);
      const vc = valAt(i);
      const tp = t[i - 1];
      const tc = t[i];
      const dtSpan = tc - tp;
      if (!isFinite(vp) || !isFinite(vc) || (Number.isFinite(gapThreshold) && dtSpan > gapThreshold)) {
        riseStartT = null;
        fallStartT = null;
        continue;
      }

      if (vp <= v10 && vc > v10) {
        riseStartT = tp + ((v10 - vp) / (vc - vp)) * dtSpan;
      }
      if (riseStartT !== null && vp < v90 && vc >= v90) {
        const t90 = tp + ((v90 - vp) / (vc - vp)) * dtSpan;
        const dtRise = t90 - riseStartT;
        if (dtRise > 1e-15) {
          riseTimes.push(dtRise);
          riseSlews.push(dv1090 / dtRise);
        }
        riseStartT = null;
      } else if (vc < vp) {
        riseStartT = null;
      }

      if (vp >= v90 && vc < v90) {
        fallStartT = tp + ((vp - v90) / (vp - vc)) * dtSpan;
      }
      if (fallStartT !== null && vp > v10 && vc <= v10) {
        const t10 = tp + ((vp - v10) / (vp - vc)) * dtSpan;
        const dtFall = t10 - fallStartT;
        if (dtFall > 1e-15) {
          fallTimes.push(dtFall);
          fallSlews.push(dv1090 / dtFall);
        }
        fallStartT = null;
      } else if (vc > vp) {
        fallStartT = null;
      }
    }

    if (riseTimes.length > 0) {
      riseTime = riseTimes.reduce((a, b) => a + b, 0) / riseTimes.length;
      slewRateRise = riseSlews.reduce((a, b) => a + b, 0) / riseSlews.length;
      const rtStat = summarizeCycleDistribution(riseTimes);
      const rsStat = summarizeCycleDistribution(riseSlews);
      if (rtStat) cycleStats.riseTime = rtStat;
      if (rsStat) cycleStats.slewRateRise = rsStat;
    }
    if (fallTimes.length > 0) {
      fallTime = fallTimes.reduce((a, b) => a + b, 0) / fallTimes.length;
      slewRateFall = fallSlews.reduce((a, b) => a + b, 0) / fallSlews.length;
      const ftStat = summarizeCycleDistribution(fallTimes);
      const fsStat = summarizeCycleDistribution(fallSlews);
      if (ftStat) cycleStats.fallTime = ftStat;
      if (fsStat) cycleStats.slewRateFall = fsStat;
    }
  }

  return {
    channelId: channel.id,
    channelName: channel.name,
    unit: channel.unit,
    gate,
    sampleCount: validCount,
    timeStart,
    timeEnd,
    max,
    min,
    average,
    absAverage,
    rms,
    vpp,
    peak,
    vtop,
    vbase,
    overshoot,
    undershoot,
    period,
    frequency,
    dutyCycle,
    maxDutyCycle,
    minDutyCycle,
    riseTime,
    fallTime,
    slewRateRise,
    slewRateFall,
    posWidth,
    negWidth,
    cycleCount,
    cycleStats,
    valid: validCount >= 2,
    status: validCount >= 2 ? 'OK' : 'INSUFFICIENT_DATA',
    coveragePct,
    gapCount,
    invalidSampleCount,
    statusMessage: statusNotes.length > 0 ? statusNotes.join(' ') : undefined,
  };
}

function aggregateTimeWeightedMean(
  t: Float64Array,
  v: Float32Array,
  gapThreshold: number
): number | null {
  let trapSum = 0;
  let totalDt = 0;
  for (let i = 1; i < Math.min(t.length, v.length); i++) {
    const dt = t[i] - t[i - 1];
    if (!(dt > 0) || dt > gapThreshold || !Number.isFinite(v[i - 1]) || !Number.isFinite(v[i])) continue;
    trapSum += 0.5 * (v[i - 1] + v[i]) * dt;
    totalDt += dt;
  }
  return totalDt > 0 ? trapSum / totalDt : null;
}

/**
 * Evaluates a user-defined extensible custom metric safely using mathParser AST,
 * returning structured status and failure reason for UI diagnostics.
 */
export function evaluateCustomMeasurementDetailed(
  def: CustomMeasurementDefinition,
  channel: WaveformChannel,
  meas: ChannelMeasurements,
  gate: MeasurementGate,
  viewIndices: { startIndex: number; endIndex: number },
  cursors: CursorsState,
  viewTimeBounds?: { tStart: number; tEnd: number }
): CustomMeasurementDetailedResult {
  try {
    const series = getAnalyticalSeries(channel);
    const integrity = validateChannelIntegrity(channel, 1, series.gapFactor);
    if (!integrity.valid) {
      return {
        value: null,
        valid: false,
        status: 'INVALID',
        reason: integrity.invalidReason || 'Channel failed integrity validation.',
      };
    }

    let tRaw = channel.t;
    let vRaw = channel.v;
    let gapThreshold = integrity.timebase.gapThresholdSec;
    let usingRawSeries = false;
    if (series.isRaw) {
      const rawTb = inspectTimebase(series.t, 0, series.t.length - 1, series.gapFactor);
      if (rawTb.monotonic) {
        tRaw = series.t;
        vRaw = series.v;
        gapThreshold = rawTb.gapThresholdSec;
        usingRawSeries = true;
      }
    }

    let effectiveViewTimeBounds = viewTimeBounds;
    if (gate === 'view' && !effectiveViewTimeBounds && usingRawSeries) {
      const dispLen = channel.t.length;
      if (
        dispLen === 0 ||
        viewIndices.endIndex < 0 ||
        viewIndices.startIndex >= dispLen ||
        viewIndices.endIndex < viewIndices.startIndex
      ) {
        return {
          value: null,
          valid: false,
          status: 'NO_OVERLAP',
          reason: 'Selected view index window has no overlap with waveform.',
        };
      }
      const sDisp = Math.max(0, viewIndices.startIndex);
      const eDisp = Math.min(dispLen - 1, viewIndices.endIndex);
      effectiveViewTimeBounds = { tStart: channel.t[sDisp], tEnd: channel.t[eDisp] };
    }

    const totalN = tRaw.length;
    const isAC = channel.coupling === 'AC';
    const isInv = !!channel.inverted;
    const cachedMean = isAC ? computeChannelMean(channel) : 0;
    const valAtRaw = (idx: number) => {
      let val = vRaw[idx];
      if (isNaN(val)) return NaN;
      if (isAC) val -= cachedMean;
      if (isInv) val = -val;
      return val;
    };

    const gated = extractGatedSamples(
      tRaw,
      valAtRaw,
      totalN,
      gate,
      viewIndices,
      cursors,
      gapThreshold,
      effectiveViewTimeBounds
    );
    if (!gated.hasOverlap) {
      return {
        value: null,
        valid: false,
        status: gated.status,
        reason: gated.reason || 'No overlap with gated window.',
      };
    }

    const sliceT = gated.t;
    const sliceV = gated.v;
    const sliceLen = sliceT.length;

    const sliceChannel: WaveformChannel = {
      ...channel,
      id: '__x__',
      name: 'x',
      coupling: 'DC',
      inverted: false,
      t: sliceT,
      v: sliceV,
      rawT: undefined,
      rawV: undefined,
      metadata: {
        ...channel.metadata,
        resampledFromNonUniform: false,
      },
    };

    const scalarVars: Record<string, number> = {
      vmax: meas.max ?? NaN,
      vmin: meas.min ?? NaN,
      vpp: meas.vpp ?? NaN,
      vmean: meas.average ?? NaN,
      absmean: meas.absAverage ?? NaN,
      vrms: meas.rms ?? NaN,
      vtop: meas.vtop ?? NaN,
      vbase: meas.vbase ?? NaN,
      overshoot: meas.overshoot ?? NaN,
      undershoot: meas.undershoot ?? NaN,
      freq: meas.frequency ?? NaN,
      period: meas.period ?? NaN,
      rise: meas.riseTime ?? NaN,
      fall: meas.fallTime ?? NaN,
      dvdt_rise: meas.slewRateRise ?? NaN,
      dvdt_fall: meas.slewRateFall ?? NaN,
      poswidth: meas.posWidth ?? NaN,
      negwidth: meas.negWidth ?? NaN,
      duty: meas.dutyCycle ?? NaN,
      maxduty: meas.maxDutyCycle ?? NaN,
      minduty: meas.minDutyCycle ?? NaN,
      peak: meas.peak ?? NaN,
      crest: meas.rms && meas.rms > 0 ? (meas.peak ?? NaN) / meas.rms : NaN,
    };

    const channelsMap: Record<string, WaveformChannel> = {
      __x__: sliceChannel,
    };
    const aliases = { X: '__x__', V: '__x__' };
    const tokens = tokenizeMath(def.expression, aliases, channelsMap);
    const rpn = toRPN(tokens);
    const dt = channel.dt || (sliceLen > 1 ? (sliceT[sliceLen - 1] - sliceT[0]) / (sliceLen - 1) : 1e-4);
    const outArr = evaluateRPN(rpn, channelsMap, aliases, sliceLen, dt, sliceT, scalarVars, gapThreshold);
    const meanVal = aggregateTimeWeightedMean(sliceT, outArr, gapThreshold);
    if (meanVal === null || !Number.isFinite(meanVal)) {
      return {
        value: null,
        valid: false,
        status: 'INSUFFICIENT_DATA',
        reason: 'Custom expression produced no continuous finite output interval.',
      };
    }
    return { value: meanVal, valid: true, status: 'OK' };
  } catch (err: any) {
    return {
      value: null,
      valid: false,
      status: 'EVAL_ERROR',
      reason: err?.message || 'Custom measurement expression failed.',
    };
  }
}

/**
 * Evaluates a user-defined extensible custom metric safely using mathParser AST.
 * Supports built-in metric variables (vmax, vmin, vpp, vmean, absmean, vrms, vtop, vbase,
 * overshoot, freq, period, rise, fall, poswidth, negwidth, duty, maxduty, minduty, peak)
 * as well as gated signal vectors x / v (e.g. "mean(abs(x)^2)", "peak/vrms").
 */
export function evaluateCustomMeasurement(
  def: CustomMeasurementDefinition,
  channel: WaveformChannel,
  meas: ChannelMeasurements,
  gate: MeasurementGate,
  viewIndices: { startIndex: number; endIndex: number },
  cursors: CursorsState,
  viewTimeBounds?: { tStart: number; tEnd: number }
): number | null {
  return evaluateCustomMeasurementDetailed(
    def,
    channel,
    meas,
    gate,
    viewIndices,
    cursors,
    viewTimeBounds
  ).value;
}
