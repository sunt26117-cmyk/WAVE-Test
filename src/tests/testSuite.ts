/**
 * Waveform Viewer Pro - Automated Verification & Test Suite
 * Executes rigorous mathematical and algorithmic tests covering:
 * FFT frequency accuracy, amplitude normalization, window coherent gain,
 * jitter resampling, gap detection, math parser, Clarke transform, and measurements.
 */

import { computeFFT, getWindow } from '../modules/fft';
import { resampleUniform } from '../modules/resampler';
import { analyzeSamplingQuality } from '../modules/qualityCheck';
import { evaluateMathExpression } from '../modules/mathParser';
import { computeClarke, computePark, computeInstantaneousPower } from '../modules/transforms';
import { computeMeasurements, evaluateCustomMeasurement } from '../modules/measurements';
import { WaveformChannel, TabState } from '../types/models';
import { runDynamicMutationTests } from './dynamicMutationTest';
import { parseLtspiceRawBuffer, isLtspiceExportText, parseLtspiceText } from '../parsers/ltspiceParser';
import { THEME_PRESETS } from '../modules/themeManager';
import {
  snapScale125,
  stepScale125,
  stepTimebase125,
  syncChannelBoundsFromScaleOffset,
  getSubplotRects,
  getChannelDisplayValue,
  syncSameUnitChannelsScale,
  getTabGlobalIndexBounds,
  extendTabViewToLongestChannel,
} from '../modules/oscilloscopeScale';
import { buildDecimatedSegments, interpolateSmoothSegments } from '../modules/decimator';
import { clampCursorsToViewport, centerCursorsInViewport } from '../modules/cursorEngine';
import { previewCsv, parseFullCsv, parseNumericCell } from '../parsers/csvParser';
import {
  applyGlobalEdit,
  applyLocalEdit,
  computeDiffSeries,
  revertChannelToReference,
  applyChannelTimeShift,
  resetChannelTimeShift,
} from '../modules/waveformEditor';
import {
  estimateElectricalAngleFromAlphaBeta,
  estimateSpeedFromSignal,
  computeTwoChannelPhaseDiff,
  computePowerSummary,
} from '../modules/motorAnalysis';
import { scanChannelAnomalies, evaluateGoldenTolerance } from '../modules/anomalyScanner';
import { computeXYMetrics } from '../modules/xyAnalysis';
import {
  COMPARE_GROUP_THEMES,
  getCompareGroupTraceColor,
  alignAndInterpolateReference,
  buildMappedReferenceTrace,
  computeAutoTimeAlignShift,
  computeWaveformCompareMetrics,
  computeTextFingerprint,
  detectRecommendedTimeScale,
} from '../modules/waveformCompare';
import { serializeSession, deserializeSession } from '../engine/session';
import { mergeExcelChannelsByTime } from '../modules/excelTimeAlignment';
import { excelSerialDateToEpochSec, parseExcelDateTimeText } from '../parsers/excelParser';
import { escapeHtml, escapeCsvCell } from '../utils/html';
import {
  analyzeThreePhaseBalance,
  analyzeBldcHallCommutation,
  analyzePwmSwitchingAndDeadTime,
  analyzeTorqueAndCurrentRipple,
  computeBldcDerivedTraces,
} from '../modules/bldcAnalysis';
import { solveSinglePoint, forwardVerifyPoint } from '../modules/focDyno/motorPhysics';
import { DEMO_MOTOR_PARAMS } from '../modules/focDyno/demoData';
import { synthesizeSixMosWaveform } from '../modules/focDyno/thermalExporter';
import {
  buildThermalHandoffFromSixMos,
  extractRuntimeLogFromScopeChannels,
} from '../modules/focDyno/scopeBridge';
import * as XLSX from 'xlsx';
import {
  formatEng,
  computeRequiredLeftMargin,
  applyLeftMarginHysteresis,
  getDynamicPlotArea,
  generateWaveformSVG,
} from '../engine/canvasRenderer';
import {
  createExcelWorkbookSessionFromBuffer,
  parseExcelSheetToChannels,
  syncExcelColumnRuleAcrossSheets,
  releaseExcelWorkbookSession,
} from '../parsers/excelParser';
import {
  deconvolveThermalImpedance,
  fosterToCauer,
  cauerToSpice,
  validateCauerSpiceNetlist,
  simulateFosterZoh,
  simulateCauerZoh,
  computeLossWithDeskewAndEoss,
} from '../modules/thermalEngine';
import {
  SOA_PRESETS,
  cloneSoaPreset,
  evaluateDynamicSoa,
  addOrUpdateCustomSoaPreset,
  deleteCustomSoaPreset,
  getAllSoaPresets,
} from '../modules/dynamicSoa';
import {
  DEFAULT_FOC_MODEL,
  focModelToSpice,
  validateFocSpiceNetlist,
  computePhaseMosLosses,
  simulateFoc6Mos,
  runFocStallSweep,
  splitCauerToFocModel,
} from '../modules/focThermal';
import { createDefaultFilterConfig, applyWaveformFilter } from '../modules/filter';
import { alignChannelsToCommonTimebase } from '../modules/timeSync';
import { analyzeDoublePulseTest, generateDptDemoChannels, interpolateDptSwitchingLoss } from '../modules/dptAnalyzer';
import { reconstructSingleShuntPhaseCurrents } from '../modules/singleShuntRecon';

export interface TestResult {
  name: string;
  passed: boolean;
  message: string;
  details?: any;
}

export function runAllTests(): TestResult[] {
  const results: TestResult[] = [];

  // 1. FFT Frequency Test: 1 kHz sine, Fs = 100 kHz, N = 65536 -> Peak ≈ 1000 Hz
  try {
    const fs = 100000;
    const n = 65536;
    const freqTarget = 1000;
    const t = new Float64Array(n);
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i / fs;
      v[i] = Math.sin(2 * Math.PI * freqTarget * t[i]);
    }

    const spectrum = computeFFT(
      t,
      v,
      fs,
      {
        range: 'entire',
        window: 'hann',
        scale: 'magnitude',
        zeroPadding: 1,
        removeDC: false,
      },
      'test_ch',
      'Test Sine'
    );

    const detectedFundamental = spectrum.peaks.find((p) => p.isFundamental) || spectrum.peaks[0];
    const freqError = Math.abs(detectedFundamental.frequency - freqTarget);
    const passed = freqError < 5.0; // within 5 Hz error on 1 kHz sine

    results.push({
      name: 'FFT Frequency Accuracy Test',
      passed,
      message: `Expected ~${freqTarget} Hz, detected ${detectedFundamental.frequency.toFixed(2)} Hz (error = ${freqError.toFixed(2)} Hz)`,
      details: { detectedFundamental },
    });
  } catch (err: any) {
    results.push({
      name: 'FFT Frequency Accuracy Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 2. FFT Amplitude Test: 1.0 V peak sine -> Amplitude ≈ 1.0 V
  try {
    const fs = 50000;
    const n = 8192;
    const targetAmp = 1.0;
    const t = new Float64Array(n);
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i / fs;
      v[i] = targetAmp * Math.sin(2 * Math.PI * 500 * t[i]);
    }

    const spectrum = computeFFT(
      t,
      v,
      fs,
      {
        range: 'entire',
        window: 'hann',
        scale: 'magnitude',
        zeroPadding: 1,
        removeDC: false,
      },
      'test_amp',
      'Sine 1V'
    );

    const fundamental = spectrum.peaks.find((p) => p.isFundamental) || spectrum.peaks[0];
    const ampError = Math.abs(fundamental.magnitude - targetAmp);
    const passed = ampError < 0.05; // within 5% error

    results.push({
      name: 'FFT Amplitude Normalization Test',
      passed,
      message: `Expected ${targetAmp} V peak, detected ${fundamental.magnitude.toFixed(3)} V (error = ${ampError.toFixed(3)} V)`,
      details: { fundamental },
    });
  } catch (err: any) {
    results.push({
      name: 'FFT Amplitude Normalization Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 3. FFT Window Tests: Verify Rectangular, Hann, Hamming, Blackman-Harris coherent gains
  try {
    const n = 1024;
    const rectWin = getWindow('rectangular', n);
    const hannWin = getWindow('hann', n);
    const hammWin = getWindow('hamming', n);
    const bmWin = getWindow('blackman-harris', n);

    const rectOk = Math.abs(rectWin.coherentGain - 1.0) < 1e-4;
    const hannOk = Math.abs(hannWin.coherentGain - 0.5) < 1e-3;
    const hammOk = Math.abs(hammWin.coherentGain - 0.54) < 1e-3;
    const bmOk = Math.abs(bmWin.coherentGain - 0.35875) < 1e-3;

    const passed = rectOk && hannOk && hammOk && bmOk;
    results.push({
      name: 'FFT Window Coherent Gain Test',
      passed,
      message: `Rect=${rectWin.coherentGain.toFixed(3)}, Hann=${hannWin.coherentGain.toFixed(3)}, Hamm=${hammWin.coherentGain.toFixed(3)}, BM=${bmWin.coherentGain.toFixed(3)}`,
    });
  } catch (err: any) {
    results.push({
      name: 'FFT Window Coherent Gain Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 4. Resampling Test: 10 kHz sine with random jittered timestamps -> Resampled frequency ≈ 10 kHz
  try {
    const nominalDt = 1e-6; // 1 MS/s
    const n = 10000;
    const freq = 10000;
    const rawT = new Float64Array(n);
    const rawV = new Float32Array(n);

    let curT = 0;
    for (let i = 0; i < n; i++) {
      // Add slight jitter up to 10%
      const jitter = (Math.sin(i * 0.1) * 0.1) * nominalDt;
      curT += nominalDt + jitter;
      rawT[i] = curT;
      rawV[i] = Math.sin(2 * Math.PI * freq * curT);
    }

    const resampled = resampleUniform(rawT, rawV);
    const quality = analyzeSamplingQuality(resampled.t);

    const passed = quality.isUniformSampling && resampled.fs > 900000 && resampled.fs < 1100000;
    results.push({
      name: 'Non-uniform Resampling Test',
      passed,
      message: `Resampled Fs = ${(resampled.fs / 1e3).toFixed(1)} kS/s, Uniform = ${quality.isUniformSampling}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Non-uniform Resampling Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 5. Gap Test: 1000 points, gap of 10*dt, 1000 points -> Gap detected at index 1000
  try {
    const dt = 1e-4;
    const t = new Float64Array(2000);
    let curTime = 0;
    for (let i = 0; i < 1000; i++) {
      t[i] = curTime;
      curTime += dt;
    }
    curTime += dt * 10; // 10x gap
    for (let i = 1000; i < 2000; i++) {
      t[i] = curTime;
      curTime += dt;
    }

    const quality = analyzeSamplingQuality(t);
    const passed = quality.gapCount >= 1 && quality.gapIndices.includes(1000);

    results.push({
      name: 'Gap Detection Test',
      passed,
      message: `Detected ${quality.gapCount} gap(s), Gap index: ${quality.gapIndices.join(', ')}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Gap Detection Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 6. Math Test: CH1 + CH2, CH1 - CH2, abs(CH1), deriv(CH1)
  try {
    const n = 100;
    const dt = 0.01;
    const t = new Float64Array(n);
    const v1 = new Float32Array(n);
    const v2 = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i * dt;
      v1[i] = 10;
      v2[i] = 4;
    }

    const mockCh1: WaveformChannel = {
      id: 'ch1',
      name: 'Ua (Phase A)',
      unit: 'V',
      color: '#ffff00',
      visible: true,
      t,
      v: v1,
      fs: 100,
      dt,
      isMath: false,
      sourceChannelIds: [],
      metadata: {
        originalSampleCount: n,
        originalTimeStart: 0,
        originalTimeEnd: (n - 1) * dt,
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
        sampleRate: 100,
        qualityStatus: 'uniform',
        gapCount: 0,
        gapIndices: [],
      },
      vMin: 0,
      vMax: 20,
    };

    const mockCh2: WaveformChannel = {
      ...mockCh1,
      id: 'ch2',
      name: 'Ub (Phase B)',
      v: v2,
    };

    const channels = { ch1: mockCh1, ch2: mockCh2 };
    const order = ['ch1', 'ch2'];

    const addRes = evaluateMathExpression('CH1 + CH2', channels, order);
    const subRes = evaluateMathExpression('CH1 - CH2', channels, order);
    const complexRes = evaluateMathExpression('Ua (Phase A) - Ub (Phase B)', channels, order);
    const absRes = evaluateMathExpression('abs(-5)', channels, order);

    const addOk = addRes.v[0] === 14;
    const subOk = subRes.v[0] === 6;
    const complexOk = complexRes.v[0] === 6;
    const absOk = absRes.v[0] === 5;

    const passed = addOk && subOk && complexOk && absOk;
    results.push({
      name: 'Math Expression Evaluator Test',
      passed,
      message: `CH1+CH2 = ${addRes.v[0]}, Ua (Phase A) - Ub (Phase B) = ${complexRes.v[0]} (expected 6), abs(-5) = ${absRes.v[0]}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Math Expression Evaluator Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 7. Clarke Transform Test: Balanced 3-phase Ua, Ub, Uc
  try {
    const n = 360;
    const ua = new Float32Array(n);
    const ub = new Float32Array(n);
    const uc = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      const rad = (i * Math.PI) / 180;
      ua[i] = Math.cos(rad);
      ub[i] = Math.cos(rad - (2 * Math.PI) / 3);
      uc[i] = Math.cos(rad + (2 * Math.PI) / 3);
    }

    const { alpha, beta, zero } = computeClarke(ua, ub, uc);

    // For balanced sinusoidal 3-phase, alpha^2 + beta^2 = 1.0 at all times, and zero = 0.0
    let maxRadiusError = 0;
    let maxZeroError = 0;
    for (let i = 0; i < n; i++) {
      const radius = Math.sqrt(alpha[i] * alpha[i] + beta[i] * beta[i]);
      const rErr = Math.abs(radius - 1.0);
      if (rErr > maxRadiusError) maxRadiusError = rErr;

      const zErr = Math.abs(zero[i]);
      if (zErr > maxZeroError) maxZeroError = zErr;
    }

    const passed = maxRadiusError < 1e-4 && maxZeroError < 1e-4;
    results.push({
      name: 'Clarke Transform Test',
      passed,
      message: `Alpha/Beta circle radius error = ${maxRadiusError.toExponential(2)}, Zero sequence error = ${maxZeroError.toExponential(2)}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Clarke Transform Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 8. Measurement Test: Square/Sine wave -> Max, Min, RMS, Vpp, Period, Frequency
  try {
    const fs = 10000;
    const n = 5000;
    const targetFreq = 100; // 100 Hz -> Period = 0.01 s
    const t = new Float64Array(n);
    const v = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      t[i] = i / fs;
      // 2V peak-to-peak sine (-1 to +1)
      v[i] = Math.sin(2 * Math.PI * targetFreq * t[i]);
    }

    const mockCh: WaveformChannel = {
      id: 'meas_ch',
      name: 'Meas Test',
      unit: 'V',
      color: '#00e5ff',
      visible: true,
      t,
      v,
      fs,
      dt: 1 / fs,
      isMath: false,
      sourceChannelIds: [],
      metadata: {
        originalSampleCount: n,
        originalTimeStart: 0,
        originalTimeEnd: (n - 1) / fs,
        isUniformSampling: true,
        nominalDt: 1 / fs,
        medianDt: 1 / fs,
        meanDt: 1 / fs,
        minDt: 1 / fs,
        maxDt: 1 / fs,
        jitterRms: 0,
        jitterMax: 0,
        droppedSamples: 0,
        invalidSamples: 0,
        sampleRate: fs,
        qualityStatus: 'uniform',
        gapCount: 0,
        gapIndices: [],
      },
      vMin: -1.2,
      vMax: 1.2,
    };

    const meas = computeMeasurements(
      mockCh,
      'entire',
      { startIndex: 0, endIndex: n - 1 },
      { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
    );

    const vppOk = meas.vpp !== null && Math.abs(meas.vpp - 2.0) < 0.05;
    const rmsOk = meas.rms !== null && Math.abs(meas.rms - 1 / Math.SQRT2) < 0.05;
    const freqOk = meas.frequency !== null && Math.abs(meas.frequency - targetFreq) < 2.0;

    const passed = vppOk && rmsOk && freqOk;
    results.push({
      name: 'Oscilloscope Measurements Test',
      passed,
      message: `Vpp = ${meas.vpp?.toFixed(3)} V, RMS = ${meas.rms?.toFixed(3)} V, Freq = ${meas.frequency?.toFixed(1)} Hz (expected 100 Hz)`,
    });
  } catch (err: any) {
    results.push({
      name: 'Oscilloscope Measurements Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 9. Dynamic Input Mutation & Fail-Closed Tests
  try {
    const mutationResults = runDynamicMutationTests();
    for (const m of mutationResults) {
      results.push({
        name: m.name,
        passed: m.passed,
        message: m.details,
      });
    }
  } catch (err: any) {
    results.push({
      name: 'Dynamic Input Mutation Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 10. Oscilloscope 1-2-5 Scale & Vertical Offset Bounds Test
  try {
    const s1 = stepScale125(1.0, 1);
    const s2 = stepScale125(2.0, 1);
    const s3 = stepScale125(5.0, 1);
    const sBack = stepScale125(10.0, -1);
    const snapped = snapScale125(3.8);

    const t = new Float64Array([0, 0.001, 0.002]);
    const v = new Float32Array([10, 12, 14]); // mean = 12
    const ch: WaveformChannel = {
      id: 'scale_ch',
      name: 'ScaleTest',
      unit: 'V',
      color: '#facc15',
      visible: true,
      t,
      v,
      fs: 1000,
      dt: 0.001,
      isMath: false,
      sourceChannelIds: [],
      coupling: 'AC',
      inverted: true,
      voltsPerDiv: 2.0,
      vOffset: 4.0,
      vMin: 0,
      vMax: 0,
      metadata: {
        originalSampleCount: 3,
        originalTimeStart: 0,
        originalTimeEnd: 0.002,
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
    syncChannelBoundsFromScaleOffset(ch);
    // 8 divisions at 2 V/div = 16V span; vOffset = +4V => vMin = -8 - 4 = -12, vMax = +8 - 4 = +4
    const boundsOk = ch.vMin === -12 && ch.vMax === 4;
    // AC removes mean (12), invert flips sign: sample 0 (10) -> -(10 - 12) = +2
    const conditionedVal = getChannelDisplayValue(ch, 0);
    const condOk = Math.abs(conditionedVal - 2) < 1e-5;
    const stepOk = s1 === 2 && s2 === 5 && s3 === 10 && sBack === 5 && snapped === 5;

    const passed = stepOk && boundsOk && condOk;
    results.push({
      name: 'Oscilloscope 1-2-5 Scale, Offset & Conditioning Test',
      passed,
      message: `1-2-5 steps: 1->${s1}->${s2}->${s3}, bounds=[${ch.vMin}, ${ch.vMax}], AC+INV(10)=${conditionedVal}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Oscilloscope 1-2-5 Scale, Offset & Conditioning Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 11. Separate-Mode Subplot Geometry Isolation Test
  try {
    const t = new Float64Array([0, 1]);
    const v = new Float32Array([0, 1]);
    const baseMeta = {
      originalSampleCount: 2,
      originalTimeStart: 0,
      originalTimeEnd: 1,
      isUniformSampling: true,
      nominalDt: 1,
      medianDt: 1,
      meanDt: 1,
      minDt: 1,
      maxDt: 1,
      jitterRms: 0,
      jitterMax: 0,
      droppedSamples: 0,
      invalidSamples: 0,
      sampleRate: 1,
      qualityStatus: 'uniform' as const,
      gapCount: 0,
      gapIndices: [],
    };
    const chA: WaveformChannel = { id: 'a', name: 'A', unit: 'V', color: '#facc15', visible: true, t, v, fs: 1, dt: 1, isMath: false, sourceChannelIds: [], metadata: baseMeta, vMin: -10, vMax: 10 };
    const chB: WaveformChannel = { id: 'b', name: 'B', unit: 'V', color: '#22d3ee', visible: true, t, v, fs: 1, dt: 1, isMath: false, sourceChannelIds: [], metadata: baseMeta, vMin: -5, vMax: 5 };
    const chC: WaveformChannel = { id: 'c', name: 'C', unit: 'A', color: '#f472b6', visible: true, t, v, fs: 1, dt: 1, isMath: false, sourceChannelIds: [], metadata: baseMeta, vMin: -2, vMax: 2 };

    const rects = getSubplotRects({ x: 76, y: 24, width: 900, height: 620 }, [chA, chB, chC], true);
    const nonOverlapping =
      rects.length === 3 &&
      rects[0].area.y + rects[0].area.height < rects[1].area.y &&
      rects[1].area.y + rects[1].area.height < rects[2].area.y &&
      rects[0].channel.vMax === 10 &&
      rects[1].channel.vMax === 5 &&
      rects[2].channel.vMax === 2;

    results.push({
      name: 'Separate-Mode Per-Channel Subplot Geometry Test',
      passed: nonOverlapping,
      message: `3 non-overlapping subplots computed with independent vertical bounds (${rects.map((r) => `${r.channel.name}:[${r.channel.vMin},${r.channel.vMax}]`).join(', ')})`,
    });
  } catch (err: any) {
    results.push({
      name: 'Separate-Mode Per-Channel Subplot Geometry Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 12. High-Density Decimation (>10k samples: MinMax Peak-Hold vs LTTB)
  try {
    const n = 15000;
    const t = new Float64Array(n);
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i * 1e-6;
      v[i] = Math.sin(2 * Math.PI * 5 * (i / n));
    }
    // Inject single-sample narrow +50V glitch and an intentional NaN gap
    v[4321] = 50;
    v[9000] = NaN;

    const minMaxSegs = buildDecimatedSegments(t, (idx) => v[idx], 0, n, 800, 'minmax', 5e-6);
    const lttbSegs = buildDecimatedSegments(t, (idx) => v[idx], 0, n, 800, 'lttb', 5e-6);

    const minMaxPts = minMaxSegs.flat();
    const maxCaptured = minMaxPts.reduce((acc, p) => Math.max(acc, p.value), -Infinity);
    const passed =
      minMaxSegs.length === 2 &&
      lttbSegs.length === 2 &&
      Math.abs(maxCaptured - 50) < 1e-4 &&
      lttbSegs.flat().length > 100 &&
      lttbSegs.flat().length <= 1800;

    results.push({
      name: 'High-Density Decimation (MinMax Glitch-Hold & LTTB) Test',
      passed,
      message: `MinMax segments=${minMaxSegs.length}, peak=${maxCaptured.toFixed(1)}V (expected 50V); LTTB points=${lttbSegs.flat().length}`,
    });
  } catch (err: any) {
    results.push({
      name: 'High-Density Decimation (MinMax Glitch-Hold & LTTB) Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 13. Smart Cursor Viewport Clamping (2% Margin) & Center Recall (25%/75%)
  try {
    const n = 1001;
    const t = new Float64Array(n);
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i * 0.001; // 0 .. 1.0 s
      v[i] = Math.sin(i * 0.1) * 4;
    }
    const ch: WaveformChannel = {
      id: 'cur_ch',
      name: 'CursorCh',
      unit: 'V',
      color: '#facc15',
      visible: true,
      t,
      v,
      fs: 1000,
      dt: 0.001,
      isMath: false,
      sourceChannelIds: [],
      voltsPerDiv: 2,
      vOffset: 0,
      vMin: -8,
      vMax: 8,
      metadata: {
        originalSampleCount: n,
        originalTimeStart: 0,
        originalTimeEnd: 1.0,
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
    const mockTab: TabState = {
      id: 'tab_cur',
      fileName: 'cursor.csv',
      channels: { cur_ch: ch },
      drawOrder: ['cur_ch'],
      view: { startIndex: 200, endIndex: 600 }, // 0.2s .. 0.6s (span = 0.4s)
      cursors: {
        enabled: true,
        mode: 'xy',
        x1: -5,
        x2: 99,
        y1: 500,
        y2: -500,
        trackingChannel: 'cur_ch',
      },
      annotations: [],
      annotationMode: false,
      annotationsVisible: true,
      isOverlap: true,
      plotMode: 'time',
      fftOptions: { range: 'entire', window: 'hann', scale: 'magnitude', zeroPadding: 1, removeDC: false },
      motorConfig: { rpm: null, polePairs: null, enabled: false },
      triggerConfig: { enabled: false, channelId: 'cur_ch', type: 'rising', level: 0, positionPercent: 50 },
      measurementGate: 'view',
      separateView: false,
    };

    clampCursorsToViewport(mockTab);
    // X range: [0.2, 0.6], 2% margin = 0.008 -> [0.208, 0.592]
    // Y range: [-8, 8], 2% margin = 0.32 -> [-7.68, 7.68]
    const clampOk =
      Math.abs((mockTab.cursors.x1 ?? 0) - 0.208) < 1e-6 &&
      Math.abs((mockTab.cursors.x2 ?? 0) - 0.592) < 1e-6 &&
      Math.abs((mockTab.cursors.y1 ?? 0) - 7.68) < 1e-5 &&
      Math.abs((mockTab.cursors.y2 ?? 0) + 7.68) < 1e-5;

    centerCursorsInViewport(mockTab);
    // 25% of [0.2, 0.6] = 0.3, 75% = 0.5
    const centerOk =
      Math.abs((mockTab.cursors.x1 ?? 0) - 0.3) < 1e-6 &&
      Math.abs((mockTab.cursors.x2 ?? 0) - 0.5) < 1e-6;

    const passed = clampOk && centerOk;
    results.push({
      name: 'Smart Cursor Viewport Clamping & Center Recall Test',
      passed,
      message: `Clamped X=[0.208, 0.592], Recalled X=[${mockTab.cursors.x1?.toFixed(3)}, ${mockTab.cursors.x2?.toFixed(3)}]`,
    });
  } catch (err: any) {
    results.push({
      name: 'Smart Cursor Viewport Clamping & Center Recall Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 14. 15-Metric Pulse Measurements (Vtop/Vbase/Overshoot/+Width/-Width/Duty)
  try {
    const fs = 100000; // 100 kHz
    const freq = 1000; // 1 kHz -> 100 samples per period
    const cycles = 5;
    const n = cycles * 100;
    const t = new Float64Array(n);
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i / fs;
      const phase = i % 100;
      if (phase === 1) {
        v[i] = 5.5; // 10% overshoot above 5V Vtop
      } else {
        v[i] = phase < 30 ? 5.0 : 0.0; // 30% duty cycle, 0..5V
      }
    }
    const pwmCh: WaveformChannel = {
      id: 'pwm',
      name: 'PWM',
      unit: 'V',
      color: '#22d3ee',
      visible: true,
      t,
      v,
      fs,
      dt: 1 / fs,
      isMath: false,
      sourceChannelIds: [],
      vMin: -1,
      vMax: 6,
      metadata: {
        originalSampleCount: n,
        originalTimeStart: 0,
        originalTimeEnd: (n - 1) / fs,
        isUniformSampling: true,
        nominalDt: 1 / fs,
        medianDt: 1 / fs,
        meanDt: 1 / fs,
        minDt: 1 / fs,
        maxDt: 1 / fs,
        jitterRms: 0,
        jitterMax: 0,
        droppedSamples: 0,
        invalidSamples: 0,
        sampleRate: fs,
        qualityStatus: 'uniform',
        gapCount: 0,
        gapIndices: [],
      },
    };

    const m = computeMeasurements(
      pwmCh,
      'entire',
      { startIndex: 0, endIndex: n - 1 },
      { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
    );

    const topBaseOk = m.vtop !== null && Math.abs(m.vtop - 5.0) < 0.2 && m.vbase !== null && Math.abs(m.vbase - 0.0) < 0.2;
    const ovshOk = m.overshoot !== null && m.overshoot > 5 && m.overshoot < 15;
    const dutyOk = m.dutyCycle !== null && Math.abs(m.dutyCycle - 30) < 2.5;
    const widthOk = m.posWidth !== null && Math.abs(m.posWidth - 0.0003) < 0.00003;
    const freqOk = m.frequency !== null && Math.abs(m.frequency - 1000) < 20;

    const passed = topBaseOk && ovshOk && dutyOk && widthOk && freqOk;
    results.push({
      name: '15-Metric Pulse & Histogram Measurements Test',
      passed,
      message: `Vtop=${m.vtop?.toFixed(2)}V, Ovsh=${m.overshoot?.toFixed(1)}%, +Width=${((m.posWidth ?? 0) * 1e6).toFixed(0)}us, Duty=${m.dutyCycle?.toFixed(1)}%`,
    });
  } catch (err: any) {
    results.push({
      name: '15-Metric Pulse & Histogram Measurements Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 15. Waveform Editing, Auto Reference Lock, Diff Series & Revert
  try {
    const t = new Float64Array([0, 0.1, 0.2, 0.3, 0.4]);
    const v = new Float32Array([1, 2, 100, 4, 5]); // sample[2] = 100 glitch
    const editCh: WaveformChannel = {
      id: 'edit_ch',
      name: 'EditTest',
      unit: 'V',
      color: '#facc15',
      visible: true,
      t,
      v,
      fs: 10,
      dt: 0.1,
      isMath: false,
      sourceChannelIds: [],
      vMin: -10,
      vMax: 110,
      metadata: {
        originalSampleCount: 5,
        originalTimeStart: 0,
        originalTimeEnd: 0.4,
        isUniformSampling: true,
        nominalDt: 0.1,
        medianDt: 0.1,
        meanDt: 0.1,
        minDt: 0.1,
        maxDt: 0.1,
        jitterRms: 0,
        jitterMax: 0,
        droppedSamples: 0,
        invalidSamples: 0,
        sampleRate: 10,
        qualityStatus: 'uniform',
        gapCount: 0,
        gapIndices: [],
      },
    };

    // Bridge over t=[0.18, 0.22] -> sample[2] between sample[1]=2 and sample[3]=4 => 3.0
    const count = applyLocalEdit(editCh, 0.18, 0.22, { type: 'bridge' });
    const refLockedOk = editCh.refV !== undefined && editCh.refV[2] === 100 && editCh.showRef === true;
    const bridgeOk = count === 1 && Math.abs(editCh.v[2] - 3.0) < 1e-5;

    // Apply global +2V offset -> sample[2] becomes 5.0, diff[2] = 5 - 100 = -95
    applyGlobalEdit(editCh, { type: 'offset', value: 2 });
    const diff = computeDiffSeries(editCh);
    const diffOk = diff !== null && Math.abs(diff[2] - (-95)) < 1e-4 && Math.abs(diff[0] - 2) < 1e-4;

    const reverted = revertChannelToReference(editCh);
    const revertOk = reverted && editCh.v[2] === 100 && editCh.v[0] === 1 && editCh.hasEdits === false;

    const passed = refLockedOk && bridgeOk && diffOk && revertOk;
    results.push({
      name: 'Waveform Edit, Reference Lock, Diff & Revert Test',
      passed,
      message: `Bridge(100->3), Global(+2V), Diff[2]=${diff?.[2]}, Reverted[2]=${editCh.v[2]}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Waveform Edit, Reference Lock, Diff & Revert Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 16. Low-Sample-Rate CSV Import (Metadata Preamble, Headerless, Clock Time, Empty Cell Safety)
  try {
    const scopeCsv = [
      '# Tektronix Capture',
      'Record Length,6',
      'Time,CH1,CH2',
      's,V,V',
      '08:00:00.000,0.0,1.0',
      '08:00:00.050,1.5,',
      '08:00:00.100,3.0,2.0',
      '08:00:00.150,1.5,2.5',
    ].join('\n');

    const prev1 = previewCsv(scopeCsv);
    const parsed1 = parseFullCsv(scopeCsv, {
      delimiter: prev1.delimiter,
      hasHeader: prev1.hasHeader,
      skipLines: prev1.skipLines,
      timeColIndex: prev1.timeColIndex,
      timeUnit: prev1.timeUnit,
      columnMappings: prev1.columnMappings,
      resample: false,
      colors: ['#facc15', '#22d3ee'],
    });
    const ch1 = parsed1.channels[parsed1.drawOrder[0]];
    const ch2 = parsed1.channels[parsed1.drawOrder[1]];

    const headerlessCsv = '0.0,1.25\n0.1,2.50\n0.2,3.75';
    const prev2 = previewCsv(headerlessCsv);
    const parsed2 = parseFullCsv(headerlessCsv, {
      delimiter: prev2.delimiter,
      hasHeader: prev2.hasHeader,
      skipLines: prev2.skipLines,
      timeColIndex: prev2.timeColIndex,
      timeUnit: prev2.timeUnit,
      columnMappings: prev2.columnMappings,
      resample: false,
      colors: ['#facc15'],
    });
    const chH = parsed2.channels[parsed2.drawOrder[0]];

    const clockRateOk = prev1.quality !== null && Math.abs((prev1.quality.sampleRate ?? 0) - 20) < 0.5;
    const nanSafeOk = ch1.v.length === 4 && isNaN(ch2.v[1]) && Math.abs(ch1.t[2] - 0.1) < 1e-6;
    const headerlessOk = !prev2.hasHeader && chH.v.length === 3 && Math.abs(chH.v[0] - 1.25) < 1e-5;

    const passed = clockRateOk && nanSafeOk && headerlessOk;
    results.push({
      name: 'Low-Sample-Rate CSV (Preamble, Clock Time, Headerless & NaN) Test',
      passed,
      message: `Clock Rate=${prev1.quality?.sampleRate?.toFixed(1)} S/s, EmptyCell=NaN(${isNaN(ch2.v[1])}), HeaderlessRows=${chH.v.length}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Low-Sample-Rate CSV (Preamble, Clock Time, Headerless & NaN) Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 17. Low-Sample-Rate Sin(x)/x Smooth Reconstruction Test
  try {
    const sparse = Array.from({ length: 16 }, (_, i) => ({
      time: i * 0.01,
      value: Math.sin((2 * Math.PI * i) / 16),
    }));
    const smoothed = interpolateSmoothSegments([sparse], 8);
    const passed = smoothed.length === 1 && smoothed[0].length === 15 * 8 + 1;
    results.push({
      name: 'Low-Sample-Rate Smooth Curve Reconstruction Test',
      passed,
      message: `16 raw points reconstructed into ${smoothed[0]?.length || 0} smooth curve points`,
    });
  } catch (err: any) {
    results.push({
      name: 'Low-Sample-Rate Smooth Curve Reconstruction Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 18. High-Sample-Rate (1 GSa/s) Override, ps Unit, Continuous Resample & 10ns/div Timebase Test
  try {
    // a) Forced 1 GSa/s on index-only CSV (with UTF-8 BOM & unit-suffixed values)
    const highSpeedCsv = '\uFEFFIndex,RF_Out\n0,1.25V\n1,2.50V\n2,1.25V\n3,-1.25V\n4,-2.50V';
    const prev1G = previewCsv(highSpeedCsv);
    const parsed1G = parseFullCsv(highSpeedCsv, {
      delimiter: prev1G.delimiter,
      hasHeader: prev1G.hasHeader,
      skipLines: prev1G.skipLines,
      timeColIndex: -1,
      timeUnit: prev1G.timeUnit,
      sampleRateOverrideHz: 1e9,
      columnMappings: prev1G.columnMappings.map((m) =>
        m.index === 0 ? { ...m, role: 'ignore' as const } : m
      ),
      resample: true,
      colors: ['#facc15'],
    });
    const ch1G = parsed1G.channels[parsed1G.drawOrder[0]];
    const rateOk = ch1G.fs !== null && Math.abs(ch1G.fs - 1e9) < 1 && Math.abs((ch1G.t[4] ?? 0) - 4e-9) < 1e-15;
    const unitValOk = Math.abs(ch1G.v[1] - 2.5) < 1e-5;

    // b) Uneven / jittered ps CSV with Load + Resample -> must have ZERO NaN holes (continuous)
    const psCsv = 'Time (ps),CH1\n0,0\n100,1\n1100,2\n1200,3';
    const prevPs = previewCsv(psCsv);
    const parsedPs = parseFullCsv(psCsv, {
      delimiter: prevPs.delimiter,
      hasHeader: prevPs.hasHeader,
      skipLines: prevPs.skipLines,
      timeColIndex: prevPs.timeColIndex,
      timeUnit: prevPs.timeUnit,
      columnMappings: prevPs.columnMappings,
      resample: true,
      colors: ['#22d3ee'],
    });
    const chPs = parsedPs.channels[parsedPs.drawOrder[0]];
    const noNanHoles = chPs.v.length > 0 && Array.from(chPs.v).every((val) => !isNaN(val) && isFinite(val));

    // c) 1-2-5 Timebase stepping down into 10 ns/div -> 20 ns/div
    const tbTab: TabState = {
      id: 'tb_1g',
      fileName: '1g.csv',
      channels: { [ch1G.id]: ch1G },
      drawOrder: [ch1G.id],
      view: { startIndex: 0, endIndex: ch1G.v.length },
      cursors: { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null },
      annotations: [],
      annotationMode: false,
      annotationsVisible: true,
      isOverlap: true,
      plotMode: 'time',
      fftOptions: { range: 'entire', window: 'hann', scale: 'magnitude', zeroPadding: 1, removeDC: false },
      motorConfig: { rpm: null, polePairs: null, enabled: false },
      triggerConfig: { enabled: false, channelId: ch1G.id, type: 'rising', level: 0, positionPercent: 50 },
      measurementGate: 'view',
      separateView: false,
    };
    const nextView = stepTimebase125(tbTab, 1);
    const nextSpanT = (nextView.endIndex - nextView.startIndex) * (ch1G.dt || 1e-9);
    const nsStepOk = prevPs.timeUnit === 'ps' && nextSpanT >= 1e-9;

    const passed = rateOk && unitValOk && noNanHoles && nsStepOk;
    results.push({
      name: '1 GSa/s Sample Rate, ps Unit & Continuous Resample Test',
      passed,
      message: `fs=${ch1G.fs?.toExponential(1)}, unitStrip=${ch1G.v[1]}V, continuousResamplePts=${chPs.v.length} (NaNs=0), psDetected=${prevPs.timeUnit === 'ps'}`,
    });
  } catch (err: any) {
    results.push({
      name: '1 GSa/s Sample Rate, ps Unit & Continuous Resample Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 19. PSIM Variable-Step Bloat Guard & High-Speed Bounded FFT Test
  try {
    // Simulate PSIM variable-step file: dense 12ns sub-steps + 1us main steps over 2ms
    const lines = ['Time,Ia'];
    let curT = 0;
    for (let k = 0; k < 2000; k++) {
      // 70% fine 12ns switching steps, 30% normal 1us steps
      const step = k % 10 < 7 ? 12e-9 : 1e-6;
      curT += step;
      lines.push(`${curT.toExponential(6)},${Math.sin(2 * Math.PI * 1000 * curT).toFixed(4)}`);
    }
    const psimCsv = lines.join('\n');
    const prevPsim = previewCsv(psimCsv);
    const parsedPsim = parseFullCsv(psimCsv, {
      delimiter: prevPsim.delimiter,
      hasHeader: prevPsim.hasHeader,
      skipLines: prevPsim.skipLines,
      timeColIndex: prevPsim.timeColIndex,
      timeUnit: prevPsim.timeUnit,
      columnMappings: prevPsim.columnMappings,
      resample: true,
      colors: ['#facc15'],
    });
    const chPsim = parsedPsim.channels[parsedPsim.drawOrder[0]];
    const notBloatedOk = chPsim.v.length <= 262144;
    const cleanMetaOk = chPsim.metadata.qualityStatus === 'uniform' && chPsim.metadata.gapCount === 0;

    // Test FFT on 300k samples + 8x zero-padding cap + fail-closed NaN rejection
    const bigN = 300000;
    const bigT = new Float64Array(bigN);
    const bigV = new Float32Array(bigN);
    const bigFs = 1e6;
    for (let i = 0; i < bigN; i++) {
      bigT[i] = i / bigFs;
      bigV[i] = Math.sin(2 * Math.PI * 5000 * bigT[i]);
    }

    const t0 = Date.now();
    const spec = computeFFT(
      bigT,
      bigV,
      bigFs,
      { range: 'entire', window: 'hann', scale: 'db', zeroPadding: 8, removeDC: true },
      'big_ch',
      'BigCh'
    );
    const elapsedMs = Date.now() - t0;

    // Verify fail-closed rejection when signal contains NaN (must not silently replace with 0)
    const nanV = new Float32Array(bigV);
    nanV[1234] = NaN;
    let nanRejected = false;
    try {
      computeFFT(
        bigT,
        nanV,
        bigFs,
        { range: 'entire', window: 'hann', scale: 'db', zeroPadding: 1, removeDC: true },
        'nan_ch',
        'NanCh'
      );
    } catch {
      nanRejected = true;
    }

    const fftValidOk = spec.fftSize <= 262144 && isFinite(spec.magnitudes[10]) && spec.peaks.length > 0 && nanRejected;
    const freqOk = Math.abs((spec.peaks[0]?.frequency ?? 0) - 5000) < 25;

    const passed = notBloatedOk && cleanMetaOk && fftValidOk && freqOk;
    results.push({
      name: 'Variable-Step Bloat Guard & Fast Bounded FFT Test',
      passed,
      message: `PSIM Resampled=${chPsim.v.length} pts (gaps=${chPsim.metadata.gapCount}); 300k FFT capped=${spec.fftSize} ran in ${elapsedMs}ms, peak=${spec.peaks[0]?.frequency?.toFixed(1)}Hz, NaN-failClosed=${nanRejected}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Variable-Step Bloat Guard & Fast Bounded FFT Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 20. Same-Unit Vertical Scale & Ground Baseline Unification (Driven by Largest Waveform)
  try {
    const n = 200;
    const t = new Float64Array(n);
    const v1 = new Float32Array(n); // CH1: 2 Vpp (±1V)
    const v2 = new Float32Array(n); // CH2: 20 Vpp (±10V) -> largest V channel
    const i3 = new Float32Array(n); // CH3: 10 App (±5A, different unit 'A')
    for (let i = 0; i < n; i++) {
      t[i] = i * 1e-4;
      const ph = (2 * Math.PI * i) / 50;
      v1[i] = 1.0 * Math.sin(ph);
      v2[i] = 10.0 * Math.sin(ph);
      i3[i] = 5.0 * Math.cos(ph);
    }

    const mkMeta = (count: number, fsVal: number): WaveformChannel['metadata'] => ({
      originalSampleCount: count,
      originalTimeStart: 0,
      originalTimeEnd: (count - 1) / fsVal,
      isUniformSampling: true,
      nominalDt: 1 / fsVal,
      medianDt: 1 / fsVal,
      meanDt: 1 / fsVal,
      minDt: 1 / fsVal,
      maxDt: 1 / fsVal,
      jitterRms: 0,
      jitterMax: 0,
      droppedSamples: 0,
      invalidSamples: 0,
      sampleRate: fsVal,
      qualityStatus: 'uniform',
      gapCount: 0,
      gapIndices: [],
    });

    const mkCh = (id: string, name: string, unit: string, v: Float32Array, vpd: number, off: number): WaveformChannel => ({
      id,
      name,
      unit,
      color: '#22d3ee',
      t,
      v,
      visible: true,
      vMin: -4 * vpd,
      vMax: 4 * vpd,
      voltsPerDiv: vpd,
      vOffset: off,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      fs: 10000,
      dt: 1e-4,
      metadata: mkMeta(n, 10000),
    });

    const ch1 = mkCh('ch1', 'CH1', 'V', v1, 0.5, 1.2);
    const ch2 = mkCh('ch2', 'CH2', 'V', v2, 5, -0.5);
    const ch3 = mkCh('ch3', 'CH3', 'A', i3, 2, 0.7);

    const syncTab: TabState = {
      id: 'sync_test',
      fileName: 'sync.csv',
      channels: { ch1, ch2, ch3 },
      drawOrder: ['ch1', 'ch2', 'ch3'],
      activeChannelId: 'ch1',
      view: { startIndex: 0, endIndex: n },
      cursors: { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null },
      annotations: [],
      annotationMode: false,
      annotationsVisible: true,
      isOverlap: true,
      plotMode: 'time',
      fftOptions: { range: 'entire', window: 'hann', scale: 'magnitude', zeroPadding: 1, removeDC: false },
      motorConfig: { rpm: null, polePairs: null, enabled: false },
      triggerConfig: { enabled: false, channelId: 'ch1', type: 'rising', level: 0, positionPercent: 50 },
      measurementGate: 'view',
      separateView: false,
    };

    const res = syncSameUnitChannelsScale(syncTab, 'ch1');
    const sameVpdOk = ch1.voltsPerDiv !== undefined && ch1.voltsPerDiv === ch2.voltsPerDiv && ch1.voltsPerDiv >= 2.5;
    const sameOffOk = ch1.vOffset === ch2.vOffset && ch1.vOffset === 0;
    const otherUnitUntouched = ch3.voltsPerDiv === 2 && Math.abs((ch3.vOffset ?? 0) - 0.7) < 1e-6;
    const driverOk = res?.driverChannelName === 'CH2' && res.syncedCount === 2;

    const passed = sameVpdOk && sameOffOk && otherUnitUntouched && driverOk;
    results.push({
      name: 'Same-Unit Vertical Scale & Baseline Unification Test',
      passed,
      message: `driver=${res?.driverChannelName}, unified=${ch1.voltsPerDiv}V/div offset=${ch1.vOffset}V, CH3(A)=${ch3.voltsPerDiv}A/div offset=${ch3.vOffset}A`,
    });
  } catch (err: any) {
    results.push({
      name: 'Same-Unit Vertical Scale & Baseline Unification Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 21. Park dq0, Two-Channel Phase Diff, RPM Speed Estimator & Power Integral
  try {
    const fs = 20000;
    const n = 2000; // 0.1s -> 5 cycles at 50 Hz
    const f0 = 50;
    const t = new Float64Array(n);
    const ua = new Float32Array(n);
    const ub = new Float32Array(n);
    const uc = new Float32Array(n);
    const ia = new Float32Array(n);
    const ib = new Float32Array(n);
    const ic = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      t[i] = i / fs;
      const w = 2 * Math.PI * f0 * t[i];
      ua[i] = 100 * Math.cos(w);
      ub[i] = 100 * Math.cos(w - (2 * Math.PI) / 3);
      uc[i] = 100 * Math.cos(w + (2 * Math.PI) / 3);
      ia[i] = 10 * Math.cos(w);
      ib[i] = 10 * Math.cos(w - (2 * Math.PI) / 3);
      ic[i] = 10 * Math.cos(w + (2 * Math.PI) / 3);
    }

    const clarke = computeClarke(ua, ub, uc);
    const theta = estimateElectricalAngleFromAlphaBeta(clarke.alpha, clarke.beta);
    const park = computePark(clarke.alpha, clarke.beta, theta);
    const mid = Math.floor(n / 2);
    const parkOk = Math.abs(park.d[mid] - 100) < 0.5 && Math.abs(park.q[mid]) < 0.5;

    const pArr = computeInstantaneousPower(ua, ub, uc, ia, ib, ic);
    const pSum = computePowerSummary(t, pArr);
    // Balanced 3-ph unity PF: P(t) = (3/2)*100*10 = 1500 W constant -> Energy over 0.1s ≈ 150 J
    const powerOk = Math.abs(pSum.avgPowerW - 1500) < 5 && Math.abs(pSum.energyJ - 150) < 1;

    // 2 pole pairs at 50 Hz electrical -> 1500 RPM
    const spd = estimateSpeedFromSignal(t, ua, 2);
    const rpmOk = spd.rpm !== null && Math.abs(spd.rpm - 1500) < 10;

    // Phase diff between Ua and Ub should be -120° (Ub lags Ua by 120°) or 240°
    const mkSimpleCh = (id: string, v: Float32Array): WaveformChannel => ({
      id,
      name: id,
      unit: 'V',
      color: '#fff',
      t,
      v,
      visible: true,
      vMin: -120,
      vMax: 120,
      voltsPerDiv: 30,
      vOffset: 0,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      fs,
      dt: 1 / fs,
      metadata: {
        originalSampleCount: n,
        originalTimeStart: 0,
        originalTimeEnd: (n - 1) / fs,
        isUniformSampling: true,
        nominalDt: 1 / fs,
        medianDt: 1 / fs,
        meanDt: 1 / fs,
        minDt: 1 / fs,
        maxDt: 1 / fs,
        jitterRms: 0,
        jitterMax: 0,
        droppedSamples: 0,
        invalidSamples: 0,
        sampleRate: fs,
        qualityStatus: 'uniform',
        gapCount: 0,
        gapIndices: [],
      },
    });
    const phaseRes = computeTwoChannelPhaseDiff(mkSimpleCh('ua', ua), mkSimpleCh('ub', ub));
    const phaseOk = phaseRes.phaseDeg !== null && Math.abs(Math.abs(phaseRes.phaseDeg) - 120) < 2;

    const passed = parkOk && powerOk && rpmOk && phaseOk;
    results.push({
      name: 'Park dq0, 3-Phase Power, RPM Speed & Phase Diff Test',
      passed,
      message: `Id=${park.d[mid].toFixed(2)} Iq=${park.q[mid].toFixed(2)}, Pavg=${pSum.avgPowerW.toFixed(1)}W, RPM=${spd.rpm?.toFixed(1)}, dPhi=${phaseRes.phaseDeg?.toFixed(2)}deg`,
    });
  } catch (err: any) {
    results.push({
      name: 'Park dq0, 3-Phase Power, RPM Speed & Phase Diff Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 22. Anomaly Scanner & Golden Reference Tolerance Band Test
  try {
    const n = 500;
    const t = new Float64Array(n);
    const refV = new Float32Array(n);
    const testV = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i * 1e-4;
      const base = Math.sin((2 * Math.PI * i) / 50);
      refV[i] = base;
      testV[i] = base;
    }
    // Inject overshoot spike & undershoot sag
    testV[100] = 3.5;
    testV[250] = -3.2;

    const chTest: WaveformChannel = {
      id: 'anom_ch',
      name: 'Vout',
      unit: 'V',
      color: '#ef4444',
      t,
      v: testV,
      refV,
      visible: true,
      vMin: -4,
      vMax: 4,
      voltsPerDiv: 1,
      vOffset: 0,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      fs: 10000,
      dt: 1e-4,
      metadata: {
        originalSampleCount: n,
        originalTimeStart: 0,
        originalTimeEnd: (n - 1) * 1e-4,
        isUniformSampling: true,
        nominalDt: 1e-4,
        medianDt: 1e-4,
        meanDt: 1e-4,
        minDt: 1e-4,
        maxDt: 1e-4,
        jitterRms: 0,
        jitterMax: 0,
        droppedSamples: 0,
        invalidSamples: 0,
        sampleRate: 10000,
        qualityStatus: 'uniform',
        gapCount: 0,
        gapIndices: [],
      },
    };

    const anomalies = scanChannelAnomalies(chTest, {
      highThreshold: 2.0,
      lowThreshold: -2.0,
      minDvDt: 10000,
    });
    const overFound = anomalies.some((a) => a.kind === 'over' && Math.abs(a.value - 3.5) < 0.01);
    const underFound = anomalies.some((a) => a.kind === 'under' && Math.abs(a.value + 3.2) < 0.01);
    const dvdtFound = anomalies.some((a) => a.kind === 'dvdt');

    const failEval = evaluateGoldenTolerance(chTest, {
      enabled: true,
      channelId: chTest.id,
      mode: 'absolute',
      tolerance: 0.25,
      refV,
      refLabel: 'Golden',
    });
    const chClean: WaveformChannel = { ...chTest, v: new Float32Array(refV) };
    const passEval = evaluateGoldenTolerance(chClean, {
      enabled: true,
      channelId: chClean.id,
      mode: 'percent',
      tolerance: 5,
      refV,
      refLabel: 'Golden',
    });

    const passed = overFound && underFound && dvdtFound && !failEval.pass && failEval.violationCount === 2 && passEval.pass;
    results.push({
      name: 'Anomaly Scanner & Golden Tolerance Band Test',
      passed,
      message: `anomalies=${anomalies.length} (over=${overFound}, under=${underFound}, dvdt=${dvdtFound}); GoldenFailViolations=${failEval.violationCount}, CleanPass=${passEval.pass}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Anomaly Scanner & Golden Tolerance Band Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 23. XY Lissajous Circularity & Quadrature Phase Test
  try {
    const n = 1000;
    const t = new Float64Array(n);
    const vx = new Float32Array(n);
    const vy = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i * 1e-4;
      const th = (2 * Math.PI * i) / 100;
      vx[i] = 5 * Math.cos(th);
      vy[i] = 5 * Math.sin(th);
    }
    const mkCh = (id: string, v: Float32Array): WaveformChannel => ({
      id,
      name: id,
      unit: 'V',
      color: '#22d3ee',
      t,
      v,
      visible: true,
      vMin: -8,
      vMax: 8,
      voltsPerDiv: 2,
      vOffset: 0,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      fs: 10000,
      dt: 1e-4,
      metadata: {
        originalSampleCount: n,
        originalTimeStart: 0,
        originalTimeEnd: (n - 1) * 1e-4,
        isUniformSampling: true,
        nominalDt: 1e-4,
        medianDt: 1e-4,
        meanDt: 1e-4,
        minDt: 1e-4,
        maxDt: 1e-4,
        jitterRms: 0,
        jitterMax: 0,
        droppedSamples: 0,
        invalidSamples: 0,
        sampleRate: 10000,
        qualityStatus: 'uniform',
        gapCount: 0,
        gapIndices: [],
      },
    });
    const xy = computeXYMetrics(mkCh('x', vx), mkCh('y', vy), 0, n);
    const circOk = xy.circularityPct !== null && Math.abs(xy.circularityPct - 100) < 0.5;
    const phaseOk = xy.lissajousPhaseDeg !== null && Math.abs(xy.lissajousPhaseDeg - 90) < 2;

    const passed = circOk && phaseOk;
    results.push({
      name: 'XY Lissajous Circularity & Phase Test',
      passed,
      message: `circularity=${xy.circularityPct?.toFixed(2)}%, lissajousPhase=${xy.lissajousPhaseDeg?.toFixed(2)}deg`,
    });
  } catch (err: any) {
    results.push({
      name: 'XY Lissajous Circularity & Phase Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 24. Cross-Rate Waveform Compare, Auto-Edge Alignment & RMSE/Correlation Test
  try {
    const fsA = 20000;
    const nA = 1000;
    const tA = new Float64Array(nA);
    const vA = new Float32Array(nA);
    for (let i = 0; i < nA; i++) {
      tA[i] = i / fsA;
      vA[i] = 5 * Math.sin(2 * Math.PI * 100 * tA[i]);
    }

    // Reference sampled at different rate (10 kS/s) AND delayed by 2.0 ms + +1.5V DC offset
    const fsB = 10000;
    const nB = 600;
    const tB = new Float64Array(nB);
    const vB = new Float32Array(nB);
    const delaySec = 0.002;
    for (let i = 0; i < nB; i++) {
      tB[i] = i / fsB;
      vB[i] = 1.5 + 5 * Math.sin(2 * Math.PI * 100 * (tB[i] + delaySec));
    }

    const mkCmpCh = (id: string, t: Float64Array, v: Float32Array, fs: number): WaveformChannel => ({
      id,
      name: id,
      unit: 'V',
      color: '#22d3ee',
      t,
      v,
      visible: true,
      vMin: -10,
      vMax: 10,
      voltsPerDiv: 2.5,
      vOffset: 0,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      fs,
      dt: 1 / fs,
      metadata: {
        originalSampleCount: v.length,
        originalTimeStart: 0,
        originalTimeEnd: (v.length - 1) / fs,
        isUniformSampling: true,
        nominalDt: 1 / fs,
        medianDt: 1 / fs,
        meanDt: 1 / fs,
        minDt: 1 / fs,
        maxDt: 1 / fs,
        jitterRms: 0,
        jitterMax: 0,
        droppedSamples: 0,
        invalidSamples: 0,
        sampleRate: fs,
        qualityStatus: 'uniform',
        gapCount: 0,
        gapIndices: [],
      },
    });

    const chA = mkCmpCh('A', tA, vA, fsA);
    const chB = mkCmpCh('B', tB, vB, fsB);
    const shift = computeAutoTimeAlignShift(chA, chB, 'rising-edge');
    const aligned = alignAndInterpolateReference(chA, chB, shift, true);
    const m = computeWaveformCompareMetrics(chA, aligned.alignedRefV, true);

    const shiftOk = Math.abs(shift - delaySec) < 2e-4;
    const rmseOk = m.rmse !== null && m.rmse < 0.05;
    const corrOk = m.correlation !== null && m.correlation > 0.999;

    // Multi-file group palette uniqueness check
    const c0 = getCompareGroupTraceColor('emerald', 0, 'family');
    const c1 = getCompareGroupTraceColor('emerald', 1, 'family');
    const c2 = getCompareGroupTraceColor('emerald', 2, 'family');
    const d0 = getCompareGroupTraceColor('amber', 0, 'distinct');
    const groupPaletteOk = COMPARE_GROUP_THEMES.length >= 6 && c0 !== c1 && c1 !== c2 && /^#[0-9a-f]{6}$/i.test(d0);

    const passed = shiftOk && rmseOk && corrOk && groupPaletteOk;
    results.push({
      name: 'Cross-Rate Waveform Compare & Group Palette Test',
      passed,
      message: `shift=${(shift * 1000).toFixed(3)}ms (expected 2.000ms), RMSE=${m.rmse?.toFixed(4)}V, r=${m.correlation?.toFixed(5)}, themes=${COMPARE_GROUP_THEMES.length}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Cross-Rate Waveform Compare & Auto-Alignment Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 25. File Fingerprint Deduplication & Cross-Scale (ms vs s) + t0 Alignment Test
  try {
    const fpA1 = computeTextFingerprint('wave_test.csv', 't,v\n0,1.0\n0.001,2.0\n');
    const fpA2 = computeTextFingerprint('wave_test.csv', 't,v\n0,1.0\n0.001,2.0\n');
    const fpDiffContent = computeTextFingerprint('wave_test.csv', 't,v\n0,1.0\n0.001,2.1\n');
    const fpDiffName = computeTextFingerprint('wave_test_copy.csv', 't,v\n0,1.0\n0.001,2.0\n');
    const fpOk = fpA1 === fpA2 && fpA1 !== fpDiffContent && fpA1 !== fpDiffName;

    // Target: 0 .. 20 ms (dt = 0.05 ms -> 401 pts), 100 Hz sine
    const nT = 401;
    const tT = new Float64Array(nT);
    const vT = new Float32Array(nT);
    for (let i = 0; i < nT; i++) {
      tT[i] = i * 5e-5; // 0..0.02s (20ms)
      vT[i] = 3.3 * Math.sin(2 * Math.PI * 100 * tT[i]);
    }

    // Ref: logged in seconds-unit mistake (0..20s instead of 0..20ms) AND shifted to t0 = 100s
    const nR = 401;
    const tR = new Float64Array(nR);
    const vR = new Float32Array(nR);
    for (let i = 0; i < nR; i++) {
      const localMsSec = i * 0.05; // 1000x larger step
      tR[i] = 100 + localMsSec;
      vR[i] = 3.3 * Math.sin(2 * Math.PI * 100 * (localMsSec * 0.001));
    }

    const mkCh = (id: string, t: Float64Array, v: Float32Array): WaveformChannel => ({
      id,
      name: id,
      unit: 'V',
      color: '#22d3ee',
      t,
      v,
      visible: true,
      vMin: -5,
      vMax: 5,
      voltsPerDiv: 1,
      vOffset: 0,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      fs: 1 / Math.abs(t[1] - t[0]),
      dt: Math.abs(t[1] - t[0]),
      metadata: {
        originalSampleCount: t.length,
        originalTimeStart: t[0],
        originalTimeEnd: t[t.length - 1],
        isUniformSampling: true,
        nominalDt: Math.abs(t[1] - t[0]),
        medianDt: Math.abs(t[1] - t[0]),
        meanDt: Math.abs(t[1] - t[0]),
        minDt: Math.abs(t[1] - t[0]),
        maxDt: Math.abs(t[1] - t[0]),
        jitterRms: 0,
        jitterMax: 0,
        droppedSamples: 0,
        invalidSamples: 0,
        sampleRate: 1 / Math.abs(t[1] - t[0]),
        qualityStatus: 'uniform',
        gapCount: 0,
        gapIndices: [],
      },
    });

    const chT = mkCh('TargetMs', tT, vT);
    const chR = mkCh('RefSecShifted', tR, vR);
    const rec = detectRecommendedTimeScale(chT, chR);
    const shiftStart = computeAutoTimeAlignShift(chT, chR, 'start', rec.timeScale);
    const aligned = alignAndInterpolateReference(chT, chR, shiftStart, false, rec.timeScale);
    const m = computeWaveformCompareMetrics(chT, aligned.alignedRefV, false);

    const scaleOk = rec.isLargeMismatch && Math.abs(rec.timeScale - 0.001) < 1e-9;
    const shiftOk = Math.abs(shiftStart - (-100)) < 1e-9;
    const alignOk = aligned.overlapCount === nT && m.rmse !== null && m.rmse < 1e-4 && m.correlation !== null && m.correlation > 0.9999;

    results.push({
      name: 'Compare Deduplication & Cross-Scale (ms vs s) + t0 Alignment Test',
      passed: fpOk && scaleOk && shiftOk && alignOk,
      message: `fpOk=${fpOk}, scale=${rec.timeScale}, shift=${shiftStart}s, overlap=${aligned.overlapCount}/${nT}, RMSE=${m.rmse?.toExponential(2)}, r=${m.correlation?.toFixed(5)}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Compare Deduplication & Cross-Scale (ms vs s) + t0 Alignment Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 26. BLDC Diagnostics Suite Test (3-Ph Balance, 6-Step Hall, PWM Dead-Time, 6x Ripple, Derived Traces)
  try {
    const mkBldcCh = (id: string, name: string, unit: string, t: Float64Array, v: Float32Array): WaveformChannel => ({
      id,
      name,
      unit,
      color: '#22d3ee',
      t,
      v,
      visible: true,
      vMin: -30,
      vMax: 30,
      voltsPerDiv: 10,
      vOffset: 0,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      fs: 1 / Math.abs(t[1] - t[0]),
      dt: Math.abs(t[1] - t[0]),
      metadata: {
        originalSampleCount: t.length,
        originalTimeStart: t[0],
        originalTimeEnd: t[t.length - 1],
        isUniformSampling: true,
        nominalDt: Math.abs(t[1] - t[0]),
        medianDt: Math.abs(t[1] - t[0]),
        meanDt: Math.abs(t[1] - t[0]),
        minDt: Math.abs(t[1] - t[0]),
        maxDt: Math.abs(t[1] - t[0]),
        jitterRms: 0,
        jitterMax: 0,
        droppedSamples: 0,
        invalidSamples: 0,
        sampleRate: 1 / Math.abs(t[1] - t[0]),
        qualityStatus: 'uniform',
        gapCount: 0,
        gapIndices: [],
      },
    });

    // 1) 3-Phase Balance & Derived Traces (200 Hz, slightly higher Vpp on Phase U to test unbalance)
    const fs1 = 50000;
    const n1 = 2500; // 50 ms = 10 cycles
    const t1 = new Float64Array(n1);
    const u1 = new Float32Array(n1);
    const v1 = new Float32Array(n1);
    const w1 = new Float32Array(n1);
    const iBus = new Float32Array(n1);
    for (let i = 0; i < n1; i++) {
      t1[i] = i / fs1;
      const th = 2 * Math.PI * 200 * t1[i];
      u1[i] = 24 * Math.sin(th);
      v1[i] = 24 * Math.sin(th - (2 * Math.PI) / 3);
      w1[i] = 24 * Math.sin(th + (2 * Math.PI) / 3);
      // Bus current with 10 A DC + 1.5 A 6x commutation ripple (1200 Hz)
      iBus[i] = 10 + 1.5 * Math.sin(6 * th);
    }
    const chU = mkBldcCh('u', 'Ua', 'V', t1, u1);
    const chV = mkBldcCh('v', 'Ub', 'V', t1, v1);
    const chW = mkBldcCh('w', 'Uc', 'V', t1, w1);
    const chI = mkBldcCh('ib', 'Ibus', 'A', t1, iBus);

    const bal = analyzeThreePhaseBalance(chU, chV, chW);
    const derived = computeBldcDerivedTraces(chU, chV, chW);
    const balOk = bal.vppUnbalancePct < 0.5 && bal.zeroSeqRms < 1e-3 && bal.maxPhaseErrorDeg !== null && bal.maxPhaseErrorDeg < 1.0;
    const derivedOk = Math.abs(derived.uuv[0] - (u1[0] - v1[0])) < 1e-4 && derived.svmMag[0] > 20;

    // 2) 6-Step Hall Commutation: 100 Hz electrical, 4 pole pairs => 1500 RPM, CW sequence 5->1->3->2->6->4
    const fsH = 60000;
    const nH = 3000; // 50 ms = 5 electrical cycles
    const tH = new Float64Array(nH);
    const hA = new Float32Array(nH);
    const hB = new Float32Array(nH);
    const hC = new Float32Array(nH);
    const ring = [5, 1, 3, 2, 6, 4];
    for (let i = 0; i < nH; i++) {
      tH[i] = i / fsH;
      const deg = ((tH[i] * 100 * 360) % 360 + 360) % 360;
      const sector = Math.min(5, Math.floor(deg / 60));
      const code = ring[sector];
      hA[i] = (code & 4) ? 5 : 0;
      hB[i] = (code & 2) ? 5 : 0;
      hC[i] = (code & 1) ? 5 : 0;
    }
    const hallRes = analyzeBldcHallCommutation(
      mkBldcCh('ha', 'HallA', 'V', tH, hA),
      mkBldcCh('hb', 'HallB', 'V', tH, hB),
      mkBldcCh('hc', 'HallC', 'V', tH, hC),
      4
    );
    const hallOk =
      hallRes.direction === 'CW (Fwd)' &&
      hallRes.illegalStateCount === 0 &&
      hallRes.sequenceJumpCount === 0 &&
      hallRes.avgRpm !== null &&
      Math.abs(hallRes.avgRpm - 1500) < 15 &&
      hallRes.maxSectorErrorDeg !== null &&
      hallRes.maxSectorErrorDeg < 2;

    // 3) Complementary PWM Switching + 500 ns Dead-Time (20 kHz, 10 MS/s)
    const fsP = 10_000_000; // 100 ns sample step
    const nP = 2000; // 200 us = 4 PWM periods of 50 us
    const tP = new Float64Array(nP);
    const pwmH = new Float32Array(nP);
    const pwmL = new Float32Array(nP);
    for (let i = 0; i < nP; i++) {
      tP[i] = i / fsP;
      const phaseUs = (tP[i] * 1e6) % 50; // 0..50 us
      // High ON [0.5 .. 24.5], Low ON [25.0 .. 50.0) => 500 ns dead-time around 24.5..25.0 and 0..0.5
      pwmH[i] = phaseUs >= 0.5 && phaseUs < 24.5 ? 12 : 0;
      pwmL[i] = phaseUs >= 25.0 ? 12 : 0;
    }
    const pwmRes = analyzePwmSwitchingAndDeadTime(
      mkBldcCh('ph', 'PWM_H', 'V', tP, pwmH),
      mkBldcCh('pl', 'PWM_L', 'V', tP, pwmL)
    );
    const pwmOk =
      pwmRes.pwmFreqHz !== null &&
      Math.abs(pwmRes.pwmFreqHz - 20000) < 500 &&
      pwmRes.deadTimeAvgSec !== null &&
      Math.abs(pwmRes.deadTimeAvgSec - 500e-9) < 120e-9 &&
      pwmRes.shootThroughCount === 0;

    // 4) Torque / Bus Current 6x Commutation Harmonic
    const ripRes = analyzeTorqueAndCurrentRipple(chI, 200);
    const ripOk =
      Math.abs(ripRes.mean - 10) < 0.1 &&
      ripRes.harm6xAmp !== null &&
      Math.abs(ripRes.harm6xAmp - 1.5) < 0.2;

    const passed = balOk && derivedOk && hallOk && pwmOk && ripOk;
    results.push({
      name: 'BLDC Motor & Inverter Diagnostics Suite Test',
      passed,
      message: `balOk=${balOk}, hallRPM=${hallRes.avgRpm?.toFixed(1)} (${hallRes.direction}), deadTime=${pwmRes.deadTimeAvgSec ? (pwmRes.deadTimeAvgSec * 1e9).toFixed(0) : '--'}ns, 6xHarm=${ripRes.harm6xAmp?.toFixed(2)}A`,
    });
  } catch (err: any) {
    results.push({
      name: 'BLDC Motor & Inverter Diagnostics Suite Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 22. LTspice .raw (ASCII + Binary), Stepped .txt Import & Computed Trace Identification Test
  try {
    const palette = THEME_PRESETS.obsidian.rawPalette;
    // 22a) ASCII .raw
    const asciiRaw = [
      'Title: * Buck_Converter.asc',
      'Date: Fri Nov 21 08:00:00 2026',
      'Plotname: Transient Analysis',
      'Flags: real forward',
      'No. Variables: 3',
      'No. Points: 4',
      'Variables:',
      '\t0\ttime\ttime',
      '\t1\tV(out)\tvoltage',
      '\t2\tI(L1)\tdevice_current',
      'Values:',
      '0\t0.000000e+00',
      '\t5.000000e+00',
      '\t1.000000e+00',
      '1\t1.000000e-06',
      '\t5.100000e+00',
      '\t1.200000e+00',
      '2\t2.000000e-06',
      '\t5.200000e+00',
      '\t1.400000e+00',
      '3\t3.000000e-06',
      '\t5.300000e+00',
      '\t1.600000e+00',
      '',
    ].join('\n');
    const asciiBuf = new TextEncoder().encode(asciiRaw).buffer;
    const parsedAscii = parseLtspiceRawBuffer(asciiBuf, palette);
    const vOutCh = parsedAscii.channels[parsedAscii.drawOrder[0]];
    const iL1Ch = parsedAscii.channels[parsedAscii.drawOrder[1]];
    const asciiOk =
      parsedAscii.drawOrder.length === 2 &&
      vOutCh.name === 'V(out)' &&
      vOutCh.unit === 'V' &&
      iL1Ch.name === 'I(L1)' &&
      iL1Ch.unit === 'A' &&
      Math.abs(vOutCh.v[3] - 5.3) < 1e-4 &&
      Math.abs(iL1Ch.v[2] - 1.4) < 1e-4;

    // 22b) Binary .raw (float64 time + float32 vars)
    const binHeader = [
      'Title: * Binary_Test.asc',
      'Plotname: Transient Analysis',
      'Flags: real forward',
      'No. Variables: 2',
      'No. Points: 3',
      'Variables:',
      '\t0\ttime\ttime',
      '\t1\tV(sw)\tvoltage',
      'Binary:',
      '',
    ].join('\n');
    const hdrBytes = new TextEncoder().encode(binHeader);
    const stride = 8 + 4; // float64 time + float32 V(sw)
    const binBuf = new ArrayBuffer(hdrBytes.length + 3 * stride);
    new Uint8Array(binBuf).set(hdrBytes, 0);
    const dv = new DataView(binBuf, hdrBytes.length);
    for (let p = 0; p < 3; p++) {
      dv.setFloat64(p * stride, p * 1e-6, true);
      dv.setFloat32(p * stride + 8, (p + 1) * 12, true);
    }
    const parsedBin = parseLtspiceRawBuffer(binBuf, palette);
    const swCh = parsedBin.channels[parsedBin.drawOrder[0]];
    const binOk =
      parsedBin.drawOrder.length === 1 &&
      swCh.name === 'V(sw)' &&
      Math.abs(swCh.v[0] - 12) < 1e-3 &&
      Math.abs(swCh.v[2] - 36) < 1e-3;

    // 22c) Stepped .txt export
    const steppedTxt = [
      'time\tV(out)\tI(L1)',
      'Step Information: Rload=10 (Run: 1/2)',
      '0.000e+00\t5.0\t0.5',
      '1.000e-06\t5.0\t0.5',
      '2.000e-06\t5.0\t0.5',
      'Step Information: Rload=5 (Run: 2/2)',
      '0.000e+00\t4.8\t0.96',
      '1.000e-06\t4.8\t0.96',
      '2.000e-06\t4.8\t0.96',
    ].join('\n');
    const detectedTxt = isLtspiceExportText(steppedTxt);
    const parsedTxt = parseLtspiceText(steppedTxt, palette);
    const txtOk =
      detectedTxt &&
      parsedTxt.stepCount === 2 &&
      parsedTxt.drawOrder.length === 4 &&
      parsedTxt.channels[parsedTxt.drawOrder[0]].ltspiceStepLabel === 'Rload=10';

    // 22d) Derived math channel expression using LTspice trace names
    const mathPower = evaluateMathExpression('V(out) * I(L1)', parsedAscii.channels, parsedAscii.drawOrder, 'math_pwr', 'P(L1)');
    const mathOk =
      mathPower.channelKind === 'computed' &&
      mathPower.derivedBadge === 'fx' &&
      Math.abs(mathPower.v[3] - 5.3 * 1.6) < 1e-2;

    results.push({
      name: 'LTspice (.raw Binary/ASCII, Stepped .txt & Math V*I) Test',
      passed: asciiOk && binOk && txtOk && mathOk,
      message: `asciiOk=${asciiOk}, binOk=${binOk}, steppedTxt=${parsedTxt.stepCount} runs/${parsedTxt.drawOrder.length} ch, mathBadge=${mathPower.derivedBadge}`,
    });
  } catch (err: any) {
    results.push({
      name: 'LTspice (.raw Binary/ASCII, Stepped .txt & Math V*I) Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 23. Multi-Theme Preset & Surface Luminance Integrity Test
  try {
    const ids: Array<keyof typeof THEME_PRESETS> = ['obsidian', 'midnight', 'daylight'];
    const allValid = ids.every((id) => {
      const p = THEME_PRESETS[id];
      return (
        p &&
        p.rawPalette.length >= 8 &&
        p.computedPalette.length >= 6 &&
        Boolean(p.cssVars['--bg-chassis']) &&
        Boolean(p.cssVars['--bg-panel']) &&
        Boolean(p.cssVars['--bg-elevated']) &&
        Boolean(p.cssVars['--canvas-stage']) &&
        p.cssVars['--bg-chassis'] !== p.cssVars['--bg-panel'] &&
        p.cssVars['--bg-panel'] !== p.cssVars['--bg-elevated'] &&
        p.canvas.bg !== p.cssVars['--bg-panel']
      );
    });
    const lightFlagOk = !THEME_PRESETS.obsidian.isLight && !THEME_PRESETS.midnight.isLight && THEME_PRESETS.daylight.isLight;
    results.push({
      name: 'Three-Theme Calibration & Surface Contrast Test',
      passed: allValid && lightFlagOk,
      message: `themes=${ids.join('/')}, lightModeDaylight=${THEME_PRESETS.daylight.isLight}, rawCols=${THEME_PRESETS.daylight.rawPalette.length}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Three-Theme Calibration & Surface Contrast Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 29. formatEng Temperature SI-Prefix Exclusion Test
  try {
    const s1 = formatEng(0.5, '°C', 3);
    const s2 = formatEng(120, 'K', 2);
    const s3 = formatEng(-0.05, '°C', 2);
    const s4 = formatEng(0.005, 'V', 2);
    const passed = s1 === '0.500 °C' && s2 === '120.00 K' && s3 === '-0.05 °C' && s4 === '5.00 mV';
    results.push({
      name: 'formatEng Temperature SI-Prefix Exclusion Test',
      passed,
      message: `0.5°C="${s1}", 120K="${s2}", -0.05°C="${s3}", 5mV="${s4}"`,
    });
  } catch (err: any) {
    results.push({
      name: 'formatEng Temperature SI-Prefix Exclusion Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 30. Relaxed LASSO Thermal Deconvolution: Heating, Cooling & Unbiased <1% Rth Test
  try {
    const rTrue = [0.18, 0.42, 0.85];
    const tauTrue = [0.008, 0.12, 1.1];
    const rSumTrue = rTrue.reduce((a, b) => a + b, 0);
    const pStep = 50;
    const tAmb = 25;

    // 30a) Heating capture (0..5s, dt=0.5ms -> 10000 pts triggering Log-Binning)
    const nH = 10000;
    const dtH = 0.0005;
    const tH = new Float64Array(nH);
    const vH = new Float64Array(nH);
    for (let i = 0; i < nH; i++) {
      const ti = i * dtH;
      tH[i] = ti;
      let z = 0;
      for (let k = 0; k < 3; k++) z += rTrue[k] * (1 - Math.exp(-ti / tauTrue[k]));
      vH[i] = tAmb + pStep * z + 0.02 * Math.sin(i * 0.37);
    }
    const heatRes = deconvolveThermalImpedance(tH, vH, {
      mode: 'heating',
      powerW: pStep,
      autoT0: false,
      targetOrder: 3,
    });
    const heatRelErr = Math.abs(heatRes.totalRthFoster - rSumTrue) / rSumTrue;

    // 30b) Cooling capture (Tj starts at 97.5°C, cools toward 25°C, t_blank=0.15ms)
    const tjPeakTrue = tAmb + pStep * rSumTrue;
    const vC = new Float64Array(nH);
    for (let i = 0; i < nH; i++) {
      const ti = i * dtH;
      let z = 0;
      for (let k = 0; k < 3; k++) z += rTrue[k] * (1 - Math.exp(-ti / tauTrue[k]));
      vC[i] = tjPeakTrue - pStep * z;
    }
    const coolRes = deconvolveThermalImpedance(tH, vC, {
      mode: 'cooling',
      powerW: pStep,
      autoT0: false,
      tBlankSec: 0.00015,
      targetOrder: 3,
    });
    const coolRelErr = Math.abs(coolRes.totalRthFoster - rSumTrue) / rSumTrue;

    const passed =
      heatRes.usedLogBinning &&
      heatRes.mergedPoles.length <= 10 &&
      heatRes.rSquared > 0.999 &&
      heatRelErr < 0.01 &&
      coolRes.rSquared > 0.995 &&
      coolRelErr < 0.02 &&
      Math.abs(coolRes.tJ0C - tjPeakTrue) < 1.0;
    results.push({
      name: 'Relaxed LASSO Thermal Deconvolution (Heating & Cooling <1% Rth)',
      passed,
      message: `heatRth=${heatRes.totalRthFoster.toFixed(4)} (err=${(heatRelErr * 100).toFixed(2)}%, R2=${heatRes.rSquared.toFixed(5)}), coolRth=${coolRes.totalRthFoster.toFixed(4)} (Tj0=${coolRes.tJ0C.toFixed(2)}C)`,
    });
  } catch (err: any) {
    results.push({
      name: 'Relaxed LASSO Thermal Deconvolution (Heating & Cooling <1% Rth)',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 31. Coarse 1s Step Data, Auto-t0=10s, Dynamic tau_min & Monotone Smooth Fit Test
  try {
    const nC = 131; // 0..130s at 1s interval
    const tC = new Float64Array(nC);
    const vC = new Float64Array(nC);
    for (let i = 0; i < nC; i++) {
      tC[i] = i * 1.0;
      if (tC[i] < 10) {
        vC[i] = 25.0;
      } else {
        const rel = tC[i] - 10;
        const z = 0.35 * (1 - Math.exp(-rel / 4.0)) + 0.85 * (1 - Math.exp(-rel / 28.0));
        vC[i] = 25.0 + 40.0 * z;
      }
    }
    const res = deconvolveThermalImpedance(tC, vC, {
      mode: 'heating',
      powerW: 40,
      autoT0: true,
      targetOrder: 3,
    });
    let monotoneOk = true;
    for (let i = 1; i < res.smoothTemp.length; i++) {
      if (res.smoothTemp[i] + 1e-4 < res.smoothTemp[i - 1]) {
        monotoneOk = false;
        break;
      }
    }
    const polesAboveTauMin = res.reducedFoster.every((p) => p.tau >= res.tauMinSec * 0.99);
    const passed =
      !res.usedLogBinning &&
      Math.abs(res.t0Sec - 10.0) <= 1.0 &&
      res.tauMinSec >= 0.5 &&
      polesAboveTauMin &&
      monotoneOk &&
      res.rSquared > 0.995;
    results.push({
      name: 'Coarse 1s Capture, Auto-t0=10s, Dynamic tau_min & Monotone Smooth Fit Test',
      passed,
      message: `t0=${res.t0Sec.toFixed(1)}s, tauMin=${res.tauMinSec.toFixed(2)}s, monotone=${monotoneOk}, R2=${res.rSquared.toFixed(5)}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Coarse 1s Capture, Auto-t0=10s, Dynamic tau_min & Monotone Smooth Fit Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 32. Foster-to-Cauer Conservation & LTspice .subckt Grounding/Validation Test
  try {
    const fosterStages = [
      { r: 0.12, c: 0.008, tau: 0.00096, layerLabel: '芯片/焊料 (<10ms)' },
      { r: 0.28, c: 0.06, tau: 0.0168, layerLabel: '封装/基板 (10ms~1s)' },
      { r: 0.45, c: 0.4, tau: 0.18, layerLabel: '封装/基板 (10ms~1s)' },
      { r: 0.75, c: 2.2, tau: 1.65, layerLabel: 'PCB/散热器 (>1s)' },
    ];
    const conv = fosterToCauer(fosterStages);
    const cauerStages = conv.cauer;
    const relErr = conv.relErr;

    const netlist = cauerToSpice(cauerStages, 25);
    const validation = validateCauerSpiceNetlist(netlist, conv.totalRthCauer);

    // Transient Foster vs Cauer ZOH equivalence test
    const dtSim = 0.0005;
    const nSim = 400;
    const tSim = new Float64Array(nSim);
    for (let i = 0; i < nSim; i++) tSim[i] = i * dtSim;
    const pVec = new Float64Array(nSim).fill(40);
    const fSim = simulateFosterZoh(tSim, pVec, fosterStages, 25);
    const cSim = simulateCauerZoh(tSim, pVec, cauerStages, 25);
    let maxStepDiff = 0;
    for (let i = 0; i < nSim; i++) {
      maxStepDiff = Math.max(maxStepDiff, Math.abs(fSim[i] - cSim[i]));
    }
    const zohOk = maxStepDiff < 0.1;

    const passed = relErr < 1e-6 && validation.valid && zohOk;
    results.push({
      name: 'Foster-to-Cauer Conservation & LTspice .subckt Validation Test',
      passed,
      message: `relErr=${relErr.toExponential(2)}, spiceValid=${validation.valid}, ZOHmaxDiff=${maxStepDiff.toFixed(4)}°C`,
    });
  } catch (err: any) {
    results.push({
      name: 'Foster-to-Cauer Conservation & LTspice .subckt Validation Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 33. Loss Stripping (Deskew + Eoss), Closed-Loop Tj(t) & Dynamic SOA Audit Test
  try {
    // 33a) Switching burst with 20 ns probe skew on Ids
    const nL = 2000;
    const dtL = 2e-9; // 2 ns
    const tL = new Float64Array(nL);
    const vdsL = new Float32Array(nL);
    const idsL = new Float32Array(nL);
    const skewSec = 20e-9;
    const rampSec = 20e-9; // 10 samples per edge (>= 4-sample edge resolution guard)
    const evalRampFrac = (phase: number): number => {
      if (phase < 0.3e-6) return 0;
      if (phase < 0.3e-6 + rampSec) return (phase - 0.3e-6) / rampSec;
      if (phase < 0.8e-6) return 1;
      if (phase < 0.8e-6 + rampSec) return 1 - (phase - 0.8e-6) / rampSec;
      return 0;
    };
    for (let i = 0; i < nL; i++) {
      const ti = i * dtL;
      tL[i] = ti;
      const onFracV = evalRampFrac(ti % 1e-6);
      vdsL[i] = 48 - onFracV * (48 - 0.2);

      const tiSkewed = Math.max(0, ti - skewSec);
      const onFracI = evalRampFrac(tiSkewed % 1e-6);
      idsL[i] = onFracI * 20;
    }
    const mkSwCh = (id: string, unit: string, v: Float32Array): WaveformChannel => ({
      id,
      name: id,
      unit,
      color: '#22d3ee',
      t: tL,
      v,
      visible: true,
      vMin: -5,
      vMax: 60,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      fs: 1 / dtL,
      dt: dtL,
      metadata: analyzeSamplingQuality(tL),
    });
    const chVds = mkSwCh('vds', 'V', vdsL);
    const chIds = mkSwCh('ids', 'A', idsL);
    const stages = [
      { r: 0.2, c: 0.002, tauEst: 0.0004, layerLabel: '芯片/焊料 (<10ms)' },
      { r: 0.8, c: 0.05, tauEst: 0.04, layerLabel: '封装/基板 (10ms~1s)' },
    ];

    const lossUnaligned = computeLossWithDeskewAndEoss(chVds, chIds, stages, {
      deskewNs: 0,
      eossUj: 0,
      rdsOn25Mohm: 10,
      tempCoeffAlphaPerC: 0.0045,
      tAmbC: 25,
    });
    const lossAligned = computeLossWithDeskewAndEoss(chVds, chIds, stages, {
      deskewNs: -20,
      eossUj: 10,
      rdsOn25Mohm: 10,
      tempCoeffAlphaPerC: 0.0045,
      tAmbC: 25,
    });
    // Single turn-off edge window [0.75us .. 0.90us] verifies Eoss subtraction specifically
    const lossSingleTurnOff = computeLossWithDeskewAndEoss(chVds, chIds, stages, {
      deskewNs: -20,
      eossUj: 10,
      rdsOn25Mohm: 10,
      tempCoeffAlphaPerC: 0.0045,
      tAmbC: 25,
      tStart: 0.75e-6,
      tEnd: 0.90e-6,
    });
    const deskewReducedEnergy = lossAligned.energyDeskewedMj < lossUnaligned.energyRawMj;
    const eossStrippedOk =
      lossAligned.switchingEvents >= 6 &&
      lossSingleTurnOff.energyStrippedMj < lossSingleTurnOff.energyDeskewedMj;
    const tjRisesOk = lossAligned.tjMaxC >= 25.0;

    // 33b) Dynamic SOA pass vs fail with exact worstIndex
    const preset = cloneSoaPreset(SOA_PRESETS[0]); // 60V / 80A MOSFET
    const tS = new Float64Array(200);
    const vSafe = new Float32Array(200);
    const iSafe = new Float32Array(200);
    const vFail = new Float32Array(200);
    const iFail = new Float32Array(200);
    for (let i = 0; i < 200; i++) {
      tS[i] = i * 1e-5; // 10us step -> 2ms total
      vSafe[i] = 24;
      iSafe[i] = 15;
      vFail[i] = 24;
      iFail[i] = 15;
    }
    // Inject SOA breakdown pulse at index 88..92 (50V @ 160A for >10us)
    for (let k = 88; k <= 92; k++) {
      vFail[k] = 52;
      iFail[k] = 165;
    }
    const chVSafe = { ...chVds, t: tS, v: vSafe, dt: 1e-5, fs: 1e5, metadata: analyzeSamplingQuality(tS) };
    const chISafe = { ...chIds, t: tS, v: iSafe, dt: 1e-5, fs: 1e5, metadata: analyzeSamplingQuality(tS) };
    const chVFail = { ...chVSafe, v: vFail };
    const chIFail = { ...chISafe, v: iFail };

    const soaPass = evaluateDynamicSoa(chVSafe, chISafe, preset, { forcedPulseKey: '1ms' });
    const soaFail = evaluateDynamicSoa(chVFail, chIFail, preset, { forcedPulseKey: '1ms' });
    const soaOk =
      soaPass.pass &&
      !soaFail.pass &&
      soaFail.violationCount >= 5 &&
      soaFail.worstIndex !== null &&
      soaFail.worstIndex >= 88 &&
      soaFail.worstIndex <= 92;

    const passed = deskewReducedEnergy && eossStrippedOk && tjRisesOk && soaOk;
    results.push({
      name: 'Loss Stripping (Deskew + Eoss), Closed-Loop Tj(t) & Dynamic SOA Test',
      passed,
      message: `E_raw=${lossUnaligned.energyRawMj.toFixed(4)}mJ -> E_deskew=${lossAligned.energyDeskewedMj.toFixed(4)}mJ, TurnOff_strip=${lossSingleTurnOff.energyStrippedMj.toFixed(4)}mJ < ${lossSingleTurnOff.energyDeskewedMj.toFixed(4)}mJ, SOA_pass=${soaPass.pass}, SOA_failIdx=${soaFail.worstIndex}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Loss Stripping (Deskew + Eoss), Closed-Loop Tj(t) & Dynamic SOA Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 37. Custom SOA Device CRUD & Boundary Evaluation Test
  try {
    const base = cloneSoaPreset(SOA_PRESETS[0]);
    const extendedCurves = {
      DC: [
        { vds: 0.5, id: 25 },
        { vds: 10, id: 12 },
        { vds: 60, id: 3 },
        { vds: 125, id: 1.2 },
      ],
      '10ms': [
        { vds: 0.5, id: 35 },
        { vds: 10, id: 25 },
        { vds: 60, id: 6 },
        { vds: 125, id: 2.2 },
      ],
      '1ms': [
        { vds: 0.5, id: 40 },
        { vds: 10, id: 40 },
        { vds: 60, id: 12 },
        { vds: 125, id: 4 },
      ],
      '100us': [
        { vds: 0.5, id: 60 },
        { vds: 10, id: 60 },
        { vds: 60, id: 24 },
        { vds: 125, id: 10 },
      ],
      '10us': [
        { vds: 0.5, id: 80 },
        { vds: 10, id: 80 },
        { vds: 60, id: 40 },
        { vds: 125, id: 20 },
      ],
    };
    const added = addOrUpdateCustomSoaPreset(
      {
        ...base,
        id: 'custom_test_sic_120v',
        name: 'Custom SiC 120V/40A',
        vdsMaxRated: 120,
        curves: extendedCurves,
      },
      []
    );
    const updated = addOrUpdateCustomSoaPreset(
      {
        ...added.saved,
        name: 'Custom SiC 120V/50A Updated',
        vdsMaxRated: 125,
      },
      added.list
    );
    const allWithCustom = getAllSoaPresets(updated.list);
    const hasCustomInMerged =
      allWithCustom.length === SOA_PRESETS.length + 1 &&
      allWithCustom.some((d) => d.id === updated.saved.id && d.isCustom && d.vdsMaxRated === 125);

    // Evaluate against custom 1ms curve: (Vds=60V, Id=8A) passes; (Vds=60V, Id=20A) fails
    const tC = new Float64Array(40);
    const vPass = new Float32Array(40).fill(60);
    const iPass = new Float32Array(40).fill(8);
    const iFail = new Float32Array(40).fill(20);
    for (let k = 0; k < 40; k++) tC[k] = k * 5e-5;
    const metaC = analyzeSamplingQuality(tC);
    const makeCh = (name: string, unit: string, v: Float32Array): WaveformChannel => ({
      id: name,
      name,
      unit,
      color: '#4fc3f7',
      t: tC,
      v,
      visible: true,
      vMin: -50,
      vMax: 150,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      dt: 5e-5,
      fs: 20000,
      metadata: metaC,
    });
    const chVC = makeCh('Vds_c', 'V', vPass);
    const evalPass = evaluateDynamicSoa(chVC, makeCh('Ids_p', 'A', iPass), updated.saved, { forcedPulseKey: '1ms' });
    const evalFail = evaluateDynamicSoa(chVC, makeCh('Ids_f', 'A', iFail), updated.saved, { forcedPulseKey: '1ms' });

    const afterDelete = deleteCustomSoaPreset(updated.saved.id, updated.list);
    const crudOk =
      added.list.length === 1 &&
      updated.list.length === 1 &&
      hasCustomInMerged &&
      evalPass.pass &&
      !evalFail.pass &&
      afterDelete.length === 0;

    results.push({
      name: 'Custom SOA Device CRUD & Evaluation Test',
      passed: crudOk,
      message: `MergedCount=${allWithCustom.length}, Pass(60V,8A)=${evalPass.pass}, Fail(60V,20A)=${!evalFail.pass}, AfterDelete=${afterDelete.length}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Custom SOA Device CRUD & Evaluation Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 38. Phase 2 BLDC FOC 6-MOS Symmetry, Current Sign Swap, DPWM1 Clamping, Stall 2*Irms^2 & 7-Port SPICE Test
  try {
    const fElec = 50; // 50Hz -> 20ms period
    const nPerCycle = 400; // dt = 50us
    const nCycles = 3; // 60ms exact integer cycles for clean cycle symmetry
    const nFoc = nPerCycle * nCycles;
    const dtFoc = 1 / (fElec * nPerCycle);
    const iPk = 30;
    const tF = new Float64Array(nFoc);
    const iaArr = new Float32Array(nFoc);
    const ibArr = new Float32Array(nFoc);
    const icArr = new Float32Array(nFoc);
    const vbusArr = new Float32Array(nFoc).fill(48);

    for (let k = 0; k < nFoc; k++) {
      const tk = k * dtFoc;
      tF[k] = tk;
      const th = 2 * Math.PI * fElec * tk;
      iaArr[k] = iPk * Math.sin(th);
      ibArr[k] = iPk * Math.sin(th - (2 * Math.PI) / 3);
      icArr[k] = iPk * Math.sin(th + (2 * Math.PI) / 3);
    }

    const metaF = analyzeSamplingQuality(tF);
    const mkFocCh = (name: string, unit: string, v: Float32Array): WaveformChannel => ({
      id: name,
      name,
      unit,
      color: '#4fc3f7',
      t: tF,
      v,
      visible: true,
      vMin: -50,
      vMax: 60,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      dt: dtFoc,
      fs: 1 / dtFoc,
      metadata: metaF,
    });
    const chIa = mkFocCh('Ia', 'A', iaArr);
    const chIb = mkFocCh('Ib', 'A', ibArr);
    const chIc = mkFocCh('Ic', 'A', icArr);
    const chVbus = mkFocCh('Vbus', 'V', vbusArr);

    const focMos = {
      rdsOn25Mohm: 3.2,
      tempCoeffAlphaPerC: 0.0045,
      vsdV: 0.85,
      eonPlusEoffUj: 85,
      vRefV: 48,
      iRefA: 30,
      qrrNc: 45,
    };

    const resSvpwm = simulateFoc6Mos(
      chIa,
      chIb,
      DEFAULT_FOC_MODEL,
      focMos,
      {
        modulation: 'SVPWM',
        fswHz: 30000,
        tDeadNs: 200,
        modDepthM: 1.0,
        pfAngleDeg: 10,
        tAmbC: 25,
        vBusConstV: 48,
      },
      { icCh: chIc, vbusCh: chVbus }
    );

    const resDpwm1 = simulateFoc6Mos(
      chIa,
      chIb,
      DEFAULT_FOC_MODEL,
      focMos,
      {
        modulation: 'DPWM1',
        fswHz: 30000,
        tDeadNs: 200,
        modDepthM: 1.0,
        pfAngleDeg: 10,
        tAmbC: 25,
        vBusConstV: 48,
      },
      { icCh: chIc, vbusCh: chVbus }
    );

    // Symmetry across all 6 switches over integer electrical cycles
    const pAvgs = resSvpwm.summaries.map((s) => s.pAvgW);
    const pMeanAll = pAvgs.reduce((a, b) => a + b, 0) / 6;
    const maxSymErrPct = Math.max(...pAvgs.map((p) => (Math.abs(p - pMeanAll) / Math.max(1e-6, pMeanAll)) * 100));
    const symmetryOk = maxSymErrPct < 2.0;

    // Sign reversal swap test: Ia > 0 vs Ia < 0
    const lossPos = computePhaseMosLosses(+20, 0.7, 48, 60, 60, 'SVPWM', 30000, 200, focMos);
    const lossNeg = computePhaseMosLosses(-20, 0.7, 48, 60, 60, 'SVPWM', 30000, 200, focMos);
    const signSwapOk =
      lossPos.pHighSw > 0 &&
      lossPos.pLowSw === 0 &&
      lossPos.pLowDead > 0 &&
      lossPos.pHighDead === 0 &&
      lossNeg.pLowSw > 0 &&
      lossNeg.pHighSw === 0 &&
      lossNeg.pHighDead > 0 &&
      lossNeg.pLowDead === 0;

    // DPWM1 60-deg clamp reduces total inverter loss vs SVPWM
    const dpwm1SavingOk = resDpwm1.pInvMeanW < resSvpwm.pInvMeanW * 0.92;

    // Locked-rotor stall sweep: high stall current to exceed Tj_limit=120C so tSafeSec & I^2*t exist, plus ~2*Irms^2 check
    const stallRes = runFocStallSweep({
      iPeakA: 135,
      tjLimitC: 120,
      tAmbC: 25,
      modulation: 'SVPWM',
      modDepthM: 0.85,
      fswHz: 20000,
      tDeadNs: 200,
      mos: focMos,
      model: DEFAULT_FOC_MODEL,
      vBusV: 48,
      horizonSec: 120,
      rPhaseOhm: 0.05,
    });
    const stallOk =
      Math.abs(stallRes.phaseSquaredRatioAtWorst - 2.0) < 0.05 &&
      !stallRes.steadySafe &&
      stallRes.tSafeSec !== null &&
      stallRes.tSafeSec > 0 &&
      stallRes.i2tThresholdA2s !== null &&
      stallRes.i2tThresholdA2s > 0;

    // 7-port SPICE netlist validation
    const focSpice = focModelToSpice(DEFAULT_FOC_MODEL, 25);
    const focSpiceCheck = validateFocSpiceNetlist(focSpice);
    const spiceOk =
      focSpiceCheck.valid &&
      focSpiceCheck.has7Ports &&
      focSpiceCheck.allCapsGroundedTo0 &&
      focSpiceCheck.noCapOnTamb &&
      focSpiceCheck.hasSharedBoardNode &&
      focSpiceCheck.hasDefensiveIc;

    const passed = symmetryOk && signSwapOk && dpwm1SavingOk && stallOk && spiceOk;
    results.push({
      name: 'BLDC FOC 6-MOS Symmetry, Current Sign Swap, DPWM1 Clamping, Stall 2*Irms^2 & 7-Port SPICE Test',
      passed,
      message: `SymErr=${maxSymErrPct.toFixed(2)}%, P_SVPWM=${resSvpwm.pInvMeanW.toFixed(2)}W vs P_DPWM1=${resDpwm1.pInvMeanW.toFixed(2)}W, StallRatio=${stallRes.phaseSquaredRatioAtWorst.toFixed(3)}, tSafe=${stallRes.tSafeSec?.toFixed(3)}s, SPICE_valid=${focSpiceCheck.valid}`,
    });
  } catch (err: any) {
    results.push({
      name: 'BLDC FOC 6-MOS Symmetry, Current Sign Swap, DPWM1 Clamping, Stall 2*Irms^2 & 7-Port SPICE Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 39. Dynamic Y-Axis Margin, Separate Global Alignment, Anti-Jitter Hysteresis & SVG Font Test
  try {
    const nY = 64;
    const tY = new Float64Array(nY);
    const vShort = new Float32Array(nY);
    const vLong = new Float32Array(nY);
    for (let i = 0; i < nY; i++) {
      tY[i] = i * 1e-3;
      vShort[i] = Math.sin(i * 0.2);
      vLong[i] = -120 - 0.0003 * Math.sin(i * 0.2);
    }
    const metaY = analyzeSamplingQuality(tY);
    const chShort: WaveformChannel = {
      id: 'y_short',
      name: 'CH1',
      unit: 'V',
      color: '#facc15',
      visible: true,
      t: tY,
      v: vShort,
      fs: 1000,
      dt: 1e-3,
      isMath: false,
      sourceChannelIds: [],
      metadata: metaY,
      vMin: -2,
      vMax: 2,
      voltsPerDiv: 0.5,
      vOffset: 0,
    };
    const chLong: WaveformChannel = {
      id: 'y_long',
      name: 'Tj_Hot',
      unit: '°C',
      color: '#22d3ee',
      visible: true,
      t: tY,
      v: vLong,
      fs: 1000,
      dt: 1e-3,
      isMath: false,
      sourceChannelIds: [],
      metadata: metaY,
      vMin: -120.0004,
      vMax: -119.9996,
      voltsPerDiv: 0.0001,
      vOffset: 120,
    };

    const yTab: TabState = {
      id: 'dyn_y_tab',
      fileName: 'dyn_y.csv',
      scopeAxisMode: 'absolute',
      channels: { y_short: chShort, y_long: chLong },
      drawOrder: ['y_short', 'y_long'],
      activeChannelId: 'y_short',
      view: { startIndex: 0, endIndex: nY },
      cursors: { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null },
      annotations: [],
      annotationMode: false,
      annotationsVisible: true,
      isOverlap: true,
      plotMode: 'time',
      fftOptions: { range: 'entire', window: 'hann', scale: 'db', zeroPadding: 1, removeDC: true },
      motorConfig: { rpm: null, polePairs: null, enabled: false },
      triggerConfig: { enabled: false, channelId: 'y_short', type: 'rising', level: 0, positionPercent: 50 },
      measurementGate: 'view',
      separateView: true,
    };

    // Separate mode must inspect ALL visible channels and align all subplot x coords
    const sepRaw = computeRequiredLeftMargin(yTab);
    const { plotArea: sepPlot, leftMargin: sepMargin } = getDynamicPlotArea(yTab, 900, 480);
    const sepRects = getSubplotRects(sepPlot, [chShort, chLong], true);
    const alignedSubplotsOk =
      sepMargin > 76 &&
      sepMargin % 8 === 0 &&
      sepRects.length === 2 &&
      sepRects[0].area.x === sepRects[1].area.x &&
      sepRects[0].area.x === sepMargin;

    // Anti-jitter hysteresis: expand immediately, hold when shrink < 16px, shrink when >= 16px
    const expanded = applyLeftMarginHysteresis(101, 76); // snaps to 104
    const heldDuringJitter = applyLeftMarginHysteresis(95, expanded); // diff = 104 - 95 = 9 < 16 -> holds 104
    const shrunkAfterBand = applyLeftMarginHysteresis(84, expanded); // diff = 104 - 84 = 20 >= 16 -> drops to 88
    const hysteresisOk = expanded === 104 && heldDuringJitter === 104 && shrunkAfterBand === 88;

    // SVG export must include JetBrains Mono + tabular-nums + dynamic left margin
    const svg = generateWaveformSVG(yTab, 900, 480);
    const svgOk =
      svg.includes('JetBrains Mono') &&
      svg.includes('tabular-nums') &&
      svg.includes(`<rect x="${sepMargin}"`);

    const passed = alignedSubplotsOk && hysteresisOk && svgOk;
    results.push({
      name: 'Dynamic Y-Axis Margin, Separate Alignment, Anti-Jitter & SVG Font Test',
      passed,
      message: `sepRaw=${sepRaw.toFixed(1)}px->${sepMargin}px, hyst=${expanded}->${heldDuringJitter}->${shrunkAfterBand}, svgTabular=${svgOk}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Dynamic Y-Axis Margin, Separate Alignment, Anti-Jitter & SVG Font Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // 40. Multi-Sheet Excel Importer (Auto-Header, Col A Fallback, SSF.is_date vs Index, Text Filter & Cleanup)
  try {
    const wb = XLSX.utils.book_new();

    // Sheet 1: No title row; row 0 is header (firstDataRow - 1), includes mixed text columns
    const ws1 = XLSX.utils.aoa_to_sheet([
      ['Time_ms', 'Vbus', 'Mode', 'Pass/Fail'],
      [0, 48.1, 'BUCK', 'PASS'],
      [1, 48.3, 'BUCK', 'PASS'],
      [2, 47.9, 'BUCK', 'PASS'],
      [3, 48.0, 'HOLD', 'PASS'],
    ]);
    XLSX.utils.book_append_sheet(wb, ws1, 'BenchData');

    // Sheet 2: Headerless numeric table starting directly on row 0 -> Col A, Col B fallback
    const ws2 = XLSX.utils.aoa_to_sheet([
      [0.0, 1.5, -2.0],
      [0.01, 2.5, -1.0],
      [0.02, 3.5, 0.0],
    ]);
    XLSX.utils.book_append_sheet(wb, ws2, 'Headerless');

    // Sheet 3: Real Excel serial date-formatted column (cell.z = 'yyyy-mm-dd hh:mm:ss') -> relative seconds t0=0
    const ws3: XLSX.WorkSheet = {
      '!ref': 'A1:B4',
      A1: { t: 's', v: 'Timestamp' },
      B1: { t: 's', v: 'Temp' },
      A2: { t: 'n', v: 46348.5, z: 'yyyy-mm-dd hh:mm:ss' },
      B2: { t: 'n', v: 25.0 },
      A3: { t: 'n', v: 46348.5 + 1 / 86400, z: 'yyyy-mm-dd hh:mm:ss' },
      B3: { t: 'n', v: 26.5 },
      A4: { t: 'n', v: 46348.5 + 2 / 86400, z: 'yyyy-mm-dd hh:mm:ss' },
      B4: { t: 'n', v: 28.0 },
    };
    XLSX.utils.book_append_sheet(wb, ws3, 'ExcelDateLog');

    // Sheet 4: Ordinary incrementing index column (NO date format) -> must stay numeric, NOT excel-date
    const ws4 = XLSX.utils.aoa_to_sheet([
      ['SampleIdx', 'Vout'],
      [1, 5.0],
      [2, 5.1],
      [3, 5.2],
      [4, 5.3],
    ]);
    XLSX.utils.book_append_sheet(wb, ws4, 'IndexOnly');

    // Sheet 5: Pure text notes sheet -> auto-unchecked
    const ws5 = XLSX.utils.aoa_to_sheet([
      ['Test Engineer', 'Note'],
      ['Alice', 'Dry run only'],
    ]);
    XLSX.utils.book_append_sheet(wb, ws5, 'Notes');

    const xlsBuf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const session = createExcelWorkbookSessionFromBuffer(xlsBuf, 'lab_capture.xlsx');

    const s1 = session.sheets[0];
    const s2 = session.sheets[1];
    const s3 = session.sheets[2];
    const s4 = session.sheets[3];
    const s5 = session.sheets[4];

    const s1AutoHeaderOk =
      s1.detectedFirstDataRow === 1 &&
      s1.detectedHeaderRow === 0 &&
      s1.timeColIndex === 0 &&
      s1.timeUnit === 'ms' &&
      s1.columnMappings[2].isTextColumn &&
      s1.columnMappings[2].role === 'ignore' &&
      s1.columnMappings[3].isTextColumn &&
      s1.columnMappings[3].role === 'ignore';

    const s2HeaderlessOk =
      s2.detectedFirstDataRow === 0 &&
      s2.detectedHeaderRow === null &&
      s2.columnMappings[0].header === 'Col A' &&
      s2.columnMappings[1].header === 'Col B';

    const parsed1 = parseExcelSheetToChannels(session, 0, { resample: false, colors: ['#22d3ee'] });
    const parsed3 = parseExcelSheetToChannels(session, 2, { resample: false, colors: ['#4ade80'] });
    const parsed4 = parseExcelSheetToChannels(session, 3, { resample: false, colors: ['#facc15'] });

    const ch1 = parsed1.channels[parsed1.drawOrder[0]];
    const ch3 = parsed3.channels[parsed3.drawOrder[0]];
    const dateConversionOk =
      s3.timeSourceKind === 'excel-date' &&
      Math.abs(ch3.t[0]) < 1e-9 &&
      Math.abs(ch3.t[1] - 1.0) < 1e-4 &&
      Math.abs(ch3.t[2] - 2.0) < 1e-4;

    const indexNotDateOk =
      s4.timeSourceKind === 'numeric' &&
      parsed4.drawOrder.length === 1 &&
      Math.abs(parsed4.channels[parsed4.drawOrder[0]].t[0] - 1.0) < 1e-6;

    const textFilterAndNotesOk =
      parsed1.drawOrder.length === 1 &&
      Math.abs(ch1.t[2] - 0.002) < 1e-9 &&
      !s5.hasNumericData &&
      !s5.selected;

    releaseExcelWorkbookSession(session);
    const releasedOk = session.released && session.workbook === null && session.sheets.length === 0;

    const passed =
      s1AutoHeaderOk &&
      s2HeaderlessOk &&
      dateConversionOk &&
      indexNotDateOk &&
      textFilterAndNotesOk &&
      releasedOk;

    results.push({
      name: 'Multi-Sheet Excel Importer (Auto-Header, Col A, SSF.is_date vs Index, Text Filter & Cleanup)',
      passed,
      message: `hdr=${s1AutoHeaderOk}, colA=${s2HeaderlessOk}, dateRelSec=${dateConversionOk}, idxNotDate=${indexNotDateOk}, textSkip=${textFilterAndNotesOk}, released=${releasedOk}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Multi-Sheet Excel Importer (Auto-Header, Col A, SSF.is_date vs Index, Text Filter & Cleanup)',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 41: Cauer Deconvolution Exact Order 5 & 6 (no ≤4 stage cap)
  try {
    const n = 1500;
    const t = new Float64Array(n);
    const temp = new Float64Array(n);
    const powerW = 40;
    const trueR = [0.06, 0.14, 0.25, 0.35, 0.55, 0.70];
    const trueTau = [0.0004, 0.003, 0.02, 0.12, 0.8, 4.0];
    for (let i = 0; i < n; i++) {
      const dtStep = 0.0002 * Math.pow(1.007, i);
      t[i] = i === 0 ? 0 : t[i - 1] + dtStep;
      let zth = 0;
      for (let k = 0; k < 6; k++) {
        zth += trueR[k] * (1 - Math.exp(-t[i] / trueTau[k]));
      }
      temp[i] = 25 + powerW * zth;
    }
    const res5 = deconvolveThermalImpedance(t, temp, {
      mode: 'heating',
      powerW,
      autoT0: false,
      targetOrder: 5,
    });
    const res6 = deconvolveThermalImpedance(t, temp, {
      mode: 'heating',
      powerW,
      autoT0: false,
      targetOrder: 6,
    });
    const ord5Ok =
      res5.reducedCauer.length === 5 &&
      res5.spiceValidation.valid &&
      res5.fosterCauerRelErr < 1e-4 &&
      res5.rSquared > 0.99;
    const ord6Ok =
      res6.reducedCauer.length === 6 &&
      res6.spiceValidation.valid &&
      res6.fosterCauerRelErr < 1e-4 &&
      res6.rSquared > 0.99;

    results.push({
      name: 'Cauer Deconvolution Exact Orders 5 & 6 (Pole Splitting + SPICE Parity)',
      passed: ord5Ok && ord6Ok,
      message: `5th(stages=${res5.reducedCauer.length}, err=${res5.fosterCauerRelErr.toExponential(2)}, R²=${res5.rSquared.toFixed(4)}), 6th(stages=${res6.reducedCauer.length}, err=${res6.fosterCauerRelErr.toExponential(2)}, R²=${res6.rSquared.toFixed(4)})`,
    });
  } catch (err: any) {
    results.push({
      name: 'Cauer Deconvolution Exact Orders 5 & 6 (Pole Splitting + SPICE Parity)',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 42: Excel Multi-Sheet Bulk Column Ignore Sync
  try {
    const wb = XLSX.utils.book_new();
    const makeSheet = (statusColName: string) =>
      XLSX.utils.aoa_to_sheet([
        ['Time(s)', 'Vds', statusColName],
        [0.0, 10, 1],
        [0.1, 12, 0],
        [0.2, 14, 1],
      ]);
    XLSX.utils.book_append_sheet(wb, makeSheet('AuxFlag'), 'Run1');
    XLSX.utils.book_append_sheet(wb, makeSheet('AuxFlag'), 'Run2');
    XLSX.utils.book_append_sheet(wb, makeSheet('AuxFlag'), 'Run3_Unchecked');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const sess = createExcelWorkbookSessionFromBuffer(buf, 'multi_sync.xlsx');
    sess.sheets[0].selected = true;
    sess.sheets[1].selected = true;
    sess.sheets[2].selected = false;

    sess.sheets[0].columnMappings[2].role = 'ignore';
    sess.sheets[0].columnMappings[2].selected = false;
    const syncedCount = syncExcelColumnRuleAcrossSheets([sess], 0, 0, {
      columnIndex: 2,
      checkedOnly: true,
    });

    const run2Ignored = sess.sheets[1].columnMappings[2].role === 'ignore';
    const run3Preserved = sess.sheets[2].columnMappings[2].role === 'channel';
    releaseExcelWorkbookSession(sess);

    results.push({
      name: 'Excel Multi-Sheet Bulk Column Ignore Sync (Checked Sheets Only)',
      passed: syncedCount === 1 && run2Ignored && run3Preserved,
      message: `syncedSheets=${syncedCount}, run2Ignored=${run2Ignored}, uncheckedPreserved=${run3Preserved}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Excel Multi-Sheet Bulk Column Ignore Sync (Checked Sheets Only)',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 43: Excel 1900/1904 date systems and timezone-neutral date strings
  try {
    const serial1900 = excelSerialDateToEpochSec(25569, false);
    const serial1904 = excelSerialDateToEpochSec(24107, true);
    const naiveDate = parseExcelDateTimeText('1970-01-01 00:00:00');
    const zonedDate = parseExcelDateTimeText('1970-01-01T08:00:00+08:00');
    const fractionalDate = parseExcelDateTimeText('1970-01-01 00:00:01.250');
    const passed = serial1900 === 0 && serial1904 === 0 && naiveDate === 0 && zonedDate === 0 && Math.abs((fractionalDate || 0) - 1.25) < 1e-9;
    results.push({
      name: 'Excel Date Base: 1900/1904 Systems / ISO Wall-Clock Alignment',
      passed,
      message: `1900=${serial1900}, 1904=${serial1904}, naive=${naiveDate}, zoned=${zonedDate}, fractional=${fractionalDate}`,
    });
  } catch (err: any) {
    results.push({ name: 'Excel Date Base: 1900/1904 Systems / ISO Wall-Clock Alignment', passed: false, message: `Exception: ${err.message}` });
  }

  // Test 44: Multi-Workbook Excel Merge Preserves Independent Time Axes
  try {
    const makeChannel = (id: string, tValues: number[]): WaveformChannel => {
      const t = new Float64Array(tValues);
      return {
        id,
        name: id,
        unit: 'A',
        color: '#facc15',
        visible: true,
        t,
        v: new Float32Array(tValues.map((_, i) => i + 1)),
        rawT: new Float64Array(tValues),
        fs: 1 / (tValues[1] - tValues[0]),
        dt: tValues[1] - tValues[0],
        metadata: analyzeSamplingQuality(t),
        isMath: false,
        sourceChannelIds: [],
        vMin: 0,
        vMax: 5,
      };
    };
    const a = makeChannel('Ia', [10, 10.1, 10.2]);
    const b = makeChannel('Ib', [10.02, 10.12, 10.22]);
    const date = makeChannel('Vbus', [0, 0.05, 0.1]);
    const merged = mergeExcelChannelsByTime([
      { fileName: 'run-a.xlsx', sheetName: 'Data', channels: { Ia: a }, drawOrder: ['Ia'], timeOriginKind: 'numeric' },
      { fileName: 'run-b.xlsx', sheetName: 'Data', channels: { Ib: b }, drawOrder: ['Ib'], timeOriginKind: 'numeric' },
      { fileName: 'run-c.xlsx', sheetName: 'Data', channels: { Vbus: date }, drawOrder: ['Vbus'], timeOriginSec: 1_800_000_000, timeOriginKind: 'absolute-date' },
    ], ['#facc15', '#22d3ee'], 'preserve');
    const preservedIndependentAxes =
      merged.drawOrder.length === 3 &&
      Math.abs(merged.channels[merged.drawOrder[0]].t[0] - 10) < 1e-12 &&
      Math.abs(merged.channels[merged.drawOrder[1]].t[0] - 10.02) < 1e-12 &&
      Math.abs(merged.channels[merged.drawOrder[2]].t[0] - 1_800_000_000) < 1e-6 &&
      Math.abs((merged.channels[merged.drawOrder[2]].rawT?.[0] || 0) - 1_800_000_000) < 1e-6 &&
      Math.abs(merged.channels[merged.drawOrder[1]].t[1] - merged.channels[merged.drawOrder[1]].t[0] - 0.1) < 1e-12;
    const overlapOk = merged.hasCommonOverlap === false; // Different coordinate domains must not be falsely aligned.
    const numericOverlap = mergeExcelChannelsByTime([
      { fileName: 'run-a.xlsx', sheetName: 'Data', channels: { Ia: a }, drawOrder: ['Ia'], timeOriginKind: 'numeric' },
      { fileName: 'run-b.xlsx', sheetName: 'Data', channels: { Ib: b }, drawOrder: ['Ib'], timeOriginKind: 'numeric' },
    ], ['#facc15'], 'preserve');
    const numericOverlapOk =
      numericOverlap.hasCommonOverlap &&
      Math.abs(numericOverlap.commonOverlapSec - 0.18) < 1e-9 &&
      Math.abs(numericOverlap.minimumOverlapPct - 90) < 1e-6;
    const clockA = makeChannel('ClockA', [0, 10]);
    const clockB = makeChannel('ClockB', [0, 10]);
    const clockOverlap = mergeExcelChannelsByTime([
      { fileName: 'clock-a.xlsx', sheetName: 'Data', channels: { ClockA: clockA }, drawOrder: ['ClockA'], timeOriginSec: 3600, timeOriginKind: 'clock-of-day' },
      { fileName: 'clock-b.xlsx', sheetName: 'Data', channels: { ClockB: clockB }, drawOrder: ['ClockB'], timeOriginSec: 3602, timeOriginKind: 'clock-of-day' },
    ], ['#22d3ee'], 'preserve');
    const clockOverlapOk = Math.abs(clockOverlap.commonOverlapSec - 8) < 1e-9 && clockOverlap.warnings.some((w) => w.includes('没有日期'));
    const aligned = mergeExcelChannelsByTime([
      { fileName: 'run-a.xlsx', sheetName: 'Data', channels: { Ia: a }, drawOrder: ['Ia'] },
      { fileName: 'run-b.xlsx', sheetName: 'Data', channels: { Ib: b }, drawOrder: ['Ib'] },
    ], ['#facc15'], 'align-start');
    const startAlignOk =
      Math.abs(aligned.channels[aligned.drawOrder[0]].t[0]) < 1e-12 &&
      Math.abs(aligned.channels[aligned.drawOrder[1]].t[0]) < 1e-12 &&
      Math.abs(aligned.channels[aligned.drawOrder[1]].t[1] - 0.1) < 1e-12 &&
      Math.abs((aligned.channels[aligned.drawOrder[1]].rawT?.[0] || 0)) < 1e-12 &&
      Math.abs(b.t[0] - 10.02) < 1e-12 &&
      Math.abs((b.rawT?.[0] || 0) - 10.02) < 1e-12; // source buffers must remain untouched
    results.push({
      name: 'Excel Multi-Workbook Merge: Independent Time Axes / Absolute Date Restore / Start-Only Alignment',
      passed: preservedIndependentAxes && overlapOk && numericOverlapOk && clockOverlapOk && startAlignOk,
      message: `preserve=${preservedIndependentAxes}, noFalseOverlap=${overlapOk}, numericOverlap=${numericOverlapOk}, clockOverlap=${clockOverlapOk}, alignStart=${startAlignOk}, warnings=${merged.warnings.length}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Excel Multi-Workbook Merge: Independent Time Axes / Absolute Date Restore / Start-Only Alignment',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 45: Channel Δt Time Shift Isolation & Reset
  try {
    const sharedT = new Float64Array([0, 0.1, 0.2, 0.3]);
    const ch1: WaveformChannel = {
      id: 'c1',
      name: 'CH1',
      unit: 'V',
      color: '#facc15',
      visible: true,
      t: sharedT,
      v: new Float32Array([1, 2, 3, 4]),
      fs: 10,
      dt: 0.1,
      metadata: analyzeSamplingQuality(sharedT),
      isMath: false,
      sourceChannelIds: [],
      vMin: -5,
      vMax: 5,
    };
    const ch2: WaveformChannel = {
      ...ch1,
      id: 'c2',
      name: 'CH2',
      t: sharedT,
    };

    applyChannelTimeShift(ch1, 0.05);
    const ch1ShiftedOk =
      Math.abs(ch1.t[0] - 0.05) < 1e-12 &&
      Math.abs(ch1.t[3] - 0.35) < 1e-12 &&
      ch1.timeShiftSec === 0.05;
    const ch2Untouched = Math.abs(ch2.t[0]) < 1e-12 && Math.abs(ch2.t[3] - 0.3) < 1e-12;
    const didReset = resetChannelTimeShift(ch1);
    const ch1ResetOk =
      didReset &&
      Math.abs(ch1.t[0]) < 1e-12 &&
      Math.abs(ch1.t[3] - 0.3) < 1e-12 &&
      !ch1.timeShiftSec;

    results.push({
      name: 'Channel Δt Time Shift Buffer Isolation & Reset',
      passed: ch1ShiftedOk && ch2Untouched && ch1ResetOk,
      message: `shifted=${ch1ShiftedOk}, ch2Untouched=${ch2Untouched}, reset=${ch1ResetOk}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Channel Δt Time Shift Buffer Isolation & Reset',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 46: FOC DynoLab SI Inverse/Forward Parity, 4-Quadrant Handoff & Scope Unit Bridge
  try {
    const invMotor = solveSinglePoint(13.5, 2.2, 1000, DEMO_MOTOR_PARAMS);
    const fwdMotor = forwardVerifyPoint(invMotor.iqA, 1000, 13.5, DEMO_MOTOR_PARAMS);
    const parityOk =
      Number.isFinite(invMotor.iqA) &&
      Math.abs(fwdMotor.iBusEstA - 2.2) < 1e-4 &&
      Math.abs(fwdMotor.tEstNm - invMotor.tEstNm) < 1e-6;

    // Regenerative braking 4-quadrant PF angle preservation (> 90 deg)
    const regenSynth = synthesizeSixMosWaveform(
      { vMeasV: 13.5, iBusA: -1.8, nRpm: 1200, tAmbC: 25, fsHz: 20000, durationS: 0.05 },
      DEMO_MOTOR_PARAMS
    );
    const regenHandoff = buildThermalHandoffFromSixMos(regenSynth, DEMO_MOTOR_PARAMS, 1200, 25);
    const regenOk =
      !!regenHandoff &&
      regenHandoff.modDepthM <= 1.2 &&
      Math.abs(regenHandoff.pfAngleDeg) > 90 &&
      Math.abs(regenHandoff.pfAngleDeg) <= 180;

    // Scope channel unit conversion (mA -> A, elec_hz -> mechanical RPM using polePairs=7)
    const tArr = new Float64Array([0, 0.01, 0.02]);
    const baseMeta = analyzeSamplingQuality(tArr);
    const mkCh = (id: string, name: string, unit: string, vals: number[]): WaveformChannel => ({
      id,
      name,
      unit,
      color: '#38bdf8',
      visible: true,
      t: tArr,
      v: new Float32Array(vals),
      fs: 100,
      dt: 0.01,
      metadata: baseMeta,
      isMath: false,
      sourceChannelIds: [],
      vMin: -100,
      vMax: 5000,
    });
    const ibusCh = mkCh('i', 'Ibus', 'mA', [2200, 2200, 2200]); // 2.2 A
    const spdCh = mkCh('w', 'fe', 'Hz', [70, 70, 70]); // 70 Hz elec / 7 pole pairs = 10 rev/s = 600 RPM
    const vbusCh = mkCh('v', 'Vbus', 'V', [13.5, 13.5, 13.5]);
    const rows = extractRuntimeLogFromScopeChannels({
      vbusCh,
      vbusConstV: 13.5,
      ibusCh,
      currentUnit: 'mA',
      speedCh: spdCh,
      speedConstRpm: 600,
      speedUnit: 'elec_hz',
      polePairs: 7,
    });
    const unitBridgeOk =
      rows.length === 3 &&
      Math.abs(rows[0].iBusA - 2.2) < 1e-5 &&
      Math.abs(rows[0].nRpm - 600) < 1e-4 &&
      Math.abs(rows[0].vMeasV - 13.5) < 1e-5;

    results.push({
      name: 'FOC DynoLab SI Inverse/Forward Parity, 4-Quadrant Handoff & Unit Bridge',
      passed: parityOk && regenOk && unitBridgeOk,
      message: `parity=${parityOk}, regenPf=${regenHandoff?.pfAngleDeg}deg, unitBridge=${unitBridgeOk}`,
    });
  } catch (err: any) {
    results.push({
      name: 'FOC DynoLab SI Inverse/Forward Parity, 4-Quadrant Handoff & Unit Bridge',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 47: Circuit & DSP Waveform Filtering (RC R*C, Partial Slice Isolation & 50 Hz Notch)
  try {
    const fs = 10000;
    const n = 4000;
    const t = new Float64Array(n);
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i / fs;
      v[i] = Math.sin(2 * Math.PI * 50 * t[i]) + 0.5 * Math.sin(2 * Math.PI * 1500 * t[i]);
    }

    // 1. Partial Butterworth LPF on [0.10s, 0.30s]: outside indices stay bit-exact, inside suppresses 1500 Hz
    const bwCfg = createDefaultFilterConfig(fs);
    bwCfg.algorithm = 'butterworth';
    bwCfg.response = 'lowpass';
    bwCfg.order = 4;
    bwCfg.cutoffHz = 250;
    bwCfg.zeroPhase = true;
    bwCfg.regionMode = 'custom';
    bwCfg.tStart = 0.1;
    bwCfg.tEnd = 0.3;
    const bwRes = applyWaveformFilter(t, v, bwCfg);
    let outsideExact = true;
    for (let i = 0; i < 1000; i++) {
      if (bwRes.v[i] !== v[i]) outsideExact = false;
    }
    let maxInsideErr = 0;
    for (let i = 1400; i < 2600; i++) {
      const err = Math.abs(bwRes.v[i] - Math.sin(2 * Math.PI * 50 * t[i]));
      if (err > maxInsideErr) maxInsideErr = err;
    }

    // 2. Parametric 50 Hz Notch: strips 50 Hz leaving 1500 Hz component clean
    const notchCfg = createDefaultFilterConfig(fs);
    notchCfg.algorithm = 'notch';
    notchCfg.centerFreqHz = 50;
    notchCfg.qFactor = 10;
    notchCfg.zeroPhase = true;
    notchCfg.regionMode = 'entire';
    const notchRes = applyWaveformFilter(t, v, notchCfg);
    let maxNotchErr = 0;
    for (let i = 1500; i < 2500; i++) {
      const err = Math.abs(notchRes.v[i] - 0.5 * Math.sin(2 * Math.PI * 1500 * t[i]));
      if (err > maxNotchErr) maxNotchErr = err;
    }

    // 3. Passive RC physical R & C LPF at fc = 1/(2*pi*R*C) ≈ 159.15 Hz
    const rcCfg = createDefaultFilterConfig(fs);
    rcCfg.algorithm = 'rc_passive';
    rcCfg.useRcComponents = true;
    rcCfg.rOhm = 1000;
    rcCfg.cFarad = 1e-6;
    rcCfg.zeroPhase = false;
    rcCfg.order = 1;
    const rcSine = new Float32Array(n);
    const rcFc = 1 / (2 * Math.PI * rcCfg.rOhm * rcCfg.cFarad);
    for (let i = 0; i < n; i++) rcSine[i] = Math.sin(2 * Math.PI * rcFc * t[i]);
    const rcRes = applyWaveformFilter(t, rcSine, rcCfg);
    let rcPeak = 0;
    for (let i = 2000; i < n; i++) rcPeak = Math.max(rcPeak, Math.abs(rcRes.v[i]));

    const passed = outsideExact && maxInsideErr < 0.02 && maxNotchErr < 0.03 && Math.abs(rcPeak - Math.SQRT1_2) < 0.02;
    results.push({
      name: 'Circuit & DSP Waveform Filtering (RC R·C, Partial Butterworth, 50Hz Notch)',
      passed,
      message: `outsideExact=${outsideExact}, partialErr=${maxInsideErr.toFixed(4)}, notchErr=${maxNotchErr.toFixed(4)}, rc@fc=${rcPeak.toFixed(4)}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Circuit & DSP Waveform Filtering (RC R·C, Partial Butterworth, 50Hz Notch)',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 48: Cauer Deconvolution Orders 1..8 & Negative-Power Thermal Conservation
  try {
    const n = 2000;
    const t = new Float64Array(n);
    const temp = new Float64Array(n);
    const powerW = 40;
    const trueR = [0.04, 0.08, 0.12, 0.18, 0.25, 0.32, 0.40, 0.50];
    const trueTau = [0.0002, 0.001, 0.005, 0.025, 0.12, 0.6, 2.5, 10.0];
    for (let i = 0; i < n; i++) {
      const dtStep = 0.0001 * Math.pow(1.006, i);
      t[i] = i === 0 ? 0 : t[i - 1] + dtStep;
      let zth = 0;
      for (let k = 0; k < 8; k++) zth += trueR[k] * (1 - Math.exp(-t[i] / trueTau[k]));
      temp[i] = 25 + powerW * zth;
    }
    const orderCounts: number[] = [];
    for (let ord = 1; ord <= 8; ord++) {
      const r = deconvolveThermalImpedance(t, temp, {
        mode: 'heating',
        powerW,
        autoT0: false,
        targetOrder: ord,
      });
      orderCounts.push(r.reducedCauer.length);
    }
    const exactOrdersOk = orderCounts.every((cnt, idx) => cnt === idx + 1);

    // Negative power fail-closed rejection in Cauer ZOH, and non-negative thermal clamping in Loss/Tj
    const negT = new Float64Array(50);
    const negP = new Float64Array(50);
    for (let i = 0; i < 50; i++) {
      negT[i] = i * 1e-4;
      negP[i] = -50;
    }
    const stages = [{ r: 0.5, c: 0.01, tauEst: 0.005, layerLabel: 'Die' }];
    let negPowerRejected = false;
    try {
      simulateCauerZoh(negT, negP, stages, 25);
    } catch {
      negPowerRejected = true;
    }

    const nL = 100;
    const tL = new Float64Array(nL);
    const vL = new Float32Array(nL);
    const iL = new Float32Array(nL);
    for (let i = 0; i < nL; i++) {
      tL[i] = i * 1e-6;
      vL[i] = 40;
      iL[i] = -10; // reverse capacitive return
    }
    const mkNegCh = (id: string, unit: string, vals: Float32Array): WaveformChannel => ({
      id,
      name: id,
      unit,
      color: '#22d3ee',
      visible: true,
      t: tL,
      v: vals,
      fs: 1e6,
      dt: 1e-6,
      isMath: false,
      sourceChannelIds: [],
      metadata: analyzeSamplingQuality(tL),
      vMin: -50,
      vMax: 50,
    });
    const negLoss = computeLossWithDeskewAndEoss(mkNegCh('v', 'V', vL), mkNegCh('i', 'A', iL), stages, {
      deskewNs: 0,
      eossUj: 0,
      rdsOn25Mohm: 10,
      tempCoeffAlphaPerC: 0.004,
      tAmbC: 25,
    });
    const tjNonNegativeClampOk = negLoss.tjMaxC >= 25 && negLoss.energyRawMj < 0;

    results.push({
      name: 'Cauer Orders 1-8 & Non-Negative Thermal Power Conservation',
      passed: exactOrdersOk && negPowerRejected && tjNonNegativeClampOk,
      message: `orders=[${orderCounts.join(',')}], negPowerFailClosed=${negPowerRejected}, lossTjMax=${negLoss.tjMaxC.toFixed(2)}C`,
    });
  } catch (err: any) {
    results.push({
      name: 'Cauer Orders 1-8 & Non-Negative Thermal Power Conservation',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 49: Math Parser Lexer (1+2, 5-2), NaN Safety (/0, sqrt(-1)), Timebase Interpolation & Unit Derivation
  try {
    const tA = new Float64Array([0, 0.1, 0.2, 0.3, 0.4]);
    const vA = new Float32Array([0, 2, 4, 6, 8]);
    const tB = new Float64Array([0, 0.2, 0.4]);
    const vB = new Float32Array([2, 2, 2]);
    const mkMCh = (id: string, name: string, unit: string, tArr: Float64Array, vArr: Float32Array): WaveformChannel => ({
      id,
      name,
      unit,
      color: '#facc15',
      visible: true,
      t: tArr,
      v: vArr,
      fs: 10,
      dt: tArr[1] - tArr[0],
      isMath: false,
      sourceChannelIds: [],
      metadata: analyzeSamplingQuality(tArr),
      vMin: -10,
      vMax: 10,
    });
    const chMap = {
      c1: mkMCh('c1', 'Vbus', 'V', tA, vA),
      c2: mkMCh('c2', 'Ibus', 'A', tB, vB),
      c3: mkMCh('c3', 'Zero', 'V', tA, new Float32Array([0, 0, 0, 0, 0])),
    };
    const ord = ['c1', 'c2', 'c3'];

    const lexAdd = evaluateMathExpression('1+2', chMap, ord);
    const lexSub = evaluateMathExpression('5-2', chMap, ord);
    const divZero = evaluateMathExpression('CH1 / CH3', chMap, ord);
    const negSqrt = evaluateMathExpression('sqrt(-4)', chMap, ord);
    const prod = evaluateMathExpression('CH1 * CH2', chMap, ord);
    const ddt = evaluateMathExpression('deriv(CH1)', chMap, ord);

    const lexOk = lexAdd.v[0] === 3 && lexSub.v[0] === 3;
    const nanOk = Number.isNaN(divZero.v[1]) && Number.isNaN(negSqrt.v[0]);
    const interpOk = Math.abs(prod.v[1] - 4) < 1e-4 && Math.abs(prod.v[3] - 12) < 1e-4;
    const unitOk = prod.unit === 'W' && ddt.unit === 'V/s';

    results.push({
      name: 'Math Parser Lexer (1+2/5-2), NaN Safety, Interpolation & Units',
      passed: lexOk && nanOk && interpOk && unitOk,
      message: `1+2=${lexAdd.v[0]}, 5-2=${lexSub.v[0]}, /0=NaN(${Number.isNaN(divZero.v[1])}), prod[1]=${prod.v[1]} (${prod.unit}), derivUnit=${ddt.unit}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Math Parser Lexer (1+2/5-2), NaN Safety, Interpolation & Units',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 50: Non-Power-of-2 Bluestein FFT + Unit Preservation & Idempotent Filter from refV
  try {
    const fs = 10000;
    const n = 5000; // Non-power-of-2 (previously truncated to 4096)
    const t = new Float64Array(n);
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i / fs;
      v[i] = 3.0 * Math.sin(2 * Math.PI * 250 * t[i]);
    }
    const spec = computeFFT(
      t,
      v,
      fs,
      { range: 'entire', window: 'hann', scale: 'magnitude', zeroPadding: 1, removeDC: false },
      'i_ch',
      'I_phase',
      { sourceUnit: 'A', isUniformSampling: true }
    );
    const fftOk =
      spec.fftSize === 5000 &&
      spec.sourceUnit === 'A' &&
      Math.abs((spec.peaks[0]?.frequency ?? 0) - 250) < 2.0 &&
      Math.abs((spec.peaks[0]?.magnitude ?? 0) - 3.0) < 0.15;

    const fCfg = createDefaultFilterConfig(fs);
    fCfg.algorithm = 'butterworth';
    fCfg.cutoffHz = 500;
    const r1 = applyWaveformFilter(t, v, fCfg);
    const r2 = applyWaveformFilter(t, v, fCfg); // Always recomputing from original refV gives bit-identical output
    let maxDiff = 0;
    for (let i = 0; i < n; i++) maxDiff = Math.max(maxDiff, Math.abs(r1.v[i] - r2.v[i]));

    results.push({
      name: 'Bluestein Non-2^N FFT (5000 pts, Unit A) & Ref-Based Filter Idempotency',
      passed: fftOk && maxDiff < 1e-7,
      message: `fftSize=${spec.fftSize}, peak=${spec.peaks[0]?.frequency?.toFixed(2)}Hz/${spec.peaks[0]?.magnitude?.toFixed(2)}${spec.sourceUnit}, filterMaxDiff=${maxDiff}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Bluestein Non-2^N FFT (5000 pts, Unit A) & Ref-Based Filter Idempotency',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 51: Trapezoidal |V|avg, Variable-Duty Max/Min Duty Cycle & Extensible Custom Metrics
  try {
    // 25% duty cycle period 1, 75% duty cycle period 2, 50% duty cycle period 3 at 1 kHz (fs=100kHz)
    const fs = 100000;
    const n = 316; // Leading low + 3 full rising-to-rising periods + closing rising edge
    const t = new Float64Array(n);
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i / fs;
      if (i < 10) v[i] = -4;
      else if (i < 110) v[i] = i - 10 < 25 ? 4 : -4; // 25% duty, |V|=4 everywhere
      else if (i < 210) v[i] = i - 110 < 75 ? 4 : -4; // 75% duty
      else if (i < 310) v[i] = i - 210 < 50 ? 4 : -4; // 50% duty
      else v[i] = 4; // closing rising edge at i=310
    }
    const mCh: WaveformChannel = {
      id: 'duty_ch',
      name: 'DutyVar',
      unit: 'V',
      color: '#22d3ee',
      visible: true,
      t,
      v,
      fs,
      dt: 1 / fs,
      isMath: false,
      sourceChannelIds: [],
      metadata: analyzeSamplingQuality(t),
      vMin: -5,
      vMax: 5,
    };
    const meas = computeMeasurements(
      mCh,
      'entire',
      { startIndex: 0, endIndex: n - 1 },
      { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
    );
    const dutyBoundsOk =
      meas.maxDutyCycle !== null &&
      meas.minDutyCycle !== null &&
      Math.abs(meas.maxDutyCycle - 75) < 3.0 &&
      Math.abs(meas.minDutyCycle - 25) < 3.0;
    const absMeanOk = meas.absAverage !== null && Math.abs(meas.absAverage - 4.0) < 0.2;

    // Non-uniform trapezoidal check: variable step sizes within <=3x median dt (dense 1V for 0.1s, sparser 0V for 0.3s)
    // Trapezoidal area = 4*0.02 + 0.5*(1+0)*0.02 = 0.09 over 0.40s -> avg = 0.225 (unweighted mean would be 5/11 = 0.455)
    const tNu = new Float64Array([0, 0.02, 0.04, 0.06, 0.08, 0.1, 0.16, 0.22, 0.28, 0.34, 0.4]);
    const vNu = new Float32Array([1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0]);
    const nuCh: WaveformChannel = { ...mCh, id: 'nu', t: tNu, v: vNu, metadata: analyzeSamplingQuality(tNu) };
    const nuMeas = computeMeasurements(
      nuCh,
      'entire',
      { startIndex: 0, endIndex: 10 },
      { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
    );
    const nuTrapOk = nuMeas.average !== null && Math.abs(nuMeas.average - 0.225) < 0.02; // unweighted mean ~0.455

    // Custom metric evaluation ("maxduty - minduty" & "peak / vrms")
    const customSpread = evaluateCustomMeasurement(
      { id: 'c1', label: 'Duty Spread', shortLabel: 'dDuty', expression: 'maxduty - minduty', unitType: 'percent' },
      mCh,
      meas,
      'entire',
      { startIndex: 0, endIndex: n - 1 },
      { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null }
    );
    const customOk = customSpread !== null && Math.abs(customSpread - 50) < 5;

    results.push({
      name: '|V|avg, Max/Min Duty Cycle, Non-Uniform Trapezoid & Custom Metric Test',
      passed: dutyBoundsOk && absMeanOk && nuTrapOk && customOk,
      message: `maxDuty=${meas.maxDutyCycle?.toFixed(1)}%, minDuty=${meas.minDutyCycle?.toFixed(1)}%, |V|avg=${meas.absAverage?.toFixed(2)}V, nuAvg=${nuMeas.average?.toFixed(3)}V, customSpread=${customSpread?.toFixed(1)}%`,
    });
  } catch (err: any) {
    results.push({
      name: '|V|avg, Max/Min Duty Cycle, Non-Uniform Trapezoid & Custom Metric Test',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 50: Adaptive Time Axis Extension for Longer Compare References
  try {
    const tShort = new Float64Array([0, 0.001, 0.002, 0.003, 0.004]); // 4ms
    const vShort = new Float32Array([1, 2, 3, 2, 1]);
    const tLong = new Float64Array([0, 0.001, 0.002, 0.003, 0.004, 0.005, 0.006, 0.007, 0.008, 0.009, 0.01]); // 10ms
    const vLong = new Float32Array(11).fill(2);

    const mkCmpCh = (id: string, tArr: Float64Array, vArr: Float32Array): WaveformChannel => ({
      id,
      name: id,
      unit: 'V',
      color: '#22d3ee',
      visible: true,
      t: tArr,
      v: vArr,
      fs: 1000,
      dt: 0.001,
      isMath: false,
      sourceChannelIds: [],
      metadata: analyzeSamplingQuality(tArr),
      vMin: -5,
      vMax: 5,
    });
    const baseCh = mkCmpCh('base', tShort, vShort);
    const longRefCh = mkCmpCh('longRef', tLong, vLong);
    const mapped = buildMappedReferenceTrace(baseCh, longRefCh, 0.002, false, 1);
    const refInserted: WaveformChannel = { ...baseCh, id: 'cmp_ref', t: mapped.t, v: mapped.v };
    const tab: TabState = {
      id: 'ext_tab',
      fileName: 'ext.csv',
      channels: { base: baseCh, cmp_ref: refInserted },
      drawOrder: ['base', 'cmp_ref'],
      activeChannelId: 'base',
      view: { startIndex: 0, endIndex: tShort.length },
      cursors: { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null },
      annotations: [],
      annotationMode: false,
      annotationsVisible: true,
      isOverlap: true,
      plotMode: 'time',
      fftOptions: { range: 'entire', window: 'hann', scale: 'magnitude', zeroPadding: 1, removeDC: false },
      motorConfig: { rpm: null, polePairs: null, enabled: false },
      triggerConfig: { enabled: false, channelId: 'base', type: 'rising', level: 0, positionPercent: 50 },
      measurementGate: 'view',
      separateView: false,
    };

    const extended = extendTabViewToLongestChannel(tab);
    const bounds = getTabGlobalIndexBounds(tab);
    const passed =
      mapped.t.length === tLong.length &&
      Math.abs(mapped.t[mapped.t.length - 1] - 0.012) < 1e-9 &&
      extended &&
      tab.view.endIndex === bounds.maxIdx &&
      bounds.maxIdx >= 12;

    results.push({
      name: 'Adaptive Compare Time Axis Extension (Preserve Full Duration & Extend View)',
      passed,
      message: `mappedPts=${mapped.t.length}, tMax=${bounds.tMax.toFixed(4)}s, viewEndIdx=${tab.view.endIndex} (base=${tShort.length})`,
    });
  } catch (err: any) {
    results.push({
      name: 'Adaptive Compare Time Axis Extension (Preserve Full Duration & Extend View)',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 51: CSV SI Unit Conversion ("12mV"->0.012V), .graphx Schema Validation & XSS/CSV Formula Escaping
  try {
    const unitV = parseNumericCell('12 mV', 'V');
    const unitMv = parseNumericCell('1.5 V', 'mV');
    const unitA = parseNumericCell('250uA', 'A');
    const siOk =
      Math.abs(unitV - 0.012) < 1e-9 &&
      Math.abs(unitMv - 1500) < 1e-6 &&
      Math.abs(unitA - 0.00025) < 1e-9;

    let rejectedMalformed = false;
    try {
      deserializeSession(JSON.stringify({ version: 4, tabs: [{ id: 't1', channels: { c1: { t: [0, 1], v: [1] } }, drawOrder: ['c1'] }] }));
    } catch {
      rejectedMalformed = true;
    }

    const roundTripTab: TabState = {
      id: 'rt1',
      fileName: 'rt.csv',
      channels: {
        c1: {
          id: 'c1',
          name: 'Vout',
          unit: 'V',
          color: '#facc15',
          visible: true,
          t: new Float64Array([0, 0.01]),
          v: new Float32Array([1, 2]),
          fs: 100,
          dt: 0.01,
          isMath: false,
          sourceChannelIds: [],
          metadata: analyzeSamplingQuality(new Float64Array([0, 0.01])),
          vMin: -5,
          vMax: 5,
        },
      },
      drawOrder: ['c1'],
      activeChannelId: 'c1',
      view: { startIndex: 0, endIndex: 2 },
      cursors: { enabled: false, x1: null, x2: null, y1: null, y2: null, trackingChannel: null },
      annotations: [],
      annotationMode: false,
      annotationsVisible: true,
      isOverlap: true,
      plotMode: 'time',
      fftOptions: { range: 'entire', window: 'hann', scale: 'magnitude', zeroPadding: 1, removeDC: false },
      motorConfig: { rpm: null, polePairs: null, enabled: false },
      triggerConfig: { enabled: false, channelId: 'c1', type: 'rising', level: 0, positionPercent: 50 },
      measurementGate: 'view',
      separateView: false,
      customMeasurements: [{ id: 'cm1', label: 'CF', shortLabel: 'CF', expression: 'peak/vrms', unitType: 'ratio' }],
    };
    const restored = deserializeSession(serializeSession([roundTripTab], 0));
    const rtOk = restored.tabs[0].customMeasurements?.length === 1 && restored.tabs[0].channels.c1.v.length === 2;

    const escapedHtml = escapeHtml('<img src=x onerror="alert(1)">');
    const escapedCsv = escapeCsvCell('=CMD("calc")');
    const escOk = !escapedHtml.includes('<') && escapedCsv.startsWith('"\'=CMD');

    results.push({
      name: 'SI Unit Cell Parsing, .graphx Strict Validation & XSS/CSV Formula Escaping',
      passed: siOk && rejectedMalformed && rtOk && escOk,
      message: `12mV=${unitV}V, 1.5V=${unitMv}mV, malformedRejected=${rejectedMalformed}, roundTripCustom=${rtOk}, escaped=${escOk}`,
    });
  } catch (err: any) {
    results.push({
      name: 'SI Unit Cell Parsing, .graphx Strict Validation & XSS/CSV Formula Escaping',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  // Test 52: Round-2 Fail-Closed Timebase, SOA INDETERMINATE, Loss Incomplete/Preheat, FOC splitFeasible/Qrr, DPT LUT & Single-Shunt Recon
  try {
    const mkTestCh = (id: string, name: string, unit: string, t: Float64Array, v: Float32Array): WaveformChannel => ({
      id,
      name,
      unit,
      color: '#22d3ee',
      visible: true,
      t,
      v,
      fs: 1000,
      dt: 0.001,
      isMath: false,
      sourceChannelIds: [],
      metadata: analyzeSamplingQuality(t),
      vMin: -100,
      vMax: 100,
    });

    // 1. timeSync fail-closed on non-monotonic timestamps
    const syncFail = alignChannelsToCommonTimebase([
      mkTestCh('ts1', 'V1', 'V', new Float64Array([0, 1e-3, 2e-3, 3e-3]), new Float32Array([1, 2, 3, 4])),
      mkTestCh('ts2', 'V2', 'V', new Float64Array([0, 2e-3, 1e-3, 3e-3]), new Float32Array([1, 2, 3, 4])),
    ]);

    // 2. Dynamic SOA INDETERMINATE on partial NaN
    const tSoa = Float64Array.from({ length: 40 }, (_, i) => i * 1e-4);
    const soaIndet = evaluateDynamicSoa(
      mkTestCh('sv', 'Vds', 'V', tSoa, new Float32Array(40).fill(24)),
      mkTestCh('si', 'Ids', 'A', tSoa, Float32Array.from({ length: 40 }, (_, i) => (i === 15 ? Number.NaN : 10))),
      SOA_PRESETS[0],
      { forcedPulseKey: '1ms' }
    );

    // 3. Loss INCOMPLETE on partial NaN + Preheat initialTjC + Pad mode
    const lossInc = computeLossWithDeskewAndEoss(
      mkTestCh('lv1', 'Vds', 'V', tSoa, new Float32Array(40).fill(20)),
      mkTestCh('li1', 'Ids', 'A', tSoa, Float32Array.from({ length: 40 }, (_, i) => (i === 10 ? Number.NaN : 10))),
      [{ r: 1, c: 0.01, tauEst: 0.01, layerLabel: 'Die' }],
      { deskewNs: 0, eossUj: 0, rdsOn25Mohm: 0, tempCoeffAlphaPerC: 0, tAmbC: 25 }
    );
    const lossPre = computeLossWithDeskewAndEoss(
      mkTestCh('lv2', 'Vds', 'V', tSoa, new Float32Array(40).fill(20)),
      mkTestCh('li2', 'Ids', 'A', tSoa, new Float32Array(40).fill(10)),
      [{ r: 1, c: 0.01, tauEst: 0.01, layerLabel: 'Die' }],
      { deskewNs: 0, eossUj: 0, rdsOn25Mohm: 0, tempCoeffAlphaPerC: 0, tAmbC: 25, initialTjC: 60, pathMode: 'pad_ambient' }
    );

    // 4. FOC splitFeasible & eonIncludesQrr
    const badSplit = splitCauerToFocModel([{ r: 0.4, c: 0.05, tauEst: 0.02, layerLabel: 'Single' }], 0.05, {
      pathMode: 'junction_ambient',
      rJcDatasheetOhm: 0.5,
    });
    const demoDpt = generateDptDemoChannels();
    const dptRes = analyzeDoublePulseTest(demoDpt.vgsCh, demoDpt.vdsCh, demoDpt.idsCh);
    const lutPt = interpolateDptSwitchingLoss(
      [
        { id: 'a', vBusV: 40, iLoadA: 20, tjC: 25, rgOhm: 5, eOnUj: 30, eOffUj: 20, qRrNc: 40, eOnSansQrrUj: 25 },
        { id: 'b', vBusV: 80, iLoadA: 40, tjC: 25, rgOhm: 5, eOnUj: 90, eOffUj: 60, qRrNc: 80, eOnSansQrrUj: 75 },
      ],
      60,
      30
    );

    // 5. Single-shunt SVPWM reconstruction
    const nSs = 100;
    const tSs = Float64Array.from({ length: nSs }, (_, i) => i * 1e-4);
    const da = new Float32Array(nSs);
    const db = new Float32Array(nSs);
    const dc = new Float32Array(nSs);
    const idc = new Float32Array(nSs);
    for (let k = 0; k < nSs; k++) {
      const th = 2 * Math.PI * 50 * tSs[k];
      const ia = 15 * Math.sin(th);
      const ib = 15 * Math.sin(th - (2 * Math.PI) / 3);
      const ic = -(ia + ib);
      const va = 0.4 * Math.sin(th);
      const vb = 0.4 * Math.sin(th - (2 * Math.PI) / 3);
      const vc = -(va + vb);
      const vcm = -0.5 * (Math.max(va, vb, vc) + Math.min(va, vb, vc));
      da[k] = 0.5 + va + vcm;
      db[k] = 0.5 + vb + vcm;
      dc[k] = 0.5 + vc + vcm;
      idc[k] = ia * da[k] + ib * db[k] + ic * dc[k];
    }
    const ssRes = reconstructSingleShuntPhaseCurrents(
      mkTestCh('ss_i', 'Idc', 'A', tSs, idc),
      mkTestCh('ss_a', 'Da', '', tSs, da),
      mkTestCh('ss_b', 'Db', '', tSs, db),
      mkTestCh('ss_c', 'Dc', '', tSs, dc),
      { fswHz: 20000, tMinSec: 3e-6 }
    );

    const passed =
      !syncFail.valid &&
      soaIndet.status === 'INDETERMINATE' &&
      !soaIndet.pass &&
      lossInc.incomplete &&
      !lossPre.incomplete &&
      Math.abs(lossPre.tjC[0] - 60) < 1e-3 &&
      lossPre.thermalPathMode === 'pad_ambient' &&
      badSplit.splitFeasible === false &&
      dptRes.eonIncludesQrr === true &&
      lutPt !== null &&
      Math.abs(lutPt.eOnUj - 60) < 1e-5 &&
      ssRes.valid &&
      ssRes.blindCount > 0;

    results.push({
      name: 'Round-2 Audit Guards: Fail-Closed Timebase, SOA INDETERMINATE, Loss Incomplete/Preheat, SplitFeasible, DPT LUT & 1-Shunt Recon',
      passed,
      message: `syncValid=${syncFail.valid}, soa=${soaIndet.status}, lossInc=${lossInc.incomplete}, tj0=${lossPre.tjC[0].toFixed(1)}C, splitFeasible=${badSplit.splitFeasible}, dptQrr=${dptRes.eonIncludesQrr}, ssBlind=${ssRes.blindCount}`,
    });
  } catch (err: any) {
    results.push({
      name: 'Round-2 Audit Guards: Fail-Closed Timebase, SOA INDETERMINATE, Loss Incomplete/Preheat, SplitFeasible, DPT LUT & 1-Shunt Recon',
      passed: false,
      message: `Exception: ${err.message}`,
    });
  }

  return results;
}
