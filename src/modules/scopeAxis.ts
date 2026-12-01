import type { ScopeAxisMode } from '../types/models';
import { parsePhysicalUnit } from './timeSync';

const PREFIXES = ['f', 'p', 'n', 'µ', 'm', '', 'k', 'M', 'G', 'T'];
const PREFIXED_DOMAINS = new Set(['time', 'voltage', 'current', 'power', 'resistance', 'frequency', 'energy', 'torque']);

export interface ScopeAxis {
  ticks: { fraction: number; label: string }[];
  step: number;
  fractionStep: number;
  stepText: string;
  unit: string;
  offset: number | null;
  offsetText: string;
}

export interface ScopeAxisAnchor {
  step: number;
  offset: number;
}

function axisUnit(rawUnit: string, magnitude: number) {
  const physical = parsePhysicalUnit(rawUnit);
  const baseUnit = physical?.baseUnit ?? rawUnit;
  const factor = physical?.scale ?? 1;
  if (!physical || !PREFIXED_DOMAINS.has(physical.domain) || !(magnitude > 0)) {
    return { factor, unit: baseUnit };
  }
  const maxPower = physical.domain === 'time' ? 0 : 12;
  const power = Math.max(-15, Math.min(maxPower, 3 * Math.floor((Math.log10(magnitude * factor) + 1e-12) / 3)));
  return { factor: factor / 10 ** power, unit: `${PREFIXES[power / 3 + 5]}${baseUnit}` };
}

function fractionDigits(resolution: number): number {
  return resolution > 0 ? Math.max(0, Math.ceil(-Math.log10(resolution) - 1e-9)) : 0;
}

function formatNumber(value: number, digits: number, trim = false): string {
  if (Math.abs(value) >= 1e21 || digits > 20) return value.toExponential(16);
  const fixed = value.toFixed(digits);
  if (Number(fixed) === 0) return trim ? '0' : (0).toFixed(digits);
  return trim && fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

/** Formats an absolute reading with enough digits for the current resolution. */
export function formatScopeCoordinate(value: number, rawUnit: string, resolution: number, minDigits = 0): string {
  if (!Number.isFinite(value)) return '--';
  const { factor, unit } = axisUnit(rawUnit, Math.abs(value || resolution));
  const digits = Math.max(minDigits, fractionDigits(resolution * factor));
  return `${formatNumber(value * factor, digits, minDigits === 0)} ${unit}`.trim();
}

/** Selects a 1-2-5 main interval above floating-point granularity at the visible magnitude. */
export function scopeAxisStep(min: number, max: number, targetDivisions: number): number {
  const precisionFloor = Math.max(Math.abs(min), Math.abs(max)) * Number.EPSILON * 2;
  const target = Math.max((max - min) / Math.max(1, targetDivisions), precisionFloor);
  if (!(target > 0) || !Number.isFinite(target)) return 1;
  const decade = 10 ** Math.max(-323, Math.floor(Math.log10(target)));
  const mantissa = target / decade;
  const nearest = mantissa < Math.SQRT2 ? 1 : mantissa < Math.sqrt(10) ? 2 : mantissa < Math.sqrt(50) ? 5 : 10;
  const multiplier = nearest * decade >= precisionFloor ? nearest : nearest === 1 ? 2 : nearest === 2 ? 5 : 10;
  return Number((multiplier * decade).toPrecision(6));
}

/** Creates a display grid without moving the viewport or rescaling its data. */
export function buildScopeAxis(
  min: number,
  max: number,
  rawUnit: string,
  targetDivisions: number,
  mode: ScopeAxisMode = 'auto',
  previous?: ScopeAxisAnchor,
): ScopeAxis {
  const span = max - min;
  const center = min + span / 2;
  const step = scopeAxisStep(min, max, targetDivisions);
  const { factor, unit } = axisUnit(rawUnit, step);
  const digits = fractionDigits(step * factor);
  const stepText = `${formatNumber(step * factor, digits, true)} ${unit}`.trim();
  const relative = mode === 'relative' || (mode === 'auto' && Math.abs(center) >= 2 * span);
  const quantum = step * 5;
  const offset = relative
    ? previous?.step === step && Math.abs(center - previous.offset) <= quantum * 1.5
      ? previous.offset
      : Math.round(center / quantum) * quantum
    : null;
  // Number ticks from a nearby rounded origin so epoch-scale timestamps never require adding huge tick indices.
  const origin = offset ?? Math.round(center / quantum) * quantum;
  const offsetText = offset === null ? '' : formatScopeCoordinate(offset, rawUnit, step / 100);
  const ticks: ScopeAxis['ticks'] = [];
  if (span > 0 && Number.isFinite(origin)) {
    // Subtracting a nearby origin can leave an aligned edge just below or above its tick.
    const edgeError = Math.max(Math.abs(min), Math.abs(max), Math.abs(origin)) * Number.EPSILON;
    const tickTolerance = Math.max(1e-8, Math.min(0.25, edgeError / step));
    const first = Math.ceil((min - origin) / step - tickTolerance);
    const last = Math.floor((max - origin) / step + tickTolerance);
    for (let index = first; index <= last; index++) {
      const local = index * step;
      const fraction = ((origin - min) + local) / span;
      const label = formatNumber((relative ? local : origin + local) * factor, digits);
      ticks.push({ fraction: Math.max(0, Math.min(1, fraction)), label });
    }
  }
  return { ticks, step, fractionStep: span > 0 ? step / span : 0, stepText, unit, offset, offsetText };
}
