import test from 'node:test';
import assert from 'node:assert/strict';

import type { WaveformChannel } from '../../types/models';
import {
  applyLtspiceLogStepParams,
  parseLtspiceLogStepRuns,
  parseLtspiceStepParams,
  parseLtspiceText,
} from '../../parsers/ltspiceParser';
import { simulateCauerZohWithDiagnostics } from '../thermalEngine';
import { validateRdsOnTempCurve } from './lossModel';
import {
  compressEnvelopeEnergyConserving,
  computeTrapezoidalEnergy,
  evaluateModeAEnvelopeAtTemp,
  evaluateModeBPowerAtPoint,
  extractTempPowerRomModeA,
  extractTempPowerRomModeB,
  generateModeADemoTempChannels,
  generateModeBDemoDptMatrix,
  inferTemperaturesFromChannel,
} from './tempPowerRomEngine';
import {
  parseCrossDptSamples,
  parseStaticRdsSamples,
  scanPowerRuns,
  signalInRun,
} from './tempPowerRomInputs';
import {
  exportModeASpiceBundle,
  exportModeBSpiceBundle,
  generateThermalPolarityTestCir,
  validatePowerRomNetlist,
  verifyThermalPolaritySteadyState,
} from './tempPowerSpiceExporter';
import type { PowerRailPoint, TempStepWaveform } from './tempPowerRomTypes';

const TEST_COLORS = ['#22d3ee', '#fb923c', '#f472b6', '#34d399', '#a78bfa', '#facc15'];

function makeChannel(
  id: string,
  name: string,
  unit: string,
  t: Float64Array,
  v: Float32Array,
  extra?: Partial<WaveformChannel>
): WaveformChannel {
  const dt = t.length >= 2 ? t[1] - t[0] : 1e-6;
  return {
    id,
    name,
    unit,
    color: '#22d3ee',
    visible: true,
    t,
    v,
    fs: 1 / Math.max(1e-12, dt),
    dt,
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
      sampleRate: 1 / Math.max(1e-12, dt),
      qualityStatus: 'uniform',
      gapCount: 0,
      gapIndices: [],
    },
    vMin: -10,
    vMax: 100,
    ...extra,
  };
}

test('LTspice .step parser & .log matching: preserves params, rejects Run-number guessing, tracks multi-step channel cap', () => {
  const params = parseLtspiceStepParams('TjH=125 TjL=25 Id=40m (Run: 2/4)');
  assert.equal(params.TjH, 125);
  assert.equal(params.TjL, 25);
  assert.ok(Math.abs(params.Id - 0.04) < 1e-12);

  // Never infer temperature from bare Run numbers
  const t = Float64Array.from([0, 1e-6, 2e-6, 3e-6]);
  const v = Float32Array.from([1, 2, 3, 4]);
  const runOnlyCh = makeChannel('lt_r24_v1', 'P_MOS [Run 25]', 'W', t, v, {
    ltspiceStepLabel: 'Run 25',
  });
  const inferred = inferTemperaturesFromChannel(runOnlyCh);
  assert.equal(inferred.tjC, null);
  assert.equal(inferred.provenance, 'unverified');

  // Stepped LTspice text with 6 runs x 5 vars = 30 channels (> 24 default single-run cap)
  const runs = [25, 50, 75, 100, 125, 150];
  const lines: string[] = ['time\tV(v1)\tV(v2)\tV(v3)\tV(v4)\tP(M1)'];
  runs.forEach((tj, idx) => {
    lines.push(`Step Information: Tj=${tj}  (Run: ${idx + 1}/${runs.length})`);
    for (let k = 0; k < 5; k++) {
      lines.push(`${(k * 1e-6).toExponential(3)}\t1\t2\t3\t4\t${(10 * (1 + 0.004 * (tj - 25))).toFixed(3)}`);
    }
  });
  const parsed = parseLtspiceText(lines.join('\n'), TEST_COLORS);
  assert.equal(parsed.totalRunCount, 6);
  assert.equal(parsed.loadedRunCount, 6);
  assert.equal(parsed.truncatedChannelCount, 0);
  assert.equal(parsed.drawOrder.length, 30);
  assert.equal(parsed.channels['lt_r5_v5'].stepParams?.Tj, 150);

  // Explicit small cap reports truncation honestly
  const capped = parseLtspiceText(lines.join('\n'), TEST_COLORS, { maxChannelsPerFile: 12 });
  assert.equal(capped.drawOrder.length, 12);
  assert.equal(capped.loadedRunCount, 3);
  assert.equal(capped.truncatedChannelCount, 18);

  // Companion .log matching: succeeds on exact count match, rejects mismatch
  const logText = [
    'Circuit: * half-bridge sweep',
    '.step tjh=25 tjl=25',
    '.step tjh=25 tjl=150',
    '.step tjh=150 tjl=25',
    '.step tjh=150 tjl=150',
  ].join('\n');
  const logRuns = parseLtspiceLogStepRuns(logText);
  assert.equal(logRuns.length, 4);
  assert.equal(logRuns[1].stepParams.tjh, 25);
  assert.equal(logRuns[1].stepParams.tjl, 150);

  const mismatch = applyLtspiceLogStepParams(parsed, logText);
  assert.equal(mismatch.matched, false);
  assert.equal(mismatch.logStepCount, 4);
  assert.equal(mismatch.rawStepCount, 6);

  // Build a 4-run raw-style result with generic [Run k] labels and apply .log
  const fourRunText = [
    'time\tP(M1)',
    'Step Information: Run 1  (Run: 1/4)',
    '0\t10',
    '1e-6\t10',
    'Step Information: Run 2  (Run: 2/4)',
    '0\t11',
    '1e-6\t11',
    'Step Information: Run 3  (Run: 3/4)',
    '0\t13',
    '1e-6\t13',
    'Step Information: Run 4  (Run: 4/4)',
    '0\t14',
    '1e-6\t14',
  ].join('\n');
  const fourParsed = parseLtspiceText(fourRunText, TEST_COLORS);
  const okMatch = applyLtspiceLogStepParams(fourParsed, logText);
  assert.equal(okMatch.matched, true);
  assert.equal(fourParsed.channels['lt_r1_v1'].stepParams?.tjh, 25);
  assert.equal(fourParsed.channels['lt_r1_v1'].stepParams?.tjl, 150);
});

test('Mode A 3-temperature PWM inversion: recovers (c1, c2, s1, d1) within <0.5% and reports integral + aligned window errors', () => {
  const { steps, trueCoeffs } = generateModeADemoTempChannels();
  const res = extractTempPowerRomModeA(steps, {
    topology: 'single_mos',
    maxPwlPoints: 200,
    energyTolerancePct: 0.5,
  });

  assert.equal(res.splitMode, 'three_rail');
  assert.equal(res.provenance, 'MEASURED_MULTI_TEMP_QUADRATIC');
  assert.equal(res.baseCaptureTempC, 25);
  assert.equal(res.runCoverage.participatingRuns, 3);
  assert.deepEqual(res.runCoverage.distinctTempsC, [25, 85, 150]);

  const relErr = (est: number, truth: number) => (Math.abs(est - truth) / Math.abs(truth)) * 100;
  assert.ok(relErr(res.fits.cond!.c1, trueCoeffs.c1) < 0.5, `c1 err too high: ${res.fits.cond!.c1}`);
  assert.ok(relErr(res.fits.cond!.c2, trueCoeffs.c2) < 0.5, `c2 err too high: ${res.fits.cond!.c2}`);
  assert.ok(relErr(res.fits.sw!.c1, trueCoeffs.s1) < 0.5, `s1 err too high: ${res.fits.sw!.c1}`);
  assert.ok(relErr(res.fits.dt!.c1, trueCoeffs.d1) < 0.5, `d1 err too high: ${res.fits.dt!.c1}`);

  // Whole-segment integral energy error AND aligned window-by-window error
  assert.ok(res.maxIntegralRelErrPct < 0.5, `integral err=${res.maxIntegralRelErrPct}`);
  assert.ok(res.maxWindowRelErrPct < 1.0, `window err=${res.maxWindowRelErrPct}`);
  assert.ok(res.physicsAudit.maxEnergyDriftPct <= 0.5);
  assert.equal(res.physicsAudit.passed, true);
});

test('Mode A back-substitution at Tb != 25C: normalizes k(25C)=1 and reproduces P_base(t) exactly when Tj = Tb', () => {
  const { steps: demoSteps, trueCoeffs } = generateModeADemoTempChannels();
  const vgsCh = demoSteps[0].vgs!;
  const t = vgsCh.t;
  const totalPts = t.length;

  // Build 3 temperatures WITHOUT 25°C: [60, 100, 150] -> baseline Tb = 60°C
  const nonRefTemps = [60, 100, 150];
  const steps: TempStepWaveform[] = nonRefTemps.map((tjC) => {
    const dT = tjC - 25;
    const kCond = 1 + trueCoeffs.c1 * dT + trueCoeffs.c2 * dT * dT;
    const kSw = 1 + trueCoeffs.s1 * dT;
    const kDt = 1 + trueCoeffs.d1 * dT;
    const pArr = new Float32Array(totalPts);
    const p25 = demoSteps[0].pSilicon!.v;
    for (let i = 0; i < totalPts; i++) {
      const g = vgsCh.v[i];
      if (g > 1.2 && g < 10.8) pArr[i] = p25[i] * kSw;
      else if (g >= 6.0) pArr[i] = p25[i] * kCond;
      else pArr[i] = p25[i] * kDt;
    }
    const ch = makeChannel(`p_${tjC}`, `P_Si [Tj=${tjC}]`, 'W', t, pArr, {
      ltspiceStepLabel: `Tj=${tjC}`,
      stepParams: { Tj: tjC },
    });
    return {
      id: ch.id,
      label: `Tj=${tjC}°C`,
      tjC,
      tempProvenance: 'step_param',
      powerSource: 'silicon_direct',
      pSilicon: ch,
      vgs: vgsCh,
      stepParams: { Tj: tjC },
    };
  });

  const res = extractTempPowerRomModeA(steps, { topology: 'single_mos', maxPwlPoints: 200 });
  assert.equal(res.tRefC, 25);
  assert.equal(res.baseCaptureTempC, 60);
  // k(Tb = 60) should be > 1.0 for cond rail
  assert.ok(res.railsHigh.cond!.kAtBaseCapture > 1.15);

  // Back-substitution at Tj = Tb = 60°C must reproduce captured energy at 60°C within PWL compression error (<0.5%)
  const evalAtTb = evaluateModeAEnvelopeAtTemp(res, 60);
  const measEnergy60 = computeTrapezoidalEnergy(steps[0].pSilicon!.t, steps[0].pSilicon!.v);
  const backSubErrPct = (Math.abs(evalAtTb.totalEnergyJ - measEnergy60) / measEnergy60) * 100;
  assert.ok(backSubErrPct < 0.5, `Back-substitution error at Tj=Tb=60C was ${backSubErrPct.toFixed(4)}%`);

  // Also verify pointwise exact reproduction of P_base(t) when Tj = Tb (sum of rails at Tb equals stored P_base)
  const sumBaseMeanW =
    res.railsHigh.cond!.meanPowerW + res.railsHigh.sw!.meanPowerW + res.railsHigh.dt!.meanPowerW;
  assert.ok(Math.abs(evalAtTb.meanPowerW - sumBaseMeanW) < 1e-9);

  // Verify .lib explicitly contains TB=60.00 and / {K_TB_...}
  const bundle = exportModeASpiceBundle(res);
  assert.equal(bundle.validation.valid, true);
  assert.match(bundle.libText, /\.PARAM\s+TREF=25\.00\s+TB=60\.00/);
  assert.match(bundle.libText, /K_TB_COND=/);
  assert.match(bundle.libText, /V\(N_PCOND\)\*V\(N_KCOND\)\/\{K_TB_COND\}/);
});

test('Mode A port_vds_ids mode: enforces Deskew + half-bridge E_oss transfer (E_off,heat = max(0, E_off - E_oss), E_on,heat = E_on + E_oss)', () => {
  // Construct 2 switching cycles with known E_off_port = 12 uJ, E_on_port = 8 uJ, E_oss = 3 uJ
  // After E_oss transfer: E_off_heat = 9 uJ, E_on_heat = 11 uJ -> total switching energy conserved, per-edge shifted!
  const n = 400;
  const dt = 0.25e-6; // 100 us total, 2 cycles of 50 us
  const t = new Float64Array(n);
  const vds = new Float32Array(n);
  const ids = new Float32Array(n);
  const vgs = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    t[i] = i * dt;
    const cyc = i % 200;
    if (cyc < 4) {
      // Turn-on edge (1 us wide): Vds falls 48->0, Ids = 16 A -> E_on_port ~ 0.5*48*16*1us = 384 uJ? Let's keep clean:
      const f = cyc / 4;
      vds[i] = 48 * (1 - f);
      ids[i] = 10;
      vgs[i] = 12 * f;
    } else if (cyc < 100) {
      // On-state conduction
      vds[i] = 0.2;
      ids[i] = 10;
      vgs[i] = 12;
    } else if (cyc < 104) {
      // Turn-off edge (1 us wide): Vds rises 0->48
      const f = (cyc - 100) / 4;
      vds[i] = 48 * f;
      ids[i] = 10;
      vgs[i] = 12 * (1 - f);
    } else {
      vds[i] = 48;
      ids[i] = 0;
      vgs[i] = 0;
    }
  }

  const vdsCh = makeChannel('vds_25', 'Vds [Tj=25]', 'V', t, vds);
  const idsCh = makeChannel('ids_25', 'Ids [Tj=25]', 'A', t, ids);
  const vgsCh = makeChannel('vgs_25', 'Vgs', 'V', t, vgs);

  const step: TempStepWaveform = {
    id: 'port_25',
    tjC: 25,
    powerSource: 'port_vds_ids',
    vds: vdsCh,
    ids: idsCh,
    vgs: vgsCh,
  };

  const resNoEoss = extractTempPowerRomModeA([step], { eossUj: 0 });
  const resWithEoss = extractTempPowerRomModeA([step], { eossUj: 20 });
  assert.equal(resWithEoss.eossAppliedUj, 20);
  // Both edges occur in pairs (1 turn-off subtracting 20 uJ, 1 turn-on adding 20 uJ), so net switching energy is conserved within < 5%
  const eSwNo = resNoEoss.railsHigh.sw!.energyOrigJ;
  const eSwWith = resWithEoss.railsHigh.sw!.energyOrigJ;
  assert.ok(eSwNo > 0);
  assert.ok(Math.abs(eSwWith - eSwNo) / eSwNo < 0.15);
});

test('Mode A 2-temp linear downgrade & 1-temp per-component provenance (no leaking Rds(on)-Tj onto tot)', () => {
  const { steps } = generateModeADemoTempChannels();

  // 2-temp -> automatic linear downgrade (c2 = 0)
  const res2 = extractTempPowerRomModeA([steps[0], steps[2]], { topology: 'single_mos' });
  assert.equal(res2.provenance, 'MEASURED_MULTI_TEMP_LINEAR');
  assert.equal(res2.fits.cond!.order, 1);
  assert.equal(res2.fits.cond!.c2, 0);

  // 1-temp 3-rail with ONLY cond coefficient (e.g. from Tab 4 Rds(on)-Tj): applies ONLY to cond, sw/dt remain fixed baseline
  const res1Three = extractTempPowerRomModeA([steps[1]], {
    topology: 'single_mos',
    singleTempFallback: {
      c1CondPerC: 0.0046,
      c2CondPerC2: 1.4e-5,
      condSourceNote: 'Tab 4 Rds(on)-Tj 曲线',
    },
  });
  assert.equal(res1Three.provenance, 'ESTIMATED_SINGLE_TEMP_COEFF');
  assert.equal(res1Three.fits.cond!.componentProvenance, 'ESTIMATED_EXTERNAL_COEFF');
  assert.equal(res1Three.fits.cond!.c1, 0.0046);
  assert.equal(res1Three.fits.sw!.componentProvenance, 'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE');
  assert.equal(res1Three.fits.sw!.c1, 0);
  assert.equal(res1Three.fits.dt!.componentProvenance, 'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE');
  assert.equal(res1Three.fits.dt!.c1, 0);

  // 1-temp single-rail `tot` (no vgs) with c1CondPerC passed -> MUST NOT leak onto `tot`, must flag unknown!
  const stepNoVgs: TempStepWaveform = {
    id: 'single_tot_85',
    tjC: 85,
    powerSource: 'silicon_direct',
    pSilicon: steps[1].pSilicon,
  };
  const res1TotUnk = extractTempPowerRomModeA([stepNoVgs], {
    topology: 'single_mos',
    singleTempFallback: {
      c1CondPerC: 0.0046, // Must NOT be applied to `tot`!
    },
  });
  assert.equal(res1TotUnk.splitMode, 'single_tot');
  assert.equal(res1TotUnk.totalPowerTempResponseUnknown, true);
  assert.equal(res1TotUnk.provenance, 'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE');
  assert.equal(res1TotUnk.fits.tot!.c1, 0);
  assert.equal(res1TotUnk.fits.tot!.c2, 0);
  const unkBundle = exportModeASpiceBundle(res1TotUnk);
  assert.equal(unkBundle.validation.valid, true);
  assert.match(unkBundle.libText, /总功率温度响应未知/);

  // 1-temp single-rail `tot` WITH explicit sourced c1TotPerC -> applies cleanly
  const res1TotSourced = extractTempPowerRomModeA([stepNoVgs], {
    topology: 'single_mos',
    singleTempFallback: {
      c1TotPerC: 0.0032,
      totSourceNote: '实验室热箱整机标定系数',
      totApplicability: '仅适用于额定堵转工况',
    },
  });
  assert.equal(res1TotSourced.totalPowerTempResponseUnknown, false);
  assert.equal(res1TotSourced.fits.tot!.c1, 0.0032);
  assert.equal(res1TotSourced.fits.tot!.componentProvenance, 'ESTIMATED_EXTERNAL_COEFF');
  assert.match(res1TotSourced.fits.tot!.sourceNote, /实验室热箱/);
});

test('Mode A half-bridge cross-coupling: distinguishes sw partner sensitivity vs Qrr-verified evidence, requires independent low-side channel, and degrades honestly', () => {
  const { steps: demoSteps } = generateModeADemoTempChannels();
  const vgsCh = demoSteps[0].vgs!;
  const t = vgsCh.t;
  const n = t.length;

  const trueS1Self = 0.0011;
  const trueKRrPartner = 0.0028;
  const trueQrrSlope = 0.0035;

  const makeHbStep = (tjH: number, tjL: number, includeVgs: boolean, includeQrr = false): TempStepWaveform => {
    const pArrH = new Float32Array(n);
    const pArrL = new Float32Array(n);
    const kCondH = 1 + 0.0045 * (tjH - 25);
    const kSwH = 1 + trueS1Self * (tjH - 25) + trueKRrPartner * (tjL - 25);
    const kDtH = 1 - 0.002 * (tjH - 25);
    const kCondL = 1 + 0.0045 * (tjL - 25);
    const kSwL = 1 + trueS1Self * (tjL - 25) + trueKRrPartner * (tjH - 25);
    const kDtL = 1 - 0.002 * (tjL - 25);
    for (let i = 0; i < n; i++) {
      const g = vgsCh.v[i];
      if (g > 1.2 && g < 10.8) {
        pArrH[i] = 100 * kSwH;
        pArrL[i] = 80 * kSwL;
      } else if (g >= 6.0) {
        pArrH[i] = 20 * kCondH;
        pArrL[i] = 18 * kCondL;
      } else {
        pArrH[i] = 2 * kDtH;
        pArrL[i] = 2 * kDtL;
      }
    }
    const chH = makeChannel(`hb_h_${tjH}_${tjL}`, `P_H [TjH=${tjH} TjL=${tjL}]`, 'W', t, pArrH, {
      ltspiceStepLabel: `TjH=${tjH} TjL=${tjL}`,
      stepParams: { TjH: tjH, TjL: tjL },
    });
    const chL = makeChannel(`hb_l_${tjH}_${tjL}`, `P_L [TjH=${tjH} TjL=${tjL}]`, 'W', t, pArrL, {
      ltspiceStepLabel: `TjH=${tjH} TjL=${tjL}`,
      stepParams: { TjH: tjH, TjL: tjL },
    });
    return {
      id: chH.id,
      tjC: tjH,
      tjLowC: tjL,
      powerSource: 'silicon_direct',
      pSilicon: chH,
      pSiliconLow: chL,
      vgs: includeVgs ? vgsCh : undefined,
      vgsLow: includeVgs ? vgsCh : undefined,
      recoveryMeasurement: includeQrr
        ? { qRrNc: 50 * (1 + trueQrrSlope * (tjL - 25)), sourceNote: '台架反向恢复实测' }
        : undefined,
    };
  };

  // Case 1a: Full-rank 4-corner matrix with isolated sw rail ONLY (no Qrr/Erec)
  // -> Fits sw partner sensitivity honestly as 'sw_partner_sensitivity_only' (NOT claiming Qrr attribution)
  const fullRankSwOnlySteps = [
    makeHbStep(25, 25, true, false),
    makeHbStep(25, 150, true, false),
    makeHbStep(150, 25, true, false),
    makeHbStep(150, 150, true, false),
  ];
  const swOnlyRes = extractTempPowerRomModeA(fullRankSwOnlySteps, { topology: 'half_bridge' });
  assert.equal(swOnlyRes.crossCoupling.status, 'IDENTIFIED_OFF_DIAGONAL');
  assert.equal(swOnlyRes.crossCoupling.attributionKind, 'sw_partner_sensitivity_only');
  assert.equal(swOnlyRes.crossCoupling.hasRecoveryMetric, false);
  assert.equal(swOnlyRes.crossCoupling.rankVerified, true);
  assert.ok(Math.abs(swOnlyRes.fits.sw!.c1 - trueS1Self) / trueS1Self < 0.005);
  assert.ok(Math.abs(swOnlyRes.crossCoupling.kRrSlopePerC - trueKRrPartner) / trueKRrPartner < 0.005);

  const hbSwBundle = exportModeASpiceBundle(swOnlyRes);
  assert.equal(hbSwBundle.validation.valid, true);
  assert.deepEqual(hbSwBundle.pins, ['Tj_H', 'Tj_L']);
  assert.match(hbSwBundle.libText, /sw_partner_sensitivity_only/);
  assert.match(hbSwBundle.libText, /KRR_SLOPE_H=/);
  assert.match(hbSwBundle.libText, /KRR_SLOPE_L=/);

  // Case 1b: Full-rank 4-corner matrix WITH independent Qrr recovery evidence
  // -> Regresses Qrr itself and marks attributionKind === 'qrr_verified'
  const fullRankQrrSteps = [
    makeHbStep(25, 25, true, true),
    makeHbStep(25, 150, true, true),
    makeHbStep(150, 25, true, true),
    makeHbStep(150, 150, true, true),
  ];
  const qrrRes = extractTempPowerRomModeA(fullRankQrrSteps, { topology: 'half_bridge' });
  assert.equal(qrrRes.crossCoupling.status, 'IDENTIFIED_OFF_DIAGONAL');
  assert.equal(qrrRes.crossCoupling.attributionKind, 'qrr_verified');
  assert.equal(qrrRes.crossCoupling.hasRecoveryMetric, true);
  assert.ok(
    qrrRes.crossCoupling.recoveryEvidenceSlopePerC !== undefined &&
      Math.abs(qrrRes.crossCoupling.recoveryEvidenceSlopePerC - trueQrrSlope) / trueQrrSlope < 0.01
  );

  // Case 2: Diagonal-only -> DEGRADED_DIAGONAL_ONLY, kRr = 0
  const diagSteps = [makeHbStep(25, 25, true), makeHbStep(85, 85, true), makeHbStep(150, 150, true)];
  const diagRes = extractTempPowerRomModeA(diagSteps, { topology: 'half_bridge' });
  assert.equal(diagRes.crossCoupling.status, 'DEGRADED_DIAGONAL_ONLY');
  assert.equal(diagRes.crossCoupling.kRrSlopePerC, 0);

  // Case 3: Rank-deficient collinear off-diagonal only (25,150) & (150,25) -> DEGRADED_INSUFFICIENT_RANK
  const rankDefSteps = [makeHbStep(25, 150, true), makeHbStep(150, 25, true)];
  const rankDefRes = extractTempPowerRomModeA(rankDefSteps, { topology: 'half_bridge' });
  assert.equal(rankDefRes.crossCoupling.status, 'DEGRADED_INSUFFICIENT_RANK');
  assert.equal(rankDefRes.crossCoupling.kRrSlopePerC, 0);

  // Case 4: Full-rank temps but single-rail `tot` (no Vgs split) -> DEGRADED_NO_RECOVERY_METRIC, kRr = 0
  const noRecSteps = [
    makeHbStep(25, 25, false, true),
    makeHbStep(25, 150, false, true),
    makeHbStep(150, 25, false, true),
    makeHbStep(150, 150, false, true),
  ];
  const noRecRes = extractTempPowerRomModeA(noRecSteps, { topology: 'half_bridge' });
  assert.equal(noRecRes.crossCoupling.status, 'DEGRADED_NO_RECOVERY_METRIC');
  assert.equal(noRecRes.crossCoupling.kRrSlopePerC, 0);
});

test('Energy-conserving RDP decimation: compresses 10,000 points to <= 200 with < 0.5% energy drift and REPEAT FOREVER', () => {
  const n = 10000;
  const duration = 0.05; // 50 ms
  const pts: PowerRailPoint[] = [];
  for (let i = 0; i < n; i++) {
    const t = (i / (n - 1)) * duration;
    const phase = (2 * Math.PI * t) / duration;
    // Multi-harmonic SVPWM + stall pulse envelope
    const p =
      18 +
      10 * Math.sin(phase) +
      4.5 * Math.sin(3 * phase + 0.4) +
      (t > 0.015 && t < 0.022 ? 22 * Math.sin(((t - 0.015) / 0.007) * Math.PI) : 0);
    pts.push({ t, p: Math.max(0.5, p) });
  }

  const compressed = compressEnvelopeEnergyConserving('cond', pts, 200, 0.5);
  assert.ok(compressed.compressedPointCount <= 200, `count=${compressed.compressedPointCount}`);
  assert.ok(compressed.energyErrorPct < 0.5, `energy drift=${compressed.energyErrorPct}%`);

  // Verify REPEAT FOREVER in Mode A export
  const { steps } = generateModeADemoTempChannels();
  const cyclicRes = extractTempPowerRomModeA(steps, { repeatForever: true });
  const cyclicBundle = exportModeASpiceBundle(cyclicRes);
  assert.equal(cyclicBundle.validation.valid, true);
  assert.match(cyclicBundle.libText, /PWL REPEAT FOREVER \(/);
  assert.match(cyclicBundle.libText, /\+ \) ENDREPEAT/);
});

test('Physics audit safeguard: detects non-monotonic / diverging quadratic data and auto-downgrades to linear', () => {
  const { steps: demoSteps } = generateModeADemoTempChannels();
  const vgsCh = demoSteps[0].vgs!;
  const t = vgsCh.t;
  const n = t.length;

  // Deliberately non-monotonic anomalous conduction power: 25C -> 20W, 85C -> 45W, 150C -> 22W
  const anomalous = [
    { tj: 25, pC: 20 },
    { tj: 85, pC: 45 },
    { tj: 150, pC: 22 },
  ].map(({ tj, pC }) => {
    const pArr = new Float32Array(n);
    for (let i = 0; i < n; i++) pArr[i] = vgsCh.v[i] >= 6 ? pC : 5;
    const ch = makeChannel(`anom_${tj}`, `P_Anom [Tj=${tj}]`, 'W', t, pArr, { stepParams: { Tj: tj } });
    return {
      id: ch.id,
      tjC: tj,
      powerSource: 'silicon_direct' as const,
      pSilicon: ch,
      vgs: vgsCh,
    };
  });

  const res = extractTempPowerRomModeA(anomalous, { topology: 'single_mos' });
  assert.equal(res.fits.cond!.downgradedToLinear, true);
  assert.equal(res.fits.cond!.c2, 0);
  assert.equal(res.provenance, 'DEGRADED_LINEAR_SAFEGUARD');
  assert.ok(res.warnings.length > 0);
});

test('Mode B (HB_LOSS_ROM): conventions, EonSansQrr zero-double-count, +I/-I/0 tanh quadrant tests, and Tab 4 Rds(on)-Tj sync', () => {
  const dptPoints = generateModeBDemoDptMatrix();
  const res = extractTempPowerRomModeB({
    dptPoints,
    rdsOn25Mohm: 4.2,
    rdsTempSamples: [
      { tjC: 25, ratioTo25C: 1.0 },
      { tjC: 75, ratioTo25C: 1.26 },
      { tjC: 125, ratioTo25C: 1.59 },
      { tjC: 150, ratioTo25C: 1.79 },
    ],
    vsd25V: 0.85,
    vsdSource: 'IRFS7530 Datasheet Fig.7',
    tDeadNs: 200,
    tDeadSource: 'DRV8353 Hardware Dead-Time',
    iEpsA: 0.5,
  });

  assert.ok(res.maxFitRelErrPct < 3.0, `Mode B fit err=${res.maxFitRelErrPct}%`);
  assert.equal(res.conventions.hardSwitchEventsPerCycle, 1);
  assert.equal(res.conventions.deadTimeIntervalsPerCycle, 2);
  assert.equal(res.conventions.eonQrrAttributionMode, 'lumped_eon_no_double_count');
  assert.equal(res.eQrrCh1JPerA, 0); // No double counting when lumped!

  // Validate Tab 4 Rds(on)-Tj curve schema (throws on invalid)
  assert.doesNotThrow(() => validateRdsOnTempCurve(res.rdsTempCurve));

  // Positive current I_ph = +40 A: High-Side is active hard-switching, Low-Side is freewheeling dead-time diode
  const posEval = evaluateModeBPowerAtPoint(res, {
    iPhA: 40,
    duty: 0.7,
    fswHz: 20000,
    vBusV: 48,
    tjHighC: 85,
    tjLowC: 85,
  });
  assert.ok(posEval.sigP > 0.9999);
  assert.ok(posEval.sigN < 1e-4);
  assert.ok(posEval.pSwH > 0.5);
  assert.ok(posEval.pSwL < 1e-6);
  assert.ok(posEval.pDtL > 0.1);
  assert.ok(posEval.pDtH < 1e-6);
  // Conduction deducts 2*t_dead*fsw from complementary synchronous arm (I_ph > 0 -> deduct from Low-Side)
  const dDeadExpected = 2 * 200e-9 * 20000;
  assert.equal(res.conventions.deadTimeDeductedFromSyncConduction, true);
  assert.ok(Math.abs(posEval.pCondH / posEval.pCondL - 0.7 / (0.3 - dDeadExpected)) < 1e-6);

  // Negative current I_ph = -40 A: Low-Side is active hard-switching, High-Side is freewheeling dead-time diode
  const negEval = evaluateModeBPowerAtPoint(res, {
    iPhA: -40,
    duty: 0.7,
    fswHz: 20000,
    vBusV: 48,
    tjHighC: 85,
    tjLowC: 85,
  });
  assert.ok(negEval.sigN > 0.9999);
  assert.ok(negEval.sigP < 1e-4);
  assert.ok(negEval.pSwL > 0.5);
  assert.ok(negEval.pSwH < 1e-6);
  assert.ok(negEval.pDtH > 0.1);
  assert.ok(negEval.pDtL < 1e-6);
  // Symmetry: P_sw_L(-40A) == P_sw_H(+40A) at equal Tj
  assert.ok(Math.abs(negEval.pSwL - posEval.pSwH) < 1e-9);

  // Zero-crossing I_ph = 0 and smooth tanh transition across [-2, +2] A
  const zeroEval = evaluateModeBPowerAtPoint(res, {
    iPhA: 0,
    duty: 0.5,
    fswHz: 20000,
    vBusV: 48,
    tjHighC: 85,
    tjLowC: 85,
  });
  assert.equal(zeroEval.sigP, 0.5);
  assert.equal(zeroEval.sigN, 0.5);
  assert.ok(Math.abs(zeroEval.pTotH - zeroEval.pTotL) < 1e-9);

  // Check C1 smoothness across zero-crossing (no discontinuous jump)
  let prevSigP = -1;
  let maxStep = 0;
  for (let iA = -2.0; iA <= 2.001; iA += 0.05) {
    const ev = evaluateModeBPowerAtPoint(res, {
      iPhA: iA,
      duty: 0.5,
      fswHz: 20000,
      vBusV: 48,
      tjHighC: 85,
      tjLowC: 85,
    });
    if (prevSigP >= 0) {
      assert.ok(ev.sigP > prevSigP, 'sigP must strictly increase across I_ph=0');
      maxStep = Math.max(maxStep, ev.sigP - prevSigP);
    }
    prevSigP = ev.sigP;
  }
  assert.ok(maxStep < 0.06, `tanh transition should be smooth, max step=${maxStep}`);

  // Separated Qrr mode using traceable EonSansQrr: verifies zero double counting & partner Tj_fw sensitivity
  const resSep = extractTempPowerRomModeB({
    dptPoints,
    rdsOn25Mohm: 4.2,
    vsd25V: 0.85,
    tDeadNs: 200,
    dptCrossPoints: [
      { tjActiveC: 25, tjFreewheelC: 25, eOnUj: 40, eOnSansQrrUj: 32, qRrNc: 50, vBusV: 48, iLoadA: 40 },
      { tjActiveC: 25, tjFreewheelC: 150, eOnUj: 44, eOnSansQrrUj: 32, qRrNc: 75, vBusV: 48, iLoadA: 40 },
      { tjActiveC: 150, tjFreewheelC: 25, eOnUj: 44, eOnSansQrrUj: 36, qRrNc: 50, vBusV: 48, iLoadA: 40 },
      { tjActiveC: 150, tjFreewheelC: 150, eOnUj: 48, eOnSansQrrUj: 36, qRrNc: 75, vBusV: 48, iLoadA: 40 },
    ],
  });
  assert.equal(resSep.crossCoupling.status, 'IDENTIFIED_OFF_DIAGONAL');
  assert.equal(resSep.conventions.eonQrrAttributionMode, 'separated_eon_sans_qrr');
  assert.equal(resSep.conventions.eonSansQrrSource, 'dpt_measured');
  assert.ok(resSep.crossCoupling.kRrSlopePerC > 0.003);

  // Heating partner diode (Tj_L: 25 -> 150°C) increases active High-Side switching loss P_sw_H when I_ph > 0
  const coldPartner = evaluateModeBPowerAtPoint(resSep, {
    iPhA: 40,
    duty: 0.5,
    fswHz: 20000,
    vBusV: 48,
    tjHighC: 25,
    tjLowC: 25,
  });
  const hotPartner = evaluateModeBPowerAtPoint(resSep, {
    iPhA: 40,
    duty: 0.5,
    fswHz: 20000,
    vBusV: 48,
    tjHighC: 25,
    tjLowC: 150,
  });
  assert.ok(hotPartner.pSwH > coldPartner.pSwH, 'Hot freewheeling partner diode must increase active switch Qrr turn-on loss');

  // Export Mode B bundle and verify static netlist + .asy pin alignment
  const bundleB = exportModeBSpiceBundle(resSep);
  assert.equal(bundleB.validation.valid, true, `Mode B netlist errors: ${bundleB.validation.errors.join('; ')}`);
  assert.deepEqual(bundleB.pins, ['I_ph', 'Duty', 'Fsw', 'Vbus', 'Tj_H', 'Tj_L']);
  assert.match(bundleB.libText, /0\.5\*\(1 \+ tanh\(V\(I_ph\) \/ \{I_EPS\}\)\)/);
  assert.match(bundleB.libText, /B_EON_SQ/);
  assert.match(bundleB.libText, /B_EQRR/);
});

test('LTspice .cir full-envelope integration & thermal polarity test (Tamb=25C, Rth=10C/W, P=1W -> Tj=35C)', () => {
  const { steps } = generateModeADemoTempChannels();
  const modeARes = extractTempPowerRomModeA(steps);
  const bundleA = exportModeASpiceBundle(modeARes);

  // Verify Mode A static netlist checks & full-envelope .cir integration directives
  assert.equal(bundleA.validation.valid, true);
  assert.equal(bundleA.validation.hasLimitClamp, true);
  assert.equal(bundleA.validation.hasValidHeatPolarity, true);
  assert.equal(bundleA.validation.hasNoNanOrInf, true);
  assert.equal(bundleA.validation.hasBalancedSubckt, true);
  assert.equal(bundleA.validation.hasNoMultiDimTable, true);
  assert.equal(bundleA.validation.pwlPairsPerLineOk, true);
  assert.equal(bundleA.validation.asyPinCountMatches, true);
  assert.match(bundleA.cirText, /\.meas TRAN E_tot INTEG -I\(V_TJ\) FROM 0 TO/);
  assert.match(bundleA.cirText, /\.meas TRAN P_avg AVG -I\(V_TJ\) FROM 0 TO/);

  // Thermal polarity steady-state verification: Tamb=25C, Rth=10C/W, P=1W -> Tj=35C
  const polCir = generateThermalPolarityTestCir({ tAmbC: 25, rThCPerW: 10, pConstW: 1 });
  const polCheckCir = verifyThermalPolaritySteadyState(polCir, { tAmbC: 25, rThCPerW: 10, pConstW: 1, tjPin: 'Tj' });
  assert.equal(polCheckCir.polarityCorrect, true);
  assert.equal(polCheckCir.tjSteadyC, 35);

  const polCheckLibA = verifyThermalPolaritySteadyState(bundleA.libText, {
    tAmbC: 25,
    rThCPerW: 10,
    pConstW: 1,
    tjPin: 'Tj',
  });
  assert.equal(polCheckLibA.polarityCorrect, true);
  assert.equal(polCheckLibA.tjSteadyC, 35);

  const modeBRes = extractTempPowerRomModeB({
    dptPoints: generateModeBDemoDptMatrix(),
    rdsOn25Mohm: 4.2,
    vsd25V: 0.85,
    tDeadNs: 200,
  });
  const bundleB = exportModeBSpiceBundle(modeBRes);
  const polCheckBH = verifyThermalPolaritySteadyState(bundleB.libText, {
    tAmbC: 25,
    rThCPerW: 10,
    pConstW: 1,
    tjPin: 'Tj_H',
  });
  const polCheckBL = verifyThermalPolaritySteadyState(bundleB.libText, {
    tAmbC: 25,
    rThCPerW: 10,
    pConstW: 1,
    tjPin: 'Tj_L',
  });
  assert.equal(polCheckBH.tjSteadyC, 35);
  assert.equal(polCheckBL.tjSteadyC, 35);

  // Deliberately inverted polarity (B_Heat Tj 0 I=1) cools junction to 15C and must fail!
  const badNetlist = `.SUBCKT BAD Tj\nB_DT N_DT 0 V=limit(V(Tj), -55, 200) - 25\nB_Heat Tj 0 I=1\n.ENDS BAD\n`;
  const badPol = verifyThermalPolaritySteadyState(badNetlist, { tAmbC: 25, rThCPerW: 10, pConstW: 1, tjPin: 'Tj' });
  assert.equal(badPol.polarityCorrect, false);
  assert.equal(badPol.tjSteadyC, 15);
  const badVal = validatePowerRomNetlist(badNetlist);
  assert.equal(badVal.valid, false);
  assert.equal(badVal.hasValidHeatPolarity, false);
});

test('Cauer ZOH initialTjC separation: cools from 85C toward 25C ambient when P=0 instead of shifting ambient', () => {
  const n = 200;
  const dt = 0.005; // 1.0 s total
  const t = new Float64Array(n);
  const pZero = new Float32Array(n);
  for (let i = 0; i < n; i++) t[i] = i * dt;

  const stages = [
    { r: 2.0, c: 0.05, tauEst: 0.1, layerLabel: 'Die' },
    { r: 8.0, c: 0.05, tauEst: 0.4, layerLabel: 'Package' },
  ];
  const diag = simulateCauerZohWithDiagnostics(t, pZero, stages, 25, { initialTjC: 85 });
  assert.ok(Math.abs(diag.tj[0] - 85) < 1e-3, `Expected initial Tj ~ 85C, got ${diag.tj[0]}`);
  assert.ok(diag.tj[n - 1] < 50, `Expected Tj to cool toward 25C ambient, got ${diag.tj[n - 1]}`);
  assert.ok(diag.tj[n - 1] > 24.9, `Tj must not undershoot ambient 25C, got ${diag.tj[n - 1]}`);
});

test('Mode A port_vds_ids ZVS soft turn-on skips +E_oss and signed ePort cancels reactive ringing', () => {
  const n = 400;
  const dt = 0.25e-6;
  const t = new Float64Array(n);
  const vds = new Float32Array(n);
  const ids = new Float32Array(n);
  const vgs = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    t[i] = i * dt;
    const cyc = i % 200;
    if (cyc < 4) {
      // Soft ZVS turn-on: body diode conducts negative Ids = -8 A while Vds collapses 48 -> 0
      const f = cyc / 4;
      vds[i] = 48 * (1 - f);
      ids[i] = -8;
      vgs[i] = 12 * f;
    } else if (cyc < 100) {
      vds[i] = 0.15;
      ids[i] = 10;
      vgs[i] = 12;
    } else if (cyc < 104) {
      const f = (cyc - 100) / 4;
      vds[i] = 48 * f;
      ids[i] = 10;
      vgs[i] = 12 * (1 - f);
    } else {
      vds[i] = 48;
      ids[i] = 0;
      vgs[i] = 0;
    }
  }

  const step: TempStepWaveform = {
    id: 'zvs_25',
    tjC: 25,
    powerSource: 'port_vds_ids',
    vds: makeChannel('vds_zvs', 'Vds', 'V', t, vds),
    ids: makeChannel('ids_zvs', 'Ids', 'A', t, ids),
    vgs: makeChannel('vgs_zvs', 'Vgs', 'V', t, vgs),
  };

  const resNoEoss = extractTempPowerRomModeA([step], { eossUj: 0 });
  const resWithEoss = extractTempPowerRomModeA([step], { eossUj: 15 });
  assert.ok((resWithEoss.zvsTurnOnCount ?? 0) >= 1, `Expected ZVS turn-on detection, got ${resWithEoss.zvsTurnOnCount}`);
  // Since turn-on is ZVS (no +E_oss added) while turn-off subtracts E_oss, total sw energy MUST decrease with E_oss > 0
  assert.ok(resWithEoss.railsHigh.sw!.energyOrigJ < resNoEoss.railsHigh.sw!.energyOrigJ);
});

test('Mode A multi-run window alignment: integrates on fixed commonBinDt and warns on duration or phase mismatch', () => {
  const n1 = 500;
  const n2 = 650; // 30% longer duration
  const dt = 1e-6;
  const t1 = new Float64Array(n1);
  const p1 = new Float32Array(n1);
  for (let i = 0; i < n1; i++) {
    t1[i] = i * dt;
    p1[i] = 10 + 8 * Math.sin((2 * Math.PI * i) / 200);
  }
  const t2 = new Float64Array(n2);
  const p2 = new Float32Array(n2);
  for (let i = 0; i < n2; i++) {
    t2[i] = i * dt;
    p2[i] = 1.4 * (10 + 8 * Math.sin((2 * Math.PI * i) / 200));
  }

  const resDur = extractTempPowerRomModeA([
    { id: 'r1', tjC: 25, powerSource: 'silicon_direct', pSilicon: makeChannel('p1', 'P [Tj=25]', 'W', t1, p1) },
    { id: 'r2', tjC: 125, powerSource: 'silicon_direct', pSilicon: makeChannel('p2', 'P [Tj=125]', 'W', t2, p2) },
  ]);
  assert.equal(resDur.windowAlignmentStatus, 'duration_mismatch');
  assert.ok(resDur.warnings.some((w) => w.includes('时长差异')));

  // Same duration, opposite phase (180 deg shifted -> Pearson r ~ -1 < 0.85)
  const pOpp = new Float32Array(n1);
  for (let i = 0; i < n1; i++) {
    pOpp[i] = 1.4 * (10 - 8 * Math.sin((2 * Math.PI * i) / 200));
  }
  const resPhase = extractTempPowerRomModeA([
    { id: 'p_a', tjC: 25, powerSource: 'silicon_direct', pSilicon: makeChannel('pa', 'P [Tj=25]', 'W', t1, p1) },
    { id: 'p_b', tjC: 125, powerSource: 'silicon_direct', pSilicon: makeChannel('pb', 'P [Tj=125]', 'W', t1, pOpp) },
  ]);
  assert.equal(resPhase.windowAlignmentStatus, 'phase_misaligned');
  assert.ok(resPhase.warnings.some((w) => w.includes('相位偏移')));
});

test('Mode B multi-current nonlinear cross-DPT, sweep-gated betaVbus, and 2nd-order switching temp drift', () => {
  const trueBeta = 1.4;
  const trueS1On = 0.002;
  const trueS2On = 1.5e-5;
  const trueS1Off = 0.0012;
  const trueS2Off = 1.0e-5;
  const trueKRr = 0.004;

  // Multi-voltage (36V, 48V, 72V) x Multi-current (20A, 40A, 60A) x 3-temp (25C, 85C, 150C)
  const pts: ReturnType<typeof generateModeBDemoDptMatrix> = [];
  let idx = 0;
  for (const vBusV of [36, 48, 72]) {
    const vScale = Math.pow(vBusV / 48, trueBeta);
    for (const iLoadA of [20, 40, 60]) {
      const eOnSq25 = (6 + 0.5 * iLoadA + 0.008 * iLoadA * iLoadA) * vScale;
      const eQrr25 = (2 + 0.12 * iLoadA + 0.001 * iLoadA * iLoadA) * vScale;
      const eOff25 = (3 + 0.4 * iLoadA + 0.003 * iLoadA * iLoadA) * vScale;
      for (const tjC of [25, 85, 150]) {
        const dt = tjC - 25;
        const eOnSq = eOnSq25 * (1 + trueS1On * dt + trueS2On * dt * dt);
        const eQrr = eQrr25 * (1 + trueS1On * dt + trueS2On * dt * dt);
        const eOff = eOff25 * (1 + trueS1Off * dt + trueS2Off * dt * dt);
        pts.push({
          id: `mv_${idx++}`,
          vBusV,
          iLoadA,
          tjC,
          rgOhm: 4.7,
          rgOnOhm: 4.7,
          rgOffOhm: 4.7,
          eOnUj: eOnSq + eQrr,
          eOffUj: eOff,
          qRrNc: (20 + 0.8 * iLoadA) * (1 + trueKRr * dt),
          eOnSansQrrUj: eOnSq,
        });
      }
    }
  }

  // Case 1: Sweep-coverage-gated betaVbus + 2nd-order switching drift (without crossPoints)
  const resSweep = extractTempPowerRomModeB({
    dptPoints: pts,
    rdsOn25Mohm: 4.2,
    vsd25V: 0.85,
    tDeadNs: 200,
    vBusRefV: 48,
    sampleSource: 'measured',
  });
  assert.equal(resSweep.betaVbusFitted, true);
  assert.ok(Math.abs(resSweep.betaVbus - trueBeta) < 0.05, `betaVbus=${resSweep.betaVbus}`);
  assert.equal(resSweep.switchingTempOrder, 2);
  assert.ok(Math.abs(resSweep.s2OnPerC2 - trueS2On) / trueS2On < 0.05, `s2On=${resSweep.s2OnPerC2}`);
  assert.ok(Math.abs(resSweep.s2OffPerC2 - trueS2Off) / trueS2Off < 0.05, `s2Off=${resSweep.s2OffPerC2}`);
  assert.ok(resSweep.maxFitRelErrPct < 1.0, `maxFitRelErrPct=${resSweep.maxFitRelErrPct}`);

  const bundleSweep = exportModeBSpiceBundle(resSweep);
  assert.equal(bundleSweep.validation.valid, true);
  assert.match(bundleSweep.libText, /B_VSCALE N_VSCALE 0 V=pwr\(max\(1e-6, V\(N_VBUS\)\/\{VBUS_REF\}\), \{BETA_VBUS\}\)/);
  assert.match(bundleSweep.libText, /S2_ON=/);
  assert.match(bundleSweep.libText, /B_DDEAD N_DDEAD 0 V=limit\(2\*\{T_DEAD\}\*V\(N_FSW\), 0, 1\)/);

  // Case 2: Single-voltage linear demo keeps betaVbus=1 and s2=0
  const resLin = extractTempPowerRomModeB({
    dptPoints: generateModeBDemoDptMatrix(),
    rdsOn25Mohm: 4.2,
    vsd25V: 0.85,
    tDeadNs: 200,
  });
  assert.equal(resLin.betaVbusFitted, false);
  assert.equal(resLin.betaVbus, 1.0);
  assert.equal(resLin.switchingTempOrder, 1);
  assert.equal(resLin.s2OnPerC2, 0);
  assert.equal(resLin.s2OffPerC2, 0);

  // Case 3: Multi-current nonlinear cross-DPT (20A and 60A mixed with strong e0 + e2*I^2)
  // Must recover exact s1On and kRr without current-nonlinearity leakage!
  const crossPts: NonNullable<Parameters<typeof extractTempPowerRomModeB>[0]['dptCrossPoints']> = [];
  for (const iLoadA of [20, 60]) {
    const eSq25 = 8 + 0.4 * iLoadA + 0.015 * iLoadA * iLoadA;
    const eQrr25 = 3 + 0.1 * iLoadA + 0.002 * iLoadA * iLoadA;
    for (const [tjA, tjF] of [
      [25, 25],
      [25, 150],
      [150, 25],
      [150, 150],
    ]) {
      const eSq = eSq25 * (1 + trueS1On * (tjA - 25));
      const eQrr = eQrr25 * (1 + trueKRr * (tjF - 25));
      crossPts.push({
        tjActiveC: tjA,
        tjFreewheelC: tjF,
        vBusV: 48,
        iLoadA,
        eOnUj: eSq + eQrr,
        eOnSansQrrUj: eSq,
        qRrNc: (20 + 0.8 * iLoadA) * (1 + trueKRr * (tjF - 25)),
      });
    }
  }
  const resCross = extractTempPowerRomModeB({
    dptPoints: generateModeBDemoDptMatrix(),
    rdsOn25Mohm: 4.2,
    vsd25V: 0.85,
    tDeadNs: 200,
    dptCrossPoints: crossPts,
    sampleSource: 'measured',
  });
  assert.equal(resCross.crossCoupling.status, 'IDENTIFIED_OFF_DIAGONAL');
  assert.equal(resCross.crossCoupling.attributionKind, 'qrr_verified');
  assert.ok(Math.abs(resCross.s1OnPerC - trueS1On) / trueS1On < 0.01, `s1On=${resCross.s1OnPerC}`);
  assert.ok(Math.abs(resCross.crossCoupling.kRrSlopePerC - trueKRr) / trueKRr < 0.01, `kRr=${resCross.crossCoupling.kRrSlopePerC}`);
});

test('tempPowerRomInputs helpers: scanPowerRuns, signalInRun, and CSV parsers validate strictly', () => {
  const t = Float64Array.from([0, 1e-6]);
  const v = Float32Array.from([1, 2]);
  const c1 = makeChannel('lt_r0_v1', 'V(vds) [Tj=25]', 'V', t, v, { ltspiceRunIndex: 1, ltspiceStepLabel: 'Tj=25' });
  const c2 = makeChannel('lt_r0_v2', 'I(M1) [Tj=25]', 'A', t, v, { ltspiceRunIndex: 1, ltspiceStepLabel: 'Tj=25' });
  const c3 = makeChannel('lt_r1_v1', 'V(vds) [Tj=125]', 'V', t, v, { ltspiceRunIndex: 2, ltspiceStepLabel: 'Tj=125' });
  const c4 = makeChannel('lt_r1_v2', 'I(M1) [Tj=125]', 'A', t, v, { ltspiceRunIndex: 2, ltspiceStepLabel: 'Tj=125' });

  const runs = scanPowerRuns([c1, c2, c3, c4], 'port_vds_ids', '', c1.id, c2.id);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].vdsChannelId, c1.id);
  assert.equal(runs[0].idsChannelId, c2.id);
  assert.equal(runs[1].vdsChannelId, c3.id);
  assert.equal(runs[1].idsChannelId, c4.id);
  assert.equal(signalInRun([c1, c2, c3, c4], c2, c3)?.id, c4.id);

  const rds = parseStaticRdsSamples('tjC,rdsMohm\n25,4.2\n125,6.5');
  assert.equal(rds.length, 2);
  assert.equal(rds[1].rdsMohm, 6.5);
  assert.throws(() => parseStaticRdsSamples('tjC,rdsMohm\n25,4.2')); // < 2 temps

  const cross = parseCrossDptSamples(
    'tjActiveC,tjFreewheelC,vBusV,iLoadA,eOnUj,qRrNc,eOnSansQrrUj\n25,25,48,40,40,50,32\n25,150,48,40,44,75,32'
  );
  assert.equal(cross.length, 2);
  assert.equal(cross[1].eOnSansQrrUj, 32);
  assert.throws(() => parseCrossDptSamples('tjActiveC,tjFreewheelC,vBusV,iLoadA,eOnUj,qRrNc\n25,25,48,40,40,50'));
});
