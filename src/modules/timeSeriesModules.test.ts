import test from 'node:test';
import assert from 'node:assert/strict';

import { WaveformChannel } from '../types/models';
import { analyzeSamplingQuality } from './qualityCheck';
import { evaluateMathExpression, previewMathExpression } from './mathParser';
import { formatMetricScalarValue } from '../engine/canvasRenderer';
import {
  CUSTOM_MEASUREMENT_PRESETS,
  MEASUREMENT_DEFINITIONS,
  computeMeasurements,
  evaluateCustomMeasurementDetailed,
} from './measurements';
import {
  alignAndInterpolateReference,
  computeWaveformCompareMetrics,
} from './waveformCompare';
import { evaluateGoldenTolerance, scanChannelAnomalies } from './anomalyScanner';
import { computeXYMetrics } from './xyAnalysis';
import {
  computePowerSummary,
  estimateElectricalAngleFromAlphaBeta,
} from './motorAnalysis';
import {
  computeClarkeFromChannels,
  computeInstantaneousPowerFromChannels,
  computeParkFromChannels,
} from './transforms';
import { alignChannelsToCommonTimebase } from './timeSync';
import {
  analyzeBldcHallCommutation,
  analyzePwmSwitchingAndDeadTime,
  analyzeThreePhaseBalance,
  analyzeTorqueAndCurrentRipple,
} from './bldcAnalysis';

function makeChannel(
  id: string,
  t: Float64Array,
  v: Float32Array,
  unit = 'V',
  name = id
): WaveformChannel {
  const metadata = analyzeSamplingQuality(t);
  const dt = metadata.nominalDt || (t.length >= 2 ? (t[t.length - 1] - t[0]) / (t.length - 1) : 1e-4);
  const fs = dt > 0 ? 1 / dt : 10000;
  return {
    id,
    name,
    unit,
    color: '#22d3ee',
    visible: true,
    t,
    v,
    fs,
    dt,
    vMin: -10,
    vMax: 10,
    voltsPerDiv: 2.5,
    vOffset: 0,
    coupling: 'DC',
    inverted: false,
    isMath: false,
    sourceChannelIds: [],
    metadata,
  };
}

// 1. Math: equal count & matching endpoints, different interior timestamps (no wrong index pairing)
test('Math: aligns channels with equal sample count and endpoints but shifted interior timestamps', () => {
  // CH1 uniform: 0, 0.25, 0.50, 0.75, 1.00 -> ramp v(t) = 10 * t
  const t1 = new Float64Array([0, 0.25, 0.5, 0.75, 1.0]);
  const v1 = new Float32Array([0, 2.5, 5.0, 7.5, 10.0]);
  // CH2 non-uniform (non-gap steps 0.15..0.35 <= 1.4x median dt): same linear ramp v(t) = 10 * t
  // At t=0.50, CH1 is 5.0 and time-interpolated CH2 is also 5.0 -> difference MUST be 0 (not 5.0 - 3.0 = 2.0!)
  const t2 = new Float64Array([0, 0.15, 0.3, 0.65, 1.0]);
  const v2 = new Float32Array([0, 1.5, 3.0, 6.5, 10.0]);

  const ch1 = makeChannel('ch1', t1, v1, 'V', 'CH1');
  const ch2 = makeChannel('ch2', t2, v2, 'V', 'CH2');
  const res = evaluateMathExpression('CH1 - CH2', { ch1, ch2 }, ['ch1', 'ch2']);

  assert.equal(res.v.length, 5);
  assert.ok(Math.abs(res.v[1]) < 1e-4, `Expected ~0 at index 1, got ${res.v[1]}`);
  assert.ok(Math.abs(res.v[2]) < 1e-4, `Expected ~0 at index 2, got ${res.v[2]}`);
  assert.ok(Math.abs(res.v[3]) < 1e-4, `Expected ~0 at index 3, got ${res.v[3]}`);
});

// 2. Math: NaN point interpolation propagates NaN (no one-sided bridge)
test('Math: interpolation across NaN propagates NaN instead of bridging from valid neighbor', () => {
  const t1 = new Float64Array([0, 0.1, 0.2, 0.3, 0.4]);
  const v1 = new Float32Array([1, 2, 3, 4, 5]);
  // t2 offset so every point in t1 falls between t2 samples; index 1 (t=0.15) is NaN
  const t2 = new Float64Array([0, 0.15, 0.25, 0.35, 0.45]);
  const v2 = new Float32Array([10, Number.NaN, 10, 10, 10]);

  const ch1 = makeChannel('ch1', t1, v1, 'V', 'CH1');
  const ch2 = makeChannel('ch2', t2, v2, 'V', 'CH2');
  const res = evaluateMathExpression('CH1 + CH2', { ch1, ch2 }, ['ch1', 'ch2']);

  assert.ok(Number.isFinite(res.v[0]), 't=0 should be finite');
  assert.ok(Number.isNaN(res.v[1]), 't=0.1 lies between finite and NaN, must be NaN');
  assert.ok(Number.isNaN(res.v[2]), 't=0.2 lies between NaN and finite, must be NaN');
  assert.ok(Number.isFinite(res.v[3]), 't=0.3 lies between finite samples, must be finite');
});

// 3. Math: mixed SI prefixes V + mV normalized accurately
test('Math: normalizes mixed SI units (2 V + 500 mV = 2.5 V)', () => {
  const t = new Float64Array([0, 0.01, 0.02, 0.03]);
  const chV = makeChannel('vch', t, new Float32Array([2, 2, 2, 2]), 'V', 'VCH');
  const chMv = makeChannel('mvch', t, new Float32Array([500, 500, 500, 500]), 'mV', 'MVCH');

  const res = evaluateMathExpression('VCH + MVCH', { vch: chV, mvch: chMv }, ['vch', 'mvch']);
  assert.equal(res.unit, 'V');
  assert.ok(Math.abs(res.v[0] - 2.5) < 1e-4, `Expected 2.5 V, got ${res.v[0]}`);
});

test('Math: every operator and function matches analytical ramp and angle references', () => {
  const t = Float64Array.of(0, 0.001, 0.002, 0.004, 0.005);
  const ramp = makeChannel('ramp', t, Float32Array.of(-2, 0, 2, 6, 8), 'V');
  const degrees = makeChannel('degrees', t, Float32Array.of(-45, 0, 30, 45, 60), 'deg');
  const current = makeChannel('current', t, new Float32Array(t.length).fill(500), 'mA');
  const right = makeChannel('right', t, new Float32Array(t.length).fill(4000), 'mV');
  const channels = { ramp, degrees, current, right };
  const drawOrder = Object.keys(channels);
  const check = (expression: string, unit: string, expected: number[]) => {
    const result = evaluateMathExpression(expression, channels, drawOrder);
    assert.equal(result.unit, unit, expression);
    assert.equal(result.v.length, expected.length, expression);
    expected.forEach((target, i) => {
      if (Number.isNaN(target)) assert.ok(Number.isNaN(result.v[i]), `${expression}[${i}]`);
      else assert.ok(Math.abs(result.v[i] - target) <= Math.max(1e-7, Math.abs(target) * 1e-7), `${expression}[${i}]: ${result.v[i]} vs ${target}`);
    });
  };
  const constTrace = (v: number) => new Array<number>(t.length).fill(v);
  check('+CH1 + CH4', 'V', [2, 4, 6, 10, 12]);
  check('-CH1 - 1', 'V', [1, -1, -3, -7, -9]);
  check('CH1 * CH3', 'W', [-1, 0, 1, 3, 4]);
  check('CH1 / CH3', 'Ω', [-4, 0, 4, 12, 16]);
  check('CH1^abs(-2)', 'V²', [4, 0, 4, 36, 64]);
  assert.equal(previewMathExpression('CH1^abs(-2)', channels, drawOrder).inferredUnit, 'V²');
  check('abs(CH1)', 'V', [2, 0, 2, 6, 8]);
  check('sqrt(CH1^2)', 'V', [2, 0, 2, 6, 8]);
  check('sin(CH2)', '', [-Math.SQRT1_2, 0, 0.5, Math.SQRT1_2, Math.sqrt(3) / 2]);
  check('cos(CH2)', '', [Math.SQRT1_2, 1, Math.sqrt(3) / 2, Math.SQRT1_2, 0.5]);
  check('tan(CH2)', '', [-1, 0, Math.sqrt(3) / 3, 1, Math.sqrt(3)]);
  check('mean(CH1)', 'V', constTrace(3));
  check('rms(CH1)', 'V', constTrace(Math.sqrt(52 / 3)));
  check('min(CH1)', 'V', constTrace(-2));
  check('max(CH1)', 'V', constTrace(8));
  check('diff(CH1)', 'V', [NaN, 2, 2, 4, 2]);
  check('deriv(CH1)', 'V/s', [NaN, 2000, 2000, 2000, 2000]);
  check('deriv(mean(CH1))', 'V/s', [NaN, 0, 0, 0, 0]);
  check('integ(CH1)', 'V·s', [0, -0.001, 0, 0.008, 0.015]);
  check('movavg(CH1, 0.0015)', 'V', [-2, -1, 0.5, 4.5, 6.5]);
  check('movrms(CH1, 0.0015)', 'V', [2, Math.sqrt(4 / 3), 1, Math.sqrt(21), Math.sqrt(43)]);
  check('hypot(CH1, CH4)', 'V', [Math.sqrt(20), 4, Math.sqrt(20), Math.sqrt(52), Math.sqrt(80)]);
  check('atan2(CH1, CH4)', 'rad', [-Math.atan(0.5), 0, Math.atan(0.5), Math.atan(1.5), Math.atan(2)]);
  check('1 / CH1', '1/V', [-0.5, NaN, 0.5, 1 / 6, 0.125]);
});

test('Math: moving windows, derivative and integration handle a recording gap', () => {
  const t = Float64Array.of(0, 1, 2, 10, 11);
  const ch = makeChannel('gapped', t, Float32Array.of(2, 2, 2, 8, 8));
  const calc = (expression: string) => Array.from(evaluateMathExpression(expression, { gapped: ch }, ['gapped']).v);
  assert.deepEqual(calc('movavg(CH1,1)'), [2, 2, 2, NaN, 8]);
  assert.deepEqual(calc('movrms(CH1,1)'), [2, 2, 2, NaN, 8]);
  assert.deepEqual(calc('diff(4)'), [NaN, 0, 0, NaN, 0]);
  assert.deepEqual(calc('integ(CH1)'), [0, 2, 4, NaN, 12]);
  const isolated = makeChannel('isolated', t, Float32Array.of(2, 2, NaN, 8, 8));
  assert.ok(Number.isNaN(evaluateMathExpression('CH1^0', { isolated }, ['isolated']).v[2]));
});

// 4. Math: cross-dimension V + A rejected
test('Math: rejects cross-dimension addition V + A', () => {
  const t = new Float64Array([0, 0.01, 0.02, 0.03]);
  const chV = makeChannel('vch', t, new Float32Array([5, 5, 5, 5]), 'V', 'VCH');
  const chI = makeChannel('ich', t, new Float32Array([2, 2, 2, 2]), 'A', 'ICH');

  assert.throws(() => evaluateMathExpression('VCH + ICH', { vch: chV, ich: chI }, ['vch', 'ich']), /量纲|单位/);
});

// 5. Measure: t/v length mismatch or duplicate timestamps rejected
test('Measure: rejects t/v length mismatch and duplicate timestamps fail-closed', () => {
  const chMismatch = makeChannel(
    'm1',
    new Float64Array([0, 0.01, 0.02, 0.03]),
    new Float32Array([1, 2, 3]),
    'V'
  );
  const resMismatch = computeMeasurements(
    chMismatch,
    'entire',
    { startIndex: 0, endIndex: 4 },
    { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
  );
  assert.equal(resMismatch.valid, false);
  assert.equal(resMismatch.rms, null);

  const chDup = makeChannel(
    'm2',
    new Float64Array([0, 0.01, 0.01, 0.03]),
    new Float32Array([1, 2, 3, 4]),
    'V'
  );
  const resDup = computeMeasurements(
    chDup,
    'entire',
    { startIndex: 0, endIndex: 4 },
    { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
  );
  assert.equal(resDup.valid, false);
  assert.equal(resDup.average, null);
});

// 6. Measure: out-of-range view/cursor window does NOT clamp to endpoints
test('Measure: out-of-record cursor or timeBounds window fails closed instead of clamping', () => {
  const t = new Float64Array([0, 0.001, 0.002, 0.003, 0.004]);
  const v = new Float32Array([5, 5, 5, 5, 5]);
  const ch = makeChannel('ch', t, v, 'V');

  const outCursor = computeMeasurements(
    ch,
    'cursors',
    { startIndex: 0, endIndex: 5 },
    { enabled: true, x1: 1.0, x2: 2.0, y1: null, y2: null, trackingChannel: 'ch' }
  );
  assert.equal(outCursor.valid, false);
  assert.equal(outCursor.sampleCount, 0);
  assert.equal(outCursor.average, null);

  const outViewBounds = computeMeasurements(
    ch,
    'view',
    { startIndex: 0, endIndex: 5 },
    { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null },
    { tStart: 0.5, tEnd: 0.6 }
  );
  assert.equal(outViewBounds.valid, false);
  assert.equal(outViewBounds.sampleCount, 0);
  assert.equal(outViewBounds.rms, null);
});

test('Measure: all built-in metrics and custom presets match an analytical PWM reference', () => {
  const t = Float64Array.from({ length: 401 }, (_, i) => i * 1e-6);
  const fallStarts = [34, 44, 54, 44];
  const v = Float32Array.from(t, (_, i) => {
    const phase = i % 100;
    const fall = fallStarts[Math.floor(i / 100)] ?? fallStarts[0];
    if (phase <= 10) return 0;
    if (phase < 12) return 5 * (phase - 10);
    if (phase === 15) return 12;
    if (phase <= fall) return 10;
    if (phase < fall + 4) return 10 - 2.5 * (phase - fall);
    if (phase === fall + 7) return -1;
    return 0;
  });
  const ch = makeChannel('reference_pwm', t, v);
  const view = { startIndex: 0, endIndex: t.length };
  const idle = { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null };
  const m = computeMeasurements(ch, 'entire', view, idle);
  // Per 100 µs period: the base pulse area is 350 V·µs, with +2 V·µs overdrive and -1 V·µs undershoot.
  // Integrating v² on each linear segment gives 3200 + 730/3 V²·µs per period on average.
  const rms = Math.sqrt((3200 + 730 / 3) / 100);
  const expected = {
    max: 12, min: -1, vpp: 13, average: 3.51, absAverage: 3.53, rms,
    vtop: 10, vbase: 0, overshoot: 20, undershoot: 10,
    frequency: 10000, period: 100e-6, riseTime: 1.6e-6, fallTime: 3.2e-6,
    slewRateRise: 5e6, slewRateFall: 2.5e6,
    posWidth: 35e-6, negWidth: 65e-6, dutyCycle: 35, maxDutyCycle: 45, minDutyCycle: 25,
  };
  assert.equal(m.cycleCount, 3);
  for (const { key } of MEASUREMENT_DEFINITIONS) {
    assert.ok(Object.hasOwn(expected, key), `Missing reference for ${key}`);
    const target = expected[key as keyof typeof expected];
    const actual = m[key];
    const tolerance = Math.max(1e-13, Math.abs(target) * 1e-9);
    assert.ok(typeof actual === 'number' && Math.abs(actual - target) <= tolerance, `${key}: ${actual} vs ${target}`);
  }

  const customExpected = { CF: 12 / rms, Vac_rms: Math.sqrt(rms * rms - 3.51 ** 2), FF: rms / 3.53, 'ΔDuty': 20, SlewSym: 2 };
  for (const preset of CUSTOM_MEASUREMENT_PRESETS) {
    assert.ok(Object.hasOwn(customExpected, preset.shortLabel), `Missing preset reference for ${preset.shortLabel}`);
    const target = customExpected[preset.shortLabel as keyof typeof customExpected];
    const custom = evaluateCustomMeasurementDetailed({ ...preset, id: preset.shortLabel }, ch, m, 'entire', view, idle);
    assert.ok(custom.valid && custom.value !== null && Math.abs(custom.value - target) <= Math.abs(target) * 1e-6,
      `${preset.shortLabel}: ${custom.value} vs ${target}`);
  }
});

test('Measure: constant traces and single pulses report only the timing they contain', () => {
  const t = Float64Array.from({ length: 101 }, (_, i) => i * 1e-6);
  const view = { startIndex: 0, endIndex: t.length };
  const idle = { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null };
  const dc = makeChannel('dc', t, new Float32Array(t.length).fill(-2));
  const dcResult = computeMeasurements(dc, 'entire', view, idle);
  assert.equal(dcResult.average, -2);
  assert.equal(dcResult.rms, 2);
  assert.equal(dcResult.absAverage, 2);
  for (const { key, group } of MEASUREMENT_DEFINITIONS) {
    if (group === 'timing') assert.equal(dcResult[key], null, key);
  }

  const pulse = makeChannel('single_pulse', t, Float32Array.from(t, (_, i) => i >= 10 && i < 50 ? 10 : 0));
  const m = computeMeasurements(pulse, 'entire', view, idle);
  assert.ok(m.posWidth !== null && Math.abs(m.posWidth - 40e-6) < 1e-12);
  for (const key of ['frequency', 'period', 'dutyCycle', 'maxDutyCycle', 'minDutyCycle'] as const) {
    assert.equal(m[key], null, key);
  }
});

test('Measure: uniformly sampled pulse uses physical duration in whole, view and cursor gates', () => {
  const ch = makeChannel('pulse', new Float64Array([0, 1, 2, 3]), new Float32Array([0, 0, 10, 0]));
  const view = { startIndex: 0, endIndex: 3 };
  const idle = { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null };
  const entire = computeMeasurements(ch, 'entire', view, idle);
  assert.equal(entire.average, 10 / 3);
  assert.ok(Math.abs(entire.rms! - Math.sqrt(200 / 9)) < 1e-9);

  const clipped = computeMeasurements(ch, 'view', view, idle, { tStart: 0, tEnd: 2 });
  assert.equal(clipped.average, 2.5);
  assert.ok(Math.abs(clipped.rms! - Math.sqrt(50 / 3)) < 1e-9);
  const custom = (expression: string) => evaluateCustomMeasurementDetailed(
    { id: expression, label: expression, shortLabel: expression, expression, unitType: 'signal' },
    ch, clipped, 'view', view, idle, { tStart: 0, tEnd: 2 }
  ).value;
  assert.equal(custom('mean(x)'), clipped.average);
  assert.ok(Math.abs(custom('rms(x)')! - clipped.rms!) < 1e-6);
  assert.ok(Math.abs(custom('crest')! - 10 / clipped.rms!) < 1e-6);

  const subSample = computeMeasurements(ch, 'cursors', view, { ...idle, enabled: true, x1: 1.75, x2: 1.25 });
  assert.equal(subSample.average, 5);
  assert.equal(subSample.coveragePct, 100);
  const dcTri = makeChannel('triangle', new Float64Array([0, 1, 2]), new Float32Array([0, 10, 0]));
  assert.equal(computeMeasurements(dcTri, 'entire', view, idle).average, 5);
  dcTri.coupling = 'AC';
  assert.equal(computeMeasurements(dcTri, 'entire', view, idle).average, 0);

  const bipolar = makeChannel('bipolar', new Float64Array([0, 1]), new Float32Array([-5, 5]));
  const measured = computeMeasurements(bipolar, 'entire', view, idle);
  assert.equal(measured.average, 0);
  assert.equal(measured.absAverage, 2.5);
  assert.equal(formatMetricScalarValue(0.5, 'signal', 'mV'), '500.000 µV');
});

test('Measure: time coverage accounts for gaps, clipping and isolated points', () => {
  const ch = makeChannel('gapped', new Float64Array([0, 1, 2, 10, 11]), new Float32Array([2, 2, 2, 8, 8]));
  const view = { startIndex: 0, endIndex: 5 };
  const cursors = { enabled: true, x1: -1, x2: 14, y1: null, y2: null, trackingChannel: null };
  const whole = computeMeasurements(ch, 'cursors', view, cursors);
  assert.equal(whole.average, 4);
  assert.equal(whole.gapCount, 1);
  assert.equal(whole.coveragePct, 20);

  const isolated = computeMeasurements(ch, 'cursors', view, { ...cursors, x1: 2, x2: 10 });
  assert.equal(isolated.max, 8);
  assert.equal(isolated.coveragePct, 0);
  assert.equal(isolated.average, null);
  assert.equal(isolated.rms, null);
  const zeroWidth = computeMeasurements(ch, 'cursors', view, { ...cursors, x1: 0.5, x2: 0.5 });
  assert.equal(zeroWidth.status, 'INSUFFICIENT_DATA');
  const yOnly = computeMeasurements(ch, 'cursors', view, { ...cursors, mode: 'y' });
  assert.equal(yOnly.status, 'NO_OVERLAP');
});

test('Math: mean and RMS match whole-record Measure on uniform and gapped captures', () => {
  const ch = makeChannel('pulse', new Float64Array([0, 1, 2]), new Float32Array([0, 0, 10]));
  const gapped = makeChannel('gapped', new Float64Array([0, 1, 2, 10, 11]), new Float32Array([2, 2, 2, 8, 8]));
  const idle = { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null };
  for (const channel of [ch, gapped]) {
    const view = { startIndex: 0, endIndex: channel.t.length };
    const m = computeMeasurements(channel, 'entire', view, idle);
    const calc = (expression: string) => evaluateMathExpression(expression, { [channel.id]: channel }, [channel.id]).v[0];
    assert.ok(Math.abs(calc('mean(CH1)') - m.average!) < 1e-6);
    assert.ok(Math.abs(calc('rms(CH1)') - m.rms!) < 1e-6);
    assert.equal(calc('rms(-4)'), 4);
  }
  const isolated = makeChannel('isolated', new Float64Array([0, 1, 2, 3]), new Float32Array([2, NaN, NaN, 8]));
  assert.ok(evaluateMathExpression('mean(CH1)', { isolated }, ['isolated']).v.every(Number.isNaN));
});

test('Measure: per-cycle RMS integrates between the two threshold crossings', () => {
  const t = Float64Array.from({ length: 11 }, (_, i) => i);
  const ch = makeChannel('uneven_rise', t, new Float32Array([0, 10, 10, 0, 0, 0, 1, 10, 10, 0, 0]));
  const view = { startIndex: 0, endIndex: 11 };
  const idle = { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null };
  const m = computeMeasurements(ch, 'entire', view, idle);
  const secondCrossing = 6 + 4 / 9;
  const expectedRms = Math.sqrt((175 / 6 + 100 + 100 / 3 + 1 / 3 + (31 / 3) * (4 / 9)) / (secondCrossing - 0.5));
  assert.equal(m.cycleCount, 1);
  assert.ok(Math.abs(m.frequency! - 1 / (secondCrossing - 0.5)) < 1e-9);
  assert.ok(Math.abs(m.cycleStats?.rms?.mean! - expectedRms) < 1e-9);
});

// 7. Measure: non-uniform continuous signal produces consistent time-weighted average and rms
test('Measure: non-uniform variable-step waveform computes accurate trapezoidal average and rms', () => {
  // Dense 0..0.1s @ dt=0.02 at V=4, sparser 0.1..0.4s @ dt=0.05 (<= 2.5x median dt) at V=0
  // Wait: put transition right at t=0.10 to 0.10? Linear step [4,4,4,4,4,4] then [0,0,0,0,0,0]
  // Exact integral V(t): 0..0.10s -> 4*0.10 = 0.40; trapezoid between 0.10(4) and 0.15(0) -> 0.5*4*0.05 = 0.10; total = 0.50 over 0.40s -> avg = 1.25
  const t = new Float64Array([0, 0.02, 0.04, 0.06, 0.08, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4]);
  const v = new Float32Array([4, 4, 4, 4, 4, 4, 0, 0, 0, 0, 0, 0]);
  const ch = makeChannel('nu', t, v, 'V');

  const m = computeMeasurements(
    ch,
    'entire',
    { startIndex: 0, endIndex: t.length },
    { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
  );
  assert.equal(m.valid, true);
  assert.ok(m.average !== null && Math.abs(m.average - 1.25) < 1e-4, `Expected avg 1.25, got ${m.average}`);
  assert.ok(m.rms !== null && Math.abs(m.rms - Math.sqrt(1.8666667 / 0.4)) < 1e-3);
});

// 8. Measure: 10x dt sampling gap does NOT fabricate cross-gap edges/periods or integrate across the gap
test('Measure: 10x dt sampling gap excludes gap from integrals and blocks fake cross-gap edges/periods', () => {
  // Segment 1: t = 0..5ms @ 1ms step, low (-5V) then high (+5V) with NO falling edge before gap
  // Gap: 5ms -> 50ms (45x dtMedian)
  // Segment 2: t = 50..55ms @ 1ms step, +5V -> -5V -> +5V? Actually put -5V throughout seg2 so seg1(high) -> seg2(low) would look like falling edge if bridged!
  const t = new Float64Array([
    0.0, 0.001, 0.002, 0.003, 0.004, 0.005, // seg 1: dt=1ms
    0.05, 0.051, 0.052, 0.053, 0.054, 0.055, // seg 2: dt=1ms (gap=45ms)
  ]);
  // seg 1: 0..2ms = 0V, 3..5ms = 4V; seg 2: 50..55ms = 4V
  // Without gap break, trapezoidal integral would integrate 4V across 45ms gap and report ~3.45V avg instead of actual ~3.2V or segmented period!
  // Better test: seg 1 ends at -5V, gap jumps from -5V to +5V, seg 2 stays +5V (0 transitions inside either segment -> MUST NOT detect any edge/frequency!)
  const vEdge = new Float32Array([
    -5, -5, -5, -5, -5, -5,
    5, 5, 5, 5, 5, 5,
  ]);
  const chGap = makeChannel('gap', t, vEdge, 'V');
  const m = computeMeasurements(
    chGap,
    'entire',
    { startIndex: 0, endIndex: t.length },
    { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
  );
  assert.equal(m.valid, true);
  assert.ok((m.gapCount || 0) >= 1, 'Should report detected sampling gap');
  assert.equal(m.riseTime, null, 'Must not fabricate rising edge across 45ms sampling gap');
  assert.equal(m.frequency, null, 'Must not fabricate frequency across sampling gap');
  // Segmented trapezoidal mean of -5V (5ms) and +5V (5ms) = 0V! (Cross-gap interpolation would stay 0 only symmetrically; asymmetric segs prove no gap integral)
  const tAsym = new Float64Array([0, 0.001, 0.002, 0.003, 0.05, 0.051, 0.052, 0.053]);
  const vAsym = new Float32Array([10, 10, 10, 10, 0, 0, 0, 0]);
  const chAsym = makeChannel('asym', tAsym, vAsym, 'V');
  const mAsym = computeMeasurements(
    chAsym,
    'entire',
    { startIndex: 0, endIndex: tAsym.length },
    { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
  );
  // Segment 1 (0..3ms, duration 3ms, val=10) area = 0.030; Segment 2 (50..53ms, duration 3ms, val=0) area = 0; integrated duration = 6ms -> avg = 5.0V (NOT 10*0.003 + 0.5*10*0.047 over 0.053s = 5.0 or biased!)
  // Make Seg 1 val=0 (3ms) and Seg 2 val=10 (3ms) with 47ms gap where naive gap integral adds 0.5*10*0.047 = 0.235 -> avg ~4.43 instead of 5.0, or Seg1 2ms vs Seg2 6ms:
  const tAsym2 = new Float64Array([0, 0.001, 0.002, 0.05, 0.051, 0.052, 0.053, 0.054, 0.055, 0.056]);
  const vAsym2 = new Float32Array([0, 0, 0, 10, 10, 10, 10, 10, 10, 10]);
  const chAsym2 = makeChannel('asym2', tAsym2, vAsym2, 'V');
  const mAsym2 = computeMeasurements(
    chAsym2,
    'entire',
    { startIndex: 0, endIndex: tAsym2.length },
    { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
  );
  // True active segments: 2ms at 0V + 6ms at 10V -> 0.06 / 0.008 = 7.5V (Bridging gap gives (0.06 + 0.5*10*0.048)/0.056 = 5.36V)
  assert.ok(mAsym2.average !== null && Math.abs(mAsym2.average - 7.5) < 0.05, `Expected segmented avg 7.5V, got ${mAsym2.average}`);
});

// 9. Compare: NaN in reference NOT bridged by valid neighbor & large gap skipped
test('Compare: NaN in reference propagates NaN and sampling gap skips interpolation', () => {
  const tTgt = new Float64Array([0, 0.001, 0.002, 0.003, 0.004, 0.02, 0.021, 0.022]);
  const vTgt = new Float32Array([1, 1, 1, 1, 1, 1, 1, 1]);
  const tRef = new Float64Array([0, 0.0015, 0.0025, 0.0035, 0.0045, 0.04, 0.041, 0.042]);
  const vRef = new Float32Array([1, Number.NaN, 1, 1, 1, 1, 1, 1]);

  const chTgt = makeChannel('tgt', tTgt, vTgt, 'V');
  const chRef = makeChannel('ref', tRef, vRef, 'V');

  const aligned = alignAndInterpolateReference(chTgt, chRef, 0, false, 1);
  assert.equal(aligned.valid, true);
  assert.ok(Number.isNaN(aligned.alignedRefV[1]), 'Interpolating beside NaN must remain NaN');
  assert.ok(Number.isNaN(aligned.alignedRefV[5]), 'Interpolating inside ref sampling gap (0.0045..0.04) must be NaN');
  assert.ok(aligned.gapSkippedCount > 0, 'Should count skipped gap samples');

  const metrics = computeWaveformCompareMetrics(chTgt, aligned.alignedRefV, false);
  assert.ok(metrics.invalidCount >= 2);
  assert.ok(metrics.coveragePct < 100);
});

// 10. Compare: V vs mV aligns accurately (RMSE ~ 0) while V vs A rejected as INVALID
test('Compare: scales V vs mV accurately and rejects V vs A as INVALID', () => {
  const t = new Float64Array([0, 0.001, 0.002, 0.003, 0.004]);
  const chTgt = makeChannel('tgt', t, new Float32Array([2, 2, 2, 2, 2]), 'V');
  const chRefMv = makeChannel('refMv', t, new Float32Array([2000, 2000, 2000, 2000, 2000]), 'mV');
  const chRefA = makeChannel('refA', t, new Float32Array([2, 2, 2, 2, 2]), 'A');

  const alignedMv = alignAndInterpolateReference(chTgt, chRefMv, 0, false, 1);
  assert.equal(alignedMv.valid, true);
  const metricsMv = computeWaveformCompareMetrics(chTgt, alignedMv.alignedRefV, false);
  assert.equal(metricsMv.valid, true);
  assert.ok(metricsMv.rmse !== null && metricsMv.rmse < 1e-4, `Expected RMSE ~ 0, got ${metricsMv.rmse}`);

  const alignedA = alignAndInterpolateReference(chTgt, chRefA, 0, false, 1);
  assert.equal(alignedA.valid, false);
  assert.equal(alignedA.status, 'INVALID');
});

// 11. Golden: reference with different rate / shifted refT aligns by time instead of array index
test('Golden: aligns refV along refT timebase rather than array index', () => {
  // 10-pt target ramp V = 10*t over [0, 0.9s]
  const tTgt = new Float64Array(10);
  const vTgt = new Float32Array(10);
  for (let i = 0; i < 10; i++) {
    tTgt[i] = i * 0.1;
    vTgt[i] = 10 * tTgt[i];
  }
  // 4-pt reference ramp V = 10*t over [0, 0.9s]
  const tRef = new Float64Array([0, 0.3, 0.6, 0.9]);
  const vRef = new Float32Array([0, 3.0, 6.0, 9.0]);

  const chTgt = makeChannel('g1', tTgt, vTgt, 'V');
  const res = evaluateGoldenTolerance(chTgt, {
    enabled: true,
    channelId: 'g1',
    mode: 'absolute',
    tolerance: 0.05,
    refT: tRef,
    refV: vRef,
    refUnit: 'V',
    refLabel: 'Golden4pt',
  });
  assert.equal(res.status, 'PASS');
  assert.equal(res.pass, true);
  assert.equal(res.violationCount, 0);
  assert.ok(res.maxDeviation < 1e-4);
});

// 12. Golden: zero overlap, low coverage, or all-NaN NEVER returns PASS
test('Golden: never returns PASS on zero overlap, low coverage, all-NaN, or invalid input', () => {
  const tTgt = new Float64Array([0, 0.01, 0.02, 0.03, 0.04, 0.05]);
  const vTgt = new Float32Array([1, 1, 1, 1, 1, 1]);
  const chTgt = makeChannel('g2', tTgt, vTgt, 'V');

  // Zero overlap
  const noOverlap = evaluateGoldenTolerance(chTgt, {
    enabled: true,
    channelId: 'g2',
    mode: 'absolute',
    tolerance: 0.5,
    refT: new Float64Array([1.0, 1.01, 1.02]),
    refV: new Float32Array([1, 1, 1]),
    refLabel: 'NoOverlap',
  });
  assert.equal(noOverlap.pass, false);
  assert.equal(noOverlap.status, 'INSUFFICIENT_DATA');

  // Insufficient coverage (1 out of 6 points finite -> 16.7% < 50%)
  const lowCov = evaluateGoldenTolerance(chTgt, {
    enabled: true,
    channelId: 'g2',
    mode: 'absolute',
    tolerance: 0.5,
    refV: new Float32Array([1, Number.NaN, Number.NaN, Number.NaN, Number.NaN, Number.NaN]),
    refLabel: 'LowCov',
  });
  assert.equal(lowCov.pass, false);
  assert.equal(lowCov.status, 'INSUFFICIENT_DATA');

  // All NaN
  const allNan = evaluateGoldenTolerance(chTgt, {
    enabled: true,
    channelId: 'g2',
    mode: 'absolute',
    tolerance: 0.5,
    refV: new Float32Array(6).fill(Number.NaN),
    refLabel: 'AllNaN',
  });
  assert.equal(allNan.pass, false);
  assert.notEqual(allNan.status, 'PASS');
});

// 12b. Golden defaults to 80% duration coverage; sample ratio is intentionally not used
test('Golden: default minimum coverage uses elapsed-time support, not raw sample ratio', () => {
  const t = new Float64Array(Array.from({ length: 10 }, (_, i) => i * 0.01));
  const v = new Float32Array(10).fill(1);
  const ref = new Float32Array(10).fill(1);
  for (let i = 7; i < 10; i++) ref[i] = Number.NaN;
  const result = evaluateGoldenTolerance(makeChannel('g80', t, v, 'V'), {
    enabled: true,
    channelId: 'g80',
    mode: 'absolute',
    tolerance: 0.1,
    refV: ref,
    refLabel: '70-percent-coverage',
  });
  assert.ok(Math.abs(result.coveragePct - (2 / 3) * 100) < 1e-9, `Expected time coverage 66.67%, got ${result.coveragePct}`);
  assert.equal(result.status, 'INSUFFICIENT_DATA');
  assert.equal(result.pass, false);
});

// 13. XY: cross-rate alignment & signed lead vs lag phase
test('XY: aligns cross-rate X/Y channels by time and distinguishes lead vs lag sign', () => {
  // X sampled at 500 Hz, Y sampled at 2000 Hz over 0.1s @ 50 Hz
  const nX = 51;
  const nY = 201;
  const tX = new Float64Array(nX);
  const vX = new Float32Array(nX);
  const tY = new Float64Array(nY);
  const vYLag = new Float32Array(nY);
  const vYLead = new Float32Array(nY);
  const w = 2 * Math.PI * 50;

  for (let i = 0; i < nX; i++) {
    tX[i] = i * 0.002;
    vX[i] = 5 * Math.sin(w * tX[i]);
  }
  for (let i = 0; i < nY; i++) {
    tY[i] = i * 0.0005;
    vYLag[i] = 5 * Math.sin(w * tY[i] - Math.PI / 6); // -30 deg lag -> CCW -> positive signed phase
    vYLead[i] = 5 * Math.sin(w * tY[i] + Math.PI / 6); // +30 deg lead -> CW -> negative signed phase
  }

  const chX = makeChannel('x', tX, vX, 'V');
  const chYLag = makeChannel('ylag', tY, vYLag, 'V');
  const chYLead = makeChannel('ylead', tY, vYLead, 'V');

  const resLag = computeXYMetrics(chX, chYLag, 0, nX);
  const resLead = computeXYMetrics(chX, chYLead, 0, nX);

  assert.equal(resLag.valid, true);
  assert.equal(resLead.valid, true);
  assert.ok(resLag.lissajousPhaseDeg !== null && Math.abs(resLag.lissajousPhaseDeg - 30) < 3, `Expected +30°, got ${resLag.lissajousPhaseDeg}`);
  assert.ok(resLead.lissajousPhaseDeg !== null && Math.abs(resLead.lissajousPhaseDeg + 30) < 3, `Expected -30°, got ${resLead.lissajousPhaseDeg}`);
  assert.ok(resLag.lissajousPhaseDeg! * resLead.lissajousPhaseDeg! < 0, 'Lead and lag must have opposite signs');
});

// 14. TimeSync / Anomaly / Transforms fail closed on invalid timebases or mismatched lengths
test('TimeSync & Transforms: reject mismatched lengths, non-monotonic timebases, and cross-dimension Clarke', () => {
  const badCh = makeChannel(
    'bad',
    new Float64Array([0, 0.02, 0.01, 0.03]),
    new Float32Array([1, 2, 3, 4]),
    'V'
  );
  const anomalies = scanChannelAnomalies(badCh, { highThreshold: 1.5 });
  assert.equal(anomalies.length, 0, 'Non-monotonic channel must fail closed in scanChannelAnomalies');

  const t = new Float64Array([0, 0.01, 0.02, 0.03]);
  const cRes = computeClarkeFromChannels(
    makeChannel('u', t, new Float32Array([1, 0, -1, 0]), 'V'),
    makeChannel('v', t, new Float32Array([0, 1, 0, -1]), 'A'),
    makeChannel('w', t, new Float32Array([-1, -1, 1, 1]), 'V')
  );
  assert.equal(cRes.valid, false);

  const pRes = computeInstantaneousPowerFromChannels(
    [makeChannel('u', t, new Float32Array([10, 10, 10, 10]), 'V')],
    [makeChannel('i', t, new Float32Array([500, 500, 500, 500]), 'mA')]
  );
  assert.equal(pRes.valid, true);
  assert.equal(pRes.siScaled, true);
  assert.ok(Math.abs(pRes.power[0] - 5.0) < 1e-4, '10 V * 500 mA must equal 5.0 W');
});

// 15. Motor/FOC: estimateElectricalAngleFromAlphaBeta throws on length mismatch and outputs NaN on invalid sample
test('Motor/FOC: estimateElectricalAngleFromAlphaBeta rejects mismatch and avoids NaN sample hold', () => {
  assert.throws(
    () => estimateElectricalAngleFromAlphaBeta(new Float32Array([1, 0]), new Float32Array([0])),
    /不一致/
  );
  const theta = estimateElectricalAngleFromAlphaBeta(
    new Float32Array([1, Number.NaN, 0]),
    new Float32Array([0, 1, 1])
  );
  assert.ok(Math.abs(theta[0]) < 1e-6);
  assert.ok(Number.isNaN(theta[1]), 'Invalid sample must produce NaN rather than holding previous theta');
  assert.ok(Math.abs(theta[2] - Math.PI / 2) < 1e-4);
});

// 16. Power: computePowerSummary breaks integrals across gaps, rejects mismatched/non-monotonic inputs, and never fakes 0W/0J
test('Power: computePowerSummary rejects invalid inputs, skips gaps, and refuses fake zero summary', () => {
  const mismatch = computePowerSummary(new Float64Array([0, 0.01, 0.02]), new Float32Array([10, 10]));
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.status, 'INVALID');
  assert.ok(Number.isNaN(mismatch.avgPowerW));

  const nonMono = computePowerSummary(
    new Float64Array([0, 0.02, 0.01, 0.03]),
    new Float32Array([10, 10, 10, 10])
  );
  assert.equal(nonMono.valid, false);
  assert.equal(nonMono.status, 'INVALID');

  const allNan = computePowerSummary(
    new Float64Array([0, 0.01, 0.02, 0.03]),
    new Float32Array([Number.NaN, Number.NaN, Number.NaN, Number.NaN])
  );
  assert.equal(allNan.valid, false);
  assert.equal(allNan.status, 'INSUFFICIENT_DATA');
  assert.ok(Number.isNaN(allNan.energyJ));

  // Segmented gap integration: 2ms @ 100W -> gap 50ms -> 6ms @ 0W => true avgPower = (0.200) / 0.008 = 25 W, energy = 0.2 J
  const tGap = new Float64Array([0, 0.001, 0.002, 0.05, 0.051, 0.052, 0.053, 0.054, 0.055, 0.056]);
  const pGap = new Float32Array([100, 100, 100, 0, 0, 0, 0, 0, 0, 0]);
  const gapSum = computePowerSummary(tGap, pGap);
  assert.equal(gapSum.valid, true);
  assert.equal(gapSum.skippedGapCount, 1);
  assert.ok(Math.abs(gapSum.energyJ - 0.2) < 1e-4, `Expected 0.2 J, got ${gapSum.energyJ}`);
  assert.ok(Math.abs(gapSum.avgPowerW - 25.0) < 0.2, `Expected 25.0 W, got ${gapSum.avgPowerW}`);
});

// 17. Math M-01..M-05: unary precedence, non-uniform mean/rms parity, diff/deriv NaN at index 0 & gap, trig/power units
test('Math M-01..M-05: precedence (-2^2=-4), non-uniform time-weighted mean/rms parity, deriv[0]=NaN, unit algebra', () => {
  const tUni = new Float64Array([0, 0.01, 0.02, 0.03]);
  const chV = makeChannel('mv', tUni, new Float32Array([2, 2, 2, 2]), 'V', 'VCH');
  const negPow = evaluateMathExpression('-2^2', { mv: chV }, ['mv']);
  assert.equal(negPow.v[0], -4, '-2^2 must evaluate as -(2^2) = -4');
  const parenPow = evaluateMathExpression('(-2)^2', { mv: chV }, ['mv']);
  assert.equal(parenPow.v[0], 4, '(-2)^2 must evaluate as +4');
  const negExp = evaluateMathExpression('2^-2', { mv: chV }, ['mv']);
  assert.ok(Math.abs(negExp.v[0] - 0.25) < 1e-6, '2^-2 must evaluate as 0.25');

  // M-04: power, sqrt, trig units & dimension rejection
  const vSq = evaluateMathExpression('VCH^2', { mv: chV }, ['mv']);
  assert.equal(vSq.unit, 'V²');
  const vSqrtSq = evaluateMathExpression('sqrt(VCH^2)', { mv: chV }, ['mv']);
  assert.equal(vSqrtSq.unit, 'V');
  assert.ok(Math.abs(vSqrtSq.v[0] - 2) < 1e-5);
  const chDeg = makeChannel('mdeg', tUni, new Float32Array([90, 90, 90, 90]), 'deg', 'DEG');
  const sinDeg = evaluateMathExpression('sin(DEG)', { mdeg: chDeg }, ['mdeg']);
  assert.ok(Math.abs(sinDeg.v[0] - 1) < 1e-5, 'sin(90 deg) must convert deg -> rad');
  assert.throws(() => evaluateMathExpression('sin(VCH)', { mv: chV }, ['mv']), /量纲|角度|单位/);

  // M-03: deriv/diff sets sample 0 to NaN and does not mask sampling gaps
  const tGap = new Float64Array([0, 0.001, 0.002, 0.02, 0.021]);
  const vRamp = new Float32Array([0, 1, 2, 20, 21]);
  const chRamp = makeChannel('mr', tGap, vRamp, 'V', 'RAMP');
  const deriv = evaluateMathExpression('deriv(RAMP)', { mr: chRamp }, ['mr']);
  assert.ok(Number.isNaN(deriv.v[0]), 'deriv[0] has no prior timestamp and must be NaN');
  assert.ok(Math.abs(deriv.v[1] - 1000) < 1e-1);
  assert.ok(Number.isNaN(deriv.v[3]), 'deriv across sampling gap must be NaN');

  // M-02: Math mean/rms matches Measure trapezoidal time-weighted mean/rms on non-uniform waveform
  const tNu = new Float64Array([0, 0.02, 0.04, 0.06, 0.08, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4]);
  const vNu = new Float32Array([4, 4, 4, 4, 4, 4, 0, 0, 0, 0, 0, 0]);
  const chNu = makeChannel('mnu', tNu, vNu, 'V', 'NU');
  const measNu = computeMeasurements(
    chNu,
    'entire',
    { startIndex: 0, endIndex: tNu.length },
    { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
  );
  const mathMean = evaluateMathExpression('mean(NU)', { mnu: chNu }, ['mnu']);
  const mathRms = evaluateMathExpression('rms(NU)', { mnu: chNu }, ['mnu']);
  assert.ok(measNu.average !== null && Math.abs(mathMean.v[0] - measNu.average) < 1e-4);
  assert.ok(measNu.rms !== null && Math.abs(mathRms.v[0] - measNu.rms) < 1e-4);
});

// 18. Measure ME-01..ME-06: exact boundary linear interpolation & structured custom measurement failure statuses
test('Measure ME-01..ME-06: boundary linear interpolation and structured custom measurement error statuses', () => {
  const t = new Float64Array([0, 1, 2, 3]);
  const v = new Float32Array([0, 10, 20, 30]);
  const ch = makeChannel('lin', t, v, 'V', 'LIN');
  // Window [0.5, 2.5]: values linearly interpolated to [5, 10, 20, 25], average over [0.5, 2.5] = 15
  const meas = computeMeasurements(
    ch,
    'cursors',
    { startIndex: 0, endIndex: 4 },
    { enabled: true, x1: 0.5, x2: 2.5, y1: null, y2: null, trackingChannel: 'lin' }
  );
  assert.equal(meas.valid, true);
  assert.ok(meas.min !== null && Math.abs(meas.min - 5) < 1e-4);
  assert.ok(meas.max !== null && Math.abs(meas.max - 25) < 1e-4);
  assert.ok(meas.average !== null && Math.abs(meas.average - 15) < 1e-4);

  // evaluateCustomMeasurementDetailed exposes NO_OVERLAP, INSUFFICIENT_DATA, INVALID, EVAL_ERROR
  const defOk = { id: 'c1', label: 'MeanSq', shortLabel: 'MeanSq', expression: 'mean(x^2)', unitType: 'custom' as const, customUnit: 'V^2' };
  const noOv = evaluateCustomMeasurementDetailed(
    defOk,
    ch,
    meas,
    'cursors',
    { startIndex: 0, endIndex: 4 },
    { enabled: true, x1: 10, x2: 20, y1: null, y2: null, trackingChannel: 'lin' }
  );
  assert.equal(noOv.valid, false);
  assert.equal(noOv.status, 'NO_OVERLAP');

  const badExpr = evaluateCustomMeasurementDetailed(
    { id: 'c2', label: 'Bad', shortLabel: 'Bad', expression: 'unknownFunc(x)', unitType: 'ratio' as const },
    ch,
    meas,
    'entire',
    { startIndex: 0, endIndex: 4 },
    { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
  );
  assert.equal(badExpr.valid, false);
  assert.equal(badExpr.status, 'EVAL_ERROR');
});

// 19. Analyze AN-01..AN-03 & AN-06..AN-12: Park frameType/deg/invalid angle, sync cap warning, Hall poles, PWM gap, Power E+/E-
test('Analyze AN-01..AN-12: Park angle guards, Hall pole validation, PWM gap reset, Power E+/E- split', () => {
  const n = 200;
  const t = Float64Array.from({ length: n }, (_, i) => i * 1e-4);
  const alpha = Float32Array.from(t, (x) => 10 * Math.cos(2 * Math.PI * 50 * x));
  const beta = Float32Array.from(t, (x) => 10 * Math.sin(2 * Math.PI * 50 * x));
  const thetaDeg = Float32Array.from(t, (x) => ((2 * Math.PI * 50 * x) * 180) / Math.PI);
  const chA = makeChannel('pa', t, alpha, 'A', 'Alpha');
  const chB = makeChannel('pb', t, beta, 'A', 'Beta');

  // Self-aligned mode marks frameType & warns q_vec ~= 0
  const selfPark = computeParkFromChannels(chA, chB);
  assert.equal(selfPark.valid, true);
  assert.equal(selfPark.frameType, 'self_aligned_vector');
  assert.ok(selfPark.warnings.some((w) => w.includes('q_vec')));

  // Rotor angle in deg converts to rad; non-angle unit ('V') rejected
  const rotorPark = computeParkFromChannels(chA, chB, makeChannel('pth', t, thetaDeg, 'deg', 'Theta'));
  assert.equal(rotorPark.valid, true);
  assert.equal(rotorPark.frameType, 'rotor_measured');
  assert.ok(Math.abs(rotorPark.d[50] - 10) < 0.05);
  assert.ok(Math.abs(rotorPark.q[50]) < 0.05);

  const badAnglePark = computeParkFromChannels(chA, chB, makeChannel('pbad', t, thetaDeg, 'V', 'NotAngle'));
  assert.equal(badAnglePark.valid, false);
  assert.match(badAnglePark.invalidReason || '', /角度单位/);

  // AN-06: Three-phase balance over 2 exact cycles (0..0.02s @ 100 Hz) matches true RMS & zero-seq
  const t3 = Float64Array.from({ length: 201 }, (_, i) => i * 1e-4);
  const bal = analyzeThreePhaseBalance(
    makeChannel('u', t3, Float32Array.from(t3, (x) => 10 * Math.sin(2 * Math.PI * 100 * x)), 'V'),
    makeChannel('v', t3, Float32Array.from(t3, (x) => 10 * Math.sin(2 * Math.PI * 100 * x - (2 * Math.PI) / 3)), 'V'),
    makeChannel('w', t3, Float32Array.from(t3, (x) => 10 * Math.sin(2 * Math.PI * 100 * x + (2 * Math.PI) / 3)), 'V')
  );
  assert.equal(bal.valid, true);
  assert.ok(Math.abs(bal.phases[0].rms - 10 / Math.SQRT2) < 0.05);

  // AN-07: Hall invalid polePairs refuses fake mechanical RPM while preserving elec freq
  const tH = Float64Array.from({ length: 400 }, (_, i) => i * 1e-4);
  const sq = (ph: number) =>
    Float32Array.from(tH, (x) => (Math.sin(2 * Math.PI * 50 * x + ph) >= 0 ? 5 : 0));
  const hallNoPoles = analyzeBldcHallCommutation(
    makeChannel('ha', tH, sq(0), 'V'),
    makeChannel('hb', tH, sq(-(2 * Math.PI) / 3), 'V'),
    makeChannel('hc', tH, sq((2 * Math.PI) / 3), 'V'),
    Number.NaN
  );
  assert.equal(hallNoPoles.valid, true);
  assert.equal(hallNoPoles.avgRpm, null);
  assert.ok(hallNoPoles.avgElecFreqHz !== null && Math.abs(hallNoPoles.avgElecFreqHz - 50) < 3);

  // AN-09: PWM gap resets edge & dead-time state machines
  const tPwmGap = new Float64Array([
    0, 1e-7, 2e-7, 3e-7, 4e-7,
    5e-4, 5e-4 + 1e-7, 5e-4 + 2e-7, 5e-4 + 3e-7, 5e-4 + 4e-7,
  ]);
  const gh = new Float32Array([12, 12, 12, 12, 12, 0, 0, 0, 0, 0]);
  const gl = new Float32Array([0, 0, 0, 0, 0, 12, 12, 12, 12, 12]);
  const pwmGap = analyzePwmSwitchingAndDeadTime(
    makeChannel('gh', tPwmGap, gh, 'V', 'Gate_GH'),
    makeChannel('gl', tPwmGap, gl, 'V', 'Gate_GL')
  );
  assert.equal(pwmGap.valid, true);
  assert.equal(pwmGap.deadTimeCount, 0, 'Transition across 500us sampling gap must not fabricate dead-time event');
  assert.equal(pwmGap.shootThroughCount, 0);

  // AN-10..AN-12: Power E+ / E- exact split and bidirectional peak tracking
  const tP = new Float64Array([0, 1, 2]);
  const pBi = new Float32Array([10, -10, 10]); // crosses zero at t=0.5 (area += 2.5, -= 2.5) and t=1.5 (-= 2.5, += 2.5) => E+=5, E-=5, Enet=0, |P|_avg=5
  const pSum = computePowerSummary(tP, pBi);
  assert.equal(pSum.valid, true);
  assert.ok(Math.abs(pSum.energyJ) < 1e-6);
  assert.ok(Math.abs(pSum.inputEnergyJ - 5) < 1e-4);
  assert.ok(Math.abs(pSum.regenEnergyJ - 5) < 1e-4);
  assert.ok(Math.abs(pSum.avgAbsPowerW - 5) < 1e-4);
  assert.ok(Math.abs(pSum.peakPosPowerW - 10) < 1e-6);
  assert.ok(Math.abs(pSum.peakNegPowerW - -10) < 1e-6);

  // Touch alignChannelsToCommonTimebase import sanity
  const syncOk = alignChannelsToCommonTimebase([chA, chB]);
  assert.equal(syncOk.valid, true);
  assert.equal(syncOk.downsampledBySyncCap, false);

  // AN-08: torque ripple helper still valid
  const tq = analyzeTorqueAndCurrentRipple(makeChannel('tq_ok', t, Float32Array.from(t, () => 1), 'A'), 50);
  assert.equal(tq.valid, true);
});

// 20. Hall Commutation AN-08: sampling gaps reset state machine without bridging sectors; NaN fails closed
test('Hall AN-08: sampling gap resets state machine cleanly and NaN fails closed', () => {
  const dt = 1e-4; // 10 kHz
  const seg1Len = 300; // 0 .. 0.03s (3 electrical cycles @ 100 Hz)
  const seg2Len = 300; // shifted across a 0.05s gap
  const tGap = new Float64Array(seg1Len + seg2Len);
  for (let i = 0; i < seg1Len; i++) tGap[i] = i * dt;
  for (let i = 0; i < seg2Len; i++) tGap[seg1Len + i] = 0.08 + i * dt;

  const mkSq = (phase: number) =>
    Float32Array.from(tGap, (x) => (Math.sin(2 * Math.PI * 100 * x + phase) >= 0 ? 5 : 0));

  const ha = mkSq(0);
  const hb = mkSq(-(2 * Math.PI) / 3);
  const hc = mkSq((2 * Math.PI) / 3);

  const hallGap = analyzeBldcHallCommutation(
    makeChannel('hg_a', tGap, ha, 'V'),
    makeChannel('hg_b', tGap, hb, 'V'),
    makeChannel('hg_c', tGap, hc, 'V'),
    2
  );
  assert.equal(hallGap.valid, true);
  assert.equal(hallGap.sequenceJumpCount, 0);
  assert.ok(hallGap.avgElecFreqHz !== null && Math.abs(hallGap.avgElecFreqHz - 100) < 5, `Expected ~100 Hz, got ${hallGap.avgElecFreqHz}`);
  assert.ok(hallGap.avgRpm !== null && Math.abs(hallGap.avgRpm - 3000) < 150, `Expected ~3000 RPM, got ${hallGap.avgRpm}`);
  assert.ok(hallGap.maxSectorErrorDeg !== null && hallGap.maxSectorErrorDeg < 5, `Expected clean sectors, got ${hallGap.maxSectorErrorDeg}`);
  assert.ok(hallGap.warnings.some((w) => w.includes('分段重置换相状态机')));

  // NaN injected inside Hall channel fails closed
  const haNan = Float32Array.from(ha);
  haNan[420] = Number.NaN;
  const hallNan = analyzeBldcHallCommutation(
    makeChannel('hg_an', tGap, haNan, 'V'),
    makeChannel('hg_b', tGap, hb, 'V'),
    makeChannel('hg_c', tGap, hc, 'V'),
    2
  );
  assert.equal(hallNan.valid, false);
});

// 21. XY-01: Circle Fit rejects ellipse/figure-8/collinear/open-arc traps and tracks noisy circle quality
test('XY-01: Circle Fit Quality distinguishes circle, ellipse, figure-8, collinear line, open arc, and noisy circle', () => {
  const n = 400;
  const t = Float64Array.from({ length: n }, (_, i) => (i / (n - 1)) * 0.04); // 2 cycles @ 50 Hz
  const w = 2 * Math.PI * 50;

  // 1) Unit circle => ~100% quality
  const xCirc = Float32Array.from(t, (x) => Math.cos(w * x));
  const yCirc = Float32Array.from(t, (x) => Math.sin(w * x));
  const mCirc = computeXYMetrics(makeChannel('xc', t, xCirc, 'A'), makeChannel('yc', t, yCirc, 'A'), 0, n);
  assert.equal(mCirc.valid, true);
  assert.ok(mCirc.circleFitQualityPct !== null && mCirc.circleFitQualityPct > 99.5);
  assert.equal(mCirc.trajectoryShapeHint, 'circle');

  // 2) Ellipse (1:2 axis ratio) => CircleFitQualityPct < 85%
  const xEll = Float32Array.from(t, (x) => 2 * Math.cos(w * x));
  const yEll = Float32Array.from(t, (x) => Math.sin(w * x));
  const mEll = computeXYMetrics(makeChannel('xe', t, xEll, 'A'), makeChannel('ye', t, yEll, 'A'), 0, n);
  assert.equal(mEll.valid, true);
  assert.ok(mEll.circleFitQualityPct !== null && mEll.circleFitQualityPct < 85);
  assert.equal(mEll.trajectoryShapeHint, 'ellipse');

  // 3) Figure-8 Lissajous (same bbox width/height, passes through center!) => CircleFitQualityPct < 65% & figure_8_or_lissajous
  const xFig8 = Float32Array.from(t, (x) => Math.sin(w * x));
  const yFig8 = Float32Array.from(t, (x) => Math.sin(2 * w * x));
  const mFig8 = computeXYMetrics(makeChannel('xf', t, xFig8, 'A'), makeChannel('yf', t, yFig8, 'A'), 0, n);
  assert.equal(mFig8.valid, true);
  assert.ok(mFig8.circleFitQualityPct !== null && mFig8.circleFitQualityPct < 65, `Expected <65%, got ${mFig8.circleFitQualityPct}`);
  assert.equal(mFig8.trajectoryShapeHint, 'figure_8_or_lissajous');

  // 4) Diagonal line y = x => 0% & 'line'
  const xLine = Float32Array.from(t, (x) => Math.sin(w * x));
  const yLine = Float32Array.from(t, (x) => Math.sin(w * x));
  const mLine = computeXYMetrics(makeChannel('xl', t, xLine, 'A'), makeChannel('yl', t, yLine, 'A'), 0, n);
  assert.equal(mLine.valid, true);
  assert.equal(mLine.circleFitQualityPct, 0);
  assert.equal(mLine.trajectoryShapeHint, 'line');

  // 5) Open 90-deg arc => angular coverage < 70%, refuses circle quality (null) & marks open_arc
  const tArc = Float64Array.from({ length: 100 }, (_, i) => (i / 99) * (Math.PI / 2));
  const mArc = computeXYMetrics(
    makeChannel('xa', tArc, Float32Array.from(tArc, (a) => Math.cos(a)), 'A'),
    makeChannel('ya', tArc, Float32Array.from(tArc, (a) => Math.sin(a)), 'A'),
    0,
    100
  );
  assert.equal(mArc.valid, true);
  assert.equal(mArc.circleFitQualityPct, null);
  assert.equal(mArc.trajectoryShapeHint, 'open_arc');

  // 6) Circle with radial ripple perturbation drops quality proportionally vs ideal circle
  const xNoise = Float32Array.from(t, (x, idx) => (1 + 0.12 * Math.sin(idx * 1.7)) * Math.cos(w * x));
  const yNoise = Float32Array.from(t, (x, idx) => (1 + 0.12 * Math.sin(idx * 1.7)) * Math.sin(w * x));
  const mNoise = computeXYMetrics(makeChannel('xn', t, xNoise, 'A'), makeChannel('yn', t, yNoise, 'A'), 0, n);
  assert.equal(mNoise.valid, true);
  assert.ok(
    mNoise.circleFitQualityPct !== null && mNoise.circleFitQualityPct < 94 && mNoise.circleFitQualityPct > 80,
    `Expected radial error to lower quality proportionally (~88-92%), got ${mNoise.circleFitQualityPct}`
  );
});

// 22. XY-02: Non-uniform time-weighted & gap-segmented sinusoidal LS phase, frequency mismatch, non-sinusoidal labeling
test('XY-02: Time-weighted sinusoidal phase on non-uniform & gapped signals + mismatch & square labeling', () => {
  const f = 50;
  const w = 2 * Math.PI * f;
  // Build strongly non-uniform monotonic timebase (front-dense, back-sparse) over 2 cycles (0..0.04s)
  const pts: number[] = [];
  for (let i = 0; i < 160; i++) pts.push((i / 160) * 0.015);
  for (let i = 0; i <= 30; i++) pts.push(0.015 + (i / 30) * 0.025);
  const tNu = new Float64Array(pts);

  // +45 deg lag (Y = sin(wt - pi/4)) => phase = +45 deg regardless of sample clustering
  const xNu = Float32Array.from(tNu, (x) => 4 * Math.sin(w * x));
  const yLag45 = Float32Array.from(tNu, (x) => 4 * Math.sin(w * x - Math.PI / 4));
  const mNu = computeXYMetrics(makeChannel('xnu', tNu, xNu, 'V'), makeChannel('ynu', tNu, yLag45, 'V'), 0, tNu.length);
  assert.equal(mNu.valid, true);
  assert.equal(mNu.phaseKind, 'fundamental_ls_time_weighted');
  assert.ok(mNu.lissajousPhaseDeg !== null && Math.abs(mNu.lissajousPhaseDeg - 45) < 1.5, `Expected ~45 deg, got ${mNu.lissajousPhaseDeg}`);

  // Sampling gap inside timebase
  const tGapArr: number[] = [];
  for (let i = 0; i < 80; i++) tGapArr.push(i * 0.0002);
  for (let i = 0; i < 80; i++) tGapArr.push(0.03 + i * 0.0002);
  const tGap = new Float64Array(tGapArr);
  const mGap = computeXYMetrics(
    makeChannel('xg', tGap, Float32Array.from(tGap, (x) => 5 * Math.sin(w * x)), 'V'),
    makeChannel('yg', tGap, Float32Array.from(tGap, (x) => 5 * Math.sin(w * x + Math.PI / 4)), 'V'),
    0,
    tGap.length
  );
  assert.equal(mGap.valid, true);
  assert.ok(mGap.lissajousPhaseDeg !== null && Math.abs(mGap.lissajousPhaseDeg + 45) < 2.0, `Expected ~-45 deg across gap, got ${mGap.lissajousPhaseDeg}`);

  // Different frequencies fx = 50 Hz vs fy = 100 Hz => phase invalid / frequency_mismatch
  const tUni = Float64Array.from({ length: 400 }, (_, i) => i * 1e-4);
  const mMis = computeXYMetrics(
    makeChannel('xm', tUni, Float32Array.from(tUni, (x) => Math.sin(2 * Math.PI * 50 * x)), 'V'),
    makeChannel('ym', tUni, Float32Array.from(tUni, (x) => Math.sin(2 * Math.PI * 100 * x)), 'V'),
    0,
    400
  );
  assert.equal(mMis.lissajousPhaseDeg, null);
  assert.equal(mMis.phaseKind, 'frequency_mismatch');

  // Square waves with 30 deg phase offset => labeled non-sinusoidal fundamental phase
  const mSq = computeXYMetrics(
    makeChannel('xsq', tUni, Float32Array.from(tUni, (x) => (Math.sin(w * x) >= 0 ? 5 : -5)), 'V'),
    makeChannel('ysq', tUni, Float32Array.from(tUni, (x) => (Math.sin(w * x - Math.PI / 6) >= 0 ? 5 : -5)), 'V'),
    0,
    400
  );
  assert.equal(mSq.valid, true);
  assert.equal(mSq.isNonSinusoidal, true);
  assert.equal(mSq.phaseKind, 'fundamental_non_sinusoidal');
  assert.ok(mSq.lissajousPhaseDeg !== null && Math.abs(mSq.lissajousPhaseDeg - 30) < 3.0);
});

// 23. AN-01: PWM edge resolution check & sync-cap downsampling reliability downgrade
test('AN-01: coarse edge dt and sync-cap downsampling downgrade PWM deadTimeQuality and block reliable green status', () => {
  // 1) Coarse sampling around dead time: 20 kHz PWM (T=50us), 1us dt vs 1.2us dead time => ratio ~83% (>35%) -> INSUFFICIENT_RESOLUTION
  const dtCoarse = 1e-6;
  const nCoarse = 150;
  const tCoarse = Float64Array.from({ length: nCoarse }, (_, i) => i * dtCoarse);
  const vHCoarse = new Float32Array(nCoarse);
  const vLCoarse = new Float32Array(nCoarse);
  for (let i = 0; i < nCoarse; i++) {
    const phase = (tCoarse[i] % 50e-6);
    vHCoarse[i] = phase >= 2e-6 && phase < 25e-6 ? 12 : 0;
    vLCoarse[i] = phase >= 26.2e-6 && phase < 49e-6 ? 12 : 0;
  }
  const coarseRes = analyzePwmSwitchingAndDeadTime(
    makeChannel('vgs_hc', tCoarse, vHCoarse, 'V', 'Vgs_H'),
    makeChannel('vgs_lc', tCoarse, vLCoarse, 'V', 'Vgs_L')
  );
  assert.equal(coarseRes.valid, true);
  assert.equal(coarseRes.freqQuality, 'RELIABLE'); // 50 pts/cycle (dt/T = 0.02 <= 0.02) captures carrier freq, while dead-time edge dt/t_dead = 83% fails
  assert.equal(coarseRes.deadTimeQuality, 'INSUFFICIENT_RESOLUTION');
  assert.equal(coarseRes.deadTimeReliable, false);

  // 2) Dense high-rate channel exceeding 262,144 sync cap paired with slower channel => triggers downsampledBySyncCap
  // Use dt_dense = 5e-8 (50ns), span = 0.02s => 400,001 points (>262,144 MAX_SYNC_PTS) while slower channel is 10 kHz (201 pts)
  const nDense = 300001;
  const dtDense = 0.02 / (nDense - 1); // ~66.6 ns
  const tDense = Float64Array.from({ length: nDense }, (_, i) => i * dtDense);
  const vHDense = Float32Array.from(tDense, (x) => {
    const ph = x % 100e-6;
    if (ph >= 2e-6 && ph < 48e-6) {
      const dtEdge = ph - 2e-6;
      return 12 + 2.5 * Math.exp(-dtEdge / 1.5e-6) * Math.sin(2 * Math.PI * 2e6 * dtEdge);
    }
    return 0;
  });
  const nSlow = 4001;
  const tSlow = Float64Array.from({ length: nSlow }, (_, i) => i * 5e-6);
  const vLSlow = Float32Array.from(tSlow, (x) => {
    const ph = x % 100e-6;
    return ph >= 50e-6 && ph < 98e-6 ? 12 : 0;
  });
  const dsRes = analyzePwmSwitchingAndDeadTime(
    makeChannel('vgs_hd', tDense, vHDense, 'V', 'Vgs_H'),
    makeChannel('vgs_ld', tSlow, vLSlow, 'V', 'Vgs_L')
  );
  assert.equal(dsRes.valid, true);
  assert.equal(dsRes.downsampledBySyncCap, true);
  assert.equal(dsRes.deadTimeQuality, 'INSUFFICIENT_RESOLUTION');
  assert.equal(dsRes.shootThroughQuality, 'INSUFFICIENT_RESOLUTION');
  assert.equal(dsRes.dvDtQuality, 'INSUFFICIENT_RESOLUTION');
  assert.equal(dsRes.ringingQuality, 'INSUFFICIENT_RESOLUTION');
  assert.equal(dsRes.deadTimeReliable, false);
});




test('Compare metrics use elapsed-time weighting instead of sample-count weighting on irregular clocks', () => {
  const t = new Float64Array([0, 0.001, 0.002, 1, 2]);
  const target = makeChannel('weighted_target', t, new Float32Array([0, 0, 0, 0, 0]), 'V');
  const alignedRef = new Float32Array([10, 10, 10, 0, 0]);
  const metrics = computeWaveformCompareMetrics(target, alignedRef, false);
  assert.equal(metrics.valid, true);
  // Integral of |error|: 0.002*10 + 0.998*5 = 5.01 V·s; divide by 2 s.
  assert.ok(metrics.mae !== null && Math.abs(metrics.mae - 2.505) < 0.01, `Expected time-weighted MAE 2.505, got ${metrics.mae}`);
  assert.ok(metrics.coveragePct > 99.9);
});

test('Compare union grid catches a fast reference pulse between coarse target samples and blocks false Golden PASS', () => {
  const target = makeChannel('coarse_target', new Float64Array([0, 1]), new Float32Array([0, 0]), 'V');
  const reference = makeChannel(
    'fast_reference',
    new Float64Array([0, 0.25, 0.5, 0.75, 1]),
    new Float32Array([0, 1, 0, 1, 0]),
    'V'
  );
  const aligned = alignAndInterpolateReference(target, reference, 0, false, 1);
  assert.equal(aligned.valid, true);
  assert.ok(aligned.metricT && aligned.metricT.length === 5, 'union grid must retain all faster reference knots');
  assert.ok(aligned.metricIntervalValid && aligned.metricIntervalValid.every((v) => v === 1));

  const metrics = computeWaveformCompareMetrics(target, aligned.alignedRefV, false, aligned);
  assert.equal(metrics.valid, true);
  assert.ok(metrics.rmse !== null && Math.abs(metrics.rmse - Math.sqrt(1 / 3)) < 1e-6,
    `fast reference pulse must contribute to RMSE; got ${metrics.rmse}`);
  assert.ok(metrics.mae !== null && Math.abs(metrics.mae - 0.5) < 1e-6,
    `fast reference pulse must contribute to MAE; got ${metrics.mae}`);
  assert.ok(metrics.maxAbsDiff !== null && Math.abs(metrics.maxAbsDiff - 1) < 1e-6);

  const golden = evaluateGoldenTolerance(target, {
    enabled: true,
    channelId: target.id,
    mode: 'absolute',
    tolerance: 0.5,
    refT: target.t,
    refV: aligned.alignedRefV,
    refUnit: target.unit,
    metricT: aligned.metricT,
    metricTargetV: aligned.metricTargetV,
    metricRefV: aligned.metricRefV,
    metricIntervalValid: aligned.metricIntervalValid,
    minCoveragePct: 80,
  });
  assert.equal(golden.status, 'FAIL', 'Golden must not pass just because target sampling missed the fast pulse');
  assert.ok(golden.maxDeviation >= 1 - 1e-6);
});

test('Compare accepts an overlap that exists between coarse target samples, but Golden coverage still gates PASS', () => {
  const target = makeChannel('coarse_only_target', new Float64Array([0, 1]), new Float32Array([0, 0]), 'V');
  const reference = makeChannel('short_fast_reference', new Float64Array([0.4, 0.5, 0.6]), new Float32Array([0, 1, 0]), 'V');
  const aligned = alignAndInterpolateReference(target, reference, 0, false, 1);
  assert.equal(aligned.valid, true, 'union-grid overlap must not be rejected because target has no sample inside it');
  assert.ok(Math.abs(aligned.coveragePct - 20) < 1e-6, `expected 20% duration coverage, got ${aligned.coveragePct}`);
  const metrics = computeWaveformCompareMetrics(target, aligned.alignedRefV, false, aligned);
  assert.equal(metrics.valid, true);
  assert.ok(metrics.maxAbsDiff !== null && Math.abs(metrics.maxAbsDiff - 1) < 1e-6);
  const golden = evaluateGoldenTolerance(target, {
    enabled: true, channelId: target.id, mode: 'absolute', tolerance: 2,
    refT: target.t, refV: aligned.alignedRefV, refUnit: target.unit,
    metricT: aligned.metricT, metricTargetV: aligned.metricTargetV,
    metricRefV: aligned.metricRefV, metricIntervalValid: aligned.metricIntervalValid,
    minCoveragePct: 80,
  });
  assert.equal(golden.status, 'INSUFFICIENT_DATA', 'low actual time coverage must not be promoted to PASS');
});

test('Compare temporal coverage penalizes a long uncovered tail despite a high sample-count ratio', () => {
  const t = new Float64Array([0, 0.001, 0.002, 0.003, 0.004, 1.004]);
  const target = makeChannel('coverage_target', t, new Float32Array([1, 1, 1, 1, 1, 1]), 'V');
  const reference = makeChannel('coverage_reference', t, new Float32Array([1, 1, 1, 1, 1, Number.NaN]), 'V');
  const aligned = alignAndInterpolateReference(target, reference, 0, false, 1);
  assert.equal(aligned.overlapCount, 5); // 83.3% by count would incorrectly pass an 80% gate.
  assert.ok(aligned.coveragePct < 1, `Expected duration coverage below 1%, got ${aligned.coveragePct}`);
  const metrics = computeWaveformCompareMetrics(target, aligned.alignedRefV, false, aligned);
  assert.ok(metrics.coveragePct < 1);
});
