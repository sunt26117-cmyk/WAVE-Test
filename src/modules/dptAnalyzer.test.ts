import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeDoublePulseTest,
  computeDptAveragedPowers,
  generateDptDemoChannels,
} from './dptAnalyzer';
import { analyzeSamplingQuality } from './qualityCheck';
import type { WaveformChannel } from '../types/models';

function makeChannel(
  id: string,
  name: string,
  unit: string,
  t: Float64Array,
  v: Float32Array,
  adaptive = false
): WaveformChannel {
  const dt = t.length > 1 ? (t[t.length - 1] - t[0]) / (t.length - 1) : 1e-9;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < v.length; i++) {
    if (v[i] < vMin) vMin = v[i];
    if (v[i] > vMax) vMax = v[i];
  }
  const meta = analyzeSamplingQuality(t);
  return {
    id,
    name,
    unit,
    color: '#2563eb',
    t,
    v,
    visible: true,
    vMin: Number.isFinite(vMin) ? vMin : 0,
    vMax: Number.isFinite(vMax) ? vMax : 1,
    coupling: 'DC',
    inverted: false,
    isMath: false,
    sourceChannelIds: [],
    fs: dt > 0 ? 1 / dt : 1e9,
    dt,
    metadata: adaptive ? { ...meta, timebasePolicy: 'adaptive-solver' } : meta,
  };
}

/**
 * Generates a textbook LTspice-style Double Pulse Test capture starting from OFF-state:
 * - [0, 2 us]: initial OFF-state (Vgs=0, Vds=Vbus, Ids=0)
 * - [2, 12 us]: Pulse 1 ON (inductor ramps 0 -> iLoad1)
 * - [12, 12.1 us]: Pulse 1 Turn-Off (Vds rises linearly in tVrise, then Ids falls linearly in tIfall)
 * - [12.1, 17 us]: Freewheeling OFF-state (Vgs=0, Vds=Vbus, Ids=0)
 * - [17, 17.1 us]: Pulse 2 Turn-On (Ids rises with Irr spike, Vds falls)
 * - [17.1, 18.5 us]: Short Pulse 2 ON (inductor ramps iLoad1 -> iLoad2 > iLoad1)
 * - [18.5, 18.6 us]: Pulse 2 final Turn-Off (higher current than Pulse 1!)
 * - [18.6, 22 us]: Final OFF-state
 */
function buildClassicTwoPulseDpt(options?: {
  vBus?: number;
  iLoad1?: number;
  iLoad2?: number;
  rdsOn?: number;
  vgsHigh?: number;
  vgsMiller?: number;
  tVriseNs?: number;
  tIfallNs?: number;
  adaptive?: boolean;
}) {
  const vBus = options?.vBus ?? 48;
  const iLoad1 = options?.iLoad1 ?? 45;
  const iLoad2 = options?.iLoad2 ?? 54;
  const rdsOn = options?.rdsOn ?? 0.004;
  const vgsHigh = options?.vgsHigh ?? 12;
  const vgsMiller = options?.vgsMiller ?? 4.8;
  const tVrise = (options?.tVriseNs ?? 50) * 1e-9;
  const tIfall = (options?.tIfallNs ?? 40) * 1e-9;
  const adaptive = options?.adaptive ?? false;

  const times: number[] = [];
  if (adaptive) {
    // Coarse 400 ns steps on flat intervals, dense 2 ns steps around every switching transition
    const pushRange = (t0: number, t1: number, step: number) => {
      for (let t = t0; t < t1 - 1e-13; t += step) {
        if (times.length === 0 || t > times[times.length - 1] + 1e-13) times.push(t);
      }
    };
    pushRange(0, 1.9e-6, 250e-9);
    pushRange(1.9e-6, 2.2e-6, 2e-9);
    pushRange(2.2e-6, 11.8e-6, 300e-9);
    pushRange(11.8e-6, 12.35e-6, 2e-9);
    pushRange(12.35e-6, 16.8e-6, 300e-9);
    pushRange(16.8e-6, 17.35e-6, 2e-9);
    pushRange(17.35e-6, 18.35e-6, 120e-9);
    pushRange(18.35e-6, 18.85e-6, 2e-9);
    pushRange(18.85e-6, 22.0e-6, 300e-9);
    times.push(22.0e-6);
  } else {
    const dt = 4e-9; // 250 MSa/s over 22 us -> 5501 points
    for (let k = 0; k <= 5500; k++) times.push(k * dt);
  }

  const n = times.length;
  const t = new Float64Array(n);
  const vgs = new Float32Array(n);
  const vds = new Float32Array(n);
  const ids = new Float32Array(n);

  const tP1Start = 2.0e-6;
  const tOff1 = 12.0e-6;
  const tOn2 = 17.0e-6;
  const tOff2 = 18.5e-6;

  for (let i = 0; i < n; i++) {
    const ti = times[i];
    t[i] = ti;

    if (ti < tP1Start) {
      vgs[i] = 0;
      vds[i] = vBus;
      ids[i] = 0;
    } else if (ti < tP1Start + 40e-9) {
      const f = (ti - tP1Start) / 40e-9;
      vgs[i] = vgsHigh * f;
      vds[i] = vBus * (1 - f);
      ids[i] = 0;
    } else if (ti < tOff1) {
      const f = (ti - (tP1Start + 40e-9)) / (tOff1 - (tP1Start + 40e-9));
      const il = iLoad1 * Math.max(0, Math.min(1, f));
      vgs[i] = vgsHigh;
      ids[i] = il;
      vds[i] = rdsOn * il;
    } else if (ti < tOff1 + 20e-9 + tVrise + tIfall + 15e-9) {
      // Pulse 1 Turn-Off:
      // [0, 20ns]: Vgs drops vgsHigh -> vgsMiller
      // [20ns, 20ns + tVrise]: Miller plateau, Vds rises vdsOn -> vBus while Ids = iLoad1
      // [20ns + tVrise, 20ns + tVrise + tIfall]: Vgs drops vgsMiller -> 0, Vds = vBus, Ids drops iLoad1 -> 0
      const dtOff = ti - tOff1;
      const vdsOn = rdsOn * iLoad1;
      if (dtOff < 20e-9) {
        const f = dtOff / 20e-9;
        vgs[i] = vgsHigh - f * (vgsHigh - vgsMiller);
        vds[i] = vdsOn;
        ids[i] = iLoad1;
      } else if (dtOff < 20e-9 + tVrise) {
        const f = (dtOff - 20e-9) / tVrise;
        vgs[i] = vgsMiller;
        vds[i] = vdsOn + f * (vBus - vdsOn);
        ids[i] = iLoad1;
      } else if (dtOff < 20e-9 + tVrise + tIfall) {
        const f = (dtOff - 20e-9 - tVrise) / tIfall;
        vgs[i] = vgsMiller * (1 - f);
        vds[i] = vBus;
        ids[i] = iLoad1 * (1 - f);
      } else {
        vgs[i] = 0;
        vds[i] = vBus;
        ids[i] = 0;
      }
    } else if (ti < tOn2) {
      // Freewheeling OFF-state with mild damped overshoot ringing after Turn-Off
      const tr = ti - (tOff1 + 20e-9 + tVrise + tIfall);
      const ring = tr > 0 && tr < 500e-9 ? 10 * Math.exp(-tr / 80e-9) * Math.sin(2 * Math.PI * 30e6 * tr) : 0;
      vgs[i] = 0;
      vds[i] = vBus + ring;
      ids[i] = 0;
    } else if (ti < tOn2 + 110e-9) {
      // Pulse 2 Turn-On:
      // [0, 20ns]: Vgs rises 0 -> vgsMiller
      // [20ns, 60ns]: Ids rises 0 -> iLoad1 + Irr spike, Vds stays high then begins falling
      // [60ns, 100ns]: Vds falls vBus -> vdsOn during Miller plateau
      // [100ns, 110ns]: Vgs rises vgsMiller -> vgsHigh
      const dtOn = ti - tOn2;
      const vdsOn = rdsOn * iLoad1;
      if (dtOn < 20e-9) {
        vgs[i] = vgsMiller * (dtOn / 20e-9);
        vds[i] = vBus;
        ids[i] = 0;
      } else if (dtOn < 60e-9) {
        const f = (dtOn - 20e-9) / 40e-9;
        vgs[i] = vgsMiller;
        const irrBump = 18 * Math.sin(Math.PI * f);
        ids[i] = iLoad1 * f + irrBump;
        vds[i] = vBus - 0.15 * (vBus - vdsOn) * f;
      } else if (dtOn < 100e-9) {
        const f = (dtOn - 60e-9) / 40e-9;
        vgs[i] = vgsMiller;
        ids[i] = iLoad1;
        vds[i] = vBus * (0.85 * (1 - f)) + vdsOn * f;
      } else {
        const f = (dtOn - 100e-9) / 10e-9;
        vgs[i] = vgsMiller + f * (vgsHigh - vgsMiller);
        vds[i] = vdsOn;
        ids[i] = iLoad1;
      }
    } else if (ti < tOff2) {
      const f = (ti - (tOn2 + 110e-9)) / (tOff2 - (tOn2 + 110e-9));
      const il = iLoad1 + (iLoad2 - iLoad1) * Math.max(0, Math.min(1, f));
      vgs[i] = vgsHigh;
      ids[i] = il;
      vds[i] = rdsOn * il;
    } else if (ti < tOff2 + 20e-9 + tVrise + tIfall) {
      // Pulse 2 final Turn-Off at higher current iLoad2
      const dtOff = ti - tOff2;
      const vdsOn = rdsOn * iLoad2;
      if (dtOff < 20e-9) {
        vgs[i] = vgsHigh - (dtOff / 20e-9) * (vgsHigh - vgsMiller);
        vds[i] = vdsOn;
        ids[i] = iLoad2;
      } else if (dtOff < 20e-9 + tVrise) {
        const f = (dtOff - 20e-9) / tVrise;
        vgs[i] = vgsMiller;
        vds[i] = vdsOn + f * (vBus - vdsOn);
        ids[i] = iLoad2;
      } else {
        const f = (dtOff - 20e-9 - tVrise) / tIfall;
        vgs[i] = vgsMiller * (1 - f);
        vds[i] = vBus;
        ids[i] = iLoad2 * (1 - f);
      }
    } else {
      vgs[i] = 0;
      vds[i] = vBus;
      ids[i] = 0;
    }
  }

  // Analytical E_off for Pulse 1 from 10% Vbus to 2% Ids:
  // Part 1 (Vds rises from 10% Vbus to Vbus at constant I=iLoad1): 0.5 * (0.1*Vbus + Vbus) * iLoad1 * (0.9 * tVrise)
  // Part 2 (Ids falls from iLoad1 to 2% iLoad1 at constant Vds=Vbus): 0.5 * (iLoad1 + 0.02*iLoad1) * Vbus * (0.98 * tIfall)
  const analyticalEoffUj =
    (0.5 * (0.1 * vBus + vBus) * iLoad1 * (0.9 * tVrise) +
      0.5 * (1.02 * iLoad1) * vBus * (0.98 * tIfall)) *
    1e6;

  return {
    vgsCh: makeChannel('vgs', 'Vgs', 'V', t, vgs, adaptive),
    vdsCh: makeChannel('vds', 'Vds', 'V', t, vds, adaptive),
    idsCh: makeChannel('ids', 'Ids', 'A', t, ids, adaptive),
    analyticalEoffUj,
    totalDurationSec: times[times.length - 1] - times[0],
  };
}

test('Classic 2-pulse LTspice DPT starting from OFF-state extracts Pulse 1 Turn-Off (not OFF plateau or Pulse 2 final off)', () => {
  const { vgsCh, vdsCh, idsCh, analyticalEoffUj, totalDurationSec } = buildClassicTwoPulseDpt({
    vBus: 48,
    iLoad1: 45,
    iLoad2: 56,
    tVriseNs: 50,
    tIfallNs: 40,
  });

  const res = analyzeDoublePulseTest(vgsCh, vdsCh, idsCh);
  assert.equal(res.valid, true);
  assert.equal(res.hasTurnOff, true);
  assert.equal(res.hasTurnOn, true);
  assert.ok(res.offWindow, 'offWindow must be detected');
  assert.ok(res.onWindow, 'onWindow must be detected');

  // Must lock onto Pulse 1 Turn-Off (~12.02 us .. 12.11 us), NOT prior OFF-state (<2 us) and NOT Pulse 2 final off (~18.5 us)
  assert.ok(
    res.offWindow.startTime > 11.95e-6 && res.offWindow.startTime < 12.08e-6,
    `Expected Pulse 1 Turn-Off start near 12.025 us, got ${(res.offWindow.startTime * 1e6).toFixed(3)} us`
  );
  assert.ok(
    res.offWindow.endTime > 12.08e-6 && res.offWindow.endTime < 12.15e-6,
    `Expected Pulse 1 Turn-Off end near 12.11 us, got ${(res.offWindow.endTime * 1e6).toFixed(3)} us`
  );

  // Must lock onto Pulse 2 Turn-On (~17.02 us .. 17.10 us)
  assert.ok(
    res.onWindow.startTime > 16.98e-6 && res.onWindow.startTime < 17.06e-6,
    `Expected Pulse 2 Turn-On start near 17.02 us, got ${(res.onWindow.startTime * 1e6).toFixed(3)} us`
  );

  // E_off must match analytical overlap energy closely (NOT 0!)
  assert.ok(res.eOffUj > 80, `Expected non-zero E_off near ${analyticalEoffUj.toFixed(1)} uJ, got ${res.eOffUj}`);
  const relErr = Math.abs(res.eOffUj - analyticalEoffUj) / analyticalEoffUj;
  assert.ok(
    relErr < 0.08,
    `E_off=${res.eOffUj.toFixed(2)} uJ deviated too far from analytical ${analyticalEoffUj.toFixed(2)} uJ (${(relErr * 100).toFixed(1)}%)`
  );
  assert.ok(res.eOnUj > 50, `Expected substantial E_on, got ${res.eOnUj}`);
  assert.ok(res.iLoadA > 42 && res.iLoadA < 48, `Expected iLoadA near 45A, got ${res.iLoadA}`);

  // Whole-period averaged power defaults to capture duration T_window
  assert.equal(res.avgPeriodSource, 'window');
  assert.ok(Math.abs(res.windowDurationSec - totalDurationSec) < 1e-12);
  assert.ok(Math.abs(res.pOffAvgW - (res.eOffUj * 1e-6) / totalDurationSec) < 1e-6);
  assert.ok(Math.abs(res.pOnAvgW - (res.eOnUj * 1e-6) / totalDurationSec) < 1e-6);
  assert.ok(Math.abs(res.pSwTotalAvgW - (res.eSwTotalUj * 1e-6) / totalDurationSec) < 1e-6);
  assert.ok(Math.abs(res.pRecAvgW - (res.eRecUj * 1e-6) / totalDurationSec) < 1e-6);
});

test('Adaptive non-uniform LTspice timebase extracts accurate E_off and E_on without jumping into OFF-state', () => {
  const { vgsCh, vdsCh, idsCh, analyticalEoffUj } = buildClassicTwoPulseDpt({
    vBus: 48,
    iLoad1: 45,
    iLoad2: 58,
    adaptive: true,
  });

  const res = analyzeDoublePulseTest(vgsCh, vdsCh, idsCh);
  assert.equal(res.valid, true);
  assert.equal(res.hasTurnOff, true);
  assert.equal(res.hasTurnOn, true);
  assert.ok(res.offWindow && res.offWindow.startTime > 11.95e-6 && res.offWindow.endTime < 12.15e-6);
  const relErr = Math.abs(res.eOffUj - analyticalEoffUj) / analyticalEoffUj;
  assert.ok(
    relErr < 0.08,
    `Adaptive LTspice E_off=${res.eOffUj.toFixed(2)} uJ vs analytical ${analyticalEoffUj.toFixed(2)} uJ`
  );
  assert.ok(res.eOnUj > 50);
});

test('High Miller plateau (Vgp > Vgs_mid) and low-Vbus 12V MOSFET with high Vds_on extract exact E_off and E_on', () => {
  // VgsHigh=10V (VgsMid=5V) while Miller plateau is 6.2V (> VgsMid), so Vds rises BEFORE Vgs crosses 5V!
  // Also Vbus=12V with Vds_on = 0.008 * 45 = 0.36V (> 2% of 12V = 0.24V)
  const { vgsCh, vdsCh, idsCh, analyticalEoffUj } = buildClassicTwoPulseDpt({
    vBus: 12,
    iLoad1: 45,
    iLoad2: 52,
    rdsOn: 0.008,
    vgsHigh: 10,
    vgsMiller: 6.2,
    tVriseNs: 60,
    tIfallNs: 45,
  });

  const res = analyzeDoublePulseTest(vgsCh, vdsCh, idsCh);
  assert.equal(res.valid, true);
  assert.equal(res.hasTurnOff, true);
  assert.equal(res.hasTurnOn, true);
  assert.ok(res.offWindow && res.offWindow.startTime > 11.95e-6 && res.offWindow.endTime < 12.16e-6);
  const relErr = Math.abs(res.eOffUj - analyticalEoffUj) / analyticalEoffUj;
  assert.ok(
    relErr < 0.12,
    `High-Miller 12V E_off=${res.eOffUj.toFixed(2)} uJ vs analytical ${analyticalEoffUj.toFixed(2)} uJ`
  );
  // Turn-On must NOT swallow the 1.4 us conduction plateau because of 0.36V Vds_on floor
  assert.ok(
    res.onWindow && res.onWindow.endTime - res.onWindow.startTime < 250e-9,
    `Turn-On window should stay bounded to switching transient (<250 ns), got ${res.onWindow ? ((res.onWindow.endTime - res.onWindow.startTime) * 1e9).toFixed(1) : 'null'} ns`
  );
});

test('Single-pulse Turn-Off-only capture starting from OFF-state extracts non-zero E_off on falling edge', () => {
  const dt = 4e-9;
  const n = 2500; // 10 us
  const t = new Float64Array(n);
  const vgs = new Float32Array(n);
  const vds = new Float32Array(n);
  const ids = new Float32Array(n);
  const vBus = 60;
  const iLoad = 30;

  for (let i = 0; i < n; i++) {
    const ti = i * dt;
    t[i] = ti;
    if (ti < 2e-6) {
      vgs[i] = 0;
      vds[i] = vBus;
      ids[i] = 0;
    } else if (ti < 6e-6) {
      vgs[i] = 12;
      const il = iLoad * ((ti - 2e-6) / 4e-6);
      ids[i] = il;
      vds[i] = 0.005 * il;
    } else if (ti < 6.08e-6) {
      const f = (ti - 6e-6) / 80e-9;
      vgs[i] = 12 * (1 - f);
      vds[i] = f < 0.5 ? 0.15 + (f / 0.5) * (vBus - 0.15) : vBus;
      ids[i] = f < 0.5 ? iLoad : iLoad * (1 - (f - 0.5) / 0.5);
    } else {
      vgs[i] = 0;
      vds[i] = vBus;
      ids[i] = 0;
    }
  }

  const res = analyzeDoublePulseTest(
    makeChannel('vgs', 'Vgs', 'V', t, vgs),
    makeChannel('vds', 'Vds', 'V', t, vds),
    makeChannel('ids', 'Ids', 'A', t, ids)
  );
  assert.equal(res.hasTurnOff, true);
  assert.ok(res.offWindow && res.offWindow.startTime > 5.98e-6 && res.offWindow.endTime < 6.12e-6);
  // Analytical E_off ~ 0.5*(6+60)*30*36ns + 0.5*(30+0.6)*60*39.2ns ≈ 71.6 uJ
  assert.ok(res.eOffUj > 60 && res.eOffUj < 85, `Expected single-pulse E_off ~ 72 uJ, got ${res.eOffUj.toFixed(2)} uJ`);
});

test('Period-averaged power supports both full-window T_win and explicit f_sw override', () => {
  const demo = generateDptDemoChannels();
  const resWin = analyzeDoublePulseTest(demo.vgsCh, demo.vdsCh, demo.idsCh);
  assert.equal(resWin.valid, true);
  assert.equal(resWin.avgPeriodSource, 'window');
  assert.ok(resWin.pOffAvgW > 0);
  assert.ok(resWin.pOnAvgW > 0);
  assert.ok(Math.abs(resWin.pSwTotalAvgW - (resWin.pOnAvgW + resWin.pOffAvgW)) < 1e-6);

  const fswHz = 20_000; // 20 kHz -> T = 50 us
  const resFsw = analyzeDoublePulseTest(demo.vgsCh, demo.vdsCh, demo.idsCh, { avgFswHz: fswHz });
  assert.equal(resFsw.avgPeriodSource, 'fsw_override');
  assert.ok(Math.abs(resFsw.avgPeriodSec - 1 / fswHz) < 1e-12);
  assert.ok(Math.abs(resFsw.pSwTotalAvgW - resFsw.eSwTotalUj * 1e-6 * fswHz) < 1e-6);
  assert.ok(Math.abs(resFsw.pOffAvgW - resFsw.eOffUj * 1e-6 * fswHz) < 1e-6);
  assert.ok(Math.abs(resFsw.pOnAvgW - resFsw.eOnUj * 1e-6 * fswHz) < 1e-6);
  assert.ok(Math.abs(resFsw.pOnSansQrrAvgW - resFsw.eOnSansQrrUj * 1e-6 * fswHz) < 1e-6);
  assert.ok(Math.abs(resFsw.pRecAvgW - resFsw.eRecUj * 1e-6 * fswHz) < 1e-6);

  // Direct pure helper check
  const direct = computeDptAveragedPowers(
    {
      eOnUj: 100,
      eOnSansQrrUj: 80,
      eOffUj: 50,
      eSwTotalUj: 150,
      eRecUj: 20,
      windowDurationSec: 50e-6,
    },
    undefined
  );
  assert.equal(direct.avgPeriodSource, 'window');
  assert.ok(Math.abs(direct.pOnAvgW - 2.0) < 1e-9);
  assert.ok(Math.abs(direct.pOnSansQrrAvgW - 1.6) < 1e-9);
  assert.ok(Math.abs(direct.pOffAvgW - 1.0) < 1e-9);
  assert.ok(Math.abs(direct.pSwTotalAvgW - 3.0) < 1e-9);
  assert.ok(Math.abs(direct.pRecAvgW - 0.4) < 1e-9);
});

test('Miller plateau V_gp aligns strictly to active Vds transition and excludes gate overshoot / high-level tail on both On and Off edges', () => {
  // 1) Built-in DPT demo has true vGp = 4.60 V on both Turn-On and Turn-Off
  const demo = generateDptDemoChannels();
  const demoRes = analyzeDoublePulseTest(demo.vgsCh, demo.vdsCh, demo.idsCh);
  assert.ok(demoRes.vMillerOnV !== null, 'Expected Turn-On Miller plateau');
  assert.ok(demoRes.vMillerOffV !== null, 'Expected Turn-Off Miller plateau');
  assert.ok(
    Math.abs(demoRes.vMillerOnV! - 4.6) < 0.25,
    `Expected Turn-On V_gp near 4.60 V (not upward-biased), got ${demoRes.vMillerOnV?.toFixed(3)} V`
  );
  assert.ok(
    Math.abs(demoRes.vMillerOffV! - 4.6) < 0.25,
    `Expected Turn-Off V_gp near 4.60 V, got ${demoRes.vMillerOffV?.toFixed(3)} V`
  );

  // 2) Classic two-pulse waveform with explicit gate plateau 4.8 V and high-level 12 V
  const classic = buildClassicTwoPulseDpt({ vBus: 48, iLoad1: 45, vgsHigh: 12, vgsMiller: 4.8 });
  const classicRes = analyzeDoublePulseTest(classic.vgsCh, classic.vdsCh, classic.idsCh);
  assert.ok(classicRes.vMillerOnV !== null && Math.abs(classicRes.vMillerOnV - 4.8) < 0.15,
    `Expected classic Turn-On V_gp ≈ 4.8 V, got ${classicRes.vMillerOnV}`);
  assert.ok(classicRes.vMillerOffV !== null && Math.abs(classicRes.vMillerOffV - 4.8) < 0.15,
    `Expected classic Turn-Off V_gp ≈ 4.8 V, got ${classicRes.vMillerOffV}`);
});

test('DPT computes Conduction (Cond) and Dead-Time (DT) single-cycle energy and period-averaged power', () => {
  const demo = generateDptDemoChannels();
  const fswHz = 20_000; // T = 50 us
  const dutyCycle = 0.5;
  const deadTimeNs = 500;
  const vsdV = 0.9;

  const res = analyzeDoublePulseTest(demo.vgsCh, demo.vdsCh, demo.idsCh, {
    avgFswHz: fswHz,
    dutyCycle,
    deadTimeNs,
    vsdV,
  });

  assert.equal(res.condBasis, 'duty_cycle');
  assert.ok(res.pCondOnInstantW > 0, 'Expected positive on-state instantaneous conduction power');
  assert.ok(Math.abs(res.pCondAvgW - res.pCondOnInstantW * dutyCycle) < 1e-6);
  assert.ok(Math.abs(res.eCondCycleUj - (res.pCondAvgW / fswHz) * 1e6) < 1e-6);

  assert.equal(res.dtBasis, 'params');
  const expectedEdtUj = vsdV * res.iLoadA * (2 * deadTimeNs * 1e-9) * 1e6;
  assert.ok(Math.abs(res.eDtCycleUj - expectedEdtUj) < 1e-5);
  assert.ok(Math.abs(res.pDtAvgW - expectedEdtUj * 1e-6 * fswHz) < 1e-6);
  assert.ok(Math.abs(res.eTotalCycleUj - (res.eSwTotalUj + res.eCondCycleUj + res.eDtCycleUj)) < 1e-6);
});

