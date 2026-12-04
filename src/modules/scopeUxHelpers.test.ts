import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeUnitPaneGroups,
  shouldAutoUnitGroup,
  shouldDefaultToResample,
  reorderDrawOrder,
  computeCursorChannelReadouts,
  computeEditCursorShiftDeltas,
  groupDynoPointsBySpeed,
  resolveTabLayoutMode,
} from './scopeUxHelpers';
import { getSubplotRects } from './oscilloscopeScale';
import { SamplingMetadata, TabState, WaveformChannel } from '../types/models';

function makeChannel(
  id: string,
  name: string,
  unit: string,
  values: number[],
  times?: number[],
  visible: boolean = true
): WaveformChannel {
  const t = new Float64Array(times || values.map((_, i) => i * 0.001));
  const v = new Float32Array(values);
  return {
    id,
    name,
    unit,
    color: '#0284c7',
    visible,
    t,
    v,
    vMin: Math.min(...values),
    vMax: Math.max(...values),
    fs: 1000,
    dt: 0.001,
    isMath: false,
    sourceChannelIds: [],
    metadata: {
      originalSampleCount: values.length,
      originalTimeStart: t[0] ?? 0,
      originalTimeEnd: t[t.length - 1] ?? 0,
      isUniformSampling: true,
      nominalDt: 0.001,
      medianDt: 0.001,
      meanDt: 0.001,
      minDt: 0.001,
      maxDt: 0.001,
      jitterRms: 0,
      jitterMax: 0,
      droppedSamples: 0,
      invalidSamples: 0,
      sampleRate: 1000,
      qualityStatus: 'uniform',
      gapCount: 0,
      gapIndices: [],
    },
  };
}

test('BLDC dataset auto-groups 3-phase currents together while splitting Vbus, Hall, and Temp', () => {
  const ia = makeChannel('ch1', 'Ia', 'A', [0, 10, 0]);
  const ib = makeChannel('ch2', 'Ib', 'A', [-5, 5, -5]);
  const ic = makeChannel('ch3', 'Ic', 'A', [5, -15, 5]);
  const vbus = makeChannel('ch4', 'Vbus', 'V', [48, 47.8, 48.1]);
  const hall = makeChannel('ch5', 'Hall_A', 'V', [0, 5, 0]);
  const temp = makeChannel('ch6', 'Temp_MOS', '°C', [55, 55.2, 55.4]);

  const channels = [ia, ib, ic, vbus, hall, temp];
  assert.equal(shouldAutoUnitGroup(channels), true);

  const groups = computeUnitPaneGroups(channels);
  assert.equal(groups.length, 4);
  assert.deepEqual(
    groups.map((g) => g.channels.map((c) => c.name)),
    [['Ia', 'Ib', 'Ic'], ['Vbus'], ['Hall_A'], ['Temp_MOS']]
  );

  const plotArea = { x: 60, y: 20, width: 800, height: 400 };
  const rects = getSubplotRects(plotArea, channels, true, 'unit-group');
  assert.equal(rects.length, 6);

  // Ia, Ib, Ic share identical pane 0 coordinates
  assert.equal(rects[0].paneIndex, 0);
  assert.equal(rects[1].paneIndex, 0);
  assert.equal(rects[2].paneIndex, 0);
  assert.deepEqual(rects[0].area, rects[1].area);
  assert.deepEqual(rects[1].area, rects[2].area);

  // Vbus, Hall, Temp get distinct panes 1, 2, 3
  assert.equal(rects[3].paneIndex, 1);
  assert.equal(rects[4].paneIndex, 2);
  assert.equal(rects[5].paneIndex, 3);
  assert.ok(rects[3].area.y > rects[0].area.y);
  assert.ok(rects[4].area.y > rects[3].area.y);
  assert.ok(rects[5].area.y > rects[4].area.y);
});

test('Same-unit channels do not trigger unnecessary unit-group splitting', () => {
  const ch1 = makeChannel('ch1', 'Ia', 'A', [0, 1]);
  const ch2 = makeChannel('ch2', 'Ib', 'A', [1, 0]);
  assert.equal(shouldAutoUnitGroup([ch1, ch2]), false);
});

test('shouldDefaultToResample returns false for uniform sampling and true for non-uniform / severe jitter', () => {
  const baseMeta: SamplingMetadata = {
    isUniformSampling: true,
    originalSampleCount: 1000,
    sampleRate: 10000,
    nominalDt: 1e-4,
    medianDt: 1e-4,
    meanDt: 1e-4,
    minDt: 1e-4,
    maxDt: 1e-4,
    jitterRms: 0.0,
    jitterMax: 0.0,
    droppedSamples: 0,
    invalidSamples: 0,
    gapCount: 0,
    gapIndices: [],
    duplicateTimeCount: 0,
    nonMonotonicCount: 0,
    originalTimeStart: 0,
    originalTimeEnd: 0.1,
    qualityStatus: 'uniform',
  };

  assert.equal(shouldDefaultToResample(baseMeta), false);
  assert.equal(
    shouldDefaultToResample({ ...baseMeta, isUniformSampling: false, qualityStatus: 'non-uniform' }),
    true
  );
  assert.equal(
    shouldDefaultToResample({ ...baseMeta, isUniformSampling: false, qualityStatus: 'severe-jitter' }),
    true
  );
  assert.equal(shouldDefaultToResample(undefined), false);
});

test('reorderDrawOrder moves dragged channel cleanly and preserves order of remaining channels', () => {
  const order = ['ch1', 'ch2', 'ch3', 'ch4'];
  assert.deepEqual(reorderDrawOrder(order, 'ch4', 'ch2'), ['ch1', 'ch4', 'ch2', 'ch3']);
  assert.deepEqual(reorderDrawOrder(order, 'ch1', 'ch3'), ['ch2', 'ch3', 'ch1', 'ch4']);
  assert.equal(reorderDrawOrder(order, 'ch2', 'ch2'), null);
  assert.equal(reorderDrawOrder(order, 'missing', 'ch2'), null);
});

test('computeCursorChannelReadouts returns accurate X1, X2, and ΔY values across visible channels', () => {
  const chA = makeChannel('ch1', 'Ia', 'A', [0, 10, 20], [0, 1, 2], true);
  const chB = makeChannel('ch2', 'Vbus', 'V', [48, 46, 44], [0, 1, 2], true);
  const chHidden = makeChannel('ch3', 'Hidden', 'V', [1, 2, 3], [0, 1, 2], false);

  const tab = {
    id: 't1',
    fileName: 'test.csv',
    channels: { ch1: chA, ch2: chB, ch3: chHidden },
    drawOrder: ['ch1', 'ch2', 'ch3'],
    activeChannelId: 'ch1',
    separateView: false,
    plotMode: 'time',
    view: { startIndex: 0, endIndex: 2 },
    cursors: { enabled: true, mode: 'x', x1: 0.5, x2: 1.5, y1: null, y2: null, trackingChannel: 'ch1' },
    annotations: [],
    fftOptions: { window: 'hann', scale: 'db', zeroPadding: 1, removeDC: true, range: 'view' },
  } as unknown as TabState;

  const rows = computeCursorChannelReadouts(tab, 0.5, 1.5);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'Ia');
  assert.ok(Math.abs((rows[0].v1 ?? 0) - 5) < 1e-5);
  assert.ok(Math.abs((rows[0].v2 ?? 0) - 15) < 1e-5);
  assert.ok(Math.abs((rows[0].delta ?? 0) - 10) < 1e-5);

  assert.equal(rows[1].name, 'Vbus');
  assert.ok(Math.abs((rows[1].v1 ?? 0) - 47) < 1e-5);
  assert.ok(Math.abs((rows[1].v2 ?? 0) - 45) < 1e-5);
  assert.ok(Math.abs((rows[1].delta ?? 0) - -2) < 1e-5);
});

test('groupDynoPointsBySpeed segments operating points cleanly into speed bands without sawtooth merging', () => {
  const pts = [
    { nRpm: 500, tNm: 0.05 },
    { nRpm: 504, tNm: 0.12 },
    { nRpm: 498, tNm: 0.20 },
    { nRpm: 1000, tNm: 0.05 },
    { nRpm: 1005, tNm: 0.15 },
    { nRpm: 1500, tNm: 0.08 },
    { nRpm: 1510, tNm: 0.18 },
  ];
  const groups = groupDynoPointsBySpeed(pts);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].startIndex, 0);
  assert.equal(groups[0].endIndex, 2);
  assert.equal(groups[1].startIndex, 3);
  assert.equal(groups[1].endIndex, 4);
  assert.equal(groups[2].startIndex, 5);
  assert.equal(groups[2].endIndex, 6);
  assert.ok(Math.abs(groups[0].speedLabelRpm - 501) <= 2);
  assert.ok(Math.abs(groups[1].speedLabelRpm - 1003) <= 2);
  assert.ok(Math.abs(groups[2].speedLabelRpm - 1505) <= 2);
});

test('resolveTabLayoutMode preserves backward compatibility with legacy separateView boolean', () => {
  assert.equal(resolveTabLayoutMode({ separateView: false }), 'overlap');
  assert.equal(resolveTabLayoutMode({ separateView: true }), 'separate');
  assert.equal(resolveTabLayoutMode({ separateView: true, layoutMode: 'unit-group' }), 'unit-group');
});

test('computeEditCursorShiftDeltas extracts X and Y cursor spans accurately across modes', () => {
  const chA = makeChannel('ch1', 'Ia', 'A', [0, 10, 20], [0, 0.005, 0.01], true);
  const chB = makeChannel('ch2', 'Vbus', 'V', [48, 46, 44], [0, 0.005, 0.01], true);
  const makeTab = (cursors: TabState['cursors']): TabState =>
    ({
      id: 't1',
      fileName: 'test.csv',
      channels: { ch1: chA, ch2: chB },
      drawOrder: ['ch1', 'ch2'],
      activeChannelId: 'ch1',
      separateView: false,
      plotMode: 'time',
      view: { startIndex: 0, endIndex: 2 },
      cursors,
      annotations: [],
      fftOptions: { window: 'hann', scale: 'db', zeroPadding: 1, removeDC: true, range: 'view' },
    }) as unknown as TabState;

  // Off mode -> neither X nor Y active
  const off = computeEditCursorShiftDeltas(
    makeTab({ enabled: false, mode: 'xy', x1: 0.001, x2: 0.004, y1: 1, y2: 5, trackingChannel: 'ch1' })
  );
  assert.equal(off.hasX, false);
  assert.equal(off.hasY, false);

  // X-only mode -> dx active, dy inactive
  const xOnly = computeEditCursorShiftDeltas(
    makeTab({ enabled: true, mode: 'x', x1: 0.002, x2: 0.007, y1: 1, y2: 5, trackingChannel: 'ch1' })
  );
  assert.equal(xOnly.hasX, true);
  assert.ok(Math.abs((xOnly.dxAbs ?? 0) - 0.005) < 1e-12);
  assert.equal(xOnly.hasY, false);

  // XY mode -> both dx and dy active, with unit from tracking channel
  const xy = computeEditCursorShiftDeltas(
    makeTab({ enabled: true, mode: 'xy', x1: 0.008, x2: 0.002, y1: 48, y2: 45.5, trackingChannel: 'ch2' }),
    'ch2'
  );
  assert.equal(xy.hasX, true);
  assert.ok(Math.abs((xy.dxAbs ?? 0) - 0.006) < 1e-12);
  assert.ok(Math.abs((xy.dxSigned ?? 0) - -0.006) < 1e-12);
  assert.equal(xy.hasY, true);
  assert.ok(Math.abs((xy.dyAbs ?? 0) - 2.5) < 1e-12);
  assert.ok(Math.abs((xy.dySigned ?? 0) - -2.5) < 1e-12);
  assert.equal(xy.yUnit, 'V');
  assert.equal(xy.ySource, 'y-cursor');

  // Track mode -> both dx and sampled dy from target channel
  const track = computeEditCursorShiftDeltas(
    makeTab({ enabled: true, mode: 'track', x1: 0.0025, x2: 0.0075, y1: null, y2: null, trackingChannel: 'ch1' }),
    'ch1'
  );
  assert.equal(track.hasX, true);
  assert.ok(Math.abs((track.dxAbs ?? 0) - 0.005) < 1e-12);
  assert.equal(track.hasY, true);
  assert.ok(Math.abs((track.dyAbs ?? 0) - 10) < 1e-5);
  assert.equal(track.ySource, 'track');
  assert.equal(track.yUnit, 'A');
});

