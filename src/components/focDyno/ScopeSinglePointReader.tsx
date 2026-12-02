import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, Check, Ruler, X } from 'lucide-react';
import type { MeasurementGate, TabState, WaveformChannel } from '../../types/models';
import {
  SCOPE_STAT_LABELS,
  ScopeFieldBinding,
  ScopeFieldQuery,
  ScopeReadTargetKind,
  ScopeSpeedUnitOverride,
  ScopeStatMetric,
  computeScopeChannelQuickStats,
  convertScopeStatToTargetUnit,
  createScopeFieldBinding,
  formatQuickMeasHoverTooltip,
  formatQuickStatValue,
  formatTimeRangeSummary,
  hasActiveXCursorWindow,
  pickScopeStatValue,
  readScopeFieldValue,
} from '../../modules/scopeReadoutHelper';

export interface ScopeAppliedSinglePoint {
  vMeasV?: { value: number; channelName: string; stat: ScopeStatMetric; rangeText: string; binding?: ScopeFieldBinding };
  iBusA?: { value: number; channelName: string; stat: ScopeStatMetric; rangeText: string; binding?: ScopeFieldBinding };
  nRpm?: { value: number; channelName: string; stat: ScopeStatMetric; rangeText: string; binding?: ScopeFieldBinding };
}

interface ScopeSinglePointReaderProps {
  mode: 'reverse' | 'forward';
  activeScopeTab: TabState | null;
  polePairs: number;
  onApply: (payload: ScopeAppliedSinglePoint) => void;
  onClose: () => void;
  onOpenScopeMeasure?: (channelId: string) => void;
}

interface FieldSelectionState {
  channelId: string;
  stat: ScopeStatMetric;
}

const STAT_OPTIONS: ScopeStatMetric[] = ['average', 'absAverage', 'max', 'min'];

function guessChannel(channels: WaveformChannel[], kind: ScopeReadTargetKind): string {
  if (channels.length === 0) return '';
  if (kind === 'voltage') {
    const byName = channels.find((c) => /v_?bus|vbus|v_?meas|v_?dc|vdc|v_?bat|volt/i.test(c.name));
    if (byName) return byName.id;
    const byUnit = channels.find((c) => /^(v|mv|kv|µv|uv)$/i.test((c.unit || '').trim()));
    return byUnit?.id || '';
  }
  if (kind === 'current') {
    const byName = channels.find((c) => /i_?bus|ibus|i_?dc|idc|i_?bat|i_?in|curr/i.test(c.name));
    if (byName) return byName.id;
    const byUnit = channels.find((c) => /^(a|ma|ka|µa|ua)$/i.test((c.unit || '').trim()));
    return byUnit?.id || '';
  }
  const byName = channels.find((c) => /rpm|speed|omega|vel|转速|freq/i.test(c.name));
  if (byName) return byName.id;
  const byUnit = channels.find((c) => /^(rpm|krpm|rad\/s|hz|khz)$/i.test((c.unit || '').trim()));
  return byUnit?.id || '';
}

export const ScopeSinglePointReader: React.FC<ScopeSinglePointReaderProps> = ({
  mode,
  activeScopeTab,
  polePairs,
  onApply,
  onClose,
  onOpenScopeMeasure,
}) => {
  const channels = useMemo(() => {
    if (!activeScopeTab) return [];
    return activeScopeTab.drawOrder.map((id) => activeScopeTab.channels[id]).filter(Boolean);
  }, [activeScopeTab]);

  const cursorsReady = useMemo(
    () => (activeScopeTab ? hasActiveXCursorWindow(activeScopeTab) : false),
    [activeScopeTab]
  );

  const [range, setRange] = useState<'entire' | 'cursors'>(() => (cursorsReady ? 'cursors' : 'entire'));
  const [voltageSel, setVoltageSel] = useState<FieldSelectionState>(() => ({
    channelId: guessChannel(channels, 'voltage'),
    stat: 'average',
  }));
  const [currentSel, setCurrentSel] = useState<FieldSelectionState>(() => ({
    channelId: guessChannel(channels, 'current'),
    stat: 'average',
  }));
  const [speedSel, setSpeedSel] = useState<FieldSelectionState>(() => ({
    channelId: guessChannel(channels, 'speed'),
    stat: 'average',
  }));
  const [speedUnitOverride, setSpeedUnitOverride] = useState<ScopeSpeedUnitOverride>('auto');

  // Quick measurement inspect popover inside reader
  const [inspectField, setInspectField] = useState<ScopeReadTargetKind | null>(null);
  const [quickPicked, setQuickPicked] = useState<Partial<Record<ScopeReadTargetKind, boolean>>>({});
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const lastTabIdRef = useRef<string | null>(activeScopeTab?.id ?? null);

  // Sync selections when switching tabs or when channels reload/disappear
  useEffect(() => {
    const currentTabId = activeScopeTab?.id ?? null;
    const tabChanged = lastTabIdRef.current !== currentTabId;
    lastTabIdRef.current = currentTabId;
    const hasCh = (id: string) => Boolean(id && activeScopeTab?.channels[id]);

    if (tabChanged) {
      setRange(cursorsReady ? 'cursors' : 'entire');
      setVoltageSel((prev) => ({ ...prev, channelId: guessChannel(channels, 'voltage') }));
      setCurrentSel((prev) => ({ ...prev, channelId: guessChannel(channels, 'current') }));
      setSpeedSel((prev) => ({ ...prev, channelId: guessChannel(channels, 'speed') }));
      setSpeedUnitOverride('auto');
      setInspectField(null);
      setQuickPicked({});
      return;
    }

    setVoltageSel((prev) =>
      prev.channelId && !hasCh(prev.channelId) ? { ...prev, channelId: guessChannel(channels, 'voltage') } : prev
    );
    setCurrentSel((prev) =>
      prev.channelId && !hasCh(prev.channelId) ? { ...prev, channelId: guessChannel(channels, 'current') } : prev
    );
    setSpeedSel((prev) => {
      if (prev.channelId && !hasCh(prev.channelId)) {
        setSpeedUnitOverride('auto');
        return { ...prev, channelId: guessChannel(channels, 'speed') };
      }
      return prev;
    });
  }, [activeScopeTab?.id, channels, cursorsReady, activeScopeTab]);

  useEffect(() => {
    if (!inspectField) return;
    const onDocClick = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setInspectField(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setInspectField(null);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [inspectField]);

  const evaluateField = (
    sel: FieldSelectionState,
    kind: ScopeReadTargetKind
  ) => {
    if (!sel.channelId) {
      return {
        skipped: true,
        valid: true,
        stats: null,
        rawValue: null as number | null,
        converted: null,
        error: undefined as string | undefined,
      };
    }
    const stats = computeScopeChannelQuickStats(activeScopeTab, sel.channelId, range as MeasurementGate);
    if (!stats.valid) {
      return {
        skipped: false,
        valid: false,
        stats,
        rawValue: null,
        converted: null,
        error: stats.error || '当前区间无有效数据。',
      };
    }
    const rawVal = pickScopeStatValue(stats, sel.stat);
    const converted = convertScopeStatToTargetUnit(rawVal, stats.unit, kind, {
      speedUnitOverride: kind === 'speed' ? speedUnitOverride : undefined,
      polePairs,
    });
    if (!converted.valid) {
      return {
        skipped: false,
        valid: false,
        stats,
        rawValue: rawVal,
        converted,
        error: converted.error,
      };
    }
    return {
      skipped: false,
      valid: true,
      stats,
      rawValue: rawVal,
      converted,
      error: undefined,
    };
  };

  const evalV = useMemo(
    () => evaluateField(voltageSel, 'voltage'),
    [activeScopeTab, voltageSel, range]
  );
  const evalI = useMemo(
    () => evaluateField(currentSel, 'current'),
    [activeScopeTab, currentSel, range]
  );
  const evalN = useMemo(
    () => evaluateField(speedSel, 'speed'),
    [activeScopeTab, speedSel, range, speedUnitOverride, polePairs]
  );

  const hasAnySelected = !evalV.skipped || !evalI.skipped || !evalN.skipped;
  const hasAnyError = (!evalV.skipped && !evalV.valid) || (!evalI.skipped && !evalI.valid) || (!evalN.skipped && !evalN.valid);
  const canApply = Boolean(activeScopeTab && channels.length > 0 && hasAnySelected && !hasAnyError);

  const handleApply = () => {
    if (!canApply) return;
    const payload: ScopeAppliedSinglePoint = {};
    const sourceMode = range === 'cursors' ? 'stat_cursors' : 'stat_entire';
    const prefix = mode === 'reverse' ? 'tab2.rev' : 'tab2.fwd';

    if (!evalV.skipped && evalV.valid && evalV.stats && evalV.converted?.value !== null && evalV.converted?.value !== undefined) {
      const q: ScopeFieldQuery = { sourceMode, channelId: voltageSel.channelId, statMetric: voltageSel.stat };
      const target = { kind: 'voltage' as const, targetUnit: 'V', polePairs };
      const res = readScopeFieldValue(activeScopeTab, q, target);
      const binding = createScopeFieldBinding(`${prefix}.vMeas`, q, target, res) || undefined;
      payload.vMeasV = {
        value: Number(evalV.converted.value.toFixed(5)),
        channelName: evalV.stats.channelName,
        stat: voltageSel.stat,
        rangeText: formatTimeRangeSummary(evalV.stats.timeStart, evalV.stats.timeEnd),
        binding,
      };
    }
    if (!evalI.skipped && evalI.valid && evalI.stats && evalI.converted?.value !== null && evalI.converted?.value !== undefined) {
      const q: ScopeFieldQuery = { sourceMode, channelId: currentSel.channelId, statMetric: currentSel.stat };
      const target = { kind: 'current' as const, targetUnit: 'A', polePairs };
      const res = readScopeFieldValue(activeScopeTab, q, target);
      const binding = createScopeFieldBinding(`${prefix}.iBus`, q, target, res) || undefined;
      payload.iBusA = {
        value: Number(evalI.converted.value.toFixed(5)),
        channelName: evalI.stats.channelName,
        stat: currentSel.stat,
        rangeText: formatTimeRangeSummary(evalI.stats.timeStart, evalI.stats.timeEnd),
        binding,
      };
    }
    if (!evalN.skipped && evalN.valid && evalN.stats && evalN.converted?.value !== null && evalN.converted?.value !== undefined) {
      const q: ScopeFieldQuery = {
        sourceMode,
        channelId: speedSel.channelId,
        statMetric: speedSel.stat,
        speedUnitOverride,
      };
      const target = { kind: 'speed' as const, targetUnit: 'RPM', polePairs };
      const res = readScopeFieldValue(activeScopeTab, q, target);
      const binding = createScopeFieldBinding(`${prefix}.nRpm`, q, target, res) || undefined;
      payload.nRpm = {
        value: Number(evalN.converted.value.toFixed(3)),
        channelName: evalN.stats.channelName,
        stat: speedSel.stat,
        rangeText: formatTimeRangeSummary(evalN.stats.timeStart, evalN.stats.timeEnd),
        binding,
      };
    }
    onApply(payload);
  };

  const renderFieldRow = (
    kind: ScopeReadTargetKind,
    label: string,
    subHint: string,
    sel: FieldSelectionState,
    onChangeSel: (next: FieldSelectionState) => void,
    evalRes: ReturnType<typeof evaluateField>
  ) => {
    const selectedCh = sel.channelId ? activeScopeTab?.channels[sel.channelId] : null;
    const selectTitle = selectedCh ? `${selectedCh.name} (${selectedCh.unit || '无单位'})` : '不读取（保留手动值）';
    const isInspectOpen = inspectField === kind;

    const rulerTitle =
      sel.channelId && evalRes.valid && evalRes.stats
        ? formatQuickMeasHoverTooltip({
            metric: sel.stat,
            rawValue: evalRes.rawValue,
            unit: evalRes.stats.unit,
            channelName: evalRes.stats.channelName,
            gateLabel: range === 'cursors' ? '游标区间 X1–X2' : '整段记录',
            convertedText:
              evalRes.converted &&
              (evalRes.converted.scaleFactor !== 1 || evalRes.stats.unit !== evalRes.converted.targetUnit)
                ? `${evalRes.converted.value?.toFixed(kind === 'speed' ? 2 : 4)} ${evalRes.converted.targetUnit}`
                : undefined,
            actionHint: '点击重选快速测量值',
          })
        : '快速查看并选择该通道的最大/最小/平均/平均绝对值';

    return (
      <div className="dyno-well relative rounded-sm border p-2.5 space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-[128px]">
            <div className="text-xs font-medium dyno-text-primary">{label}</div>
            <div className="text-[10px] dyno-text-muted">{subHint}</div>
          </div>

          <div className="flex flex-1 flex-wrap items-center gap-1.5 min-w-[260px]">
            <div className="flex flex-1 items-center gap-1 min-w-[160px]">
              <select
                value={sel.channelId}
                title={selectTitle}
                aria-label={`${label} 通道选择`}
                onChange={(e) => {
                  if (kind === 'speed') setSpeedUnitOverride('auto');
                  setQuickPicked((prev) => ({ ...prev, [kind]: false }));
                  onChangeSel({ ...sel, channelId: e.target.value });
                }}
                className="dyno-input flex-1 min-w-0 rounded-xs border px-2 py-1 font-mono text-xs truncate"
              >
                <option value="" title="不读取（保留手动值）">
                  -- 不读取（保留手动值） --
                </option>
                {channels.map((ch) => {
                  const full = `${ch.name} (${ch.unit || '无单位'})`;
                  return (
                    <option key={ch.id} value={ch.id} title={full}>
                      {full}
                    </option>
                  );
                })}
              </select>

              <button
                type="button"
                disabled={!sel.channelId}
                aria-label={`查看 ${label} 通道快速测量`}
                data-tooltip={rulerTitle}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => setInspectField(isInspectOpen ? null : kind)}
                className={`wvp-quick-meas-btn shrink-0 rounded-xs border p-1.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  sel.channelId && quickPicked[kind] ? 'is-selected' : ''
                }`}
              >
                <Ruler className="h-3.5 w-3.5" />
              </button>
            </div>

            <select
              value={sel.stat}
              disabled={!sel.channelId}
              aria-label={`${label} 统计方式`}
              title={SCOPE_STAT_LABELS[sel.stat]}
              onChange={(e) => onChangeSel({ ...sel, stat: e.target.value as ScopeStatMetric })}
              className="dyno-input rounded-xs border px-2 py-1 text-xs disabled:opacity-50"
            >
              {STAT_OPTIONS.map((opt) => (
                <option key={opt} value={opt} title={SCOPE_STAT_LABELS[opt]}>
                  {SCOPE_STAT_LABELS[opt]}
                </option>
              ))}
            </select>

            {kind === 'speed' && (
              <select
                value={speedUnitOverride}
                disabled={!sel.channelId}
                aria-label="转速通道单位"
                title={
                  speedUnitOverride === 'auto'
                    ? '单位: 自动（按通道单位识别）'
                    : speedUnitOverride === 'rpm'
                    ? 'RPM (机械转速)'
                    : speedUnitOverride === 'krpm'
                    ? 'kRPM (机械转速)'
                    : speedUnitOverride === 'rad_s'
                    ? 'rad/s (机械角速度)'
                    : `电频率 Hz (按极对数 p=${polePairs})`
                }
                onChange={(e) => setSpeedUnitOverride(e.target.value as ScopeSpeedUnitOverride)}
                className="dyno-input rounded-xs border px-1.5 py-1 font-mono text-[11px] disabled:opacity-50"
              >
                <option value="auto" title="自动按通道单位识别">单位: 自动</option>
                <option value="rpm" title="机械转速 RPM">RPM</option>
                <option value="krpm" title="机械转速 kRPM">kRPM</option>
                <option value="rad_s" title="机械角速度 rad/s">rad/s</option>
                <option value="elec_hz" title={`电频率 Hz (按极对数 p=${polePairs})`}>电频率 Hz</option>
              </select>
            )}
          </div>
        </div>

        {/* Preview & Diagnostic line */}
        {!evalRes.skipped && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t dyno-border pt-1.5 font-mono text-[11px] tabular-nums">
            {evalRes.valid && evalRes.stats && evalRes.converted ? (
              <>
                {(() => {
                  const stateFlags: string[] = [];
                  if (selectedCh?.coupling === 'AC') stateFlags.push('AC耦合');
                  if (selectedCh?.inverted) stateFlags.push('反相');
                  const flagText = stateFlags.length > 0 ? ` [${stateFlags.join('·')}]` : '';
                  const rangeStr = formatTimeRangeSummary(evalRes.stats.timeStart, evalRes.stats.timeEnd);
                  const fullTip = `${evalRes.stats.channelName}${flagText} · ${rangeStr}${evalRes.converted.note ? ` · ${evalRes.converted.note}` : ''}`;
                  return (
                    <span className="dyno-text-muted truncate max-w-[65%]" title={fullTip}>
                      源: <span className="dyno-text-secondary">{evalRes.stats.channelName}</span>
                      {flagText && (
                        <span style={{ color: 'var(--warn)' }} className="font-semibold">
                          {flagText}
                        </span>
                      )}{' '}
                      · 区间 {rangeStr}
                      {evalRes.converted.note ? ` · ${evalRes.converted.note}` : ''}
                    </span>
                  );
                })()}
                <span className="dyno-accent-text font-semibold whitespace-nowrap">
                  {formatQuickStatValue(evalRes.rawValue, evalRes.stats.unit)}
                  {evalRes.converted.scaleFactor !== 1 || evalRes.stats.unit !== evalRes.converted.targetUnit
                    ? ` → ${evalRes.converted.value?.toFixed(kind === 'speed' ? 2 : 4)} ${evalRes.converted.targetUnit}`
                    : ''}
                </span>
              </>
            ) : (
              <span className="inline-flex items-center gap-1.5 font-sans text-xs" style={{ color: 'var(--danger)' }}>
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{evalRes.error}</span>
              </span>
            )}
          </div>
        )}

        {/* Quick-Measure Inspect Popover */}
        {isInspectOpen && sel.channelId && evalRes.stats && (
          <div
            ref={popoverRef}
            className="dyno-card absolute right-2 top-11 z-40 w-72 rounded-sm border p-3 shadow-xl space-y-2 text-xs"
          >
            <div className="flex items-start justify-between gap-2 border-b dyno-border pb-1.5">
              <div className="min-w-0">
                <div className="font-mono font-semibold dyno-text-primary truncate" title={evalRes.stats.channelName}>
                  {evalRes.stats.channelName}
                </div>
                <div className="font-mono text-[10px] dyno-text-muted">
                  {range === 'cursors' ? '游标区间 X1–X2' : '整段记录'}
                  {evalRes.stats.valid
                    ? ` · ${formatTimeRangeSummary(evalRes.stats.timeStart, evalRes.stats.timeEnd)}`
                    : ''}
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭快速测量弹层"
                onClick={() => setInspectField(null)}
                className="dyno-text-muted hover:dyno-text-primary cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {evalRes.stats.valid ? (
              <div className="space-y-1.5">
                <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px] tabular-nums">
                  {(['max', 'min', 'average', 'absAverage'] as ScopeStatMetric[]).map((metric) => {
                    const metricVal = pickScopeStatValue(evalRes.stats!, metric);
                    const isSelected = sel.stat === metric;
                    return (
                      <button
                        key={metric}
                        type="button"
                        aria-pressed={isSelected}
                        data-qm-metric={metric}
                        onClick={() => {
                          onChangeSel({ ...sel, stat: metric });
                          setQuickPicked((prev) => ({ ...prev, [kind]: true }));
                          setInspectField(null);
                        }}
                        className={`wvp-quick-meas-option ${isSelected ? 'is-selected' : ''}`}
                      >
                        <div className="flex items-center justify-between gap-1 font-sans text-[10px] dyno-text-muted">
                          <span>{SCOPE_STAT_LABELS[metric]}</span>
                          {isSelected && <Check className="h-3 w-3 dyno-accent-text shrink-0" />}
                        </div>
                        <div className={`font-semibold mt-0.5 ${isSelected ? 'dyno-accent-text' : 'dyno-text-primary'}`}>
                          {formatQuickStatValue(metricVal, evalRes.stats!.unit)}
                        </div>
                      </button>
                    );
                  })}
                </div>
                <div className="text-[10px] dyno-text-muted">点击任意统计项即可直接选用并关闭此窗</div>
              </div>
            ) : (
              <div className="text-[11px]" style={{ color: 'var(--danger)' }}>{evalRes.stats.error}</div>
            )}

            {onOpenScopeMeasure && (
              <button
                type="button"
                onClick={() => {
                  const chId = sel.channelId;
                  setInspectField(null);
                  onOpenScopeMeasure(chId);
                }}
                className="dyno-btn-ghost w-full rounded-xs border px-2.5 py-1 text-[11px] font-medium cursor-pointer"
              >
                在 Measure 中打开此通道
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="dyno-panel rounded-sm border p-3.5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b dyno-border pb-2">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 dyno-accent-text shrink-0" />
          <div>
            <div className="text-xs font-semibold dyno-text-primary">
              从示波器读取单点统计值（{mode === 'reverse' ? '逆向推算' : '正向校验'}）
            </div>
            <div className="text-[11px] dyno-text-muted">
              {activeScopeTab
                ? `当前波形：${activeScopeTab.fileName}（${channels.length} 通道）· 复用示波器时间加权 Measure 口径`
                : '示波器尚未加载波形文件'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="dyno-well flex items-center gap-0.5 rounded-sm border p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setRange('entire')}
              className={`rounded-xs px-2 py-0.5 cursor-pointer ${
                range === 'entire' ? 'dyno-seg-active' : 'dyno-text-muted hover:dyno-text-primary'
              }`}
            >
              整段
            </button>
            <button
              type="button"
              onClick={() => setRange('cursors')}
              className={`rounded-xs px-2 py-0.5 cursor-pointer ${
                range === 'cursors' ? 'dyno-seg-active' : 'dyno-text-muted hover:dyno-text-primary'
              }`}
            >
              游标区间 (X1–X2)
            </button>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭从 Scope 读取面板"
            className="dyno-btn-ghost rounded-xs border p-1 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {!activeScopeTab || channels.length === 0 ? (
        <div className="dyno-alert-warn flex items-center gap-2 rounded-sm border px-3 py-2 text-xs">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>当前示波器无已加载通道，请先切回「示波器」打开 CSV / Excel / LTspice / WFM 波形文件。</span>
        </div>
      ) : (
        <>
          {range === 'cursors' && !cursorsReady && (
            <div className="dyno-alert-warn flex items-center gap-2 rounded-sm border px-3 py-2 text-xs">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>示波器尚未启用有效 X1/X2 游标区间，请先在示波器开启 X / X+Y / 追踪游标，或切换为「整段」。</span>
            </div>
          )}

          <div className="space-y-2">
            {renderFieldRow(
              'voltage',
              '母线电压 V_meas (V)',
              '支持 V / mV / kV 自动换算',
              voltageSel,
              setVoltageSel,
              evalV
            )}
            {renderFieldRow(
              'current',
              mode === 'reverse' ? '母线电流 I_bus (A)' : '实测母线电流 I_bus 参考 (A)',
              mode === 'reverse'
                ? '平均值保留正负号（支持发电制动）；支持 A / mA 自动换算'
                : '不覆盖正算结果，将与正算 I_bus_est 并排对比误差',
              currentSel,
              setCurrentSel,
              evalI
            )}
            {renderFieldRow(
              'speed',
              '电机转速 n (RPM)',
              '平均值保留正负号（支持反转）；支持 RPM / kRPM / rad/s / 电频率 Hz',
              speedSel,
              setSpeedSel,
              evalN
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-[11px] dyno-text-muted">
              点击「应用」后才写入表单输入框，原有手动编辑能力保持不变。
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="dyno-btn-ghost rounded-sm border px-3 py-1 text-xs cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!canApply}
                onClick={handleApply}
                className="dyno-btn-primary inline-flex items-center gap-1.5 rounded-sm px-3.5 py-1 text-xs font-semibold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <Check className="h-3.5 w-3.5" />
                应用到{mode === 'reverse' ? '逆向推算' : '正向校验'}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
