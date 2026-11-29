import { useMemo, useState } from 'react';
import { Activity, ShieldCheck } from 'lucide-react';
import { getAllSoaPresets } from '../../modules/dynamicSoa';
import { evaluatePwmTiming, evaluateShutdownSoa } from '../../modules/focDyno/pwmTiming';
import type { TabState } from '../../types/models';

const timingFields = [
  ['fswKhz', 'PWM 频率 (kHz)'],
  ['dutyA', 'A 相占空比 (%)'], ['dutyB', 'B 相占空比 (%)'], ['dutyC', 'C 相占空比 (%)'],
  ['deadUs', '死区 (µs)'], ['propagationUs', '开关与驱动延迟 (µs)'],
  ['settlingUs', '消隐与采样链建立 (µs)'], ['apertureUs', 'ADC 采集时间 (µs)'],
  ['minPulseUs', '驱动器最小有效脉宽 (µs)'], ['bootstrapRefreshUs', '自举最短刷新时间 (µs)'],
] as const;
const initial = {
  fswKhz: '20', dutyA: '70', dutyB: '50', dutyC: '30', deadUs: '0.45',
  propagationUs: '0.2', settlingUs: '0.7', apertureUs: '0.3', minPulseUs: '0.5', bootstrapRefreshUs: '1',
};
const controlClass = 'dyno-input mt-1 block w-full min-w-0 rounded-sm border px-2 py-1.5 font-mono text-xs outline-none';

interface ProtectionReport {
  tone: 'ok' | 'warn' | 'danger';
  title: string;
  detail?: string;
  warnings?: string[];
}

export function PwmProtectionPanel({ scopeTab }: { scopeTab: TabState | null }) {
  const [timing, setTiming] = useState(initial);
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
  const number = (value: string) => value.trim() === '' ? NaN : Number(value);
  let check: ReturnType<typeof evaluatePwmTiming> | undefined;
  let error = '';
  try {
    check = evaluatePwmTiming({
      fswKhz: number(timing.fswKhz),
      dutyPct: [number(timing.dutyA), number(timing.dutyB), number(timing.dutyC)],
      deadUs: number(timing.deadUs), propagationUs: number(timing.propagationUs),
      settlingUs: number(timing.settlingUs), apertureUs: number(timing.apertureUs),
      minPulseUs: number(timing.minPulseUs), bootstrapRefreshUs: number(timing.bootstrapRefreshUs),
    });
  } catch (e) { error = (e as Error).message; }

  const runProtection = () => {
    const vds = scopeTab?.channels[vdsId];
    const ids = scopeTab?.channels[idsId];
    const device = presets.find((item) => item.id === deviceId);
    if (!vds || !ids || vds === ids || !device) {
      setReport({ tone: 'warn', title: '请选择同一颗 MOS 的 VDS、ID 和对应的 SOA 曲线。' });
      return;
    }
    try {
      const { result, offTimeSec } = evaluateShutdownSoa(vds, ids, device, number(tripUs) * 1e-6, number(delayUs), number(ringUs));
      setReport({
        tone: result.status === 'PASS' ? 'ok' : result.status === 'FAIL' ? 'danger' : 'warn',
        title: `SOA ${result.status} · 预计关断 ${(offTimeSec * 1e6).toFixed(3)} µs · ${device.name}`,
        detail: result.status === 'PASS' || result.status === 'FAIL'
          ? `最差 SOA 利用率 ${result.maxUtilizationPct.toFixed(1)}% · VDS ${result.worstVds.toFixed(2)} V · ID ${result.worstId.toFixed(2)} A`
          : result.statusReason || '波形不足以判定。',
        warnings: result.warnings,
      });
    } catch (e) { setReport({ tone: 'danger', title: (e as Error).message }); }
  };

  return (
    <div className="pwm-protection space-y-4 text-xs dyno-text-secondary">
      <section aria-labelledby="pwm-timing-title" className="dyno-card rounded-sm border p-4 space-y-4">
        <header className="flex flex-wrap items-start justify-between gap-2 border-b dyno-border pb-3">
          <div>
            <h2 id="pwm-timing-title" className="flex items-center gap-2 text-sm font-semibold dyno-text-primary">
              <Activity aria-hidden="true" className="h-4 w-4 dyno-accent-text" />
              中心对齐 PWM · 单分流采样窗口
            </h2>
            <p className="mt-1 dyno-text-secondary">初始值为示例。时间从载波周期起点计，高边脉冲居中。</p>
          </div>
          {check && <p className="dyno-well dyno-text-primary rounded-sm border px-2.5 py-1.5 font-mono tabular-nums">PWM 周期 {check.periodUs.toFixed(2)} µs</p>}
        </header>

        <div className="pwm-timing-layout grid gap-4">
          <div className="min-w-0 space-y-3">
            {[
              { label: '频率与占空比', fields: timingFields.slice(0, 4) },
              { label: '驱动与采样时序', fields: timingFields.slice(4) },
            ].map((group) => (
              <fieldset key={group.label} className="dyno-well min-w-0 rounded-sm border px-3 pb-3">
                <legend className="px-1 font-semibold dyno-text-primary">{group.label}</legend>
                <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-2.5">
                  {group.fields.map(([key, label]) => (
                    <label key={key} className="min-w-0">{label}
                      <input className={controlClass} type="number" step="any" value={timing[key]}
                        onChange={(event) => setTiming({ ...timing, [key]: event.target.value })} />
                    </label>
                  ))}
                </div>
              </fieldset>
            ))}
          </div>

          {error && <p role="alert" className="dyno-alert-danger self-start rounded-sm border px-3 py-2">{error}</p>}
          {check && (
            <div className="min-w-0 space-y-3">
              <div className="dyno-well overflow-x-auto rounded-sm border">
                <table className="w-full border-collapse text-left tabular-nums">
                  <caption className="px-3 py-2 text-left font-semibold dyno-text-primary">三相脉宽与自举刷新</caption>
                  <thead className="dyno-panel border-y">
                    <tr>{['相位', '高边 (µs)', '低边 (µs)', '最小脉宽', '自举刷新'].map((label) => (
                      <th key={label} scope="col" className="whitespace-nowrap px-2.5 py-1.5 font-medium">{label}</th>
                    ))}</tr>
                  </thead>
                  <tbody className="dyno-text-primary">
                    {check.legs.map((leg) => (
                      <tr key={leg.phase} className="border-b dyno-border last:border-b-0">
                        <th scope="row" className="px-2.5 py-1.5">{leg.phase} 相</th>
                        <td className="px-2.5 py-1.5 font-mono">{leg.highUs.toFixed(3)}</td>
                        <td className="px-2.5 py-1.5 font-mono">{leg.lowUs.toFixed(3)}</td>
                        {[leg.pulseOk, leg.bootstrapOk].map((ok, i) => (
                          <td key={i} className="px-2.5 py-1.5"><span className={ok ? 'dyno-alert-ok' : 'dyno-alert-danger rounded-xs px-1.5 py-0.5'}>{ok ? '满足' : '不足'}</span></td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="dyno-well rounded-sm border p-3 space-y-2.5">
                <h3 className="font-semibold dyno-text-primary">ADC 触发窗口</h3>
                {check.windows.map((window, i) => {
                  const trigger = number(adcTriggers[i]);
                  const canSample = window.marginUs >= 0 && check.pulsesOk;
                  const ranges = [window.firstHalfUs, window.secondHalfUs];
                  const triggerOk = canSample && ranges.some(([start, end]) => trigger >= start && trigger <= end);
                  return (
                    <div key={i} className="grid gap-x-3 gap-y-1.5 border-t dyno-border pt-2.5 sm:grid-cols-[minmax(0,1fr)_8rem] sm:items-start">
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                          <span className="font-semibold dyno-text-primary">高边 {window.highPhases}</span>
                          <span className="font-mono tabular-nums">余量 {window.marginUs.toFixed(3)} µs</span>
                        </div>
                        {canSample ? (
                          <>
                            <div className="dyno-card relative h-2 overflow-hidden rounded-xs border" aria-hidden="true">
                              <span className="absolute inset-y-0 left-1/2 border-l dyno-border" />
                              {ranges.map(([start, end]) => (
                                <span key={start} className="absolute inset-y-0 min-w-px bg-accent" style={{ left: `${100 * start / check.periodUs}%`, width: `${100 * (end - start) / check.periodUs}%` }} />
                              ))}
                            </div>
                            <div className="flex flex-wrap justify-between gap-x-2 gap-y-1 font-mono tabular-nums dyno-text-primary">
                              {ranges.map(([start, end]) => <span key={start}>{start.toFixed(3)}–{end.toFixed(3)} µs</span>)}
                            </div>
                          </>
                        ) : <p className="dyno-alert-warn inline-block rounded-xs px-1.5 py-0.5">无可信 ADC 触发窗口</p>}
                      </div>
                      <label>实际 ADC 触发 (µs)
                        <input aria-label={`高边 ${window.highPhases} 的实际 ADC 触发 (µs)`} className={controlClass} type="number" step="any" value={adcTriggers[i]}
                          onChange={(e) => setAdcTriggers(adcTriggers.map((value, j) => i === j ? e.target.value : value))} />
                        {Number.isFinite(trigger) && <span className={`mt-1 inline-block rounded-xs ${triggerOk ? 'dyno-alert-ok' : 'dyno-alert-warn px-1'}`} role="status">{triggerOk ? '触发点在窗口内' : '触发点不满足窗口'}</span>}
                      </label>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </section>
      <section aria-labelledby="pwm-soa-title" className="dyno-card rounded-sm border p-4 space-y-3" onChange={() => setReport(null)}>
        <header className="border-b dyno-border pb-3">
          <h2 id="pwm-soa-title" className="flex items-center gap-2 text-sm font-semibold dyno-text-primary">
            <ShieldCheck aria-hidden="true" className="h-4 w-4 dyno-accent-text" />
            过流关断 · 实测波形 SOA
          </h2>
          <p className="mt-1 dyno-text-secondary leading-relaxed">在示波器打开同一颗 MOS 的同步 VDS、ID 波形，并先做探头时延校正。波形需覆盖触发前应力和关断后振铃，SOA 曲线需匹配器件实际温度。</p>
        </header>
        <div className="dyno-well flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-sm border px-3 py-2">
          <span>示波器记录</span>
          <span className="min-w-0 break-all dyno-text-primary font-mono">{scopeTab?.fileName ?? '当前没有示波器记录'}</span>
        </div>
        <div className="pwm-soa-fields grid grid-cols-2 gap-x-3 gap-y-2.5">
          <label className="min-w-0">VDS 通道<select className={controlClass} value={vdsId} onChange={(e) => setVdsId(e.target.value)}>
            <option value="">选择通道</option>
            {channels.map((ch) => <option key={ch.id} value={ch.id}>{ch.name} [{ch.unit}]</option>)}
          </select></label>
          <label className="min-w-0">ID 通道<select className={controlClass} value={idsId} onChange={(e) => setIdsId(e.target.value)}>
            <option value="">选择通道</option>
            {channels.map((ch) => <option key={ch.id} value={ch.id}>{ch.name} [{ch.unit}]</option>)}
          </select></label>
          <label className="min-w-0">SOA 曲线<select className={controlClass} value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
            <option value="">选择器件曲线</option>
            {presets.map((device) => <option key={device.id} value={device.id}>{device.name}</option>)}
          </select></label>
          <label>过流阈值跨越 (µs)<input className={controlClass} type="number" step="any" value={tripUs} onChange={(e) => setTripUs(e.target.value)} /></label>
          <label>总关断延迟 (µs)<input className={controlClass} type="number" step="any" value={delayUs} onChange={(e) => setDelayUs(e.target.value)} /></label>
          <label>关断后振铃观察 (µs)<input className={controlClass} type="number" step="any" value={ringUs} onChange={(e) => setRingUs(e.target.value)} /></label>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t dyno-border pt-3">
          <button className="dyno-btn-primary cursor-pointer rounded-sm px-3 py-1.5 font-semibold" type="button" onClick={runProtection}>核算关断 SOA</button>
          <p>触发时间沿用记录的 Time 轴。总延迟从越阈到关断，包含检测、消隐和驱动。</p>
        </div>
        {report && <div className="dyno-well space-y-1.5 rounded-sm border px-3 py-2.5" role="status">
          <p className={`dyno-alert-${report.tone} inline-block rounded-xs px-1.5 py-0.5 font-semibold`}>{report.title}</p>
          {report.detail && <p className="dyno-text-primary">{report.detail}</p>}
          {Boolean(report.warnings?.length) && <ul className="list-disc pl-4 dyno-text-secondary">
            {report.warnings?.map((warning) => <li key={warning}>{warning}</li>)}
          </ul>}
        </div>}
      </section>
    </div>
  );
}
