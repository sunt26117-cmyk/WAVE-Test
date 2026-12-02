import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, AlertTriangle, Check, RefreshCw, X } from 'lucide-react';
import type { TabState, WaveformChannel } from '../../types/models';
import {
  SCOPE_SOURCE_MODE_LABELS,
  SCOPE_STAT_LABELS,
  ScopeFieldBinding,
  ScopeFieldQuery,
  ScopeFieldSourceMode,
  ScopeFieldTargetSpec,
  ScopeQuickToolAction,
  ScopeReadTargetKind,
  ScopeSpeedUnitOverride,
  ScopeStatMetric,
  createScopeFieldBinding,
  evaluateScopeBindingStatus,
  getDefaultTargetUnit,
  guessScopeChannelForKind,
  hasActiveXCursorPoint,
  hasActiveXCursorWindow,
  hasActiveYCursor,
  readScopeFieldValue,
} from '../../modules/scopeReadoutHelper';
import { SmoothNumberInput } from './SmoothNumberInput';

type ModeGroup = 'measure' | 'cursor_x' | 'cursor_y';

interface RegisteredFieldHandler {
  label: string;
  applyValue: (rawValue: number) => void;
}

export interface ScopeBindingsSummary {
  boundCount: number;
  staleCount: number;
  invalidCount: number;
}

interface ScopeFieldBindingsContextValue {
  activeScopeTab: TabState | null;
  polePairs: number;
  bindings: Record<string, ScopeFieldBinding>;
  liveSync: boolean;
  setLiveSync: (enabled: boolean) => void;
  statusSummary: ScopeBindingsSummary;
  syncAll: (opts?: { silent?: boolean }) => { updated: number; invalid: number };
  setBinding: (fieldId: string, binding: ScopeFieldBinding) => void;
  clearBinding: (fieldId: string) => void;
  clearBindings: (fieldIds: string[]) => void;
  registerFieldHandler: (fieldId: string, handler: RegisteredFieldHandler) => void;
  unregisterFieldHandler: (fieldId: string) => void;
  onOpenScopeTool?: (action: ScopeQuickToolAction, channelId?: string) => void;
  onNotify?: (msg: string) => void;
}

const ScopeFieldBindingsContext = createContext<ScopeFieldBindingsContextValue>({
  activeScopeTab: null,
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
  onOpenScopeTool?: (action: ScopeQuickToolAction, channelId?: string) => void;
  onNotify?: (msg: string) => void;
  children: React.ReactNode;
}

export const ScopeFieldBindingsProvider: React.FC<ScopeFieldBindingsProviderProps> = ({
  activeScopeTab,
  polePairs,
  onOpenScopeTool,
  onNotify,
  children,
}) => {
  const [bindings, setBindings] = useState<Record<string, ScopeFieldBinding>>({});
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
    (opts?: { silent?: boolean }): { updated: number; invalid: number } => {
      const currentBindings = bindingsRef.current;
      let updatedCount = 0;
      let invalidCount = 0;
      let anyBindingChanged = false;
      const nextBindings: Record<string, ScopeFieldBinding> = { ...currentBindings };

      for (const [fieldId, binding] of Object.entries(currentBindings)) {
        const handler = handlersRef.current.get(fieldId);
        if (!handler) continue;
        const evalStatus = evaluateScopeBindingStatus(binding, activeScopeTab, { polePairs });
        if (evalStatus.state === 'invalid' || !evalStatus.currentResult.valid || evalStatus.currentResult.value === null) {
          invalidCount++;
          continue;
        }
        if (evalStatus.state === 'stale' || !opts?.silent) {
          if (evalStatus.state === 'stale') {
            handler.applyValue(evalStatus.currentResult.value);
            const nextBinding = createScopeFieldBinding(fieldId, binding.query, binding.target, evalStatus.currentResult);
            if (nextBinding) {
              nextBindings[fieldId] = nextBinding;
              anyBindingChanged = true;
            }
            updatedCount++;
          }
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
      onOpenScopeTool,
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
      onOpenScopeTool,
      onNotify,
    ]
  );

  return <ScopeFieldBindingsContext.Provider value={ctxValue}>{children}</ScopeFieldBindingsContext.Provider>;
};

export function useScopeFieldBindings(): ScopeFieldBindingsContextValue {
  return useContext(ScopeFieldBindingsContext);
}

export const ScopeBindingsToolbar: React.FC = () => {
  const { liveSync, setLiveSync, statusSummary, syncAll } = useScopeFieldBindings();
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

function getGroupForMode(mode: ScopeFieldSourceMode): ModeGroup {
  if (mode === 'stat_entire' || mode === 'stat_view' || mode === 'stat_cursors') return 'measure';
  if (mode === 'cursor_y1' || mode === 'cursor_y2' || mode === 'cursor_dy') return 'cursor_y';
  return 'cursor_x';
}

const STAT_METRIC_OPTIONS: ScopeStatMetric[] = ['average', 'absAverage', 'rms', 'max', 'min', 'vpp'];
const MEASURE_GATE_MODES: ScopeFieldSourceMode[] = ['stat_entire', 'stat_view', 'stat_cursors'];
const X_CURSOR_MODES: ScopeFieldSourceMode[] = ['cursor_x1', 'cursor_x2', 'cursor_dv', 'cursor_dt'];
const Y_CURSOR_MODES: ScopeFieldSourceMode[] = ['cursor_y1', 'cursor_y2', 'cursor_dy'];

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
    onOpenScopeTool,
    onNotify,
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
  const [statMetric, setStatMetric] = useState<ScopeStatMetric>('average');
  const [speedUnitOverride, setSpeedUnitOverride] = useState<ScopeSpeedUnitOverride>('auto');

  const clampValue = useCallback(
    (raw: number): number => {
      let v = raw;
      if (min !== undefined && v < min) v = min;
      if (max !== undefined && v > max) v = max;
      return v;
    },
    [min, max]
  );

  // Keep latest apply handler registered for window-level Sync All & Live Sync
  const latestOnChangeRef = useRef(onChange);
  latestOnChangeRef.current = onChange;
  const latestClampRef = useRef(clampValue);
  latestClampRef.current = clampValue;

  useEffect(() => {
    registerFieldHandler(fieldId, {
      label,
      applyValue: (rawVal: number) => {
        latestOnChangeRef.current(latestClampRef.current(rawVal));
      },
    });
    return () => {
      unregisterFieldHandler(fieldId);
    };
  }, [fieldId, label, registerFieldHandler, unregisterFieldHandler]);

  const computePopoverPos = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const popW = 348;
    const popH = 330;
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
    if (binding) {
      setSourceMode(binding.query.sourceMode);
      setStatMetric(binding.query.statMetric || 'average');
      setSpeedUnitOverride(binding.query.speedUnitOverride || 'auto');
      const existingValid = binding.query.channelId && activeScopeTab?.channels[binding.query.channelId];
      setChannelId(existingValid ? binding.query.channelId : guessScopeChannelForKind(channels, kind));
    } else {
      let initialMode: ScopeFieldSourceMode = 'stat_entire';
      if (activeScopeTab) {
        if (kind === 'duration' && hasActiveXCursorWindow(activeScopeTab)) {
          initialMode = 'cursor_dt';
        } else if (hasActiveXCursorPoint(activeScopeTab, 'x1')) {
          initialMode = 'cursor_x1';
        } else if (hasActiveYCursor(activeScopeTab)) {
          initialMode = 'cursor_y1';
        }
      }
      setSourceMode(initialMode);
      setStatMetric('average');
      setSpeedUnitOverride('auto');
      setChannelId(guessScopeChannelForKind(channels, kind));
    }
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

  const currentQuery = useMemo<ScopeFieldQuery>(
    () => ({
      sourceMode,
      channelId: sourceMode === 'cursor_dt' ? '' : channelId,
      statMetric,
      speedUnitOverride: kind === 'speed' ? speedUnitOverride : undefined,
    }),
    [sourceMode, channelId, statMetric, kind, speedUnitOverride]
  );

  const previewResult = useMemo(() => {
    if (!open) return null;
    return readScopeFieldValue(activeScopeTab, currentQuery, targetSpec);
  }, [open, activeScopeTab, currentQuery, targetSpec]);

  const handleApplyFromPicker = () => {
    if (!previewResult || !previewResult.valid || previewResult.value === null) return;
    const clamped = clampValue(previewResult.value);
    const nextBinding = createScopeFieldBinding(fieldId, currentQuery, targetSpec, previewResult);
    onChange(clamped);
    if (nextBinding) {
      setBinding(fieldId, nextBinding);
    }
    onNotify?.(`已从示波器读取 ${label} = ${clamped} ${previewResult.targetUnit}（${previewResult.summary}）`);
    setOpen(false);
  };

  const handleManualSyncClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!binding || !evalStatus) return;
    if (evalStatus.state === 'invalid' || !evalStatus.currentResult.valid || evalStatus.currentResult.value === null) {
      openPicker();
      return;
    }
    const clamped = clampValue(evalStatus.currentResult.value);
    const updated = createScopeFieldBinding(fieldId, binding.query, binding.target, evalStatus.currentResult);
    onChange(clamped);
    if (updated) {
      setBinding(fieldId, updated);
    }
    onNotify?.(`已将 ${label} 手动更新为当前光标/示波器值：${clamped} ${evalStatus.currentResult.targetUnit}`);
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

  const handleQuickTool = (action: ScopeQuickToolAction) => {
    setOpen(false);
    onOpenScopeTool?.(action, channelId || undefined);
  };

  const activeGroup = getGroupForMode(sourceMode);
  const switchGroup = (grp: ModeGroup) => {
    if (grp === activeGroup) return;
    if (grp === 'measure') {
      setSourceMode(activeScopeTab && hasActiveXCursorWindow(activeScopeTab) ? 'stat_cursors' : 'stat_entire');
    } else if (grp === 'cursor_x') {
      setSourceMode(kind === 'duration' ? 'cursor_dt' : 'cursor_x1');
    } else {
      setSourceMode('cursor_y1');
    }
  };

  const stateClass =
    evalStatus?.state === 'stale'
      ? 'wvp-scope-input-stale'
      : evalStatus?.state === 'invalid'
      ? 'wvp-scope-input-invalid'
      : evalStatus?.state === 'synced'
      ? 'wvp-scope-input-synced'
      : '';

  const triggerTitle = binding
    ? `当前来源：${binding.capturedSourceSummary}（点击重新选择示波器通道/光标）`
    : `从示波器读取「${label}」（支持 Measure 统计、X/Y 光标及 Math 通道）`;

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

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={`从示波器读取 ${label}`}
            className="wvp-scope-picker-popover space-y-2.5"
            style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-2 border-b pb-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
              <div className="min-w-0">
                <div className="font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                  从示波器读取：{label}
                  <span className="ml-1 font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    ({resolvedUnit})
                  </span>
                </div>
                <div className="font-mono text-[10px] truncate" style={{ color: 'var(--text-muted)' }}>
                  {activeScopeTab
                    ? `${activeScopeTab.fileName} · ${channels.length} 通道`
                    : '示波器尚未加载波形文件'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="关闭读取弹层"
                className="wvp-scope-icon-btn"
                style={{ minWidth: '20px', height: '20px', padding: 0 }}
              >
                <X className="h-3 w-3" />
              </button>
            </div>

            {!activeScopeTab || channels.length === 0 ? (
              <div
                className="wvp-picker-well px-2.5 py-2 flex items-start gap-2"
                style={{ color: 'var(--warn)', borderColor: 'color-mix(in srgb, var(--warn) 45%, transparent)' }}
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>当前示波器无已加载通道，请先在「示波器」打开波形文件，或使用下方工具快捷入口。</span>
              </div>
            ) : (
              <>
                {/* Source group segmented tabs */}
                <div className="wvp-picker-seg" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
                  <button
                    type="button"
                    className="wvp-picker-seg-btn"
                    aria-pressed={activeGroup === 'measure'}
                    onClick={() => switchGroup('measure')}
                  >
                    Measure 统计
                  </button>
                  <button
                    type="button"
                    className="wvp-picker-seg-btn"
                    aria-pressed={activeGroup === 'cursor_x'}
                    onClick={() => switchGroup('cursor_x')}
                  >
                    X 光标
                  </button>
                  <button
                    type="button"
                    className="wvp-picker-seg-btn"
                    aria-pressed={activeGroup === 'cursor_y'}
                    onClick={() => switchGroup('cursor_y')}
                  >
                    Y 光标
                  </button>
                </div>

                {/* Sub-mode buttons */}
                {activeGroup === 'measure' && (
                  <div className="space-y-1.5">
                    <div className="wvp-picker-seg" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
                      {MEASURE_GATE_MODES.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className="wvp-picker-seg-btn"
                          aria-pressed={sourceMode === m}
                          onClick={() => setSourceMode(m)}
                        >
                          {m === 'stat_entire' ? '整段' : m === 'stat_view' ? '视口' : 'X1–X2 区间'}
                        </button>
                      ))}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="shrink-0 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        统计项
                      </span>
                      <select
                        value={statMetric}
                        aria-label="统计方式"
                        onChange={(e) => setStatMetric(e.target.value as ScopeStatMetric)}
                        className="dyno-input flex-1 min-w-0 rounded-xs border px-2 py-1 text-[11px]"
                      >
                        {STAT_METRIC_OPTIONS.map((m) => (
                          <option key={m} value={m}>
                            {SCOPE_STAT_LABELS[m]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                {activeGroup === 'cursor_x' && (
                  <div className="wvp-picker-seg" style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}>
                    {X_CURSOR_MODES.map((m) => (
                      <button
                        key={m}
                        type="button"
                        className="wvp-picker-seg-btn font-mono"
                        aria-pressed={sourceMode === m}
                        title={SCOPE_SOURCE_MODE_LABELS[m]}
                        onClick={() => setSourceMode(m)}
                      >
                        {m === 'cursor_x1' ? 'X1' : m === 'cursor_x2' ? 'X2' : m === 'cursor_dv' ? 'ΔV' : 'ΔT'}
                      </button>
                    ))}
                  </div>
                )}

                {activeGroup === 'cursor_y' && (
                  <div className="wvp-picker-seg" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
                    {Y_CURSOR_MODES.map((m) => (
                      <button
                        key={m}
                        type="button"
                        className="wvp-picker-seg-btn font-mono"
                        aria-pressed={sourceMode === m}
                        title={SCOPE_SOURCE_MODE_LABELS[m]}
                        onClick={() => setSourceMode(m)}
                      >
                        {m === 'cursor_y1' ? 'Y1' : m === 'cursor_y2' ? 'Y2' : 'ΔY'}
                      </button>
                    ))}
                  </div>
                )}

                {/* Channel selector (hidden only for channel-independent ΔT) */}
                {sourceMode !== 'cursor_dt' && (
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                      {activeGroup === 'cursor_y' ? '参考通道' : '波形通道'}
                    </span>
                    <select
                      value={channelId}
                      aria-label="选择示波器波形通道"
                      onChange={(e) => {
                        setChannelId(e.target.value);
                        if (kind === 'speed') setSpeedUnitOverride('auto');
                      }}
                      className="dyno-input flex-1 min-w-0 rounded-xs border px-2 py-1 font-mono text-[11px] truncate"
                    >
                      {channels.map((ch) => {
                        const full = `${ch.name} (${ch.unit || '无单位'})`;
                        return (
                          <option key={ch.id} value={ch.id} title={full}>
                            {full}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                )}

                {/* Speed unit override when reading speed */}
                {kind === 'speed' && sourceMode !== 'cursor_dt' && (
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                      转速换算
                    </span>
                    <select
                      value={speedUnitOverride}
                      aria-label="转速通道单位换算"
                      onChange={(e) => setSpeedUnitOverride(e.target.value as ScopeSpeedUnitOverride)}
                      className="dyno-input flex-1 min-w-0 rounded-xs border px-2 py-1 font-mono text-[11px]"
                    >
                      <option value="auto">自动按通道单位识别</option>
                      <option value="rpm">RPM (机械转速)</option>
                      <option value="krpm">kRPM (×1000)</option>
                      <option value="rad_s">rad/s (机械角速度)</option>
                      <option value="elec_hz">电频率 Hz (按极对数 p={polePairs})</option>
                    </select>
                  </div>
                )}

                {/* Live Readout Preview */}
                <div className="wvp-picker-well px-2.5 py-2 space-y-1 font-mono tabular-nums">
                  {previewResult?.valid && previewResult.value !== null ? (
                    <>
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-sans text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          读取预览
                        </span>
                        <span className="text-sm font-semibold" style={{ color: 'var(--accent)' }}>
                          {previewResult.value} {previewResult.targetUnit}
                        </span>
                      </div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--text-secondary)' }} title={previewResult.summary}>
                        {previewResult.summary}
                        {previewResult.couplingNote && (
                          <span style={{ color: 'var(--warn)' }} className="ml-1 font-semibold">
                            [{previewResult.couplingNote}]
                          </span>
                        )}
                      </div>
                      {previewResult.note && (
                        <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          {previewResult.rawText} → {previewResult.note}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="flex items-start gap-1.5 font-sans text-[11px]" style={{ color: 'var(--danger)' }}>
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                      <span>{previewResult?.error || '当前无法读取有效数值'}</span>
                    </div>
                  )}
                </div>
              </>
            )}

            {/* Quick Scope Tool Jumps */}
            {onOpenScopeTool && (
              <div className="space-y-1">
                <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                  直达示波器工具（写入后已填参数自动冻结，改光标不会误覆盖）：
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <button type="button" className="wvp-picker-tool-btn" onClick={() => handleQuickTool('measure')}>
                    Measure
                  </button>
                  <button type="button" className="wvp-picker-tool-btn font-mono" onClick={() => handleQuickTool('math')}>
                    Math ƒx
                  </button>
                  <button type="button" className="wvp-picker-tool-btn" onClick={() => handleQuickTool('cursor_x')}>
                    X 光标
                  </button>
                  <button type="button" className="wvp-picker-tool-btn" onClick={() => handleQuickTool('cursor_y')}>
                    Y 光标
                  </button>
                  <button type="button" className="wvp-picker-tool-btn" onClick={() => handleQuickTool('cursor_xy')}>
                    X+Y
                  </button>
                </div>
              </div>
            )}

            {/* Footer actions */}
            <div className="flex items-center justify-between gap-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
              {binding ? (
                <button
                  type="button"
                  onClick={() => {
                    clearBinding(fieldId);
                    setOpen(false);
                  }}
                  className="text-[11px] cursor-pointer hover:underline"
                  style={{ color: 'var(--text-muted)' }}
                >
                  解除冻结绑定
                </button>
              ) : (
                <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                  写入后锁定当前快照
                </span>
              )}

              <button
                type="button"
                disabled={!previewResult?.valid || previewResult.value === null}
                onClick={handleApplyFromPicker}
                data-scope-apply-btn={fieldId}
                className="dyno-btn-primary inline-flex items-center gap-1 rounded-xs px-2.5 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <Check className="h-3 w-3" />
                写入此参数
              </button>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
