import React, { useEffect, useMemo, useState } from 'react';
import { Check, X } from 'lucide-react';
import type { TabState } from '../../types/models';
import { useScopeFieldBindings } from './ScopeBoundNumberField';
import {
  SCOPE_QUICK_METRICS, SCOPE_RANGE_MODES, SCOPE_STAT_SHORT,
  ScopeFieldBinding, ScopeFieldQuery, ScopeFieldSourceMode, ScopeSpeedUnitOverride,
  ScopeStatMetric, createScopeFieldBinding, formatTimeRangeSummary,
  guessScopeChannelForKind, initialScopeReadMode, readScopeFieldValue, scopeChannelLabel, scopeReadoutRangeLabel, selectableScopeChannels, shareScopeReadRange,
} from '../../modules/scopeReadoutHelper';

export type ScopeAppliedSinglePoint = ScopeFieldBinding[];

interface ScopeSinglePointReaderProps {
  mode: 'reverse' | 'forward';
  activeScopeTab: TabState | null;
  polePairs: number;
  bindings: Record<string, ScopeFieldBinding>;
  onApply: (payload: ScopeAppliedSinglePoint) => void;
  onClose: () => void;
}

const fields = [
  { id: 'vMeas', kind: 'voltage', targetUnit: 'V', precision: 5, label: '母线电压' },
  { id: 'iBus', kind: 'current', targetUnit: 'A', precision: 5, label: '母线电流' },
  { id: 'nRpm', kind: 'speed', targetUnit: 'RPM', precision: 3, label: '转速' },
] as const;
type Field = typeof fields[number];
type Selection = Record<Field['id'], { channelId: string; metric: ScopeStatMetric }>;
let nextGroup = 0;

export const ScopeSinglePointReader: React.FC<ScopeSinglePointReaderProps> = ({
  mode, activeScopeTab, polePairs, bindings, onApply, onClose,
}) => {
  const prefix = mode === 'reverse' ? 'tab2.rev.' : 'tab2.fwd.';
  const channels = useMemo(() => activeScopeTab?.drawOrder.map(id => activeScopeTab.channels[id]).filter(Boolean) || [], [activeScopeTab]);
  const lastBinding = (field: Field) => {
    const binding = bindings[prefix + field.id];
    return binding?.groupId && binding.capturedTabId === activeScopeTab?.id ? binding : undefined;
  };
  const { appliedCursorRange } = useScopeFieldBindings();
  const pickedForTab = Boolean(appliedCursorRange && appliedCursorRange.tabId === activeScopeTab?.id);
  const [sourceMode, setSourceMode] = useState<ScopeFieldSourceMode>(() => pickedForTab
    ? 'stat_cursors' : lastBinding(fields[0])?.query.sourceMode || initialScopeReadMode(activeScopeTab, 'voltage'));
  useEffect(() => {
    if (appliedCursorRange && pickedForTab) setSourceMode('stat_cursors');
  }, [appliedCursorRange, pickedForTab]);

  const [selection, setSelection] = useState<Selection>(() => {
    const init = (field: Field) => ({
      channelId: lastBinding(field)?.query.channelId || guessScopeChannelForKind(channels, field.kind),
      metric: lastBinding(field)?.query.statMetric || 'average',
    });
    return { vMeas: init(fields[0]), iBus: init(fields[1]), nRpm: init(fields[2]) };
  });
  const [speedUnit, setSpeedUnit] = useState<ScopeSpeedUnitOverride>(() => lastBinding(fields[2])?.query.speedUnitOverride || 'auto');
  const rows = useMemo(() => fields.map(field => {
    const selected = selection[field.id];
    const query: ScopeFieldQuery = {
      sourceMode, channelId: selected.channelId, statMetric: selected.metric,
      speedUnitOverride: field.kind === 'speed' ? speedUnit : undefined,
    };
    const target = { kind: field.kind, targetUnit: field.targetUnit, precision: field.precision, polePairs };
    const result = selected.channelId ? readScopeFieldValue(activeScopeTab, query, target) : null;
    const error = result?.error || (field.kind === 'voltage' && result?.value != null && result.value <= 0
      ? '母线电压须大于 0 V' : '');
    const binding = result && !error ? createScopeFieldBinding(prefix + field.id, query, target, result) : null;
    return { field, selected, result, binding, error };
  }), [activeScopeTab, polePairs, prefix, selection, sourceMode, speedUnit]);
  const selectedRows = rows.filter(row => row.selected.channelId);
  const validRows = selectedRows.length > 0 && selectedRows.every(row => row.binding);
  const sameRange = shareScopeReadRange(selectedRows.map(row => row.result?.timeRange));
  const canApply = validRows && sameRange;
  const rangeTexts = [...new Set(selectedRows.flatMap(({ result }) =>
    result?.timeRange ? [formatTimeRangeSummary(...result.timeRange)] : []))];
  const rangeNote = validRows && !sameRange ? '通道有效时间范围不同，请在画布上选共同区间' : rangeTexts[0];
  const update = (id: Field['id'], next: Partial<Selection[Field['id']]>) =>
    setSelection(prev => ({ ...prev, [id]: { ...prev[id], ...next } }));
  const selectClass = 'wvp-scope-select dyno-input w-full min-w-0 rounded-xs border px-1.5 py-1 text-[11px]';

  return (
    <div className="dyno-panel rounded-sm border p-2.5 space-y-2" aria-label="读工况">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold dyno-text-primary">读工况</div>
          <div className="wvp-scope-source" title={activeScopeTab?.fileName}>{activeScopeTab?.fileName || '未加载波形'}</div>
        </div>
        <div className="flex flex-wrap justify-end items-center gap-1.5">
          <select aria-label="工况区间" value={sourceMode} onChange={e => setSourceMode(e.target.value as ScopeFieldSourceMode)} className={selectClass + " !w-auto"}>
            {SCOPE_RANGE_MODES.map(m => <option key={m} value={m}>{scopeReadoutRangeLabel(m)}</option>)}
          </select>
          <button type="button" onClick={onClose} aria-label="关闭读工况" className="wvp-scope-icon-btn">
            <X className="h-3 w-3" />
          </button>
        </div>
      </div>
      {channels.length > 0 && <>
        {rangeNote && <div className="wvp-scope-source">{rangeNote}</div>}
        <div className="space-y-1.5">
          {rows.map(({ field, selected, result, binding, error }) => {
            const label = mode === 'forward' && field.id === 'iBus' ? '实测 Ibus' : field.label;
            const options = selectableScopeChannels(channels, field.kind);
            return (
              <div key={field.id} className="wvp-scope-group-row">
                <div className="text-[11px] dyno-text-secondary">{label}</div>
                <select className={selectClass} aria-label={label + '通道'} value={selected.channelId}
                  title={options.find(ch => ch.id === selected.channelId)?.name}
                  onChange={e => {
                    update(field.id, { channelId: e.target.value });
                    if (field.kind === 'speed') setSpeedUnit('auto');
                  }}>
                  <option value="">跳过</option>
                  {options.map(ch => <option key={ch.id} value={ch.id} title={scopeChannelLabel(ch)}>{scopeChannelLabel(ch)}</option>)}
                </select>
                <select className={selectClass} aria-label={label + '统计项'} value={selected.metric}
                  disabled={!selected.channelId} onChange={e => update(field.id, { metric: e.target.value as ScopeStatMetric })}>
                  {SCOPE_QUICK_METRICS.map(metric => <option key={metric} value={metric}>{SCOPE_STAT_SHORT[metric]}</option>)}
                </select>
                <output className="text-right text-[11px] font-mono tabular-nums dyno-text-primary truncate" title={result?.summary}>
                  {binding ? [binding.capturedValue, binding.target.targetUnit].join(' ') : '—'}
                </output>
                {field.kind === 'speed' && selected.channelId && <details className="wvp-scope-row-note">
                  <summary className="wvp-extra-stats">转速单位</summary>
                  <select className={selectClass} aria-label="工况转速源单位" value={speedUnit}
                    onChange={e => setSpeedUnit(e.target.value as ScopeSpeedUnitOverride)}>
                    <option value="auto">自动识别</option><option value="rpm">RPM</option><option value="krpm">kRPM</option>
                    <option value="rad_s">rad/s</option><option value="elec_hz">电气 Hz</option>
                  </select>
                </details>}
                {error && <div className="wvp-scope-row-note text-[10px]" style={{ color: 'var(--danger)' }}>{error}</div>}
              </div>
            );
          })}
        </div>
        <div className="flex justify-end">
          <button type="button" disabled={!canApply} onClick={() => {
            if (!canApply) return;
            const groupId = 'workpoint-' + ++nextGroup;
            onApply(selectedRows.flatMap(row => row.binding ? [{ ...row.binding, groupId }] : []));
          }} className="dyno-btn-primary inline-flex items-center gap-1 rounded-xs px-2.5 py-1 text-xs disabled:opacity-45 disabled:cursor-not-allowed">
            <Check className="h-3 w-3" />填入 {selectedRows.length} 项
          </button>
        </div>
      </>}
    </div>
  );
};
