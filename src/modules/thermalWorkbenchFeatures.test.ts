import test from 'node:test';
import assert from 'node:assert/strict';
import type { WaveformChannel } from '../types/models';
import {
  classifyPhysicalUnit,
  filterChannelsByPhysicalUnit,
  isChannelUnitCompatible,
  matchBestChannelForRole,
} from './thermalChannelMatcher';
import {
  evaluateSharedRdsFactorAtTj,
  evaluateSharedRdsOnTjState,
  fitQuadraticCoeffsFromRdsCurve,
} from './sharedRdsOnTjController';
import { createBuk7Q6R0_40HRdsCurveJson } from './focMosDeviceProfiles';
import { computeLossWithDeskewAndEoss } from './thermalEngine';
import { analyzeSamplingQuality } from './qualityCheck';

function stubChannel(id: string, name: string, unit: string): WaveformChannel {
  const t = new Float64Array([0, 1e-6, 2e-6]);
  return {
    id,
    name,
    unit,
    color: '#38bdf8',
    t,
    v: new Float32Array([0, 1, 0]),
    visible: true,
    vMin: 0,
    vMax: 1,
    coupling: 'DC',
    inverted: false,
    isMath: false,
    sourceChannelIds: [],
    fs: 1e6,
    dt: 1e-6,
    metadata: analyzeSamplingQuality(t),
  };
}

test('Strict physical unit classification and dropdown filtering rejects incompatible units', () => {
  assert.equal(classifyPhysicalUnit('℃'), 'temperature');
  assert.equal(classifyPhysicalUnit('°C'), 'temperature');
  assert.equal(classifyPhysicalUnit('W'), 'power');
  assert.equal(classifyPhysicalUnit('mW'), 'power');
  assert.equal(classifyPhysicalUnit('kW'), 'power');
  assert.equal(classifyPhysicalUnit('V'), 'voltage');
  assert.equal(classifyPhysicalUnit('mV'), 'voltage');
  assert.equal(classifyPhysicalUnit('A'), 'current');
  assert.equal(classifyPhysicalUnit('mA'), 'current');
  assert.equal(classifyPhysicalUnit('Hz'), null);

  const channels = [
    stubChannel('c_temp_c', 'Tj_MOS', '°C'),
    stubChannel('c_temp_cn', 'T_pcb', '℃'),
    stubChannel('c_temp_fake', 'Temp_sensor_voltage', 'V'),
    stubChannel('c_pwr_w', 'P_mos', 'W'),
    stubChannel('c_pwr_mw', 'P_driver', 'mW'),
    stubChannel('c_pwr_fake', 'Power_scaled', 'V'),
    stubChannel('c_vds', 'V(D,S)', 'V'),
    stubChannel('c_vgs', 'V(g,s)', 'V'),
    stubChannel('c_vbus', 'V(Vbus)', 'V'),
    stubChannel('c_ids_upper', 'I(M1:D)', 'A'),
    stubChannel('c_ids_lower', 'i_leak', 'mA'),
    stubChannel('c_not_curr', 'I_sense_voltage', 'V'),
  ];

  // Temperature selector strictly allows ℃ / °C only
  const tempOnly = filterChannelsByPhysicalUnit(channels, 'temperature');
  assert.deepEqual(tempOnly.map((c) => c.id), ['c_temp_c', 'c_temp_cn']);
  assert.equal(isChannelUnitCompatible(channels.find((c) => c.id === 'c_temp_fake'), 'temperature'), false);

  // Power selector strictly allows W / mW / kW only
  const pwrOnly = filterChannelsByPhysicalUnit(channels, 'power');
  assert.deepEqual(pwrOnly.map((c) => c.id), ['c_pwr_w', 'c_pwr_mw']);
  assert.equal(isChannelUnitCompatible(channels.find((c) => c.id === 'c_pwr_fake'), 'power'), false);

  // Current selector strictly allows A / mA only (never V even if named I_sense_voltage)
  const currOnly = filterChannelsByPhysicalUnit(channels, 'current');
  assert.deepEqual(currOnly.map((c) => c.id), ['c_ids_upper', 'c_ids_lower']);
});

test('Auto channel matcher prioritizes V(d,s)/V(D,S)/Vds, Vgs/Vbus, and uppercase-I current channels', () => {
  const channels = [
    stubChannel('v_aux', 'V(aux)', 'V'),
    stubChannel('v_ds_parens', 'V(d,s)', 'V'),
    stubChannel('v_gs_parens', 'V(G,S)', 'V'),
    stubChannel('v_bus', 'Vbus_dc', 'V'),
    stubChannel('i_lower', 'ids_low', 'A'),
    stubChannel('i_upper', 'Id_M1', 'A'),
    stubChannel('i_volt', 'Ids_shunt', 'V'),
  ];

  assert.equal(matchBestChannelForRole(channels, 'vds')?.id, 'v_ds_parens');
  assert.equal(matchBestChannelForRole(channels, 'vgs')?.id, 'v_gs_parens');
  assert.equal(matchBestChannelForRole(channels, 'vbus')?.id, 'v_bus');
  // Uppercase 'I' with current unit wins over lowercase 'ids_low' and ignores 'Ids_shunt' (V)
  assert.equal(matchBestChannelForRole(channels, 'ids')?.id, 'i_upper');

  // Also test V(D,S) uppercase & Vds naming
  const channels2 = [
    stubChannel('v_other', 'CH1', 'V'),
    stubChannel('v_ds_cap', 'V(D,S)', 'V'),
    stubChannel('i_ltspice', 'I(R_shunt)', 'mA'),
  ];
  assert.equal(matchBestChannelForRole(channels2, 'vds')?.id, 'v_ds_cap');
  assert.equal(matchBestChannelForRole(channels2, 'ids')?.id, 'i_ltspice');
});

test('Shared Target MOSFET Rds(on)-Tj evaluator supports both linear alpha and BUK7 curve & feeds thermalEngine loss feedback', () => {
  // 1) Linear alpha mode
  const linearEv = evaluateSharedRdsOnTjState({
    rdsOn25Mohm: 5.0,
    alphaPctPerC: 0.5,
    operatingVgsV: 10,
    rds25ReferenceVgsV: 10,
    confirmed: true,
    curveJsonText: '',
  });
  assert.equal(linearEv.mode, 'linear_alpha');
  assert.equal(linearEv.curve, null);
  assert.ok(Math.abs(evaluateSharedRdsFactorAtTj({ alphaPctPerC: 0.5 }, 125) - 1.5) < 1e-9);

  // 2) Curve mode (BUK7Q6R0-40H)
  const curveJson = createBuk7Q6R0_40HRdsCurveJson();
  const curveEv = evaluateSharedRdsOnTjState({
    rdsOn25Mohm: 6.0,
    alphaPctPerC: 0.45,
    operatingVgsV: 10,
    rds25ReferenceVgsV: 10,
    confirmed: true,
    curveJsonText: curveJson,
  });
  assert.equal(curveEv.mode, 'curve');
  assert.ok(curveEv.curve !== null);
  const quad = fitQuadraticCoeffsFromRdsCurve(curveEv.curve!);
  assert.ok(quad.c1PerC > 0, `Expected positive fitted c1PerC, got ${quad.c1PerC}`);
  const factor125 = evaluateSharedRdsFactorAtTj({ alphaPctPerC: 0.45, curve: curveEv.curve }, 125);
  assert.ok(factor125 > 1.3 && factor125 < 2.2, `Expected realistic BUK7 Rds factor at 125°C, got ${factor125}`);

  // 3) Shared rdsFactorAtTj callback increases conduction loss in computeLossWithDeskewAndEoss when Tj > 25°C
  const n = 200;
  const t = new Float64Array(n);
  const vds = new Float32Array(n);
  const ids = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    t[i] = i * 1e-5;
    vds[i] = 0.24; // 40A * 6mOhm at 25C
    ids[i] = 40;
  }
  const vCh: WaveformChannel = { ...stubChannel('v', 'Vds', 'V'), t, v: vds, vMin: 0.24, vMax: 0.24, fs: 1e5, dt: 1e-5 };
  const iCh: WaveformChannel = { ...stubChannel('i', 'Ids', 'A'), t, v: ids, vMin: 40, vMax: 40, fs: 1e5, dt: 1e-5 };
  const stages = [{ r: 1.0, c: 0.01, tauEst: 0.01, layerLabel: 'L1' }];

  const noFb = computeLossWithDeskewAndEoss(vCh, iCh, stages, {
    deskewNs: 0,
    eossUj: 0,
    rdsOn25Mohm: 6.0,
    tempCoeffAlphaPerC: 0,
    rdsFeedbackEnabled: false,
    tAmbC: 125,
  });
  const withCurveFb = computeLossWithDeskewAndEoss(vCh, iCh, stages, {
    deskewNs: 0,
    eossUj: 0,
    rdsOn25Mohm: 6.0,
    tempCoeffAlphaPerC: 0,
    rdsFactorAtTj: (tj) => evaluateSharedRdsFactorAtTj({ alphaPctPerC: 0, curve: curveEv.curve }, tj),
    rdsFeedbackEnabled: true,
    tAmbC: 125,
  });

  assert.equal(noFb.incomplete, false);
  assert.equal(withCurveFb.incomplete, false);
  assert.ok(
    withCurveFb.pLossMeanW > noFb.pLossMeanW * 1.25,
    `Expected shared curve feedback at 125°C to increase conduction loss noticeably: ${withCurveFb.pLossMeanW} vs ${noFb.pLossMeanW}`
  );
});
