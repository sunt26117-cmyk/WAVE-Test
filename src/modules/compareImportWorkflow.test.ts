import test from 'node:test';
import assert from 'node:assert/strict';
import type { WaveformChannel } from '../types/models';
import { previewCsv, parseFullCsv } from '../parsers/csvParser';
import {
  applyCaptureSamplingOptions,
  buildCompareEntryFingerprint,
  buildCompareEntryLabel,
  buildExternalRefDropdownLabel,
  isSupportedCompareFileName,
} from './compareImportHelpers';

function makeChannel(tArr: number[], vArr: number[], name = 'CH1', unit = 'V'): WaveformChannel {
  const t = new Float64Array(tArr);
  const v = new Float32Array(vArr);
  const dt = t.length > 1 ? (t[t.length - 1] - t[0]) / (t.length - 1) : 1e-6;
  return {
    id: 'ch1',
    name,
    unit,
    color: '#22d3ee',
    visible: true,
    t,
    v,
    rawT: new Float64Array(t),
    rawV: new Float32Array(v),
    fs: dt > 0 ? 1 / dt : null,
    dt: dt > 0 ? dt : null,
    isMath: false,
    sourceChannelIds: [],
    metadata: {
      originalSampleCount: t.length,
      originalTimeStart: t[0] ?? 0,
      originalTimeEnd: t[t.length - 1] ?? 0,
      isUniformSampling: true,
      nominalDt: dt,
      medianDt: dt,
      meanDt: dt,
      minDt: dt,
      maxDt: dt,
      jitterRms: 0,
      jitterMax: 0,
      droppedSamples: 0,
      invalidSamples: 0,
      sampleRate: dt > 0 ? 1 / dt : null,
      qualityStatus: 'uniform',
      gapCount: 0,
      gapIndices: [],
    },
    vMin: Math.min(...vArr),
    vMax: Math.max(...vArr),
    voltsPerDiv: 1,
    vOffset: 0,
    coupling: 'DC',
    inverted: false,
    showDiff: false,
  };
}

test('validates supported and unsupported compare file extensions', () => {
  assert.equal(isSupportedCompareFileName('capture.csv'), true);
  assert.equal(isSupportedCompareFileName('scope.TXT'), true);
  assert.equal(isSupportedCompareFileName('bench.wfm'), true);
  assert.equal(isSupportedCompareFileName('sim.raw'), true);
  assert.equal(isSupportedCompareFileName('multi_sheet.xlsx'), true);
  assert.equal(isSupportedCompareFileName('legacy.xls'), true);
  assert.equal(isSupportedCompareFileName('session.graphx'), false);
  assert.equal(isSupportedCompareFileName('image.png'), false);
});

test('produces configuration-aware fingerprints allowing re-import with different sheet, column, rate, or resample mode', () => {
  const baseFp = 'filehash_abc';
  const fpSheet1 = buildCompareEntryFingerprint(baseFp, 'CH1::c0', {
    sheetName: 'Sheet1',
    timeUnit: 's',
    sampleRateOverrideHz: null,
    resample: false,
  });
  const fpSheet2 = buildCompareEntryFingerprint(baseFp, 'CH1::c0', {
    sheetName: 'Sheet2',
    timeUnit: 's',
    sampleRateOverrideHz: null,
    resample: false,
  });
  const fpDifferentRate = buildCompareEntryFingerprint(baseFp, 'CH1::c0', {
    sheetName: 'Sheet1',
    timeUnit: 's',
    sampleRateOverrideHz: 10000,
    resample: false,
  });
  const fpResampled = buildCompareEntryFingerprint(baseFp, 'CH1::c0', {
    sheetName: 'Sheet1',
    timeUnit: 's',
    sampleRateOverrideHz: 10000,
    resample: true,
  });
  const fpExactDup = buildCompareEntryFingerprint(baseFp, 'CH1::c0', {
    sheetName: 'Sheet1',
    timeUnit: 's',
    sampleRateOverrideHz: null,
    resample: false,
  });

  assert.notEqual(fpSheet1, fpSheet2);
  assert.notEqual(fpSheet1, fpDifferentRate);
  assert.notEqual(fpDifferentRate, fpResampled);
  assert.equal(fpSheet1, fpExactDup);
});

test('disambiguates labels when re-importing the same file with different settings', () => {
  const first = buildCompareEntryLabel('motor.csv', 'Ids', 2, { resample: false }, []);
  assert.equal(first, 'motor:Ids');

  const secondRate = buildCompareEntryLabel(
    'motor.csv',
    'Ids',
    2,
    { sampleRateOverrideHz: 10000, resample: false, explicitTimeConfig: true },
    [first]
  );
  assert.ok(secondRate.includes('motor:Ids'));
  assert.ok(secondRate.includes('10'));

  const secondResample = buildCompareEntryLabel(
    'motor.csv',
    'Ids',
    2,
    { resample: true, explicitTimeConfig: true },
    [first, secondRate]
  );
  assert.ok(secondResample.includes('重采样'));

  const sheetLabel = buildCompareEntryLabel(
    'book.xlsx',
    'Vds',
    1,
    { sheetName: 'Run_B', resample: false },
    []
  );
  assert.equal(sheetLabel, 'book[Run_B]');

  const refDropdown = buildExternalRefDropdownLabel('Excel', 'book.xlsx', 'Vds', 'V', {
    sheetName: 'Run_B',
    sampleRateOverrideHz: 50000,
    resample: true,
  });
  assert.ok(refDropdown.includes('[Excel: book.xlsx / Run_B] Vds (V)'));
  assert.ok(refDropdown.includes('重采样'));
});

test('sanitizes non-monotonic timestamps and supports native, decimated, and uniformly resampled capture modes', () => {
  const rawT: number[] = [];
  const rawV: number[] = [];
  for (let i = 0; i < 100; i++) {
    rawT.push(i * 1e-5);
    rawV.push(Math.sin(2 * Math.PI * 1000 * i * 1e-5));
    if (i === 10) {
      rawT.push(i * 1e-5);
      rawV.push(rawV[rawV.length - 1]);
    }
  }
  const ch = makeChannel(rawT, rawV, 'Vds', 'V');

  const orig = applyCaptureSamplingOptions(ch, { sampleRateOverrideHz: null, resample: false });
  assert.equal(orig.t.length, 100);
  for (let i = 1; i < orig.t.length; i++) {
    assert.ok(orig.t[i] > orig.t[i - 1]);
  }

  const decimated = applyCaptureSamplingOptions(ch, { sampleRateOverrideHz: 1e4, resample: false });
  assert.ok(decimated.t.length < orig.t.length);
  assert.ok(decimated.t.length >= 9);
  assert.equal(decimated.metadata?.requestedSampleRateHz, 1e4);
  assert.equal(decimated.metadata?.sourceRowsDecimated, true);

  const resampled = applyCaptureSamplingOptions(ch, { sampleRateOverrideHz: 2e4, resample: true });
  assert.equal(resampled.metadata?.resampledFromNonUniform, true);
  assert.equal(resampled.metadata?.requestedSampleRateHz, 2e4);
  assert.ok(resampled.t.length >= 19);
  const dt0 = resampled.t[1] - resampled.t[0];
  assert.ok(Math.abs(dt0 - 5e-5) < 1e-7);
});

test('respects ignored columns and time unit when parsing CSV for compare mode', () => {
  const csv = [
    'time_ms,Vds,Ids,Temp',
    '0,0,0,25',
    '1,10,2,25.1',
    '2,20,4,25.2',
    '3,10,2,25.3',
    '4,0,0,25.4',
  ].join('\n');

  const prev = previewCsv(csv);
  prev.columnMappings.forEach((m) => {
    if (m.role !== 'time') {
      m.role = m.header === 'Ids' ? 'channel' : 'ignore';
    }
  });
  prev.timeUnit = 'ms';

  const parsed = parseFullCsv(csv, {
    delimiter: prev.delimiter,
    hasHeader: prev.hasHeader,
    skipLines: prev.skipLines,
    timeColIndex: prev.timeColIndex,
    timeUnit: prev.timeUnit,
    sampleRateOverrideHz: null,
    columnMappings: prev.columnMappings,
    resample: false,
    colors: ['#22d3ee', '#facc15'],
  });

  assert.equal(parsed.drawOrder.length, 1);
  const ch = parsed.channels[parsed.drawOrder[0]];
  assert.equal(ch.name, 'Ids');
  assert.ok(Math.abs(ch.t[ch.t.length - 1] - 0.004) < 1e-9);
});
