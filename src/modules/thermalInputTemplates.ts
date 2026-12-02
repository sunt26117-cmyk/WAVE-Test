import { PULSE_DURATIONS_SEC, validateSoaCurveSet, type SoaCurveSet, type SoaPulseKey } from './dynamicSoa';

const soaSchema = 'wave-test-soa-curves';
const mosSchema = 'wave-test-mosfet-switching';
export const IMPORTED_SOA_ID = 'imported_soa_draft';

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(label + '须为 JSON 对象。');
  return value as Record<string, unknown>;
}

function readDocument(text: string, schema: string): Record<string, unknown> {
  const root = object(JSON.parse(text.replace(/^\uFEFF/, '')), '模板');
  if (root.schema !== schema || root.schemaVersion !== 1) throw new Error('模板类型或版本不匹配。');
  return root;
}

function number(value: unknown, label: string, min = -Infinity, max = Infinity): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(label + '须为有限数字。');
  if (value < min || value > max) throw new Error(label + '超出允许范围。');
  return value;
}

export function createSoaCurveImportTemplate() {
  return {
    schema: soaSchema,
    schemaVersion: 1,
    note: '填写器件名称和额定 Vds。每条曲线至少两个拐点，末点需覆盖额定 Vds。',
    name: '',
    vdsMaxRatedV: null,
    curves: Object.fromEntries(Object.keys(PULSE_DURATIONS_SEC).map(key => [
      key, [{ vdsV: null, idA: null }, { vdsV: null, idA: null }],
    ])),
  };
}

export function parseSoaCurveImport(text: string): SoaCurveSet {
  const source = readDocument(text, soaSchema);
  const name = typeof source.name === 'string' ? source.name.trim() : '';
  if (!name) throw new Error('请输入器件名称。');
  const imported = object(source.curves, 'curves');
  const curves = {} as SoaCurveSet['curves'];
  const keys = Object.keys(PULSE_DURATIONS_SEC) as SoaPulseKey[];
  for (const key of keys) {
    const points = imported[key];
    if (!Array.isArray(points)) throw new Error('缺少 ' + key + ' 曲线。');
    curves[key] = points.map((raw, index) => {
      const label = key + ' 第 ' + (index + 1) + ' 点';
      const point = object(raw, label);
      return { vds: number(point.vdsV, label + ' Vds', 0), id: number(point.idA, label + ' Id', 0) };
    }).sort((a, b) => a.vds - b.vds);
  }
  const result = { id: IMPORTED_SOA_ID, name, vdsMaxRated: number(source.vdsMaxRatedV, '额定 Vds', 0), curves };
  const error = validateSoaCurveSet(result);
  if (error) throw new Error(error);
  return result;
}

interface NumericField {
  id: string;
  min?: number;
  max?: number;
  nullable?: boolean;
}

const numeric: Record<string, NumericField> = {
  fswKhz: { id: 'focFswKhzInput', min: 0.1 },
  tDeadNs: { id: 'focTdeadNsInput', min: 0 },
  rds25MilliOhm: { id: 'focRdsInput', min: 0.1 },
  vgsOnV: { id: 'focRdsOperatingVgsInput', min: 0.1, max: 30, nullable: true },
  rds25ReferenceVgsV: { id: 'focRds25ReferenceVgsInput', min: 0.1, max: 30, nullable: true },
  alphaPctPerC: { id: 'focAlphaInput' },
  vsdV: { id: 'focVsdInput', min: 0 },
  eswUj: { id: 'focEswInput', min: 0, nullable: true },
  eossUj: { id: 'focEossInput', min: 0, nullable: true },
  qrrNc: { id: 'focQrrInput', min: 0, nullable: true },
  eswVrefV: { id: 'focVrefInput', min: 1 },
  eswIrefA: { id: 'focIrefInput', min: 1 },
  qrIrefA: { id: 'focQrrIrefInput', min: 0.1, nullable: true },
  qrReferenceVdsV: { id: 'focQrrReferenceVdsInput', min: 0.1, nullable: true },
  qrReferenceDiDtAPerUs: { id: 'focQrrReferenceDiDtInput', max: 0, nullable: true },
  qrReferenceTjC: { id: 'focQrrReferenceTjInput', min: -100, max: 250, nullable: true },
  qrReferenceVgsV: { id: 'focQrrReferenceVgsInput', min: -20, max: 20, nullable: true },
  tauSplitMs: { id: 'focTauSplitMsInput', min: 0.5 },
  rgOnOhm: { id: 'focRgonInput', min: 0, nullable: true },
  rgOffOhm: { id: 'focRgoffInput', min: 0, nullable: true },
};

const flags: Record<string, string> = {
  eswIncludesQrr: 'focEonIncludesQrrChk',
  eswIncludesEoss: 'focEossIncludedChk',
  qrIncludesQoss: 'focQrrIncludesQossChk',
};

export function createMosfetSwitchingTemplate() {
  return {
    schema: mosSchema,
    schemaVersion: 1,
    note: '按字段单位填入器件或控制器实际参数。删除字段可保留界面原值；选填字段为 null 时清空。',
    parameters: {
      ...Object.fromEntries(Object.keys(numeric).map(key => [key, null])),
      ...Object.fromEntries(Object.keys(flags).map(key => [key, false])),
    },
  };
}

export function parseMosfetSwitchingImport(text: string): Array<{ id: string; value: number | boolean | null }> {
  const parameters = Object.entries(object(readDocument(text, mosSchema).parameters, 'parameters'));
  if (!parameters.length) throw new Error('模板中没有可导入的参数。');
  return parameters.map(([key, value]) => {
    if (Object.hasOwn(numeric, key)) {
      const field = numeric[key];
      return { id: field.id, value: value === null && field.nullable ? null : number(value, key, field.min, field.max) };
    }
    if (!Object.hasOwn(flags, key)) throw new Error('未知参数 ' + key + '。');
    if (typeof value !== 'boolean') throw new Error(key + ' 须为 true 或 false。');
    return { id: flags[key], value };
  });
}
