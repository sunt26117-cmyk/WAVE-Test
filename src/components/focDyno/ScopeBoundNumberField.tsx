import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, AlertTriangle, RefreshCw, X } from 'lucide-react';
import type { TabState, WaveformChannel } from '../../types/models';
import {
  SCOPE_STAT_SHORT,
  ScopeFieldBinding,
  ScopeFieldQuery, ScopeFieldReadResult,
  ScopeFieldSourceMode,
  ScopeFieldTargetSpec,
  ScopeReadTargetKind,
  ScopeSpeedUnitOverride,
  createScopeFieldBinding,
  evaluateScopeBindingStatus,
  getDefaultTargetUnit,
  guessScopeChannelForKind,
  formatTimeRangeSummary, getYCursorReferenceChannel, initialScopeReadMode, isScopeYReadMode, readScopeFieldChoices, scopeBindingLabel, scopeChannelLabel, scopeReadoutRangeLabel, scopeReadoutModes, selectableScopeChannels, shareScopeReadRange,
} from '../../modules/scopeReadoutHelper';
import { SmoothNumberInput } from './SmoothNumberInput';

interface RegisteredFieldHandler {
  label: string;
  applyValue: (rawValue: number) => void;
  acceptsValue?: (rawValue: number) => boolean;
}

export interface ScopeBindingsSummary {
  boundCount: number;
  staleCount: number;
  invalidCount: number;
}

interface ScopeSyncOptions {
  silent?: boolean;
  groupId?: string;
  cursorTab?: TabState;
}

type AppliedCursorRange = { tabId: string } | null;

interface ScopeFieldBindingsContextValue {
  activeScopeTab: TabState | null;
  polePairs: number;
  bindings: Record<string, ScopeFieldBinding>;
  liveSync: boolean;
  setLiveSync: (enabled: boolean) => void;
  statusSummary: ScopeBindingsSummary;
  syncAll: (opts?: ScopeSyncOptions) => { updated: number; invalid: number };
  setBinding: (fieldId: string, binding: ScopeFieldBinding) => void;
  clearBinding: (fieldId: string) => void;
  clearBindings: (fieldIds: string[]) => void;
  registerFieldHandler: (fieldId: string, handler: RegisteredFieldHandler) => void;
  unregisterFieldHandler: (fieldId: string) => void;
  pickScopeRange?: () => void;
  appliedCursorRange: AppliedCursorRange;
  onNotify?: (msg: string) => void;
}

const ScopeFieldBindingsContext = createContext<ScopeFieldBindingsContextValue>({
  activeScopeTab: null,
  appliedCursorRange: null,
  polePairs: 4,
  bindings: {},
  liveSync: false,
  setLiveSync: () => {},
  statusSummary: { boundCount: 0, staleCount: 0, invalidCount: 0 },
  syncAll: () => ({ updated: 0, invalid: 0 }),
  setBinding: () => {},
  clearBinding: () => {},
  clearBindings: () => {},
  registerFieldHandler: () => {},
  unregisterFieldHandler: () => {},
});

export interface ScopeFieldBindingsProviderProps {
  activeScopeTab: TabState | null;
  polePairs: number;
  onPickScopeRange?: (onApply: (tab: TabState) => void) => void;
  onNotify?: (msg: string) => void;
  children: React.ReactNode;
}

export const ScopeFieldBindingsProvider: React.FC<ScopeFieldBindingsProviderProps> = ({
  activeScopeTab,
  polePairs,
  onPickScopeRange,
  onNotify,
  children,
}) => {
  const [bindings, setBindings] = useState<Record<string, ScopeFieldBinding>>({});
  const [appliedCursorRange, setAppliedCursorRange] = useState<AppliedCursorRange>(null);
  const [liveSync, setLiveSyncState] = useState<boolean>(false);
  const [mountedVersion, setMountedVersion] = useState<number>(0);

  const handlersRef = useRef<Map<string, RegisteredFieldHandler>>(new Map());
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;

  const registerFieldHandler = useCallback((fieldId: string, handler: RegisteredFieldHandler) => {
    const existed = handlersRef.current.has(fieldId);
    handlersRef.current.set(fieldId, handler);
    if (!existed) {
      setMountedVersion((v) => v + 1);
    }
  }, []);

  const unregisterFieldHandler = useCallback((fieldId: string) => {
    if (handlersRef.current.delete(fieldId)) {
      setMountedVersion((v) => v + 1);
    }
  }, []);

  const setBinding = useCallback((fieldId: string, binding: ScopeFieldBinding) => {
    setBindings((prev) => ({ ...prev, [fieldId]: binding }));
  }, []);

  const clearBinding = useCallback((fieldId: string) => {
    setBindings((prev) => {
      if (!(fieldId in prev)) return prev;
      const next = { ...prev };
      delete next[fieldId];
      return next;
    });
  }, []);

  const clearBindings = useCallback((fieldIds: string[]) => {
    setBindings((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of fieldIds) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const statusSummary = useMemo<ScopeBindingsSummary>(() => {
    void mountedVersion;
    let boundCount = 0;
    let staleCount = 0;
    let invalidCount = 0;
    for (const [fieldId, binding] of Object.entries(bindings)) {
      if (!handlersRef.current.has(fieldId)) continue;
      boundCount++;
      const status = evaluateScopeBindingStatus(binding, activeScopeTab, { polePairs });
      if (status.state === 'stale') staleCount++;
      else if (status.state === 'invalid') invalidCount++;
    }
    return { boundCount, staleCount, invalidCount };
  }, [bindings, activeScopeTab, polePairs, mountedVersion]);

  const syncAll = useCallback(
    (opts?: ScopeSyncOptions): { updated: number; invalid: number } => {
      const currentBindings = bindingsRef.current;
      let updatedCount = 0;
      let invalidCount = 0;
      let anyBindingChanged = false;
      const nextBindings: Record<string, ScopeFieldBinding> = { ...currentBindings };

      const groups = new Map<string, { binding: ScopeFieldBinding; handler: RegisteredFieldHandler }[]>();
      for (const binding of Object.values(currentBindings)) {
        if (opts?.groupId && binding.groupId !== opts.groupId) continue;
        if (opts?.cursorTab && (binding.capturedTabId !== opts.cursorTab.id ||
          !['stat_cursors', 'cursor_x1', 'cursor_x2', 'cursor_dt', 'cursor_dv'].includes(binding.query.sourceMode))) continue;
        const handler = handlersRef.current.get(binding.fieldId);
        if (!handler) continue;
        const key = binding.groupId || binding.fieldId;
        const members = groups.get(key) || [];
        members.push({ binding, handler });
        groups.set(key, members);
      }

      for (const members of groups.values()) {
        const evaluated = members.map(member => ({
          ...member,
          evaluation: evaluateScopeBindingStatus(member.binding, opts?.cursorTab ?? activeScopeTab, { polePairs }),
        }));
        if (evaluated.some(({ handler, evaluation }) => {
          const { valid, value } = evaluation.currentResult;
          return !valid || value === null || handler.acceptsValue?.(value) === false;
        }) || !shareScopeReadRange(evaluated.map(({ evaluation }) => evaluation.currentResult.timeRange))) {
          invalidCount += members.length;
          continue;
        }
        if (!evaluated.some(({ evaluation }) => evaluation.state === 'stale')) continue;

        for (const { binding, handler, evaluation } of evaluated) {
          const next = createScopeFieldBinding(binding.fieldId, binding.query, binding.target, evaluation.currentResult);
          if (!next) continue;
          handler.applyValue(next.capturedValue);
          nextBindings[binding.fieldId] = { ...next, groupId: binding.groupId };
          anyBindingChanged = true;
          updatedCount++;
        }
      }

      if (anyBindingChanged) {
        setBindings(nextBindings);
      }

      if (!opts?.silent) {
        if (updatedCount > 0 && invalidCount > 0) {
          onNotify?.(`已一键更新 ${updatedCount} 项参数（另有 ${invalidCount} 项来源失效，已保留原值）`);
        } else if (updatedCount > 0) {
          onNotify?.(`已一键更新 ${updatedCount} 项参数到当前示波器状态`);
        } else if (invalidCount > 0) {
          onNotify?.(`有 ${invalidCount} 项绑定来源当前失效（如光标已关闭），已保留冻结值`);
        } else {
          onNotify?.('当前所有已绑定参数均已与示波器最新状态一致');
        }
      }

      return { updated: updatedCount, invalid: invalidCount };
    },
    [activeScopeTab, polePairs, onNotify]
  );

  const setLiveSync = useCallback(
    (enabled: boolean) => {
      setLiveSyncState(enabled);
      if (enabled) {
        onNotify?.('已开启实时更新：已绑定参数将随示波器光标/视图变化自动同步');
      } else {
        onNotify?.('已关闭实时更新：已绑定参数将保持冻结，差异处以警示色提醒');
      }
    },
    [onNotify]
  );

  // Auto-sync mounted bound fields whenever liveSync is enabled and Scope state/cursors change
  useEffect(() => {
    if (!liveSync) return;
    syncAll({ silent: true });
  }, [liveSync, activeScopeTab, polePairs, mountedVersion, syncAll]);

  const pickScopeRange = useCallback(() => {
    onPickScopeRange?.(tab => {
      const { updated, invalid } = syncAll({ cursorTab: tab, silent: true });
      setAppliedCursorRange({ tabId: tab.id });
      if (updated > 0) onNotify?.('已应用光标区间 · 更新 ' + updated + ' 项');
      if (invalid > 0) onNotify?.('有 ' + invalid + ' 项无法读取，保留原值');
    });
  }, [onPickScopeRange, onNotify, syncAll]);

  const ctxValue = useMemo<ScopeFieldBindingsContextValue>(
    () => ({
      activeScopeTab,
      polePairs,
      bindings,
      liveSync,
      setLiveSync,
      statusSummary,
      syncAll,
      setBinding,
      clearBinding,
      clearBindings,
      registerFieldHandler,
      unregisterFieldHandler,
      pickScopeRange,
      appliedCursorRange,
      onNotify,
    }),
    [
      activeScopeTab,
      polePairs,
      bindings,
      liveSync,
      setLiveSync,
      statusSummary,
      syncAll,
      setBinding,
      clearBinding,
      clearBindings,
      registerFieldHandler,
      unregisterFieldHandler,
      pickScopeRange,
      appliedCursorRange,
      onNotify,
    ]
  );

  return <ScopeFieldBindingsContext.Provider value={ctxValue}>{children}</ScopeFieldBindingsContext.Provider>;
};

export function useScopeFieldBindings(): ScopeFieldBindingsContextValue {
  return useContext(ScopeFieldBindingsContext);
}

export const ScopeBindingsToolbar: React.FC = () => {
  const { activeScopeTab, liveSync, setLiveSync, statusSummary, syncAll, pickScopeRange } = useScopeFieldBindings();
  const { boundCount, staleCount, invalidCount } = statusSummary;
  const hasStale = staleCount > 0;

  const btnTitle =
    boundCount === 0
      ? '尚无从示波器读取并绑定的参数'
      : hasStale
      ? `有 ${staleCount} 项参数与当前示波器光标/视图不一致，点击一键更新全部绑定参数`
      : invalidCount > 0
      ? `有 ${invalidCount} 项参数来源当前失效（如光标已关闭）；点击尝试刷新其余绑定参数`
      : `当前 ${boundCount} 项绑定参数已同步，点击可手动重新同步`;

  return (
    <div className="wvp-scope-bulk-bar" data-scope-bulk-bar="foc">
      <button type="button" disabled={!activeScopeTab?.drawOrder.length} onClick={pickScopeRange}
        className="wvp-scope-sync-all-btn" data-foc-pick-range title="在波形画布拖动光标">
        画布取光标
      </button>
      <button
        type="button"
        disabled={boundCount === 0}
        onClick={() => syncAll({ silent: false })}
        title={btnTitle}
        data-scope-sync-all="foc"
        className={`wvp-scope-sync-all-btn ${
          hasStale ? 'is-stale' : boundCount > 0 ? 'is-synced' : ''
        }`}
      >
        {hasStale && (
          <span className="text-[10px] leading-none" aria-hidden="true">
            ▲
          </span>
        )}
        <RefreshCw className="h-3 w-3 shrink-0" />
        <span>{hasStale ? `一键更新 (${staleCount})` : '一键更新'}</span>
      </button>

      <label
        className={`wvp-scope-live-toggle ${liveSync ? 'is-active' : ''}`}
        title={
          liveSync
            ? '实时更新已开启：移动示波器光标或缩放视图时，所有已绑定参数将自动跟随更新'
            : '勾选后，已绑定参数将随示波器光标/视图变化实时自动更新；未勾选时保持冻结并在偏差时高亮提示'
        }
      >
        <input
          type="checkbox"
          checked={liveSync}
          onChange={(e) => setLiveSync(e.target.checked)}
          data-scope-live-sync="foc"
        />
        <span>实时更新</span>
      </label>
    </div>
  );
};

export interface ScopeBoundNumberFieldProps {
  fieldId: string;
  label: string;
  kind: ScopeReadTargetKind;
  targetUnit?: string;
  value: number;
  onChange: (val: number) => void;
  step?: number;
  min?: number;
  max?: number;
  precision?: number;
  className?: string;
  wrapClassName?: string;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
}

export const ScopeBoundNumberField: React.FC<ScopeBoundNumberFieldProps> = ({
  fieldId,
  label,
  kind,
  targetUnit,
  value,
  onChange,
  step = 1,
  min,
  max,
  precision,
  className = '',
  wrapClassName = '',
  placeholder,
  ariaLabel,
  disabled = false,
}) => {
  const {
    activeScopeTab,
    polePairs,
    bindings,
    setBinding,
    clearBinding,
    registerFieldHandler,
    unregisterFieldHandler,
    syncAll,
  } = useScopeFieldBindings();

  const binding = bindings[fieldId];
  const resolvedUnit = targetUnit || getDefaultTargetUnit(kind);

  const channels = useMemo<WaveformChannel[]>(() => {
    if (!activeScopeTab) return [];
    return activeScopeTab.drawOrder.map((id) => activeScopeTab.channels[id]).filter(Boolean);
  }, [activeScopeTab]);

  const targetSpec = useMemo<ScopeFieldTargetSpec>(
    () => ({
      kind,
      targetUnit: resolvedUnit,
      polePairs,
      precision,
    }),
    [kind, resolvedUnit, polePairs, precision]
  );

  const evalStatus = useMemo(() => {
    if (!binding) return null;
    return evaluateScopeBindingStatus(binding, activeScopeTab, { polePairs });
  }, [binding, activeScopeTab, polePairs]);

  // Popover state
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const [sourceMode, setSourceMode] = useState<ScopeFieldSourceMode>('stat_entire');
  const [channelId, setChannelId] = useState<string>('');
  const [speedUnitOverride, setSpeedUnitOverride] = useState<ScopeSpeedUnitOverride>('auto');

  const acceptsValue = (value: number) => (min === undefined || value >= min) && (max === undefined || value <= max);
  const latestOnChangeRef = useRef(onChange);
  latestOnChangeRef.current = onChange;
  const acceptsValueRef = useRef(acceptsValue);
  acceptsValueRef.current = acceptsValue;

  useEffect(() => {
    registerFieldHandler(fieldId, {
      label,
      acceptsValue: value => acceptsValueRef.current(value),
      applyValue: value => latestOnChangeRef.current(value),
    });
    return () => unregisterFieldHandler(fieldId);
  }, [fieldId, label, registerFieldHandler, unregisterFieldHandler]);

  const computePopoverPos = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const popW = popoverRef.current?.offsetWidth || Math.min(348, window.innerWidth - 16);
    const popH = popoverRef.current?.offsetHeight || 255;
    let left = rect.right - popW;
    if (left < 8) left = Math.max(8, rect.left);
    if (left + popW > window.innerWidth - 8) left = Math.max(8, window.innerWidth - popW - 8);
    let top = rect.bottom + 6;
    if (top + popH > window.innerHeight - 8 && rect.top - popH - 6 > 8) {
      top = rect.top - popH - 6;
    } else if (top + popH > window.innerHeight - 8) {
      top = Math.max(8, window.innerHeight - popH - 8);
    }
    setPos({ top, left });
  }, []);

  const openPicker = useCallback(() => {
    if (disabled) return;
    const previous = binding?.capturedTabId === activeScopeTab?.id ? binding : undefined;
    setSourceMode(previous && scopeReadoutModes(kind).includes(previous.query.sourceMode)
      ? previous.query.sourceMode : initialScopeReadMode(activeScopeTab, kind));
    setSpeedUnitOverride(previous?.query.speedUnitOverride ?? 'auto');
    setChannelId(previous?.query.channelId && activeScopeTab?.channels[previous.query.channelId]
      ? previous.query.channelId : guessScopeChannelForKind(channels, kind));
    computePopoverPos();
    setOpen(true);
  }, [disabled, binding, activeScopeTab, channels, kind, computePopoverPos]);

  useEffect(() => {
    if (!open) return;
    const onDocPointer = (e: MouseEvent) => {
      const t = e.target as Node;
      if (popoverRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onReposition = () => computePopoverPos();
    document.addEventListener('mousedown', onDocPointer);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      document.removeEventListener('mousedown', onDocPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, computePopoverPos]);

  // Keep selected channel valid if tab updates while popover is open
  useEffect(() => {
    if (!open || sourceMode === 'cursor_dt') return;
    if (channelId && activeScopeTab?.channels[channelId]) return;
    setChannelId(guessScopeChannelForKind(channels, kind));
  }, [open, sourceMode, channelId, activeScopeTab, channels, kind]);

  const yReference = isScopeYReadMode(sourceMode) ? getYCursorReferenceChannel(activeScopeTab) : null;
  const channelOptions = selectableScopeChannels(channels, kind);

  const currentQuery = useMemo<ScopeFieldQuery>(
    () => ({
      sourceMode,
      channelId: yReference?.id ?? (sourceMode === 'cursor_dt' ? '' : channelId),
      speedUnitOverride: kind === 'speed' ? speedUnitOverride : undefined,
    }),
    [sourceMode, channelId, kind, speedUnitOverride, yReference]
  );

  const choices = useMemo(() => open ? readScopeFieldChoices(activeScopeTab, currentQuery, targetSpec) : [],
    [open, activeScopeTab, currentQuery, targetSpec]);

  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (!open || !popover) return;
    computePopoverPos();
    const observer = new ResizeObserver(computePopoverPos);
    observer.observe(popover);
    return () => observer.disconnect();
  }, [open, computePopoverPos]);

  useEffect(() => {
    setOpen(false);
  }, [activeScopeTab?.id]);

  const handleApplyFromPicker = (query: ScopeFieldQuery, result: ScopeFieldReadResult) => {
    if (!result.valid || result.value === null || !acceptsValue(result.value)) return;
    const nextBinding = createScopeFieldBinding(fieldId, query, targetSpec, result);
    if (!nextBinding) return;
    onChange(result.value);
    setBinding(fieldId, nextBinding);
    setOpen(false);
  };

  const handleManualSyncClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!binding || !evalStatus) return;
    const result = evalStatus.currentResult;
    if (!result.valid || result.value === null || !acceptsValue(result.value)) {
      openPicker();
      return;
    }
    if (binding.groupId) {
      syncAll({ groupId: binding.groupId });
      return;
    }
    handleApplyFromPicker(binding.query, result);
  };

  const handleTriggerClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (open) {
      setOpen(false);
    } else {
      openPicker();
    }
  };

  const handleManualInputChange = (val: number) => {
    if (binding) {
      clearBinding(fieldId);
    }
    onChange(val);
  };

  const modeOption = (mode: ScopeFieldSourceMode) => <option key={mode} value={mode}>{scopeReadoutRangeLabel(mode, kind)}</option>;
  const card = ({ query, result }: typeof choices[number]) => {
    const canPick = result.valid && result.value !== null && acceptsValue(result.value);
    return (
      <button key={query.statMetric || query.sourceMode} type="button" className="wvp-quick-meas-option"
        disabled={!canPick} onClick={() => handleApplyFromPicker(query, result)}
        title={canPick ? [result.summary, result.couplingNote, result.note].filter(Boolean).join(' · ') : result.error || '超出参数范围'}>
        <span className="block text-fg-muted">{query.statMetric ? SCOPE_STAT_SHORT[query.statMetric] : '填入'}</span>
        <strong className="font-mono">{canPick ? [result.value, result.targetUnit].join(' ') : '—'}</strong>
      </button>
    );
  };
  const first = choices[0]?.result;
  const rangeNote = first?.timeRange ? formatTimeRangeSummary(...first.timeRange) : first?.valid ? first.summary : first?.error;
  const selectClass = 'wvp-scope-select dyno-input w-full min-w-0 rounded-xs border px-2 py-1 text-[11px]';

  const stateClass =
    evalStatus?.state === 'stale'
      ? 'wvp-scope-input-stale'
      : evalStatus?.state === 'invalid'
      ? 'wvp-scope-input-invalid'
      : evalStatus?.state === 'synced'
      ? 'wvp-scope-input-synced'
      : '';

  const triggerTitle = binding ? scopeBindingLabel(binding) : '波形取值';

  return (
    <div
      className={`wvp-scope-field-wrap ${wrapClassName}`}
      data-scope-field-id={fieldId}
      data-scope-state={evalStatus?.state ?? 'unbound'}
    >
      <SmoothNumberInput
        value={value}
        onChange={handleManualInputChange}
        step={step}
        min={min}
        max={max}
        precision={precision}
        placeholder={placeholder}
        ariaLabel={ariaLabel || label}
        disabled={disabled}
        className={`${className} ${stateClass}`.trim()}
      />

      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={handleTriggerClick}
        title={triggerTitle}
        aria-label={`从示波器读取 ${label}`}
        aria-expanded={open}
        data-scope-picker-btn={fieldId}
        className={`wvp-scope-icon-btn ${binding && evalStatus?.state === 'synced' ? 'is-synced' : ''}`}
      >
        <Activity className="h-3 w-3 shrink-0" />
      </button>

      {binding && evalStatus && evalStatus.state !== 'synced' && (
        <button
          type="button"
          disabled={disabled}
          onClick={handleManualSyncClick}
          title={evalStatus.tooltip}
          aria-label={`更新 ${label} 为当前示波器光标值`}
          data-scope-sync-btn={fieldId}
          data-scope-sync-state={evalStatus.state}
          className={`wvp-scope-icon-btn ${
            evalStatus.state === 'stale' ? 'is-stale' : 'is-invalid'
          }`}
        >
          {evalStatus.state === 'stale' && (
            <span className="text-[9px] leading-none" aria-hidden="true">
              ▲
            </span>
          )}
          {evalStatus.state === 'invalid' ? (
            <AlertTriangle className="h-3 w-3 shrink-0" strokeWidth={2.3} />
          ) : (
            <RefreshCw className="h-3 w-3 shrink-0" strokeWidth={2.3} />
          )}
        </button>
      )}

      {binding && <span className="wvp-scope-source" title={scopeBindingLabel(binding)}>{scopeBindingLabel(binding)}</span>}

      {open && createPortal(
        <div ref={popoverRef} role="dialog" aria-label={'从示波器读取 ' + label}
          className="wvp-scope-picker-popover space-y-2" style={pos}
          onMouseDown={e => e.stopPropagation()}>
          <div className="flex items-start justify-between gap-2 border-b border-line pb-1.5">
            <div className="min-w-0">
              <div className="font-semibold truncate">{label}</div>
              <div className="wvp-scope-source" title={activeScopeTab?.fileName}>{activeScopeTab?.fileName || '未加载波形'}</div>
            </div>
            <button type="button" className="wvp-scope-icon-btn" aria-label="关闭读取" onClick={() => setOpen(false)}>
              <X className="h-3 w-3" />
            </button>
          </div>
          {channels.length > 0 && <>
            <div className="wvp-scope-picker-controls">
              <select aria-label="取值范围" value={sourceMode} className={selectClass}
                onChange={e => setSourceMode(e.target.value as ScopeFieldSourceMode)}>
                {scopeReadoutModes(kind).map(modeOption)}
              </select>
              {yReference ? <div className="wvp-scope-source self-center">{scopeChannelLabel(yReference)}</div> : sourceMode !== 'cursor_dt' && (
                <select aria-label="波形通道" value={channelId} className={selectClass} onChange={e => setChannelId(e.target.value)}>
                  <option value="">选择通道</option>
                  {channelOptions.map(ch => <option key={ch.id} value={ch.id} title={scopeChannelLabel(ch)}>{scopeChannelLabel(ch)}</option>)}
                </select>
              )}
            </div>
            {rangeNote && <div className="wvp-scope-source">{rangeNote}</div>}
            {kind === 'speed' && channelId && <select aria-label="转速源单位" className={selectClass}
              value={speedUnitOverride} onChange={e => setSpeedUnitOverride(e.target.value as ScopeSpeedUnitOverride)}>
              <option value="auto">自动识别转速单位</option>
              <option value="rpm">RPM</option><option value="krpm">kRPM</option>
              <option value="rad_s">rad/s</option><option value="elec_hz">电气 Hz</option>
            </select>}
            <div className="wvp-quick-stat-grid">{choices.slice(0, 4).map(card)}</div>
            {choices.length > 4 && <details>
              <summary className="wvp-extra-stats">更多统计</summary>
              <div className="wvp-quick-stat-grid mt-1">{choices.slice(4).map(card)}</div>
            </details>}
          </>}
          <div className="flex items-center gap-2">
            {binding && <button type="button" className="wvp-extra-stats" onClick={() => {
              clearBinding(fieldId);
              setOpen(false);
            }}>清除来源</button>}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
