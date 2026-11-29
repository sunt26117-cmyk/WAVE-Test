import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBenchOperatingPoint, reconcileBenchCsv } from './benchReconciliation';
import { evaluatePwmTiming, evaluateShutdownSoa } from './pwmTiming';
import { simulateDynamicPmsm } from './dynamicPmsm';
import { SOA_PRESETS } from '../dynamicSoa';
import type { WaveformChannel } from '../../types/models';
import { analyzeSamplingQuality } from '../qualityCheck';
import { DEMO_MOTOR_PARAMS } from './demoData';
import { forwardVerifyPoint, solveSinglePoint } from './motorPhysics';
import { synthesizeSixMosWaveform } from './thermalExporter';
import { buildThermalHandoffFromSixMos } from './scopeBridge';
import { DEFAULT_FOC_MODEL, simulateFocMissionProfile } from '../focThermal';

test('bench compares synchronous signed powers on a nonuniform timebase', () => {
  const summary = reconcileBenchCsv([
    'Time_s,Vdc_V,Idc_A,Speed_rpm,Torque_Nm,Pmotor_W,Tboard_C,Ia_A,Duty_A',
    '0,10,-4,600,-1,-50,60,1,0.4',
    '0.25,11,-3,600,-1,-50,60,1,0.4',
    '1,14,0,600,-1,-50,60,1,0.4',
  ].join('\n'));
  assert.ok(Math.abs(summary.dcInputW - (-68 / 3)) < 1e-12);
  assert.ok(Math.abs(summary.shaftW + 20 * Math.PI) < 1e-12);
  assert.ok(Math.abs(summary.inverterLossW! - (50 - 68 / 3)) < 1e-12);
  assert.equal(summary.boardC, 60);
  assert.equal(summary.channelMeans.Ia_A, 1);
});

test('bench rejects unmatched data and sampling gaps', () => {
  const header = 'Time_s,Vdc_V,Idc_A,Speed_rpm,Torque_Nm\n';
  assert.throws(() => reconcileBenchCsv(header + '0,12,,0,1\n1,12,1,0,1'), /Idc_A/);
  assert.throws(() => reconcileBenchCsv(header + [0, 1, 2, 3, 30].map((t) => `${t},12,1,0,1`).join('\n')), /采样缺口/);
});

test('PWM timing budgets both half-cycle windows and detects missing bootstrap refresh', () => {
  const input = {
    fswKhz: 20, dutyPct: [70, 50, 30] as [number, number, number],
    deadUs: 0.5, propagationUs: 0.2, settlingUs: 0.7, apertureUs: 0.3,
    minPulseUs: 0.5, bootstrapRefreshUs: 1,
  };
  const check = evaluatePwmTiming(input);
  assert.equal(check.periodUs, 50);
  assert.deepEqual(check.windows.map((w) => w.highPhases), ['A', 'AB']);
  assert.ok(check.windows.every((w) => Math.abs(w.marginUs - 3.3) < 1e-12));
  const clamped = evaluatePwmTiming({ ...input, dutyPct: [100, 50, 50] });
  assert.equal(clamped.legs[0].bootstrapOk, false);
  assert.ok(clamped.windows[1].marginUs < 0);
});

test('dynamic PMSM refuses an unsupported bus override instead of using nominal voltage', () => {
  assert.throws(() => simulateDynamicPmsm({
    polePairs: 4, rsOhm: 0.1, ldH: 0.001, lqH: 0.001, psiFVs: 0.01, jKgM2: 0.1,
    bNmSPerRad: 0, tCoulombNm: 0, vBusV: 12, iMaxA: 20, controlMode: 'open_loop_vdq',
  }, {
    durationSec: 0.01, dtOutSec: 0.001,
    scenario: [{ tStartSec: 0, tEndSec: 0.01, tLoadNm: 0, vqRefV: 3, vBusV: 0.3 }],
  }), /0.5 V/);
});

function measuredChannel(name: string, unit: string, timesUs: number[], values: number[]): WaveformChannel {
  const t = Float64Array.from(timesUs, (time) => time * 1e-6);
  const metadata = analyzeSamplingQuality(t);
  return {
    id: name, name, unit, color: '#fff', visible: true, vMin: 0, vMax: 60,
    t, v: Float32Array.from(values), fs: null, dt: null, isMath: false, sourceChannelIds: [], metadata,
  };
}

test('shutdown SOA rejects a waveform with no samples in the shutdown interval', () => {
  const vds = measuredChannel('VDS', 'V', [0, 100, 200], [13.5, 13.5, 13.5]);
  const ids = measuredChannel('ID', 'A', [0, 100, 200], [1, 1, 1]);
  assert.throws(() => evaluateShutdownSoa(vds, ids, SOA_PRESETS[0], 10e-6, 1, 0), /采样不足/);
});

test('shutdown SOA counts pre-trigger pulse duration and requires open pulses to use DC curves', () => {
  const time = Array.from({ length: 41 }, (_, i) => i * 50);
  const vds = measuredChannel('VDS', 'V', time, time.map(() => 30));
  const ids = measuredChannel('ID', 'A', time, time.map((t) => t > 0 && t < 1900 ? 35 : 0));
  const result = evaluateShutdownSoa(vds, ids, SOA_PRESETS[0], 1800e-6, 125, 0).result;
  assert.equal(result.status, 'FAIL');
  assert.ok(Math.abs(result.worstPulseWidthSec - 0.0019) < 1e-10);
  const clipped = measuredChannel('ID', 'A', time, time.map((t) => t < 1900 ? 35 : 0));
  const clippedResult = evaluateShutdownSoa(vds, clipped, SOA_PRESETS[0], 1800e-6, 125, 0).result;
  assert.equal(clippedResult.status, 'FAIL');
  assert.equal(clippedResult.worstPulseWidthSec, 1);
  assert.ok(clippedResult.warnings.some((warning) => warning.includes('DC SOA')));
});

test('dissipative braking has a selectable opposing Iq for positive bus current', () => {
  for (const betaSat of [0, 0.001]) {
    const params = {
      ...DEMO_MOTOR_PARAMS, kePrime: 0.008, rLL25Ohm: 0.12, lLLmH: 0.05,
      tCoilC: 25, iIdleA: 0, etaInv: 1, iDeadbandA: 0, rLineOhm: 0, p0A: 0, p0B: 0, betaSat,
    };
    const forward = forwardVerifyPoint(-30, 1500, 13.5, params);
    assert.ok(forward.iBusEstA > 0 && forward.pOutW < 0);
    const input = { vMeasV: 13.5, iBusA: forward.iBusEstA, nRpm: 1500, tAmbC: 25, fsHz: 20_000, durationS: 0.05 };
    const preview = solveSinglePoint(input.vMeasV, input.iBusA, input.nRpm, params);
    assert.ok(preview.iqCandidatesA.some((iq) => iq > 0) && preview.iqCandidatesA.some((iq) => Math.abs(iq + 30) < 1e-8));
    assert.equal(buildThermalHandoffFromSixMos(synthesizeSixMosWaveform(input, params), params, 1500, 25), null);
    const confirmed = synthesizeSixMosWaveform({ ...input, confirmedIqA: -30 }, params);
    const payload = buildThermalHandoffFromSixMos(confirmed, params, 1500, 25);
    assert.ok(payload && Math.abs(payload.steadyOperatingPoint.iqPeakA + 30) < 1e-8);
    assert.ok(payload.steadyOperatingPoint.mechanicalPowerW! < 0);
  }
});

test('a mixed bench trace cannot pass the steady match just because its average speed and torque cancel', () => {
  const stats = reconcileBenchCsv([
    'Time_s,Vdc_V,Idc_A,Speed_rpm,Torque_Nm',
    '0,13.5,2,3000,1',
    '1,13.5,2,-3000,-1',
  ].join('\n'));
  const model = { vBusConstV: 13.5, mechanicalSpeedRpm: 0, torqueNm: 0 };
  const reasons = checkBenchOperatingPoint(stats, model);
  assert.equal(reasons.length, 2);
  assert.ok(reasons.some((reason) => reason.includes('转速')));
  assert.deepEqual(checkBenchOperatingPoint(reconcileBenchCsv([
    'Time_s,Vdc_V,Idc_A,Speed_rpm,Torque_Nm',
    '0,13.48,2,0,0',
    '1,13.54,2,0,0',
  ].join('\n')), model), []);
});

test('a 50 ms rotating stage at 0.5 Hz heats devices according to the initial 9-degree arc', () => {
  const mos = {
    rdsOn25Mohm: 5, tempCoeffAlphaPerC: 0, vsdV: 0.8, eonPlusEoffUj: 10,
    vRefV: 13.5, iRefA: 10, qrrNc: 0, eonIncludesQrr: true, eossUj: 2,
  };
  const baseCtrl = {
    vBusConstV: 13.5, tAmbC: 25, fswHz: 20_000, tDeadNs: 450,
    modDepthM: 0.5, pfAngleDeg: 0, modulation: 'SVPWM' as const,
  };
  const options = {
    model: DEFAULT_FOC_MODEL, mos, baseCtrl, maxTimelinePoints: 200,
  };
  const stage = {
    label: 'slow', mode: 'rotating' as const, durationSec: 0.05, iqPeakA: 20,
    electricalFrequencyHz: 0.5, mechanicalSpeedRpm: 5, vBusV: 13.5, modDepthM: 0.5,
  };
  const at90 = simulateFocMissionProfile({ ...options, stages: [{ ...stage, electricalAngleDeg: 90 }] });
  const at270 = simulateFocMissionProfile({ ...options, stages: [{ ...stage, electricalAngleDeg: 270 }] });
  assert.equal(at90.stageSummaries[0].hottestKey, 'AH');
  assert.equal(at270.stageSummaries[0].hottestKey, 'AL');
  assert.ok(at90.tj.AH.at(-1)! > at90.tj.AL.at(-1)!);
});

test('dynamic PMSM applies the same lower voltage bound to the base bus', () => {
  assert.throws(() => simulateDynamicPmsm({
    polePairs: 4, rsOhm: 0.1, ldH: 0.001, lqH: 0.001, psiFVs: 0.01, jKgM2: 0.1,
    bNmSPerRad: 0, tCoulombNm: 0, vBusV: 0.3, iMaxA: 20, controlMode: 'open_loop_vdq',
  }, { durationSec: 0.01, dtOutSec: 0.001, scenario: [] }), /0.5 V/);
});

test('inverse does not assume that zero terminal power is always zero torque', () => {
  const motor = {
    ...DEMO_MOTOR_PARAMS, kePrime: 0.008, rLL25Ohm: 0.12, lLLmH: 0.05,
    iIdleA: 0, etaInv: 1, rLineOhm: 0, betaSat: 0, tCoilC: 25,
  };
  const result = solveSinglePoint(13.5, 0, 1500, motor);
  assert.equal(result.iqA, 0);
  assert.equal(result.alerts.iqSignAmbiguous, true);
  const brakingIq = result.iqCandidatesA.find((iq) => iq < 0);
  assert.ok(brakingIq !== undefined);
  const confirmed = solveSinglePoint(13.5, 0, 1500, motor, brakingIq);
  assert.equal(confirmed.iqA, brakingIq);
  assert.ok(confirmed.iqBranchConfirmed && confirmed.pOutW < 0);
});
