import { parseCsvText } from './dynoCalibrator';
import { inspectTimebase } from '../timeSync';

const required = ['Time_s', 'Vdc_V', 'Idc_A', 'Speed_rpm', 'Torque_Nm'] as const;
const optional = ['Pmotor_W', 'Tboard_C', 'Ia_A', 'Ib_A', 'Ic_A', 'Duty_A', 'Duty_B', 'Duty_C'] as const;
type OptionalColumn = typeof optional[number];

export function reconcileBenchCsv(csv: string) {
  const data = parseCsvText(csv);
  const { headers, rows } = data;
  if (new Set(headers).size !== headers.length) throw new Error('CSV 包含重复表头。');
  const missing = required.filter((field) => !headers.includes(field));
  if (missing.length) throw new Error(`缺少列 ${missing.join(', ')}。`);
  if (rows.length < 2) throw new Error('至少需要两行同步测量数据。');
  const read = (row: Record<string, unknown>, field: string, i: number) => {
    const raw = row[field];
    const value = typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : NaN;
    if (!Number.isFinite(value)) throw new Error(`数据行 ${i + 1} 的 ${field} 缺失或无效。`);
    return value;
  };
  const available = Object.fromEntries(optional.map((field) => [field, headers.includes(field)])) as Record<OptionalColumn, boolean>;
  const time = Float64Array.from(rows, (row, i) => read(row, 'Time_s', i));
  const inspection = inspectTimebase(time, 0, time.length - 1);
  if (!inspection.monotonic || inspection.dtMax > inspection.gapThresholdSec) {
    throw new Error('时间必须严格递增且无采样缺口，请截取一段连续实测数据。');
  }

  const samples = rows.map((row, i) => {
    const vdc = read(row, 'Vdc_V', i);
    const idc = read(row, 'Idc_A', i);
    const rpm = read(row, 'Speed_rpm', i);
    const torque = read(row, 'Torque_Nm', i);
    const extra = Object.fromEntries(optional.filter((field) => available[field]).map((field) => [field, read(row, field, i)]));
    for (const field of ['Duty_A', 'Duty_B', 'Duty_C']) {
      if (extra[field] !== undefined && (extra[field] < 0 || extra[field] > 1)) throw new Error(`数据行 ${i + 1} 的 ${field} 必须在 0–1。`);
    }
    if (vdc < 0) throw new Error(`数据行 ${i + 1} 的 Vdc_V 必须非负。`);
    return { vdc, idc, rpm, torque, extra };
  });
  const durationSec = time[time.length - 1] - time[0];
  const mean = (get: (sample: typeof samples[number]) => number) => {
    let previous = get(samples[0]);
    let integral = 0;
    for (let i = 1; i < samples.length; i++) {
      const value = get(samples[i]);
      integral += (time[i] - time[i - 1]) * (previous + value) / 2;
      previous = value;
    }
    return integral / durationSec;
  };
  // Integrate the product of linearly interpolated simultaneous quantities.
  const meanProduct = (x: (s: typeof samples[number]) => number, y: (s: typeof samples[number]) => number) => {
    let integral = 0;
    for (let i = 1; i < samples.length; i++) {
      const x0 = x(samples[i - 1]), x1 = x(samples[i]);
      const y0 = y(samples[i - 1]), y1 = y(samples[i]);
      integral += (time[i] - time[i - 1]) * (2 * x0 * y0 + x0 * y1 + x1 * y0 + 2 * x1 * y1) / 6;
    }
    return integral / durationSec;
  };
  const extent = (get: (sample: typeof samples[number]) => number) => {
    let min = Infinity;
    let max = -Infinity;
    for (const sample of samples) {
      const value = get(sample);
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    return { min, max };
  };
  const dcInputW = meanProduct((s) => s.vdc, (s) => s.idc);
  const shaftW = meanProduct((s) => s.rpm, (s) => s.torque) * (2 * Math.PI / 60);
  const motorW = available.Pmotor_W ? mean((s) => s.extra.Pmotor_W) : null;
  const channels = optional.filter((field) => available[field] && /^(I[abc]_A|Duty_)/.test(field));
  return {
    durationSec, sampleCount: rows.length, dcInputW, shaftW, motorW,
    vdcV: mean((s) => s.vdc),
    speedRpm: mean((s) => s.rpm),
    torqueNm: mean((s) => s.torque),
    vdcRangeV: extent((s) => s.vdc),
    speedRangeRpm: extent((s) => s.rpm),
    torqueRangeNm: extent((s) => s.torque),
    inverterLossW: motorW === null ? null : dcInputW - motorW,
    motorLossW: motorW === null ? null : motorW - shaftW,
    boardC: available.Tboard_C ? mean((s) => s.extra.Tboard_C) : null,
    channelMeans: Object.fromEntries(channels.map((field) => [field,
      field.endsWith('_A') && field.startsWith('I')
        ? Math.sqrt(meanProduct((s) => s.extra[field], (s) => s.extra[field]))
        : mean((s) => s.extra[field]),
    ])),
  };
}

export function checkBenchOperatingPoint(
  measured: ReturnType<typeof reconcileBenchCsv>,
  model: { vBusConstV: number; mechanicalSpeedRpm: number | null; torqueNm: number | null },
): string[] {
  const fields = [
    ['母线电压', measured.vdcRangeV, model.vBusConstV, 0.2, 'V'],
    ['转速', measured.speedRangeRpm, model.mechanicalSpeedRpm, 10, 'rpm'],
    ['扭矩', measured.torqueRangeNm, model.torqueNm, 0.03, 'N·m'],
  ] as const;
  const reasons: string[] = [];
  for (const [label, range, target, floor, unit] of fields) {
    if (target === null || !Number.isFinite(target)) {
      reasons.push(`模型缺少${label}`);
      continue;
    }
    const tolerance = Math.max(floor, 0.03 * Math.abs(target));
    if (range.min < target - tolerance || range.max > target + tolerance) {
      reasons.push(`${label}范围 ${range.min.toFixed(3)}～${range.max.toFixed(3)} ${unit} 超出模型 ${target.toFixed(3)} ± ${tolerance.toFixed(3)} ${unit}`);
    }
  }
  return reasons;
}
