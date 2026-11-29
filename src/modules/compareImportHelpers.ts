/**
 * Waveform Viewer Pro - Pre-Compare Import Helpers
 * Pure helpers for configuration-aware deduplication, trace disambiguation,
 * monotonic sanitization, and sampling-rate/resampling application for Compare imports.
 */

import { WaveformChannel } from '../types/models';
import { formatEng } from '../engine/canvasRenderer';
import { analyzeSamplingQuality } from './qualityCheck';
import { resampleUniform } from './resampler';
import { selectArrayByIndices, selectTimeDecimationIndices } from './timeDecimator';
import { sanitizeMonotonicChannel } from './waveformCompare';

export interface CompareImportConfigMeta {
  sheetName?: string;
  timeUnit?: string;
  sampleRateOverrideHz?: number | null;
  resample?: boolean;
  explicitTimeConfig?: boolean;
}

const SUPPORTED_COMPARE_EXTENSIONS = new Set([
  'csv',
  'txt',
  'wfm',
  'raw',
  'xlsx',
  'xls',
  'xlsm',
  'xlsb',
]);

export function getFileExtensionLower(fileName: string): string {
  const parts = (fileName || '').trim().toLowerCase().split('.');
  return parts.length > 1 ? parts[parts.length - 1] : '';
}

export function isSupportedCompareFileName(fileName: string): boolean {
  return SUPPORTED_COMPARE_EXTENSIONS.has(getFileExtensionLower(fileName));
}

export function buildCompareEntryFingerprint(
  fileFingerprint: string,
  channelKey: string,
  meta: CompareImportConfigMeta = {}
): string {
  const sheetPart = meta.sheetName ? meta.sheetName : '';
  const unitPart = meta.timeUnit || 'native';
  const ratePart =
    typeof meta.sampleRateOverrideHz === 'number' && isFinite(meta.sampleRateOverrideHz) && meta.sampleRateOverrideHz > 0
      ? meta.sampleRateOverrideHz.toPrecision(6)
      : 'auto';
  const resamplePart = meta.resample ? 'resample' : 'orig';
  return `${fileFingerprint}::${sheetPart}::${channelKey}::${unitPart}::${ratePart}::${resamplePart}`;
}

export function buildCompareEntryLabel(
  fileName: string,
  channelName: string,
  totalChannelsInSource: number,
  meta: CompareImportConfigMeta = {},
  existingLabels: Iterable<string> = []
): string {
  const shortFile = fileName.replace(/\.[^.]+$/, '');
  const baseRoot = meta.sheetName ? `${shortFile}[${meta.sheetName}]` : shortFile;
  const base = totalChannelsInSource > 1 ? `${baseRoot}:${channelName}` : baseRoot;

  const existingSet = new Set<string>();
  for (const lbl of existingLabels) existingSet.add(lbl);

  const qualifiers: string[] = [];
  if (typeof meta.sampleRateOverrideHz === 'number' && isFinite(meta.sampleRateOverrideHz) && meta.sampleRateOverrideHz > 0) {
    qualifiers.push(`@${formatEng(meta.sampleRateOverrideHz, 'Sa/s', 2)}`);
  }
  if (meta.resample) {
    qualifiers.push('重采样');
  }

  // Only append qualifier tags if explicitly overridden or if base collides with an existing entry
  let candidate =
    qualifiers.length > 0 && (meta.explicitTimeConfig || existingSet.has(base))
      ? `${base} (${qualifiers.join(' · ')})`
      : base;

  if (!existingSet.has(candidate)) {
    return candidate;
  }

  if (meta.timeUnit && !candidate.includes(meta.timeUnit)) {
    const withUnit = `${candidate} [${meta.timeUnit}]`;
    if (!existingSet.has(withUnit)) return withUnit;
    candidate = withUnit;
  }

  let suffix = 2;
  while (existingSet.has(`${candidate} #${suffix}`)) {
    suffix++;
  }
  return `${candidate} #${suffix}`;
}

export function buildExternalRefDropdownLabel(
  sourceTag: 'File' | 'Excel' | 'Capture',
  fileName: string,
  channelName: string,
  unit: string,
  meta: CompareImportConfigMeta = {}
): string {
  const sheetPart = meta.sheetName ? ` / ${meta.sheetName}` : '';
  const ratePart =
    typeof meta.sampleRateOverrideHz === 'number' && isFinite(meta.sampleRateOverrideHz) && meta.sampleRateOverrideHz > 0
      ? ` @${formatEng(meta.sampleRateOverrideHz, 'Sa/s', 2)}`
      : '';
  const resamplePart = meta.resample ? ' · 重采样' : '';
  return `[${sourceTag}: ${fileName}${sheetPart}] ${channelName} (${unit || 'V'})${ratePart}${resamplePart}`;
}

/**
 * Applies optional sample-rate override (non-interpolating timestamp decimation when resample=false,
 * or uniform linear resampling when resample=true) on top of a monotonic-sanitized capture channel.
 */
export function applyCaptureSamplingOptions(
  inputChannel: WaveformChannel,
  opts: { sampleRateOverrideHz?: number | null; resample: boolean }
): WaveformChannel {
  const sanitized = sanitizeMonotonicChannel(inputChannel);
  const overrideFs =
    typeof opts.sampleRateOverrideHz === 'number' &&
    isFinite(opts.sampleRateOverrideHz) &&
    opts.sampleRateOverrideHz > 0
      ? opts.sampleRateOverrideHz
      : null;

  if (sanitized.t.length < 2) {
    return sanitized;
  }

  if (opts.resample) {
    const resampled = resampleUniform(sanitized.t, sanitized.v, {
      nominalDt: overrideFs ? 1 / overrideFs : undefined,
      allowGapInterpolation: false,
    });
    const quality = analyzeSamplingQuality(resampled.t);
    quality.resampledFromNonUniform = true;
    if (overrideFs !== null) quality.requestedSampleRateHz = overrideFs;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let i = 0; i < resampled.v.length; i++) {
      const y = resampled.v[i];
      if (!isFinite(y)) continue;
      if (y < vMin) vMin = y;
      if (y > vMax) vMax = y;
    }
    if (!isFinite(vMin) || !isFinite(vMax)) {
      vMin = sanitized.vMin;
      vMax = sanitized.vMax;
    }
    return {
      ...sanitized,
      t: resampled.t,
      v: resampled.v,
      rawT: sanitized.t,
      rawV: sanitized.v,
      fs: resampled.fs,
      dt: resampled.dt,
      vMin,
      vMax,
      metadata: quality,
    };
  }

  if (overrideFs !== null) {
    const keptIdx = selectTimeDecimationIndices(sanitized.t, overrideFs);
    if (keptIdx.length >= 2 && keptIdx.length < sanitized.t.length) {
      const nextT = selectArrayByIndices(sanitized.t, keptIdx);
      const nextV = selectArrayByIndices(sanitized.v, keptIdx);
      const quality = analyzeSamplingQuality(nextT);
      quality.requestedSampleRateHz = overrideFs;
      quality.sourceRowsDecimated = true;
      quality.decimatedSampleCount = sanitized.t.length - nextT.length;
      quality.droppedSamples += quality.decimatedSampleCount;
      let vMin = Infinity;
      let vMax = -Infinity;
      for (let i = 0; i < nextV.length; i++) {
        const y = nextV[i];
        if (!isFinite(y)) continue;
        if (y < vMin) vMin = y;
        if (y > vMax) vMax = y;
      }
      if (!isFinite(vMin) || !isFinite(vMax)) {
        vMin = sanitized.vMin;
        vMax = sanitized.vMax;
      }
      return {
        ...sanitized,
        t: nextT,
        v: nextV,
        rawT: sanitized.t,
        rawV: sanitized.v,
        fs: quality.sampleRate,
        dt: quality.nominalDt,
        vMin,
        vMax,
        metadata: quality,
      };
    }
  }

  return sanitized;
}
