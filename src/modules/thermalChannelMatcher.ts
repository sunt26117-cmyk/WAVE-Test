/**
 * Waveform Viewer Pro - Strict Physical Unit Filtering & Auto Channel Matching
 * Shared across MOS Thermal Workbench (Tab 1-4), Global Channel Mapping Bar, and Tab 5 DPT.
 */

import type { WaveformChannel } from '../types/models';

export type PhysicalUnitKind = 'temperature' | 'power' | 'voltage' | 'current' | 'duty';

export type ThermalChannelRole =
  | 'temp'
  | 'power'
  | 'vds'
  | 'vgs'
  | 'vbus'
  | 'ids'
  | 'ia'
  | 'ib'
  | 'ic'
  | 'duty_a'
  | 'duty_b'
  | 'duty_c';

export const ROLE_REQUIRED_UNIT: Record<ThermalChannelRole, PhysicalUnitKind> = {
  temp: 'temperature',
  power: 'power',
  vds: 'voltage',
  vgs: 'voltage',
  vbus: 'voltage',
  ids: 'current',
  ia: 'current',
  ib: 'current',
  ic: 'current',
  duty_a: 'duty',
  duty_b: 'duty',
  duty_c: 'duty',
};

export const UNIT_KIND_LABEL_ZH: Record<PhysicalUnitKind, string> = {
  temperature: '温度 (℃ / °C)',
  power: '功率 (W / mW / kW)',
  voltage: '电压 (V / mV / kV)',
  current: '电流 (A / mA / kA)',
  duty: '占空比 / PWM',
};

/**
 * Classifies a channel's declared physical unit string strictly.
 * Never guesses from channel name when checking unit eligibility.
 */
export function classifyPhysicalUnit(unitRaw: string | undefined | null): PhysicalUnitKind | null {
  const u = (unitRaw ?? '').trim();
  if (!u) return null;
  if (/^(?:°\s*c|℃|deg\s*c|celsius)$/i.test(u)) return 'temperature';
  if (/^(?:[pnumµμkMG]?W|watt|watts)$/i.test(u)) return 'power';
  if (/^(?:[pnumµμkMG]?V|volt|volts)$/i.test(u)) return 'voltage';
  if (/^(?:[pnumµμkMG]?A|amp|amps|ampere|amperes)$/i.test(u)) return 'current';
  if (/^(?:%|pct|percent|ratio|pu|1|duty)$/i.test(u)) return 'duty';
  return null;
}

/**
 * Strict physical-unit eligibility check for dropdown filtering & validation.
 * - temperature: strictly ℃ / °C
 * - power: strictly W (mW, µW, kW, MW, etc.)
 * - voltage: strictly V (mV, µV, kV, etc.)
 * - current: strictly A (mA, µA, kA, etc.)
 * - duty: unitless / % / ratio / voltage logic PWM
 */
export function isChannelUnitCompatible(ch: WaveformChannel | undefined | null, required: PhysicalUnitKind): boolean {
  if (!ch) return false;
  const kind = classifyPhysicalUnit(ch.unit);
  if (required === 'duty') {
    const raw = (ch.unit ?? '').trim();
    return raw === '' || kind === 'duty' || kind === 'voltage';
  }
  return kind === required;
}

export function filterChannelsByPhysicalUnit(
  channels: WaveformChannel[],
  required: PhysicalUnitKind
): WaveformChannel[] {
  return channels.filter((ch) => isChannelUnitCompatible(ch, required));
}

function isVdsName(name: string): boolean {
  return /v\s*\(\s*d(?:rain)?\s*[,_\-\s]\s*s(?:ource)?\s*\)|\bv_?ds\b|vds/i.test(name);
}

function isVgsName(name: string): boolean {
  return /v\s*\(\s*g(?:ate)?\s*[,_\-\s]\s*s(?:ource)?\s*\)|\bv_?gs\b|vgs|\bv_?gate\b|vgate/i.test(name);
}

function isVbusName(name: string): boolean {
  return /v\s*\(\s*(?:v?bus|v?dc|dc_?link|v?in|v?bat)\s*\)|\bv_?bus\b|vbus|\bv_?dc\b|vdc|dc.?link|\bv_?in\b|\bv_?bat\b/i.test(name);
}

function scoreChannelForRole(ch: WaveformChannel, role: ThermalChannelRole): number {
  const name = (ch.name ?? '').trim();
  const hasUppercaseI = name.includes('I');

  switch (role) {
    case 'vds': {
      if (/v\s*\(\s*d(?:rain)?\s*[,_\-\s]\s*s(?:ource)?\s*\)/i.test(name)) return 100;
      if (/\bv_?ds\b|vds/i.test(name)) return 95;
      if (/v_?mos|v_?drain|drain/i.test(name)) return 80;
      if (!isVgsName(name) && !isVbusName(name)) return 25;
      return 5;
    }
    case 'vgs': {
      if (/v\s*\(\s*g(?:ate)?\s*[,_\-\s]\s*s(?:ource)?\s*\)/i.test(name)) return 100;
      if (/\bv_?gs\b|vgs|v_?gate|vgate/i.test(name)) return 95;
      if (/gate/i.test(name)) return 75;
      if (!isVdsName(name) && !isVbusName(name)) return 20;
      return 5;
    }
    case 'vbus': {
      if (/v\s*\(\s*(?:v?bus|v?dc|dc_?link|v?in|v?bat)\s*\)/i.test(name)) return 100;
      if (/\bv_?bus\b|vbus|\bv_?dc\b|vdc|dc.?link/i.test(name)) return 95;
      if (/\bv_?in\b|\bv_?bat\b|vbat|v_?sup/i.test(name)) return 80;
      return 0;
    }
    case 'ids': {
      // Current channels prioritize names containing UPPERCASE 'I' (e.g. I(...), Id, Ids, I_ds)
      if (hasUppercaseI && (/(?:^|[^A-Za-z])I(?:ds|_ds|d|_d|drain|mos|sw)(?:$|[^A-Za-z])/.test(name) || /Id\s*\(|Ix\s*\([^)]*:[Dd]\)/.test(name))) {
        return 100;
      }
      if (hasUppercaseI && /I\s*\(/.test(name)) return 92;
      if (hasUppercaseI) return 85;
      if (/\bi_?ds\b|ids|idrain|i_?mos/i.test(name)) return 40;
      return 10;
    }
    case 'ia': {
      const matchA = /\bia\b|i_a|phase.?a|i\s*\(\s*(?:l_?)?[au]\s*\)|i_?ph_?[au]\b/i.test(name);
      if (hasUppercaseI && matchA) return 100;
      if (matchA) return 70;
      return 0;
    }
    case 'ib': {
      const matchB = /\bib\b|i_b|phase.?b|i\s*\(\s*(?:l_?)?[bv]\s*\)|i_?ph_?[bv]\b/i.test(name);
      if (hasUppercaseI && matchB) return 100;
      if (matchB) return 70;
      return 0;
    }
    case 'ic': {
      const matchC = /\bic\b|i_c|phase.?c|i\s*\(\s*(?:l_?)?[cw]\s*\)|i_?ph_?[cw]\b/i.test(name);
      if (hasUppercaseI && matchC) return 100;
      if (matchC) return 70;
      return 0;
    }
    case 'temp': {
      if (/\bt_?j\b|tj|t_?mos|t_?sep|temp|t_?pcb|t_?pad|t_?case|ntc|\btc\b/i.test(name)) return 100;
      return 50;
    }
    case 'power': {
      if (/p_?mos|p_?loss|p_?sw|p_?cond|p_?tot|p_?si|power|pwr|^p(?:_|\(|\[|$)/i.test(name)) return 100;
      return 50;
    }
    case 'duty_a':
      return /(?:duty|pwm)[\s_-]*(?:a|u)(?:$|[\s_(\[])|^d_?(?:a|u)(?:$|[\s_(\[])/i.test(name) ? 100 : 0;
    case 'duty_b':
      return /(?:duty|pwm)[\s_-]*(?:b|v)(?:$|[\s_(\[])|^d_?(?:b|v)(?:$|[\s_(\[])/i.test(name) ? 100 : 0;
    case 'duty_c':
      return /(?:duty|pwm)[\s_-]*(?:c|w)(?:$|[\s_(\[])|^d_?(?:c|w)(?:$|[\s_(\[])/i.test(name) ? 100 : 0;
  }
}

/**
 * Picks the best matching channel for a role strictly from unit-compatible candidates.
 * Returns null if no unit-compatible channel exists (or if allowFallback=false and no name matched).
 */
export function matchBestChannelForRole(
  channels: WaveformChannel[],
  role: ThermalChannelRole,
  options?: { excludeIds?: string[]; allowAnyCompatibleFallback?: boolean }
): WaveformChannel | null {
  const requiredUnit = ROLE_REQUIRED_UNIT[role];
  const excludeSet = new Set(options?.excludeIds ?? []);
  const eligible = filterChannelsByPhysicalUnit(channels, requiredUnit).filter((ch) => !excludeSet.has(ch.id));
  if (eligible.length === 0) return null;

  let bestCh: WaveformChannel | null = null;
  let bestScore = -1;
  for (const ch of eligible) {
    const score = scoreChannelForRole(ch, role);
    if (score > bestScore) {
      bestScore = score;
      bestCh = ch;
    }
  }

  if (bestScore > 0) return bestCh;
  if (options?.allowAnyCompatibleFallback) return eligible[0];
  return null;
}
