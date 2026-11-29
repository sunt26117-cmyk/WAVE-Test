import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inferCsvChannelUnit,
  previewCsv,
  parseFullCsv,
} from '../parsers/csvParser';
import {
  inferSpiceExpressionUnit,
  isLtspiceExportText,
  parseLtspiceText,
} from '../parsers/ltspiceParser';
import { computeMeasurements, evaluateCustomMeasurementDetailed } from './measurements';
import {
  evaluateMathExpression,
  tokenizeMath,
  toRPN,
  evaluateRPN,
} from './mathParser';
import { computeChannelMean } from './oscilloscopeScale';
import {
  applyChannelTimeShift,
  resetChannelTimeShift,
  applyGlobalEdit,
  revertChannelToReference,
} from './waveformEditor';
import { serializeSession, deserializeSession } from '../engine/session';
import { buildDecimatedSegments } from './decimator';
import { CursorsState, TabState, WaveformChannel } from '../types/models';

const COLORS = ['#38bdf8', '#fb923c', '#34d399', '#f472b6'];
const OFF_CURSORS: CursorsState = {
  enabled: false,
  mode: 'off',
  x1: null,
  x2: null,
  y1: null,
  y2: null,
  trackingChannel: null,
};

function requireNum(v: number | null | undefined, label: string): number {
  assert.ok(typeof v === 'number' && Number.isFinite(v), `${label} expected finite number, got ${v}`);
  return v;
}

/**
 * Exact piecewise-linear continuous-time integration reference matching LTspice waveform viewer.
 */
function piecewiseLinearStats(t: ArrayLike<number>, v: ArrayLike<number>): {
  mean: number;
  rms: number;
  energy: number;
  duration: number;
} {
  let sumArea = 0;
  let sumSqArea = 0;
  let totalDur = 0;
  for (let i = 1; i < t.length; i++) {
    const dt = t[i] - t[i - 1];
    if (!(dt > 0)) continue;
    const v0 = v[i - 1];
    const v1 = v[i];
    if (!Number.isFinite(v0) || !Number.isFinite(v1)) continue;
    sumArea += 0.5 * (v0 + v1) * dt;
    sumSqArea += ((v0 * v0 + v0 * v1 + v1 * v1) / 3) * dt;
    totalDur += dt;
  }
  return {
    mean: totalDur > 0 ? sumArea / totalDur : NaN,
    rms: totalDur > 0 ? Math.sqrt(Math.max(0, sumSqArea / totalDur)) : NaN,
    energy: sumArea,
    duration: totalDur,
  };
}

/**
 * Exact piecewise-linear time fraction where v(t) >= threshold.
 */
function exactAboveThresholdDutyPct(
  t: ArrayLike<number>,
  v: ArrayLike<number>,
  threshold: number
): number {
  let above = 0;
  let total = 0;
  for (let i = 1; i < t.length; i++) {
    const dt = t[i] - t[i - 1];
    if (!(dt > 0)) continue;
    const v0 = v[i - 1];
    const v1 = v[i];
    total += dt;
    if (v0 >= threshold && v1 >= threshold) {
      above += dt;
    } else if (v0 >= threshold && v1 < threshold) {
      above += dt * ((v0 - threshold) / (v0 - v1));
    } else if (v0 < threshold && v1 >= threshold) {
      above += dt * ((v1 - threshold) / (v1 - v0));
    }
  }
  return total > 0 ? (above / total) * 100 : NaN;
}

/**
 * Generates a realistic adaptive-timestep LTspice exported .txt trace modeling
 * an H-bridge 16 kHz (62.5 us period) switching power waveform over 0..8.5 ms:
 * - Dense ~20 ns steps during narrow switching spikes (46-101 ns wide)
 * - Coarse 2-5 us steps during flat conduction / off intervals
 * - Two pulses per 62.5 us cycle (double-pulse switching pattern):
 *   - U1: narrow high-voltage switching spikes (~350 W peak, ~60-90 ns wide, ~0.24% above 175 W)
 *   - U2: asymmetric double-pulse conduction+switching pattern (~18.6 W peak, ~5.6% above 9.3 W,
 *         second pulse near ~92% of the 62.5 us cycle)
 */
function buildAdaptiveLtspiceExportText(totalDurationSec = 8.5e-3): {
  text: string;
  rawT: Float64Array;
  u1V: Float32Array;
  u2V: Float32Array;
} {
  const period = 62.5e-6; // 16 kHz exact
  const nCycles = Math.round(totalDurationSec / period);
  const tList: number[] = [];
  const u1List: number[] = [];
  const u2List: number[] = [];

  const pushPt = (t: number, u1: number, u2: number) => {
    if (tList.length > 0 && t <= tList[tList.length - 1] + 1e-13) return;
    tList.push(t);
    u1List.push(u1);
    u2List.push(u2);
  };

  for (let c = 0; c < nCycles; c++) {
    const t0 = c * period;
    // Pulse 1 at start of cycle: narrow ~80 ns U1 spike (peak 350 W), U2 ~2.0 us pulse (peak 18.6 W)
    pushPt(t0 + 0.0, 1.2, 0.25);
    pushPt(t0 + 0.02e-6, 1.2, 0.30);
    pushPt(t0 + 0.04e-6, 175.0, 10.0);
    pushPt(t0 + 0.06e-6, 350.0, 18.6);
    pushPt(t0 + 0.08e-6, 340.0, 18.4);
    pushPt(t0 + 0.10e-6, 175.0, 18.2);
    pushPt(t0 + 0.12e-6, 4.5, 18.0);
    pushPt(t0 + 0.14e-6, 2.0, 17.8);
    // Dense steps near switching transition so median dt stays ~20 ns
    for (let k = 1; k <= 8; k++) {
      pushPt(t0 + (0.14 + k * 0.02) * 1e-6, 1.8, 17.6);
    }
    pushPt(t0 + 1.95e-6, 1.8, 17.5);
    pushPt(t0 + 2.00e-6, 1.8, 0.35);
    // Coarse adaptive solver steps across flat valley (5 us steps >> 3.5 * 20 ns!)
    for (let us = 7; us <= 52; us += 5) {
      pushPt(t0 + us * 1e-6, 1.8, 0.35);
    }
    // Pulse 2 near 91.5% of cycle (57.2 us): narrow ~70 ns U1 spike + ~1.5 us U2 pulse
    const p2 = t0 + 57.2e-6;
    pushPt(p2 - 0.02e-6, 1.8, 0.35);
    pushPt(p2 + 0.00e-6, 175.0, 9.5);
    pushPt(p2 + 0.02e-6, 345.0, 18.6);
    pushPt(p2 + 0.04e-6, 330.0, 18.4);
    pushPt(p2 + 0.06e-6, 175.0, 18.2);
    pushPt(p2 + 0.08e-6, 3.0, 18.0);
    for (let k = 1; k <= 8; k++) {
      pushPt(p2 + (0.08 + k * 0.02) * 1e-6, 1.5, 17.8);
    }
    pushPt(p2 + 1.48e-6, 1.5, 17.6);
    pushPt(p2 + 1.52e-6, 1.2, 0.25);
    pushPt(t0 + 61.0e-6, 1.2, 0.25);
  }
  pushPt(nCycles * period, 1.2, 0.25);

  const header =
    'time\tV(N001)*Ix(U1:D)+V(N002)*Ix(U1:G)+V(N003)*Ix(U1:S)\tV(N004)*Ix(U2:D)+V(N005)*Ix(U2:G)+V(N006)*Ix(U2:S)';
  const lines = [header];
  for (let i = 0; i < tList.length; i++) {
    lines.push(`${tList[i].toExponential(10)}\t${u1List[i].toExponential(8)}\t${u2List[i].toExponential(8)}`);
  }

  return {
    text: lines.join('\n'),
    rawT: Float64Array.from(tList),
    u1V: Float32Array.from(u1List),
    u2V: Float32Array.from(u2List),
  };
}

test('Fix 4: SPICE/LTspice power expression unit inference works in CSV & LTspice parsers and keeps manual overrides', () => {
  // Complex LTspice instantaneous power sum expressions -> 'W'
  assert.equal(
    inferSpiceExpressionUnit('V(N001)*Ix(U1:D)+V(N002)*Ix(U1:G)+V(N003)*Ix(U1:S)'),
    'W'
  );
  assert.equal(inferSpiceExpressionUnit('(V(Drain)-V(Source))*Id(M1)'), 'W');
  assert.equal(inferSpiceExpressionUnit('Ix(U1:C)*V(A) - I(R1)*V(B)'), 'W');
  assert.equal(inferSpiceExpressionUnit('P(U1)'), 'W');

  // Ensure CSV bracket-unit heuristic does NOT hijack "(A)" inside V(A)*Ix(U1:C)
  assert.equal(inferCsvChannelUnit('V(A)*Ix(U1:C)+V(G)*Ix(U1:G)'), 'W');
  assert.equal(inferCsvChannelUnit('V(N001)*I(R1)'), 'W');

  // Voltage & current expressions
  assert.equal(inferSpiceExpressionUnit('V(out)-V(in)'), 'V');
  assert.equal(inferSpiceExpressionUnit('Ix(U1:D)+Ix(U2:D)'), 'A');

  // Bracketed physical units in normal CSV headers must NOT be misidentified as SPICE expressions
  assert.equal(inferSpiceExpressionUnit('V(mV)'), null);
  assert.equal(inferSpiceExpressionUnit('I(mA)'), null);
  assert.equal(inferCsvChannelUnit('V(mV)'), 'mV');
  assert.equal(inferCsvChannelUnit('I(mA)'), 'mA');
  assert.equal(inferCsvChannelUnit('Power (mW)'), 'mW');

  // Preview + LTspice direct parser both infer 'W'
  const sampleText = [
    'time\tV(N001)*Ix(U1:D)+V(N002)*Ix(U1:S)\tV(N003)*I(R1)',
    '0.0\t1.0\t2.0',
    '1e-6\t3.0\t4.0',
    '2e-6\t5.0\t6.0',
  ].join('\n');
  assert.equal(isLtspiceExportText(sampleText), true);

  const preview = previewCsv(sampleText);
  assert.equal(preview.columnMappings[1].unit, 'W');
  assert.equal(preview.columnMappings[2].unit, 'W');
  assert.equal(preview.quality?.timebasePolicy, 'adaptive-solver');

  const ltParsed = parseLtspiceText(sampleText, COLORS);
  assert.equal(ltParsed.channels[ltParsed.drawOrder[0]].unit, 'W');
  assert.equal(ltParsed.channels[ltParsed.drawOrder[1]].unit, 'W');

  // Manual unit override in import wizard must be respected
  const overriddenMappings = preview.columnMappings.map((m, i) =>
    i === 1 ? { ...m, unit: 'mW' } : m
  );
  const csvParsed = parseFullCsv(sampleText, {
    delimiter: preview.delimiter,
    hasHeader: preview.hasHeader,
    skipLines: preview.skipLines,
    timeColIndex: preview.timeColIndex,
    timeUnit: preview.timeUnit,
    columnMappings: overriddenMappings,
    resample: false,
    colors: COLORS,
  });
  assert.equal(csvParsed.channels[csvParsed.drawOrder[0]].unit, 'mW');
  assert.equal(csvParsed.channels[csvParsed.drawOrder[1]].unit, 'W');
});

test('Fix 1, 2 & 3: LTspice adaptive-timestep double-pulse power trace matches exact piecewise-linear Mean, RMS, Energy, 16 kHz Period, and Duty Cycle on BOTH raw and resampled imports', () => {
  const { text, rawT, u1V, u2V } = buildAdaptiveLtspiceExportText(8.5e-3);
  const refU1 = piecewiseLinearStats(rawT, u1V);
  const refU2 = piecewiseLinearStats(rawT, u2V);

  const preview = previewCsv(text);
  assert.equal(preview.quality?.timebasePolicy, 'adaptive-solver');

  for (const resample of [false, true]) {
    const parsed = parseFullCsv(text, {
      delimiter: preview.delimiter,
      hasHeader: preview.hasHeader,
      skipLines: preview.skipLines,
      timeColIndex: preview.timeColIndex,
      timeUnit: preview.timeUnit,
      columnMappings: preview.columnMappings,
      resample,
      colors: COLORS,
    });

    const u1 = parsed.channels[parsed.drawOrder[0]];
    const u2 = parsed.channels[parsed.drawOrder[1]];
    const u1ViewAll = { startIndex: 0, endIndex: u1.t.length - 1 };
    const u2ViewAll = { startIndex: 0, endIndex: u2.t.length - 1 };

    assert.equal(u1.unit, 'W', `resample=${resample}: U1 unit should be W`);
    assert.equal(u2.unit, 'W', `resample=${resample}: U2 unit should be W`);
    assert.equal(u1.metadata?.timebasePolicy, 'adaptive-solver');
    assert.equal(u2.metadata?.timebasePolicy, 'adaptive-solver');

    if (resample) {
      assert.equal(u1.metadata?.resampledFromNonUniform, true);
      assert.ok(u1.rawT && u1.rawV && u1.rawT.length === rawT.length);
    }

    // 1. Measurements (entire record): Mean, RMS, Energy, Frequency, Period, Duty Cycle
    const mU1 = computeMeasurements(u1, 'entire', u1ViewAll, OFF_CURSORS);
    const mU2 = computeMeasurements(u2, 'entire', u2ViewAll, OFF_CURSORS);

    const u1Avg = requireNum(mU1.average, 'u1.average');
    const u1Rms = requireNum(mU1.rms, 'u1.rms');
    const u2Avg = requireNum(mU2.average, 'u2.average');
    const u2Rms = requireNum(mU2.rms, 'u2.rms');

    assert.ok(
      Math.abs(u1Avg - refU1.mean) / refU1.mean < 1e-3,
      `resample=${resample}: U1 mean ${u1Avg} vs ref ${refU1.mean}`
    );
    assert.ok(
      Math.abs(u1Rms - refU1.rms) / refU1.rms < 1e-3,
      `resample=${resample}: U1 rms ${u1Rms} vs ref ${refU1.rms}`
    );
    assert.ok(
      Math.abs(u2Avg - refU2.mean) / refU2.mean < 1e-3,
      `resample=${resample}: U2 mean ${u2Avg} vs ref ${refU2.mean}`
    );
    assert.ok(
      Math.abs(u2Rms - refU2.rms) / refU2.rms < 1e-3,
      `resample=${resample}: U2 rms ${u2Rms} vs ref ${refU2.rms}`
    );

    // Energy cross-check (mean * duration)
    assert.ok(
      Math.abs(u1Avg * refU1.duration - refU1.energy) / refU1.energy < 1e-3,
      `resample=${resample}: U1 energy mismatch`
    );
    assert.ok(
      Math.abs(u2Avg * refU2.duration - refU2.energy) / refU2.energy < 1e-3,
      `resample=${resample}: U2 energy mismatch`
    );

    // Frequency & Period must detect the 16 kHz / 62.5 us repetition cycle (NOT N/A or 5 kHz)
    const u1Freq = requireNum(mU1.frequency, 'u1.frequency');
    const u1Period = requireNum(mU1.period, 'u1.period');
    const u2Freq = requireNum(mU2.frequency, 'u2.frequency');
    const u2Period = requireNum(mU2.period, 'u2.period');

    assert.ok(
      Math.abs(u1Freq - 16000) / 16000 < 0.01,
      `resample=${resample}: U1 freq ${u1Freq} expected ~16000 Hz`
    );
    assert.ok(
      Math.abs(u1Period - 62.5e-6) / 62.5e-6 < 0.01,
      `resample=${resample}: U1 period ${u1Period} expected ~62.5 us`
    );
    assert.ok(
      Math.abs(u2Freq - 16000) / 16000 < 0.01,
      `resample=${resample}: U2 freq ${u2Freq} expected ~16000 Hz`
    );
    assert.ok(
      Math.abs(u2Period - 62.5e-6) / 62.5e-6 < 0.01,
      `resample=${resample}: U2 period ${u2Period} expected ~62.5 us`
    );

    // Duty Cycle must equal exact above-midLevel time ratio (NOT bogus ~91.8%!)
    const u1Mid = 0.5 * (requireNum(mU1.min, 'u1.min') + requireNum(mU1.max, 'u1.max'));
    const u2Mid = 0.5 * (requireNum(mU2.min, 'u2.min') + requireNum(mU2.max, 'u2.max'));
    const expectedU1Duty = exactAboveThresholdDutyPct(rawT, u1V, u1Mid);
    const expectedU2Duty = exactAboveThresholdDutyPct(rawT, u2V, u2Mid);
    const u1Duty = requireNum(mU1.dutyCycle, 'u1.dutyCycle');
    const u2Duty = requireNum(mU2.dutyCycle, 'u2.dutyCycle');
    assert.ok(
      Math.abs(u1Duty - expectedU1Duty) < 0.15,
      `resample=${resample}: U1 duty ${u1Duty}% vs expected ${expectedU1Duty}%`
    );
    assert.ok(
      Math.abs(u2Duty - expectedU2Duty) < 0.25,
      `resample=${resample}: U2 duty ${u2Duty}% vs expected ${expectedU2Duty}%`
    );
    assert.ok(u2Duty < 15, `U2 duty must not collapse to ~91.8%, got ${u2Duty}%`);

    // +Width must reflect individual pulse width (~1.5-2.0 us for U2, NOT fused ~57 us!)
    const u2PosW = requireNum(mU2.posWidth, 'u2.posWidth');
    assert.ok(
      u2PosW > 1.0e-6 && u2PosW < 3.0e-6,
      `resample=${resample}: U2 +Width ${u2PosW} should be individual pulse width ~1.75 us`
    );

    // View gate using display viewIndices (no explicit viewTimeBounds) must map cleanly to rawT
    const mU1View = computeMeasurements(u1, 'view', u1ViewAll, OFF_CURSORS);
    const u1ViewRms = requireNum(mU1View.rms, 'u1View.rms');
    assert.ok(
      Math.abs(u1ViewRms - refU1.rms) / refU1.rms < 1e-3,
      `resample=${resample}: view-gated U1 rms ${u1ViewRms} vs ref ${refU1.rms}`
    );

    // 2. AC coupling mean uses exact analytical series + adaptive gap policy
    const acMeanU1 = computeChannelMean(u1);
    assert.ok(
      Math.abs(acMeanU1 - refU1.mean) / refU1.mean < 1e-3,
      `resample=${resample}: AC coupling mean ${acMeanU1} vs ref ${refU1.mean}`
    );

    // 3. Math expressions: mean(), rms(), integ() (energy)
    const meanMath = evaluateMathExpression('mean(CH1)', parsed.channels, parsed.drawOrder, 'm_mean', 'MeanU1');
    const rmsMath = evaluateMathExpression('rms(CH1)', parsed.channels, parsed.drawOrder, 'm_rms', 'RmsU1');
    const integMath = evaluateMathExpression('integ(CH1)', parsed.channels, parsed.drawOrder, 'm_int', 'EnergyU1');

    assert.ok(
      Math.abs(meanMath.v[0] - refU1.mean) / refU1.mean < 1e-3,
      `resample=${resample}: math mean(CH1)=${meanMath.v[0]} vs ref ${refU1.mean}`
    );
    assert.ok(
      Math.abs(rmsMath.v[0] - refU1.rms) / refU1.rms < 1e-3,
      `resample=${resample}: math rms(CH1)=${rmsMath.v[0]} vs ref ${refU1.rms}`
    );
    const finalEnergy = integMath.rawV
      ? integMath.rawV[integMath.rawV.length - 1]
      : integMath.v[integMath.v.length - 1];
    assert.ok(
      Math.abs(finalEnergy - refU1.energy) / refU1.energy < 1e-3,
      `resample=${resample}: math integ(CH1) final energy=${finalEnergy} vs ref ${refU1.energy}`
    );

    // 4. Standalone evaluateRPN WITHOUT explicit gapThresholdOverride
    const aliases = { CH1: u1.id, CH2: u2.id };
    const rpnMean = toRPN(tokenizeMath('mean(CH1)', aliases, parsed.channels));
    const rpnRms = toRPN(tokenizeMath('rms(CH1)', aliases, parsed.channels));
    const evalT = u1.rawT ?? u1.t;
    const standaloneMean = evaluateRPN(rpnMean, parsed.channels, aliases, evalT.length, 1e-6, evalT);
    const standaloneRms = evaluateRPN(rpnRms, parsed.channels, aliases, evalT.length, 1e-6, evalT);
    assert.ok(
      Math.abs(standaloneMean[0] - refU1.mean) / refU1.mean < 1e-3,
      `resample=${resample}: standalone evaluateRPN mean=${standaloneMean[0]} vs ref ${refU1.mean}`
    );
    assert.ok(
      Math.abs(standaloneRms[0] - refU1.rms) / refU1.rms < 1e-3,
      `resample=${resample}: standalone evaluateRPN rms=${standaloneRms[0]} vs ref ${refU1.rms}`
    );

    // 5. Custom measurement expression on adaptive-solver channel
    const customRes = evaluateCustomMeasurementDetailed(
      {
        id: 'c_rms',
        label: 'CustomRMS',
        shortLabel: 'cRMS',
        expression: 'rms(x)',
        unitType: 'signal',
      },
      u1,
      mU1,
      'entire',
      u1ViewAll,
      OFF_CURSORS
    );
    assert.equal(customRes.status, 'OK');
    const customVal = requireNum(customRes.value, 'customRes.value');
    assert.ok(
      Math.abs(customVal - refU1.rms) / refU1.rms < 1e-3,
      `resample=${resample}: custom measurement rms(x)=${customVal} vs ref ${refU1.rms}`
    );
  }
});

test('Fix 1 Regression Guard: real measured CSV with a missing-sample gap still blocks cross-gap integration', () => {
  // Uniform 1 ms measured CSV with a 50 ms missing-data dropout (50x medianDt >> 3.5x)
  const lines = ['time,V_meas'];
  for (let i = 0; i < 20; i++) {
    lines.push(`${(i * 1e-3).toFixed(6)},1.0`);
  }
  // 50 ms dropout where voltage jumps from 1.0 to 101.0
  for (let i = 0; i < 20; i++) {
    lines.push(`${(0.070 + i * 1e-3).toFixed(6)},101.0`);
  }
  const csvText = lines.join('\n');
  assert.equal(isLtspiceExportText(csvText), false);

  const preview = previewCsv(csvText);
  assert.notEqual(preview.quality?.timebasePolicy, 'adaptive-solver');

  const parsed = parseFullCsv(csvText, {
    delimiter: preview.delimiter,
    hasHeader: preview.hasHeader,
    skipLines: preview.skipLines,
    timeColIndex: preview.timeColIndex,
    timeUnit: preview.timeUnit,
    columnMappings: preview.columnMappings,
    resample: false,
    colors: COLORS,
  });

  const ch = parsed.channels[parsed.drawOrder[0]];
  assert.equal(ch.metadata?.timebasePolicy, 'measured-clock');

  const m = computeMeasurements(
    ch,
    'entire',
    { startIndex: 0, endIndex: ch.t.length - 1 },
    OFF_CURSORS
  );
  const expectedGapProtectedRms = Math.sqrt((1 * 1 + 101 * 101) / 2);
  const measuredRms = requireNum(m.rms, 'measured gap rms');
  assert.ok(
    Math.abs(measuredRms - expectedGapProtectedRms) < 0.05,
    `Measured CSV must keep gap protection: got rms=${measuredRms}, expected=${expectedGapProtectedRms}`
  );
});

test('Fix 2 Lifecycle Consistency: .graphx save/reopen, Δt time shift, and waveform edits stay consistent with rawT/rawV', () => {
  const { text, rawT, u1V } = buildAdaptiveLtspiceExportText(2.5e-3);
  const refU1 = piecewiseLinearStats(rawT, u1V);
  const preview = previewCsv(text);
  const parsed = parseFullCsv(text, {
    delimiter: preview.delimiter,
    hasHeader: preview.hasHeader,
    skipLines: preview.skipLines,
    timeColIndex: preview.timeColIndex,
    timeUnit: preview.timeUnit,
    columnMappings: preview.columnMappings,
    resample: true,
    colors: COLORS,
  });

  const u1 = parsed.channels[parsed.drawOrder[0]];
  const viewAll = { startIndex: 0, endIndex: u1.t.length - 1 };
  const rmsBefore = requireNum(
    computeMeasurements(u1, 'entire', viewAll, OFF_CURSORS).rms,
    'rmsBefore'
  );
  assert.ok(Math.abs(rmsBefore - refU1.rms) / refU1.rms < 1e-3);

  // 1. Δt shift keeps rawT synchronized with t
  const shiftSec = 1.25e-3;
  applyChannelTimeShift(u1, shiftSec);
  assert.ok(Math.abs(u1.t[0] - shiftSec) < 1e-9);
  assert.ok(u1.rawT && Math.abs(u1.rawT[0] - shiftSec) < 1e-9);
  const shiftedCur = computeMeasurements(u1, 'cursors', viewAll, {
    enabled: true,
    mode: 'x',
    x1: shiftSec,
    x2: shiftSec + 2.5e-3,
    y1: null,
    y2: null,
    trackingChannel: null,
  });
  const shiftedRms = requireNum(shiftedCur.rms, 'shiftedCur.rms');
  assert.ok(Math.abs(shiftedRms - refU1.rms) / refU1.rms < 1e-3);

  // 2. .graphx session save & reopen preserves rawT/rawV, timebasePolicy, timeShiftSec, and Math accuracy
  const mathCh = evaluateMathExpression('rms(CH1)', parsed.channels, parsed.drawOrder, 'math_1', 'RMS_U1');
  const channelsWithMath: Record<string, WaveformChannel> = {
    ...parsed.channels,
    [mathCh.id]: mathCh,
  };
  const drawOrderWithMath = [...parsed.drawOrder, mathCh.id];

  const tab: TabState = {
    id: 'tab_1',
    fileName: 'ltspice_test.txt',
    channels: channelsWithMath,
    drawOrder: drawOrderWithMath,
    view: { startIndex: 0, endIndex: u1.t.length - 1 },
    cursors: { ...OFF_CURSORS },
    annotations: [],
    annotationMode: false,
    annotationsVisible: true,
    isOverlap: false,
    plotMode: 'time',
    fftOptions: {
      range: 'entire',
      window: 'hann',
      scale: 'db',
      zeroPadding: 1,
      removeDC: true,
    },
    motorConfig: { rpm: null, polePairs: 4, enabled: false },
    triggerConfig: {
      enabled: false,
      channelId: u1.id,
      type: 'rising',
      level: 0,
      positionPercent: 50,
    },
    measurementGate: 'entire',
    separateView: false,
  };

  const json = serializeSession([tab], 0);
  const restored = deserializeSession(json);
  const restoredU1 = restored.tabs[0].channels[u1.id];
  const restoredMath = restored.tabs[0].channels[mathCh.id];

  assert.equal(restoredU1.metadata?.timebasePolicy, 'adaptive-solver');
  assert.equal(restoredU1.metadata?.resampledFromNonUniform, true);
  assert.ok(restoredU1.rawT && restoredU1.rawT.length === rawT.length);
  assert.ok(Math.abs((restoredU1.timeShiftSec ?? 0) - shiftSec) < 1e-12);
  assert.ok(Math.abs(restoredU1.rawT[0] - shiftSec) < 1e-9);

  const restoredRms = requireNum(
    computeMeasurements(restoredU1, 'entire', viewAll, OFF_CURSORS).rms,
    'restoredRms'
  );
  assert.ok(Math.abs(restoredRms - refU1.rms) / refU1.rms < 1e-3);
  assert.ok(Math.abs(restoredMath.v[0] - refU1.rms) / refU1.rms < 1e-3);

  // Resetting Δt on restored channel restores BOTH t and rawT back to 0
  resetChannelTimeShift(restoredU1);
  assert.ok(Math.abs(restoredU1.t[0]) < 1e-12);
  assert.ok(restoredU1.rawT && Math.abs(restoredU1.rawT[0]) < 1e-12);

  // 3. Waveform editing sets hasEdits=true so Measurements/AC-mean read edited v instead of stale rawV,
  //    and revertChannelToReference restores exact rawV accuracy
  const meanBeforeEdit = requireNum(
    computeMeasurements(restoredU1, 'entire', viewAll, OFF_CURSORS).average,
    'meanBeforeEdit'
  );
  applyGlobalEdit(restoredU1, { type: 'gain', value: 2 });
  assert.equal(restoredU1.hasEdits, true);
  const meanAfterGain2 = requireNum(
    computeMeasurements(restoredU1, 'entire', viewAll, OFF_CURSORS).average,
    'meanAfterGain2'
  );
  const acAfterGain2 = computeChannelMean(restoredU1);
  assert.ok(
    Math.abs(meanAfterGain2 - 2 * meanBeforeEdit) / (2 * meanBeforeEdit) < 0.02,
    `Edited channel mean ${meanAfterGain2} should reflect 2x gain (~${2 * meanBeforeEdit})`
  );
  assert.ok(Math.abs(acAfterGain2 - meanAfterGain2) / meanAfterGain2 < 1e-3);

  revertChannelToReference(restoredU1);
  assert.equal(restoredU1.hasEdits, false);
  const rmsAfterRevert = requireNum(
    computeMeasurements(restoredU1, 'entire', viewAll, OFF_CURSORS).rms,
    'rmsAfterRevert'
  );
  assert.ok(Math.abs(rmsAfterRevert - refU1.rms) / refU1.rms < 1e-3);
});

test('Adaptive-timestep MinMax decimation eliminates multi-microsecond diagonal ramps across sparse flat valleys while preserving switching peaks', () => {
  const period = 62.5e-6; // 16 kHz
  const nCycles = 96; // 6 ms total
  const tList: number[] = [];
  const vList: number[] = [];

  const pushPt = (t: number, v: number) => {
    if (tList.length > 0 && t <= tList[tList.length - 1] + 1e-13) return;
    tList.push(t);
    vList.push(v);
  };

  for (let c = 0; c < nCycles; c++) {
    const t0 = c * period;
    // Simulate LTspice waveform compression omitting the 1st spike on periodic cycles (e.g. every 5th cycle)
    const missingFirstSpike = c % 5 === 1;
    pushPt(t0 + 0.1e-6, 2.32);
    pushPt(t0 + 0.2e-6, 1.98);
    if (missingFirstSpike) {
      // Jumps straight to ~31 W at 0.5 us without dense pre-spike points
      pushPt(t0 + 0.5e-6, 30.9);
    } else {
      pushPt(t0 + 0.44e-6, 30.0);
      pushPt(t0 + 0.46e-6, 175.0);
      pushPt(t0 + 0.485e-6, 345.0);
      pushPt(t0 + 0.50e-6, 28.4);
    }
    pushPt(t0 + 0.505e-6, 9.0);
    pushPt(t0 + 0.53e-6, -0.05);
    pushPt(t0 + 0.60e-6, 0.1);
    // Dense 2nd switching spike (~372 W, ~150 dense samples to mirror LTspice adaptive bursts)
    for (let k = 0; k < 40; k++) {
      const dt = (0.61 + k * 0.003) * 1e-6;
      const peakFactor = Math.exp(-Math.pow((dt - 0.66e-6) / 0.025e-6, 2));
      pushPt(t0 + dt, 2.3 + 370 * peakFactor);
    }
    // Dense recovery tail
    for (let k = 0; k < 120; k++) {
      pushPt(t0 + (0.75 + k * 0.02) * 1e-6, 2.32 + 5 * Math.exp(-k / 20));
    }
    // Sparse adaptive conduction valley (2-6 us steps across ~58 us)
    for (let us = 4; us <= 58; us += 4) {
      pushPt(t0 + us * 1e-6, 2.32);
    }
  }
  pushPt(nCycles * period, 2.32);

  const t = Float64Array.from(tList);
  const v = Float32Array.from(vList);

  for (const width of [1000, 1200, 1400]) {
    const segs = buildDecimatedSegments(t, (i) => v[i], 0, t.length, width, 'minmax', Infinity);
    assert.equal(segs.length, 1);
    const pts = segs[0];
    let maxVal = -Infinity;
    let fakeRamps = 0;
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].value > maxVal) maxVal = pts[i].value;
      if (i > 0) {
        const dtUs = (pts[i].time - pts[i - 1].time) * 1e6;
        const dv = Math.abs(pts[i].value - pts[i - 1].value);
        if (dtUs > 10 && dv > 10) {
          fakeRamps++;
        }
      }
    }
    assert.equal(fakeRamps, 0, `width=${width}: must not draw >10 us diagonal ramps across flat valleys`);
    assert.ok(maxVal > 370, `width=${width}: must preserve narrow 372 W switching peaks (got ${maxVal})`);
  }

  // Also verify mixed 2-pulse / 1-pulse cycles still measure exact 16 kHz without parity drift
  const ch: WaveformChannel = {
    id: 'lt_mixed_ch',
    name: 'V(N002)*Ix(U1:1)',
    unit: 'W',
    color: COLORS[0],
    visible: true,
    t,
    v,
    fs: 1 / 20e-9,
    dt: 20e-9,
    isMath: false,
    sourceChannelIds: [],
    vMin: -10,
    vMax: 400,
    metadata: {
      isUniformSampling: false,
      qualityStatus: 'non-uniform',
      sampleRate: 1 / 20e-9,
      nominalDt: 20e-9,
      medianDt: 20e-9,
      meanDt: (nCycles * period) / t.length,
      minDt: 3e-9,
      maxDt: 4.5e-6,
      jitterRms: 0,
      jitterMax: 0,
      gapCount: 0,
      gapIndices: [],
      originalSampleCount: t.length,
      originalTimeStart: t[0],
      originalTimeEnd: t[t.length - 1],
      droppedSamples: 0,
      invalidSamples: 0,
      timebasePolicy: 'adaptive-solver',
    },
  };
  const meas = computeMeasurements(ch, 'entire', { startIndex: 0, endIndex: t.length - 1 }, OFF_CURSORS);
  const freq = requireNum(meas.frequency, 'mixed-cycle frequency');
  const per = requireNum(meas.period, 'mixed-cycle period');
  assert.ok(Math.abs(freq - 16000) / 16000 < 0.005, `Expected ~16000 Hz, got ${freq} Hz`);
  assert.ok(Math.abs(per - 62.5e-6) / 62.5e-6 < 0.005, `Expected ~62.5 us, got ${per * 1e6} us`);
  assert.ok((meas.cycleCount ?? 0) >= 90, `Expected >= 90 cycles, got ${meas.cycleCount}`);
});

