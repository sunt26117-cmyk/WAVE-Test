/**
 * Waveform Viewer Pro - P1 MOSFET Double Pulse Test (DPT) Synchronized Analyzer
 * Evaluates synchronized (Vgs, Vds, Ids) channels to extract:
 * - Turn-Off: E_off (uJ), dv/dt_off, di/dt_off, V_ds_peak, Overshoot (V & %), f_ring_off (MHz)
 * - Turn-On: E_on (uJ), dv/dt_on, di/dt_on, Miller plateau (V_gp, t_miller ns),
 *            Reverse recovery (I_rr_peak A, Q_rr nC, E_rec uJ), f_ring_on (MHz)
 */

import { WaveformChannel } from '../types/models';
import {
  parseSiUnitScale,
  type CossCurvePoint,
  type NonlinearEossCurve,
  type EossCurveEvalResult,
  integrateQossToEossCurve,
  integrateCossToEossCurve,
  evaluatePchipMonotone,
  evaluateNonlinearEossUj,
} from './thermalEngine';

export type { CossCurvePoint, NonlinearEossCurve, EossCurveEvalResult };
export {
  integrateQossToEossCurve,
  integrateCossToEossCurve,
  evaluatePchipMonotone,
  evaluateNonlinearEossUj,
};
import {
  alignChannelsToCommonTimebase,
  DEFAULT_SAMPLING_GAP_FACTOR,
  inspectTimebase,
  isAdaptiveSolverChannel,
  sampleSeriesAtTime,
} from './timeSync';
import { computeChannelMean } from './oscilloscopeScale';
import { analyzeSamplingQuality } from './qualityCheck';

export interface DptEdgeWindow {
  startTime: number;
  endTime: number;
  tStartIdx: number;
  tEndIdx: number;
}

export interface DptAnalysisOptions {
  idsDeskewNs?: number;
  vBusOverrideV?: number;
  tStart?: number;
  tEnd?: number;
  /** Optional switching frequency (Hz) used to compute period-averaged switching power P = E * f_sw.
   *  When omitted, energies are averaged over the full analyzed capture/gate duration T_win (P = E / T_win). */
  avgFswHz?: number;
  /** Optional duty cycle fraction (0..1) used to compute per-cycle conduction energy & average power. */
  dutyCycle?: number;
  /** Optional single-edge dead-time (ns) for half-bridge dead-time loss E_dt = V_sd * I_load * (2 * t_dead). */
  deadTimeNs?: number;
  /** Optional body-diode forward voltage drop V_sd (V), defaults to 0.9 V when deadTimeNs > 0. */
  vsdV?: number;
}

export interface DptAveragedPowerMetrics {
  avgPeriodSec: number;
  avgFreqHz: number;
  avgPeriodSource: 'window' | 'fsw_override';
  pOnAvgW: number;
  pOnSansQrrAvgW: number;
  pOffAvgW: number;
  pSwTotalAvgW: number;
  pRecAvgW: number;
  eCondCycleUj: number;
  pCondAvgW: number;
  condBasis: 'duty_cycle' | 'captured_on_state';
  dutyCycleUsed: number | null;
  eDtCycleUj: number;
  pDtAvgW: number;
  dtBasis: 'params' | 'waveform_diode' | 'none';
  eTotalCycleUj: number;
  pTotalAvgW: number;
}

export interface DptPeriodLossOverrides {
  avgFswHz?: number;
  dutyCycle?: number;
  deadTimeNs?: number;
  vsdV?: number;
}

export function computeDptAveragedPowers(
  energies: {
    eOnUj: number;
    eOnSansQrrUj: number;
    eOffUj: number;
    eSwTotalUj: number;
    eRecUj: number;
    windowDurationSec: number;
    pCondOnInstantW?: number;
    eCondCapturedUj?: number;
    eDtCapturedUj?: number;
    iLoadA?: number;
  },
  avgFswOrOverrides?: number | DptPeriodLossOverrides
): DptAveragedPowerMetrics {
  const ov: DptPeriodLossOverrides =
    typeof avgFswOrOverrides === 'number'
      ? { avgFswHz: avgFswOrOverrides }
      : (avgFswOrOverrides ?? {});
  const useFsw = ov.avgFswHz !== undefined && Number.isFinite(ov.avgFswHz) && ov.avgFswHz > 0;
  const safeWinSec = Number.isFinite(energies.windowDurationSec) && energies.windowDurationSec > 1e-12
    ? energies.windowDurationSec
    : 1e-12;
  const avgPeriodSec = useFsw ? 1 / ov.avgFswHz! : safeWinSec;
  const avgFreqHz = 1 / avgPeriodSec;
  const toW = (eUj: number) => (Number.isFinite(eUj) && eUj > 0 ? (eUj * 1e-6) / avgPeriodSec : 0);

  const pOnAvgW = toW(energies.eOnUj);
  const pOnSansQrrAvgW = toW(energies.eOnSansQrrUj);
  const pOffAvgW = toW(energies.eOffUj);
  const pSwTotalAvgW = toW(energies.eSwTotalUj);
  const pRecAvgW = toW(energies.eRecUj);

  const pCondInstant = Number.isFinite(energies.pCondOnInstantW) && (energies.pCondOnInstantW ?? 0) > 0
    ? energies.pCondOnInstantW!
    : 0;
  const eCondCap = Number.isFinite(energies.eCondCapturedUj) && (energies.eCondCapturedUj ?? 0) > 0
    ? energies.eCondCapturedUj!
    : 0;
  const hasDuty = ov.dutyCycle !== undefined && Number.isFinite(ov.dutyCycle) && ov.dutyCycle >= 0 && ov.dutyCycle <= 1;

  let eCondCycleUj = 0;
  let pCondAvgW = 0;
  let condBasis: 'duty_cycle' | 'captured_on_state' = 'captured_on_state';
  let dutyCycleUsed: number | null = null;
  if (hasDuty && pCondInstant > 0) {
    dutyCycleUsed = ov.dutyCycle!;
    pCondAvgW = pCondInstant * dutyCycleUsed;
    eCondCycleUj = pCondAvgW * avgPeriodSec * 1e6;
    condBasis = 'duty_cycle';
  } else if (eCondCap > 0) {
    eCondCycleUj = eCondCap;
    pCondAvgW = toW(eCondCycleUj);
    condBasis = 'captured_on_state';
  } else if (hasDuty) {
    dutyCycleUsed = ov.dutyCycle!;
    condBasis = 'duty_cycle';
  }

  const iLoadSafe = Number.isFinite(energies.iLoadA) && (energies.iLoadA ?? 0) > 0 ? energies.iLoadA! : 0;
  const eDtCap = Number.isFinite(energies.eDtCapturedUj) && (energies.eDtCapturedUj ?? 0) > 0
    ? energies.eDtCapturedUj!
    : 0;
  const hasDeadTimeParam = ov.deadTimeNs !== undefined && Number.isFinite(ov.deadTimeNs) && ov.deadTimeNs > 0;

  let eDtCycleUj = 0;
  let pDtAvgW = 0;
  let dtBasis: 'params' | 'waveform_diode' | 'none' = 'none';
  if (hasDeadTimeParam && iLoadSafe > 0) {
    const effVsd = ov.vsdV !== undefined && Number.isFinite(ov.vsdV) && ov.vsdV > 0 ? ov.vsdV : 0.9;
    // Half-bridge switching cycle has 2 dead-time commutation intervals (2 * t_dead)
    eDtCycleUj = effVsd * iLoadSafe * (2 * ov.deadTimeNs! * 1e-9) * 1e6;
    pDtAvgW = toW(eDtCycleUj);
    dtBasis = 'params';
  } else if (eDtCap > 1e-9) {
    eDtCycleUj = eDtCap;
    pDtAvgW = toW(eDtCycleUj);
    dtBasis = 'waveform_diode';
  }

  const eTotalCycleUj = (Number.isFinite(energies.eSwTotalUj) ? Math.max(0, energies.eSwTotalUj) : 0) + eCondCycleUj + eDtCycleUj;
  const pTotalAvgW = pSwTotalAvgW + pCondAvgW + pDtAvgW;

  return {
    avgPeriodSec,
    avgFreqHz,
    avgPeriodSource: useFsw ? 'fsw_override' : 'window',
    pOnAvgW,
    pOnSansQrrAvgW,
    pOffAvgW,
    pSwTotalAvgW,
    pRecAvgW,
    eCondCycleUj,
    pCondAvgW,
    condBasis,
    dutyCycleUsed,
    eDtCycleUj,
    pDtAvgW,
    dtBasis,
    eTotalCycleUj,
    pTotalAvgW,
  };
}

export interface DptAnalysisResult {
  valid: boolean;
  warnings: string[];
  time: Float64Array;
  vgs: Float32Array;
  vds: Float32Array;
  ids: Float32Array;

  vBusSteadyV: number;
  iLoadA: number;
  vgsHighV: number;
  vgsLowV: number;

  // Turn-off metrics
  hasTurnOff: boolean;
  offWindow: DptEdgeWindow | null;
  eOffUj: number;
  dvDtOffVPerUs: number;
  diDtOffAPerUs: number;
  vdsPeakV: number;
  overshootV: number;
  overshootPct: number;
  fRingOffMHz: number | null;
  vMillerOffV: number | null;
  tMillerOffNs: number | null;

  // Turn-on + Reverse recovery + Miller plateau metrics
  hasTurnOn: boolean;
  onWindow: DptEdgeWindow | null;
  eOnUj: number;
  eOnSansQrrUj: number;
  eRecChannelInEonUj: number;
  dvDtOnVPerUs: number;
  diDtOnAPerUs: number;
  vMillerPlateauV: number | null;
  tMillerNs: number | null;
  vMillerOnV: number | null;
  tMillerOnNs: number | null;
  iRrPeakA: number;
  qRrNc: number;
  eRecUj: number;
  fRingOnMHz: number | null;

  eSwTotalUj: number;
  eSwTotalSansQrrUj: number;
  eonIncludesQrr: boolean;

  // Settled conduction & raw captured Cond/DT basis
  vdsOnSettledV: number;
  rdsOnEstMohm: number;
  pCondOnInstantW: number;
  eCondCapturedUj: number;
  eDtCapturedUj: number;

  // Whole-period averaged power metrics (P = E / T)
  windowDurationSec: number;
  avgPeriodSec: number;
  avgFreqHz: number;
  avgPeriodSource: 'window' | 'fsw_override';
  pOnAvgW: number;
  pOnSansQrrAvgW: number;
  pOffAvgW: number;
  pSwTotalAvgW: number;
  pRecAvgW: number;
  eCondCycleUj: number;
  pCondAvgW: number;
  condBasis: 'duty_cycle' | 'captured_on_state';
  dutyCycleUsed: number | null;
  eDtCycleUj: number;
  pDtAvgW: number;
  dtBasis: 'params' | 'waveform_diode' | 'none';
  eTotalCycleUj: number;
  pTotalAvgW: number;
}

export interface DptOperatingPoint {
  id: string;
  vBusV: number;
  iLoadA: number;
  tjC: number;
  rgOhm: number;
  rgOnOhm?: number;
  rgOffOhm?: number;
  eOnUj: number;
  eOffUj: number;
  qRrNc: number;
  eOnSansQrrUj?: number;
}

export type DptLutStatus =
  | 'VALID'
  | 'INSUFFICIENT_LUT'
  | 'OUT_OF_RANGE'
  | 'INVALID_DATA'
  | 'NON_CONVERGED';

export type DptParameterProvenance = 'measured' | 'model_estimated' | 'design_specified' | 'assumed';

export type DptAxisName = 'Vbus' | 'Iload' | 'Tj' | 'Rg';

export interface DptOperatingCondition {
  vBusV: number;
  iLoadA: number;
  tjC?: number;
  rgOhm?: number;
  rgOnOhm?: number;
  rgOffOhm?: number;
  tjProvenance?: DptParameterProvenance;
  rgProvenance?: DptParameterProvenance;
}

export interface DptLutInterpolationResult {
  status: DptLutStatus;
  method:
    | '4d_multilinear_grid'
    | '4d_simplex_barycentric'
    | 'reduced_dim_interpolated'
    | 'single_point_scaled'
    | 'invalid';
  eOnUj: number;
  eOffUj: number;
  eSwTotalUj: number;
  qRrNc: number;
  eOnSansQrrUj: number;
  extrapolated: boolean;
  vRange: [number, number];
  iRange: [number, number];
  tjRange: [number, number];
  rgRange: [number, number];
  rgOnRange: [number, number];
  rgOffRange: [number, number];
  activeDimensions: DptAxisName[];
  collapsedDimensions: DptAxisName[];
  outOfRangeAxes: DptAxisName[];
  tjProvenance: DptParameterProvenance;
  rgProvenance: DptParameterProvenance;
  warnings: string[];
}

function solveSmallLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  if (n === 0) return [];
  const mat = A.map((row) => [...row]);
  const rhs = [...b];
  for (let col = 0; col < n; col++) {
    let piv = col;
    let maxAbs = Math.abs(mat[col][col]);
    for (let r = col + 1; r < n; r++) {
      const av = Math.abs(mat[r][col]);
      if (av > maxAbs) {
        maxAbs = av;
        piv = r;
      }
    }
    if (!Number.isFinite(maxAbs) || maxAbs < 1e-12) return null;
    if (piv !== col) {
      const tmp = mat[col];
      mat[col] = mat[piv];
      mat[piv] = tmp;
      const tb = rhs[col];
      rhs[col] = rhs[piv];
      rhs[piv] = tb;
    }
    const diag = mat[col][col];
    for (let r = col + 1; r < n; r++) {
      const f = mat[r][col] / diag;
      if (f === 0) continue;
      for (let c = col; c < n; c++) mat[r][c] -= f * mat[col][c];
      rhs[r] -= f * rhs[col];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = rhs[r];
    for (let c = r + 1; c < n; c++) s -= mat[r][c] * x[c];
    x[r] = s / mat[r][r];
    if (!Number.isFinite(x[r])) return null;
  }
  return x;
}

interface Clean4DPoint {
  coords: [number, number, number, number]; // [vBusV, iLoadA, tjC, rgVal]
  eOnUj: number;
  eOffUj: number;
  qRrNc: number;
  eOnSansQrrUj: number;
}

function uniqueSortedLevels(vals: number[], eps: number): number[] {
  const sorted = [...vals].sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length === 0 || Math.abs(v - out[out.length - 1]) > eps) {
      out.push(v);
    }
  }
  return out;
}

function evaluate4DScalarChannel(
  pts: Clean4DPoint[],
  target: [number, number, number, number],
  activeIdx: number[],
  axisRanges: Array<[number, number]>,
  valueGetter: (p: Clean4DPoint) => number
): { value: number; method: 'grid' | 'simplex' | 'idw_fallback'; enclosed: boolean } {
  const d = activeIdx.length;
  if (d === 0) {
    let sum = 0;
    for (const p of pts) sum += valueGetter(p);
    return { value: sum / Math.max(1, pts.length), method: 'grid', enclosed: true };
  }

  // Normalize active coordinates to [0, 1] over LUT bounding box
  const scaleCoord = (val: number, ax: number) => {
    const [mn, mx] = axisRanges[ax];
    const span = Math.max(1e-9, mx - mn);
    return (val - mn) / span;
  };
  const qNorm = activeIdx.map((ax) => scaleCoord(target[ax], ax));
  const ptsNorm = pts.map((p) => activeIdx.map((ax) => scaleCoord(p.coords[ax], ax)));

  // 1) Try exact d-dimensional multilinear hypercube grid interpolation
  const levelsPerAxis = activeIdx.map((ax) => {
    const [mn, mx] = axisRanges[ax];
    const eps = Math.max(1e-6, (mx - mn) * 1e-4);
    return uniqueSortedLevels(
      pts.map((p) => p.coords[ax]),
      eps
    );
  });

  const bracketPerAxis = levelsPerAxis.map((lvls, k) => {
    const q = target[activeIdx[k]];
    const clampedQ = Math.max(lvls[0], Math.min(lvls[lvls.length - 1], q));
    let hi = 1;
    while (hi < lvls.length - 1 && lvls[hi] < clampedQ) hi++;
    const lo = Math.max(0, hi - 1);
    const v0 = lvls[lo];
    const v1 = lvls[hi];
    const frac = Math.abs(v1 - v0) > 1e-12 ? (clampedQ - v0) / (v1 - v0) : 0;
    return { v0, v1, frac: Math.max(0, Math.min(1, frac)), tol: Math.max(1e-6, (axisRanges[activeIdx[k]][1] - axisRanges[activeIdx[k]][0]) * 1e-3) };
  });

  const cornerCount = 1 << d;
  const cornerVals: number[] = [];
  let gridComplete = true;
  for (let mask = 0; mask < cornerCount; mask++) {
    let foundSum = 0;
    let foundCnt = 0;
    for (const p of pts) {
      let match = true;
      for (let k = 0; k < d; k++) {
        const b = bracketPerAxis[k];
        const expected = (mask & (1 << k)) !== 0 ? b.v1 : b.v0;
        if (Math.abs(p.coords[activeIdx[k]] - expected) > b.tol) {
          match = false;
          break;
        }
      }
      if (match) {
        foundSum += valueGetter(p);
        foundCnt++;
      }
    }
    if (foundCnt === 0) {
      gridComplete = false;
      break;
    }
    cornerVals.push(foundSum / foundCnt);
  }

  if (gridComplete) {
    let val = 0;
    for (let mask = 0; mask < cornerCount; mask++) {
      let w = 1;
      for (let k = 0; k < d; k++) {
        const f = bracketPerAxis[k].frac;
        w *= (mask & (1 << k)) !== 0 ? f : 1 - f;
      }
      val += w * cornerVals[mask];
    }
    return { value: Math.max(0, val), method: 'grid', enclosed: true };
  }

  // Check exact / near-exact point hit
  const distSqList = pts.map((p, idx) => {
    let d2 = 0;
    for (let k = 0; k < d; k++) {
      const diff = ptsNorm[idx][k] - qNorm[k];
      d2 += diff * diff;
    }
    return { idx, d2, val: valueGetter(p) };
  });
  distSqList.sort((a, b) => a.d2 - b.d2);
  if (distSqList[0].d2 < 1e-12) {
    return { value: Math.max(0, distSqList[0].val), method: 'simplex', enclosed: true };
  }

  // 2) Try simplex barycentric interpolation over enclosing non-degenerate (m+1)-simplex
  // Also handles lower-dimensional affine subspaces (e.g. 2 points in 2D Vbus-Iload diagonal)
  const poolSize = Math.min(pts.length, Math.max(8, 2 * d + 4));
  const pool = distSqList.slice(0, poolSize).map((item) => item.idx);

  const trySimplexDim = (subDim: number): { value: number; enclosed: boolean } | null => {
    const need = subDim + 1;
    if (pool.length < need) return null;
    const picked: number[] = [];
    const maxSearch = Math.min(pool.length, 10);

    const searchCombos = (start: number): { value: number; enclosed: boolean } | null => {
      if (picked.length === need) {
        if (subDim === d) {
          const mat: number[][] = Array.from({ length: need }, (_, r) =>
            picked.map((pIdx) => (r === 0 ? 1 : ptsNorm[pIdx][r - 1]))
          );
          const rhs = [1, ...qNorm];
          const lambdas = solveSmallLinearSystem(mat, rhs);
          if (lambdas && lambdas.every((l) => l >= -1e-5 && l <= 1 + 1e-5)) {
            let v = 0;
            for (let j = 0; j < need; j++) v += lambdas[j] * valueGetter(pts[picked[j]]);
            return { value: Math.max(0, v), enclosed: true };
          }
        } else if (subDim === 1 && need === 2) {
          // 1D line segment projection between two nearest distinct points
          const a = ptsNorm[picked[0]];
          const b = ptsNorm[picked[1]];
          let ab2 = 0;
          let aqAb = 0;
          for (let k = 0; k < d; k++) {
            const abk = b[k] - a[k];
            ab2 += abk * abk;
            aqAb += (qNorm[k] - a[k]) * abk;
          }
          if (ab2 > 1e-10) {
            const t = aqAb / ab2;
            let perp2 = 0;
            for (let k = 0; k < d; k++) {
              const proj = a[k] + t * (b[k] - a[k]);
              const diff = qNorm[k] - proj;
              perp2 += diff * diff;
            }
            if (perp2 < 1e-6 && t >= -1e-5 && t <= 1 + 1e-5) {
              const tc = Math.max(0, Math.min(1, t));
              const v = (1 - tc) * valueGetter(pts[picked[0]]) + tc * valueGetter(pts[picked[1]]);
              return { value: Math.max(0, v), enclosed: true };
            }
          }
        }
        return null;
      }
      for (let i = start; i <= maxSearch - (need - picked.length); i++) {
        picked.push(pool[i]);
        const hit = searchCombos(i + 1);
        if (hit) return hit;
        picked.pop();
      }
      return null;
    };

    return searchCombos(0);
  };

  const fullSimplex = trySimplexDim(d);
  if (fullSimplex) {
    return { value: fullSimplex.value, method: 'simplex', enclosed: true };
  }
  if (d >= 2) {
    const colinearSeg = trySimplexDim(1);
    if (colinearSeg) {
      return { value: colinearSeg.value, method: 'simplex', enclosed: true };
    }
  }

  // 3) Bounded IDW fallback across k nearest neighbors for out-of-hull / sparse query
  const kUse = Math.min(distSqList.length, Math.max(2, d + 2));
  let wSum = 0;
  let acc = 0;
  for (let i = 0; i < kUse; i++) {
    const w = 1 / (distSqList[i].d2 + 1e-6);
    wSum += w;
    acc += w * distSqList[i].val;
  }
  return {
    value: Math.max(0, acc / Math.max(1e-12, wSum)),
    method: 'idw_fallback',
    enclosed: false,
  };
}

/**
 * True 4D DPT switching loss interpolation across (Vbus, Iload, Tj, Rg).
 * - Uses exact d-dimensional multilinear interpolation when enclosing tensor-grid hypercube exists.
 * - Uses affine/simplex barycentric interpolation for scattered irregular LUT points.
 * - Evaluates Turn-On (Eon, Qrr) with rgOnOhm and Turn-Off (Eoff) with rgOffOhm separately.
 * - Reports missing/collapsed dimensions, out-of-range extrapolation, and parameter provenance explicitly.
 */
export function interpolateDptSwitchingLoss(
  lut: DptOperatingPoint[],
  vBusOrCond: number | DptOperatingCondition,
  iLoadTargetA?: number
): DptLutInterpolationResult | null {
  if (!lut || lut.length === 0) return null;

  // Use an explicit numeric/object branch so TS 7's stricter union narrowing
  // does not retain DptOperatingCondition in the numeric vBusV assignment.
  const cond: DptOperatingCondition = typeof vBusOrCond === 'number'
    ? {
        vBusV: vBusOrCond,
        iLoadA: iLoadTargetA ?? 0,
        tjProvenance: 'assumed',
        rgProvenance: 'assumed',
      }
    : vBusOrCond;

  const vSafe = Math.max(0, Number.isFinite(cond.vBusV) ? cond.vBusV : 0);
  const iSafe = Math.max(0, Number.isFinite(cond.iLoadA) ? cond.iLoadA : 0);
  const tjKnown = cond.tjC !== undefined && Number.isFinite(cond.tjC);
  const rgOnKnown = (cond.rgOnOhm ?? cond.rgOhm) !== undefined && Number.isFinite(cond.rgOnOhm ?? cond.rgOhm);
  const rgOffKnown = (cond.rgOffOhm ?? cond.rgOhm) !== undefined && Number.isFinite(cond.rgOffOhm ?? cond.rgOhm);
  const tjProvenance: DptParameterProvenance = cond.tjProvenance ?? 'assumed';
  // A numeric Rg entry is not automatically a measurement. It must have an
  // explicit provenance, and both turn-on/off values must be present before the
  // Rg axis can be treated as a known operating condition.
  const rgProvenance: DptParameterProvenance =
    rgOnKnown && rgOffKnown ? (cond.rgProvenance ?? 'assumed') : 'assumed';

  for (const pt of lut) {
    if (
      !Number.isFinite(pt.vBusV) ||
      pt.vBusV <= 0 ||
      !Number.isFinite(pt.iLoadA) ||
      pt.iLoadA < 0 ||
      !Number.isFinite(pt.tjC) ||
      !Number.isFinite(pt.rgOhm) ||
      pt.rgOhm < 0 ||
      !Number.isFinite(pt.eOnUj) ||
      pt.eOnUj < 0 ||
      !Number.isFinite(pt.eOffUj) ||
      pt.eOffUj < 0 ||
      !Number.isFinite(pt.qRrNc) ||
      pt.qRrNc < 0
    ) {
      return {
        status: 'INVALID_DATA',
        method: 'invalid',
        eOnUj: Number.NaN,
        eOffUj: Number.NaN,
        eSwTotalUj: Number.NaN,
        qRrNc: Number.NaN,
        eOnSansQrrUj: Number.NaN,
        extrapolated: true,
        vRange: [0, 0],
        iRange: [0, 0],
        tjRange: [0, 0],
        rgRange: [0, 0],
        rgOnRange: [0, 0],
        rgOffRange: [0, 0],
        activeDimensions: [],
        collapsedDimensions: ['Vbus', 'Iload', 'Tj', 'Rg'],
        outOfRangeAxes: [],
        tjProvenance,
        rgProvenance,
        warnings: ['DPT LUT 包含非法负值、非正 Vbus 或 NaN/Inf 字段，已拒绝插值。'],
      };
    }
  }

  let vMin = Infinity;
  let vMax = -Infinity;
  let iMin = Infinity;
  let iMax = -Infinity;
  let tjMin = Infinity;
  let tjMax = -Infinity;
  let rgMin = Infinity;
  let rgMax = -Infinity;
  let rgOnMin = Infinity;
  let rgOnMax = -Infinity;
  let rgOffMin = Infinity;
  let rgOffMax = -Infinity;
  for (const pt of lut) {
    const rgOn = pt.rgOnOhm ?? pt.rgOhm;
    const rgOff = pt.rgOffOhm ?? pt.rgOhm;
    if (pt.vBusV < vMin) vMin = pt.vBusV;
    if (pt.vBusV > vMax) vMax = pt.vBusV;
    if (pt.iLoadA < iMin) iMin = pt.iLoadA;
    if (pt.iLoadA > iMax) iMax = pt.iLoadA;
    if (pt.tjC < tjMin) tjMin = pt.tjC;
    if (pt.tjC > tjMax) tjMax = pt.tjC;
    rgOnMin = Math.min(rgOnMin, rgOn);
    rgOnMax = Math.max(rgOnMax, rgOn);
    rgOffMin = Math.min(rgOffMin, rgOff);
    rgOffMax = Math.max(rgOffMax, rgOff);
  }
  rgMin = Math.min(rgOnMin, rgOffMin);
  rgMax = Math.max(rgOnMax, rgOffMax);

  const tjTarget = tjKnown ? cond.tjC! : 0.5 * (tjMin + tjMax);
  // Rg_on and Rg_off are independent physical coordinates. Do not use the
  // difference between a fixed Rg_on and a fixed Rg_off to invent an active axis.
  const rgOnDefaultMid = 0.5 * (rgOnMin + rgOnMax);
  const rgOffDefaultMid = 0.5 * (rgOffMin + rgOffMax);
  const rgOnTarget = rgOnKnown ? Math.max(0, (cond.rgOnOhm ?? cond.rgOhm)!) : rgOnDefaultMid;
  const rgOffTarget = rgOffKnown ? Math.max(0, (cond.rgOffOhm ?? cond.rgOhm)!) : rgOffDefaultMid;

  const axisNames: DptAxisName[] = ['Vbus', 'Iload', 'Tj', 'Rg'];
  const baseAxisRanges: Array<[number, number]> = [[vMin, vMax], [iMin, iMax], [tjMin, tjMax]];
  const axisRangesOn: Array<[number, number]> = [...baseAxisRanges, [rgOnMin, rgOnMax]];
  const axisRangesOff: Array<[number, number]> = [...baseAxisRanges, [rgOffMin, rgOffMax]];
  const baseActiveIdx: number[] = [];
  const collapsedDimensions: DptAxisName[] = [];
  baseAxisRanges.forEach(([mn, mx], idx) => {
    const tol = idx === 2 ? 0.5 : 1e-4;
    if (mx - mn > tol) baseActiveIdx.push(idx);
    else collapsedDimensions.push(axisNames[idx]);
  });
  const rgOnActive = rgOnMax - rgOnMin > 0.05;
  const rgOffActive = rgOffMax - rgOffMin > 0.05;
  const activeIdxOn = [...baseActiveIdx, ...(rgOnActive ? [3] : [])];
  const activeIdxOff = [...baseActiveIdx, ...(rgOffActive ? [3] : [])];
  const activeDimensions = [...baseActiveIdx.map((idx) => axisNames[idx]), ...(rgOnActive || rgOffActive ? ['Rg' as const] : [])];
  if (!rgOnActive && !rgOffActive) collapsedDimensions.push('Rg');

  const outOfRangeAxes: DptAxisName[] = [];
  if (vSafe < vMin - 1e-6 || vSafe > vMax + 1e-6) outOfRangeAxes.push('Vbus');
  if (iSafe < iMin - 1e-6 || iSafe > iMax + 1e-6) outOfRangeAxes.push('Iload');
  if (tjTarget < tjMin - 0.1 || tjTarget > tjMax + 0.1) outOfRangeAxes.push('Tj');
  if (
    rgOnTarget < rgOnMin - 1e-4 ||
    rgOnTarget > rgOnMax + 1e-4 ||
    rgOffTarget < rgOffMin - 1e-4 ||
    rgOffTarget > rgOffMax + 1e-4
  ) {
    outOfRangeAxes.push('Rg');
  }

  const warnings: string[] = [];
  if (collapsedDimensions.length > 0) {
    warnings.push(
      `DPT LUT 缺少 ${collapsedDimensions.join(' / ')} 维度的多点变化（已退化为常数轴），无法反映这些维度变化引起的开关损耗漂移。`
    );
  }
  if (tjProvenance === 'assumed' && activeDimensions.includes('Tj')) {
    warnings.push('DPT LUT 查询中的结温 Tj 未由闭环求解器或传感器实测提供，当前按默认假设中值代入。');
  }
  if (rgProvenance === 'assumed' && activeDimensions.includes('Rg')) {
    warnings.push('DPT LUT 查询中的门极电阻 Rg 未显式输入，当前分别按 Rg_on / Rg_off 各自范围中值代入。');
  }
  if (rgOnActive !== rgOffActive) {
    warnings.push(`DPT LUT 的 Rg_on 与 Rg_off 变化维度不对称：Rg_on ${rgOnActive ? '有变化' : '为单值轴'}，Rg_off ${rgOffActive ? '有变化' : '为单值轴'}；两者将分别插值，单值侧只适用于对应实测电阻。`);
  }

  if (lut.length === 1) {
    const p = lut[0];
    const vRatio = vSafe / Math.max(1e-3, p.vBusV);
    const iRatio = iSafe / Math.max(1e-3, p.iLoadA);
    const eOnUj = p.eOnUj * vRatio * iRatio;
    const eOffUj = p.eOffUj * vRatio * iRatio;
    const eOnSansQrrUj = (p.eOnSansQrrUj ?? p.eOnUj) * vRatio * iRatio;
    const extrapolated =
      Math.abs(vSafe - p.vBusV) > 0.05 * Math.max(1, p.vBusV) ||
      Math.abs(iSafe - p.iLoadA) > 0.05 * Math.max(1, p.iLoadA);
    warnings.push('DPT LUT 仅含 1 个工作点 (INSUFFICIENT_LUT)，结果仅为按 Vbus·Iload 线性缩放的近似值。');
    return {
      status: 'INSUFFICIENT_LUT',
      method: 'single_point_scaled',
      eOnUj,
      eOffUj,
      eSwTotalUj: eOnUj + eOffUj,
      qRrNc: p.qRrNc * iRatio,
      eOnSansQrrUj,
      extrapolated,
      vRange: [p.vBusV, p.vBusV],
      iRange: [p.iLoadA, p.iLoadA],
      tjRange: [p.tjC, p.tjC],
      rgRange: [Math.min(p.rgOnOhm ?? p.rgOhm, p.rgOffOhm ?? p.rgOhm), Math.max(p.rgOnOhm ?? p.rgOhm, p.rgOffOhm ?? p.rgOhm)],
      rgOnRange: [p.rgOnOhm ?? p.rgOhm, p.rgOnOhm ?? p.rgOhm],
      rgOffRange: [p.rgOffOhm ?? p.rgOhm, p.rgOffOhm ?? p.rgOhm],
      activeDimensions,
      collapsedDimensions,
      outOfRangeAxes,
      tjProvenance,
      rgProvenance,
      warnings,
    };
  }

  const iEval = iSafe < iMin && iMin > 1e-6 ? iMin : iSafe;
  const lowCurrentScale = iSafe < iMin && iMin > 1e-6 ? iSafe / iMin : 1;

  // Build separate 4D point clouds for Turn-On (Rg_on) and Turn-Off (Rg_off)
  const ptsOn: Clean4DPoint[] = lut.map((pt) => ({
    coords: [pt.vBusV, pt.iLoadA, pt.tjC, pt.rgOnOhm ?? pt.rgOhm],
    eOnUj: pt.eOnUj,
    eOffUj: pt.eOffUj,
    qRrNc: pt.qRrNc,
    eOnSansQrrUj: pt.eOnSansQrrUj ?? pt.eOnUj,
  }));
  const ptsOff: Clean4DPoint[] = lut.map((pt) => ({
    coords: [pt.vBusV, pt.iLoadA, pt.tjC, pt.rgOffOhm ?? pt.rgOhm],
    eOnUj: pt.eOnUj,
    eOffUj: pt.eOffUj,
    qRrNc: pt.qRrNc,
    eOnSansQrrUj: pt.eOnSansQrrUj ?? pt.eOnUj,
  }));

  // Evaluate channels cleanly
  const vClamped = Math.max(vMin, Math.min(vMax, vSafe));
  const iClamped = Math.max(iMin, Math.min(iMax, iEval));
  const tjClamped = Math.max(tjMin, Math.min(tjMax, tjTarget));
  const rgOnClamped = Math.max(rgOnMin, Math.min(rgOnMax, rgOnTarget));
  const rgOffClamped = Math.max(rgOffMin, Math.min(rgOffMax, rgOffTarget));

  const qOn: [number, number, number, number] = [vClamped, iClamped, tjClamped, rgOnClamped];
  const qOff: [number, number, number, number] = [vClamped, iClamped, tjClamped, rgOffClamped];

  const onRes = evaluate4DScalarChannel(ptsOn, qOn, activeIdxOn, axisRangesOn, (p) => p.eOnUj);
  const onSansRes = evaluate4DScalarChannel(ptsOn, qOn, activeIdxOn, axisRangesOn, (p) => p.eOnSansQrrUj);
  const qrrRes = evaluate4DScalarChannel(ptsOn, qOn, activeIdxOn, axisRangesOn, (p) => p.qRrNc);
  const offRes = evaluate4DScalarChannel(ptsOff, qOff, activeIdxOff, axisRangesOff, (p) => p.eOffUj);

  // If strictly above Vmax or Imax (non-zero side out-of-range), gently scale beyond boundary by V/I ratio vs boundary evaluation
  const vHiScale = vSafe > vMax && vMax > 1e-6 ? vSafe / vMax : 1;
  const iHiScale = iSafe > iMax && iMax > 1e-6 ? iSafe / iMax : 1;
  const vLoScale = vSafe < vMin && vMin > 1e-6 ? vSafe / vMin : 1;
  const scaleOut = vLoScale * vHiScale * lowCurrentScale * iHiScale;

  const eOnUj = onRes.value * scaleOut;
  const eOffUj = offRes.value * scaleOut;
  const eOnSansQrrUj = onSansRes.value * scaleOut;
  const qRrNc = qrrRes.value * lowCurrentScale * iHiScale;

  const outsideConvex = outOfRangeAxes.length > 0 || !onRes.enclosed || !offRes.enclosed;
  if (outsideConvex) {
    warnings.push(
      outOfRangeAxes.length > 0
        ? `查询工况在 [${outOfRangeAxes.join(', ')}] 维度超出 DPT LUT 实测范围 (OUT_OF_RANGE)，当前采用边界约束与比例外推。`
        : '查询工况位于 DPT LUT 实测散点凸包外 (OUT_OF_RANGE)，采用最近邻凸权重近似。'
    );
  }

  let method: DptLutInterpolationResult['method'] = '4d_simplex_barycentric';
  const maxActiveDimensionCount = Math.max(activeIdxOn.length, activeIdxOff.length);
  if (maxActiveDimensionCount < 4 && (onRes.method === 'grid' || onRes.method === 'simplex')) {
    method = maxActiveDimensionCount <= 2 ? 'reduced_dim_interpolated' : onRes.method === 'grid' ? '4d_multilinear_grid' : '4d_simplex_barycentric';
  } else if (onRes.method === 'grid' && offRes.method === 'grid') {
    method = '4d_multilinear_grid';
  }

  const status: DptLutStatus = outsideConvex
    ? 'OUT_OF_RANGE'
    : collapsedDimensions.length > 0
      ? 'INSUFFICIENT_LUT'
      : 'VALID';
  if (!outsideConvex && collapsedDimensions.length > 0) {
    warnings.push(
      `DPT LUT 仅覆盖 ${activeDimensions.join('×') || '无'} 维度，缺少 ${collapsedDimensions.join('、')} 维度的数据变化；可用于有限条件估算，但不可作为完整四维损耗模型的签核依据。`
    );
  }

  return {
    status,
    method,
    eOnUj,
    eOffUj,
    eSwTotalUj: eOnUj + eOffUj,
    qRrNc,
    eOnSansQrrUj,
    extrapolated: outsideConvex,
    vRange: [vMin, vMax],
    iRange: [iMin, iMax],
    tjRange: [tjMin, tjMax],
    rgRange: [rgMin, rgMax],
    rgOnRange: [rgOnMin, rgOnMax],
    rgOffRange: [rgOffMin, rgOffMax],
    activeDimensions,
    collapsedDimensions,
    outOfRangeAxes,
    tjProvenance,
    rgProvenance,
    warnings,
  };
}

// MT-04 Nonlinear Eoss(V)/Qoss(V)/Coss(V) helpers are defined in thermalEngine.ts and re-exported above.

function estimateRingingFreqMHz(time: Float64Array, sig: Float32Array, idx0: number, idx1: number): number | null {
  const n = idx1 - idx0 + 1;
  if (n < 10) return null;
  let sum = 0;
  for (let i = idx0; i <= idx1; i++) sum += sig[i];
  const mean = sum / n;
  let maxAmp = 0;
  for (let i = idx0; i <= idx1; i++) {
    const a = Math.abs(sig[i] - mean);
    if (a > maxAmp) maxAmp = a;
  }
  if (maxAmp < 1e-3) return null;

  const crossings: number[] = [];
  const hyst = maxAmp * 0.08;
  let state = sig[idx0] - mean >= 0 ? 1 : -1;
  for (let i = idx0 + 1; i <= idx1; i++) {
    const dPrev = sig[i - 1] - mean;
    const dCurr = sig[i] - mean;
    if (state === -1 && dCurr > hyst) {
      const den = dCurr - dPrev;
      const frac = Math.abs(den) > 1e-12 ? (0 - dPrev) / den : 0.5;
      crossings.push(time[i - 1] + Math.max(0, Math.min(1, frac)) * (time[i] - time[i - 1]));
      state = 1;
    } else if (state === 1 && dCurr < -hyst) {
      state = -1;
    }
  }
  if (crossings.length < 2) return null;
  const periods: number[] = [];
  for (let k = 1; k < crossings.length; k++) {
    const p = crossings[k] - crossings[k - 1];
    if (p > 1e-11) periods.push(p);
  }
  if (periods.length === 0) return null;
  periods.sort((a, b) => a - b);
  const medP = periods[periods.length >> 1];
  const fMHz = 1 / (medP * 1e6);
  return Number.isFinite(fMHz) && fMHz > 0.05 && fMHz < 2000 ? fMHz : null;
}

function linearCrossingTime(
  time: Float64Array,
  arr: Float32Array,
  i0: number,
  i1: number,
  level: number,
  rising: boolean
): number | null {
  for (let i = Math.max(1, i0); i <= i1; i++) {
    const a = arr[i - 1];
    const b = arr[i];
    if (rising ? a <= level && b >= level : a >= level && b <= level) {
      const den = b - a;
      const frac = Math.abs(den) > 1e-12 ? (level - a) / den : 0;
      return time[i - 1] + Math.max(0, Math.min(1, frac)) * (time[i] - time[i - 1]);
    }
  }
  return null;
}

function weightedMedian(values: number[], weights: number[]): number {
  const n = Math.min(values.length, weights.length);
  if (n === 0) return Number.NaN;
  const pairs: Array<{ v: number; w: number }> = [];
  let totalW = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    const w = weights[i];
    if (Number.isFinite(v) && Number.isFinite(w) && w > 0) {
      pairs.push({ v, w });
      totalW += w;
    }
  }
  if (pairs.length === 0 || totalW <= 0) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    return sorted.length > 0 ? sorted[sorted.length >> 1] : Number.NaN;
  }
  pairs.sort((a, b) => a.v - b.v);
  let acc = 0;
  const half = 0.5 * totalW;
  for (let i = 0; i < pairs.length; i++) {
    acc += pairs[i].w;
    if (acc >= half) return pairs[i].v;
  }
  return pairs[pairs.length - 1].v;
}

/**
 * Extracts MOSFET Miller plateau voltage (V_gp) and duration (t_miller) strictly aligned to
 * the active Vds transition (significant |dVds/dt|) where |dVgs/dt| flattens toward zero.
 * Uses time-weighted median over the flat aligned segment so gate overshoot, ringing,
 * post-Miller high-rail ramps, and adaptive solver step clustering never bias V_gp upward.
 */
function detectMillerPlateau(params: {
  time: Float64Array;
  vgs: Float32Array;
  vds: Float32Array;
  searchStartIdx: number;
  searchEndIdx: number;
  vgsLowV: number;
  vgsHighV: number;
  vBusSteadyV: number;
  vdsOnFloorV: number;
  edgeKind: 'turn_on' | 'turn_off';
}): { vMillerV: number | null; tMillerNs: number | null } {
  const { time, vgs, vds, vgsLowV, vgsHighV, vBusSteadyV, vdsOnFloorV, edgeKind } = params;
  const len = time.length;
  const s0 = Math.max(1, params.searchStartIdx);
  const s1 = Math.min(len - 2, params.searchEndIdx);
  if (s1 <= s0) return { vMillerV: null, tMillerNs: null };

  const vgsSwing = Math.max(1e-3, vgsHighV - vgsLowV);
  const vgsMinPlat = vgsLowV + 0.10 * vgsSwing;
  const vgsMaxPlat = vgsLowV + 0.78 * vgsSwing;
  const vdsFloor = Math.max(0, Math.min(vdsOnFloorV, 0.30 * vBusSteadyV));
  const vdsSpan = Math.max(0.5, vBusSteadyV - vdsFloor);
  const vdsLo = vdsFloor + 0.08 * vdsSpan;
  const vdsHi = vdsFloor + 0.92 * vdsSpan;

  interface SampleInfo {
    idx: number;
    dvdsDt: number;
    absDvgsDt: number;
    dtLocal: number;
    vgsVal: number;
  }

  const activeVdsSamples: SampleInfo[] = [];
  for (let j = s0; j <= s1; j++) {
    if (!Number.isFinite(vds[j]) || !Number.isFinite(vgs[j])) continue;
    if (vds[j] < vdsLo || vds[j] > vdsHi) continue;
    if (vgs[j] < vgsMinPlat || vgs[j] > vgsMaxPlat) continue;
    const dt2 = Math.max(1e-12, time[j + 1] - time[j - 1]);
    const rawDvds = (vds[j + 1] - vds[j - 1]) / dt2;
    const dirDvds = edgeKind === 'turn_off' ? rawDvds : -rawDvds;
    if (dirDvds <= 0) continue;
    const absDvgs = Math.abs(vgs[j + 1] - vgs[j - 1]) / dt2;
    const dtLocal = 0.5 * (Math.max(0, time[j + 1] - time[j]) + Math.max(0, time[j] - time[j - 1]));
    activeVdsSamples.push({
      idx: j,
      dvdsDt: dirDvds,
      absDvgsDt: absDvgs,
      dtLocal: Math.max(1e-12, dtLocal),
      vgsVal: vgs[j],
    });
  }

  if (activeVdsSamples.length === 0) return { vMillerV: null, tMillerNs: null };
  if (activeVdsSamples.length === 1) {
    return {
      vMillerV: activeVdsSamples[0].vgsVal,
      tMillerNs: activeVdsSamples[0].dtLocal * 1e9,
    };
  }

  // Keep samples where |dVds/dt| is genuinely significant (>= 20% of peak Vds transition slope)
  let peakDvds = 0;
  for (const s of activeVdsSamples) {
    if (s.dvdsDt > peakDvds) peakDvds = s.dvdsDt;
  }
  const strongDvds = activeVdsSamples.filter((s) => s.dvdsDt >= 0.20 * peakDvds);
  const alignedPool = strongDvds.length >= 2 ? strongDvds : activeVdsSamples;

  const vdsTransDur = Math.max(
    5e-9,
    time[alignedPool[alignedPool.length - 1].idx] - time[alignedPool[0].idx]
  );
  const refGateSlope = vgsSwing / vdsTransDur;
  const sortedSlopes = alignedPool.map((s) => s.absDvgsDt).sort((a, b) => a - b);
  const minSlope = sortedSlopes[0];
  const p40Slope = sortedSlopes[Math.floor(sortedSlopes.length * 0.40)];
  const p65Slope = sortedSlopes[Math.min(sortedSlopes.length - 1, Math.floor(sortedSlopes.length * 0.65))];
  const flatThresh = Math.min(
    0.55 * refGateSlope,
    Math.max(minSlope * 2.5, p40Slope * 1.35, 0.08 * refGateSlope)
  );
  const effectiveThresh = Math.max(flatThresh, Math.min(p65Slope, 0.55 * refGateSlope));

  // Find longest time-span contiguous flat segment (tolerating up to 1 sample index gap)
  let bestSeg: SampleInfo[] = [];
  let bestSpanSec = -1;
  let curSeg: SampleInfo[] = [];
  for (let k = 0; k < alignedPool.length; k++) {
    const s = alignedPool[k];
    const isFlat = s.absDvgsDt <= effectiveThresh;
    if (isFlat) {
      const contiguous = curSeg.length === 0 || s.idx - curSeg[curSeg.length - 1].idx <= 2;
      if (!contiguous) curSeg = [];
      curSeg.push(s);
      const span =
        curSeg.length > 1
          ? time[curSeg[curSeg.length - 1].idx] - time[curSeg[0].idx]
          : curSeg[0].dtLocal;
      if (span > bestSpanSec || (span === bestSpanSec && curSeg.length > bestSeg.length)) {
        bestSpanSec = span;
        bestSeg = curSeg.slice();
      }
    } else {
      curSeg = [];
    }
  }

  const chosen = bestSeg.length >= 2 ? bestSeg : alignedPool;
  const vVals = chosen.map((s) => s.vgsVal);
  // Weight each sample by dt * |dVds/dt| / (1 + |dVgs/dt| / refGateSlope) so flattest active dv/dt core dominates
  const weights = chosen.map((s) => s.dtLocal * (s.dvdsDt / Math.max(1, peakDvds)) / (1 + s.absDvgsDt / Math.max(1e3, refGateSlope)));
  const vMillerV = weightedMedian(vVals, weights);
  if (!Number.isFinite(vMillerV)) return { vMillerV: null, tMillerNs: null };

  const tSpanSec =
    chosen.length > 1
      ? Math.max(chosen[0].dtLocal, time[chosen[chosen.length - 1].idx] - time[chosen[0].idx])
      : chosen[0].dtLocal;

  return {
    vMillerV,
    tMillerNs: tSpanSec * 1e9,
  };
}

export function analyzeDoublePulseTest(
  vgsCh: WaveformChannel,
  vdsCh: WaveformChannel,
  idsCh: WaveformChannel,
  opts: DptAnalysisOptions = {}
): DptAnalysisResult {
  if (vgsCh.id === vdsCh.id || vdsCh.id === idsCh.id || vgsCh.id === idsCh.id) {
    throw new Error('DPT 分析需要分别选择独立的 Vgs、Vds 和 Ids 三个通道。');
  }

  const vgsScale = parseSiUnitScale(vgsCh.unit, 'V', vgsCh.name, { strict: true });
  const vdsScale = parseSiUnitScale(vdsCh.unit, 'V', vdsCh.name, { strict: true });
  const idsScale = parseSiUnitScale(idsCh.unit, 'A', idsCh.name, { strict: true });

  const aligned = alignChannelsToCommonTimebase([vgsCh, vdsCh, idsCh], opts.tStart, opts.tEnd);
  if (!aligned.valid) {
    throw new Error(aligned.invalidReason || aligned.warnings[0] || 'DPT 通道时间轴无效或无重叠区间，已拒绝分析。');
  }
  const warnings: string[] = [...aligned.warnings];
  let time = aligned.time;
  let len = time.length;
  if (len < 20) {
    throw new Error('DPT 分析需要重叠时间窗内至少 20 个有效同步采样点。');
  }

  let vgs = new Float32Array(len);
  let vds = new Float32Array(len);
  let ids = new Float32Array(len);

  const deskewSec = (opts.idsDeskewNs || 0) * 1e-9;
  const mIds = idsCh.coupling === 'AC' ? computeChannelMean(idsCh) : 0;
  const tbIds = inspectTimebase(idsCh.t);
  if (!tbIds.monotonic) {
    throw new Error(`Ids 通道时间轴非严格递增，无法应用 Deskew 插值。`);
  }

  if (Math.abs(deskewSec) > 1e-15) {
    const idsMinT = idsCh.t[0];
    const idsMaxT = idsCh.t[idsCh.t.length - 1];
    let kFirst = 0;
    while (kFirst < len && time[kFirst] - deskewSec < idsMinT - 1e-15) kFirst++;
    let kLast = len - 1;
    while (kLast >= kFirst && time[kLast] - deskewSec > idsMaxT + 1e-15) kLast--;

    const validCount = kLast >= kFirst ? kLast - kFirst + 1 : 0;
    const trimmedPts = len - validCount;
    const maxTrimPts = Math.max(4, Math.ceil(len * 0.05));
    if (validCount < 20 || trimmedPts > maxTrimPts) {
      throw new Error(
        `Ids Deskew 偏移 (${(deskewSec * 1e9).toFixed(1)} ns) 超出 Ids 通道有效时间覆盖范围 (${trimmedPts}/${len} 点越界)，已拒绝首尾钳位或伪外推。`
      );
    }

    if (trimmedPts > 0) {
      warnings.push(
        `Ids Deskew (${(deskewSec * 1e9).toFixed(1)} ns) 已裁去越界边缘 ${trimmedPts} 个采样点，拒绝首尾端点重复钳位。`
      );
      time = time.slice(kFirst, kLast + 1);
      vgs = new Float32Array(validCount);
      vds = new Float32Array(validCount);
      ids = new Float32Array(validCount);
    }

    for (let k = 0; k < validCount; k++) {
      const srcIdx = kFirst + k;
      vgs[k] = aligned.values[0][srcIdx] * vgsScale;
      vds[k] = aligned.values[1][srcIdx] * vdsScale;
      const tQ = time[k] - deskewSec;
      const iv = sampleSeriesAtTime(idsCh.t, idsCh, tQ, mIds) * idsScale;
      ids[k] = Number.isFinite(iv) ? iv : Number.NaN;
    }
    len = validCount;
  } else {
    for (let k = 0; k < len; k++) {
      vgs[k] = aligned.values[0][k] * vgsScale;
      vds[k] = aligned.values[1][k] * vdsScale;
      ids[k] = aligned.values[2][k] * idsScale;
    }
  }

  const dptGapFactor =
    isAdaptiveSolverChannel(vgsCh) && isAdaptiveSolverChannel(vdsCh) && isAdaptiveSolverChannel(idsCh)
      ? Infinity
      : DEFAULT_SAMPLING_GAP_FACTOR;
  const syncTb = inspectTimebase(time, 0, len - 1, dptGapFactor);
  const gapThresholdSec = syncTb.gapThresholdSec;
  const assertCleanWindow = (i0: number, i1: number, label: string) => {
    for (let j = i0; j <= i1; j++) {
      if (!Number.isFinite(vgs[j]) || !Number.isFinite(vds[j]) || !Number.isFinite(ids[j])) {
        throw new Error(`${label}窗口内存在缺失值 (NaN/Inf)，已拒绝输出失真 DPT 开关能量与峰谷指标。`);
      }
      if (j > i0 && Number.isFinite(gapThresholdSec) && time[j] - time[j - 1] > gapThresholdSec) {
        throw new Error(`${label}窗口内存在采样缺口 (Δt > ${gapThresholdSec.toExponential(2)} s)，已拒绝跨缺口积分开关能量。`);
      }
    }
  };

  // Estimate Vgs low/high & Vds steady high using percentiles/histograms
  const sortedVgs = Array.from(vgs).filter(Number.isFinite).sort((a, b) => a - b);
  const sortedVds = Array.from(vds).filter(Number.isFinite).sort((a, b) => a - b);
  if (sortedVgs.length < 10 || sortedVds.length < 10) {
    throw new Error('Vgs 或 Vds 有效数值点过少，无法定位双脉冲开关边沿。');
  }

  const vgsLowV = sortedVgs[Math.floor(sortedVgs.length * 0.005)];
  const vgsHighV = sortedVgs[Math.min(sortedVgs.length - 1, Math.floor(sortedVgs.length * 0.995))];
  const vgsMid = 0.5 * (vgsLowV + vgsHighV);
  if (vgsHighV - vgsLowV < 1.5) {
    throw new Error(`Vgs 门极摆幅仅 ${(vgsHighV - vgsLowV).toFixed(2)}V，未能识别到有效开关脉冲。`);
  }

  // Estimate off-state steady Vbus from median of upper Vds plateau (robust against 2x-3x turn-off overshoot spikes)
  const vdsP02 = sortedVds[Math.floor(sortedVds.length * 0.02)];
  const vdsP98 = sortedVds[Math.min(sortedVds.length - 1, Math.floor(sortedVds.length * 0.98))];
  const vdsRefTop = vdsP98 - vdsP02 >= 1.0
    ? vdsP98
    : sortedVds[Math.min(sortedVds.length - 1, Math.floor(sortedVds.length * 0.995))];
  const highVdsSamples = sortedVds.filter((v) => v > vdsP02 + 0.5 * (vdsRefTop - vdsP02));
  const vBusAutoV = highVdsSamples.length > 0 ? highVdsSamples[Math.floor(highVdsSamples.length * 0.5)] : vdsRefTop;
  const vBusSteadyV = opts.vBusOverrideV && opts.vBusOverrideV > 0 ? opts.vBusOverrideV : vBusAutoV;
  if (vBusSteadyV < 1.0) {
    throw new Error(`Vds 关断平台电压 (${vBusSteadyV.toFixed(2)}V) 过低，无法执行双脉冲开关评估。`);
  }

  const findIndexAtOrAfterTime = (targetT: number, lo: number, hi: number): number => {
    let l = Math.max(0, lo);
    let r = Math.min(len - 1, Math.max(l, hi));
    while (l < r) {
      const m = (l + r) >> 1;
      if (time[m] < targetT) l = m + 1;
      else r = m;
    }
    return l;
  };

  const findIndexAtOrBeforeTime = (targetT: number, lo: number, hi: number): number => {
    let l = Math.max(0, lo);
    let r = Math.min(len - 1, Math.max(l, hi));
    while (l < r) {
      const m = (l + r + 1) >> 1;
      if (time[m] > targetT) r = m - 1;
      else l = m;
    }
    return l;
  };

  // Find Vgs falling and rising gate transitions using hysteresis (30% / 70%) so adaptive LTspice
  // timebases, narrow pulses, and Miller plateau ringing never split or miss edges.
  const fallingEdges: number[] = [];
  const risingEdges: number[] = [];
  const vgsSwing = vgsHighV - vgsLowV;
  const vgsLoThresh = vgsLowV + 0.30 * vgsSwing;
  const vgsHiThresh = vgsLowV + 0.70 * vgsSwing;
  let gateState: 'unknown' | 'high' | 'low' =
    Number.isFinite(vgs[0])
      ? vgs[0] >= vgsHiThresh
        ? 'high'
        : vgs[0] <= vgsLoThresh
          ? 'low'
          : 'unknown'
      : 'unknown';
  let lastHighIdx = gateState === 'high' ? 0 : -1;
  let lastLowIdx = gateState === 'low' ? 0 : -1;

  for (let i = 1; i < len; i++) {
    if (!Number.isFinite(vgs[i - 1]) || !Number.isFinite(vgs[i])) {
      gateState = 'unknown';
      continue;
    }
    if (vgs[i] >= vgsHiThresh) {
      if (gateState === 'low') {
        const searchStart = Math.max(1, lastLowIdx + 1);
        let crossIdx = i;
        for (let k = searchStart; k <= i; k++) {
          if (vgs[k - 1] <= vgsMid && vgs[k] > vgsMid) {
            crossIdx = k;
            break;
          }
        }
        risingEdges.push(crossIdx);
      }
      gateState = 'high';
      lastHighIdx = i;
    } else if (vgs[i] <= vgsLoThresh) {
      if (gateState === 'high') {
        const searchStart = Math.max(1, lastHighIdx + 1);
        let crossIdx = i;
        for (let k = searchStart; k <= i; k++) {
          if (vgs[k - 1] >= vgsMid && vgs[k] < vgsMid) {
            crossIdx = k;
            break;
          }
        }
        fallingEdges.push(crossIdx);
      }
      gateState = 'low';
      lastLowIdx = i;
    }
  }

  const totalSpanSec = Math.max(1e-12, time[len - 1] - time[0]);
  let maxFiniteIds = -Infinity;
  let minFiniteIds = Infinity;
  for (let j = 0; j < len; j++) {
    if (Number.isFinite(ids[j])) {
      if (ids[j] > maxFiniteIds) maxFiniteIds = ids[j];
      if (ids[j] < minFiniteIds) minFiniteIds = ids[j];
    }
  }
  if (Number.isFinite(maxFiniteIds) && Number.isFinite(minFiniteIds) && maxFiniteIds < 0.2 && minFiniteIds < -1.0) {
    warnings.push('检测到 Ids 电流主体为负值（可能误选源极电流或探头反接），请确认漏极正向电流极性或先将 Ids 通道反相。');
  }

  const findPrevEdge = (edges: number[], refIdx: number): number => {
    let prev = -1;
    for (const e of edges) {
      if (e < refIdx) prev = e;
      else break;
    }
    return prev;
  };
  const findNextEdge = (edges: number[], refIdx: number): number => {
    for (const e of edges) {
      if (e > refIdx) return e;
    }
    return -1;
  };

  interface FallingEdgeCandidate {
    idx: number;
    prevRise: number;
    nextRise: number;
    preCurrentA: number;
    hasVdsRise: boolean;
    hasValidNextOn: boolean;
  }

  const fallingCandidates: FallingEdgeCandidate[] = fallingEdges.map((idx) => {
    const prevRise = findPrevEdge(risingEdges, idx);
    const nextRise = findNextEdge(risingEdges, idx);

    // Measure pre-turn-off current strictly inside the trailing portion of this ON-pulse (never across a prior OFF-state)
    const onDurSec = prevRise >= 0 ? Math.max(0, time[idx] - time[prevRise]) : Math.min(totalSpanSec * 0.12, time[idx] - time[0]);
    const preSearchT0 = prevRise >= 0
      ? time[prevRise] + 0.55 * onDurSec
      : Math.max(time[0], time[idx] - Math.min(totalSpanSec * 0.08, Math.max(1e-9, onDurSec)));
    const pre0 = findIndexAtOrAfterTime(preSearchT0, prevRise >= 0 ? prevRise + 1 : 0, idx);

    const lowVdsIds: number[] = [];
    const anyPreIds: number[] = [];
    for (let j = pre0; j < idx; j++) {
      if (!Number.isFinite(ids[j])) continue;
      anyPreIds.push(ids[j]);
      if (Number.isFinite(vds[j]) && vds[j] < 0.25 * vBusSteadyV) {
        lowVdsIds.push(ids[j]);
      }
    }
    const samplePool = lowVdsIds.length >= 2 ? lowVdsIds : anyPreIds;
    let preCurrentA = 0;
    if (samplePool.length > 0) {
      // Trailing samples right before Vds rises capture the true turn-off current on an inductive ramp
      const tailSlice = samplePool.slice(Math.max(0, samplePool.length - Math.max(3, Math.ceil(samplePool.length * 0.35))));
      preCurrentA = tailSlice.reduce((acc, v) => acc + v, 0) / tailSlice.length;
    }

    // Confirm Vds actually rises into off-state before nextRise
    const offCheckEnd = nextRise >= 0 ? Math.max(idx, nextRise - 1) : len - 1;
    let maxVdsAfter = -Infinity;
    for (let j = idx; j <= offCheckEnd; j++) {
      if (Number.isFinite(vds[j]) && vds[j] > maxVdsAfter) maxVdsAfter = vds[j];
    }
    const hasVdsRise = maxVdsAfter >= 0.55 * vBusSteadyV;

    // Check if the subsequent rising edge is a real hard Turn-On with load current
    let hasValidNextOn = false;
    if (nextRise >= 0) {
      const nextFallAfterOn = findNextEdge(fallingEdges, nextRise);
      const postEnd = nextFallAfterOn >= 0 ? Math.max(nextRise, nextFallAfterOn - 1) : len - 1;
      let peakPostI = -Infinity;
      let minPostV = Infinity;
      for (let j = nextRise; j <= postEnd; j++) {
        if (Number.isFinite(ids[j]) && ids[j] > peakPostI) peakPostI = ids[j];
        if (Number.isFinite(vds[j]) && vds[j] < minPostV) minPostV = vds[j];
      }
      hasValidNextOn =
        Number.isFinite(maxFiniteIds) &&
        peakPostI > Math.max(0.1, maxFiniteIds * 0.08) &&
        minPostV < 0.45 * vBusSteadyV;
    }

    return { idx, prevRise, nextRise, preCurrentA, hasVdsRise, hasValidNextOn };
  });

  // Canonical DPT pair selection:
  // Priority 1: (Pulse 1 Turn-Off -> Pulse 2 Turn-On) pair where falling edge has a valid subsequent rising edge.
  //             This prevents picking Pulse 2's final Turn-Off just because inductor current ramped higher during Pulse 2.
  // Priority 2: Best standalone Turn-Off edge (e.g., single-pulse or turn-off-only capture) + fallback Turn-On edge.
  let turnOffGateIdx = -1;
  let turnOnGateIdx = -1;
  let bestTurnOffCurrent = 0;

  const pairedCandidates = fallingCandidates.filter(
    (c) => c.hasVdsRise && c.hasValidNextOn && c.preCurrentA > Math.max(0.05, (Number.isFinite(maxFiniteIds) ? maxFiniteIds : 0) * 0.05)
  );
  if (pairedCandidates.length > 0) {
    pairedCandidates.sort((a, b) => b.preCurrentA - a.preCurrentA);
    turnOffGateIdx = pairedCandidates[0].idx;
    turnOnGateIdx = pairedCandidates[0].nextRise;
    bestTurnOffCurrent = pairedCandidates[0].preCurrentA;
  } else {
    const validFallOnly = fallingCandidates.filter((c) => c.hasVdsRise);
    const pool = validFallOnly.length > 0 ? validFallOnly : fallingCandidates;
    if (pool.length > 0) {
      pool.sort((a, b) => b.preCurrentA - a.preCurrentA);
      turnOffGateIdx = pool[0].idx;
      bestTurnOffCurrent = Math.max(0, pool[0].preCurrentA);
      if (pool[0].nextRise >= 0) {
        turnOnGateIdx = pool[0].nextRise;
      }
    }
    if (turnOnGateIdx < 0 && risingEdges.length > 0) {
      for (const rIdx of risingEdges) {
        const nextF = findNextEdge(fallingEdges, rIdx);
        const postEnd = nextF >= 0 ? Math.max(rIdx, nextF - 1) : len - 1;
        let peakPost = -Infinity;
        for (let j = rIdx; j <= postEnd; j++) {
          if (Number.isFinite(ids[j]) && ids[j] > peakPost) peakPost = ids[j];
        }
        if (Number.isFinite(maxFiniteIds) && peakPost > maxFiniteIds * 0.15) {
          turnOnGateIdx = rIdx;
          break;
        }
      }
    }
  }

  let iLoadA = Math.max(0, bestTurnOffCurrent);

  // --- Evaluate Turn-Off (strictly phase-bounded to [ON-state before turnOffGateIdx, OFF-state before nextRise]) ---
  let hasTurnOff = false;
  let offWindow: DptEdgeWindow | null = null;
  let eOffUj = 0;
  let dvDtOffVPerUs = 0;
  let diDtOffAPerUs = 0;
  let vdsPeakV = vBusSteadyV;
  let overshootV = 0;
  let overshootPct = 0;
  let fRingOffMHz: number | null = null;
  let vMillerOffV: number | null = null;
  let tMillerOffNs: number | null = null;
  let vdsOnOffSampleV = 0;

  if (turnOffGateIdx >= 0) {
    const prevRise = findPrevEdge(risingEdges, turnOffGateIdx);
    const nextRise = findNextEdge(risingEdges, turnOffGateIdx);

    // Left bound w0: guaranteed inside the settled ON-pulse before turnOffGateIdx (NEVER in a prior OFF-state)
    let w0: number;
    if (prevRise >= 0) {
      const onDur = Math.max(0, time[turnOffGateIdx] - time[prevRise]);
      const tLeft = Math.max(
        time[prevRise] + 0.35 * onDur,
        time[turnOffGateIdx] - Math.min(totalSpanSec * 0.15, 0.65 * onDur)
      );
      w0 = findIndexAtOrAfterTime(tLeft, prevRise + 1, Math.max(prevRise + 1, turnOffGateIdx - 1));
      // Ensure w0 starts on low-Vds ON-state even for very short pulses
      while (w0 < turnOffGateIdx - 1 && (!Number.isFinite(vds[w0]) || vds[w0] >= 0.25 * vBusSteadyV)) {
        w0++;
      }
    } else {
      const tLeft = Math.max(time[0], time[turnOffGateIdx] - totalSpanSec * 0.15);
      w0 = findIndexAtOrAfterTime(tLeft, 0, Math.max(0, turnOffGateIdx - 1));
    }

    // Right bound w1: strictly before nextRise so next turn-on never contaminates turn-off
    const maxRightIdx = nextRise >= 0 ? Math.max(turnOffGateIdx + 1, nextRise - 1) : len - 1;
    const tRight = nextRise >= 0
      ? time[turnOffGateIdx] + 0.75 * Math.max(0, time[nextRise] - time[turnOffGateIdx])
      : time[len - 1];
    const w1 = Math.max(
      Math.min(len - 1, turnOffGateIdx + 2),
      findIndexAtOrBeforeTime(tRight, turnOffGateIdx, maxRightIdx)
    );

    // Estimate local ON-state Vds floor inside [w0, turnOffGateIdx]
    let vdsOnFloor = Infinity;
    for (let j = w0; j <= turnOffGateIdx; j++) {
      if (Number.isFinite(vds[j]) && vds[j] < vdsOnFloor) vdsOnFloor = vds[j];
    }
    if (!Number.isFinite(vdsOnFloor)) vdsOnFloor = 0;
    const vdsOnSafe = Math.max(0, Math.min(vdsOnFloor, 0.35 * vBusSteadyV));
    const v10Thresh = Math.max(0.10 * vBusSteadyV, vdsOnSafe + 0.08 * Math.max(0, vBusSteadyV - vdsOnSafe));

    // Anchor search around turnOffGateIdx so eStart ALWAYS locks onto THIS turn-off's Vds rising edge
    let eStart: number;
    if (Number.isFinite(vds[turnOffGateIdx]) && vds[turnOffGateIdx] < v10Thresh) {
      let j = turnOffGateIdx;
      while (j < w1 && (!Number.isFinite(vds[j]) || vds[j] < v10Thresh)) j++;
      eStart = Math.max(w0, j - 1);
    } else {
      let j = turnOffGateIdx;
      while (j > w0 && (!Number.isFinite(vds[j]) || vds[j] >= v10Thresh)) j--;
      eStart = j;
    }

    // Pre-turn-off load current measured immediately before eStart on the low-Vds plateau
    const preIdsStartT = time[w0] + 0.70 * Math.max(0, time[eStart] - time[w0]);
    const preIdsIdx0 = Math.max(w0, Math.min(eStart, findIndexAtOrAfterTime(preIdsStartT, w0, eStart)));
    let iSumPre = 0;
    let iCntPre = 0;
    for (let j = preIdsIdx0; j <= eStart; j++) {
      if (Number.isFinite(ids[j]) && Number.isFinite(vds[j]) && vds[j] <= Math.max(v10Thresh, 0.15 * vBusSteadyV)) {
        iSumPre += ids[j];
        iCntPre++;
      }
    }
    if (iCntPre === 0) {
      for (let j = Math.max(w0, eStart - 4); j <= eStart; j++) {
        if (Number.isFinite(ids[j])) {
          iSumPre += ids[j];
          iCntPre++;
        }
      }
    }
    if (iCntPre >= 1) {
      const preMean = iSumPre / iCntPre;
      if (preMean > 0.05) iLoadA = preMean;
    }
    const iRefOff = Math.max(0.1, iLoadA);

    // Vds >= 90% Vbus -> Ids <= 2% Iload (first zero/2% crossing after Vds reaches 90%)
    let v90Idx = eStart;
    while (v90Idx < w1 && (!Number.isFinite(vds[v90Idx]) || vds[v90Idx] < 0.90 * vBusSteadyV)) v90Idx++;
    if (v90Idx >= w1 && vds[w1] < 0.90 * vBusSteadyV) {
      // Fallback if Vbus override exceeds actual plateau: anchor at local Vds maximum
      let maxV = -Infinity;
      v90Idx = eStart;
      for (let j = eStart; j <= w1; j++) {
        if (Number.isFinite(vds[j]) && vds[j] > maxV) {
          maxV = vds[j];
          v90Idx = j;
        }
      }
    }

    let eEnd = v90Idx;
    while (eEnd < w1 && (!Number.isFinite(ids[eEnd]) || ids[eEnd] > 0.02 * iRefOff)) eEnd++;
    if (eEnd >= w1 && Number.isFinite(ids[w1]) && ids[w1] > 0.02 * iRefOff) {
      // Fallback for small DC current offset: stop at first <= 5% Iload or first post-v90 minimum
      let altEnd = v90Idx;
      while (altEnd < w1 && ids[altEnd] > 0.05 * iRefOff) altEnd++;
      if (altEnd < w1) {
        eEnd = altEnd;
      } else {
        let minI = ids[v90Idx];
        let minIdx = v90Idx;
        for (let j = v90Idx; j <= w1; j++) {
          if (Number.isFinite(ids[j]) && ids[j] < minI) {
            minI = ids[j];
            minIdx = j;
          }
        }
        eEnd = minIdx;
      }
    }
    eEnd = Math.min(w1, Math.max(eStart + 2, eEnd + 1));
    assertCleanWindow(eStart, eEnd, '关断瞬态 (Turn-Off)');

    const metricStart = Math.max(w0, eStart - 2);
    const metricEnd = Math.min(w1, Math.max(eEnd, v90Idx) + 2);
    const tV10 = linearCrossingTime(time, vds, metricStart, metricEnd, 0.1 * vBusSteadyV, true);
    const tV90 = linearCrossingTime(time, vds, metricStart, metricEnd, 0.9 * vBusSteadyV, true);
    if (tV10 !== null && tV90 !== null && tV90 > tV10) {
      dvDtOffVPerUs = (0.8 * vBusSteadyV) / ((tV90 - tV10) * 1e6);
    }

    const tI90 = linearCrossingTime(time, ids, metricStart, metricEnd, 0.9 * iRefOff, false);
    const tI10 = linearCrossingTime(time, ids, metricStart, metricEnd, 0.1 * iRefOff, false);
    if (tI90 !== null && tI10 !== null && tI10 > tI90) {
      diDtOffAPerUs = (0.8 * iRefOff) / ((tI10 - tI90) * 1e6);
    }

    let eJ = 0;
    for (let j = eStart + 1; j <= eEnd; j++) {
      const dt = Math.max(0, time[j] - time[j - 1]);
      const p0 = vds[j - 1] * ids[j - 1];
      const p1 = vds[j] * ids[j];
      eJ += 0.5 * (p0 + p1) * dt;
    }
    eOffUj = Math.max(0, eJ * 1e6);
    if (!Number.isFinite(eOffUj)) {
      throw new Error('关断瞬态积分结果非有限值，已拒绝输出 E_off。');
    }

    const offDurSec = Math.max(20e-9, time[eEnd] - time[eStart]);
    const peakSearchEnd = findIndexAtOrBeforeTime(time[eEnd] + Math.max(500e-9, 5 * offDurSec), eEnd, w1);
    let pkIdx = eStart;
    vdsPeakV = vds[eStart];
    for (let j = eStart; j <= peakSearchEnd; j++) {
      if (vds[j] > vdsPeakV) {
        vdsPeakV = vds[j];
        pkIdx = j;
      }
    }
    overshootV = Math.max(0, vdsPeakV - vBusSteadyV);
    overshootPct = (overshootV / Math.max(1e-3, vBusSteadyV)) * 100;

    const ringEndTimeIdx = findIndexAtOrBeforeTime(time[pkIdx] + Math.max(400e-9, 4 * offDurSec), pkIdx, w1);
    const ringEnd = Math.min(w1, Math.max(pkIdx + 15, ringEndTimeIdx));
    fRingOffMHz = estimateRingingFreqMHz(time, vds, pkIdx, ringEnd);

    // Measure settled pre-turn-off Vds_on near iLoadA for conduction loss modeling
    const preOnVdsVals: number[] = [];
    for (let j = preIdsIdx0; j <= eStart; j++) {
      if (Number.isFinite(vds[j]) && vds[j] >= 0 && vds[j] <= Math.max(v10Thresh, 0.15 * vBusSteadyV)) {
        preOnVdsVals.push(vds[j]);
      }
    }
    if (preOnVdsVals.length > 0) {
      preOnVdsVals.sort((a, b) => a - b);
      vdsOnOffSampleV = preOnVdsVals[preOnVdsVals.length >> 1];
    }

    // Turn-Off Miller plateau aligned strictly to rising Vds (dv/dt significant) & flat dVgs/dt
    const millerOff = detectMillerPlateau({
      time,
      vgs,
      vds,
      searchStartIdx: Math.max(w0, eStart - 4),
      searchEndIdx: Math.min(w1, Math.max(v90Idx, eEnd) + 4),
      vgsLowV,
      vgsHighV,
      vBusSteadyV,
      vdsOnFloorV: vdsOnSafe,
      edgeKind: 'turn_off',
    });
    vMillerOffV = millerOff.vMillerV;
    tMillerOffNs = millerOff.tMillerNs;

    hasTurnOff = true;
    offWindow = {
      startTime: time[eStart],
      endTime: time[eEnd],
      tStartIdx: eStart,
      tEndIdx: eEnd,
    };
  } else {
    warnings.push('未能识别清晰的关断边沿（Vgs 高→低且伴随大负载电流），请调整门控区间。');
  }

  // --- Evaluate Turn-On (strictly phase-bounded to [OFF-state after prevFall, Pulse 2 before nextFall]) ---
  let hasTurnOn = false;
  let onWindow: DptEdgeWindow | null = null;
  let eOnUj = 0;
  let eRecChannelInEonUj = 0;
  let dvDtOnVPerUs = 0;
  let diDtOnAPerUs = 0;
  let vMillerPlateauV: number | null = null;
  let tMillerNs: number | null = null;
  let vMillerOnV: number | null = null;
  let tMillerOnNs: number | null = null;
  let vdsOnOnSampleV = 0;
  let iRrPeakA = 0;
  let qRrNc = 0;
  let eRecUj = 0;
  let fRingOnMHz: number | null = null;

  if (turnOnGateIdx >= 0) {
    const prevFall = findPrevEdge(fallingEdges, turnOnGateIdx);
    const nextFall = findNextEdge(fallingEdges, turnOnGateIdx);

    // Left bound w0: guaranteed inside the settled OFF-state before turnOnGateIdx (NEVER back into Pulse 1)
    let w0: number;
    if (prevFall >= 0) {
      const offDur = Math.max(0, time[turnOnGateIdx] - time[prevFall]);
      const tLeft = Math.max(
        time[prevFall] + 0.35 * offDur,
        time[turnOnGateIdx] - Math.min(totalSpanSec * 0.15, 0.65 * offDur)
      );
      w0 = findIndexAtOrAfterTime(tLeft, prevFall + 1, Math.max(prevFall + 1, turnOnGateIdx - 1));
      const offCurrentGuard = Math.max(0.5, 0.15 * Math.max(0.1, iLoadA));
      while (w0 < turnOnGateIdx - 1 && (!Number.isFinite(ids[w0]) || ids[w0] > offCurrentGuard)) {
        w0++;
      }
    } else {
      const tLeft = Math.max(time[0], time[turnOnGateIdx] - totalSpanSec * 0.15);
      w0 = findIndexAtOrAfterTime(tLeft, 0, Math.max(0, turnOnGateIdx - 1));
    }

    // Right bound w1: strictly inside Pulse 2 before nextFall
    const maxRightIdx = nextFall >= 0 ? Math.max(turnOnGateIdx + 1, nextFall - 1) : len - 1;
    const tRight = nextFall >= 0
      ? time[turnOnGateIdx] + 0.75 * Math.max(0, time[nextFall] - time[turnOnGateIdx])
      : time[len - 1];
    const w1 = Math.max(
      Math.min(len - 1, turnOnGateIdx + 2),
      findIndexAtOrBeforeTime(tRight, turnOnGateIdx, maxRightIdx)
    );

    // Estimate settled post-turn-on load current & ON-state Vds floor on tail of [turnOnGateIdx, w1]
    const tailStartT = time[turnOnGateIdx] + 0.55 * Math.max(0, time[w1] - time[turnOnGateIdx]);
    const tail0 = Math.max(turnOnGateIdx, findIndexAtOrAfterTime(tailStartT, turnOnGateIdx, w1));
    const tailIds: number[] = [];
    const tailVds: number[] = [];
    for (let j = tail0; j <= w1; j++) {
      if (vds[j] < 0.20 * vBusSteadyV && Number.isFinite(ids[j]) && Number.isFinite(vds[j])) {
        tailIds.push(ids[j]);
        tailVds.push(vds[j]);
      }
    }
    let vdsOnSettled = 0;
    if (tailIds.length >= 3) {
      tailIds.sort((a, b) => a - b);
      tailVds.sort((a, b) => a - b);
      const medLoad = tailIds[tailIds.length >> 1];
      vdsOnSettled = Math.max(0, tailVds[tailVds.length >> 1]);
      vdsOnOnSampleV = vdsOnSettled;
      if (medLoad > 0.1) iLoadA = iLoadA > 0 ? 0.5 * (iLoadA + medLoad) : medLoad;
    }
    const iRefOn = Math.max(0.1, iLoadA);

    // Anchor search around turnOnGateIdx so eStart ALWAYS locks onto THIS turn-on's Ids rising edge
    const i10Thresh = 0.10 * iRefOn;
    let eStart: number;
    if (Number.isFinite(ids[turnOnGateIdx]) && ids[turnOnGateIdx] < i10Thresh) {
      let j = turnOnGateIdx;
      while (j < w1 && (!Number.isFinite(ids[j]) || ids[j] < i10Thresh)) j++;
      eStart = Math.max(w0, j - 1);
    } else {
      let j = turnOnGateIdx;
      while (j > w0 && (!Number.isFinite(ids[j]) || ids[j] >= i10Thresh)) j--;
      eStart = j;
    }

    // Eon window end: Vds falls below 2% Vbus (or slightly above settled Rds(on)*Ids floor for low-Vbus high-current MOSFETs)
    const v2Thresh = Math.max(
      0.02 * vBusSteadyV,
      vdsOnSettled > 0 ? vdsOnSettled * 1.15 + 0.01 * vBusSteadyV : 0.02 * vBusSteadyV
    );
    let eEnd = eStart;
    while (eEnd < w1 && (!Number.isFinite(vds[eEnd]) || vds[eEnd] > v2Thresh)) eEnd++;
    eEnd = Math.min(w1, Math.max(eStart + 2, eEnd + 1));
    assertCleanWindow(eStart, eEnd, '开通瞬态 (Turn-On)');

    const metricStart = Math.max(w0, eStart - 2);
    const metricEnd = Math.min(w1, eEnd + 2);
    const tI10 = linearCrossingTime(time, ids, metricStart, metricEnd, 0.1 * iRefOn, true);
    const tI90 = linearCrossingTime(time, ids, metricStart, metricEnd, 0.9 * iRefOn, true);
    if (tI10 !== null && tI90 !== null && tI90 > tI10) {
      diDtOnAPerUs = (0.8 * iRefOn) / ((tI90 - tI10) * 1e6);
    }

    const tV90 = linearCrossingTime(time, vds, metricStart, metricEnd, 0.9 * vBusSteadyV, false);
    const tV10 = linearCrossingTime(time, vds, metricStart, metricEnd, 0.1 * vBusSteadyV, false);
    if (tV90 !== null && tV10 !== null && tV10 > tV90) {
      dvDtOnVPerUs = (0.8 * vBusSteadyV) / ((tV10 - tV90) * 1e6);
    }

    let eJ = 0;
    for (let j = eStart + 1; j <= eEnd; j++) {
      const dt = Math.max(0, time[j] - time[j - 1]);
      const p0 = vds[j - 1] * ids[j - 1];
      const p1 = vds[j] * ids[j];
      eJ += 0.5 * (p0 + p1) * dt;
    }
    eOnUj = Math.max(0, eJ * 1e6);
    if (!Number.isFinite(eOnUj)) {
      throw new Error('开通瞬态积分结果非有限值，已拒绝输出 E_on。');
    }

    // Reverse recovery detection: search strictly within the turn-on transient horizon
    // so later inductive current ramp during Pulse 2 is never misclassified as Irr/Qrr
    const onDurSec = Math.max(20e-9, time[eEnd] - time[eStart]);
    const rrSearchEnd = findIndexAtOrBeforeTime(time[eEnd] + Math.max(150e-9, 1.8 * onDurSec), eEnd, w1);
    let peakIdx = eStart;
    let iPeakOn = ids[eStart];
    for (let j = eStart; j <= rrSearchEnd; j++) {
      if (Number.isFinite(ids[j]) && ids[j] > iPeakOn) {
        iPeakOn = ids[j];
        peakIdx = j;
      }
    }
    if (iPeakOn > iRefOn * 1.05) {
      iRrPeakA = iPeakOn - iRefOn;
      let rrStart = peakIdx;
      while (rrStart > eStart && ids[rrStart] > iRefOn) rrStart--;
      let rrEnd = peakIdx;
      while (rrEnd < rrSearchEnd && ids[rrEnd] > iRefOn) rrEnd++;
      assertCleanWindow(rrStart, rrEnd, '反向恢复 (Reverse Recovery)');

      let qC = 0;
      let eRecJ = 0;
      let eRecInEonJ = 0;
      for (let j = rrStart + 1; j <= rrEnd; j++) {
        const dt = Math.max(0, time[j] - time[j - 1]);
        const ex0 = Math.max(0, ids[j - 1] - iRefOn);
        const ex1 = Math.max(0, ids[j] - iRefOn);
        qC += 0.5 * (ex0 + ex1) * dt;
        // Reverse recovery diode stress correlates with instantaneous V_diode ≈ Vbus - Vds
        eRecJ += 0.5 * (ex0 * Math.max(0, vBusSteadyV - vds[j - 1]) + ex1 * Math.max(0, vBusSteadyV - vds[j])) * dt;
        // Excess reverse-recovery energy dissipated inside the MOSFET channel during Turn-On Eon integration window
        if (j > eStart && j <= eEnd) {
          eRecInEonJ += 0.5 * (ex0 * Math.max(0, vds[j - 1]) + ex1 * Math.max(0, vds[j])) * dt;
        }
      }
      qRrNc = qC * 1e9;
      eRecUj = eRecJ * 1e6;
      eRecChannelInEonUj = Math.min(eOnUj, Math.max(0, eRecInEonJ * 1e6));
      const ringEndOnIdx = findIndexAtOrBeforeTime(time[peakIdx] + Math.max(300e-9, 3.5 * onDurSec), peakIdx, w1);
      const ringEndOn = Math.min(w1, Math.max(peakIdx + 15, ringEndOnIdx));
      fRingOnMHz = estimateRingingFreqMHz(time, ids, peakIdx, ringEndOn);
    }

    // Turn-On Miller plateau aligned strictly to falling Vds (dv/dt significant) & flat dVgs/dt
    const millerOn = detectMillerPlateau({
      time,
      vgs,
      vds,
      searchStartIdx: Math.max(w0, eStart - 4),
      searchEndIdx: Math.min(w1, eEnd + 4),
      vgsLowV,
      vgsHighV,
      vBusSteadyV,
      vdsOnFloorV: vdsOnSettled,
      edgeKind: 'turn_on',
    });
    vMillerOnV = millerOn.vMillerV;
    tMillerOnNs = millerOn.tMillerNs;

    hasTurnOn = true;
    onWindow = {
      startTime: time[eStart],
      endTime: time[eEnd],
      tStartIdx: eStart,
      tEndIdx: eEnd,
    };
  } else {
    warnings.push('未能识别清晰的第二次脉冲开通边沿（Vgs 低→高），仅展示关断分析或检查双脉冲门控。');
  }

  vMillerPlateauV = vMillerOnV ?? vMillerOffV;
  tMillerNs = vMillerOnV !== null ? tMillerOnNs : tMillerOffNs;

  // Estimate settled ON-state Vds, Rds(on), instantaneous conduction power at Iload,
  // and direct waveform-captured ON-state / body-diode energies outside switching overlap windows.
  const vdsOnSettledV =
    vdsOnOffSampleV > 0 && vdsOnOnSampleV > 0
      ? 0.5 * (vdsOnOffSampleV + vdsOnOnSampleV)
      : vdsOnOffSampleV > 0
        ? vdsOnOffSampleV
        : vdsOnOnSampleV;
  const rdsOnEstMohm = iLoadA > 0.1 && vdsOnSettledV > 0 ? (vdsOnSettledV / iLoadA) * 1e3 : 0;
  const pCondOnInstantW = vdsOnSettledV > 0 && iLoadA > 0 ? vdsOnSettledV * iLoadA : 0;

  let eCondCapturedJ = 0;
  let eDtCapturedJ = 0;
  const inSwWin = (idx: number): boolean => {
    if (offWindow && idx >= offWindow.tStartIdx && idx <= offWindow.tEndIdx) return true;
    if (onWindow && idx >= onWindow.tStartIdx && idx <= onWindow.tEndIdx) return true;
    return false;
  };
  for (let j = 1; j < len; j++) {
    if (inSwWin(j) && inSwWin(j - 1)) continue;
    const dt = Math.max(0, time[j] - time[j - 1]);
    if (dt <= 0 || (Number.isFinite(gapThresholdSec) && dt > gapThresholdSec)) continue;
    const vg0 = vgs[j - 1];
    const vg1 = vgs[j];
    const vd0 = vds[j - 1];
    const vd1 = vds[j];
    const id0 = ids[j - 1];
    const id1 = ids[j];
    if (!Number.isFinite(vg0) || !Number.isFinite(vg1) || !Number.isFinite(vd0) || !Number.isFinite(vd1) || !Number.isFinite(id0) || !Number.isFinite(id1)) {
      continue;
    }
    if (vg0 >= vgsHiThresh && vg1 >= vgsHiThresh && vd0 >= 0 && vd1 >= 0 && vd0 < 0.25 * vBusSteadyV && vd1 < 0.25 * vBusSteadyV) {
      eCondCapturedJ += 0.5 * (Math.max(0, vd0 * id0) + Math.max(0, vd1 * id1)) * dt;
    } else if (vg0 <= vgsLoThresh && vg1 <= vgsLoThresh && vd0 < -0.25 && vd1 < -0.25 && id0 < -0.2 && id1 < -0.2) {
      // Third-quadrant body-diode dead-time freewheeling
      eDtCapturedJ += 0.5 * (Math.abs(vd0 * id0) + Math.abs(vd1 * id1)) * dt;
    }
  }
  const eCondCapturedUj = Math.max(0, eCondCapturedJ * 1e6);
  const eDtCapturedUj = Math.max(0, eDtCapturedJ * 1e6);

  const eOnSansQrrUj = Math.max(0, eOnUj - eRecChannelInEonUj);
  const eSwTotalUj = eOnUj + eOffUj;
  const avgPowers = computeDptAveragedPowers(
    {
      eOnUj,
      eOnSansQrrUj,
      eOffUj,
      eSwTotalUj,
      eRecUj,
      windowDurationSec: totalSpanSec,
      pCondOnInstantW,
      eCondCapturedUj,
      eDtCapturedUj,
      iLoadA,
    },
    {
      avgFswHz: opts.avgFswHz,
      dutyCycle: opts.dutyCycle,
      deadTimeNs: opts.deadTimeNs,
      vsdV: opts.vsdV,
    }
  );

  return {
    valid: hasTurnOff || hasTurnOn,
    warnings,
    time,
    vgs,
    vds,
    ids,
    vBusSteadyV,
    iLoadA,
    vgsHighV,
    vgsLowV,
    hasTurnOff,
    offWindow,
    eOffUj,
    dvDtOffVPerUs,
    diDtOffAPerUs,
    vdsPeakV,
    overshootV,
    overshootPct,
    fRingOffMHz,
    vMillerOffV,
    tMillerOffNs,
    hasTurnOn,
    onWindow,
    eOnUj,
    eOnSansQrrUj,
    eRecChannelInEonUj,
    dvDtOnVPerUs,
    diDtOnAPerUs,
    vMillerPlateauV,
    tMillerNs,
    vMillerOnV,
    tMillerOnNs,
    iRrPeakA,
    qRrNc,
    eRecUj,
    fRingOnMHz,
    eSwTotalUj,
    eSwTotalSansQrrUj: eOnSansQrrUj + eOffUj,
    eonIncludesQrr: true,
    vdsOnSettledV,
    rdsOnEstMohm,
    pCondOnInstantW,
    eCondCapturedUj,
    eDtCapturedUj,
    windowDurationSec: totalSpanSec,
    ...avgPowers,
  };
}

/**
 * Generates realistic physical Double Pulse Test (DPT) demonstration waveforms
 * (Vgs with Miller plateau, Vds with turn-off inductive overshoot + ringing, Ids with diode reverse recovery).
 */
export function generateDptDemoChannels(): {
  vgsCh: WaveformChannel;
  vdsCh: WaveformChannel;
  idsCh: WaveformChannel;
} {
  const n = 2000;
  const dt = 2e-9; // 2 ns -> 4 us capture (500 MSa/s)
  const t = new Float64Array(n);
  const vgs = new Float32Array(n);
  const vds = new Float32Array(n);
  const ids = new Float32Array(n);

  const vBus = 48.0;
  const iLoad = 45.0;
  const vGp = 4.6;
  const vHigh = 12.0;

  // Timeline:
  // 0.00 - 1.50 us: Pulse 1 charging inductor (Vgs=12V, Vds~0.2V, Ids ramps 0 -> 45A)
  // 1.50 - 1.62 us: Turn-Off (Vgs 12->0, Vds rises to 48V + 16V overshoot ringing @ 38MHz, Ids drops 45->0)
  // 1.62 - 2.60 us: Freewheeling off-time (Vgs=0, Vds=48V, Ids=0)
  // 2.60 - 2.75 us: Turn-On (Vgs rises 0 -> Miller plateau 4.6V (50ns) -> 12V, Ids rises + Irr 24A recovery @ 42MHz, Vds drops 48->0.2V)
  // 2.75 - 4.00 us: Pulse 2 conduction

  for (let i = 0; i < n; i++) {
    const ti = i * dt;
    t[i] = ti;
    const us = ti * 1e6;

    if (us < 1.48) {
      vgs[i] = vHigh;
      const il = Math.min(iLoad, (us / 1.48) * iLoad);
      ids[i] = il;
      vds[i] = 0.0045 * il;
    } else if (us < 1.54) {
      // Turn-off Miller plateau & Vds rise
      const f = (us - 1.48) / 0.06;
      vgs[i] = f < 0.3 ? vHigh - (f / 0.3) * (vHigh - vGp) : f < 0.7 ? vGp : vGp * (1 - (f - 0.7) / 0.3);
      vds[i] = f < 0.25 ? 0.2 : Math.min(vBus, 0.2 + ((f - 0.25) / 0.65) * (vBus - 0.2));
      ids[i] = f < 0.65 ? iLoad : Math.max(0, iLoad * (1 - (f - 0.65) / 0.35));
    } else if (us < 2.58) {
      // Turn-off overshoot + damped ringing at 36 MHz
      const tr = ti - 1.525e-6;
      vgs[i] = 0;
      const ring = tr > 0 ? 15.5 * Math.exp(-tr / 65e-9) * Math.sin(2 * Math.PI * 36e6 * tr) : 0;
      vds[i] = vBus + ring;
      ids[i] = tr > 0 ? -1.2 * Math.exp(-tr / 40e-9) * Math.sin(2 * Math.PI * 36e6 * tr) : 0;
    } else if (us < 2.74) {
      // Turn-on with clear Miller plateau (2.625 .. 2.675 us) + reverse recovery spike (2.635 .. 2.695 us)
      const f = (us - 2.58) / 0.16;
      if (f < 0.28) {
        vgs[i] = (f / 0.28) * vGp;
      } else if (f < 0.62) {
        vgs[i] = vGp + 0.08 * Math.sin((f - 0.28) * 18);
      } else {
        vgs[i] = vGp + ((f - 0.62) / 0.38) * (vHigh - vGp);
      }

      // Ids rises from 0 -> iLoad + Irr peak 24A then rings down
      if (f < 0.22) {
        ids[i] = 0;
        vds[i] = vBus;
      } else if (f < 0.36) {
        const rf = (f - 0.22) / 0.14;
        ids[i] = rf * iLoad;
        vds[i] = vBus - rf * 4.5; // L_loop * di/dt drop
      } else if (f < 0.72) {
        const rrPhase = (f - 0.36) / 0.36;
        const rrPulse = 24.0 * Math.sin(Math.PI * rrPhase) * Math.exp(-rrPhase * 1.1);
        ids[i] = iLoad + Math.max(0, rrPulse);
        const fallFrac = Math.min(1, Math.max(0, (f - 0.40) / 0.28));
        vds[i] = (vBus - 4.5) * (1 - fallFrac) + 0.2 * fallFrac;
      } else {
        const tAfter = (f - 0.72) * 0.16e-6;
        ids[i] = iLoad + 5.5 * Math.exp(-tAfter / 35e-9) * Math.sin(2 * Math.PI * 42e6 * tAfter);
        vds[i] = 0.2 + 1.8 * Math.exp(-tAfter / 25e-9) * Math.sin(2 * Math.PI * 42e6 * tAfter);
      }
    } else {
      vgs[i] = vHigh;
      const il = iLoad + (us - 2.74) * 3.5;
      ids[i] = il;
      vds[i] = 0.0045 * il;
    }
  }

  const make = (id: string, name: string, unit: string, color: string, arr: Float32Array): WaveformChannel => ({
    id,
    name,
    unit,
    color,
    t,
    v: arr,
    visible: true,
    vMin: -10,
    vMax: 100,
    coupling: 'DC',
    inverted: false,
    isMath: false,
    sourceChannelIds: [],
    fs: 1 / dt,
    dt,
    metadata: analyzeSamplingQuality(t),
  });

  return {
    vgsCh: make('dpt_demo_vgs', 'Vgs_Demo', 'V', '#f59e0b', vgs),
    vdsCh: make('dpt_demo_vds', 'Vds_Demo', 'V', '#22d3ee', vds),
    idsCh: make('dpt_demo_ids', 'Ids_Demo', 'A', '#fb7185', ids),
  };
}

// ---------------------------------------------------------------------------
// Hardware Measured-Data 4D DPT LUT Template, Validation & Serialization
// ---------------------------------------------------------------------------

export interface DptLutTemplatePoint {
  vBusV: number | null;
  iLoadA: number | null;
  tjC: number | null;
  rgOnOhm: number | null;
  rgOffOhm: number | null;
  eOnUj: number | null;
  eOffUj: number | null;
  qRrNc: number | null;
  eOnSansQrrUj?: number | null;
}

export interface DptLutTemplateDocument {
  schema: 'wave-test-dpt-4d-lut';
  schemaVersion: 1;
  devicePartNumber: string;
  provenance: 'measured';
  note: string;
  units: {
    vBusV: 'V';
    iLoadA: 'A';
    tjC: 'degC';
    rgOnOhm: 'Ohm';
    rgOffOhm: 'Ohm';
    eOnUj: 'uJ';
    eOffUj: 'uJ';
    qRrNc: 'nC';
  };
  points: DptLutTemplatePoint[];
}

export interface DptLutCoverageSummary {
  pointCount: number;
  uniqueVbusCount: number;
  uniqueIloadCount: number;
  uniqueTjCount: number;
  uniqueRgCount: number;
  vBusRangeV: [number, number] | null;
  iLoadRangeA: [number, number] | null;
  tjRangeC: [number, number] | null;
  rgRangeOhm: [number, number] | null;
  coversAutomotive9to16V: boolean;
  statusGlyph: '●' | '▲' | '✖';
  statusText: string;
}

export interface DptLutImportResult {
  points: DptOperatingPoint[];
  summary: DptLutCoverageSummary;
  devicePartNumber?: string;
  format: 'json' | 'csv';
}

export function createDptLutImportTemplate(devicePartNumber: string = 'BUK7Q6R0-40H'): DptLutTemplateDocument {
  const voltages = [9, 13.5, 16];
  const currents = [10, 30, 60];
  const temps = [25, 125];
  const points: DptLutTemplatePoint[] = [];

  for (const vBusV of voltages) {
    for (const iLoadA of currents) {
      for (const tjC of temps) {
        points.push({
          vBusV,
          iLoadA,
          tjC,
          rgOnOhm: null,
          rgOffOhm: null,
          eOnUj: null,
          eOffUj: null,
          qRrNc: null,
          eOnSansQrrUj: null,
        });
      }
    }
  }

  return {
    schema: 'wave-test-dpt-4d-lut',
    schemaVersion: 1,
    devicePartNumber,
    provenance: 'measured',
    note: '双脉冲实测 4D 开关损耗模板（覆盖 9/13.5/16V 车用边界）。请填入真实 DPT 实测数据；禁止使用数据手册开关时间推算伪造 Eon/Eoff，未填写的 null 占位行将被导入器拦截。',
    units: {
      vBusV: 'V',
      iLoadA: 'A',
      tjC: 'degC',
      rgOnOhm: 'Ohm',
      rgOffOhm: 'Ohm',
      eOnUj: 'uJ',
      eOffUj: 'uJ',
      qRrNc: 'nC',
    },
    points,
  };
}

export function createDptLutImportCsvTemplate(devicePartNumber: string = 'BUK7Q6R0-40H'): string {
  const doc = createDptLutImportTemplate(devicePartNumber);
  const lines: string[] = [
    `# WAVE-Test 4D DPT LUT Measured Template | Device=${devicePartNumber} | Provenance=measured`,
    '# Fill measured values for rgOnOhm, rgOffOhm, eOnUj, eOffUj, qRrNc (blank cells are rejected on import)',
    'vBusV,iLoadA,tjC,rgOnOhm,rgOffOhm,eOnUj,eOffUj,qRrNc,eOnSansQrrUj',
  ];
  for (const pt of doc.points) {
    lines.push(`${pt.vBusV},${pt.iLoadA},${pt.tjC},,,,,,`);
  }
  return lines.join('\n') + '\n';
}

export function summarizeDptLutCoverage(points: DptOperatingPoint[]): DptLutCoverageSummary {
  if (!points || points.length === 0) {
    return {
      pointCount: 0,
      uniqueVbusCount: 0,
      uniqueIloadCount: 0,
      uniqueTjCount: 0,
      uniqueRgCount: 0,
      vBusRangeV: null,
      iLoadRangeA: null,
      tjRangeC: null,
      rgRangeOhm: null,
      coversAutomotive9to16V: false,
      statusGlyph: '✖',
      statusText: '暂无实测 DPT 矩阵点',
    };
  }

  const vSet = new Set<string>();
  const iSet = new Set<string>();
  const tSet = new Set<string>();
  const rSet = new Set<string>();
  let vMin = Infinity;
  let vMax = -Infinity;
  let iMin = Infinity;
  let iMax = -Infinity;
  let tMin = Infinity;
  let tMax = -Infinity;
  let rMin = Infinity;
  let rMax = -Infinity;

  for (const pt of points) {
    vSet.add(pt.vBusV.toFixed(3));
    iSet.add(pt.iLoadA.toFixed(3));
    tSet.add(pt.tjC.toFixed(2));
    const rgEff = Number.isFinite(pt.rgOhm)
      ? pt.rgOhm
      : 0.5 * ((pt.rgOnOhm ?? 0) + (pt.rgOffOhm ?? 0));
    rSet.add(rgEff.toFixed(3));
    if (pt.vBusV < vMin) vMin = pt.vBusV;
    if (pt.vBusV > vMax) vMax = pt.vBusV;
    if (pt.iLoadA < iMin) iMin = pt.iLoadA;
    if (pt.iLoadA > iMax) iMax = pt.iLoadA;
    if (pt.tjC < tMin) tMin = pt.tjC;
    if (pt.tjC > tMax) tMax = pt.tjC;
    if (rgEff < rMin) rMin = rgEff;
    if (rgEff > rMax) rMax = rgEff;
  }

  const coversAutomotive9to16V = vMin <= 9.0 + 1e-6 && vMax >= 16.0 - 1e-6 && vSet.size >= 2;
  const statusGlyph: '●' | '▲' = coversAutomotive9to16V ? '●' : '▲';
  const statusText = coversAutomotive9to16V
    ? '已覆盖 9～16V 车用母线包络'
    : `未完整覆盖 9～16V（当前 ${vMin.toFixed(1)}～${vMax.toFixed(1)}V）`;

  return {
    pointCount: points.length,
    uniqueVbusCount: vSet.size,
    uniqueIloadCount: iSet.size,
    uniqueTjCount: tSet.size,
    uniqueRgCount: rSet.size,
    vBusRangeV: [vMin, vMax],
    iLoadRangeA: [iMin, iMax],
    tjRangeC: [tMin, tMax],
    rgRangeOhm: [rMin, rMax],
    coversAutomotive9to16V,
    statusGlyph,
    statusText,
  };
}

function validateAndBuildDptPoint(
  raw: Record<string, unknown>,
  rowLabel: string,
  index: number
): DptOperatingPoint {
  const reqNum = (key: string, label: string, min: number, max: number, strictGtMin: boolean = false): number => {
    const val = raw[key];
    if (val === null || val === undefined || val === '') {
      throw new Error(`${rowLabel} 缺少必填实测字段 ${label}（${key}）；不允许空白或 null 占位值参与计算。`);
    }
    const n = typeof val === 'number' ? val : Number(String(val).trim());
    if (!Number.isFinite(n)) {
      throw new Error(`${rowLabel} 字段 ${label}（${key}）不是有效有限数值。`);
    }
    if (strictGtMin ? n <= min : n < min || n > max) {
      throw new Error(`${rowLabel} 字段 ${label}（${key}=${n}）超出物理允许范围 (${min}～${max})。`);
    }
    if (n > max) {
      throw new Error(`${rowLabel} 字段 ${label}（${key}=${n}）超出物理允许范围 (${min}～${max})。`);
    }
    return n;
  };

  const optNum = (key: string): number | undefined => {
    const val = raw[key];
    if (val === null || val === undefined || val === '') return undefined;
    const n = typeof val === 'number' ? val : Number(String(val).trim());
    if (!Number.isFinite(n)) {
      throw new Error(`${rowLabel} 可选字段 ${key} 不是有效有限数值。`);
    }
    return n;
  };

  const vBusV = reqNum('vBusV', '母线电压 Vbus', 0, 2000, true);
  const iLoadA = reqNum('iLoadA', '负载电流 Iload', 0, 5000, true);
  const tjC = reqNum('tjC', '结温 Tj', -55, 225, false);

  const rawRgOn = optNum('rgOnOhm');
  const rawRgOff = optNum('rgOffOhm');
  const rawRg = optNum('rgOhm');
  if (rawRgOn === undefined && rawRgOff === undefined && rawRg === undefined) {
    throw new Error(`${rowLabel} 缺少必填门极电阻（rgOnOhm/rgOffOhm 或 rgOhm）；不允许空白或 null 占位值。`);
  }
  const rgOnOhm = rawRgOn ?? rawRg ?? rawRgOff!;
  const rgOffOhm = rawRgOff ?? rawRg ?? rawRgOn!;
  if (rgOnOhm < 0 || rgOnOhm > 1000 || rgOffOhm < 0 || rgOffOhm > 1000) {
    throw new Error(`${rowLabel} 门极电阻 rgOnOhm/rgOffOhm 超出物理范围 [0, 1000] Ω。`);
  }
  const rgOhm = rawRg ?? 0.5 * (rgOnOhm + rgOffOhm);

  const eOnUj = reqNum('eOnUj', '开通损耗 Eon', 0, 1e6, false);
  const eOffUj = reqNum('eOffUj', '关断损耗 Eoff', 0, 1e6, false);
  const qRrNc = reqNum('qRrNc', '反向恢复电荷 Qrr', 0, 1e6, false);
  const eOnSansQrrUj = optNum('eOnSansQrrUj');
  if (eOnSansQrrUj !== undefined && (eOnSansQrrUj < 0 || eOnSansQrrUj > eOnUj + 1e-6)) {
    throw new Error(`${rowLabel} 字段 eOnSansQrrUj (${eOnSansQrrUj} µJ) 必须位于 [0, Eon=${eOnUj}] 区间内。`);
  }

  return {
    id: `dpt_imp_${index + 1}_${Math.round(vBusV * 10)}_${Math.round(iLoadA * 10)}`,
    vBusV,
    iLoadA,
    tjC,
    rgOhm,
    rgOnOhm,
    rgOffOhm,
    eOnUj,
    eOffUj,
    qRrNc,
    eOnSansQrrUj,
  };
}

export function parseDptLutImportText(rawText: string): DptLutImportResult {
  const trimmed = (rawText || '').trim();
  if (!trimmed) {
    throw new Error('4D DPT 实测文件内容为空。');
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`4D DPT JSON 语法无效：${err instanceof Error ? err.message : String(err)}`);
    }

    let rawPoints: unknown[];
    let devicePartNumber: string | undefined;
    if (Array.isArray(parsed)) {
      rawPoints = parsed;
    } else if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (obj.schema !== undefined && obj.schema !== 'wave-test-dpt-4d-lut') {
        throw new Error(`4D DPT JSON schema 不匹配（期望 wave-test-dpt-4d-lut，收到 ${String(obj.schema)}）。`);
      }
      if (!Array.isArray(obj.points)) {
        throw new Error('4D DPT JSON 缺少 points 数组。');
      }
      rawPoints = obj.points;
      if (typeof obj.devicePartNumber === 'string' && obj.devicePartNumber.trim()) {
        devicePartNumber = obj.devicePartNumber.trim();
      }
    } else {
      throw new Error('4D DPT JSON 根对象格式无效。');
    }

    if (rawPoints.length === 0) {
      throw new Error('4D DPT JSON 的 points 数组为空，至少需要 1 个已实测工况点。');
    }

    const points = rawPoints.map((item, idx) => {
      if (!item || typeof item !== 'object') {
        throw new Error(`第 ${idx + 1} 个点不是有效对象。`);
      }
      return validateAndBuildDptPoint(item as Record<string, unknown>, `第 ${idx + 1} 条记录`, idx);
    });

    return {
      points,
      summary: summarizeDptLutCoverage(points),
      devicePartNumber,
      format: 'json',
    };
  }

  // CSV mode
  const rawLines = trimmed.split(/\r?\n/);
  const dataLines: Array<{ lineNo: number; text: string }> = [];
  let devicePartNumber: string | undefined;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const m = line.match(/Device\s*=\s*([^|,\s]+)/i);
      if (m && m[1]) devicePartNumber = m[1].trim();
      continue;
    }
    dataLines.push({ lineNo: i + 1, text: line });
  }

  if (dataLines.length < 2) {
    throw new Error('4D DPT CSV 至少需要表头行与 1 行实测数据。');
  }

  const headerCells = dataLines[0].text.split(',').map((h) => h.trim());
  const colIndexMap: Record<string, number> = {};
  const aliasToField: Record<string, string> = {
    vbusv: 'vBusV',
    vbus: 'vBusV',
    vds: 'vBusV',
    iloada: 'iLoadA',
    iload: 'iLoadA',
    id: 'iLoadA',
    tjc: 'tjC',
    tj: 'tjC',
    rgohm: 'rgOhm',
    rg: 'rgOhm',
    rgonohm: 'rgOnOhm',
    rgon: 'rgOnOhm',
    rg_on: 'rgOnOhm',
    rgoffohm: 'rgOffOhm',
    rgoff: 'rgOffOhm',
    rg_off: 'rgOffOhm',
    eonuj: 'eOnUj',
    eon: 'eOnUj',
    eoffuj: 'eOffUj',
    eoff: 'eOffUj',
    qrrnc: 'qRrNc',
    qrr: 'qRrNc',
    qr: 'qRrNc',
    eonsansqrruj: 'eOnSansQrrUj',
  };

  headerCells.forEach((rawHeader, colIdx) => {
    const norm = rawHeader.replace(/[^a-zA-Z0-9_]/g, '').toLowerCase();
    const mapped = aliasToField[norm];
    if (mapped) colIndexMap[mapped] = colIdx;
  });

  if (colIndexMap.vBusV === undefined || colIndexMap.iLoadA === undefined || colIndexMap.eOnUj === undefined || colIndexMap.eOffUj === undefined) {
    throw new Error('4D DPT CSV 缺少必要表头列（需包含 vBusV, iLoadA, tjC, rgOnOhm/rgOffOhm, eOnUj, eOffUj, qRrNc）。');
  }

  const points: DptOperatingPoint[] = [];
  for (let r = 1; r < dataLines.length; r++) {
    const entry = dataLines[r];
    const cells = entry.text.split(',').map((c) => c.trim());
    const rec: Record<string, unknown> = {};
    for (const [field, colIdx] of Object.entries(colIndexMap)) {
      rec[field] = colIdx < cells.length ? cells[colIdx] : '';
    }
    points.push(validateAndBuildDptPoint(rec, `CSV 第 ${entry.lineNo} 行`, r - 1));
  }

  return {
    points,
    summary: summarizeDptLutCoverage(points),
    devicePartNumber,
    format: 'csv',
  };
}

export function serializeDptLutToJson(
  points: DptOperatingPoint[],
  devicePartNumber: string = 'BUK7Q6R0-40H'
): string {
  const doc: DptLutTemplateDocument = {
    schema: 'wave-test-dpt-4d-lut',
    schemaVersion: 1,
    devicePartNumber,
    provenance: 'measured',
    note: '由 WAVE-Test 导出的 4D DPT 实测开关损耗查找表档案。',
    units: {
      vBusV: 'V',
      iLoadA: 'A',
      tjC: 'degC',
      rgOnOhm: 'Ohm',
      rgOffOhm: 'Ohm',
      eOnUj: 'uJ',
      eOffUj: 'uJ',
      qRrNc: 'nC',
    },
    points: points.map((pt) => ({
      vBusV: pt.vBusV,
      iLoadA: pt.iLoadA,
      tjC: pt.tjC,
      rgOnOhm: pt.rgOnOhm ?? pt.rgOhm,
      rgOffOhm: pt.rgOffOhm ?? pt.rgOhm,
      eOnUj: pt.eOnUj,
      eOffUj: pt.eOffUj,
      qRrNc: pt.qRrNc,
      ...(pt.eOnSansQrrUj !== undefined ? { eOnSansQrrUj: pt.eOnSansQrrUj } : {}),
    })),
  };
  return JSON.stringify(doc, null, 2);
}

export function serializeDptLutToCsv(
  points: DptOperatingPoint[],
  devicePartNumber: string = 'BUK7Q6R0-40H'
): string {
  const lines: string[] = [
    `# WAVE-Test 4D DPT LUT Export | Device=${devicePartNumber} | Provenance=measured`,
    'vBusV,iLoadA,tjC,rgOnOhm,rgOffOhm,eOnUj,eOffUj,qRrNc,eOnSansQrrUj',
  ];
  for (const pt of points) {
    lines.push(
      [
        pt.vBusV,
        pt.iLoadA,
        pt.tjC,
        pt.rgOnOhm ?? pt.rgOhm,
        pt.rgOffOhm ?? pt.rgOhm,
        pt.eOnUj,
        pt.eOffUj,
        pt.qRrNc,
        pt.eOnSansQrrUj !== undefined ? pt.eOnSansQrrUj : '',
      ].join(',')
    );
  }
  return lines.join('\n') + '\n';
}

