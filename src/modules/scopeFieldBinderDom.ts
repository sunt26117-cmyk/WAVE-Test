import type { TabState, WaveformChannel } from '../types/models';
import { escapeHtml } from '../utils/html';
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
} from './scopeReadoutHelper';

type ModeGroup = 'measure' | 'cursor_x' | 'cursor_y';

export interface DomScopeFieldSpec {
  label: string;
  kind: ScopeReadTargetKind;
  targetUnit?: string;
  precision?: number;
  polePairs?: number;
}

export interface ScopeFieldBinderDomOptions {
  getActiveTab: () => TabState | null;
  onOpenScopeTool?: (action: ScopeQuickToolAction, channelId?: string) => void;
  onNotify?: (msg: string, level?: 'info' | 'warn' | 'error') => void;
}

export interface DomScopeStatusSummary {
  boundCount: number;
  staleCount: number;
  invalidCount: number;
}

interface AttachedFieldEntry {
  fieldId: string;
  input: HTMLInputElement;
  wrap: HTMLDivElement;
  pickerBtn: HTMLButtonElement;
  syncBtn: HTMLButtonElement;
  spec: DomScopeFieldSpec;
  binding: ScopeFieldBinding | null;
  suppressManualClear: boolean;
}

const STAT_METRIC_OPTIONS: ScopeStatMetric[] = ['average', 'absAverage', 'rms', 'max', 'min', 'vpp'];
const MEASURE_GATE_MODES: ScopeFieldSourceMode[] = ['stat_entire', 'stat_view', 'stat_cursors'];
const X_CURSOR_MODES: ScopeFieldSourceMode[] = ['cursor_x1', 'cursor_x2', 'cursor_dv', 'cursor_dt'];
const Y_CURSOR_MODES: ScopeFieldSourceMode[] = ['cursor_y1', 'cursor_y2', 'cursor_dy'];

const ICON_ACTIVITY =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>';
const ICON_REFRESH =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>';
const ICON_ALERT =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
const ICON_CLOSE =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
const ICON_CHECK =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

function getGroupForMode(mode: ScopeFieldSourceMode): ModeGroup {
  if (mode === 'stat_entire' || mode === 'stat_view' || mode === 'stat_cursors') return 'measure';
  if (mode === 'cursor_y1' || mode === 'cursor_y2' || mode === 'cursor_dy') return 'cursor_y';
  return 'cursor_x';
}

export class ScopeFieldBinderDom {
  private opts: ScopeFieldBinderDomOptions;
  private fields: Map<string, AttachedFieldEntry> = new Map();
  private popoverEl: HTMLDivElement | null = null;
  private openFieldId: string | null = null;

  // Window-level bulk controls
  private liveSync: boolean = false;
  private syncAllBtn: HTMLButtonElement | null = null;
  private liveSyncChk: HTMLInputElement | null = null;
  private liveSyncLabel: HTMLLabelElement | null = null;

  // Active popover draft state
  private draftMode: ScopeFieldSourceMode = 'stat_entire';
  private draftChannelId: string = '';
  private draftStatMetric: ScopeStatMetric = 'average';
  private draftSpeedUnitOverride: ScopeSpeedUnitOverride = 'auto';

  private onSyncEvent = () => {
    this.refreshAllStatuses();
  };

  private onDocPointerDown = (e: MouseEvent) => {
    if (!this.openFieldId || !this.popoverEl) return;
    const entry = this.fields.get(this.openFieldId);
    const target = e.target as Node;
    if (this.popoverEl.contains(target) || entry?.pickerBtn.contains(target)) return;
    this.closePopover();
  };

  private onDocKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this.openFieldId) {
      this.closePopover();
    }
  };

  private onReposition = () => {
    if (this.openFieldId) {
      this.positionPopover();
    }
  };

  constructor(opts: ScopeFieldBinderDomOptions) {
    this.opts = opts;
    window.addEventListener('wvp-scope-hud-sync', this.onSyncEvent);
    window.addEventListener('wvp-scope-cursor-sync', this.onSyncEvent);
    document.addEventListener('mousedown', this.onDocPointerDown);
    document.addEventListener('keydown', this.onDocKeyDown);
    window.addEventListener('resize', this.onReposition);
    window.addEventListener('scroll', this.onReposition, true);
  }

  public bindToolbarControls(syncAllBtnId: string, liveSyncChkId: string): void {
    this.syncAllBtn = document.getElementById(syncAllBtnId) as HTMLButtonElement | null;
    this.liveSyncChk = document.getElementById(liveSyncChkId) as HTMLInputElement | null;
    this.liveSyncLabel = (this.liveSyncChk?.closest('label') as HTMLLabelElement | null) || null;

    if (this.syncAllBtn) {
      this.syncAllBtn.addEventListener('click', () => {
        this.syncAll(false);
      });
    }

    if (this.liveSyncChk) {
      this.liveSyncChk.checked = this.liveSync;
      this.liveSyncChk.addEventListener('change', () => {
        this.setLiveSync(Boolean(this.liveSyncChk?.checked));
      });
    }

    this.renderToolbarState();
  }

  public isLiveSync(): boolean {
    return this.liveSync;
  }

  public setLiveSync(enabled: boolean): void {
    this.liveSync = enabled;
    if (this.liveSyncChk) {
      this.liveSyncChk.checked = enabled;
    }
    if (enabled) {
      const res = this.syncAll(true);
      this.opts.onNotify?.(
        res.updated > 0
          ? `已开启实时更新并同步 ${res.updated} 项参数（后续将随示波器光标/视图自动更新）`
          : '已开启实时更新：已绑定参数将随示波器光标/视图变化自动同步',
        'info'
      );
    } else {
      this.opts.onNotify?.('已关闭实时更新：已绑定参数将保持冻结，差异处以警示色提醒', 'info');
    }
    this.renderToolbarState();
  }

  public getStatusSummary(): DomScopeStatusSummary {
    const tab = this.opts.getActiveTab();
    let boundCount = 0;
    let staleCount = 0;
    let invalidCount = 0;
    for (const entry of this.fields.values()) {
      if (!entry.binding) continue;
      boundCount++;
      const status = evaluateScopeBindingStatus(entry.binding, tab);
      if (status.state === 'stale') staleCount++;
      else if (status.state === 'invalid') invalidCount++;
    }
    return { boundCount, staleCount, invalidCount };
  }

  public syncAll(silent = false): { updated: number; invalid: number } {
    const tab = this.opts.getActiveTab();
    let updated = 0;
    let invalid = 0;

    for (const entry of this.fields.values()) {
      if (!entry.binding) continue;
      const evalStatus = evaluateScopeBindingStatus(entry.binding, tab);
      if (evalStatus.state === 'invalid' || !evalStatus.currentResult.valid || evalStatus.currentResult.value === null) {
        invalid++;
        this.renderFieldStatus(entry);
        continue;
      }
      if (evalStatus.state === 'stale') {
        const clamped = this.clampToInputBounds(entry.input, evalStatus.currentResult.value);
        const nextBinding = createScopeFieldBinding(
          entry.fieldId,
          entry.binding.query,
          entry.binding.target,
          evalStatus.currentResult
        );
        this.writeValueToInput(entry, clamped);
        if (nextBinding) {
          entry.binding = nextBinding;
        }
        updated++;
      }
      this.renderFieldStatus(entry);
    }

    this.renderToolbarState();

    if (!silent) {
      if (updated > 0 && invalid > 0) {
        this.opts.onNotify?.(`已一键更新 ${updated} 项参数（另有 ${invalid} 项来源失效，已保留原值）`, 'info');
      } else if (updated > 0) {
        this.opts.onNotify?.(`已一键更新 ${updated} 项参数到当前示波器状态`, 'info');
      } else if (invalid > 0) {
        this.opts.onNotify?.(`有 ${invalid} 项绑定来源当前失效（如光标已关闭），已保留冻结值`, 'warn');
      } else {
        this.opts.onNotify?.('当前所有已绑定参数均已与示波器最新状态一致', 'info');
      }
    }

    return { updated, invalid };
  }

  public attachField(inputId: string, spec: DomScopeFieldSpec): boolean {
    if (this.fields.has(inputId)) return true;
    const input = document.getElementById(inputId) as HTMLInputElement | null;
    if (!input || !input.parentElement) return false;

    const wrap = document.createElement('div');
    wrap.className = 'wvp-scope-field-wrap';
    wrap.dataset.scopeFieldId = inputId;
    wrap.dataset.scopeState = 'unbound';

    input.parentElement.insertBefore(wrap, input);
    wrap.appendChild(input);

    const pickerBtn = document.createElement('button');
    pickerBtn.type = 'button';
    pickerBtn.className = 'wvp-scope-icon-btn';
    pickerBtn.dataset.scopePickerBtn = inputId;
    pickerBtn.setAttribute('aria-label', `从示波器读取 ${spec.label}`);
    pickerBtn.title = `从示波器读取「${spec.label}」（支持 Measure 统计、X/Y 光标及 Math 通道）`;
    pickerBtn.innerHTML = ICON_ACTIVITY;

    const syncBtn = document.createElement('button');
    syncBtn.type = 'button';
    syncBtn.className = 'wvp-scope-icon-btn hidden';
    syncBtn.hidden = true;
    syncBtn.dataset.scopeSyncBtn = inputId;
    syncBtn.setAttribute('aria-label', `更新 ${spec.label} 为当前示波器光标值`);
    syncBtn.innerHTML = ICON_REFRESH;

    wrap.appendChild(pickerBtn);
    wrap.appendChild(syncBtn);

    const entry: AttachedFieldEntry = {
      fieldId: inputId,
      input,
      wrap,
      pickerBtn,
      syncBtn,
      spec,
      binding: null,
      suppressManualClear: false,
    };

    input.addEventListener('input', () => {
      if (entry.suppressManualClear) return;
      if (entry.binding) {
        entry.binding = null;
        this.renderFieldStatus(entry);
        this.renderToolbarState();
      }
    });

    pickerBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.openFieldId === inputId) {
        this.closePopover();
      } else {
        this.openPopover(entry);
      }
    });

    syncBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.handleManualSync(entry);
    });

    this.fields.set(inputId, entry);
    this.renderToolbarState();
    return true;
  }

  public clearBinding(inputId: string): void {
    const entry = this.fields.get(inputId);
    if (!entry || !entry.binding) return;
    entry.binding = null;
    this.renderFieldStatus(entry);
    this.renderToolbarState();
  }

  public clearBindings(inputIds: string[]): void {
    let changed = false;
    for (const id of inputIds) {
      const entry = this.fields.get(id);
      if (entry && entry.binding) {
        entry.binding = null;
        this.renderFieldStatus(entry);
        changed = true;
      }
    }
    if (changed) {
      this.renderToolbarState();
    }
  }

  public closePopover(): void {
    this.openFieldId = null;
    if (this.popoverEl) {
      this.popoverEl.remove();
      this.popoverEl = null;
    }
    for (const entry of this.fields.values()) {
      entry.pickerBtn.setAttribute('aria-expanded', 'false');
    }
  }

  public refreshAllStatuses(): void {
    if (this.liveSync) {
      this.syncAll(true);
    } else {
      for (const entry of this.fields.values()) {
        if (entry.binding) {
          this.renderFieldStatus(entry);
        }
      }
      this.renderToolbarState();
    }
    if (this.openFieldId) {
      const openEntry = this.fields.get(this.openFieldId);
      if (openEntry) {
        this.renderPopoverContent(openEntry);
      }
    }
  }

  private renderToolbarState(): void {
    const { boundCount, staleCount, invalidCount } = this.getStatusSummary();
    const hasStale = staleCount > 0;

    if (this.syncAllBtn) {
      this.syncAllBtn.disabled = boundCount === 0;
      this.syncAllBtn.classList.toggle('is-stale', hasStale);
      this.syncAllBtn.classList.toggle('is-synced', boundCount > 0 && !hasStale);
      this.syncAllBtn.innerHTML =
        (hasStale ? '<span class="text-[10px] leading-none" aria-hidden="true">▲</span>' : '') +
        ICON_REFRESH +
        `<span>${hasStale ? `一键更新 (${staleCount})` : '一键更新'}</span>`;
      this.syncAllBtn.title =
        boundCount === 0
          ? '尚无从示波器读取并绑定的参数'
          : hasStale
          ? `有 ${staleCount} 项参数与当前示波器光标/视图不一致，点击一键更新全部绑定参数`
          : invalidCount > 0
          ? `有 ${invalidCount} 项参数来源当前失效（如光标已关闭）；点击尝试刷新其余绑定参数`
          : `当前 ${boundCount} 项绑定参数已同步，点击可手动重新同步`;
    }

    if (this.liveSyncChk) {
      this.liveSyncChk.checked = this.liveSync;
    }
    if (this.liveSyncLabel) {
      this.liveSyncLabel.classList.toggle('is-active', this.liveSync);
      this.liveSyncLabel.title = this.liveSync
        ? '实时更新已开启：移动示波器光标或缩放视图时，所有已绑定参数将自动跟随更新'
        : '勾选后，已绑定参数将随示波器光标/视图变化实时自动更新；未勾选时保持冻结并在偏差时高亮提示';
    }
  }

  private getChannels(tab: TabState | null): WaveformChannel[] {
    if (!tab) return [];
    return tab.drawOrder.map((id) => tab.channels[id]).filter(Boolean);
  }

  private buildTargetSpec(spec: DomScopeFieldSpec): ScopeFieldTargetSpec {
    return {
      kind: spec.kind,
      targetUnit: spec.targetUnit || getDefaultTargetUnit(spec.kind),
      precision: spec.precision,
      polePairs: spec.polePairs ?? 4,
    };
  }

  private clampToInputBounds(input: HTMLInputElement, value: number): number {
    let v = value;
    const minAttr = input.min !== '' ? Number(input.min) : Number.NaN;
    const maxAttr = input.max !== '' ? Number(input.max) : Number.NaN;
    if (Number.isFinite(minAttr) && v < minAttr) v = minAttr;
    if (Number.isFinite(maxAttr) && v > maxAttr) v = maxAttr;
    return v;
  }

  private writeValueToInput(entry: AttachedFieldEntry, value: number): void {
    entry.suppressManualClear = true;
    try {
      entry.input.value = String(value);
      entry.input.dispatchEvent(new Event('input', { bubbles: true }));
      entry.input.dispatchEvent(new Event('change', { bubbles: true }));
    } finally {
      entry.suppressManualClear = false;
    }
  }

  private renderFieldStatus(entry: AttachedFieldEntry): void {
    entry.input.classList.remove('wvp-scope-input-stale', 'wvp-scope-input-invalid', 'wvp-scope-input-synced');
    entry.pickerBtn.classList.remove('is-synced');
    entry.syncBtn.classList.remove('is-synced', 'is-stale', 'is-invalid');

    if (!entry.binding) {
      entry.wrap.dataset.scopeState = 'unbound';
      entry.syncBtn.classList.add('hidden');
      entry.syncBtn.hidden = true;
      delete entry.syncBtn.dataset.scopeSyncState;
      entry.pickerBtn.title = `从示波器读取「${entry.spec.label}」（支持 Measure 统计、X/Y 光标及 Math 通道）`;
      return;
    }

    const tab = this.opts.getActiveTab();
    const evalStatus = evaluateScopeBindingStatus(entry.binding, tab);
    entry.wrap.dataset.scopeState = evalStatus.state;
    entry.pickerBtn.title = `当前来源：${entry.binding.capturedSourceSummary}（点击重新选择示波器通道/光标）`;

    if (evalStatus.state === 'stale') {
      entry.input.classList.add('wvp-scope-input-stale');
      entry.syncBtn.dataset.scopeSyncState = 'stale';
      entry.syncBtn.classList.remove('hidden');
      entry.syncBtn.hidden = false;
      entry.syncBtn.title = evalStatus.tooltip;
      entry.syncBtn.classList.add('is-stale');
      entry.syncBtn.innerHTML = `<span class="text-[9px] leading-none" aria-hidden="true">▲</span>${ICON_REFRESH}`;
    } else if (evalStatus.state === 'invalid') {
      entry.input.classList.add('wvp-scope-input-invalid');
      entry.syncBtn.dataset.scopeSyncState = 'invalid';
      entry.syncBtn.classList.remove('hidden');
      entry.syncBtn.hidden = false;
      entry.syncBtn.title = evalStatus.tooltip;
      entry.syncBtn.classList.add('is-invalid');
      entry.syncBtn.innerHTML = ICON_ALERT;
    } else {
      entry.input.classList.add('wvp-scope-input-synced');
      entry.pickerBtn.classList.add('is-synced');
      entry.syncBtn.classList.add('hidden');
      entry.syncBtn.hidden = true;
      delete entry.syncBtn.dataset.scopeSyncState;
    }
  }

  private handleManualSync(entry: AttachedFieldEntry): void {
    if (!entry.binding) return;
    const tab = this.opts.getActiveTab();
    const evalStatus = evaluateScopeBindingStatus(entry.binding, tab);
    if (evalStatus.state === 'invalid' || !evalStatus.currentResult.valid || evalStatus.currentResult.value === null) {
      this.openPopover(entry);
      return;
    }
    const clamped = this.clampToInputBounds(entry.input, evalStatus.currentResult.value);
    const updated = createScopeFieldBinding(
      entry.fieldId,
      entry.binding.query,
      entry.binding.target,
      evalStatus.currentResult
    );
    this.writeValueToInput(entry, clamped);
    if (updated) {
      entry.binding = updated;
    }
    this.renderFieldStatus(entry);
    this.renderToolbarState();
    this.opts.onNotify?.(
      `已将 ${entry.spec.label} 手动更新为当前光标/示波器值：${clamped} ${evalStatus.currentResult.targetUnit}`,
      'info'
    );
  }

  private openPopover(entry: AttachedFieldEntry): void {
    this.closePopover();
    this.openFieldId = entry.fieldId;
    entry.pickerBtn.setAttribute('aria-expanded', 'true');

    const tab = this.opts.getActiveTab();
    const channels = this.getChannels(tab);
    if (entry.binding) {
      this.draftMode = entry.binding.query.sourceMode;
      this.draftStatMetric = entry.binding.query.statMetric || 'average';
      this.draftSpeedUnitOverride = entry.binding.query.speedUnitOverride || 'auto';
      const existingValid = entry.binding.query.channelId && tab?.channels[entry.binding.query.channelId];
      this.draftChannelId = existingValid
        ? entry.binding.query.channelId
        : guessScopeChannelForKind(channels, entry.spec.kind);
    } else {
      let initialMode: ScopeFieldSourceMode = 'stat_entire';
      if (tab) {
        if (entry.spec.kind === 'duration' && hasActiveXCursorWindow(tab)) {
          initialMode = 'cursor_dt';
        } else if (hasActiveXCursorPoint(tab, 'x1')) {
          initialMode = 'cursor_x1';
        } else if (hasActiveYCursor(tab)) {
          initialMode = 'cursor_y1';
        }
      }
      this.draftMode = initialMode;
      this.draftStatMetric = 'average';
      this.draftSpeedUnitOverride = 'auto';
      this.draftChannelId = guessScopeChannelForKind(channels, entry.spec.kind);
    }

    const pop = document.createElement('div');
    pop.className = 'wvp-scope-picker-popover space-y-2.5';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', `从示波器读取 ${entry.spec.label}`);
    pop.addEventListener('mousedown', (e) => e.stopPropagation());
    document.body.appendChild(pop);
    this.popoverEl = pop;

    this.renderPopoverContent(entry);
    this.positionPopover();
  }

  private positionPopover(): void {
    if (!this.openFieldId || !this.popoverEl) return;
    const entry = this.fields.get(this.openFieldId);
    if (!entry) return;
    const rect = entry.pickerBtn.getBoundingClientRect();
    const popW = 348;
    const popH = Math.min(360, this.popoverEl.offsetHeight || 330);
    let left = rect.right - popW;
    if (left < 8) left = Math.max(8, rect.left);
    if (left + popW > window.innerWidth - 8) left = Math.max(8, window.innerWidth - popW - 8);
    let top = rect.bottom + 6;
    if (top + popH > window.innerHeight - 8 && rect.top - popH - 6 > 8) {
      top = rect.top - popH - 6;
    } else if (top + popH > window.innerHeight - 8) {
      top = Math.max(8, window.innerHeight - popH - 8);
    }
    this.popoverEl.style.top = `${Math.round(top)}px`;
    this.popoverEl.style.left = `${Math.round(left)}px`;
  }

  private renderPopoverContent(entry: AttachedFieldEntry): void {
    if (!this.popoverEl) return;
    const tab = this.opts.getActiveTab();
    const channels = this.getChannels(tab);
    const targetSpec = this.buildTargetSpec(entry.spec);
    const resolvedUnit = targetSpec.targetUnit || getDefaultTargetUnit(entry.spec.kind);

    if (this.draftMode !== 'cursor_dt' && (!this.draftChannelId || !tab?.channels[this.draftChannelId])) {
      this.draftChannelId = guessScopeChannelForKind(channels, entry.spec.kind);
    }

    const query: ScopeFieldQuery = {
      sourceMode: this.draftMode,
      channelId: this.draftMode === 'cursor_dt' ? '' : this.draftChannelId,
      statMetric: this.draftStatMetric,
      speedUnitOverride: entry.spec.kind === 'speed' ? this.draftSpeedUnitOverride : undefined,
    };
    const preview = readScopeFieldValue(tab, query, targetSpec);
    const activeGroup = getGroupForMode(this.draftMode);

    const channelOptionsHtml = channels
      .map((ch) => {
        const full = `${ch.name} (${ch.unit || '无单位'})`;
        const selected = ch.id === this.draftChannelId ? 'selected' : '';
        return `<option value="${escapeHtml(ch.id)}" title="${escapeHtml(full)}" ${selected}>${escapeHtml(full)}</option>`;
      })
      .join('');

    const metricOptionsHtml = STAT_METRIC_OPTIONS.map((m) => {
      const selected = m === this.draftStatMetric ? 'selected' : '';
      return `<option value="${m}" ${selected}>${escapeHtml(SCOPE_STAT_LABELS[m])}</option>`;
    }).join('');

    let subModeHtml = '';
    if (activeGroup === 'measure') {
      subModeHtml = `
        <div class="space-y-1.5">
          <div class="wvp-picker-seg" style="grid-template-columns: repeat(3, minmax(0, 1fr));">
            ${MEASURE_GATE_MODES.map((m) => {
              const txt = m === 'stat_entire' ? '整段' : m === 'stat_view' ? '视口' : 'X1–X2 区间';
              return `<button type="button" class="wvp-picker-seg-btn" data-dom-mode="${m}" aria-pressed="${this.draftMode === m}">${txt}</button>`;
            }).join('')}
          </div>
          <div class="flex items-center gap-2">
            <span class="shrink-0 text-[10px]" style="color: var(--text-muted);">统计项</span>
            <select data-dom-metric class="dyno-input flex-1 min-w-0 rounded-xs border px-2 py-1 text-[11px]">
              ${metricOptionsHtml}
            </select>
          </div>
        </div>
      `;
    } else if (activeGroup === 'cursor_x') {
      subModeHtml = `
        <div class="wvp-picker-seg" style="grid-template-columns: repeat(4, minmax(0, 1fr));">
          ${X_CURSOR_MODES.map((m) => {
            const txt = m === 'cursor_x1' ? 'X1' : m === 'cursor_x2' ? 'X2' : m === 'cursor_dv' ? 'ΔV' : 'ΔT';
            return `<button type="button" class="wvp-picker-seg-btn font-mono" data-dom-mode="${m}" aria-pressed="${this.draftMode === m}" title="${escapeHtml(SCOPE_SOURCE_MODE_LABELS[m])}">${txt}</button>`;
          }).join('')}
        </div>
      `;
    } else {
      subModeHtml = `
        <div class="wvp-picker-seg" style="grid-template-columns: repeat(3, minmax(0, 1fr));">
          ${Y_CURSOR_MODES.map((m) => {
            const txt = m === 'cursor_y1' ? 'Y1' : m === 'cursor_y2' ? 'Y2' : 'ΔY';
            return `<button type="button" class="wvp-picker-seg-btn font-mono" data-dom-mode="${m}" aria-pressed="${this.draftMode === m}" title="${escapeHtml(SCOPE_SOURCE_MODE_LABELS[m])}">${txt}</button>`;
          }).join('')}
        </div>
      `;
    }

    const previewHtml =
      preview.valid && preview.value !== null
        ? `
          <div class="flex items-baseline justify-between gap-2">
            <span class="font-sans text-[10px]" style="color: var(--text-muted);">读取预览</span>
            <span class="text-sm font-semibold" style="color: var(--accent);">${escapeHtml(String(preview.value))} ${escapeHtml(preview.targetUnit)}</span>
          </div>
          <div class="text-[10px] truncate" style="color: var(--text-secondary);" title="${escapeHtml(preview.summary)}">
            ${escapeHtml(preview.summary)}
            ${preview.couplingNote ? `<span style="color: var(--warn);" class="ml-1 font-semibold">[${escapeHtml(preview.couplingNote)}]</span>` : ''}
          </div>
          ${preview.note ? `<div class="text-[10px]" style="color: var(--text-muted);">${escapeHtml(preview.rawText)} → ${escapeHtml(preview.note)}</div>` : ''}
        `
        : `
          <div class="flex items-start gap-1.5 font-sans text-[11px]" style="color: var(--danger);">
            <span class="shrink-0 mt-0.5">${ICON_ALERT}</span>
            <span>${escapeHtml(preview.error || '当前无法读取有效数值')}</span>
          </div>
        `;

    const bodyHtml =
      !tab || channels.length === 0
        ? `
          <div class="wvp-picker-well px-2.5 py-2 flex items-start gap-2" style="color: var(--warn);">
            <span class="shrink-0 mt-0.5">${ICON_ALERT}</span>
            <span>当前示波器无已加载通道，请先在「示波器」打开波形文件。</span>
          </div>
        `
        : `
          <div class="wvp-picker-seg" style="grid-template-columns: repeat(3, minmax(0, 1fr));">
            <button type="button" class="wvp-picker-seg-btn" data-dom-group="measure" aria-pressed="${activeGroup === 'measure'}">Measure 统计</button>
            <button type="button" class="wvp-picker-seg-btn" data-dom-group="cursor_x" aria-pressed="${activeGroup === 'cursor_x'}">X 光标</button>
            <button type="button" class="wvp-picker-seg-btn" data-dom-group="cursor_y" aria-pressed="${activeGroup === 'cursor_y'}">Y 光标</button>
          </div>
          ${subModeHtml}
          ${
            this.draftMode !== 'cursor_dt'
              ? `
                <div class="flex items-center gap-2">
                  <span class="shrink-0 text-[10px]" style="color: var(--text-muted);">${activeGroup === 'cursor_y' ? '参考通道' : '波形通道'}</span>
                  <select data-dom-channel class="dyno-input flex-1 min-w-0 rounded-xs border px-2 py-1 font-mono text-[11px] truncate">
                    ${channelOptionsHtml}
                  </select>
                </div>
              `
              : ''
          }
          <div class="wvp-picker-well px-2.5 py-2 space-y-1 font-mono tabular-nums">
            ${previewHtml}
          </div>
        `;

    this.popoverEl.innerHTML = `
      <div class="flex items-start justify-between gap-2 border-b pb-1.5" style="border-color: var(--border-subtle);">
        <div class="min-w-0">
          <div class="font-semibold truncate" style="color: var(--text-primary);">
            从示波器读取：${escapeHtml(entry.spec.label)}
            <span class="ml-1 font-mono text-[10px]" style="color: var(--text-muted);">(${escapeHtml(resolvedUnit)})</span>
          </div>
          <div class="font-mono text-[10px] truncate" style="color: var(--text-muted);">
            ${tab ? `${escapeHtml(tab.fileName)} · ${channels.length} 通道` : '示波器尚未加载波形文件'}
          </div>
        </div>
        <button type="button" data-dom-close aria-label="关闭读取弹层" class="wvp-scope-icon-btn" style="min-width: 20px; height: 20px; padding: 0;">
          ${ICON_CLOSE}
        </button>
      </div>
      ${bodyHtml}
      ${
        this.opts.onOpenScopeTool
          ? `
            <div class="space-y-1">
              <div class="text-[10px]" style="color: var(--text-muted);">
                直达示波器工具（写入后已填参数自动冻结，改光标不会误覆盖）：
              </div>
              <div class="flex flex-wrap items-center gap-1">
                <button type="button" class="wvp-picker-tool-btn" data-dom-tool="measure">Measure</button>
                <button type="button" class="wvp-picker-tool-btn font-mono" data-dom-tool="math">Math ƒx</button>
                <button type="button" class="wvp-picker-tool-btn" data-dom-tool="cursor_x">X 光标</button>
                <button type="button" class="wvp-picker-tool-btn" data-dom-tool="cursor_y">Y 光标</button>
                <button type="button" class="wvp-picker-tool-btn" data-dom-tool="cursor_xy">X+Y</button>
              </div>
            </div>
          `
          : ''
      }
      <div class="flex items-center justify-between gap-2 border-t pt-2" style="border-color: var(--border-subtle);">
        ${
          entry.binding
            ? `<button type="button" data-dom-unbind class="text-[11px] cursor-pointer hover:underline" style="color: var(--text-muted);">解除冻结绑定</button>`
            : `<span class="text-[10px]" style="color: var(--text-muted);">写入后锁定当前快照</span>`
        }
        <button
          type="button"
          data-dom-apply
          data-scope-apply-btn="${escapeHtml(entry.fieldId)}"
          ${!preview.valid || preview.value === null ? 'disabled' : ''}
          class="dyno-btn-primary inline-flex items-center gap-1 rounded-xs px-2.5 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
        >
          ${ICON_CHECK}
          <span>写入此参数</span>
        </button>
      </div>
    `;

    // Wire interactive handlers inside popover
    this.popoverEl.querySelector('[data-dom-close]')?.addEventListener('click', () => this.closePopover());

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-dom-group]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const grp = btn.dataset.domGroup as ModeGroup;
        if (grp === 'measure') {
          this.draftMode = tab && hasActiveXCursorWindow(tab) ? 'stat_cursors' : 'stat_entire';
        } else if (grp === 'cursor_x') {
          this.draftMode = entry.spec.kind === 'duration' ? 'cursor_dt' : 'cursor_x1';
        } else {
          this.draftMode = 'cursor_y1';
        }
        this.renderPopoverContent(entry);
      });
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-dom-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.draftMode = btn.dataset.domMode as ScopeFieldSourceMode;
        this.renderPopoverContent(entry);
      });
    });

    const metricSel = this.popoverEl.querySelector<HTMLSelectElement>('[data-dom-metric]');
    metricSel?.addEventListener('change', () => {
      this.draftStatMetric = metricSel.value as ScopeStatMetric;
      this.renderPopoverContent(entry);
    });

    const chSel = this.popoverEl.querySelector<HTMLSelectElement>('[data-dom-channel]');
    chSel?.addEventListener('change', () => {
      this.draftChannelId = chSel.value;
      this.renderPopoverContent(entry);
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-dom-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = btn.dataset.domTool as ScopeQuickToolAction;
        const chId = this.draftChannelId || undefined;
        this.closePopover();
        this.opts.onOpenScopeTool?.(action, chId);
      });
    });

    this.popoverEl.querySelector('[data-dom-unbind]')?.addEventListener('click', () => {
      entry.binding = null;
      this.renderFieldStatus(entry);
      this.renderToolbarState();
      this.closePopover();
    });

    this.popoverEl.querySelector('[data-dom-apply]')?.addEventListener('click', () => {
      if (!preview.valid || preview.value === null) return;
      const clamped = this.clampToInputBounds(entry.input, preview.value);
      const nextBinding = createScopeFieldBinding(entry.fieldId, query, targetSpec, preview);
      this.writeValueToInput(entry, clamped);
      entry.binding = nextBinding;
      this.renderFieldStatus(entry);
      this.renderToolbarState();
      this.opts.onNotify?.(
        `已从示波器读取 ${entry.spec.label} = ${clamped} ${preview.targetUnit}（${preview.summary}）`,
        'info'
      );
      this.closePopover();
    });
  }
}
