/**
 * WAVE-Test Temperature-Dependent Power Behavioral Model (Temp-Power ROM) Engine
 *
 * Pure TypeScript, zero-DOM numerical engine implementing:
 * - Dual-path power extraction (`silicon_direct` pass-through vs `port_vds_ids` deskew + half-bridge Eoss transfer)
 * - Three-state power segmentation (cond / sw / dt) with automatic single-rail (`tot`) fallback
 * - Exact trapezoidal period-window averaging & energy-conserving RDP decimation (<= 0.5% drift)
 * - Constrained 3x3 Gaussian partial-pivoting least-squares temperature fitting centered at T_ref = 25°C
 * - Off-diagonal half-bridge Qrr(Tj_fw) cross-coupling identification with honest provenance degradation
 * - Physical sanity auditing across [-55, 200]°C with automatic linear order-reduction safeguard
 * - Mode B (HB_LOSS_ROM) extraction from 4D DPT LUT + static conduction parameters & Tab 4 Rds(on)-Tj export
 */

import type { WaveformChannel } from '../../types/models';
import { evaluateNonlinearEossUj, parseSiUnitScale } from '../thermalEngine';
import { computeChannelMean } from '../oscilloscopeScale';
import { parseLtspiceStepParams } from '../../parsers/ltspiceParser';
import type { DptOperatingPoint } from '../dptAnalyzer';
import type { RdsOnTempCurve, RdsOnTempCurvePoint } from './types';
import type {
  CompressedPowerRail,
  CrossCouplingFit,
  PhysicsAuditCheck,
  PowerRailKey,
  PowerRailPoint,
  PowerRailSplitMode,
  PowerSourceMode,
  RomTopologyMode,
  TempModelProvenance,
  TempPolyFit,
  TempPowerPhysicsAudit,
  TempPowerRomModeAOptions,
  TempPowerRomModeAResult,
  TempPowerRomModeBInput,
  TempPowerRomModeBResult,
  TempStepWaveform,
} from './tempPowerRomTypes';

const DEFAULT_T_REF_C = 25;
const TEMP_AUDIT_MIN_C = -55;
const TEMP_AUDIT_MAX_C = 200;
const TEMP_AUDIT_STEP_C = 5;

/**
 * Extracts the exact analytical time/value series from a channel,
 * honoring raw adaptive-solver timestamps when unmodified.
 */
function getAnalyticalSeries(ch: WaveformChannel): { t: Float64Array; v: Float32Array } {
  if (!ch.hasEdits && ch.rawT && ch.rawV && ch.rawT.length === ch.rawV.length && ch.rawT.length >= 2) {
    return { t: ch.rawT, v: ch.rawV };
  }
  return { t: ch.t, v: ch.v };
}

function getScaledDisplayValue(ch: WaveformChannel, vRaw: number, acMean: number, scale: number): number {
  let val = vRaw - acMean;
  if (ch.inverted) val = -val;
  return val * scale;
}

function sampleSeriesLinear(t: Float64Array, v: Float32Array, targetT: number): number {
  const n = t.length;
  if (n === 0) return Number.NaN;
  if (targetT <= t[0]) return v[0];
  if (targetT >= t[n - 1]) return v[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (t[mid] <= targetT) lo = mid;
    else hi = mid;
  }
  const dt = t[hi] - t[lo];
  const frac = dt > 1e-18 ? (targetT - t[lo]) / dt : 0;
  return v[lo] + frac * (v[hi] - v[lo]);
}

/**
 * Exact trapezoidal integral of piecewise-linear series over [tStart, tEnd].
 */
export function computeTrapezoidalEnergy(t: ArrayLike<number>, p: ArrayLike<number>): number {
  let energy = 0;
  const n = Math.min(t.length, p.length);
  for (let i = 1; i < n; i++) {
    const dt = t[i] - t[i - 1];
    if (!(dt > 0)) continue;
    const p0 = p[i - 1];
    const p1 = p[i];
    if (!Number.isFinite(p0) || !Number.isFinite(p1)) continue;
    energy += 0.5 * (p0 + p1) * dt;
  }
  return energy;
}

export function computeRailPointsEnergy(pts: PowerRailPoint[]): number {
  let energy = 0;
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i].t - pts[i - 1].t;
    if (!(dt > 0)) continue;
    energy += 0.5 * (pts[i - 1].p + pts[i].p) * dt;
  }
  return energy;
}

/**
 * Solves dense N x N linear system A x = b via Gaussian elimination with partial pivoting.
 */
export function solveLinearSystemGaussian(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  if (n === 0 || A.length !== n) return null;
  const mat = A.map((row) => [...row]);
  const rhs = [...b];

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(mat[col][col]);
    for (let r = col + 1; r < n; r++) {
      const av = Math.abs(mat[r][col]);
      if (av > maxAbs) {
        maxAbs = av;
        pivotRow = r;
      }
    }
    if (!Number.isFinite(maxAbs) || maxAbs < 1e-15) return null;

    if (pivotRow !== col) {
      const tmpRow = mat[col];
      mat[col] = mat[pivotRow];
      mat[pivotRow] = tmpRow;
      const tmpRhs = rhs[col];
      rhs[col] = rhs[pivotRow];
      rhs[pivotRow] = tmpRhs;
    }

    const diag = mat[col][col];
    for (let r = col + 1; r < n; r++) {
      const factor = mat[r][col] / diag;
      if (factor === 0) continue;
      for (let c = col; c < n; c++) {
        mat[r][c] -= factor * mat[col][c];
      }
      rhs[r] -= factor * rhs[col];
    }
  }

  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = rhs[r];
    for (let c = r + 1; c < n; c++) {
      sum -= mat[r][c] * x[c];
    }
    x[r] = sum / mat[r][r];
    if (!Number.isFinite(x[r])) return null;
  }
  return x;
}

/**
 * Infers junction temperature(s) from a WaveformChannel's verified `stepParams`,
 * `ltspiceStepLabel` key=value pairs, or explicit temperature token in channel name.
 * NEVER infers temperature from bare Run numbers (e.g. "Run 25" returns null).
 */
export function inferTemperaturesFromChannel(ch: WaveformChannel): {
  tjC: number | null;
  tjLowC?: number;
  label: string;
  provenance: import('./tempPowerRomTypes').TempLabelProvenance;
} {
  const findParam = (dict: Record<string, number>, patterns: RegExp[]): number | null => {
    for (const pat of patterns) {
      for (const [k, v] of Object.entries(dict)) {
        if (pat.test(k) && Number.isFinite(v)) return v;
      }
    }
    return null;
  };

  const tjHPatterns = [/^t_?j_?h$/i, /^t_?h$/i, /^tj_?high$/i, /^t_?hi$/i];
  const tjLPatterns = [/^t_?j_?l$/i, /^t_?l$/i, /^tj_?low$/i, /^t_?lo$/i, /^t_?fw$/i];
  const tjGenPatterns = [/^t_?j$/i, /^temp$/i, /^temperature$/i];

  // Priority 1: Structured stepParams (from LTspice Step Information or matched .log)
  if (ch.stepParams && Object.keys(ch.stepParams).length > 0) {
    const tjH = findParam(ch.stepParams, tjHPatterns);
    const tjL = findParam(ch.stepParams, tjLPatterns);
    const tjGen = findParam(ch.stepParams, tjGenPatterns);
    if (tjH !== null) {
      return {
        tjC: tjH,
        tjLowC: tjL !== null ? tjL : undefined,
        label: ch.ltspiceStepLabel || ch.name,
        provenance: 'step_param',
      };
    }
    if (tjGen !== null) {
      return {
        tjC: tjGen,
        label: ch.ltspiceStepLabel || ch.name,
        provenance: 'step_param',
      };
    }
  }

  // Priority 2: Explicit key=value pairs in ltspiceStepLabel or channel name
  const labelParams = {
    ...parseLtspiceStepParams(ch.ltspiceStepLabel),
    ...parseLtspiceStepParams(ch.name),
  };
  if (Object.keys(labelParams).length > 0) {
    const tjH = findParam(labelParams, tjHPatterns);
    const tjL = findParam(labelParams, tjLPatterns);
    const tjGen = findParam(labelParams, tjGenPatterns);
    if (tjH !== null) {
      return {
        tjC: tjH,
        tjLowC: tjL !== null ? tjL : undefined,
        label: ch.ltspiceStepLabel || ch.name,
        provenance: 'channel_label',
      };
    }
    if (tjGen !== null) {
      return {
        tjC: tjGen,
        label: ch.ltspiceStepLabel || ch.name,
        provenance: 'channel_label',
      };
    }
  }

  // Priority 3: Explicit temperature marker in channel name (strip any "Run <n>" first so Run # is NEVER misread)
  const sanitizedName = (ch.name || '').replace(/\[?\bRun\s*:?\s*\d+(?:\/\d+)?\b\]?/gi, ' ');
  const m =
    /(?:tj|temp|t_?j)[\s_:=]*([+-]?\d+(?:\.\d+)?)\s*(?:°?c|degc)?\b/i.exec(sanitizedName) ||
    /([+-]?\d+(?:\.\d+)?)\s*(?:°c|degc)\b/i.exec(sanitizedName) ||
    /[_@\s]([+-]?\d+(?:\.\d+)?)C\b/.exec(sanitizedName);
  if (m) {
    const val = Number.parseFloat(m[1]);
    if (Number.isFinite(val) && val >= -60 && val <= 250) {
      return { tjC: val, label: ch.ltspiceStepLabel || ch.name, provenance: 'channel_label' };
    }
  }
  return { tjC: null, label: ch.ltspiceStepLabel || ch.name, provenance: 'unverified' };
}

interface ExtractedWaveRails {
  tRel: Float64Array;
  durationSec: number;
  splitMode: PowerRailSplitMode;
  rails: Partial<Record<PowerRailKey, Float64Array>>;
  meanPowers: Partial<Record<PowerRailKey, number>>;
  detectedFswHz: number | null;
  eossAppliedUj: number;
  zvsTurnOnCount: number;
  warnings: string[];
}

/**
 * Computes instantaneous power & three-state rail split (`cond`, `sw`, `dt` or `tot`)
 * for a single temperature step waveform.
 *
 * In `port_vds_ids` mode, enforces half-bridge Coss energy transfer:
 *   E_off,heat = max(0, E_off,port - E_oss)
 *   E_on,heat  = E_on,port + E_oss
 */
function extractStepInstantaneousRails(
  step: TempStepWaveform,
  opts: TempPowerRomModeAOptions,
  useLowSideChannel = false
): ExtractedWaveRails {
  const warnings: string[] = [];
  const pCh = useLowSideChannel ? step.pSiliconLow : step.pSilicon;
  const vgsCh = useLowSideChannel ? step.vgsLow : step.vgs;
  const vdsCh = useLowSideChannel ? step.vdsLow : step.vds;
  const idsCh = useLowSideChannel ? step.idsLow : step.ids;

  let baseT: Float64Array;
  let pTotal: Float64Array;
  let vdsArr: Float64Array | null = null;
  let idsArr: Float64Array | null = null;
  let vgsArr: Float64Array | null = null;
  let eossAppliedUj = 0;
  let zvsTurnOnCount = 0;

  if (step.powerSource === 'silicon_direct') {
    if (!pCh) {
      throw new Error(`温度点 ${step.tjC}°C 在 silicon_direct 模式下缺少硅片功率通道 P。`);
    }
    const { t: rawT, v: rawV } = getAnalyticalSeries(pCh);
    const pScale = parseSiUnitScale(pCh.unit, 'W', pCh.name);
    const pMeanAc = pCh.coupling === 'AC' ? computeChannelMean(pCh) : 0;

    let i0 = 0;
    let i1 = rawT.length - 1;
    if (opts.tStart !== undefined) while (i0 < rawT.length && rawT[i0] < opts.tStart) i0++;
    if (opts.tEnd !== undefined) while (i1 > i0 && rawT[i1] > opts.tEnd) i1--;
    const len = i1 - i0 + 1;
    if (len < 4) throw new Error(`温度点 ${step.tjC}°C 在选定时间窗内样本不足 4 点。`);

    baseT = new Float64Array(len);
    pTotal = new Float64Array(len);
    let pPeakAbs = 0;
    let negMin = 0;
    for (let k = 0; k < len; k++) {
      baseT[k] = rawT[i0 + k];
      const val = getScaledDisplayValue(pCh, rawV[i0 + k], pMeanAc, pScale);
      const pv = Number.isFinite(val) ? val : 0;
      pTotal[k] = pv;
      if (Math.abs(pv) > pPeakAbs) pPeakAbs = Math.abs(pv);
      if (pv < negMin) negMin = pv;
    }
    if (pPeakAbs > 1e-6 && Math.abs(negMin) > 0.02 * pPeakAbs) {
      warnings.push(
        `温度点 ${step.tjC}°C 的硅片功率通道出现负值 (min=${negMin.toFixed(2)}W)；已保留带符号原始积分以防整流偏置，请核查通道极性或零偏。`
      );
    }

    if (vgsCh) {
      const { t: gt, v: gv } = getAnalyticalSeries(vgsCh);
      const gScale = parseSiUnitScale(vgsCh.unit, 'V', vgsCh.name);
      const gMean = vgsCh.coupling === 'AC' ? computeChannelMean(vgsCh) : 0;
      vgsArr = new Float64Array(len);
      for (let k = 0; k < len; k++) {
        vgsArr[k] = getScaledDisplayValue(vgsCh, sampleSeriesLinear(gt, gv, baseT[k]), gMean, gScale);
      }
    }
    if (vdsCh) {
      const { t: vt, v: vv } = getAnalyticalSeries(vdsCh);
      const vScale = parseSiUnitScale(vdsCh.unit, 'V', vdsCh.name);
      const vMean = vdsCh.coupling === 'AC' ? computeChannelMean(vdsCh) : 0;
      vdsArr = new Float64Array(len);
      for (let k = 0; k < len; k++) {
        vdsArr[k] = getScaledDisplayValue(vdsCh, sampleSeriesLinear(vt, vv, baseT[k]), vMean, vScale);
      }
    }
  } else {
    // port_vds_ids mode: Deskew + half-bridge Eoss transfer correction (signed port energy + ZVS guard + optional nonlinear Eoss(V))
    if (!vdsCh || !idsCh) {
      throw new Error(`温度点 ${step.tjC}°C 在 port_vds_ids 模式下需要同时提供 Vds 与 Ids 通道。`);
    }
    const { t: vt, v: vv } = getAnalyticalSeries(vdsCh);
    const { t: it, v: iv } = getAnalyticalSeries(idsCh);
    const vScale = parseSiUnitScale(vdsCh.unit, 'V', vdsCh.name, { strict: true });
    const iScale = parseSiUnitScale(idsCh.unit, 'A', idsCh.name, { strict: true });
    const vMean = vdsCh.coupling === 'AC' ? computeChannelMean(vdsCh) : 0;
    const iMean = idsCh.coupling === 'AC' ? computeChannelMean(idsCh) : 0;
    const deskewSec = (opts.deskewNs ?? 0) * 1e-9;

    let i0 = 0;
    let i1 = vt.length - 1;
    if (opts.tStart !== undefined) while (i0 < vt.length && vt[i0] < opts.tStart) i0++;
    if (opts.tEnd !== undefined) while (i1 > i0 && vt[i1] > opts.tEnd) i1--;
    const len = i1 - i0 + 1;
    if (len < 4) throw new Error(`温度点 ${step.tjC}°C 在选定时间窗内样本不足 4 点。`);

    baseT = new Float64Array(len);
    pTotal = new Float64Array(len);
    vdsArr = new Float64Array(len);
    idsArr = new Float64Array(len);
    for (let k = 0; k < len; k++) {
      const tk = vt[i0 + k];
      baseT[k] = tk;
      const vVal = getScaledDisplayValue(vdsCh, vv[i0 + k], vMean, vScale);
      const iVal = getScaledDisplayValue(idsCh, sampleSeriesLinear(it, iv, tk - deskewSec), iMean, iScale);
      vdsArr[k] = Number.isFinite(vVal) ? vVal : 0;
      idsArr[k] = Number.isFinite(iVal) ? iVal : 0;
      pTotal[k] = Number.isFinite(vVal) && Number.isFinite(iVal) ? vVal * iVal : 0;
    }

    if (vgsCh) {
      const { t: gt, v: gv } = getAnalyticalSeries(vgsCh);
      const gScale = parseSiUnitScale(vgsCh.unit, 'V', vgsCh.name);
      const gMean = vgsCh.coupling === 'AC' ? computeChannelMean(vgsCh) : 0;
      vgsArr = new Float64Array(len);
      for (let k = 0; k < len; k++) {
        vgsArr[k] = getScaledDisplayValue(vgsCh, sampleSeriesLinear(gt, gv, baseT[k]), gMean, gScale);
      }
    }

    // Half-bridge Coss energy transfer correction:
    // E_off,heat = max(0, E_off,port - E_oss), E_on,heat = E_on,port + E_oss (hard turn-on only; ZVS skips +E_oss)
    const eossUjScalar = Math.max(0, opts.eossUj ?? 0);
    const hasEossCorrection = Boolean(opts.eossCurve) || eossUjScalar > 0;
    if (hasEossCorrection) {
      let vMin = Infinity;
      let vMax = -Infinity;
      for (let k = 0; k < len; k++) {
        if (vdsArr[k] < vMin) vMin = vdsArr[k];
        if (vdsArr[k] > vMax) vMax = vdsArr[k];
      }
      const vSpan = vMax - vMin;

      // Exact 1.0x trapezoidal time-weighted energy adjustment helper (mirrors Tab 2 computeLossWithDeskewAndEoss)
      const applyExactEdgeEnergyDelta = (startIdx: number, endIdx: number, deltaEnergyJ: number) => {
        if (deltaEnergyJ === 0 || endIdx < startIdx) return;
        let trapWeight = 0;
        for (let j = startIdx; j <= endIdx; j++) {
          const dtPrev = j > 0 ? Math.max(0, baseT[j] - baseT[j - 1]) : 0;
          const dtNext = j < len - 1 ? Math.max(0, baseT[j + 1] - baseT[j]) : 0;
          trapWeight += 0.5 * (dtPrev + dtNext);
        }
        if (trapWeight <= 1e-15) return;
        const pAdj = deltaEnergyJ / trapWeight;
        for (let j = startIdx; j <= endIdx; j++) {
          pTotal[j] += pAdj;
        }
      };

      const computeEdgeEossJ = (startIdx: number, endIdx: number): number => {
        if (!opts.eossCurve) {
          eossAppliedUj = eossUjScalar;
          return eossUjScalar * 1e-6;
        }
        let eVLo = Infinity;
        let eVHi = -Infinity;
        for (let j = Math.max(0, startIdx - 1); j <= Math.min(len - 1, endIdx + 1); j++) {
          const vj = Math.max(0, vdsArr![j]);
          if (vj < eVLo) eVLo = vj;
          if (vj > eVHi) eVHi = vj;
        }
        const rHi = evaluateNonlinearEossUj(opts.eossCurve, eVHi, { allowOutOfDomainClamp: true });
        const rLo = evaluateNonlinearEossUj(opts.eossCurve, eVLo, { allowOutOfDomainClamp: true });
        const diffUj = Math.max(0, rHi.eossUj - rLo.eossUj);
        if (diffUj > eossAppliedUj) eossAppliedUj = diffUj;
        return diffUj * 1e-6;
      };

      if (vSpan > 1.0) {
        const vLo = vMin + 0.2 * vSpan;
        const vHi = vMin + 0.8 * vSpan;
        let state: 'low' | 'high' | 'rising' | 'falling' = vdsArr[0] <= vLo ? 'low' : 'high';
        let edgeStart = 0;

        for (let k = 1; k < len; k++) {
          const vk = vdsArr[k];
          if (state === 'low' && vk > vLo) {
            state = 'rising';
            edgeStart = Math.max(0, k - 1);
          } else if (state === 'rising' && vk >= vHi) {
            // Turn-Off edge completed: extend into current tail if Ids still > 5% peak (bounded to <= 2x edge width)
            const coreWidth = Math.max(1, k - edgeStart);
            let edgeEnd = Math.min(len - 1, k + 1);
            let iPeakEdge = 0;
            for (let j = edgeStart; j <= edgeEnd; j++) {
              const ia = Math.abs(idsArr[j]);
              if (ia > iPeakEdge) iPeakEdge = ia;
            }
            const maxTailIdx = Math.min(len - 1, k + Math.max(2, coreWidth));
            while (edgeEnd < maxTailIdx && Math.abs(idsArr[edgeEnd]) > 0.05 * iPeakEdge) {
              edgeEnd++;
            }
            // Integrate SIGNED port energy so reactive Coss/L ringing cancels instead of inflating ePort
            let ePort = 0;
            for (let j = edgeStart + 1; j <= edgeEnd; j++) {
              const dt = baseT[j] - baseT[j - 1];
              if (dt > 0) ePort += 0.5 * (pTotal[j - 1] + pTotal[j]) * dt;
            }
            const edgeEossJ = computeEdgeEossJ(edgeStart, edgeEnd);
            if (ePort > 1e-15 && edgeEossJ > 0) {
              const eSub = Math.min(ePort, edgeEossJ);
              applyExactEdgeEnergyDelta(edgeStart, edgeEnd, -eSub);
            }
            state = 'high';
          } else if (state === 'rising' && vk <= vLo) {
            state = 'low';
          } else if (state === 'high' && vk < vHi) {
            state = 'falling';
            edgeStart = Math.max(0, k - 1);
          } else if (state === 'falling' && vk <= vLo) {
            // Turn-On edge completed: in hard inductive turn-on, Ids rises to +Iload BEFORE Vds collapses;
            // in ZVS soft turn-on, Ids <= 0 throughout active Vds collapse [edgeStart, k - 1].
            const edgeEnd = Math.min(len - 1, k + 1);
            let maxForwardIds = -Infinity;
            const zvsCheckEnd = Math.max(edgeStart, k - 1);
            for (let j = edgeStart; j <= zvsCheckEnd; j++) {
              if (idsArr[j] > maxForwardIds) maxForwardIds = idsArr[j];
            }
            if (maxForwardIds > 0.05) {
              const edgeEossJ = computeEdgeEossJ(edgeStart, edgeEnd);
              if (edgeEossJ > 0) {
                applyExactEdgeEnergyDelta(edgeStart, edgeEnd, +edgeEossJ);
              }
            } else {
              zvsTurnOnCount++;
            }
            state = 'low';
          } else if (state === 'falling' && vk >= vHi) {
            state = 'high';
          }
        }
        if (zvsTurnOnCount > 0) {
          warnings.push(
            `温度点 ${step.tjC}°C 检测到 ${zvsTurnOnCount} 次零/反向电流软开通 (ZVS)，已跳过 +Eoss 补偿以避免虚增开通损耗。`
          );
        }
      }
    }
  }

  const len = baseT.length;
  const t0 = baseT[0];
  const tRel = new Float64Array(len);
  for (let k = 0; k < len; k++) tRel[k] = baseT[k] - t0;
  const durationSec = tRel[len - 1];
  if (!(durationSec > 0)) {
    throw new Error(`温度点 ${step.tjC}°C 的时间跨度必须大于 0。`);
  }

  // Detect switching frequency from Vgs if available
  let detectedFswHz: number | null = null;

  if (!vgsArr) {
    // Degrade gracefully to single total power rail
    const eTot = computeTrapezoidalEnergy(tRel, pTotal);
    return {
      tRel,
      durationSec,
      splitMode: 'single_tot',
      rails: { tot: pTotal },
      meanPowers: { tot: eTot / durationSec },
      detectedFswHz: null,
      eossAppliedUj,
      zvsTurnOnCount,
      warnings,
    };
  }

  // Compute robust Vgs swing
  const sortedVgs = Array.from(vgsArr).filter(Number.isFinite).sort((a, b) => a - b);
  const vgsLow = sortedVgs[Math.floor(sortedVgs.length * 0.05)] ?? 0;
  const vgsHigh = sortedVgs[Math.floor(sortedVgs.length * 0.95)] ?? 10;
  const vgsSpan = vgsHigh - vgsLow;
  if (vgsSpan < 1.0) {
    warnings.push(`温度点 ${step.tjC}°C 的 Vgs 摆幅仅 ${vgsSpan.toFixed(2)}V，自动降级为总功率单轨 tot。`);
    const eTot = computeTrapezoidalEnergy(tRel, pTotal);
    return {
      tRel,
      durationSec,
      splitMode: 'single_tot',
      rails: { tot: pTotal },
      meanPowers: { tot: eTot / durationSec },
      detectedFswHz: null,
      eossAppliedUj,
      zvsTurnOnCount,
      warnings,
    };
  }

  const vgsThresh = opts.vgsThresholdV ?? (vgsLow + 0.5 * vgsSpan);
  const vgsTransLo = vgsLow + 0.1 * vgsSpan;
  const vgsTransHi = vgsLow + 0.9 * vgsSpan;

  // Estimate fsw from Vgs rising crossings
  const risingTimes: number[] = [];
  for (let k = 1; k < len; k++) {
    if (vgsArr[k - 1] < vgsThresh && vgsArr[k] >= vgsThresh) {
      const denom = vgsArr[k] - vgsArr[k - 1];
      const frac = Math.abs(denom) > 1e-12 ? (vgsThresh - vgsArr[k - 1]) / denom : 0.5;
      risingTimes.push(tRel[k - 1] + frac * (tRel[k] - tRel[k - 1]));
    }
  }
  if (risingTimes.length >= 2) {
    const periods: number[] = [];
    for (let i = 1; i < risingTimes.length; i++) {
      const dt = risingTimes[i] - risingTimes[i - 1];
      if (dt > 1e-8) periods.push(dt);
    }
    if (periods.length > 0) {
      periods.sort((a, b) => a - b);
      const medT = periods[periods.length >> 1];
      if (medT > 1e-8) detectedFswHz = 1 / medT;
    }
  }

  // Optional Vds threshold for identifying hard-switching overlap
  let vdsOnThresh = opts.vdsOnThresholdV ?? 2.0;
  let vdsOffThresh = Infinity;
  if (vdsArr) {
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let k = 0; k < len; k++) {
      if (vdsArr[k] < vMin) vMin = vdsArr[k];
      if (vdsArr[k] > vMax) vMax = vdsArr[k];
    }
    const vSpan = Math.max(1e-3, vMax - vMin);
    if (opts.vdsOnThresholdV === undefined) {
      vdsOnThresh = Math.max(0.8, vMin + 0.15 * vSpan);
    }
    vdsOffThresh = vMin + 0.85 * vSpan;
  }

  // Three-state classification preserving exact pointwise sum P_cond + P_sw + P_dt = P_total
  // Includes 1-sample spike debounce on steady-on Vds ringing and 3rd-quadrant freewheeling awareness.
  const pCond = new Float64Array(len);
  const pSw = new Float64Array(len);
  const pDt = new Float64Array(len);

  const isVdsMid = (idx: number): boolean =>
    vdsArr !== null && idx >= 0 && idx < len && vdsArr[idx] > vdsOnThresh && vdsArr[idx] < vdsOffThresh;
  const isVdsHigh = (idx: number): boolean =>
    vdsArr !== null && idx >= 0 && idx < len && vdsArr[idx] > vdsOnThresh;

  for (let k = 0; k < len; k++) {
    const pk = pTotal[k];
    const g = vgsArr[k];
    const inGateTransition = g > vgsTransLo && g < vgsTransHi;
    const rawVdsMid = isVdsMid(k);
    // Debounce isolated 1-sample Vds ringing spikes during steady gate-on/off plateaus
    const debouncedVdsMid = rawVdsMid && (inGateTransition || isVdsMid(k - 1) || isVdsMid(k + 1));
    const highVdsWhileGateOn =
      g >= vgsThresh && isVdsHigh(k) && (inGateTransition || isVdsHigh(k - 1) || isVdsHigh(k + 1));
    const reverseFreewheel =
      g < vgsThresh && ((idsArr !== null && idsArr[k] < -0.05) || (vdsArr !== null && vdsArr[k] < -0.2));

    if (reverseFreewheel && !inGateTransition) {
      pDt[k] = pk;
    } else if (inGateTransition || debouncedVdsMid || highVdsWhileGateOn) {
      pSw[k] = pk;
    } else if (g >= vgsThresh) {
      pCond[k] = pk;
    } else {
      pDt[k] = pk;
    }
  }

  const eCond = computeTrapezoidalEnergy(tRel, pCond);
  const eSw = computeTrapezoidalEnergy(tRel, pSw);
  const eDt = computeTrapezoidalEnergy(tRel, pDt);

  return {
    tRel,
    durationSec,
    splitMode: 'three_rail',
    rails: { cond: pCond, sw: pSw, dt: pDt },
    meanPowers: {
      cond: eCond / durationSec,
      sw: eSw / durationSec,
      dt: eDt / durationSec,
    },
    detectedFswHz,
    eossAppliedUj,
    zvsTurnOnCount,
    warnings,
  };
}

/**
 * Computes exact window-averaged power envelope over a fixed uniform bin grid `[b * binDt, (b + 1) * binDt]`
 * for `b = 0..numBins-1`, guaranteeing identical bin timestamps across multi-temperature runs.
 */
function computeWindowAveragedEnvelopeOnGrid(
  tRel: Float64Array,
  p: Float64Array,
  binDt: number,
  numBins: number
): PowerRailPoint[] {
  const n = tRel.length;
  if (n < 2 || numBins < 1 || !(binDt > 0)) return [];
  const tGridEnd = numBins * binDt;

  if (numBins === 1) {
    let e = 0;
    for (let i = 1; i < n; i++) {
      const segL = Math.max(0, tRel[i - 1]);
      const segR = Math.min(tGridEnd, tRel[i]);
      if (!(segR > segL)) continue;
      const dt = tRel[i] - tRel[i - 1];
      const fL = dt > 1e-18 ? (segL - tRel[i - 1]) / dt : 0;
      const fR = dt > 1e-18 ? (segR - tRel[i - 1]) / dt : 1;
      const pL = p[i - 1] + fL * (p[i] - p[i - 1]);
      const pR = p[i - 1] + fR * (p[i] - p[i - 1]);
      if (Number.isFinite(pL) && Number.isFinite(pR)) e += 0.5 * (pL + pR) * (segR - segL);
    }
    const meanP = e / tGridEnd;
    return [
      { t: 0, p: meanP },
      { t: tGridEnd, p: meanP },
    ];
  }

  const binEnergy = new Float64Array(numBins);
  for (let i = 1; i < n; i++) {
    const tA = tRel[i - 1];
    const tB = tRel[i];
    const dt = tB - tA;
    if (!(dt > 0) || tB <= 0 || tA >= tGridEnd) continue;
    const pA = p[i - 1];
    const pB = p[i];
    if (!Number.isFinite(pA) || !Number.isFinite(pB)) continue;

    let bStart = Math.floor(Math.max(0, tA) / binDt);
    let bEnd = Math.floor(Math.min(tGridEnd, tB) / binDt);
    bStart = Math.max(0, Math.min(numBins - 1, bStart));
    bEnd = Math.max(0, Math.min(numBins - 1, bEnd));

    for (let b = bStart; b <= bEnd; b++) {
      const segL = Math.max(tA, b * binDt);
      const segR = Math.min(tB, (b + 1) * binDt);
      if (!(segR > segL)) continue;
      const fracL = (segL - tA) / dt;
      const fracR = (segR - tA) / dt;
      const valL = pA + fracL * (pB - pA);
      const valR = pA + fracR * (pB - pA);
      binEnergy[b] += 0.5 * (valL + valR) * (segR - segL);
    }
  }

  const pts: PowerRailPoint[] = [];
  pts.push({ t: 0, p: binEnergy[0] / binDt });
  for (let b = 0; b < numBins; b++) {
    pts.push({ t: (b + 0.5) * binDt, p: binEnergy[b] / binDt });
  }
  pts.push({ t: tGridEnd, p: binEnergy[numBins - 1] / binDt });
  return pts;
}

/**
 * Computes exact window-averaged power envelope using continuous piecewise-linear integration
 * across uniform intervals of width `windowSec`, preserving total integral energy.
 */
export function computeWindowAveragedEnvelope(
  tRel: Float64Array,
  p: Float64Array,
  windowSec: number
): PowerRailPoint[] {
  const n = tRel.length;
  if (n < 2) return [];
  const tEnd = tRel[n - 1];
  if (!(tEnd > 0)) return [];

  const effWin = Math.max(tEnd / 20000, Math.min(tEnd, windowSec));
  const numBins = Math.max(1, Math.round(tEnd / effWin));
  const binDt = tEnd / numBins;
  return computeWindowAveragedEnvelopeOnGrid(tRel, p, binDt, numBins);
}

/**
 * Standard Ramer-Douglas-Peucker index selection on normalized (t, p) coordinates.
 */
function rdpSelectIndices(pts: PowerRailPoint[], epsNorm: number, tSpan: number, pSpan: number): number[] {
  const n = pts.length;
  if (n <= 2) return n === 2 ? [0, 1] : [0];

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: Array<[number, number]> = [[0, n - 1]];
  const invT = 1 / Math.max(1e-18, tSpan);
  const invP = 1 / Math.max(1e-12, pSpan);

  while (stack.length > 0) {
    const [i0, i1] = stack.pop()!;
    if (i1 - i0 <= 1) continue;

    const x0 = pts[i0].t * invT;
    const y0 = pts[i0].p * invP;
    const x1 = pts[i1].t * invT;
    const y1 = pts[i1].p * invP;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const segLen = Math.hypot(dx, dy);

    let maxDist = -1;
    let bestIdx = -1;
    for (let i = i0 + 1; i < i1; i++) {
      const xi = pts[i].t * invT;
      const yi = pts[i].p * invP;
      const dist =
        segLen > 1e-15
          ? Math.abs(dy * xi - dx * yi + x1 * y0 - y1 * x0) / segLen
          : Math.hypot(xi - x0, yi - y0);
      if (dist > maxDist) {
        maxDist = dist;
        bestIdx = i;
      }
    }

    if (maxDist > epsNorm && bestIdx > i0 && bestIdx < i1) {
      keep[bestIdx] = 1;
      stack.push([i0, bestIdx], [bestIdx, i1]);
    }
  }

  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
  return out;
}

/**
 * Energy-conserving Ramer-Douglas-Peucker compression for Mode A PWL envelopes.
 * - Compresses arbitrarily large waveforms to <= maxPoints vertices.
 * - Checks trapezoidal integral energy drift; if > energyTolPct (default 0.5%),
 *   iteratively inserts vertices in spans with the largest signed area error.
 */
export function compressEnvelopeEnergyConserving(
  rail: PowerRailKey,
  sourcePoints: PowerRailPoint[],
  maxPoints = 200,
  energyTolPct = 0.5,
  captureMeta?: { baseCaptureTempC: number; baseCaptureTempPartnerC?: number; kAtBaseCapture: number }
): CompressedPowerRail {
  const baseCaptureTempC = captureMeta?.baseCaptureTempC ?? DEFAULT_T_REF_C;
  const baseCaptureTempPartnerC = captureMeta?.baseCaptureTempPartnerC;
  const kAtBaseCapture = Math.max(0.1, captureMeta?.kAtBaseCapture ?? 1.0);
  const n = sourcePoints.length;
  if (n === 0) {
    return {
      rail,
      points: [
        { t: 0, p: 0 },
        { t: 1e-3, p: 0 },
      ],
      baseCaptureTempC,
      baseCaptureTempPartnerC,
      kAtBaseCapture,
      originalPointCount: 0,
      compressedPointCount: 2,
      energyOrigJ: 0,
      energyPwlJ: 0,
      energyErrorPct: 0,
      meanPowerW: 0,
      peakPowerW: 0,
    };
  }

  const clampedMax = Math.max(4, Math.min(1000, Math.round(maxPoints)));
  const energyOrigJ = computeRailPointsEnergy(sourcePoints);
  const tSpan = Math.max(1e-15, sourcePoints[n - 1].t - sourcePoints[0].t);
  let pMin = Infinity;
  let pMax = -Infinity;
  for (let i = 0; i < n; i++) {
    if (sourcePoints[i].p < pMin) pMin = sourcePoints[i].p;
    if (sourcePoints[i].p > pMax) pMax = sourcePoints[i].p;
  }
  const pSpan = Math.max(1e-9, pMax - pMin);

  if (n <= clampedMax) {
    const pts = sourcePoints.map((pt) => ({ t: pt.t, p: pt.p }));
    return {
      rail,
      points: pts,
      baseCaptureTempC,
      baseCaptureTempPartnerC,
      kAtBaseCapture,
      originalPointCount: n,
      compressedPointCount: pts.length,
      energyOrigJ,
      energyPwlJ: energyOrigJ,
      energyErrorPct: 0,
      meanPowerW: energyOrigJ / tSpan,
      peakPowerW: pMax,
    };
  }

  // Precompute prefix cumulative trapezoidal energy for O(1) span area queries
  const cumE = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const dt = sourcePoints[i].t - sourcePoints[i - 1].t;
    cumE[i] = cumE[i - 1] + (dt > 0 ? 0.5 * (sourcePoints[i - 1].p + sourcePoints[i].p) * dt : 0);
  }

  // Stage 1: Binary search RDP tolerance targeting ~85% of vertex budget so room remains for area-error refinement
  const rdpBudget = Math.max(4, Math.min(clampedMax, Math.floor(clampedMax * 0.85)));
  let loEps = 0;
  let hiEps = 1.0;
  let indices = rdpSelectIndices(sourcePoints, 0.002, tSpan, pSpan);
  if (indices.length > rdpBudget) {
    for (let iter = 0; iter < 24; iter++) {
      const mid = 0.5 * (loEps + hiEps);
      const cand = rdpSelectIndices(sourcePoints, mid, tSpan, pSpan);
      if (cand.length > rdpBudget) {
        loEps = mid;
      } else {
        hiEps = mid;
        indices = cand;
      }
    }
    if (indices.length > rdpBudget) {
      indices = rdpSelectIndices(sourcePoints, hiEps, tSpan, pSpan);
    }
  }

  // Stage 2: Area-error-guided vertex insertion until |E_pwl / E_orig - 1| <= energyTolPct or budget full
  const evalRelErrPct = (idxList: number[]): { ePwl: number; relPct: number } => {
    let ePwl = 0;
    for (let k = 1; k < idxList.length; k++) {
      const a = sourcePoints[idxList[k - 1]];
      const b = sourcePoints[idxList[k]];
      ePwl += 0.5 * (a.p + b.p) * (b.t - a.t);
    }
    const denom = Math.abs(energyOrigJ);
    const relPct = denom > 1e-15 ? (Math.abs(ePwl - energyOrigJ) / denom) * 100 : 0;
    return { ePwl, relPct };
  };

  let { ePwl, relPct } = evalRelErrPct(indices);
  while (relPct > energyTolPct && indices.length < clampedMax) {
    let worstSpanPos = -1;
    let worstAreaErr = -1;
    for (let k = 0; k < indices.length - 1; k++) {
      const iA = indices[k];
      const iB = indices[k + 1];
      if (iB - iA <= 1) continue;
      const eSpanOrig = cumE[iB] - cumE[iA];
      const eSpanChord = 0.5 * (sourcePoints[iA].p + sourcePoints[iB].p) * (sourcePoints[iB].t - sourcePoints[iA].t);
      const err = Math.abs(eSpanOrig - eSpanChord);
      if (err > worstAreaErr) {
        worstAreaErr = err;
        worstSpanPos = k;
      }
    }
    if (worstSpanPos < 0 || worstAreaErr <= 1e-18) break;

    const iA = indices[worstSpanPos];
    const iB = indices[worstSpanPos + 1];
    const tA = sourcePoints[iA].t;
    const pA = sourcePoints[iA].p;
    const dtSpan = sourcePoints[iB].t - tA;
    const dpSpan = sourcePoints[iB].p - pA;

    let bestInterior = -1;
    let maxDev = -1;
    for (let i = iA + 1; i < iB; i++) {
      const frac = dtSpan > 1e-18 ? (sourcePoints[i].t - tA) / dtSpan : 0.5;
      const pChord = pA + frac * dpSpan;
      const dev = Math.abs(sourcePoints[i].p - pChord);
      if (dev > maxDev) {
        maxDev = dev;
        bestInterior = i;
      }
    }
    if (bestInterior < 0) break;
    indices.splice(worstSpanPos + 1, 0, bestInterior);
    const nextEval = evalRelErrPct(indices);
    ePwl = nextEval.ePwl;
    relPct = nextEval.relPct;
  }

  const finalPts = indices.map((i) => ({ t: sourcePoints[i].t, p: sourcePoints[i].p }));
  let finalPeak = -Infinity;
  for (const pt of finalPts) if (pt.p > finalPeak) finalPeak = pt.p;

  return {
    rail,
    points: finalPts,
    baseCaptureTempC,
    baseCaptureTempPartnerC,
    kAtBaseCapture,
    originalPointCount: n,
    compressedPointCount: finalPts.length,
    energyOrigJ,
    energyPwlJ: ePwl,
    energyErrorPct: relPct,
    meanPowerW: ePwl / tSpan,
    peakPowerW: Number.isFinite(finalPeak) ? finalPeak : 0,
  };
}

/**
 * Evaluates normalized temperature multiplier k(T) = 1 + c1*(T-Tref) + c2*(T-Tref)^2.
 */
export function evalTempMultiplier(tjC: number, tRefC: number, c1: number, c2: number): number {
  const dt = tjC - tRefC;
  return 1 + c1 * dt + c2 * dt * dt;
}

interface SingleTempComponentSpec {
  provided: boolean;
  c1: number;
  c2: number;
  sourceNote: string;
  applicability: string;
}

/**
 * Fits P(T) = p0 + p1*dT + p2*dT^2 using 3x3 (or 2x2) Gaussian partial-pivoting least squares,
 * normalizes to k(T) = P(T)/p0 = 1 + c1*dT + c2*dT^2 at Tref = 25°C,
 * and applies physical range safeguards on [-55, 200]°C.
 */
function fitTemperaturePolynomialForRail(
  rail: PowerRailKey,
  samples: Array<{ tjC: number; tjLowC?: number; pMeanW: number }>,
  tRefC: number,
  singleSpec?: SingleTempComponentSpec
): TempPolyFit {
  const uniqueTemps: number[] = [];
  for (const s of samples) {
    if (!uniqueTemps.some((u) => Math.abs(u - s.tjC) < 0.5)) uniqueTemps.push(s.tjC);
  }
  const nDistinct = uniqueTemps.length;
  const sortedTemps = [...uniqueTemps].sort((a, b) => a - b);

  const buildFitMetrics = (
    pRefW: number,
    c1: number,
    c2: number,
    order: 0 | 1 | 2,
    downgradedToLinear: boolean,
    componentProvenance: import('./tempPowerRomTypes').ComponentTempProvenance,
    sourceNote: string,
    applicability: string,
    downgradeReason?: string
  ): TempPolyFit => {
    let maxRelErrPct = 0;
    let sumSqRel = 0;
    const samplePoints = samples.map((s) => {
      const kPred = evalTempMultiplier(s.tjC, tRefC, c1, c2);
      const pPred = pRefW * kPred;
      const kMeas = Math.abs(pRefW) > 1e-12 ? s.pMeanW / pRefW : 1;
      const denom = Math.max(1e-9, Math.abs(s.pMeanW), Math.abs(pRefW) * 0.05);
      const relErrPct = (Math.abs(pPred - s.pMeanW) / denom) * 100;
      if (relErrPct > maxRelErrPct) maxRelErrPct = relErrPct;
      sumSqRel += relErrPct * relErrPct;
      return {
        tjC: s.tjC,
        tjLowC: s.tjLowC,
        pMeanW: s.pMeanW,
        kMeasured: kMeas,
        kPredicted: kPred,
        relErrPct,
      };
    });
    return {
      rail,
      tRefC,
      pRefW,
      c1,
      c2,
      order,
      maxRelErrPct,
      maxIntegralRelErrPct: maxRelErrPct,
      rmseRelPct: Math.sqrt(sumSqRel / Math.max(1, samples.length)),
      downgradedToLinear,
      downgradeReason,
      componentProvenance,
      sourceNote,
      applicability,
      samplePoints,
    };
  };

  // Near-zero rail power: constant 1.0 multiplier
  const maxAbsP = samples.reduce((m, s) => Math.max(m, Math.abs(s.pMeanW)), 0);
  if (maxAbsP < 1e-9) {
    return buildFitMetrics(
      0,
      0,
      0,
      0,
      false,
      'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE',
      '该损耗分量幅值近似为 0，保持常值倍率 1.0。',
      '无显著能量贡献'
    );
  }

  if (nDistinct <= 1) {
    const tj0 = samples[0].tjC;
    if (singleSpec && singleSpec.provided) {
      const c1 = singleSpec.c1;
      const c2 = singleSpec.c2;
      const k0 = Math.max(0.1, evalTempMultiplier(tj0, tRefC, c1, c2));
      const pRefW = samples[0].pMeanW / k0;
      const order: 0 | 1 | 2 = Math.abs(c2) > 1e-12 ? 2 : Math.abs(c1) > 1e-12 ? 1 : 0;
      return buildFitMetrics(
        pRefW,
        c1,
        c2,
        order,
        false,
        'ESTIMATED_EXTERNAL_COEFF',
        singleSpec.sourceNote,
        singleSpec.applicability
      );
    }
    const unkNote =
      rail === 'tot'
        ? '总功率温度响应未知 — 固定温度基线 (c1=0, c2=0)'
        : `单温点 (${tj0.toFixed(0)}°C) 未提供 ${rail} 分量外部温度系数 — 固定温度基线 (c1=0, c2=0)`;
    const unkApp = `仅在采集结温 Tb=${tj0.toFixed(0)}°C 附近有效；未提供可溯源温度系数`;
    return buildFitMetrics(
      samples[0].pMeanW,
      0,
      0,
      0,
      false,
      'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE',
      unkNote,
      unkApp
    );
  }

  const solveLinearFit = (): { pRef: number; c1: number } | null => {
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let y0 = 0;
    let y1 = 0;
    for (const s of samples) {
      const dt = s.tjC - tRefC;
      s0 += 1;
      s1 += dt;
      s2 += dt * dt;
      y0 += s.pMeanW;
      y1 += dt * s.pMeanW;
    }
    const sol = solveLinearSystemGaussian(
      [
        [s0, s1],
        [s1, s2],
      ],
      [y0, y1]
    );
    if (!sol || Math.abs(sol[0]) < 1e-12) return null;
    return { pRef: sol[0], c1: sol[1] / sol[0] };
  };

  const rangeStr = `${sortedTemps[0].toFixed(0)}~${sortedTemps[sortedTemps.length - 1].toFixed(0)}°C`;

  if (nDistinct === 2) {
    const lin = solveLinearFit();
    if (!lin) {
      return buildFitMetrics(
        samples[0].pMeanW,
        0,
        0,
        0,
        true,
        'DEGRADED_LINEAR_SAFEGUARD',
        '2 温点矩阵奇异，降阶为常数基线。',
        `仅在实测温度附近有效`,
        '2 温点矩阵奇异，降阶为常数。'
      );
    }
    return buildFitMetrics(
      lin.pRef,
      lin.c1,
      0,
      1,
      false,
      'MEASURED_MULTI_TEMP',
      `2 温点实测线性拟合 (${sortedTemps.map((t) => `${t.toFixed(0)}°C`).join(' / ')})`,
      `实测覆盖 ${rangeStr}，一阶线性插值/外推至 [-55, 200]°C`
    );
  }

  // >= 3 distinct temperatures: solve 3x3 normal equations
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  let y0 = 0;
  let y1 = 0;
  let y2 = 0;
  for (const s of samples) {
    const dt = s.tjC - tRefC;
    const dt2 = dt * dt;
    s0 += 1;
    s1 += dt;
    s2 += dt2;
    s3 += dt2 * dt;
    s4 += dt2 * dt2;
    y0 += s.pMeanW;
    y1 += dt * s.pMeanW;
    y2 += dt2 * s.pMeanW;
  }

  const quadSol = solveLinearSystemGaussian(
    [
      [s0, s1, s2],
      [s1, s2, s3],
      [s2, s3, s4],
    ],
    [y0, y1, y2]
  );

  if (!quadSol || !Number.isFinite(quadSol[0]) || Math.abs(quadSol[0]) < 1e-12) {
    const lin = solveLinearFit();
    if (!lin) {
      return buildFitMetrics(
        samples[0].pMeanW,
        0,
        0,
        0,
        true,
        'DEGRADED_LINEAR_SAFEGUARD',
        '二次拟合矩阵病态，降阶为常数。',
        `实测覆盖 ${rangeStr}`,
        '二次拟合矩阵病态，降阶为常数。'
      );
    }
    return buildFitMetrics(
      lin.pRef,
      lin.c1,
      0,
      1,
      true,
      'DEGRADED_LINEAR_SAFEGUARD',
      `${nDistinct} 温点二次拟合病态，降阶线性 (${rangeStr})`,
      `实测覆盖 ${rangeStr}，降阶线性保护`,
      '二次拟合矩阵病态，自动降阶为线性。'
    );
  }

  const pRefQuad = quadSol[0];
  const c1Quad = quadSol[1] / pRefQuad;
  const c2Quad = quadSol[2] / pRefQuad;

  let minK = Infinity;
  let condMonotonicOk = true;
  let prevK = -Infinity;
  for (let T = TEMP_AUDIT_MIN_C; T <= TEMP_AUDIT_MAX_C; T += TEMP_AUDIT_STEP_C) {
    const k = evalTempMultiplier(T, tRefC, c1Quad, c2Quad);
    if (k < minK) minK = k;
    if (rail === 'cond' && T > TEMP_AUDIT_MIN_C && k <= prevK) {
      condMonotonicOk = false;
    }
    prevK = k;
  }

  if (minK <= 0.1 || (rail === 'cond' && !condMonotonicOk)) {
    const reason =
      minK <= 0.1
        ? `二次拟合在 [-55, 200]°C 内出现发散/过小倍率 (min k=${minK.toFixed(3)} <= 0.1)，已自动降阶为线性重拟合。`
        : `导通项二次拟合在 [-55, 200]°C 内不满足严格单调递增，已自动降阶为线性重拟合。`;
    const lin = solveLinearFit();
    if (lin) {
      return buildFitMetrics(
        lin.pRef,
        lin.c1,
        0,
        1,
        true,
        'DEGRADED_LINEAR_SAFEGUARD',
        `${nDistinct} 温点实测降阶线性 (${rangeStr})`,
        `实测覆盖 ${rangeStr}，已触发物理边界线性保护`,
        reason
      );
    }
  }

  return buildFitMetrics(
    pRefQuad,
    c1Quad,
    c2Quad,
    2,
    false,
    'MEASURED_MULTI_TEMP',
    `${nDistinct} 温点实测二次最小二乘拟合 (${rangeStr})`,
    `实测覆盖 ${rangeStr}，[-55, 200]°C 通过正定与单调体检`
  );
}

/**
 * Computes determinant of a 3x3 matrix for design-matrix identifiability / rank verification.
 */
function det3x3(M: number[][]): number {
  return (
    M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) -
    M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) +
    M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0])
  );
}

/**
 * Separates self-temperature switching slope s1 and partner-temperature Qrr slope k_rr.
 * Enforces BOTH:
 *   1. Corresponding recovery measurement quantity must be present (separated `sw` rail or explicit Qrr/Erec metric).
 *   2. Operating point matrix `(1, dT_self, dT_partner)` must be full-rank and well-conditioned so
 *      self vs partner temperature effects are mathematically distinguishable.
 */
function fitHalfBridgeSwitchingCrossCoupling(
  samples: Array<{ tjSelfC: number; tjPartnerC?: number; pSwW: number }>,
  tRefC: number,
  options: { hasRecoveryMetric: boolean; manualSlopePerC?: number; recoveryMetricLabel?: string }
): { s1Self: number; pRefW: number; cross: CrossCouplingFit; maxRelErrPct: number } {
  const { hasRecoveryMetric, manualSlopePerC, recoveryMetricLabel } = options;
  const valid = samples.filter((s) => s.tjPartnerC !== undefined && Number.isFinite(s.tjPartnerC));
  const offDiag = valid.filter((s) => Math.abs((s.tjPartnerC as number) - s.tjSelfC) > 1.0);
  const hasManual = manualSlopePerC !== undefined && Number.isFinite(manualSlopePerC) && manualSlopePerC !== 0;

  if (!hasRecoveryMetric) {
    return {
      s1Self: 0,
      pRefW: samples[0]?.pSwW ?? 0,
      maxRelErrPct: 0,
      cross: {
        status: hasManual ? 'DEGRADED_MANUAL_COEFF' : 'DEGRADED_NO_RECOVERY_METRIC',
        kRrSlopePerC: hasManual ? manualSlopePerC! : 0,
        offDiagonalCount: offDiag.length,
        hasRecoveryMetric: false,
        rankVerified: false,
        note: hasManual
          ? `缺少独立开关/反向恢复测量量；Qrr(Tj_fw) 斜率采用手工值 ${(manualSlopePerC! * 100).toFixed(3)} %/°C（非实测辨识）。`
          : '缺少独立开关或反向恢复测量量（单轨总功率无法剥离 Qrr 贡献），已显式降级为 k_rr = 0。',
      },
    };
  }

  if (offDiag.length === 0) {
    return {
      s1Self: 0,
      pRefW: samples[0]?.pSwW ?? 0,
      maxRelErrPct: 0,
      cross: {
        status: hasManual ? 'DEGRADED_MANUAL_COEFF' : 'DEGRADED_DIAGONAL_ONLY',
        kRrSlopePerC: hasManual ? manualSlopePerC! : 0,
        offDiagonalCount: 0,
        hasRecoveryMetric: true,
        rankVerified: false,
        note: hasManual
          ? `缺少非对角交叉温度点 (Tj_H ≠ Tj_L)；Qrr(Tj_fw) 斜率采用手工输入值 ${(manualSlopePerC! * 100).toFixed(3)} %/°C（非交叉扫参拟合）。`
          : '缺少非对角交叉温度点 (Tj_H ≠ Tj_L)；严禁虚构对管 Qrr(Tj_fw) 交叉斜率，已显式降级为 k_rr = 0（同温耦合）。',
      },
    };
  }

  // Verify design-matrix identifiability: >= 3 samples, independent variation in Tj_self & Tj_partner, non-collinear
  const selfVals = valid.map((s) => s.tjSelfC);
  const partVals = valid.map((s) => s.tjPartnerC as number);
  const selfSpan = Math.max(...selfVals) - Math.min(...selfVals);
  const partSpan = Math.max(...partVals) - Math.min(...partVals);

  if (valid.length < 3 || selfSpan <= 1.0 || partSpan <= 1.0) {
    return {
      s1Self: 0,
      pRefW: valid[0]?.pSwW ?? 0,
      maxRelErrPct: 0,
      cross: {
        status: hasManual ? 'DEGRADED_MANUAL_COEFF' : 'DEGRADED_INSUFFICIENT_RANK',
        kRrSlopePerC: hasManual ? manualSlopePerC! : 0,
        offDiagonalCount: offDiag.length,
        hasRecoveryMetric: true,
        rankVerified: false,
        note: `交叉工况组合不足以区分两管温度影响（样本=${valid.length}，ΔTj_self=${selfSpan.toFixed(1)}°C，ΔTj_fw=${partSpan.toFixed(1)}°C），已显式降级。`,
      },
    };
  }

  // Build normalized design Gram matrix to test rank/collinearity cleanly (e.g. (25,150)&(150,25) alone is collinear!)
  const n = valid.length;
  const meanS = selfVals.reduce((a, b) => a + b, 0) / n;
  const meanF = partVals.reduce((a, b) => a + b, 0) / n;
  let varS = 0;
  let varF = 0;
  let covSF = 0;
  for (let i = 0; i < n; i++) {
    const ds = selfVals[i] - meanS;
    const df = partVals[i] - meanF;
    varS += ds * ds;
    varF += df * df;
    covSF += ds * df;
  }
  const corrAbs = varS > 1e-9 && varF > 1e-9 ? Math.abs(covSF / Math.sqrt(varS * varF)) : 1;

  const A = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const rhs = [0, 0, 0];
  for (const s of valid) {
    const dS = s.tjSelfC - tRefC;
    const dF = (s.tjPartnerC as number) - tRefC;
    const row = [1, dS, dF];
    for (let r = 0; r < 3; r++) {
      rhs[r] += row[r] * s.pSwW;
      for (let c = 0; c < 3; c++) A[r][c] += row[r] * row[c];
    }
  }

  // Normalized determinant on scaled columns [1, dS/100, dF/100]
  const Anorm = [
    [A[0][0] / n, A[0][1] / (n * 100), A[0][2] / (n * 100)],
    [A[1][0] / (n * 100), A[1][1] / (n * 1e4), A[1][2] / (n * 1e4)],
    [A[2][0] / (n * 100), A[2][1] / (n * 1e4), A[2][2] / (n * 1e4)],
  ];
  const detNorm = Math.abs(det3x3(Anorm));
  const sol = corrAbs < 0.99 && detNorm > 1e-6 ? solveLinearSystemGaussian(A, rhs) : null;

  if (!sol || Math.abs(sol[0]) < 1e-12) {
    return {
      s1Self: 0,
      pRefW: valid[0]?.pSwW ?? 0,
      maxRelErrPct: 0,
      cross: {
        status: hasManual ? 'DEGRADED_MANUAL_COEFF' : 'DEGRADED_INSUFFICIENT_RANK',
        kRrSlopePerC: hasManual ? manualSlopePerC! : 0,
        offDiagonalCount: offDiag.length,
        hasRecoveryMetric: true,
        rankVerified: false,
        note: `交叉温度工况矩阵共线/秩不足（|r|=${corrAbs.toFixed(3)}，无法独立区分两管温度），已显式降级为 k_rr=${hasManual ? manualSlopePerC!.toExponential(2) : '0'}。`,
      },
    };
  }

  const p0 = sol[0];
  const s1Self = sol[1] / p0;
  const kRrSlope = sol[2] / p0;
  let maxErr = 0;
  for (const s of valid) {
    const pred = p0 * (1 + s1Self * (s.tjSelfC - tRefC) + kRrSlope * ((s.tjPartnerC as number) - tRefC));
    const err = (Math.abs(pred - s.pSwW) / Math.max(1e-9, Math.abs(s.pSwW))) * 100;
    if (err > maxErr) maxErr = err;
  }

  return {
    s1Self,
    pRefW: p0,
    maxRelErrPct: maxErr,
    cross: {
      status: 'IDENTIFIED_OFF_DIAGONAL',
      kRrSlopePerC: kRrSlope,
      offDiagonalCount: offDiag.length,
      hasRecoveryMetric: true,
      rankVerified: true,
      note: `由 ${valid.length} 组满秩工况（含 ${offDiag.length} 个非对角交叉点，基于 ${recoveryMetricLabel || '独立开关/恢复量'}）独立辨识 k_rr = ${(kRrSlope * 100).toFixed(3)} %/°C（最大误差 ${maxErr.toFixed(2)}%）。`,
    },
  };
}

/**
 * Runs physical sanity audit across [-55, 200]°C for Mode A or Mode B.
 */
function buildPhysicsAudit(params: {
  fits: TempPolyFit[];
  tRefC: number;
  maxEnergyDriftPct: number;
  crossCoupling: CrossCouplingFit;
  extraWarnings?: string[];
}): TempPowerPhysicsAudit {
  const { fits, tRefC, maxEnergyDriftPct, crossCoupling, extraWarnings = [] } = params;
  const checks: PhysicsAuditCheck[] = [];
  const warnings: string[] = [...extraWarnings];

  const maxFitRelErrPct = fits.reduce((m, f) => Math.max(m, f.maxRelErrPct), 0);
  const fitAccStatus: 'pass' | 'warn' | 'fail' = maxFitRelErrPct < 3.0 ? 'pass' : maxFitRelErrPct < 8.0 ? 'warn' : 'fail';
  checks.push({
    key: 'fit_accuracy',
    label: '全温网格拟合精度 (<3%)',
    status: fitAccStatus,
    detail: `最大相对误差 ${maxFitRelErrPct.toFixed(2)}%`,
  });
  if (fitAccStatus !== 'pass') {
    warnings.push(`温度拟合最大相对误差为 ${maxFitRelErrPct.toFixed(2)}%（超过 3% 工程红线）。`);
  }

  // Positivity & monotonicity over [-55, 200]°C
  let minK = Infinity;
  let condMonotonic = true;
  let worstRail = '';
  for (const fit of fits) {
    let prevK = -Infinity;
    for (let T = TEMP_AUDIT_MIN_C; T <= TEMP_AUDIT_MAX_C; T += TEMP_AUDIT_STEP_C) {
      const k = evalTempMultiplier(T, tRefC, fit.c1, fit.c2);
      if (k < minK) {
        minK = k;
        worstRail = fit.rail;
      }
      if (fit.rail === 'cond' && T > TEMP_AUDIT_MIN_C && k <= prevK) {
        condMonotonic = false;
      }
      prevK = k;
    }
    if (fit.downgradedToLinear && fit.downgradeReason) {
      warnings.push(fit.downgradeReason);
    }
  }
  if (!Number.isFinite(minK)) minK = 1.0;

  const posStatus: 'pass' | 'warn' | 'fail' = minK > 0.1 ? 'pass' : 'fail';
  checks.push({
    key: 'positivity_range',
    label: '[-55, 200]°C 物理正定性 (k > 0.1)',
    status: posStatus,
    detail: `全温区最小倍率 k_min = ${minK.toFixed(3)}${worstRail ? ` (${worstRail})` : ''}`,
  });
  if (posStatus === 'fail') {
    warnings.push(`检测到倍率函数在 [-55, 200]°C 内跌破 0.1 (min=${minK.toFixed(3)})，导出网表将强制 max(0.1, ...) 钳位。`);
  }

  const hasCondFit = fits.some((f) => f.rail === 'cond' && f.pRefW > 1e-9);
  const condFit = fits.find((f) => f.rail === 'cond');
  const condHasPositiveSlope = !hasCondFit || (condMonotonic && (condFit ? condFit.c1 > 0 || condFit.order === 0 : true));
  const monoStatus: 'pass' | 'warn' | 'fail' = !hasCondFit
    ? 'pass'
    : condHasPositiveSlope
    ? 'pass'
    : 'warn';
  checks.push({
    key: 'cond_monotonic',
    label: '导通项 k_cond(Tj) 单调递增',
    status: monoStatus,
    detail: !hasCondFit
      ? '单轨/无独立导通项，跳过导通单调性约束'
      : condHasPositiveSlope
      ? `k_cond(Tj) 在 [-55, 200]°C 严格单调递增`
      : `导通项在 [-55, 200]°C 未严格递增 (c1=${condFit?.c1.toExponential(2)}, c2=${condFit?.c2.toExponential(2)})，请核查波形温度标签或极性`,
  });
  if (monoStatus !== 'pass') {
    warnings.push('导通功率温度系数非严格递增，请检查温度点标注与导通区间波形。');
  }

  const energyStatus: 'pass' | 'warn' | 'fail' =
    maxEnergyDriftPct <= 0.5 ? 'pass' : maxEnergyDriftPct <= 2.0 ? 'warn' : 'fail';
  checks.push({
    key: 'energy_conservation',
    label: 'PWL 包络能量守恒 (≤0.5%)',
    status: energyStatus,
    detail: `梯形积分最大能量偏差 ${maxEnergyDriftPct.toFixed(3)}%`,
  });
  if (energyStatus !== 'pass') {
    warnings.push(`PWL 抽稀积分能量偏差 ${maxEnergyDriftPct.toFixed(3)}% 超出 0.5% 目标，建议增加最大拐点数或调整包络窗口。`);
  }

  if (crossCoupling.status !== 'NOT_APPLICABLE') {
    checks.push({
      key: 'cross_coupling',
      label: '半桥对管 Qrr(Tj_fw) 交叉耦合',
      status: crossCoupling.status === 'IDENTIFIED_OFF_DIAGONAL' ? 'pass' : 'warn',
      detail: crossCoupling.note,
    });
    if (crossCoupling.status !== 'IDENTIFIED_OFF_DIAGONAL') {
      warnings.push(crossCoupling.note);
    }
  }

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  return {
    passed: !hasFail,
    severity: hasFail ? 'error' : hasWarn ? 'warn' : 'ok',
    maxFitRelErrPct,
    minMultiplierInRange: minK,
    condStrictlyMonotonic: condHasPositiveSlope,
    maxEnergyDriftPct,
    checks,
    warnings,
  };
}

/**
 * Mode A Main Entrypoint:
 * Extracts an envelope-based, real-time Tj(t) feedback Power ROM from 1 or more temperature-stepped waveforms.
 * - Normalizes temperature multiplier k(T) = P(T) / p0 at T_ref = 25°C.
 * - Preserves baseline envelope P_base(t) at its actual capture temperature Tb, outputting P_base(t) * k(Tj) / k(Tb).
 * - Reports both whole-segment integral energy error and aligned window-by-window error across temperature steps.
 * - Enforces strict per-component single-temp provenance (Rds(on)-Tj only applies to identifiable `cond`).
 */
export function extractTempPowerRomModeA(
  steps: TempStepWaveform[],
  opts: TempPowerRomModeAOptions = {}
): TempPowerRomModeAResult {
  if (!steps || steps.length === 0) {
    throw new Error('至少需要提供 1 组温度波形数据才能提取模式 A 温度功率模型。');
  }

  const topology: RomTopologyMode =
    opts.topology ?? (steps.some((s) => s.tjLowC !== undefined || s.pSiliconLow || s.vdsLow) ? 'half_bridge' : 'single_mos');
  const tRefC = Number.isFinite(opts.tRefC) ? opts.tRefC! : DEFAULT_T_REF_C;
  const maxPwlPoints = Math.max(8, Math.min(1000, Math.round(opts.maxPwlPoints ?? 200)));
  const energyTolPct = Math.max(0.05, opts.energyTolerancePct ?? 0.5);
  const repeatForever = Boolean(opts.repeatForever);
  const powerSource: PowerSourceMode = steps[0].powerSource;
  const subcktName = (opts.subcktName || (topology === 'half_bridge' ? 'HB_LOSS_ENV' : 'MOS_LOSS_ENV')).replace(
    /[^A-Za-z0-9_]/g,
    '_'
  );
  const deviceLabel = opts.deviceLabel || 'WAVE-Test Mode-A Power Envelope';

  const extractedHigh = steps.map((st) => ({
    step: st,
    data: extractStepInstantaneousRails(st, opts, false),
  }));

  const extractedLow = topology === 'half_bridge' ? steps.map(st => {
    const distinct = st.powerSource === 'silicon_direct'
      ? st.pSiliconLow && st.pSiliconLow.id !== st.pSilicon?.id
      : st.vdsLow && st.idsLow && (st.vdsLow.id !== st.vds?.id || st.idsLow.id !== st.ids?.id);
    if (!distinct) throw new Error(`温度行 ${st.label || st.id} 需要独立的下管功率或下管 Vds / Ids。只有上管数据时请选择单管。`);
    return {
      step: { ...st, tjC: st.tjLowC ?? st.tjC, tjLowC: st.tjC },
      data: extractStepInstantaneousRails(st, opts, true),
    };
  }) : undefined;

  const warnings: string[] = [];
  for (const item of extractedHigh) warnings.push(...item.data.warnings);
  if (extractedLow) for (const item of extractedLow) warnings.push(...item.data.warnings);
  if (opts.truncatedChannelHint) warnings.push(opts.truncatedChannelHint);

  const splitMode: PowerRailSplitMode = [...extractedHigh, ...(extractedLow ?? [])].every(x => x.data.splitMode === 'three_rail')
    ? 'three_rail'
    : 'single_tot';

  // Pick baseline capture waveform closest to T_ref (and on diagonal Tj_H == Tj_L for half-bridge)
  let baseIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < extractedHigh.length; i++) {
    const s = extractedHigh[i].step;
    const d = Math.abs(s.tjC - tRefC) + (s.tjLowC !== undefined ? Math.abs(s.tjLowC - tRefC) : 0);
    if (d < bestDist) {
      bestDist = d;
      baseIdx = i;
    }
  }

  const baseData = extractedHigh[baseIdx].data;
  const baseStep = extractedHigh[baseIdx].step;
  const durationSec = baseData.durationSec;

  // Determine envelope averaging window Δt_env (auto = 1/fsw or bounded within [50us, 1ms] / duration/20)
  let envelopeWindowSec = opts.envelopeWindowSec;
  if (!(envelopeWindowSec && Number.isFinite(envelopeWindowSec) && envelopeWindowSec > 0)) {
    if (baseData.detectedFswHz && baseData.detectedFswHz > 100) {
      envelopeWindowSec = 1 / baseData.detectedFswHz;
    } else {
      envelopeWindowSec = Math.max(durationSec / 200, Math.min(1e-3, Math.max(50e-6, durationSec / 80)));
    }
  }
  envelopeWindowSec = Math.max(1e-9, Math.min(durationSec, envelopeWindowSec));

  const railKeys: PowerRailKey[] = splitMode === 'three_rail' ? ['cond', 'sw', 'dt'] : ['tot'];
  const fb = opts.singleTempFallback;

  // Distinct primary temperatures
  const tempPointsC: number[] = [];
  for (const st of steps) {
    if (!tempPointsC.some((u) => Math.abs(u - st.tjC) < 0.5)) tempPointsC.push(st.tjC);
  }
  tempPointsC.sort((a, b) => a - b);

  const buildSingleSpec = (rk: PowerRailKey): SingleTempComponentSpec => {
    if (rk === 'cond') {
      const provided = fb?.c1CondPerC !== undefined || fb?.c2CondPerC2 !== undefined;
      return {
        provided,
        c1: fb?.c1CondPerC ?? 0,
        c2: fb?.c2CondPerC2 ?? 0,
        sourceNote: fb?.condSourceNote || fb?.sourceNote || '外部导通 Rds(on)-Tj 温度系数（仅用于可识别导通分量）',
        applicability: fb?.condApplicability || '仅适用于可识别导通分量 cond，T∈[-55, 200]°C',
      };
    }
    if (rk === 'sw') {
      const provided = fb?.s1SwPerC !== undefined || fb?.s2SwPerC2 !== undefined;
      return {
        provided,
        c1: fb?.s1SwPerC ?? 0,
        c2: fb?.s2SwPerC2 ?? 0,
        sourceNote: fb?.swSourceNote || fb?.sourceNote || '外部开关损耗温度系数（仅用于开关分量）',
        applicability: fb?.swApplicability || '仅适用于可识别开关分量 sw，T∈[-55, 200]°C',
      };
    }
    if (rk === 'dt') {
      const provided = fb?.d1DtPerC !== undefined || fb?.d2DtPerC2 !== undefined;
      return {
        provided,
        c1: fb?.d1DtPerC ?? 0,
        c2: fb?.d2DtPerC2 ?? 0,
        sourceNote: fb?.dtSourceNote || fb?.sourceNote || '外部死区续流 Vsd-Tj 温度系数（仅用于死区分量）',
        applicability: fb?.dtApplicability || '仅适用于死区续流分量 dt，T∈[-55, 200]°C',
      };
    }
    // Single-rail `tot`: NEVER borrow `c1CondPerC` (Rds(on)-Tj); require explicit sourced `c1TotPerC`!
    const provided = (fb?.c1TotPerC !== undefined || fb?.c2TotPerC2 !== undefined)
      && Boolean(fb.totSourceNote?.trim() || fb.sourceNote?.trim());
    return {
      provided,
      c1: fb?.c1TotPerC ?? 0,
      c2: fb?.c2TotPerC2 ?? 0,
      sourceNote: fb?.totSourceNote || fb?.sourceNote || '用户提供有来源的总功率温度系数',
      applicability: fb?.totApplicability || '单轨总功率近似，仅在导通/开关占比与采集工况接近时有效',
    };
  };

  const fitArm = (captures: typeof extractedHigh) => {
    let crossCoupling: CrossCouplingFit = {
      status: 'NOT_APPLICABLE',
      attributionKind: 'none',
      kRrSlopePerC: 0,
      offDiagonalCount: 0,
      hasRecoveryMetric: false,
      rankVerified: false,
      note: '单管模型无对管交叉热耦合。',
    };

    const fits: Partial<Record<PowerRailKey, TempPolyFit>> = {};
    for (const rk of railKeys) {
      const samples = captures.map((item) => {
        const pMeanW =
          rk === 'tot' && item.data.splitMode === 'three_rail'
            ? (item.data.meanPowers.cond ?? 0) + (item.data.meanPowers.sw ?? 0) + (item.data.meanPowers.dt ?? 0)
            : item.data.meanPowers[rk] ?? 0;
        return {
          tjC: item.step.tjC,
          tjLowC: item.step.tjLowC,
          pMeanW,
          recoveryMeasurement: item.step.recoveryMeasurement,
        };
      });

      const singleSpec = buildSingleSpec(rk);

      if (topology === 'half_bridge' && rk === 'tot') {
        // Single-rail total power mixes cond + sw + dt; NEVER attribute tot power to Qrr or fit cross-coupling on tot!
        const hasManual = fb?.qrrCrossSlopePerC !== undefined && Number.isFinite(fb.qrrCrossSlopePerC) && fb.qrrCrossSlopePerC !== 0;
        crossCoupling = {
          status: hasManual ? 'DEGRADED_MANUAL_COEFF' : 'DEGRADED_NO_RECOVERY_METRIC',
          attributionKind: 'none',
          kRrSlopePerC: hasManual ? fb!.qrrCrossSlopePerC! : 0,
          offDiagonalCount: samples.filter((s) => s.tjLowC !== undefined && Math.abs(s.tjLowC - s.tjC) > 1.0).length,
          hasRecoveryMetric: false,
          rankVerified: false,
          note: hasManual
            ? `单轨总功率 tot 未经 Vgs 隔离 sw 轨；交叉斜率仅采用手工值 ${(fb!.qrrCrossSlopePerC! * 100).toFixed(3)} %/°C（非实测辨识）。`
            : '单轨总功率 tot 混合导通/开关/死区损耗，无法分离开关对管敏感度或 Qrr 贡献，已显式降级为 k_rr = 0。',
        };
      } else if (topology === 'half_bridge' && rk === 'sw') {
        // Step 1: Fit switching-rail partner-temperature sensitivity on the isolated `sw` rail
        const swSamples = samples.map((s) => ({
          tjSelfC: s.tjC,
          tjPartnerC: s.tjLowC,
          pSwW: s.pMeanW,
        }));
        const crossRes = fitHalfBridgeSwitchingCrossCoupling(swSamples, tRefC, {
          hasRecoveryMetric: true,
          manualSlopePerC: fb?.qrrCrossSlopePerC,
          recoveryMetricLabel: '隔离 sw 开关功率轨',
        });

        // Step 2: Check independent recovery measurement (eRecUj preferred, else qRrNc) on a full-rank subset
        // Actually regress the independent recovery quantity itself rather than using it as a bare boolean gate!
        const recEvidenceSamples = samples
          .map((s) => {
            const eRec = s.recoveryMeasurement?.eRecUj;
            const qRr = s.recoveryMeasurement?.qRrNc;
            const hasE = eRec !== undefined && Number.isFinite(eRec) && eRec > 0;
            const hasQ = qRr !== undefined && Number.isFinite(qRr) && qRr > 0;
            if (!hasE && !hasQ) return null;
            return {
              tjSelfC: s.tjC,
              tjPartnerC: s.tjLowC,
              metricVal: hasE ? (eRec as number) : (qRr as number),
              metricKind: hasE ? 'Erec' : 'Qrr',
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);

        // Require consistent metric kind across the recovery evidence subset (>= 3 full-rank points)
        const recKind = recEvidenceSamples[0]?.metricKind;
        const consistentRec = recEvidenceSamples.filter((r) => r.metricKind === recKind);
        let qrrEvidenceVerified = false;
        let recEvidenceSlope: number | undefined;

        if (consistentRec.length >= 3) {
          const recFit = fitHalfBridgeSwitchingCrossCoupling(
            consistentRec.map((r) => ({
              tjSelfC: r.tjSelfC,
              tjPartnerC: r.tjPartnerC,
              pSwW: r.metricVal,
            })),
            tRefC,
            { hasRecoveryMetric: true, recoveryMetricLabel: recKind }
          );
          if (recFit.cross.status === 'IDENTIFIED_OFF_DIAGONAL') {
            recEvidenceSlope = recFit.cross.kRrSlopePerC;
            // Verify sign agreement between independent Qrr/Erec slope and sw-rail partner slope when both are non-trivial
            const signConsistent =
              Math.abs(crossRes.cross.kRrSlopePerC) < 1e-5 ||
              Math.abs(recEvidenceSlope) < 1e-5 ||
              crossRes.cross.kRrSlopePerC * recEvidenceSlope > 0;
            if (signConsistent) {
              qrrEvidenceVerified = true;
            } else {
              warnings.push(
                `独立恢复测量量 (${recKind}) 对管斜率 (${(recEvidenceSlope * 100).toFixed(3)}%/°C) 与 sw 轨对管斜率 (${(crossRes.cross.kRrSlopePerC * 100).toFixed(3)}%/°C) 方向不一致，暂不将 sw 对管敏感度归因于 Qrr。`
              );
            }
          }
        }

        if (crossRes.cross.status === 'IDENTIFIED_OFF_DIAGONAL') {
          crossCoupling = qrrEvidenceVerified
            ? {
                ...crossRes.cross,
                attributionKind: 'qrr_verified',
                hasRecoveryMetric: true,
                recoveryEvidenceSlopePerC: recEvidenceSlope,
                note: `由 ${swSamples.length} 组满秩异温 sw 轨拟合对管温漂 ${(crossRes.cross.kRrSlopePerC * 100).toFixed(3)} %/°C，并经 ${consistentRec.length} 点独立 ${recKind} 回归验证（${recKind} 对管斜率 ${((recEvidenceSlope ?? 0) * 100).toFixed(3)} %/°C），可归因于对管反向恢复 Qrr(Tj_fw)。`,
              }
            : {
                ...crossRes.cross,
                attributionKind: 'sw_partner_sensitivity_only',
                hasRecoveryMetric: false,
                recoveryEvidenceSlopePerC: recEvidenceSlope,
                note: `由 ${swSamples.length} 组满秩异温隔离 sw 轨拟合得到开关损耗对管温度敏感度 ${(crossRes.cross.kRrSlopePerC * 100).toFixed(3)} %/°C（最大误差 ${crossRes.maxRelErrPct.toFixed(2)}%）；缺少满秩独立 Qrr/Erec 恢复测量证据，仅表征 sw 对管敏感度而不直接归因于 Qrr。`,
              };

          const samplePoints = samples.map((s) => {
            const dS = s.tjC - tRefC;
            const dF = (s.tjLowC ?? s.tjC) - tRefC;
            const kPred = 1 + crossRes.s1Self * dS + crossRes.cross.kRrSlopePerC * dF;
            const pPred = crossRes.pRefW * kPred;
            const denom = Math.max(1e-9, Math.abs(s.pMeanW));
            return {
              tjC: s.tjC,
              tjLowC: s.tjLowC,
              pMeanW: s.pMeanW,
              kMeasured: Math.abs(crossRes.pRefW) > 1e-12 ? s.pMeanW / crossRes.pRefW : 1,
              kPredicted: kPred,
              relErrPct: (Math.abs(pPred - s.pMeanW) / denom) * 100,
            };
          });
          const rmse = Math.sqrt(
            samplePoints.reduce((acc, p) => acc + p.relErrPct * p.relErrPct, 0) / Math.max(1, samplePoints.length)
          );
          fits[rk] = {
            rail: rk,
            tRefC,
            pRefW: crossRes.pRefW,
            c1: crossRes.s1Self,
            c2: 0,
            order: 1,
            maxRelErrPct: crossRes.maxRelErrPct,
            maxIntegralRelErrPct: crossRes.maxRelErrPct,
            rmseRelPct: rmse,
            downgradedToLinear: false,
            componentProvenance: 'MEASURED_MULTI_TEMP',
            sourceNote: crossCoupling.note,
            applicability: qrrEvidenceVerified
              ? '双管独立温度交叉扫参（已获独立 Qrr/Erec 恢复证据校验）'
              : '双管独立温度交叉扫参（隔离 sw 轨对管敏感度，未单独归因 Qrr）',
            samplePoints,
          };
          continue;
        } else {
          crossCoupling = {
            ...crossRes.cross,
            attributionKind: 'none',
            hasRecoveryMetric: qrrEvidenceVerified,
            recoveryEvidenceSlopePerC: recEvidenceSlope,
          };
        }
      }

      fits[rk] = fitTemperaturePolynomialForRail(rk, samples, tRefC, singleSpec);
    }

    return { fits, crossCoupling };
  };
  const { fits, crossCoupling } = fitArm(extractedHigh);
  const lowArm = extractedLow && fitArm(extractedLow);
  const fitsLow = lowArm?.fits;

  // Helper to evaluate total multiplier k(Tj_self, Tj_partner) for a rail
  const evalRailMultiplier = (
    rk: PowerRailKey,
    fit: TempPolyFit,
    tjSelfC: number,
    tjPartnerC: number | undefined,
    partnerSlope = crossCoupling.kRrSlopePerC
  ): number => {
    const kSelf = evalTempMultiplier(tjSelfC, tRefC, fit.c1, fit.c2);
    const kCross =
      topology === 'half_bridge' && (rk === 'sw' || rk === 'tot') && tjPartnerC !== undefined
        ? partnerSlope * (tjPartnerC - tRefC)
        : 0;
    return Math.max(0.1, kSelf + kCross);
  };

  // Compute aligned window-by-window errors across all temperature steps on a SINGLE FIXED binDt grid!
  let globalMaxWindowErrPct = 0;
  let globalWindowSqSum = 0;
  let globalWindowCount = 0;
  let maxDurationDiffPct = 0;
  let minShapeCorr = 1.0;

  const getRailArray = (d: ExtractedWaveRails, rk: PowerRailKey): Float64Array => {
    if (rk === 'tot' && d.splitMode === 'three_rail') {
      const arr = new Float64Array(d.tRel.length);
      const cA = d.rails.cond!;
      const sA = d.rails.sw!;
      const dA = d.rails.dt!;
      for (let i = 0; i < arr.length; i++) arr[i] = cA[i] + sA[i] + dA[i];
      return arr;
    }
    return d.rails[rk]!;
  };

  const computePearsonCorr = (a: PowerRailPoint[], b: PowerRailPoint[], count: number): number | null => {
    if (count < 5) return null;
    let sumA = 0;
    let sumB = 0;
    for (let i = 0; i < count; i++) {
      sumA += a[i].p;
      sumB += b[i].p;
    }
    const meanA = sumA / count;
    const meanB = sumB / count;
    let varA = 0;
    let varB = 0;
    let cov = 0;
    for (let i = 0; i < count; i++) {
      const da = a[i].p - meanA;
      const db = b[i].p - meanB;
      varA += da * da;
      varB += db * db;
      cov += da * db;
    }
    const stdA = Math.sqrt(varA / count);
    const stdB = Math.sqrt(varB / count);
    // Skip correlation check on nearly constant envelopes (variance dominated by numerical floor)
    if (stdA < Math.max(1e-6, Math.abs(meanA) * 0.05) || stdB < Math.max(1e-6, Math.abs(meanB) * 0.05)) {
      return null;
    }
    return cov / Math.sqrt(varA * varB);
  };

  const auditWindows = (captures: typeof extractedHigh, arm: ReturnType<typeof fitArm>) => {
    const { step, data: armBaseData } = captures[baseIdx];
    const baseDur = armBaseData.durationSec;
    const effWin = Math.max(baseDur / 20000, Math.min(baseDur, envelopeWindowSec!));
    const baseNumBins = Math.max(1, Math.round(baseDur / effWin));
    const commonBinDt = baseDur / baseNumBins;

    const envelopes: Partial<Record<PowerRailKey, PowerRailPoint[]>> = {};
    for (const rk of railKeys) {
      const fit = arm.fits[rk]!;
      const baseEnv = computeWindowAveragedEnvelopeOnGrid(armBaseData.tRel, getRailArray(armBaseData, rk), commonBinDt, baseNumBins);
      envelopes[rk] = baseEnv;

      const kAtTb = evalRailMultiplier(rk, fit, step.tjC, step.tjLowC, arm.crossCoupling.kRrSlopePerC);
      let railMaxWinErr = 0;
      let railWinSqSum = 0;
      let railWinCnt = 0;

      for (let sIdx = 0; sIdx < captures.length; sIdx++) {
        const item = captures[sIdx];
        const stepDur = item.data.durationSec;
        const durDiffPct = (Math.abs(stepDur - baseDur) / Math.max(1e-18, baseDur)) * 100;
        if (durDiffPct > maxDurationDiffPct) maxDurationDiffPct = durDiffPct;

        // Integrate step onto the EXACT SAME fixed commonBinDt grid over the overlapping time span
        const overlapBins = Math.max(1, Math.min(baseNumBins, Math.floor(stepDur / commonBinDt + 1e-9)));
        const stepEnv = computeWindowAveragedEnvelopeOnGrid(item.data.tRel, getRailArray(item.data, rk), commonBinDt, overlapBins);
        const kAtTi = evalRailMultiplier(rk, fit, item.step.tjC, item.step.tjLowC, arm.crossCoupling.kRrSlopePerC);
        const ratio = kAtTi / kAtTb;

        // Compare interior bin-center points (indices 1..overlapBins) representing identical [b*dt, (b+1)*dt] bins
        const nCompare = Math.min(baseEnv.length, stepEnv.length);
        if (sIdx !== baseIdx) {
          const corr = computePearsonCorr(baseEnv, stepEnv, nCompare);
          if (corr !== null && corr < minShapeCorr) minShapeCorr = corr;
        }

        let stepPeak = 0;
        for (const pt of stepEnv) if (Math.abs(pt.p) > stepPeak) stepPeak = Math.abs(pt.p);
        const floorRef = Math.max(1e-6, stepPeak * 0.05);

        let stepWinMax = 0;
        let stepWinSq = 0;
        let stepWinCnt = 0;
        for (let b = 0; b < nCompare; b++) {
          const pMeas = stepEnv[b].p;
          const pPred = baseEnv[b].p * ratio;
          if (Math.abs(pMeas) < floorRef && Math.abs(pPred) < floorRef) continue;
          const errPct = (Math.abs(pPred - pMeas) / Math.max(floorRef, Math.abs(pMeas))) * 100;
          if (errPct > stepWinMax) stepWinMax = errPct;
          stepWinSq += errPct * errPct;
          stepWinCnt++;
        }
        const stepWinRmse = stepWinCnt > 0 ? Math.sqrt(stepWinSq / stepWinCnt) : 0;
        if (fit.samplePoints[sIdx]) {
          fit.samplePoints[sIdx].windowMaxRelErrPct = stepWinMax;
          fit.samplePoints[sIdx].windowRmseRelErrPct = stepWinRmse;
        }
        if (stepWinMax > railMaxWinErr) railMaxWinErr = stepWinMax;
        railWinSqSum += stepWinSq;
        railWinCnt += stepWinCnt;
      }

      fit.maxWindowRelErrPct = railMaxWinErr;
      fit.rmseWindowRelErrPct = railWinCnt > 0 ? Math.sqrt(railWinSqSum / railWinCnt) : 0;
      if (railMaxWinErr > globalMaxWindowErrPct) globalMaxWindowErrPct = railMaxWinErr;
      globalWindowSqSum += railWinSqSum;
      globalWindowCount += railWinCnt;
    }

    return envelopes;
  };
  const baseEnvelopesHigh = auditWindows(extractedHigh, { fits, crossCoupling });
  const baseEnvelopesLow = extractedLow && lowArm && auditWindows(extractedLow, lowArm);

  let windowAlignmentStatus: TempPowerRomModeAResult['windowAlignmentStatus'] = 'aligned';
  let windowAlignmentNote: string | undefined;
  if (tempPointsC.length <= 1) {
    windowAlignmentStatus = 'single_temp';
    windowAlignmentNote = '单温数据，无需跨温逐窗对齐。';
  } else if (maxDurationDiffPct > 1.0) {
    windowAlignmentStatus = 'duration_mismatch';
    windowAlignmentNote = `多温波形时长差异达 ${maxDurationDiffPct.toFixed(2)}% (>1%)；虽已统一按相同 binDt 在重叠时段积分，逐窗对齐误差仍不可靠，请优先以整段能量误差为准或对齐各温采集窗。`;
    warnings.push(windowAlignmentNote);
  } else if (minShapeCorr < 0.85) {
    windowAlignmentStatus = 'phase_misaligned';
    windowAlignmentNote = `多温波形包络相关性偏低 (min r=${minShapeCorr.toFixed(2)} < 0.85)，疑似触发相位偏移或工况漂移，逐窗对齐误差仅供参考，请核查触发对齐。`;
    warnings.push(windowAlignmentNote);
  } else {
    windowAlignmentNote = `多温波形已在统一固定窗格宽度上对齐（时长差 ${maxDurationDiffPct.toFixed(2)}%，形状相关 r≥${minShapeCorr.toFixed(2)}）。`;
  }

  // Compress P_base(t) directly at capture temperature Tb (NOT pre-divided), storing k(Tb) so output = P_base(t) * k(Tj) / k(Tb)
  const buildCompressedRails = (
    srcData: ExtractedWaveRails,
    srcTjSelf: number,
    srcTjPartner: number | undefined,
    fitMap: Partial<Record<PowerRailKey, TempPolyFit>>,
    partnerSlope: number,
    precomputedEnvs?: Partial<Record<PowerRailKey, PowerRailPoint[]>>
  ): Partial<Record<PowerRailKey, CompressedPowerRail>> => {
    const out: Partial<Record<PowerRailKey, CompressedPowerRail>> = {};
    for (const rk of railKeys) {
      const fit = fitMap[rk]!;
      const kAtBase = evalRailMultiplier(rk, fit, srcTjSelf, srcTjPartner, partnerSlope);
      const env =
        precomputedEnvs?.[rk] ?? computeWindowAveragedEnvelope(srcData.tRel, getRailArray(srcData, rk), envelopeWindowSec!);
      out[rk] = compressEnvelopeEnergyConserving(rk, env, maxPwlPoints, energyTolPct, {
        baseCaptureTempC: srcTjSelf,
        baseCaptureTempPartnerC: srcTjPartner,
        kAtBaseCapture: kAtBase,
      });
    }
    return out;
  };

  const railsHigh = buildCompressedRails(baseData, baseStep.tjC, baseStep.tjLowC, fits, crossCoupling.kRrSlopePerC, baseEnvelopesHigh);
  const railsLow = extractedLow && lowArm
    ? buildCompressedRails(extractedLow[baseIdx].data, baseStep.tjLowC ?? baseStep.tjC, baseStep.tjC, lowArm.fits, lowArm.crossCoupling.kRrSlopePerC, baseEnvelopesLow)
    : undefined;

  const allFits = [...Object.values(fits), ...Object.values(fitsLow ?? {})].filter((f): f is TempPolyFit => Boolean(f));
  const allRails = [
    ...Object.values(railsHigh).filter((r): r is CompressedPowerRail => Boolean(r)),
    ...(railsLow ? Object.values(railsLow).filter((r): r is CompressedPowerRail => Boolean(r)) : []),
  ];
  const maxEnergyDriftPct = allRails.reduce((m, r) => Math.max(m, r.energyErrorPct), 0);
  const maxIntegralRelErrPct = allFits.reduce((m, f) => Math.max(m, f.maxIntegralRelErrPct), 0);
  const rmseWindowRelErrPct = globalWindowCount > 0 ? Math.sqrt(globalWindowSqSum / globalWindowCount) : 0;

  const totalPowerTempResponseUnknown =
    tempPointsC.length <= 1 &&
    splitMode === 'single_tot' &&
    fits.tot?.componentProvenance === 'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE';

  // Determine honest overall provenance
  const anyDowngraded = allFits.some((f) => f.downgradedToLinear);
  let provenance: TempModelProvenance;
  let provenanceLabel: string;
  if (totalPowerTempResponseUnknown) {
    provenance = 'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE';
    provenanceLabel = `FIXED_BASELINE · 总功率温度响应未知 (Tb=${baseStep.tjC.toFixed(0)}°C)`;
    warnings.push(
      `总功率温度响应未知：当前仅提供单温 (${baseStep.tjC.toFixed(0)}°C) 总功率且未输入有来源的总功率温度系数；已导出固定温度基线 (c1=0, c2=0)，严禁将导通 Rds(on)-Tj 系数直接套用于总功率。`
    );
  } else if (tempPointsC.length <= 1) {
    const anyExternal = allFits.some((f) => f.componentProvenance === 'ESTIMATED_EXTERNAL_COEFF');
    provenance = anyExternal ? 'ESTIMATED_SINGLE_TEMP_COEFF' : 'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE';
    provenanceLabel = anyExternal
      ? `ESTIMATED (Single-Temp Tb=${tempPointsC[0].toFixed(0)}°C + Component Coeff${fb?.sourceNote ? `: ${fb.sourceNote}` : ''})`
      : `FIXED_BASELINE (Single-Temp Tb=${tempPointsC[0].toFixed(0)}°C, 未提供分量温度系数)`;
    warnings.push(
      anyExternal
        ? `仅导入 1 个温度点 (Tb=${tempPointsC[0].toFixed(0)}°C)；各分量独立采用对应外部温度系数或固定基线，状态已标注为 ESTIMATED (Single-Temp + Coeff)。`
        : `仅导入 1 个温度点 (Tb=${tempPointsC[0].toFixed(0)}°C) 且未输入任何外部温度系数，导出固定温度基线 (k=1.0)。`
    );
  } else if (anyDowngraded) {
    provenance = 'DEGRADED_LINEAR_SAFEGUARD';
    provenanceLabel = `DEGRADED_LINEAR (${tempPointsC.length}-Temp Safeguard)`;
  } else if (tempPointsC.length === 2) {
    provenance = 'MEASURED_MULTI_TEMP_LINEAR';
    provenanceLabel = `MEASURED_LINEAR (${tempPointsC.map((t) => `${t.toFixed(0)}°C`).join(' / ')})`;
  } else {
    provenance = 'MEASURED_MULTI_TEMP_QUADRATIC';
    provenanceLabel = `MEASURED_QUADRATIC (${tempPointsC.length} Temps: ${tempPointsC[0].toFixed(0)}–${tempPointsC[tempPointsC.length - 1].toFixed(0)}°C)`;
  }

  const runCoverage: import('./tempPowerRomTypes').ModeARunCoverage = {
    participatingRuns: steps.length,
    distinctTempsC: tempPointsC,
    runs: steps.map((st) => ({
      id: st.id,
      label: st.label || st.pSilicon?.name || st.vds?.name || st.id,
      tjC: st.tjC,
      tjLowC: st.tjLowC,
      provenance: st.tempProvenance ?? (st.stepParams && Object.keys(st.stepParams).length > 0 ? 'step_param' : 'user_mapped'),
    })),
    truncatedHint: opts.truncatedChannelHint,
  };

  const physicsAudit = buildPhysicsAudit({
    fits: allFits,
    tRefC,
    maxEnergyDriftPct,
    crossCoupling,
    extraWarnings: warnings,
  });

  const totalZvsCount =
    extractedHigh.reduce((acc, x) => acc + x.data.zvsTurnOnCount, 0) +
    (extractedLow ? extractedLow.reduce((acc, x) => acc + x.data.zvsTurnOnCount, 0) : 0);

  return {
    topology,
    powerSource,
    splitMode,
    provenance,
    provenanceLabel,
    totalPowerTempResponseUnknown,
    tRefC,
    baseCaptureTempC: baseStep.tjC,
    baseCaptureTempLowC: baseStep.tjLowC,
    durationSec,
    envelopeWindowSec,
    repeatForever,
    tempPointsC,
    runCoverage,
    maxIntegralRelErrPct,
    maxWindowRelErrPct: globalMaxWindowErrPct,
    rmseWindowRelErrPct,
    windowAlignmentStatus,
    windowAlignmentNote,
    railsHigh,
    railsLow,
    fits,
    fitsLow,
    crossCouplingLow: lowArm?.crossCoupling,
    crossCoupling,
    physicsAudit,
    eossAppliedUj: baseData.eossAppliedUj,
    zvsTurnOnCount: totalZvsCount,
    warnings: physicsAudit.warnings,
    subcktName,
    deviceLabel,
  };
}

/**
 * Evaluates Mode A output envelope `P_out(t) = sum_rail P_base_rail(t) * k_rail(Tj) / k_rail(Tb)`
 * mirroring the exact LTspice behavioral equations (including [-55, 200]°C clamp and max(0.1, k)).
 */
export function evaluateModeAEnvelopeAtTemp(
  result: TempPowerRomModeAResult,
  tjC: number,
  tjPartnerC?: number,
  side: 'high' | 'low' = 'high'
): { points: PowerRailPoint[]; meanPowerW: number; totalEnergyJ: number } {
  const rails = side === 'low' ? result.railsLow : result.railsHigh;
  const fits = side === 'low' ? result.fitsLow : result.fits;
  if (!rails || !fits) throw new Error('缺少该桥臂的功率包络。');
  const partnerSlope = side === 'low' ? result.crossCouplingLow?.kRrSlopePerC ?? 0 : result.crossCoupling.kRrSlopePerC;
  const railKeys: PowerRailKey[] = result.splitMode === 'three_rail' ? ['cond', 'sw', 'dt'] : ['tot'];
  const clampedSelf = Math.max(-55, Math.min(200, tjC));
  const clampedPartner =
    tjPartnerC !== undefined ? Math.max(-55, Math.min(200, tjPartnerC)) : undefined;
  const dtSelf = clampedSelf - result.tRefC;
  const dtPartner = clampedPartner !== undefined ? clampedPartner - result.tRefC : 0;

  // Build union time grid across all rails
  const timeSet = new Set<number>();
  for (const rk of railKeys) {
    const r = rails[rk];
    if (!r) continue;
    for (const pt of r.points) timeSet.add(pt.t);
  }
  const times = Array.from(timeSet).sort((a, b) => a - b);

  const samplePwl = (pts: PowerRailPoint[], t: number): number => {
    if (pts.length === 0) return 0;
    if (t <= pts[0].t) return pts[0].p;
    if (t >= pts[pts.length - 1].t) return pts[pts.length - 1].p;
    let lo = 0;
    let hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >>> 1;
      if (pts[mid].t <= t) lo = mid;
      else hi = mid;
    }
    const span = pts[hi].t - pts[lo].t;
    const f = span > 1e-18 ? (t - pts[lo].t) / span : 0;
    return pts[lo].p + f * (pts[hi].p - pts[lo].p);
  };

  const outPts: PowerRailPoint[] = times.map((t) => {
    let pSum = 0;
    for (const rk of railKeys) {
      const r = rails[rk];
      const fit = fits[rk];
      if (!r || !fit) continue;
      const pBase = samplePwl(r.points, t);
      const cross =
        result.topology === 'half_bridge' && (rk === 'sw' || rk === 'tot') && clampedPartner !== undefined
          ? partnerSlope * dtPartner
          : 0;
      const kTj = Math.max(0.1, 1 + fit.c1 * dtSelf + fit.c2 * dtSelf * dtSelf + cross);
      pSum += pBase * (kTj / Math.max(0.1, r.kAtBaseCapture));
    }
    return { t, p: Math.max(0, pSum) };
  });

  const totalEnergyJ = computeRailPointsEnergy(outPts);
  const dur = outPts.length >= 2 ? Math.max(1e-18, outPts[outPts.length - 1].t - outPts[0].t) : result.durationSec;
  return { points: outPts, meanPowerW: totalEnergyJ / dur, totalEnergyJ };
}

/**
 * Fits E(I) = a0 + a1*I + a2*I^2 (or linear a0 + a1*I if <3 current levels, or proportional if 1 level).
 */
function fitCurrentEnergyCurve(
  points: Array<{ iA: number; eJ: number }>
): { e0: number; e1: number; e2: number } {
  const uniqueI: number[] = [];
  for (const p of points) {
    if (!uniqueI.some((u) => Math.abs(u - p.iA) < 0.25)) uniqueI.push(p.iA);
  }

  if (uniqueI.length <= 1) {
    const meanI = points.reduce((a, p) => a + p.iA, 0) / Math.max(1, points.length);
    const meanE = points.reduce((a, p) => a + p.eJ, 0) / Math.max(1, points.length);
    return {
      e0: 0,
      e1: meanI > 1e-6 ? meanE / meanI : 0,
      e2: 0,
    };
  }

  if (uniqueI.length === 2) {
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let y0 = 0;
    let y1 = 0;
    for (const p of points) {
      s0 += 1;
      s1 += p.iA;
      s2 += p.iA * p.iA;
      y0 += p.eJ;
      y1 += p.iA * p.eJ;
    }
    const sol = solveLinearSystemGaussian(
      [
        [s0, s1],
        [s1, s2],
      ],
      [y0, y1]
    );
    if (sol) return { e0: Math.max(0, sol[0]), e1: Math.max(0, sol[1]), e2: 0 };
  }

  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  let y0 = 0;
  let y1 = 0;
  let y2 = 0;
  for (const p of points) {
    const i = p.iA;
    const i2 = i * i;
    s0 += 1;
    s1 += i;
    s2 += i2;
    s3 += i2 * i;
    s4 += i2 * i2;
    y0 += p.eJ;
    y1 += i * p.eJ;
    y2 += i2 * p.eJ;
  }
  const sol = solveLinearSystemGaussian(
    [
      [s0, s1, s2],
      [s1, s2, s3],
      [s2, s3, s4],
    ],
    [y0, y1, y2]
  );
  if (sol && sol[0] >= -1e-9 && sol[1] >= -1e-9 && sol[2] >= -1e-12) {
    return { e0: Math.max(0, sol[0]), e1: Math.max(0, sol[1]), e2: Math.max(0, sol[2]) };
  }

  // Fallback to linear if quadratic bends negative
  const linSol = solveLinearSystemGaussian(
    [
      [s0, s1],
      [s1, s2],
    ],
    [y0, y1]
  );
  if (linSol) {
    return { e0: Math.max(0, linSol[0]), e1: Math.max(0, linSol[1]), e2: 0 };
  }
  const meanI = points.reduce((a, p) => a + p.iA, 0) / Math.max(1, points.length);
  const meanE = points.reduce((a, p) => a + p.eJ, 0) / Math.max(1, points.length);
  return { e0: 0, e1: meanI > 1e-6 ? meanE / meanI : 0, e2: 0 };
}

/**
 * Builds a validated Tab 4 (`wave-test-rdson-temperature` v1) JSON curve from fitted (c1, c2).
 */
export function buildRdsOnTempCurveFromFit(params: {
  c1: number;
  c2: number;
  tRefC?: number;
  referenceGateVoltageV?: number;
  provenance: 'measured' | 'datasheet' | 'user_import' | 'assumed';
  deviceLabel?: string;
  sourceNote?: string;
}): RdsOnTempCurve {
  const tRef = params.tRefC ?? 25;
  const vgs = Number.isFinite(params.referenceGateVoltageV) && (params.referenceGateVoltageV as number) > 0
    ? (params.referenceGateVoltageV as number)
    : 10;
  const gridTemps = [-40, 0, 25, 50, 75, 100, 125, 150, 175];
  const points: RdsOnTempCurvePoint[] = [];
  let prevRatio = 0.05;
  for (const T of gridTemps) {
    let ratio = evalTempMultiplier(T, tRef, params.c1, params.c2);
    if (T === 25) ratio = 1.0;
    ratio = Math.max(0.05, Math.min(10, Math.max(prevRatio, ratio)));
    points.push({ tjC: T, ratioTo25C: Number(ratio.toFixed(4)) });
    prevRatio = ratio;
  }
  return {
    schema: 'wave-test-rdson-temperature',
    schemaVersion: 1,
    referenceTemperatureC: 25,
    referenceGateVoltageV: vgs,
    provenance: params.provenance,
    label: params.deviceLabel ? `${params.deviceLabel} (ROM 拟合导出)` : 'Temp-Power ROM Rds(on)-Tj 拟合曲线',
    partNumber: params.deviceLabel || 'Custom-MOS',
    sourceNote: params.sourceNote || `由 Temp-Power ROM 拟合生成 (c1=${params.c1.toExponential(3)}/°C, c2=${params.c2.toExponential(3)}/°C²)`,
    points,
  };
}

/**
 * Mode B Main Entrypoint:
 * Extracts a smooth, parametric Half-Bridge Electro-Thermal ROM (`HB_LOSS_ROM`)
 * from multi-current × multi-temperature DPT operating points and static MOS parameters.
 *
 * Explicit Half-Bridge Physical Conventions:
 * - I_ph > 0: phase current flows OUT of the half-bridge switching node into the inductive load
 *   (High-Side is active hard-switching MOS; Low-Side is synchronous rectifier / dead-time freewheeling diode).
 * - I_ph < 0: phase current flows INTO the switching node from the load
 *   (Low-Side is active hard-switching MOS; High-Side freewheels during dead-time).
 * - Duty in [0, 1]: High-Side PWM duty cycle (D_H = Duty, D_L = 1 - Duty).
 * - Per PWM cycle: 1 hard turn-on + 1 hard turn-off on the active switch; 2 dead-time diode intervals on the complementary switch.
 * - Eon / Qrr attribution: existing DPT `eOnUj` already includes reverse-recovery channel energy.
 *   When Qrr(Tj_fw) is modeled separately, uses traceable `eOnSansQrrUj` so
 *   `E_on_active = E_on_sans_qrr(Tj_active) + E_qrr_ch(Tj_fw)` with ZERO double counting.
 */
export function extractTempPowerRomModeB(input: TempPowerRomModeBInput): TempPowerRomModeBResult {
  if (!input.dptPoints || input.dptPoints.length === 0) {
    throw new Error('模式 B (HB_LOSS_ROM) 需要至少 1 个有效的 DPT 开关损耗工况点。');
  }
  if (!Number.isFinite(input.rdsOn25Mohm) || input.rdsOn25Mohm <= 0) {
    throw new Error('Rds(on)@25°C 必须为正数 (mΩ)。');
  }
  if (!Number.isFinite(input.vsd25V) || input.vsd25V <= 0) {
    throw new Error('体二极管压降 Vsd@25°C 必须为正数 (V)。');
  }
  if (!Number.isFinite(input.tDeadNs) || input.tDeadNs < 0) {
    throw new Error('死区时间 t_dead 必须为非负有限值 (ns)。');
  }

  const tRefC = DEFAULT_T_REF_C;
  const subcktName = (input.subcktName || 'HB_LOSS_ROM').replace(/[^A-Za-z0-9_]/g, '_');
  const deviceLabel = input.deviceLabel || 'Half-Bridge Electro-Thermal ROM';
  const iEpsA = Math.max(0.01, Number.isFinite(input.iEpsA) ? input.iEpsA! : 0.5);
  const warnings: string[] = [];

  const vVals = input.dptPoints.map((p) => p.vBusV).sort((a, b) => a - b);
  const iVals = input.dptPoints.map((p) => p.iLoadA).sort((a, b) => a - b);
  const tVals = input.dptPoints.map((p) => p.tjC).sort((a, b) => a - b);

  const uniqueCount = (arr: number[], eps: number) => {
    const out: number[] = [];
    for (const v of arr) if (!out.some((u) => Math.abs(u - v) < eps)) out.push(v);
    return out;
  };
  const uniqueV = uniqueCount(vVals, 0.2);
  const uniqueI = uniqueCount(iVals, 0.25);
  const uniqueT = uniqueCount(tVals, 0.5);

  const activeAxes: string[] = [];
  const collapsedAxes: string[] = [];
  (uniqueV.length >= 2 ? activeAxes : collapsedAxes).push('Vbus');
  (uniqueI.length >= 2 ? activeAxes : collapsedAxes).push('Iload');
  (uniqueT.length >= 2 ? activeAxes : collapsedAxes).push('Tj');

  const vBusRefV =
    input.vBusRefV && input.vBusRefV > 0 ? input.vBusRefV : vVals[vVals.length >> 1];
  const iRefA =
    input.iRefA && input.iRefA > 0 ? input.iRefA : iVals[iVals.length >> 1];

  // 1) Fit Rds(on)(Tj) polynomial
  let rdsFit: TempPolyFit;
  if (input.rdsTempSamples && input.rdsTempSamples.length >= 2) {
    const rdsSamples = input.rdsTempSamples.map((s) => ({
      tjC: s.tjC,
      pMeanW: s.ratioTo25C !== undefined ? s.ratioTo25C : (s.rdsMohm ?? input.rdsOn25Mohm) / input.rdsOn25Mohm,
    }));
    rdsFit = fitTemperaturePolynomialForRail('cond', rdsSamples, tRefC);
  } else {
    const alpha = Number.isFinite(input.rdsAlphaPerC) ? input.rdsAlphaPerC! : 0.0045;
    const c2 = Number.isFinite(input.rdsC2PerC2) ? input.rdsC2PerC2! : 0;
    rdsFit = {
      rail: 'cond',
      tRefC,
      pRefW: 1.0,
      c1: alpha,
      c2,
      order: Math.abs(c2) > 1e-12 ? 2 : Math.abs(alpha) > 1e-12 ? 1 : 0,
      maxRelErrPct: 0,
      maxIntegralRelErrPct: 0,
      rmseRelPct: 0,
      downgradedToLinear: false,
      componentProvenance: 'ESTIMATED_EXTERNAL_COEFF',
      sourceNote: `静态参数 α=${(alpha * 100).toFixed(3)}%/°C（用户/手册输入）`,
      applicability: '导通电阻 Rds(on)(Tj) 温度模型，T∈[-55, 200]°C',
      samplePoints: [{ tjC: 25, pMeanW: 1, kMeasured: 1, kPredicted: 1, relErrPct: 0 }],
    };
  }

  // Absolute resistance samples also determine the fitted intercept at 25 °C.
  const rdsOn25Ohm = input.rdsOn25Mohm * rdsFit.pRefW * 1e-3;
  if (!(Number.isFinite(rdsOn25Ohm) && rdsOn25Ohm > 0)) {
    throw new Error('Rds(on) 样本外推到 25°C 后无有效正阻值，请核对静态数据。');
  }

  // 2) Sweep-coverage-gated voltage scaling exponent betaVbus in (Vbus / Vbus_ref)^beta
  // Only fitted when >= 2 distinct voltages with span >= 15% share an (I_load, Tj) operating slice.
  let betaVbus = 1.0;
  let betaVbusFitted = false;
  if (uniqueV.length >= 2 && vVals[vVals.length - 1] / Math.max(1e-3, vVals[0]) >= 1.15) {
    const betaEstimates: number[] = [];
    for (const iLvl of uniqueI) {
      for (const tLvl of uniqueT) {
        const slice = input.dptPoints.filter(
          (p) => Math.abs(p.iLoadA - iLvl) < 0.5 && Math.abs(p.tjC - tLvl) < 0.5 && p.vBusV > 1 && p.eOnUj + p.eOffUj > 1e-6
        );
        const sliceVs = uniqueCount(slice.map((s) => s.vBusV), 0.2);
        if (sliceVs.length < 2) continue;
        const xs = slice.map((s) => Math.log(s.vBusV));
        const ys = slice.map((s) => Math.log(s.eOnUj + s.eOffUj));
        const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
        const my = ys.reduce((a, b) => a + b, 0) / ys.length;
        let num = 0;
        let den = 0;
        for (let k = 0; k < xs.length; k++) {
          num += (xs[k] - mx) * (ys[k] - my);
          den += (xs[k] - mx) * (xs[k] - mx);
        }
        if (den > 1e-9) {
          const b = num / den;
          if (Number.isFinite(b) && b >= 0.5 && b <= 2.5) betaEstimates.push(b);
        }
      }
    }
    if (betaEstimates.length > 0) {
      const avgBeta = betaEstimates.reduce((a, b) => a + b, 0) / betaEstimates.length;
      if (Math.abs(avgBeta - 1.0) > 0.03) {
        betaVbus = Number(avgBeta.toFixed(4));
        betaVbusFitted = true;
      }
    }
  }

  // 3) Fit switching energy temperature slopes (s1_on, s2_on, s1_off, s2_off) & current curves at Tref, VbusRef
  let s1OnPerC = 0;
  let s2OnPerC2 = 0;
  let s1OffPerC = 0;
  let s2OffPerC2 = 0;
  let switchingTempOrder: 0 | 1 | 2 = 0;

  // Traceable E_on_sans_qrr decomposition per DPT point (zero double counting)
  const hasDptEonSansQrr = input.dptPoints.every(
    (p) => p.eOnSansQrrUj !== undefined && Number.isFinite(p.eOnSansQrrUj) && p.eOnSansQrrUj >= 0
  );
  const normPts = input.dptPoints.map((p) => {
    const vFactor = Math.pow(vBusRefV / Math.max(1e-3, p.vBusV), betaVbus);
    const eOnJ = p.eOnUj * 1e-6 * vFactor;
    const eOffJ = p.eOffUj * 1e-6 * vFactor;
    const qRrC = Math.max(0, p.qRrNc) * 1e-9;
    let eOnSansQrrJ: number;
    let eQrrChJ: number;
    if (p.eOnSansQrrUj !== undefined && Number.isFinite(p.eOnSansQrrUj) && p.eOnSansQrrUj >= 0) {
      eOnSansQrrJ = Math.min(eOnJ, p.eOnSansQrrUj * 1e-6 * vFactor);
      eQrrChJ = Math.max(0, eOnJ - eOnSansQrrJ);
    } else {
      const estRecJ = Math.min(eOnJ * 0.5, 0.5 * qRrC * vBusRefV);
      eQrrChJ = Math.max(0, estRecJ);
      eOnSansQrrJ = Math.max(0, eOnJ - eQrrChJ);
    }
    return {
      iLoadA: p.iLoadA,
      tjC: p.tjC,
      eOnJ,
      eOnSansQrrJ,
      eQrrChJ,
      eOffJ,
      qRrC,
    };
  });

  const isPositiveAcrossRange = (c1: number, c2: number): boolean => {
    for (let T = TEMP_AUDIT_MIN_C; T <= TEMP_AUDIT_MAX_C; T += TEMP_AUDIT_STEP_C) {
      if (evalTempMultiplier(T, tRefC, c1, c2) <= 0.1) return false;
    }
    return true;
  };

  if (uniqueT.length >= 2) {
    switchingTempOrder = 1;
    const onFits: TempPolyFit[] = [];
    const offFits: TempPolyFit[] = [];
    for (const iLvl of uniqueI) {
      const grp = normPts.filter((p) => Math.abs(p.iLoadA - iLvl) < 0.5);
      const grpTemps = uniqueCount(grp.map((g) => g.tjC), 0.5);
      if (grpTemps.length < 2) continue;
      onFits.push(
        fitTemperaturePolynomialForRail(
          'sw',
          grp.map((g) => ({ tjC: g.tjC, pMeanW: g.eOnJ })),
          tRefC
        )
      );
      offFits.push(
        fitTemperaturePolynomialForRail(
          'sw',
          grp.map((g) => ({ tjC: g.tjC, pMeanW: g.eOffJ })),
          tRefC
        )
      );
    }
    if (onFits.length > 0) {
      s1OnPerC = onFits.reduce((a, f) => a + f.c1, 0) / onFits.length;
      s1OffPerC = offFits.reduce((a, f) => a + f.c1, 0) / offFits.length;
      // Sweep-coverage-gated 2nd-order switching temp drift: only enable when >= 3 temps exist per slice,
      // quadratic fit passes [-55, 200]°C positivity, and curvature is non-trivial.
      if (uniqueT.length >= 3) {
        const quadOn = onFits.filter((f) => f.order === 2);
        const quadOff = offFits.filter((f) => f.order === 2);
        if (quadOn.length > 0) {
          const candS1 = quadOn.reduce((a, f) => a + f.c1, 0) / quadOn.length;
          const candS2 = quadOn.reduce((a, f) => a + f.c2, 0) / quadOn.length;
          // Require meaningful curvature (> 0.5% over 100°C, i.e. |s2| > 5e-7) to avoid fitting rounding noise
          if (Math.abs(candS2) > 5e-7 && isPositiveAcrossRange(candS1, candS2)) {
            s1OnPerC = candS1;
            s2OnPerC2 = candS2;
            switchingTempOrder = 2;
          }
        }
        if (quadOff.length > 0) {
          const candS1 = quadOff.reduce((a, f) => a + f.c1, 0) / quadOff.length;
          const candS2 = quadOff.reduce((a, f) => a + f.c2, 0) / quadOff.length;
          if (Math.abs(candS2) > 5e-7 && isPositiveAcrossRange(candS1, candS2)) {
            s1OffPerC = candS1;
            s2OffPerC2 = candS2;
            switchingTempOrder = 2;
          }
        }
      }
    } else {
      const fitOn = fitTemperaturePolynomialForRail(
        'sw',
        normPts.map((g) => ({ tjC: g.tjC, pMeanW: g.eOnJ / Math.max(1, g.iLoadA) })),
        tRefC
      );
      const fitOff = fitTemperaturePolynomialForRail(
        'sw',
        normPts.map((g) => ({ tjC: g.tjC, pMeanW: g.eOffJ / Math.max(1, g.iLoadA) })),
        tRefC
      );
      s1OnPerC = fitOn.c1;
      s1OffPerC = fitOff.c1;
    }
  } else {
    warnings.push(
      `DPT LUT 仅含单一结温 (${uniqueT[0].toFixed(0)}°C)，开关损耗温度斜率 s1_on/s1_off 设为 0（无实测温度变化，禁止虚构斜率）。`
    );
  }

  // Collapse points back to T_ref to fit E_on(I) and E_off(I)
  const onAtRef = normPts.map((p) => {
    const dt = p.tjC - tRefC;
    return {
      iA: p.iLoadA,
      eJ: p.eOnJ / Math.max(0.1, 1 + s1OnPerC * dt + s2OnPerC2 * dt * dt),
    };
  });
  const offAtRef = normPts.map((p) => {
    const dt = p.tjC - tRefC;
    return {
      iA: p.iLoadA,
      eJ: p.eOffJ / Math.max(0.1, 1 + s1OffPerC * dt + s2OffPerC2 * dt * dt),
    };
  });

  const onCurve = fitCurrentEnergyCurve(onAtRef);
  const offCurve = fitCurrentEnergyCurve(offAtRef);
  const evalCurve = (c: { e0: number; e1: number; e2: number }, iA: number) =>
    Math.max(1e-9, c.e0 + c.e1 * iA + c.e2 * iA * iA);

  // 4) Cross-coupling Qrr(Tj_fw) identification with strict rank + recovery metric verification
  // Normalizes multi-current cross-points by fitted current curve (or per-current slice) so e0 / e2*I^2 never leak into temp slopes!
  let crossCoupling: CrossCouplingFit;
  let separatedQrrMode = false;
  let eonSansQrrSource: 'dpt_measured' | 'dpt_input' | 'estimated_from_qrr' | 'lumped_eon' = 'lumped_eon';

  if (input.dptCrossPoints && input.dptCrossPoints.length >= 2) {
    const hasCrossRecoveryMetric = input.dptCrossPoints.every(
      (cp) =>
        (Number.isFinite(cp.qRrNc) && cp.qRrNc > 0) ||
        (cp.eOnSansQrrUj !== undefined && Number.isFinite(cp.eOnSansQrrUj) && cp.eOnUj > cp.eOnSansQrrUj)
    );
    const crossSamples = input.dptCrossPoints.map((cp) => {
      const vFac = Math.pow(vBusRefV / Math.max(1e-3, cp.vBusV), betaVbus);
      const eOnNorm = cp.eOnUj * 1e-6 * vFac;
      const iBaseline = evalCurve(onCurve, cp.iLoadA);
      return {
        tjSelfC: cp.tjActiveC,
        tjPartnerC: cp.tjFreewheelC,
        pSwW: eOnNorm / iBaseline,
      };
    });
    const res = fitHalfBridgeSwitchingCrossCoupling(crossSamples, tRefC, {
      hasRecoveryMetric: hasCrossRecoveryMetric,
      manualSlopePerC: input.qrrCrossSlopePerC,
      recoveryMetricLabel: 'DPT 交叉温度 Qrr/EonSansQrr',
    });
    crossCoupling = res.cross;
    if (res.cross.status === 'IDENTIFIED_OFF_DIAGONAL') {
      separatedQrrMode = true;
      eonSansQrrSource = hasDptEonSansQrr ? 'dpt_measured' : 'estimated_from_qrr';
      // If cross points carry explicit eOnSansQrrUj, fit self slope on eOnSansQrr and partner slope on eQrrCh
      // grouped per current level (or normalized by fitted current curves) to avoid e0/e2*I^2 nonlinearity leakage!
      const allCrossHaveSq = input.dptCrossPoints.every(
        (cp) => cp.eOnSansQrrUj !== undefined && Number.isFinite(cp.eOnSansQrrUj) && cp.eOnUj > cp.eOnSansQrrUj
      );
      if (allCrossHaveSq) {
        const crossIList = uniqueCount(input.dptCrossPoints.map((c) => c.iLoadA), 0.25);
        const sqSlopes: number[] = [];
        const qrrSlopes: number[] = [];

        for (const iLvl of crossIList) {
          const grp = input.dptCrossPoints.filter((cp) => Math.abs(cp.iLoadA - iLvl) < 0.5);
          const grpActT = uniqueCount(grp.map((g) => g.tjActiveC), 0.5);
          const grpFwT = uniqueCount(grp.map((g) => g.tjFreewheelC), 0.5);
          if (grpActT.length >= 2) {
            const fitSq = fitTemperaturePolynomialForRail(
              'sw',
              grp.map((cp) => ({
                tjC: cp.tjActiveC,
                pMeanW: (cp.eOnSansQrrUj as number) * 1e-6 * Math.pow(vBusRefV / Math.max(1e-3, cp.vBusV), betaVbus),
              })),
              tRefC
            );
            sqSlopes.push(fitSq.c1);
          }
          if (grpFwT.length >= 2) {
            const fitQrr = fitTemperaturePolynomialForRail(
              'sw',
              grp.map((cp) => ({
                tjC: cp.tjFreewheelC,
                pMeanW: (cp.eOnUj - (cp.eOnSansQrrUj as number)) * 1e-6 * Math.pow(vBusRefV / Math.max(1e-3, cp.vBusV), betaVbus),
              })),
              tRefC
            );
            qrrSlopes.push(fitQrr.c1);
          }
        }

        // Fallback when cross-points have distinct currents per temperature: normalize by main LUT curves eOnSansQrr(I) / eQrr(I)
        if (sqSlopes.length === 0 || qrrSlopes.length === 0) {
          const prelimSqCurve = fitCurrentEnergyCurve(normPts.map((p) => ({ iA: p.iLoadA, eJ: p.eOnSansQrrJ })));
          const prelimQrrCurve = fitCurrentEnergyCurve(normPts.map((p) => ({ iA: p.iLoadA, eJ: p.eQrrChJ })));
          if (sqSlopes.length === 0) {
            const fitSq = fitTemperaturePolynomialForRail(
              'sw',
              input.dptCrossPoints.map((cp) => ({
                tjC: cp.tjActiveC,
                pMeanW:
                  ((cp.eOnSansQrrUj as number) * 1e-6 * Math.pow(vBusRefV / Math.max(1e-3, cp.vBusV), betaVbus)) /
                  evalCurve(prelimSqCurve, cp.iLoadA),
              })),
              tRefC
            );
            sqSlopes.push(fitSq.c1);
          }
          if (qrrSlopes.length === 0) {
            const fitQrr = fitTemperaturePolynomialForRail(
              'sw',
              input.dptCrossPoints.map((cp) => ({
                tjC: cp.tjFreewheelC,
                pMeanW:
                  ((cp.eOnUj - (cp.eOnSansQrrUj as number)) * 1e-6 * Math.pow(vBusRefV / Math.max(1e-3, cp.vBusV), betaVbus)) /
                  evalCurve(prelimQrrCurve, cp.iLoadA),
              })),
              tRefC
            );
            qrrSlopes.push(fitQrr.c1);
          }
        }

        s1OnPerC = sqSlopes.reduce((a, b) => a + b, 0) / sqSlopes.length;
        s2OnPerC2 = 0; // Keep separated EonSansQrr linear consistent with cross-temp decomposition
        const kRrFitted = qrrSlopes.reduce((a, b) => a + b, 0) / qrrSlopes.length;
        crossCoupling = {
          ...res.cross,
          attributionKind: 'qrr_verified',
          kRrSlopePerC: kRrFitted,
          recoveryEvidenceSlopePerC: kRrFitted,
          note: `由 ${input.dptCrossPoints.length} 组满秩异温 DPT 数据基于可追溯 EonSansQrr 按电流分组独立分离：主动管 s1_on=${(s1OnPerC * 100).toFixed(3)}%/°C，对管 Qrr k_rr=${(kRrFitted * 100).toFixed(3)}%/°C（无重复计入）。`,
        };
      } else {
        // Scale total bivariate slopes onto EonSansQrr and EqrrCh preserving exact total slope
        const totalOnRef = normPts.reduce((a, p) => a + p.eOnJ, 0);
        const totalQrrRef = normPts.reduce((a, p) => a + p.eQrrChJ, 0);
        const fQrr = totalOnRef > 1e-12 ? Math.max(0.05, Math.min(0.6, totalQrrRef / totalOnRef)) : 0.2;
        s1OnPerC = res.s1Self / Math.max(0.1, 1 - fQrr);
        s2OnPerC2 = 0;
        crossCoupling = {
          ...res.cross,
          attributionKind: 'qrr_verified',
          kRrSlopePerC: res.cross.kRrSlopePerC / fQrr,
        };
      }
    }
  } else {
    const manual = input.qrrCrossSlopePerC;
    const hasManual = manual !== undefined && Number.isFinite(manual) && manual !== 0;
    separatedQrrMode = hasManual;
    eonSansQrrSource = hasManual ? (hasDptEonSansQrr ? 'dpt_measured' : 'estimated_from_qrr') : 'lumped_eon';
    crossCoupling = {
      status: hasManual ? 'DEGRADED_MANUAL_COEFF' : 'DEGRADED_DIAGONAL_ONLY',
      attributionKind: 'none',
      kRrSlopePerC: hasManual ? manual! : 0,
      offDiagonalCount: 0,
      hasRecoveryMetric: input.dptPoints.some((p) => p.qRrNc > 0),
      rankVerified: false,
      note: hasManual
        ? `DPT 数据缺少异温交叉点 (Tj_H ≠ Tj_L)；对管 Qrr(Tj_fw) 温度斜率采用手工设定值 ${(manual! * 100).toFixed(3)} %/°C，并仅作用于剥离后的 E_qrr_ch（无重复计入）。`
        : 'DPT 4D LUT 仅记录单器件结温（无 Tj_H ≠ Tj_L 交叉点），保持合并 E_on(Tj_active) 且 k_rr = 0（无重复计入）。',
    };
  }

  if (crossCoupling.status === 'DEGRADED_MANUAL_COEFF') {
    separatedQrrMode = true;
    eonSansQrrSource = hasDptEonSansQrr ? 'dpt_measured' : 'estimated_from_qrr';
  }
  if (eonSansQrrSource === 'dpt_measured' && input.sampleSource && input.sampleSource !== 'measured') {
    eonSansQrrSource = 'dpt_input';
  }

  // Fit traceable E_on_sans_qrr(I) and E_qrr_ch(I) curves when Qrr is modeled separately
  let eOnSansQrrCurve = { ...onCurve };
  let eQrrChCurve = { e0: 0, e1: 0, e2: 0 };
  if (separatedQrrMode) {
    const sqAtRef = normPts.map((p) => {
      const dt = p.tjC - tRefC;
      return {
        iA: p.iLoadA,
        eJ: p.eOnSansQrrJ / Math.max(0.1, 1 + s1OnPerC * dt + s2OnPerC2 * dt * dt),
      };
    });
    const qrrAtRef = normPts.map((p) => ({
      iA: p.iLoadA,
      eJ: p.eQrrChJ / Math.max(0.1, 1 + crossCoupling.kRrSlopePerC * (p.tjC - tRefC)),
    }));
    eOnSansQrrCurve = fitCurrentEnergyCurve(sqAtRef);
    eQrrChCurve = fitCurrentEnergyCurve(qrrAtRef);
  }

  // Evaluate max relative error across DPT points (using exact zero-double-count formula)
  let maxFitRelErrPct = 0;
  const swSamplePoints = input.dptPoints.map((p) => {
    const vRatio = Math.pow(Math.max(1e-3, p.vBusV / Math.max(1e-3, vBusRefV)), betaVbus);
    const dT = p.tjC - tRefC;
    const eOnSqBase =
      (eOnSansQrrCurve.e0 + eOnSansQrrCurve.e1 * p.iLoadA + eOnSansQrrCurve.e2 * p.iLoadA * p.iLoadA) * vRatio;
    const eQrrBase = (eQrrChCurve.e0 + eQrrChCurve.e1 * p.iLoadA + eQrrChCurve.e2 * p.iLoadA * p.iLoadA) * vRatio;
    const eOnPred =
      eOnSqBase * Math.max(0.1, 1 + s1OnPerC * dT + s2OnPerC2 * dT * dT) +
      eQrrBase * Math.max(0.1, 1 + crossCoupling.kRrSlopePerC * dT);
    const eOffPred =
      (offCurve.e0 + offCurve.e1 * p.iLoadA + offCurve.e2 * p.iLoadA * p.iLoadA) *
      vRatio *
      Math.max(0.1, 1 + s1OffPerC * dT + s2OffPerC2 * dT * dT);
    const eSwMeas = (p.eOnUj + p.eOffUj) * 1e-6;
    const eSwPred = eOnPred + eOffPred;
    const rel = (Math.abs(eSwPred - eSwMeas) / Math.max(1e-9, eSwMeas)) * 100;
    if (rel > maxFitRelErrPct) maxFitRelErrPct = rel;
    return {
      tjC: p.tjC,
      pMeanW: eSwMeas,
      kMeasured: 1,
      kPredicted: eSwMeas > 1e-12 ? eSwPred / eSwMeas : 1,
      relErrPct: rel,
    };
  });

  const swFitSummary: TempPolyFit = {
    rail: 'sw',
    tRefC,
    pRefW: Math.max(1e-9, onCurve.e0 + onCurve.e1 * iRefA + offCurve.e0 + offCurve.e1 * iRefA),
    c1: 0.5 * (s1OnPerC + s1OffPerC),
    c2: 0.5 * (s2OnPerC2 + s2OffPerC2),
    order: switchingTempOrder,
    maxRelErrPct: maxFitRelErrPct,
    maxIntegralRelErrPct: maxFitRelErrPct,
    rmseRelPct: Math.sqrt(
      swSamplePoints.reduce((a, p) => a + p.relErrPct * p.relErrPct, 0) / Math.max(1, swSamplePoints.length)
    ),
    downgradedToLinear: false,
    componentProvenance: uniqueT.length >= 2 ? 'MEASURED_MULTI_TEMP' : 'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE',
    sourceNote: `DPT 开关矩阵 (${input.dptPoints.length} 点, ${uniqueT.length} 结温${betaVbusFitted ? `, β_Vbus=${betaVbus.toFixed(2)}` : ''}${switchingTempOrder === 2 ? ', 二阶开关温漂' : ''})`,
    applicability: `适用电流 ${iVals[0].toFixed(1)}~${iVals[iVals.length - 1].toFixed(1)}A, 母线 ${vVals[0].toFixed(1)}~${vVals[vVals.length - 1].toFixed(1)}V`,
    samplePoints: swSamplePoints,
  };

  const vsdSlopeVPerC = Number.isFinite(input.vsdTempCoeffVPerC) ? input.vsdTempCoeffVPerC! : -0.002;
  const qrrRefC =
    input.dptPoints.reduce((a, p) => a + p.qRrNc * 1e-9, 0) / Math.max(1, input.dptPoints.length);

  let provenance: TempModelProvenance;
  let provenanceLabel: string;
  if (uniqueT.length <= 1) {
    provenance = 'ESTIMATED_SINGLE_TEMP_COEFF';
    provenanceLabel = `ESTIMATED (Single-Temp ${uniqueT[0].toFixed(0)}°C DPT + Static Coeff)`;
  } else if (rdsFit.downgradedToLinear) {
    provenance = 'DEGRADED_LINEAR_SAFEGUARD';
    provenanceLabel = `DEGRADED_LINEAR (${input.dptPoints.length} DPT pts, ${uniqueT.length} Temps)`;
  } else if ((rdsFit.order === 2 || switchingTempOrder === 2) && uniqueT.length >= 3) {
    provenance = 'MEASURED_MULTI_TEMP_QUADRATIC';
    provenanceLabel = `MEASURED_QUADRATIC (${input.dptPoints.length} DPT pts, ${uniqueT.length} Temps)`;
  } else {
    provenance = 'MEASURED_MULTI_TEMP_LINEAR';
    provenanceLabel = `MEASURED_LINEAR (${input.dptPoints.length} DPT pts, ${uniqueT.length} Temps)`;
  }

  const sourceLabel = input.sampleSource === 'simulation' ? '器件模型仿真' : input.sampleSource === 'measured' ? '台架实测' : '用户提供';
  provenanceLabel = provenanceLabel.replace('MEASURED_', 'FIT_') + ' · ' + sourceLabel;

  const conventions: import('./tempPowerRomTypes').ModeBPhysicalConventions = {
    iPhPositiveDirection: 'I_ph > 0 表示相电流由半桥中点流向感性负载（上管为主动硬开关管，下管为同步整流/死区体二极管续流管）；I_ph < 0 则反之。',
    dutyArmMapping: 'Duty ∈ [0, 1] 为上管 High-Side 占空比 (D_H = Duty, D_L = 1 - Duty)；同步整流导通占空比已扣除 2·t_dead·Fsw 防死区重复计损。',
    hardSwitchEventsPerCycle: 1,
    deadTimeIntervalsPerCycle: 2,
    deadTimeDeductedFromSyncConduction: true,
    tDeadSource: input.tDeadSource || `用户输入死区时间 (${input.tDeadNs.toFixed(1)} ns)`,
    vsdSource: input.vsdSource || `用户输入/手册体二极管压降 Vsd@25°C=${input.vsd25V.toFixed(2)} V (TC=${(vsdSlopeVPerC * 1e3).toFixed(2)} mV/°C)`,
    eonQrrAttributionMode: separatedQrrMode ? 'separated_eon_sans_qrr' : 'lumped_eon_no_double_count',
    eonSansQrrSource,
    attributionNote: separatedQrrMode
      ? `采用可追溯 EonSansQrr (${eonSansQrrSource !== 'estimated_from_qrr' ? sourceLabel + ' DPT 净开通能量' : '按 0.5*Qrr*Vbus 估算'}) 将主动管开通损耗拆分为 E_on_sans_qrr(Tj_active) + E_qrr_ch(Tj_fw)，均归属主动管沟道发热且与总 E_on 守恒（无重复计入）；对管承担 2*t_dead 体二极管续流损耗。`
      : '使用 DPT 完整 E_on(Tj_active)（已含反向恢复沟道贡献）且不再叠加独立 Qrr 项，避免重复计入；对管承担 2*t_dead 体二极管续流损耗。',
  };

  const physicsAudit = buildPhysicsAudit({
    fits: [rdsFit, swFitSummary],
    tRefC,
    maxEnergyDriftPct: 0,
    crossCoupling,
    extraWarnings: warnings,
  });

  const rdsTempCurve = buildRdsOnTempCurveFromFit({
    c1: rdsFit.c1,
    c2: rdsFit.c2,
    tRefC,
    referenceGateVoltageV: input.referenceGateVoltageV ?? 10,
    provenance: input.rdsTempSamples && input.rdsTempSamples.length >= 2 ? (input.sampleSource === 'measured' ? 'measured' : 'user_import') : 'assumed',
    deviceLabel,
    sourceNote: `Mode B (${subcktName}) 提取 · ${provenanceLabel}`,
  });

  return {
    subcktName,
    deviceLabel,
    provenance,
    provenanceLabel,
    conventions,
    tRefC,
    vBusRefV,
    betaVbus,
    betaVbusFitted,
    iRefA,
    rdsOn25Ohm,
    c1Cond: rdsFit.c1,
    c2Cond: rdsFit.c2,
    rdsOrder: rdsFit.order,
    vsd25V: input.vsd25V,
    vsdSlopeVPerC,
    tDeadSec: input.tDeadNs * 1e-9,
    eOn0J: onCurve.e0,
    eOn1JPerA: onCurve.e1,
    eOn2JPerA2: onCurve.e2,
    eOnSansQrr0J: eOnSansQrrCurve.e0,
    eOnSansQrr1JPerA: eOnSansQrrCurve.e1,
    eOnSansQrr2JPerA2: eOnSansQrrCurve.e2,
    eQrrCh0J: eQrrChCurve.e0,
    eQrrCh1JPerA: eQrrChCurve.e1,
    eQrrCh2JPerA2: eQrrChCurve.e2,
    eOff0J: offCurve.e0,
    eOff1JPerA: offCurve.e1,
    eOff2JPerA2: offCurve.e2,
    s1OnPerC,
    s2OnPerC2,
    s1OffPerC,
    s2OffPerC2,
    switchingTempOrder,
    qrrRefC,
    crossCoupling,
    iEpsA,
    maxFitRelErrPct,
    activeAxes,
    collapsedAxes,
    physicsAudit,
    rdsTempCurve,
    warnings: physicsAudit.warnings,
  };
}

/**
 * Evaluates Mode B (`HB_LOSS_ROM`) High-Side and Low-Side power losses using the exact same
 * smooth equations emitted in the LTspice `.lib` (including tanh quadrant blending, dead-time
 * deduction from synchronous conduction, optional voltage exponent & 2nd-order sw drift, and [-55, 200]°C clamp).
 */
export function evaluateModeBPowerAtPoint(
  result: TempPowerRomModeBResult,
  op: { iPhA: number; duty: number; fswHz: number; vBusV: number; tjHighC: number; tjLowC: number }
): import('./tempPowerRomTypes').ModeBPowerEvalResult {
  const dtH = Math.max(-55, Math.min(200, op.tjHighC)) - result.tRefC;
  const dtL = Math.max(-55, Math.min(200, op.tjLowC)) - result.tRefC;
  const duty = Math.max(0, Math.min(1, op.duty));
  const fsw = Math.max(0, op.fswHz);
  const vBus = Math.max(0, op.vBusV);
  const iAbs = Math.sqrt(op.iPhA * op.iPhA + 1e-6);

  const sigP = 0.5 * (1 + Math.tanh(op.iPhA / result.iEpsA));
  const sigN = 1 - sigP;

  const rdsH = result.rdsOn25Ohm * Math.max(0.1, 1 + result.c1Cond * dtH + result.c2Cond * dtH * dtH);
  const rdsL = result.rdsOn25Ohm * Math.max(0.1, 1 + result.c1Cond * dtL + result.c2Cond * dtL * dtL);
  const vsdH = Math.max(0.2, result.vsd25V + result.vsdSlopeVPerC * dtH);
  const vsdL = Math.max(0.2, result.vsd25V + result.vsdSlopeVPerC * dtL);

  // Dead-time fraction per cycle (clamped to [0, 1]); deduct from complementary synchronous rectifier conduction duty
  const dDead = Math.max(0, Math.min(1, 2 * result.tDeadSec * fsw));
  const dCondH = Math.max(0, duty - dDead * sigN);
  const dCondL = Math.max(0, 1 - duty - dDead * sigP);

  const pCondH = op.iPhA * op.iPhA * rdsH * dCondH;
  const pCondL = op.iPhA * op.iPhA * rdsL * dCondL;

  // Dead-time body-diode loss: complementary switch conducts during both dead-time intervals (dDead = 2 * t_dead * f_sw)
  const pDtH = dDead * iAbs * vsdH * sigN;
  const pDtL = dDead * iAbs * vsdL * sigP;

  const vBaseRatio = vBus / Math.max(1e-3, result.vBusRefV);
  const vScale =
    Math.abs(result.betaVbus - 1.0) > 1e-6
      ? Math.pow(Math.max(1e-6, vBaseRatio), result.betaVbus)
      : vBaseRatio;
  const eOnSqBase = Math.max(
    0,
    (result.eOnSansQrr0J + result.eOnSansQrr1JPerA * iAbs + result.eOnSansQrr2JPerA2 * iAbs * iAbs) * vScale
  );
  const eQrrBase = Math.max(
    0,
    (result.eQrrCh0J + result.eQrrCh1JPerA * iAbs + result.eQrrCh2JPerA2 * iAbs * iAbs) * vScale
  );
  const eOffBase = Math.max(
    0,
    (result.eOff0J + result.eOff1JPerA * iAbs + result.eOff2JPerA2 * iAbs * iAbs) * vScale
  );

  // Active switch gets E_on_sans_qrr(Tj_active) + E_qrr_ch(Tj_partner) + E_off(Tj_active) — zero double counting
  const pSwH =
    fsw *
    sigP *
    (eOnSqBase * Math.max(0.1, 1 + result.s1OnPerC * dtH + result.s2OnPerC2 * dtH * dtH) +
      eQrrBase * Math.max(0.1, 1 + result.crossCoupling.kRrSlopePerC * dtL) +
      eOffBase * Math.max(0.1, 1 + result.s1OffPerC * dtH + result.s2OffPerC2 * dtH * dtH));
  const pSwL =
    fsw *
    sigN *
    (eOnSqBase * Math.max(0.1, 1 + result.s1OnPerC * dtL + result.s2OnPerC2 * dtL * dtL) +
      eQrrBase * Math.max(0.1, 1 + result.crossCoupling.kRrSlopePerC * dtH) +
      eOffBase * Math.max(0.1, 1 + result.s1OffPerC * dtL + result.s2OffPerC2 * dtL * dtL));

  return {
    sigP,
    sigN,
    pCondH,
    pCondL,
    pDtH,
    pDtL,
    pSwH,
    pSwL,
    pTotH: Math.max(0, pCondH + pDtH + pSwH),
    pTotL: Math.max(0, pCondL + pDtL + pSwL),
  };
}

/**
 * Generates deterministic 3-temperature synthetic PWM power waveforms (25°C, 85°C, 150°C)
 * with exact known physical coefficients (c1, c2, s1, d1) for Tab 2 Mode A demo & verification.
 */
export function generateModeADemoTempChannels(): {
  channels: WaveformChannel[];
  steps: TempStepWaveform[];
  trueCoeffs: { c1: number; c2: number; s1: number; d1: number };
} {
  const trueCoeffs = { c1: 0.0046, c2: 1.4e-5, s1: 0.0012, d1: -0.0018 };
  const temps = [25, 85, 150];
  const fsw = 20e3; // 20 kHz -> 50 us period
  const period = 1 / fsw;
  const nCycles = 12; // 600 us total
  const ptsPerCycle = 100;
  const totalPts = nCycles * ptsPerCycle + 1;
  const dt = period / ptsPerCycle;

  const t = new Float64Array(totalPts);
  const vgsArr = new Float32Array(totalPts);
  for (let i = 0; i < totalPts; i++) {
    t[i] = i * dt;
    const phase = (i % ptsPerCycle) / ptsPerCycle;
    // Duty modulates gently across cycles (SVPWM-like envelope: 0.35..0.65)
    const cycFrac = (i * dt) / (nCycles * period);
    const duty = 0.5 + 0.18 * Math.sin(2 * Math.PI * cycFrac);
    if (phase < 0.02) {
      vgsArr[i] = 12 * (phase / 0.02);
    } else if (phase < duty - 0.02) {
      vgsArr[i] = 12;
    } else if (phase < duty) {
      vgsArr[i] = 12 * (1 - (phase - (duty - 0.02)) / 0.02);
    } else {
      vgsArr[i] = 0;
    }
  }

  const baseMeta = {
    dataProvenance: 'simulated_switching' as const,
    originalSampleCount: totalPts,
    originalTimeStart: 0,
    originalTimeEnd: t[totalPts - 1],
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
    sampleRate: 1 / dt,
    qualityStatus: 'uniform' as const,
    gapCount: 0,
    gapIndices: [] as number[],
    timebasePolicy: 'adaptive-solver' as const,
  };

  const vgsCh: WaveformChannel = {
    id: 'rom_demo_vgs',
    name: 'Vgs_PWM (Demo)',
    unit: 'V',
    color: '#a78bfa',
    visible: true,
    t,
    v: vgsArr,
    fs: 1 / dt,
    dt,
    isMath: false,
    sourceChannelIds: [],
    metadata: { ...baseMeta },
    vMin: -1,
    vMax: 14,
  };

  const colors = ['#22d3ee', '#fb923c', '#f472b6'];
  const channels: WaveformChannel[] = [vgsCh];
  const steps: TempStepWaveform[] = [];

  temps.forEach((tjC, idx) => {
    const dT = tjC - 25;
    const kCond = 1 + trueCoeffs.c1 * dT + trueCoeffs.c2 * dT * dT;
    const kSw = 1 + trueCoeffs.s1 * dT;
    const kDt = 1 + trueCoeffs.d1 * dT;

    const pArr = new Float32Array(totalPts);
    for (let i = 0; i < totalPts; i++) {
      const cycFrac = (i * dt) / (nCycles * period);
      const envScale = 0.65 + 0.35 * Math.sin(Math.PI * cycFrac);
      const g = vgsArr[i];
      if (g > 1.2 && g < 10.8) {
        pArr[i] = 95 * envScale * kSw;
      } else if (g >= 6.0) {
        pArr[i] = 16 * envScale * kCond;
      } else {
        const phase = (i % ptsPerCycle) / ptsPerCycle;
        pArr[i] = phase > 0.92 ? 6.5 * envScale * kDt : 0;
      }
    }

    const pCh: WaveformChannel = {
      id: `rom_demo_p_${tjC}`,
      name: `P_Silicon [Tj=${tjC}]`,
      unit: 'W',
      color: colors[idx % colors.length],
      visible: true,
      t,
      v: pArr,
      fs: 1 / dt,
      dt,
      isMath: false,
      ltspiceStepLabel: `Tj=${tjC}`,
      stepParams: { Tj: tjC },
      sourceChannelIds: [],
      metadata: { ...baseMeta },
      vMin: -5,
      vMax: 140,
    };
    channels.push(pCh);
    steps.push({
      id: pCh.id,
      label: `Tj=${tjC}°C`,
      tjC,
      powerSource: 'silicon_direct',
      pSilicon: pCh,
      vgs: vgsCh,
      stepParams: { Tj: tjC },
    });
  });

  return { channels, steps, trueCoeffs };
}

/**
 * Generates a realistic multi-current x multi-temperature DPT LUT dataset for Mode B testing/demo.
 */
export function generateModeBDemoDptMatrix(): DptOperatingPoint[] {
  const vBusList = [48];
  const iList = [20, 40, 60];
  const tjList = [25, 85, 150];
  const pts: DptOperatingPoint[] = [];
  let idx = 0;
  for (const vBusV of vBusList) {
    for (const iLoadA of iList) {
      for (const tjC of tjList) {
        const dT = tjC - 25;
        const eOn25 = 4.5 + 0.72 * iLoadA + 0.004 * iLoadA * iLoadA;
        const eOff25 = 2.8 + 0.48 * iLoadA + 0.002 * iLoadA * iLoadA;
        const eOnUj = eOn25 * (1 + 0.0022 * dT);
        const eOffUj = eOff25 * (1 + 0.0014 * dT);
        const qRrNc = (18 + 0.9 * iLoadA) * (1 + 0.0035 * dT);
        pts.push({
          id: `rom_b_demo_${idx++}`,
          vBusV,
          iLoadA,
          tjC,
          rgOhm: 4.7,
          rgOnOhm: 4.7,
          rgOffOhm: 4.7,
          eOnUj: Number(eOnUj.toFixed(2)),
          eOffUj: Number(eOffUj.toFixed(2)),
          qRrNc: Number(qRrNc.toFixed(1)),
          eOnSansQrrUj: Number((eOnUj * 0.82).toFixed(2)),
        });
      }
    }
  }
  return pts;
}
