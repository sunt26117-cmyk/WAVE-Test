import { useMemo, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, RefreshCw, RotateCcw, ShieldCheck, Waves } from 'lucide-react';
import { getAllSoaPresets } from '../../modules/dynamicSoa';
import type { MotorParams } from '../../modules/focDyno/motorPhysics';
import { evaluatePwmTiming, evaluateShutdownSoa } from '../../modules/focDyno/pwmTiming';
import type { TabState } from '../../types/models';
import type { ScopeReadTargetKind } from '../../modules/scopeReadoutHelper';
import { ScopeBoundNumberField, useScopeFieldBindings } from './ScopeBoundNumberField';

interface TimingFieldDef {
  key: keyof typeof INITIAL_TIMING;
  label: string;
  scope?: {
    fieldId: string;
    kind: ScopeReadTargetKind;
    targetUnit: string;
    step: number;
    min?: number;
    max?: number;
    precision: number;
  };
}

const timingFields: readonly TimingFieldDef[] = [
  { key: 'fswKhz', label: 'PWM 频率 (kHz)', scope: { fieldId: 'tab5.fswKhz', kind: 'frequency', targetUnit: 'kHz', step: 1, min: 0.01, precision: 2 } },
  { key: 'dutyA', label: 'A 相占空比 (%)', scope: { fieldId: 'tab5.dutyA', kind: 'duty', targetUnit: '%', step: 1, min: 0, max: 100, precision: 2 } },
  { key: 'dutyB', label: 'B 相占空比 (%)', scope: { fieldId: 'tab5.dutyB', kind: 'duty', targetUnit: '%', step: 1, min: 0, max: 100, precision: 2 } },
  { key: 'dutyC', label: 'C 相占空比 (%)', scope: { fieldId: 'tab5.dutyC', kind: 'duty', targetUnit: '%', step: 1, min: 0, max: 100, precision: 2 } },
  { key: 'deadUs', label: '死区 (µs)', scope: { fieldId: 'tab5.deadUs', kind: 'duration', targetUnit: 'µs', step: 0.05, min: 0, precision: 3 } },
  { key: 'propagationUs', label: '开关与驱动延迟 (µs)' },
  { key: 'settlingUs', label: '消隐与采样链建立 (µs)' },
  { key: 'apertureUs', label: 'ADC 采集时间 (µs)' },
  { key: 'minPulseUs', label: '驱动器最小脉宽 (µs)' },
  { key: 'bootstrapRefreshUs', label: '自举最短刷新 (µs)' },
];

const INITIAL_TIMING = {
  fswKhz: '20',
  dutyA: '70',
  dutyB: '50',
  dutyC: '30',
  deadUs: '0.45',
  propagationUs: '0.2',
  settlingUs: '0.7',
  apertureUs: '0.3',
  minPulseUs: '0.5',
  bootstrapRefreshUs: '1',
};

const inputClass =
  'dyno-input w-full min-w-0 rounded-sm border px-2 py-1 font-mono text-xs tabular-nums focus:outline-none';

interface ProtectionReport {
  tone: 'ok' | 'warn' | 'danger';
  title: string;
  detail?: string;
  warnings?: string[];
}

export interface PwmProtectionPanelProps {
  scopeTab: TabState | null;
  motorParams?: MotorParams;
}

export function PwmProtectionPanel({ scopeTab, motorParams }: PwmProtectionPanelProps) {
  const { clearBindings } = useScopeFieldBindings();
  const [timing, setTiming] = useState(INITIAL_TIMING);
  const [adcTriggers, setAdcTriggers] = useState(['', '']);
  const [vdsId, setVdsId] = useState('');
  const [idsId, setIdsId] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [tripUs, setTripUs] = useState('');
  const [delayUs, setDelayUs] = useState('');
  const [ringUs, setRingUs] = useState('0');
  const [report, setReport] = useState<ProtectionReport | null>(null);

  const presets = useMemo(() => getAllSoaPresets(), []);
  const channels = scopeTab ? scopeTab.drawOrder.map((id) => scopeTab.channels[id]).filter(Boolean) : [];
  const parseNum = (value: string) => (value.trim() === '' ? NaN : Number(value));

  let check: ReturnType<typeof evaluatePwmTiming> | undefined;
  let error = '';
  try {
    check = evaluatePwmTiming({
      fswKhz: parseNum(timing.fswKhz),
      dutyPct: [parseNum(timing.dutyA), parseNum(timing.dutyB), parseNum(timing.dutyC)],
      deadUs: parseNum(timing.deadUs),
      propagationUs: parseNum(timing.propagationUs),
      settlingUs: parseNum(timing.settlingUs),
      apertureUs: parseNum(timing.apertureUs),
      minPulseUs: parseNum(timing.minPulseUs),
      bootstrapRefreshUs: parseNum(timing.bootstrapRefreshUs),
    });
  } catch (e) {
    error = (e as Error).message;
  }

  const bootstrapAllOk = check ? check.legs.every((leg) => leg.bootstrapOk) : false;
  const usableWindowCount = check
    ? check.windows.filter((w) => w.marginUs >= 0 && check!.pulsesOk).length
    : 0;
  const minWindowMarginUs = check
    ? Math.min(...check.windows.map((w) => w.marginUs))
    : NaN;

  const handleSyncFromMotorParams = () => {
    if (!motorParams) return;
    clearBindings(['tab5.fswKhz', 'tab5.deadUs']);
    setTiming((prev) => ({
      ...prev,
      fswKhz: String(Number(motorParams.fSwKhz.toFixed(2))),
      deadUs: String(Number((motorParams.tDeadNs / 1000).toFixed(4))),
    }));
  };

  const handleResetDemo = () => {
    clearBindings(['tab5.fswKhz', 'tab5.dutyA', 'tab5.dutyB', 'tab5.dutyC', 'tab5.deadUs']);
    setTiming(INITIAL_TIMING);
    setAdcTriggers(['', '']);
  };

  const runProtection = () => {
    const vds = scopeTab?.channels[vdsId];
    const ids = scopeTab?.channels[idsId];
    const device = presets.find((item) => item.id === deviceId);
    if (!vds || !ids || vds === ids || !device) {
      setReport({ tone: 'warn', title: '请选择同一颗 MOS 的 VDS、ID 和对应的 SOA 曲线。' });
      return;
    }
    try {
      const { result, offTimeSec } = evaluateShutdownSoa(
        vds,
        ids,
        device,
        parseNum(tripUs) * 1e-6,
        parseNum(delayUs),
        parseNum(ringUs)
      );
      setReport({
        tone: result.status === 'PASS' ? 'ok' : result.status === 'FAIL' ? 'danger' : 'warn',
        title: `SOA ${result.status} · 预计关断 ${(offTimeSec * 1e6).toFixed(3)} µs · ${device.name}`,
        detail:
          result.status === 'PASS' || result.status === 'FAIL'
            ? `最差 SOA 利用率 ${result.maxUtilizationPct.toFixed(1)}% · VDS ${result.worstVds.toFixed(2)} V · ID ${result.worstId.toFixed(2)} A`
            : result.statusReason || '波形不足以判定。',
        warnings: result.warnings,
      });
    } catch (e) {
      setReport({ tone: 'danger', title: (e as Error).message });
    }
  };

  return (
    <div className="space-y-4">
      {/* Unified KPI Strip (exact same surface & divider pattern as Tabs 01–04) */}
      <div className="dyno-card grid grid-cols-2 divide-y dyno-divide rounded-sm border font-mono text-xs tabular-nums md:grid-cols-4 md:divide-x md:divide-y-0">
        <div className="px-3.5 py-2.5">
          <div className="font-sans text-[11px] dyno-text-muted">PWM 载波周期</div>
          <div className="mt-1 text-sm font-semibold dyno-text-primary">
            {check ? `${check.periodUs.toFixed(2)} µs` : '--'}
          </div>
          <div className="mt-0.5 text-[11px] dyno-text-muted">
            f_sw = {Number.isFinite(parseNum(timing.fswKhz)) ? `${parseNum(timing.fswKhz).toFixed(2)} kHz` : '--'}
          </div>
        </div>

        <div className="px-3.5 py-2.5">
          <div className="font-sans text-[11px] dyno-text-muted">三相最小有效脉宽</div>
          <div className="mt-1 text-sm font-semibold">
            {check ? (
              check.pulsesOk ? (
                <span className="wvp-text-ok">全部满足</span>
              ) : (
                <span className="wvp-text-danger">存在窄脉宽不足</span>
              )
            ) : (
              <span className="dyno-text-muted">--</span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] dyno-text-muted">
            下限 {timing.minPulseUs || '--'} µs · 死区 {timing.deadUs || '--'} µs
          </div>
        </div>

        <div className="px-3.5 py-2.5">
          <div className="font-sans text-[11px] dyno-text-muted">高边自举刷新裕量</div>
          <div className="mt-1 text-sm font-semibold">
            {check ? (
              bootstrapAllOk ? (
                <span className="wvp-text-ok">三相满足</span>
              ) : (
                <span className="wvp-text-danger">低边刷新不足</span>
              )
            ) : (
              <span className="dyno-text-muted">--</span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] dyno-text-muted">
            最短刷新要求 {timing.bootstrapRefreshUs || '--'} µs
          </div>
        </div>

        <div className="px-3.5 py-2.5">
          <div className="font-sans text-[11px] dyno-text-muted">单分流 ADC 采样窗口</div>
          <div className="mt-1 text-sm font-semibold">
            {check ? (
              <span className={usableWindowCount === check.windows.length ? 'wvp-text-ok' : 'wvp-text-warn'}>
                {usableWindowCount} / {check.windows.length} 可用
              </span>
            ) : (
              <span className="dyno-text-muted">--</span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] dyno-text-muted">
            最小窗口余量 {Number.isFinite(minWindowMarginUs) ? `${minWindowMarginUs.toFixed(3)} µs` : '--'}
          </div>
        </div>
      </div>

      {/* Section 1: Center-Aligned PWM & Single-Shunt Sampling Window */}
      <section aria-labelledby="pwm-timing-title" className="dyno-card rounded-sm border p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="pwm-timing-title" className="flex items-center gap-2 text-sm font-semibold dyno-text-primary">
              <Activity aria-hidden="true" className="h-4 w-4 dyno-accent-text" />
              中心对齐 PWM · 单分流采样窗口核算
            </h3>
            <p className="mt-0.5 text-xs dyno-text-muted">
              初始参数为典型示例；时间自载波周期起点计，高边有效脉冲关于 T/2 居中对称。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {motorParams && (
              <button
                type="button"
                onClick={handleSyncFromMotorParams}
                className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-xs whitespace-nowrap cursor-pointer"
                title={`同步左侧面板参数：f_sw=${motorParams.fSwKhz} kHz，死区=${(motorParams.tDeadNs / 1000).toFixed(3)} µs`}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                同步左侧 f_sw / 死区
              </button>
            )}
            <button
              type="button"
              onClick={handleResetDemo}
              className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-xs whitespace-nowrap cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              恢复示例
            </button>
          </div>
        </div>

        {/* Compact Parameter Grid directly on dyno-card surface (matching Tabs 03 & 04) */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5 text-xs">
          {timingFields.map(({ key, label, scope }) => (
            <label key={key} className="block min-w-0">
              <span className="mb-1 block text-[11px] dyno-text-muted">{label}</span>
              {scope ? (
                <ScopeBoundNumberField
                  fieldId={scope.fieldId}
                  label={label}
                  kind={scope.kind}
                  targetUnit={scope.targetUnit}
                  value={parseNum(timing[key])}
                  step={scope.step}
                  min={scope.min}
                  max={scope.max}
                  precision={scope.precision}
                  ariaLabel={label}
                  onChange={(val) => setTiming((prev) => ({ ...prev, [key]: String(val) }))}
                  className={inputClass}
                />
              ) : (
                <input
                  className={inputClass}
                  type="number"
                  step="any"
                  value={timing[key]}
                  onChange={(event) => setTiming((prev) => ({ ...prev, [key]: event.target.value }))}
                />
              )}
            </label>
          ))}
        </div>

        {error && (
          <div
            role="alert"
            className="dyno-alert-danger flex items-start gap-2 rounded-sm border px-3 py-2 text-xs"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {check && (
          <div className="grid grid-cols-1 gap-4 border-t dyno-border pt-4 xl:grid-cols-12">
            {/* Left: 3-Phase Pulse Width & Bootstrap Table (transparent on dyno-card) */}
            <div className="rounded-sm border dyno-border overflow-hidden xl:col-span-5">
              <div className="flex items-center justify-between border-b dyno-border px-3 py-2">
                <span className="text-xs font-semibold dyno-text-primary">三相脉宽与自举刷新校验</span>
                <span className="font-mono text-[11px] tabular-nums dyno-text-muted">
                  T = {check.periodUs.toFixed(2)} µs
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs tabular-nums">
                  <thead>
                    <tr className="border-b dyno-border text-[11px] dyno-text-muted">
                      <th scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">
                        相位
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">
                        高边 (µs)
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">
                        低边 (µs)
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">
                        最小脉宽
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">
                        自举刷新
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y dyno-divide dyno-text-primary">
                    {check.legs.map((leg) => (
                      <tr key={leg.phase}>
                        <th scope="row" className="px-3 py-2 font-medium">
                          {leg.phase} 相
                        </th>
                        <td className="px-3 py-2 font-mono">{leg.highUs.toFixed(3)}</td>
                        <td className="px-3 py-2 font-mono">{leg.lowUs.toFixed(3)}</td>
                        {[leg.pulseOk, leg.bootstrapOk].map((ok, i) => (
                          <td key={i} className="px-3 py-2">
                            <span
                              className={`inline-flex items-center rounded-xs border px-1.5 py-0.5 font-mono text-[11px] ${
                                ok ? 'dyno-alert-ok' : 'dyno-alert-danger'
                              }`}
                            >
                              {ok ? '✓ 满足' : '✕ 不足'}
                            </span>
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right: Single-Shunt ADC Trigger Windows (transparent on dyno-card) */}
            <div className="rounded-sm border dyno-border p-3 space-y-3 xl:col-span-7">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b dyno-border pb-1.5">
                <h4 className="text-xs font-semibold dyno-text-primary">单分流 ADC 触发窗口分布</h4>
                <span className="font-mono text-[11px] tabular-nums dyno-text-muted">
                  0 · T/2 ({(check.periodUs / 2).toFixed(2)} µs) · T ({check.periodUs.toFixed(2)} µs)
                </span>
              </div>

              {check.windows.map((window, i) => {
                const trigger = parseNum(adcTriggers[i]);
                const canSample = window.marginUs >= 0 && check!.pulsesOk;
                const ranges = [window.firstHalfUs, window.secondHalfUs];
                const triggerOk = canSample && ranges.some(([start, end]) => trigger >= start && trigger <= end);
                return (
                  <div
                    key={i}
                    className={`grid gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_9.5rem] sm:items-start ${
                      i > 0 ? 'border-t dyno-border pt-3' : ''
                    }`}
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-xs">
                        <span className="font-semibold dyno-text-primary">
                          窗口 {i + 1} · 高边 {window.highPhases}
                        </span>
                        <span
                          className={`font-mono text-[11px] tabular-nums ${
                            canSample ? 'dyno-text-secondary' : 'wvp-text-warn'
                          }`}
                        >
                          余量 {window.marginUs.toFixed(3)} µs
                        </span>
                      </div>

                      {canSample ? (
                        <>
                          <div
                            className="dyno-well relative h-2.5 overflow-hidden rounded-xs border"
                            aria-hidden="true"
                          >
                            <span className="absolute inset-y-0 left-1/2 border-l border-dashed dyno-border" />
                            {ranges.map(([start, end]) => (
                              <span
                                key={start}
                                className="absolute inset-y-0 min-w-[2px]"
                                style={{
                                  backgroundColor: 'var(--accent)',
                                  left: `${(100 * start) / check!.periodUs}%`,
                                  width: `${(100 * (end - start)) / check!.periodUs}%`,
                                }}
                              />
                            ))}
                          </div>
                          <div className="flex flex-wrap justify-between gap-x-2 gap-y-1 font-mono text-[11px] tabular-nums dyno-text-secondary">
                            {ranges.map(([start, end], rIdx) => (
                              <span key={start}>
                                {rIdx === 0 ? '前半周期' : '后半周期'}: {start.toFixed(3)}–{end.toFixed(3)} µs
                              </span>
                            ))}
                          </div>
                        </>
                      ) : (
                        <p className="dyno-alert-warn inline-block rounded-xs border px-2 py-0.5 text-[11px]">
                          ▲ 无可信 ADC 触发窗口（脉宽或建立余量不足）
                        </p>
                      )}
                    </div>

                    <label className="block text-xs">
                      <span className="mb-1 block text-[11px] dyno-text-muted">实际 ADC 触发 (µs)</span>
                      <input
                        aria-label={`高边 ${window.highPhases} 的实际 ADC 触发 (µs)`}
                        className={inputClass}
                        type="number"
                        step="any"
                        placeholder="选填校核"
                        value={adcTriggers[i]}
                        onChange={(e) =>
                          setAdcTriggers(adcTriggers.map((value, j) => (i === j ? e.target.value : value)))
                        }
                      />
                      {Number.isFinite(trigger) && (
                        <span
                          className={`mt-1.5 inline-block rounded-xs border px-1.5 py-0.5 font-mono text-[10px] ${
                            triggerOk ? 'dyno-alert-ok' : 'dyno-alert-warn'
                          }`}
                          role="status"
                        >
                          {triggerOk ? '✓ 落在窗口内' : '▲ 超出窗口'}
                        </span>
                      )}
                    </label>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Section 2: Overcurrent Shutdown Measured Waveform SOA */}
      <section
        aria-labelledby="pwm-soa-title"
        className="dyno-card rounded-sm border p-4 space-y-4"
        onChange={() => setReport(null)}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 id="pwm-soa-title" className="flex items-center gap-2 text-sm font-semibold dyno-text-primary">
              <ShieldCheck aria-hidden="true" className="h-4 w-4 dyno-accent-text" />
              过流关断 · 实测波形 SOA 核验
            </h3>
            <p className="mt-0.5 text-xs dyno-text-muted leading-relaxed">
              请在示波器载入同一颗 MOS 的同步 VDS / ID 实测波形并完成探头时延校正；波形需覆盖过流触发前应力与关断后振铃，且 SOA 曲线温度应匹配实测结温。
            </p>
          </div>

          <div className="inline-flex items-center gap-2 rounded-sm border dyno-border px-2.5 py-1 text-xs">
            <Waves className="h-3.5 w-3.5 shrink-0 dyno-accent-text" />
            <span className="dyno-text-muted whitespace-nowrap">示波器记录:</span>
            <span className="max-w-[260px] truncate font-mono text-[11px] dyno-text-primary" title={scopeTab?.fileName}>
              {scopeTab?.fileName ?? '当前无活动波形'}
            </span>
            {scopeTab && (
              <span className="font-mono text-[11px] tabular-nums dyno-text-muted whitespace-nowrap">
                ({channels.length} 通道)
              </span>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6 text-xs">
          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">VDS 通道</span>
            <select className={inputClass} value={vdsId} onChange={(e) => setVdsId(e.target.value)}>
              <option value="">选择通道</option>
              {channels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.name} [{ch.unit}]
                </option>
              ))}
            </select>
          </label>

          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">ID 通道</span>
            <select className={inputClass} value={idsId} onChange={(e) => setIdsId(e.target.value)}>
              <option value="">选择通道</option>
              {channels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.name} [{ch.unit}]
                </option>
              ))}
            </select>
          </label>

          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">器件 SOA 曲线</span>
            <select className={inputClass} value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
              <option value="">选择器件曲线</option>
              {presets.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name}
                </option>
              ))}
            </select>
          </label>

          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">过流阈值跨越 (µs)</span>
            <input
              className={inputClass}
              type="number"
              step="any"
              placeholder="沿用 Time 轴"
              value={tripUs}
              onChange={(e) => setTripUs(e.target.value)}
            />
          </label>

          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">总关断延迟 (µs)</span>
            <input
              className={inputClass}
              type="number"
              step="any"
              placeholder="检测+消隐+驱动"
              value={delayUs}
              onChange={(e) => setDelayUs(e.target.value)}
            />
          </label>

          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">振铃观察窗口 (µs)</span>
            <input
              className={inputClass}
              type="number"
              step="any"
              value={ringUs}
              onChange={(e) => setRingUs(e.target.value)}
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t dyno-border pt-3">
          <p className="text-xs dyno-text-muted">
            触发时间沿用示波器记录的 Time 轴；总关断延迟从过流越阈起算，包含检测、消隐及栅极驱动传输延迟。
          </p>
          <button
            className="dyno-btn-primary inline-flex items-center gap-1.5 cursor-pointer rounded-sm px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
            type="button"
            onClick={runProtection}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            核算关断 SOA
          </button>
        </div>

        {report && (
          <div
            className={`rounded-sm border px-3.5 py-2.5 text-xs space-y-1.5 ${
              report.tone === 'ok'
                ? 'dyno-alert-ok'
                : report.tone === 'danger'
                ? 'dyno-alert-danger'
                : 'dyno-alert-warn'
            }`}
            role="status"
          >
            <div className="flex items-center gap-1.5 font-semibold">
              {report.tone === 'ok' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0" />
              )}
              <span>{report.title}</span>
            </div>
            {report.detail && <p className="font-mono text-[11px] tabular-nums dyno-text-primary">{report.detail}</p>}
            {Boolean(report.warnings?.length) && (
              <ul className="list-disc pl-4 text-[11px] dyno-text-secondary space-y-0.5">
                {report.warnings?.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
