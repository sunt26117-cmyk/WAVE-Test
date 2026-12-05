/**
 * Waveform Viewer Pro - LTspice (.raw & Exported .txt) Parser
 * Supports:
 * - LTspice IV / XVII / 24 Binary .raw (UTF-16LE or ASCII header + IEEE-754 float64 time & float32/float64 variables)
 * - LTspice ASCII .raw ("Values:" section)
 * - Complex AC .raw (extracts magnitude)
 * - Stepped (.step) multi-run .raw and .txt exports ("Step Information: ... (Run: k/N)")
 */

import { WaveformChannel } from '../types/models';
import { analyzeSamplingQuality } from '../modules/qualityCheck';
import { resampleUniform } from '../modules/resampler';

export interface LtspiceParseResult {
  channels: Record<string, WaveformChannel>;
  drawOrder: string[];
  plotName: string;
  title: string;
  stepCount: number;
  stepParamsList?: Array<Record<string, number>>;
  /** Total simulation runs detected in the file. */
  totalRunCount?: number;
  /** Number of runs that had at least one channel loaded (not truncated). */
  loadedRunCount?: number;
  /** Number of channels skipped due to maxChannelsPerFile cap. */
  truncatedChannelCount?: number;
  /** Effective max channels cap applied during parse. */
  maxChannelsLimit?: number;
}

export interface LtspiceParseOptions {
  /** Override maximum channels loaded per file (default 24 single-run, up to 256 for multi-.step). */
  maxChannelsPerFile?: number;
  /** Optional companion LTspice `.log` file text for verified run-to-step parameter matching. */
  logText?: string;
}

export interface LtspiceLogStepRun {
  runIndex: number;
  stepLabel: string;
  stepParams: Record<string, number>;
}

const SPICE_SI_SUFFIX: Record<string, number> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  µ: 1e-6,
  μ: 1e-6,
  m: 1e-3,
  k: 1e3,
  meg: 1e6,
  g: 1e9,
  t: 1e12,
};

/**
 * Parses numeric `.step` parameter key-value pairs from LTspice Step Information,
 * `.log` `.step` lines, or channel labels (e.g. "TjH=125 TjL=25 Id=40", "temp=85C").
 * Never infers temperatures or parameters from bare Run numbers.
 */
export function parseLtspiceStepParams(stepText: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!stepText) return out;
  const cleaned = stepText.replace(/\(Run:\s*\d+\/\d+\)/gi, ' ');
  const pairRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(meg|[fpnuµμmkgt])?(?:°?c|degc|v|a|w|hz|ohm|Ω)?\b/gi;
  let m: RegExpExecArray | null;
  while ((m = pairRe.exec(cleaned)) !== null) {
    const key = m[1];
    const base = Number.parseFloat(m[2]);
    if (!Number.isFinite(base)) continue;
    const suf = (m[3] || '').toLowerCase();
    const mul = suf ? SPICE_SI_SUFFIX[suf] ?? 1 : 1;
    out[key] = base * mul;
  }
  return out;
}

/**
 * Parses `.step ...` run entries from a companion LTspice `.log` file.
 * Example lines:
 *   .step tjh=25 tjl=150
 *   .step temp=125
 */
export function parseLtspiceLogStepRuns(logText: string | undefined): LtspiceLogStepRun[] {
  if (!logText) return [];
  const runs: LtspiceLogStepRun[] = [];
  const lines = logText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!/^\.step\s+/i.test(line)) continue;
    const body = line.replace(/^\.step\s+/i, '').trim();
    const params = parseLtspiceStepParams(body);
    if (Object.keys(params).length === 0) continue;
    runs.push({
      runIndex: runs.length,
      stepLabel: body,
      stepParams: params,
    });
  }
  return runs;
}

/**
 * Applies verified `.step` parameters from a companion LTspice `.log` file onto a parsed `.raw` result.
 * Strictly requires exact run count alignment (`logRuns.length === result.stepCount`);
 * refuses to guess or assign parameters from Run numbers if counts disagree.
 */
export function applyLtspiceLogStepParams(
  result: LtspiceParseResult,
  logText: string
): { matched: boolean; matchedRuns: number; logStepCount: number; rawStepCount: number; reason?: string } {
  const logRuns = parseLtspiceLogStepRuns(logText);
  const rawStepCount = result.totalRunCount ?? result.stepCount;
  if (logRuns.length === 0) {
    return {
      matched: false,
      matchedRuns: 0,
      logStepCount: 0,
      rawStepCount,
      reason: '未在 .log 中解析到有效的 .step 参数行，未写入温度映射。',
    };
  }
  if (logRuns.length !== rawStepCount) {
    return {
      matched: false,
      matchedRuns: 0,
      logStepCount: logRuns.length,
      rawStepCount,
      reason: `.log 步进数 (${logRuns.length}) 与 .raw Run 数 (${rawStepCount}) 不一致，拒绝按 Run 编号猜测。`,
    };
  }

  for (const chId of result.drawOrder) {
    const ch = result.channels[chId];
    if (!ch) continue;
    const m = /^lt_r(\d+)_v\d+$/i.exec(chId);
    if (!m) continue;
    const rIdx = Number.parseInt(m[1], 10);
    const logRun = logRuns[rIdx];
    if (!logRun) continue;
    ch.ltspiceStepLabel = logRun.stepLabel;
    ch.stepParams = { ...logRun.stepParams };
    // Replace generic [Run k] suffix in channel name with verified step label
    if (/\s*\[Run\s+\d+\]\s*$/i.test(ch.name)) {
      ch.name = ch.name.replace(/\s*\[Run\s+\d+\]\s*$/i, ` [${logRun.stepLabel}]`);
    }
  }
  result.stepParamsList = logRuns.map((r) => ({ ...r.stepParams }));
  return {
    matched: true,
    matchedRuns: logRuns.length,
    logStepCount: logRuns.length,
    rawStepCount,
  };
}

const SPICE_NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const SPICE_UNIT_ONLY_RE = /^(?:[µμunmkM]?[VAW]|°C|degC|Hz|kHz|MHz|Ω|Ohm|rpm|%|pct|percent)$/i;
const SPICE_VOLTAGE_CALL_RE = /^v\(([^()]+)\)$/i;
const SPICE_CURRENT_CALL_RE = /^(?:ix|i[dgsbce]?)\(([^()]+)\)$/i;
const SPICE_POWER_CALL_RE = /^p\(([^()]+)\)$/i;

function stripOuterParens(raw: string): string {
  let s = raw.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') {
        depth--;
        if (depth === 0 && i < s.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (!wrapsWhole) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevelAddSub(expr: string): string[] {
  const terms: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth--;
      continue;
    }
    if (depth === 0 && (ch === '+' || ch === '-')) {
      const prev = expr.slice(start, i).trim();
      // Ignore leading unary +/- and scientific notation exponent (e.g. 1e-3)
      if (prev.length === 0) continue;
      if (/[eE]$/.test(prev) && /\d[eE]$/.test(prev)) continue;
      if (/[*/]$/.test(prev)) continue;
      terms.push(prev);
      start = i + 1;
    }
  }
  const tail = expr.slice(start).trim();
  if (tail.length > 0) terms.push(tail);
  return terms;
}

function splitTopLevelMul(term: string): string[] {
  const factors: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < term.length; i++) {
    const ch = term[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && ch === '*') {
      factors.push(term.slice(start, i).trim());
      start = i + 1;
    }
  }
  factors.push(term.slice(start).trim());
  return factors.filter((f) => f.length > 0);
}

type SpiceExprDim = 'V' | 'A' | 'W' | 'num';

function classifySpiceSubExpr(raw: string, depth = 0): SpiceExprDim | null {
  if (depth > 8) return null;
  let s = stripOuterParens(raw);
  if (!s) return null;

  // Strip leading unary sign(s)
  while (s.startsWith('+') || s.startsWith('-')) {
    s = stripOuterParens(s.slice(1));
    if (!s) return null;
  }

  if (SPICE_NUMERIC_RE.test(s)) return 'num';

  // Additive expression: all terms must share the same physical dimension (V, A, or W)
  const addTerms = splitTopLevelAddSub(s);
  if (addTerms.length > 1) {
    let commonDim: SpiceExprDim | null = null;
    for (const t of addTerms) {
      const d = classifySpiceSubExpr(t, depth + 1);
      if (!d || d === 'num') return null;
      if (commonDim === null) commonDim = d;
      else if (commonDim !== d) return null;
    }
    return commonDim;
  }

  // Multiplicative expression: V * I (or V * Ix, etc.) with optional scalar factors => W
  const mulFactors = splitTopLevelMul(s);
  if (mulFactors.length > 1) {
    let vCount = 0;
    let aCount = 0;
    let wCount = 0;
    for (const f of mulFactors) {
      const d = classifySpiceSubExpr(f, depth + 1);
      if (!d) return null;
      if (d === 'V') vCount++;
      else if (d === 'A') aCount++;
      else if (d === 'W') wCount++;
    }
    if (vCount === 1 && aCount === 1 && wCount === 0) return 'W';
    if (wCount === 1 && vCount === 0 && aCount === 0) return 'W';
    if (vCount === 1 && aCount === 0 && wCount === 0) return 'V';
    if (aCount === 1 && vCount === 0 && wCount === 0) return 'A';
    return null;
  }

  // Atomic SPICE trace function calls
  const vMatch = SPICE_VOLTAGE_CALL_RE.exec(s);
  if (vMatch) {
    const inner = vMatch[1].trim();
    if (depth === 0 && SPICE_UNIT_ONLY_RE.test(inner)) return null;
    return 'V';
  }
  const iMatch = SPICE_CURRENT_CALL_RE.exec(s);
  if (iMatch) {
    const inner = iMatch[1].trim();
    if (depth === 0 && SPICE_UNIT_ONLY_RE.test(inner)) return null;
    return 'A';
  }
  const pMatch = SPICE_POWER_CALL_RE.exec(s);
  if (pMatch) {
    const inner = pMatch[1].trim();
    if (depth === 0 && SPICE_UNIT_ONLY_RE.test(inner)) return null;
    return 'W';
  }
  return null;
}

/**
 * Infers physical unit ('W' | 'A' | 'V') for SPICE / LTspice trace expressions such as:
 *   V(N001)*Ix(U1:D)+V(N002)*Ix(U1:G)+V(N003)*Ix(U1:S)  -> 'W'
 *   (V(d)-V(s))*I(R1)                                    -> 'W'
 *   Ix(U1:D) + Ix(U2:D)                                  -> 'A'
 *   V(n1) - V(n2)                                        -> 'V'
 */
export function inferSpiceExpressionUnit(expr: string): 'W' | 'A' | 'V' | null {
  const trimmed = (expr || '').trim();
  if (!trimmed || !trimmed.includes('(')) return null;
  const dim = classifySpiceSubExpr(trimmed, 0);
  if (dim === 'W' || dim === 'A' || dim === 'V') return dim;
  return null;
}

function inferLtspiceUnit(varName: string, varType: string): string {
  const t = (varType || '').toLowerCase();
  const n = (varName || '').toLowerCase();
  if (t.includes('power')) return 'W';
  if (t.includes('frequency') || n === 'frequency' || n === 'freq') return 'Hz';
  if (t.includes('time') || n === 'time') return 's';
  if (t.includes('temp')) return '°C';
  const exprUnit = inferSpiceExpressionUnit(varName);
  if (exprUnit) return exprUnit;
  if (t.includes('current') || n.startsWith('i(') || n.startsWith('ix(') || n.startsWith('i_')) return 'A';
  if (t.includes('voltage') || n.startsWith('v(') || n.startsWith('v_')) return 'V';
  if (n.startsWith('p(')) return 'W';
  return 'V';
}

/**
 * Locates the byte offset where "Binary:" or "Values:" ends (newline after marker)
 * and decodes the header cleanly whether encoded as UTF-16LE (LTspice XVII/24) or UTF-8/ASCII.
 */
function extractRawHeaderAndBody(buf: ArrayBuffer): {
  headerText: string;
  mode: 'binary' | 'values';
  bodyByteOffset: number;
  isUtf16Le: boolean;
} {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 16) {
    throw new Error('File is too small to be a valid LTspice .raw file.');
  }

  // Detect UTF-16LE: BOM FF FE, or ASCII "Title:" interleaved with 0x00 bytes
  const hasBom16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  const looksInterleaved16 = bytes.length > 10 && bytes[1] === 0x00 && bytes[3] === 0x00 && bytes[5] === 0x00;
  const isUtf16Le = hasBom16 || looksInterleaved16;

  if (isUtf16Le) {
    const startByte = hasBom16 ? 2 : 0;
    const scanMax = Math.min(bytes.length, 256 * 1024);
    const dec = new TextDecoder('utf-16le');
    const chunk = dec.decode(bytes.subarray(startByte, scanMax));
    const binMatch = /(?:^|\r?\n)Binary:\r?\n/i.exec(chunk);
    const valMatch = /(?:^|\r?\n)Values:\r?\n/i.exec(chunk);
    const match = binMatch && (!valMatch || binMatch.index < valMatch.index) ? binMatch : valMatch;
    if (!match) {
      throw new Error('Invalid LTspice .raw header: missing Binary: or Values: marker.');
    }
    const mode: 'binary' | 'values' = match === binMatch ? 'binary' : 'values';
    const headerCharEnd = match.index + match[0].length;
    const headerText = chunk.slice(0, headerCharEnd);
    const bodyByteOffset = startByte + headerCharEnd * 2;
    return { headerText, mode, bodyByteOffset, isUtf16Le: true };
  }

  // UTF-8 / ASCII header
  const scanMax = Math.min(bytes.length, 256 * 1024);
  const dec = new TextDecoder('utf-8');
  const chunk = dec.decode(bytes.subarray(0, scanMax));
  const binMatch = /(?:^|\r?\n)Binary:\r?\n/i.exec(chunk);
  const valMatch = /(?:^|\r?\n)Values:\r?\n/i.exec(chunk);
  const match = binMatch && (!valMatch || binMatch.index < valMatch.index) ? binMatch : valMatch;
  if (!match) {
    throw new Error('Invalid LTspice .raw header: missing Binary: or Values: marker.');
  }
  const mode: 'binary' | 'values' = match === binMatch ? 'binary' : 'values';
  const headerCharEnd = match.index + match[0].length;
  const headerText = chunk.slice(0, headerCharEnd);
  const bodyByteOffset = new TextEncoder().encode(headerText).length;
  return { headerText, mode, bodyByteOffset, isUtf16Le: false };
}

interface RawVariableDef {
  index: number;
  name: string;
  type: string;
}

function parseRawHeader(headerText: string): {
  title: string;
  plotName: string;
  flags: string[];
  numVars: number;
  numPoints: number;
  variables: RawVariableDef[];
} {
  const lines = headerText.split(/\r?\n/);
  let title = 'LTspice Simulation';
  let plotName = 'Transient Analysis';
  let flags: string[] = [];
  let numVars = 0;
  let numPoints = 0;
  const variables: RawVariableDef[] = [];
  let inVars = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(Binary|Values):$/i.test(line)) {
      inVars = false;
      break;
    }
    if (inVars) {
      const parts = line.split(/\s+/);
      if (parts.length >= 2) {
        const idx = parseInt(parts[0], 10);
        const name = parts[1];
        const type = parts.slice(2).join(' ') || 'voltage';
        if (!isNaN(idx)) {
          variables.push({ index: idx, name, type });
        }
      }
      continue;
    }

    if (line.startsWith('Title:')) title = line.slice(6).trim();
    else if (line.startsWith('Plotname:')) plotName = line.slice(9).trim();
    else if (line.startsWith('Flags:')) flags = line.slice(6).trim().toLowerCase().split(/\s+/);
    else if (line.startsWith('No. Variables:')) numVars = parseInt(line.slice(14).trim(), 10) || 0;
    else if (line.startsWith('No. Points:')) numPoints = parseInt(line.slice(11).trim(), 10) || 0;
    else if (line.startsWith('Variables:')) inVars = true;
  }

  if (numVars <= 0 || variables.length === 0) {
    throw new Error('LTspice .raw header contains no variables.');
  }
  return { title, plotName, flags, numVars, numPoints, variables };
}

function buildChannelsFromRuns(
  runs: Array<{ stepLabel?: string; stepParams?: Record<string, number>; t: number[]; vars: number[][] }>,
  varDefs: RawVariableDef[],
  colors: string[],
  maxChannelsPerFile?: number
): {
  channels: Record<string, WaveformChannel>;
  drawOrder: string[];
  loadedRunCount: number;
  truncatedChannelCount: number;
  maxChannelsLimit: number;
} {
  const channels: Record<string, WaveformChannel> = {};
  const drawOrder: string[] = [];
  let createdCount = 0;
  let truncatedChannelCount = 0;
  const loadedRunIndices = new Set<number>();
  const multiStep = runs.length > 1;
  const effectiveMax =
    maxChannelsPerFile !== undefined && Number.isFinite(maxChannelsPerFile) && maxChannelsPerFile > 0
      ? Math.floor(maxChannelsPerFile)
      : multiStep
      ? Math.max(24, Math.min(256, runs.length * Math.max(1, varDefs.length - 1)))
      : 24;

  for (let r = 0; r < runs.length; r++) {
    const run = runs[r];
    if (run.t.length < 2) continue;

    const rawT = Float64Array.from(run.t);
    const baseQuality = analyzeSamplingQuality(rawT, 0);

    for (let vIdx = 1; vIdx < varDefs.length; vIdx++) {
      if (createdCount >= effectiveMax) {
        truncatedChannelCount++;
        continue;
      }
      const vDef = varDefs[vIdx];
      const rawV = Float32Array.from(run.vars[vIdx]);

      let finalT: Float64Array = rawT;
      let finalV: Float32Array = rawV;
      let fs = baseQuality.sampleRate;
      let dt = baseQuality.nominalDt;
      let chMeta = {
        ...baseQuality,
        timebasePolicy: 'adaptive-solver' as const,
      };

      // SPICE solvers use adaptive time steps; keep rawT/rawV for exact analytical Measure/Math
      // while building a uniform grid on t/v for display/FFT.
      if (!baseQuality.isUniformSampling || baseQuality.qualityStatus !== 'uniform') {
        const res = resampleUniform(rawT, rawV, { allowGapInterpolation: true });
        finalT = res.t;
        finalV = res.v;
        fs = res.fs;
        dt = res.dt;
        chMeta = {
          ...baseQuality,
          isUniformSampling: true,
          qualityStatus: 'uniform',
          sampleRate: fs,
          nominalDt: dt,
          medianDt: dt,
          meanDt: dt,
          minDt: dt,
          maxDt: dt,
          jitterRms: 0,
          jitterMax: 0,
          gapCount: 0,
          gapIndices: [],
          rawGapCount: baseQuality.gapCount,
          resampledFromNonUniform: true,
          timebasePolicy: 'adaptive-solver' as const,
        };
      }

      let min = Infinity;
      let max = -Infinity;
      for (let i = 0; i < finalV.length; i++) {
        const val = finalV[i];
        if (isFinite(val)) {
          if (val < min) min = val;
          if (val > max) max = val;
        }
      }
      if (rawV !== finalV) {
        for (let i = 0; i < rawV.length; i++) {
          const val = rawV[i];
          if (isFinite(val)) {
            if (val < min) min = val;
            if (val > max) max = val;
          }
        }
      }
      if (!isFinite(min)) min = -1;
      if (!isFinite(max)) max = 1;
      const margin = (max - min) * 0.1 || 1;

      const stepSuffix = multiStep ? ` [${run.stepLabel || `Run ${r + 1}`}]` : '';
      const chId = `lt_r${r}_v${vIdx}`;
      const color = colors[createdCount % colors.length] || '#22d3ee';

      const parsedStepParams =
        run.stepParams && Object.keys(run.stepParams).length > 0
          ? { ...run.stepParams }
          : parseLtspiceStepParams(run.stepLabel);
      const hasStepParams = Object.keys(parsedStepParams).length > 0;

      channels[chId] = {
        id: chId,
        name: `${vDef.name}${stepSuffix}`,
        unit: inferLtspiceUnit(vDef.name, vDef.type),
        color,
        visible: r === 0 || createdCount < 8,
        t: finalT,
        v: finalV,
        fs,
        dt,
        isMath: false,
        channelKind: 'raw',
        ltspiceRunIndex: multiStep ? r : undefined,
        ltspiceStepLabel: multiStep ? run.stepLabel || `Run ${r + 1}` : undefined,
        stepParams: hasStepParams ? parsedStepParams : undefined,
        sourceChannelIds: [],
        metadata: chMeta,
        rawT,
        rawV,
        vMin: min - margin,
        vMax: max + margin,
      };
      drawOrder.push(chId);
      loadedRunIndices.add(r);
      createdCount++;
    }
  }

  return {
    channels,
    drawOrder,
    loadedRunCount: loadedRunIndices.size,
    truncatedChannelCount,
    maxChannelsLimit: effectiveMax,
  };
}

/**
 * Parses an LTspice Binary or ASCII `.raw` buffer into WaveformChannels.
 */
export function parseLtspiceRawBuffer(
  buf: ArrayBuffer,
  colors: string[],
  options?: LtspiceParseOptions
): LtspiceParseResult {
  const { headerText, mode, bodyByteOffset, isUtf16Le } = extractRawHeaderAndBody(buf);
  const header = parseRawHeader(headerText);
  const isComplex = header.flags.includes('complex');
  const isDouble = header.flags.includes('double');

  const runs: Array<{ stepLabel?: string; stepParams?: Record<string, number>; t: number[]; vars: number[][] }> = [];
  const headerParams = parseLtspiceStepParams(`${header.title} ${header.plotName}`);
  let currentRun: { stepLabel?: string; stepParams?: Record<string, number>; t: number[]; vars: number[][] } = {
    stepLabel: 'Run 1',
    stepParams: Object.keys(headerParams).length > 0 ? { ...headerParams } : undefined,
    t: [],
    vars: Array.from({ length: header.numVars }, () => []),
  };

  if (mode === 'binary') {
    const view = new DataView(buf);
    const var0Size = isComplex ? 16 : 8;
    const otherSize = isComplex ? 16 : isDouble ? 8 : 4;
    const pointBytes = var0Size + (header.numVars - 1) * otherSize;
    const availPoints = Math.floor((buf.byteLength - bodyByteOffset) / pointBytes);
    const totalPoints = header.numPoints > 0 ? Math.min(header.numPoints, availPoints) : availPoints;

    if (totalPoints < 2) {
      throw new Error('LTspice .raw contains fewer than 2 data points.');
    }

    let offset = bodyByteOffset;
    let prevT = -Infinity;

    for (let p = 0; p < totalPoints; p++) {
      // LTspice stores trapezoidal integration time with alternating sign; abs() recovers monotonic time
      const rawTVal = isComplex
        ? Math.hypot(view.getFloat64(offset, true), view.getFloat64(offset + 8, true))
        : Math.abs(view.getFloat64(offset, true));
      offset += var0Size;

      // Detect stepped simulation boundary when time resets backwards significantly
      if (currentRun.t.length > 2 && rawTVal < prevT * 0.5 && rawTVal <= currentRun.t[0] + Math.abs(prevT) * 0.05) {
        runs.push(currentRun);
        currentRun = {
          stepLabel: `Run ${runs.length + 1}`,
          t: [],
          vars: Array.from({ length: header.numVars }, () => []),
        };
      }
      prevT = rawTVal;
      currentRun.t.push(rawTVal);
      currentRun.vars[0].push(rawTVal);

      for (let v = 1; v < header.numVars; v++) {
        let val = 0;
        if (isComplex) {
          const re = view.getFloat64(offset, true);
          const im = view.getFloat64(offset + 8, true);
          val = Math.hypot(re, im);
        } else if (isDouble) {
          val = view.getFloat64(offset, true);
        } else {
          val = view.getFloat32(offset, true);
        }
        offset += otherSize;
        currentRun.vars[v].push(isFinite(val) ? val : NaN);
      }
    }
    if (currentRun.t.length > 0) runs.push(currentRun);
  } else {
    // ASCII Values: section
    const bodyBytes = new Uint8Array(buf, bodyByteOffset);
    const bodyText = new TextDecoder(isUtf16Le ? 'utf-16le' : 'utf-8').decode(bodyBytes);
    const tokens = bodyText.trim().split(/\s+/);
    let cursor = 0;
    let prevT = -Infinity;

    while (cursor < tokens.length) {
      // Format per point: "<pointIdx> <tVal> <v1> <v2> ..."
      cursor++; // skip point index token
      if (cursor >= tokens.length) break;

      const tTok = tokens[cursor++];
      const rawTVal = isComplex
        ? Math.hypot(parseFloat(tTok.split(',')[0]), parseFloat(tTok.split(',')[1] || '0'))
        : Math.abs(parseFloat(tTok));

      if (!isFinite(rawTVal)) break;

      if (currentRun.t.length > 2 && rawTVal < prevT * 0.5 && rawTVal <= currentRun.t[0] + Math.abs(prevT) * 0.05) {
        runs.push(currentRun);
        currentRun = {
          stepLabel: `Run ${runs.length + 1}`,
          t: [],
          vars: Array.from({ length: header.numVars }, () => []),
        };
      }
      prevT = rawTVal;
      currentRun.t.push(rawTVal);
      currentRun.vars[0].push(rawTVal);

      for (let v = 1; v < header.numVars; v++) {
        const tok = tokens[cursor++] || '0';
        let val = 0;
        if (isComplex && tok.includes(',')) {
          const [re, im] = tok.split(',').map(Number);
          val = Math.hypot(re, im);
        } else {
          val = parseFloat(tok);
        }
        currentRun.vars[v].push(isFinite(val) ? val : NaN);
      }
    }
    if (currentRun.t.length > 0) runs.push(currentRun);
  }

  const built = buildChannelsFromRuns(runs, header.variables, colors, options?.maxChannelsPerFile);
  if (built.drawOrder.length === 0) {
    throw new Error('No plottable signal variables found in LTspice .raw file.');
  }

  const parsedResult: LtspiceParseResult = {
    channels: built.channels,
    drawOrder: built.drawOrder,
    plotName: header.plotName,
    title: header.title,
    stepCount: runs.length,
    stepParamsList: runs.map((r) => ({ ...(r.stepParams || parseLtspiceStepParams(r.stepLabel)) })),
    totalRunCount: runs.length,
    loadedRunCount: built.loadedRunCount,
    truncatedChannelCount: built.truncatedChannelCount,
    maxChannelsLimit: built.maxChannelsLimit,
  };

  if (options?.logText) {
    applyLtspiceLogStepParams(parsedResult, options.logText);
  }

  return parsedResult;
}

/**
 * Checks whether a text file is an LTspice "Export data as text" file (especially stepped runs).
 */
export function isLtspiceExportText(text: string): boolean {
  const head = text.slice(0, 4096);
  const hasStepInfo = /Step Information:/i.test(text);
  const firstLine = head.split(/\r?\n/).find((l) => l.trim().length > 0) || '';
  const looksLikeLtspiceHeader =
    /^time\t/i.test(firstLine) && /\b(?:V|Ix|I[dgsbce]?|P)\([^)]+\)/i.test(firstLine);
  return hasStepInfo || looksLikeLtspiceHeader;
}

/**
 * Checks whether a text file is a multi-run stepped LTspice export ("Step Information:").
 * Single-run 2-column tab/space text exports are routed to the interactive import wizard.
 */
export function isLtspiceSteppedExportText(text: string): boolean {
  return /Step Information:/i.test(text);
}

/**
 * Parses LTspice exported `.txt` (including multi-run "Step Information: ... (Run: 1/3)" blocks).
 */
export function parseLtspiceText(
  text: string,
  colors: string[],
  options?: LtspiceParseOptions
): LtspiceParseResult {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);

  let headerCols: string[] = [];
  let startLine = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    headerCols = trimmed.split(/\t+/).map((s) => s.trim());
    startLine = i + 1;
    break;
  }

  if (headerCols.length < 2) {
    throw new Error('Invalid LTspice text export header.');
  }

  const varDefs: RawVariableDef[] = headerCols.map((name, idx) => {
    if (idx === 0) return { index: idx, name, type: 'time' };
    const inferred = inferSpiceExpressionUnit(name);
    const type =
      inferred === 'W'
        ? 'power'
        : inferred === 'A'
        ? 'current'
        : inferred === 'V'
        ? 'voltage'
        : /^(?:ix|i[dgsbce]?)\(/i.test(name)
        ? 'current'
        : 'voltage';
    return { index: idx, name, type };
  });

  const runs: Array<{ stepLabel?: string; stepParams?: Record<string, number>; t: number[]; vars: number[][] }> = [];
  let currentRun: { stepLabel?: string; stepParams?: Record<string, number>; t: number[]; vars: number[][] } = {
    stepLabel: 'Run 1',
    t: [],
    vars: Array.from({ length: headerCols.length }, () => []),
  };

  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith('Step Information:')) {
      if (currentRun.t.length > 0) {
        runs.push(currentRun);
      }
      const stepDesc = line.replace('Step Information:', '').replace(/\(Run:\s*\d+\/\d+\)/i, '').trim();
      const stepParams = parseLtspiceStepParams(stepDesc);
      currentRun = {
        stepLabel: stepDesc || `Run ${runs.length + 1}`,
        stepParams: Object.keys(stepParams).length > 0 ? stepParams : undefined,
        t: [],
        vars: Array.from({ length: headerCols.length }, () => []),
      };
      continue;
    }

    const cells = line.split(/\t+/);
    if (cells.length < 2) continue;
    const tVal = parseFloat(cells[0]);
    if (!isFinite(tVal)) continue;

    currentRun.t.push(tVal);
    currentRun.vars[0].push(tVal);
    for (let c = 1; c < headerCols.length; c++) {
      const cell = (cells[c] || '').trim();
      let vVal = NaN;
      if (cell.startsWith('(') && cell.includes(',')) {
        // AC export format "( -3.2dB, -45° )" -> parse leading dB or magnitude
        const num = parseFloat(cell.slice(1));
        vVal = isFinite(num) ? num : NaN;
      } else {
        vVal = parseFloat(cell);
      }
      currentRun.vars[c].push(isFinite(vVal) ? vVal : NaN);
    }
  }

  if (currentRun.t.length > 0) {
    runs.push(currentRun);
  }

  const built = buildChannelsFromRuns(runs, varDefs, colors, options?.maxChannelsPerFile);
  if (built.drawOrder.length === 0) {
    throw new Error('No waveform samples found in LTspice text export.');
  }

  return {
    channels: built.channels,
    drawOrder: built.drawOrder,
    plotName: 'LTspice Text Export',
    title: 'LTspice Export',
    stepCount: runs.length,
    stepParamsList: runs.map((r) => ({ ...(r.stepParams || parseLtspiceStepParams(r.stepLabel)) })),
    totalRunCount: runs.length,
    loadedRunCount: built.loadedRunCount,
    truncatedChannelCount: built.truncatedChannelCount,
    maxChannelsLimit: built.maxChannelsLimit,
  };
}
