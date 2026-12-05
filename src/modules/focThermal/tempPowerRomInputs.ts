import type { WaveformChannel } from '../../types/models';
import { splitCsvLine } from '../../parsers/csvParser';
import type { PowerSourceMode, RdsTempSample, TempPowerRomModeBInput } from './tempPowerRomTypes';

// Some imported CSV recordings identify the temperature only in a signal suffix.
const temperatureSuffix = /(?:[\s_@-]*(?:tj|temp)[\s_:=]*|[\s_@]+(?=[+-]?\d+(?:\.\d+)?\s*(?:°c|degc|c)$))([+-]?\d+(?:\.\d+)?)(?:\s*(?:°c|degc|c))?$/i;

function signalName(ch: WaveformChannel): string {
  return ch.name.replace(/\s*\[[^\]]+\]\s*$/, '').replace(temperatureSuffix, '').trim().toLowerCase();
}

export function waveformRunKey(ch: WaveformChannel): string | undefined {
  const run = ch.ltspiceRunIndex ?? /^lt_r(\d+)_v\d+$/.exec(ch.id)?.[1];
  const nameLabel = /\[([^\]]*(?:\b(?:run|step)\s+\d|(?:tj|temp)\w*\s*=)[^\]]*)\]$/i.exec(ch.name)?.[1];
  const label = ch.ltspiceStepLabel || (ch.stepParams && JSON.stringify(Object.entries(ch.stepParams).sort())) || nameLabel || temperatureSuffix.exec(ch.name)?.[1];
  const key = run === undefined ? label : String(run);
  return key ? JSON.stringify([ch.compareGroupId ?? '', key]) : undefined;
}

// Resolve the same signal in the anchor's run. An ambiguous match requires manual mapping.
export function signalInRun(channels: WaveformChannel[], selected: WaveformChannel | undefined, anchor: WaveformChannel) {
  if (!selected) return undefined;
  const key = waveformRunKey(anchor);
  if (key === waveformRunKey(selected)) return selected;
  const matches = channels.filter(ch => waveformRunKey(ch) === key && signalName(ch) === signalName(selected));
  return matches.length === 1 ? matches[0] : undefined;
}

export function scanPowerRuns(channels: WaveformChannel[], mode: PowerSourceMode, powerId: string, voltageId: string, currentId: string) {
  const selected = channels.find(ch => ch.id === (mode === 'silicon_direct' ? powerId : voltageId));
  const current = channels.find(ch => ch.id === currentId);
  const byRun = new Map<string, WaveformChannel[]>();
  for (const ch of channels) {
    const key = waveformRunKey(ch);
    if (key === undefined) continue;
    const group = byRun.get(key) ?? [];
    group.push(ch);
    byRun.set(key, group);
  }
  if (!channels.length) return [];
  if (!byRun.size) byRun.set('', channels);
  return Array.from(byRun.values(), group => {
    const anchor = group[0];
    const primary = signalInRun(group, selected, anchor);
    return {
      anchor: primary ?? anchor,
      channelId: mode === 'silicon_direct' ? primary?.id ?? '' : '',
      vdsChannelId: mode === 'port_vds_ids' ? primary?.id ?? '' : '',
      idsChannelId: mode === 'port_vds_ids' ? signalInRun(group, current, anchor)?.id ?? '' : '',
    };
  });
}

function numericCsv(text: string, required: string[], optional: string[] = []): Record<string, number>[] {
  const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
  if (!lines.length) return [];
  const delimiter = lines[0].includes('\t') ? '\t' : ',';
  const cells = (line: string) => splitCsvLine(line, delimiter).map(cell => cell.trim());
  const columns = cells(lines[0]);
  if (new Set(columns).size !== columns.length || required.some(key => !columns.includes(key)) ||
      columns.some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error(`核对 CSV 表头。必填列 ${required.join(', ')}`);
  }
  if (lines.length < 2) throw new Error('CSV 表头后需要数据行。');
  return lines.slice(1).map((line, i) => {
    const fields = cells(line);
    if (fields.length !== columns.length) throw new Error(`CSV 第 ${i + 2} 行列数与表头不符。`);
    const record: Record<string, number> = {};
    columns.forEach((key, j) => {
      if (!fields[j] && optional.includes(key)) return;
      const value = Number(fields[j]);
      if (!fields[j] || !Number.isFinite(value)) throw new Error(`CSV 第 ${i + 2} 行 ${key} 需要有限数值。`);
      record[key] = value;
    });
    return record;
  });
}

export function parseStaticRdsSamples(text: string): RdsTempSample[] {
  const rows = numericCsv(text, ['tjC', 'rdsMohm']);
  if (rows.length && new Set(rows.map(row => row.tjC)).size < 2) throw new Error('静态拟合至少需要两个不同结温。');
  return rows.map(({ tjC, rdsMohm }) => {
    if (rdsMohm <= 0) throw new Error('Rds(on) 必须为正数，单位 mΩ。');
    return { tjC, rdsMohm };
  });
}

export function parseCrossDptSamples(text: string): NonNullable<TempPowerRomModeBInput['dptCrossPoints']> {
  const rows = numericCsv(text, ['tjActiveC', 'tjFreewheelC', 'vBusV', 'iLoadA', 'eOnUj', 'qRrNc'], ['eOnSansQrrUj']);
  if (rows.length === 1) throw new Error('异温拟合需要多个温度组合。');
  return rows.map(({ tjActiveC, tjFreewheelC, vBusV, iLoadA, eOnUj, qRrNc, eOnSansQrrUj }) => {
    if (vBusV <= 0 || iLoadA <= 0 || eOnUj < 0 || qRrNc < 0 ||
        (eOnSansQrrUj !== undefined && (eOnSansQrrUj < 0 || eOnSansQrrUj > eOnUj))) {
      throw new Error('异温 DPT 的电压、电流必须为正，电荷和能量必须非负，净开通能量不能超过 Eon。');
    }
    return { tjActiveC, tjFreewheelC, vBusV, iLoadA, eOnUj, qRrNc, eOnSansQrrUj };
  });
}
