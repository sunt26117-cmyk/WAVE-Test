import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import { DEMO_MOTOR_PARAMS } from '../../modules/focDyno/demoData';
import { MotorParams, calcLqH, calcRsAnchorOhm, getEffectiveRsOhm } from '../../modules/focDyno/motorPhysics';
import { ScopeReadTargetKind } from '../../modules/scopeReadoutHelper';
import { SmoothNumberInput } from './SmoothNumberInput';
import { ScopeBoundNumberField } from './ScopeBoundNumberField';

export type FocDynoActiveTab = 'tab1' | 'tab2' | 'tab3' | 'tab4' | 'protection';

interface SidebarParamsProps {
  params: MotorParams;
  activeTab?: FocDynoActiveTab;
  isParamsDemo?: boolean;
  onChange: (next: MotorParams) => void;
  onResetDemoParams: () => void;
}

type SectionKey = 'motor' | 'calib' | 'inv' | 'drop';

const TAB_DEFAULT_SECTIONS: Record<FocDynoActiveTab, Record<SectionKey, boolean>> = {
  tab1: { motor: true, calib: true, inv: false, drop: false },
  tab2: { motor: true, calib: false, inv: true, drop: true },
  tab3: { motor: true, calib: false, inv: true, drop: true },
  tab4: { motor: true, calib: false, inv: false, drop: false },
  protection: { motor: false, calib: false, inv: false, drop: true },
};

const differs = (a: number, b: number, eps = 1e-7) => Math.abs(a - b) > eps;

const SectionHeader: React.FC<{
  title: string;
  open: boolean;
  modified?: boolean;
  onToggle: () => void;
}> = ({ title, open, modified, onToggle }) => (
  <button
    type="button"
    onClick={onToggle}
    aria-expanded={open}
    className="flex w-full items-center justify-between gap-2 py-2 text-left text-xs font-semibold tracking-wide dyno-text-secondary hover:dyno-accent-text transition-colors cursor-pointer"
  >
    <span className="flex items-center gap-1.5 min-w-0">
      <span className="truncate">{title}</span>
      {modified && (
        <span className="rounded-xs px-1.5 py-0.5 font-mono text-[9.5px] font-medium dyno-alert-info shrink-0">
          已修改
        </span>
      )}
    </span>
    {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-70" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-70" />}
  </button>
);

const NumberField: React.FC<{
  label: string;
  unit?: string;
  hint?: string;
  value: number;
  step?: number;
  min?: number;
  max?: number;
  precision?: number;
  onChange: (v: number) => void;
  scopeField?: {
    fieldId: string;
    kind: ScopeReadTargetKind;
    targetUnit?: string;
  };
}> = ({ label, unit, hint, value, step = 0.01, min, max, precision, onChange, scopeField }) => (
  <label className="flex items-center justify-between gap-2 py-1 text-xs">
    <span className="min-w-0 flex-1 flex flex-col justify-center leading-snug" title={hint || label}>
      <span className="flex items-center gap-1 flex-wrap dyno-text-secondary">
        <span>{label}</span>
        {hint && (
          <span
            className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full border dyno-border font-mono text-[9.5px] leading-none dyno-text-muted hover:dyno-accent-text cursor-help shrink-0"
            title={hint}
            data-tooltip={hint}
            aria-label={hint}
          >
            ?
          </span>
        )}
      </span>
      {unit && <span className="font-mono text-[10px] leading-tight dyno-text-muted">{unit}</span>}
    </span>
    {scopeField ? (
      <ScopeBoundNumberField
        fieldId={scopeField.fieldId}
        label={label}
        kind={scopeField.kind}
        targetUnit={scopeField.targetUnit}
        value={value}
        step={step}
        min={min}
        max={max}
        precision={precision}
        onChange={onChange}
        ariaLabel={label}
        wrapClassName="wvp-scope-field-leading shrink-0"
        className="dyno-input w-24 shrink-0 rounded-sm border px-2 py-1 text-right font-mono text-xs tabular-nums focus:outline-none"
      />
    ) : (
      <SmoothNumberInput
        value={value}
        step={step}
        min={min}
        max={max}
        precision={precision}
        onChange={onChange}
        ariaLabel={label}
        className="dyno-input w-24 shrink-0 rounded-sm border px-2 py-1 text-right font-mono text-xs tabular-nums focus:outline-none"
      />
    )}
  </label>
);

export const SidebarParams: React.FC<SidebarParamsProps> = ({
  params,
  activeTab = 'tab1',
  isParamsDemo = false,
  onChange,
  onResetDemoParams,
}) => {
  const [openSec, setOpenSec] = useState<Record<SectionKey, boolean>>(
    () => TAB_DEFAULT_SECTIONS[activeTab]
  );

  useEffect(() => {
    setOpenSec(TAB_DEFAULT_SECTIONS[activeTab]);
  }, [activeTab]);

  const modifiedMap = useMemo(() => {
    if (isParamsDemo) {
      return { motor: false, calib: false, inv: false, drop: false };
    }
    const d = DEMO_MOTOR_PARAMS;
    return {
      motor:
        differs(params.polePairs, d.polePairs, 0.5) ||
        differs(params.kePrime, d.kePrime, 1e-4) ||
        differs(params.rLL25Ohm, d.rLL25Ohm, 1e-4) ||
        differs(params.tCoilC, d.tCoilC, 0.05) ||
        differs(params.lLLmH, d.lLLmH, 1e-4),
      calib:
        differs(params.n0Rpm, d.n0Rpm, 1) ||
        differs(params.betaSat, d.betaSat, 1e-4) ||
        differs(params.p0A, d.p0A, 1e-5) ||
        differs(params.p0B, d.p0B, 1e-7) ||
        params.rsEffOverrideOhm !== null,
      inv:
        differs(params.iIdleA, d.iIdleA, 1e-4) ||
        differs(params.etaInv, d.etaInv, 1e-4) ||
        differs(params.iDeadbandA, d.iDeadbandA, 1e-4) ||
        differs(params.rLineOhm, d.rLineOhm, 1e-4),
      drop:
        differs(params.rdsOnMOhm, d.rdsOnMOhm, 0.05) ||
        differs(params.tDeadNs, d.tDeadNs, 1) ||
        differs(params.fSwKhz, d.fSwKhz, 0.05) ||
        differs(params.vSdV, d.vSdV, 1e-3),
    };
  }, [params, isParamsDemo]);

  const rsAnchor = calcRsAnchorOhm(params.rLL25Ohm, params.tCoilC);
  const rsEff = getEffectiveRsOhm(params);
  const lqMh = calcLqH(params.lLLmH) * 1e3;

  const update = (patch: Partial<MotorParams>) => onChange({ ...params, ...patch });

  return (
    <aside className="dyno-panel w-full shrink-0 border-b lg:w-80 lg:border-b-0 lg:border-r lg:overflow-y-auto">
      <div className="border-b dyno-border px-3 py-2.5 space-y-2">
        <div className="min-w-0">
          <h2 className="text-xs font-semibold tracking-wide dyno-text-primary">电机与驱动物理基准</h2>
          <p className="text-[11px] dyno-text-muted">等幅值变换 · 国际单位制 (SI)</p>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            onClick={() => update({
              iIdleA: 0,
              etaInv: 1,
              iDeadbandA: 0,
              rLineOhm: 0,
              rdsOnMOhm: 0,
              tDeadNs: 0,
              vSdV: 0,
            })}
            title="理想驱动基线：关闭逆变效率、线束、静态电流、MOS 压降与死区修正。用于隔离电机模型，不代表真实驱动器。"
            className="dyno-btn-ghost rounded-sm border px-2 py-1 text-[11px] font-medium whitespace-nowrap cursor-pointer text-center"
          >
            理想基线
          </button>
          <button
            type="button"
            onClick={() => update({
              iIdleA: 0.06,
              etaInv: 0.95,
              iDeadbandA: 0.02,
              rLineOhm: 0.04,
              tDeadNs: 450,
              fSwKhz: 20,
              vSdV: 0.85,
            })}
            title="仅供 12–24V 演示计算的示例假设，不是低压 BLDC 通用推荐值；须按实际驱动器、线束与波形复核。"
            className="dyno-btn-ghost rounded-sm border px-2 py-1 text-[11px] font-medium whitespace-nowrap cursor-pointer text-center"
          >
            演示假设
          </button>
          <button
            type="button"
            onClick={onResetDemoParams}
            title="恢复 13.5V 演示电机与驱动假设，不代表目标电机实测值"
            className="dyno-btn-ghost inline-flex items-center justify-center gap-1 rounded-sm border px-2 py-1 text-[11px] font-medium whitespace-nowrap cursor-pointer"
          >
            <RotateCcw className="h-3 w-3 shrink-0" />
            演示默认
          </button>
        </div>
      </div>

      <div className="px-4 pt-2.5 text-[10px] leading-relaxed dyno-text-muted">
        必要基准：极对数、Ke、R_LL、L_LL 和绕组温度应来自目标电机/测量。未辨识的 β、P0(a/b) 可设为 0 关闭对应修正；驱动器选填项设为中性值（0 或 η_inv=1）即关闭对应压降。
      </div>
      <div className="divide-y dyno-divide px-4 py-2">
        {/* 1. Motor Nameplate & Winding */}
        <div className="py-1.5">
          <SectionHeader
            title="电机铭牌与绕组基准"
            open={openSec.motor}
            modified={modifiedMap.motor}
            onToggle={() => setOpenSec((s) => ({ ...s, motor: !s.motor }))}
          />
          {openSec.motor && (
            <div className="space-y-0.5 pb-2">
              <NumberField
                label="极对数 p"
                value={params.polePairs}
                step={1}
                min={1}
                max={40}
                precision={0}
                onChange={(v) => update({ polePairs: Math.max(1, Math.round(v)) })}
              />
              <NumberField
                label="空载反电势 Ke'"
                unit="Vp/(rad/s)"
                value={params.kePrime}
                step={0.0005}
                min={0.0001}
                precision={5}
                onChange={(v) => update({ kePrime: Math.max(1e-5, v) })}
              />
              <NumberField
                label="25°C 线电阻 R_LL"
                unit="Ω"
                value={params.rLL25Ohm}
                step={0.01}
                min={0.001}
                precision={3}
                onChange={(v) => update({ rLL25Ohm: Math.max(1e-4, v) })}
              />
              <NumberField
                label="绕组温度 T_coil"
                unit="°C"
                value={params.tCoilC}
                step={1}
                min={-40}
                max={200}
                precision={1}
                onChange={(v) => update({ tCoilC: v })}
                scopeField={{ fieldId: 'sidebar.tCoilC', kind: 'temperature', targetUnit: '°C' }}
              />
              <NumberField
                label="线电感 L_LL"
                unit="mH"
                hint="电机专属参数；设为 0 会使高速电压裕量评估偏乐观"
                value={params.lLLmH}
                step={0.01}
                min={0}
                precision={3}
                onChange={(v) => update({ lLLmH: Math.max(0, v) })}
              />
              <div className="dyno-well mt-2 flex items-center justify-between rounded-sm px-2.5 py-1.5 font-mono text-[10px] tabular-nums dyno-text-muted">
                <span>Rs_anchor: {rsAnchor.toFixed(4)} Ω</span>
                <span>Lq≈L_LL/2: {lqMh.toFixed(3)} mH</span>
              </div>
              <p className="px-1 pt-1 pb-1 text-[10px] leading-relaxed dyno-text-muted">模型边界：Rs 温度修正固定按铜绕组 0.00393/°C 近似；T_coil 应是绕组温度，不是壳温。Lq=L_LL/2 是非凸极/简化换算，不包含独立 Ld、凸极效应及交叉饱和；IPMSM、弱磁或高电流工况应导入实测 Ld/Lq/磁链图。</p>
            </div>
          )}
        </div>

        {/* 2. Calibrated Saturation & Speed-Dependent Loss */}
        <div className="py-1.5">
          <SectionHeader
            title="标定参数（随速空载损 / 饱和）"
            open={openSec.calib}
            modified={modifiedMap.calib}
            onToggle={() => setOpenSec((s) => ({ ...s, calib: !s.calib }))}
          />
          {openSec.calib && (
            <div className="space-y-0.5 pb-2">
              <NumberField
                label="参考空载转速 n0"
                unit="RPM"
                value={params.n0Rpm}
                step={50}
                min={50}
                precision={0}
                onChange={(v) => update({ n0Rpm: Math.max(10, v) })}
                scopeField={{ fieldId: 'sidebar.n0Rpm', kind: 'speed', targetUnit: 'RPM' }}
              />
              <NumberField
                label="磁饱和系数 β"
                unit="1/A²"
                hint="设为 0 表示不计磁饱和修正"
                value={params.betaSat}
                step={0.0005}
                min={0}
                precision={5}
                onChange={(v) => update({ betaSat: Math.max(0, v) })}
              />
              <NumberField
                label="随速损一次项 a"
                unit="W/RPM"
                hint="随速铁损与粘滞摩擦一次项；设为 0 表示不计该损耗项"
                value={params.p0A}
                step={0.00005}
                min={0}
                precision={6}
                onChange={(v) => update({ p0A: Math.max(0, v) })}
              />
              <NumberField
                label="随速损二次项 b"
                unit="W/RPM²"
                hint="随速涡流与风摩二次项；设为 0 表示不计该损耗项"
                value={params.p0B}
                step={1e-7}
                min={0}
                precision={8}
                onChange={(v) => update({ p0B: Math.max(0, v) })}
              />
              <div className="dyno-well mt-2 flex items-center justify-between rounded-sm px-2.5 py-1.5 font-mono text-[10px] tabular-nums">
                <span className="dyno-text-muted">当前 Rs_eff</span>
                <span className="font-semibold dyno-accent-text">
                  {rsEff.toFixed(4)} Ω {params.rsEffOverrideOhm ? '(±15% 微调)' : '(锁定基准)'}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* 3. Inverter & Harness */}
        <div className="py-1.5">
          <SectionHeader
            title="驱动器与母线线损"
            open={openSec.inv}
            modified={modifiedMap.inv}
            onToggle={() => setOpenSec((s) => ({ ...s, inv: !s.inv }))}
          />
          {openSec.inv && (
            <div className="space-y-0.5 pb-2">
              <NumberField
                label="静态偏置 I_idle"
                unit="A"
                hint="选填；控制板与驱动芯片静态母线电流偏置"
                value={params.iIdleA}
                step={0.005}
                min={0}
                precision={3}
                onChange={(v) => update({ iIdleA: Math.max(0, v) })}
                scopeField={{ fieldId: 'sidebar.iIdleA', kind: 'current', targetUnit: 'A' }}
              />
              <NumberField
                label="逆变器级效率 η_inv"
                hint="选填，范围 0 < η ≤ 1；设为 1 表示不计逆变器损耗修正"
                value={params.etaInv}
                step={0.005}
                min={0.001}
                max={1}
                precision={3}
                onChange={(v) => update({ etaInv: Math.min(1, Math.max(0.001, v)) })}
              />
              <NumberField
                label="零漂死区 I_deadband"
                unit="A"
                hint="选填；母线电流采样零漂死区阈值"
                value={params.iDeadbandA}
                step={0.005}
                min={0}
                precision={3}
                onChange={(v) => update({ iDeadbandA: Math.max(0, v) })}
              />
              <NumberField
                label="线束内阻 R_line"
                unit="Ω"
                hint="选填；电源至控制器母线线束等效内阻"
                value={params.rLineOhm}
                step={0.005}
                min={0}
                precision={3}
                onChange={(v) => update({ rLineOhm: Math.max(0, v) })}
              />
            </div>
          )}
        </div>

        {/* 4. Vq_cmd Dead-time & MOSFET Drop */}
        <div className="py-1.5">
          <SectionHeader
            title="Vq_cmd 管压降与死区"
            open={openSec.drop}
            modified={modifiedMap.drop}
            onToggle={() => setOpenSec((s) => ({ ...s, drop: !s.drop }))}
          />
          {openSec.drop && (
            <div className="space-y-0.5 pb-2">
              <NumberField
                label="MOSFET Rds(on)"
                unit="mΩ"
                hint="选填；单管导通电阻，用于估算 MOSFET 导通压降"
                value={params.rdsOnMOhm}
                step={0.5}
                min={0}
                precision={1}
                onChange={(v) => update({ rdsOnMOhm: Math.max(0, v) })}
              />
              <NumberField
                label="死区时间 t_dead"
                unit="ns"
                hint="选填；上下桥臂换流死区时间"
                value={params.tDeadNs}
                step={10}
                min={0}
                precision={0}
                onChange={(v) => update({ tDeadNs: Math.max(0, v) })}
              />
              <NumberField
                label="PWM 载波 f_sw"
                unit="kHz"
                hint="当死区时间 t_dead > 0 时必需，用于计算死区电压损失"
                value={params.fSwKhz}
                step={1}
                min={0}
                precision={1}
                onChange={(v) => update({ fSwKhz: Math.max(0, v) })}
                scopeField={{ fieldId: 'sidebar.fSwKhz', kind: 'frequency', targetUnit: 'kHz' }}
              />
              <NumberField
                label="体二极管压降 V_sd"
                unit="V"
                hint="选填；死区续流期间 MOSFET 体二极管正向压降"
                value={params.vSdV}
                step={0.05}
                min={0}
                precision={2}
                onChange={(v) => update({ vSdV: Math.max(0, v) })}
              />
            </div>
          )}
        </div>
      </div>
    </aside>
  );
};
