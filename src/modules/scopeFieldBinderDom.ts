import type { TabState, WaveformChannel } from '../types/models';
import { escapeHtml } from '../utils/html';
import {
  SCOPE_STAT_SHORT,
  ScopeFieldBinding, ScopeFieldQuery, ScopeFieldReadResult, ScopeFieldSourceMode,
  ScopeFieldTargetSpec, ScopeReadTargetKind, ScopeSpeedUnitOverride,
  createScopeFieldBinding, evaluateScopeBindingStatus, formatTimeRangeSummary, getDefaultTargetUnit,
  getYCursorReferenceChannel, guessScopeChannelForKind, initialScopeReadMode, isScopeYReadMode, readScopeFieldChoices, scopeBindingLabel,
  scopeChannelLabel, scopeReadoutRangeLabel, scopeReadoutModes, selectableScopeChannels,
} from './scopeReadoutHelper';

export interface DomScopeFieldSpec {
  label: string;
  kind: ScopeReadTargetKind;
  targetUnit?: string;
  precision?: number;
  polePairs?: number;
  gateSelectId?: string;
}

export interface ScopeFieldBinderDomOptions {
  getActiveTab: () => TabState | null;
  shouldRefresh?: () => boolean;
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
  sourceNote: HTMLSpanElement;
  spec: DomScopeFieldSpec;
  binding: ScopeFieldBinding | null;
  suppressManualClear: boolean;
}

const ICON_ACTIVITY =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>';
const ICON_REFRESH =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>';
const ICON_ALERT =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
const ICON_CLOSE =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
export class ScopeFieldBinderDom {
  private opts: ScopeFieldBinderDomOptions;
  private fields: Map<string, AttachedFieldEntry> = new Map();
  private popoverEl: HTMLDivElement | null = null;
  private openFieldId: string | null = null;
  private openTabId?: string;

  // Window-level bulk controls
  private liveSync: boolean = false;
  private syncAllBtn: HTMLButtonElement | null = null;
  private liveSyncChk: HTMLInputElement | null = null;
  private liveSyncLabel: HTMLLabelElement | null = null;

  // Active popover draft state
  private draftMode: ScopeFieldSourceMode = 'stat_entire';
  private draftChannelId: string = '';
  private draftSpeedUnitOverride: ScopeSpeedUnitOverride = 'auto';

  private onSyncEvent = () => {
    if (this.opts.shouldRefresh?.() !== false) this.refreshAllStatuses();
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
      if (evalStatus.state === 'invalid' || !evalStatus.currentResult.valid || evalStatus.currentResult.value === null || !this.isWithinBounds(entry.input, evalStatus.currentResult.value)) {
        invalid++;
        this.renderFieldStatus(entry);
        continue;
      }
      if (evalStatus.state === 'stale') {
        const value = evalStatus.currentResult.value;
        const nextBinding = createScopeFieldBinding(
          entry.fieldId,
          entry.binding.query,
          entry.binding.target,
          evalStatus.currentResult
        );
        this.writeValueToInput(entry, value);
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
    pickerBtn.title = `波形取值`;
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

    const sourceNote = document.createElement('span');
    sourceNote.className = 'wvp-scope-source';
    sourceNote.hidden = true;
    wrap.appendChild(sourceNote);

    const entry: AttachedFieldEntry = {
      fieldId: inputId,
      input,
      wrap,
      pickerBtn,
      syncBtn,
      sourceNote,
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
    if (this.openFieldId && this.openTabId !== this.opts.getActiveTab()?.id) this.closePopover();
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

  private isWithinBounds(input: HTMLInputElement, value: number): boolean {
    return (input.min === '' || value >= Number(input.min)) && (input.max === '' || value <= Number(input.max));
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

    entry.sourceNote.hidden = !entry.binding;
    entry.sourceNote.textContent = entry.binding ? scopeBindingLabel(entry.binding) : '';
    entry.sourceNote.title = entry.sourceNote.textContent || '';

    if (!entry.binding) {
      entry.wrap.dataset.scopeState = 'unbound';
      entry.syncBtn.classList.add('hidden');
      entry.syncBtn.hidden = true;
      delete entry.syncBtn.dataset.scopeSyncState;
      entry.pickerBtn.title = `波形取值`;
      return;
    }

    const tab = this.opts.getActiveTab();
    const evalStatus = evaluateScopeBindingStatus(entry.binding, tab);
    entry.wrap.dataset.scopeState = evalStatus.state;
    entry.pickerBtn.title = scopeBindingLabel(entry.binding);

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
    if (evalStatus.state === 'invalid' || !evalStatus.currentResult.valid || evalStatus.currentResult.value === null || !this.isWithinBounds(entry.input, evalStatus.currentResult.value)) {
      this.openPopover(entry);
      return;
    }
    const value = evalStatus.currentResult.value;
    const updated = createScopeFieldBinding(
      entry.fieldId,
      entry.binding.query,
      entry.binding.target,
      evalStatus.currentResult
    );
    this.writeValueToInput(entry, value);
    if (updated) {
      entry.binding = updated;
    }
    this.renderFieldStatus(entry);
    this.renderToolbarState();
    this.opts.onNotify?.(
      `已将 ${entry.spec.label} 手动更新为当前光标/示波器值：${value} ${evalStatus.currentResult.targetUnit}`,
      'info'
    );
  }

  private openPopover(entry: AttachedFieldEntry): void {
    this.closePopover();
    this.openFieldId = entry.fieldId;
    entry.pickerBtn.setAttribute('aria-expanded', 'true');

    const tab = this.opts.getActiveTab();
    this.openTabId = tab?.id;
    const channels = this.getChannels(tab);
    const previous = entry.binding?.capturedTabId === tab?.id ? entry.binding : null;
    const gate = entry.spec.gateSelectId
      ? (document.getElementById(entry.spec.gateSelectId) as HTMLSelectElement | null)?.value : undefined;
    const choices = scopeReadoutModes(entry.spec.kind);
    this.draftMode = previous && choices.includes(previous.query.sourceMode)
      ? previous.query.sourceMode : initialScopeReadMode(tab, entry.spec.kind, gate);
    this.draftSpeedUnitOverride = previous?.query.speedUnitOverride ?? 'auto';
    this.draftChannelId = previous?.query.channelId && tab?.channels[previous.query.channelId]
      ? previous.query.channelId : guessScopeChannelForKind(channels, entry.spec.kind);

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
    const { offsetWidth: popW, offsetHeight: popH } = this.popoverEl;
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
    const pop = this.popoverEl;
    if (!pop) return;
    const tab = this.opts.getActiveTab();
    const channels = this.getChannels(tab);
    const target = this.buildTargetSpec(entry.spec);
    const yRef = isScopeYReadMode(this.draftMode) ? getYCursorReferenceChannel(tab) : null;
    const options = selectableScopeChannels(channels, entry.spec.kind);
    const query: ScopeFieldQuery = {
      sourceMode: this.draftMode,
      channelId: yRef?.id ?? (this.draftMode === 'cursor_dt' ? '' : this.draftChannelId),
      speedUnitOverride: entry.spec.kind === 'speed' ? this.draftSpeedUnitOverride : undefined,
    };
    const choices = readScopeFieldChoices(tab, query, target);
    const modeOptions = (modes: readonly ScopeFieldSourceMode[]) => modes.map(mode =>
      '<option value="' + mode + '"' + (mode === this.draftMode ? ' selected' : '') + '>' +
        escapeHtml(scopeReadoutRangeLabel(mode, entry.spec.kind)) + '</option>').join('');
    const selectClass = 'wvp-scope-select dyno-input w-full min-w-0 rounded-xs px-2 py-1 text-[11px]';
    const button = (item: typeof choices[number], i: number) => {
      const { result, query } = item;
      const disabled = !result.valid || result.value === null || !this.isWithinBounds(entry.input, result.value);
      const title = disabled ? result.error || '超出参数范围' : [result.summary, result.couplingNote, result.note].filter(Boolean).join(' · ');
      return '<button type="button" class="wvp-quick-meas-option" data-dom-pick="' + i + '"' +
        (disabled ? ' disabled' : '') + ' title="' + escapeHtml(title) + '">' +
        '<span class="block text-fg-muted">' + (query.statMetric ? SCOPE_STAT_SHORT[query.statMetric] : '填入') + '</span>' +
        '<strong class="font-mono">' + (disabled ? '—' : escapeHtml(result.value + ' ' + result.targetUnit)) + '</strong></button>';
    };
    const first = choices[0].result;
    const rangeNote = first.valid
      ? first.timeRange ? formatTimeRangeSummary(...first.timeRange) : first.summary
      : first.error || '当前区间无法取值';

    pop.innerHTML =
      '<div class="flex items-start justify-between gap-2 border-b border-line pb-1.5">' +
        '<div class="min-w-0"><div class="font-semibold truncate">' + escapeHtml(entry.spec.label) + '</div>' +
        '<div class="wvp-scope-source" title="' + escapeHtml(tab?.fileName || '') + '">' + escapeHtml(tab?.fileName || '未加载波形') + '</div></div>' +
        '<button type="button" data-dom-close class="wvp-scope-icon-btn" aria-label="关闭读取">' + ICON_CLOSE + '</button></div>' +
      (channels.length ? '<div class="wvp-scope-picker-controls">' +
        '<select data-dom-mode aria-label="取值范围" class="' + selectClass + '">' +
          modeOptions(scopeReadoutModes(entry.spec.kind)) + '</select>' +
        (yRef ? '<div class="wvp-scope-source self-center">' + escapeHtml(scopeChannelLabel(yRef)) + '</div>' : query.sourceMode !== 'cursor_dt' ? '<select data-dom-channel aria-label="波形通道" class="' + selectClass + '">' +
          '<option value="">选择通道</option>' + options.map(ch => {
            const label = escapeHtml(scopeChannelLabel(ch));
            return '<option value="' + escapeHtml(ch.id) + '" title="' + label + '"' +
              (ch.id === this.draftChannelId ? ' selected' : '') + '>' + label + '</option>';
          }).join('') + '</select>' : '') + '</div>' +
        '<div class="wvp-scope-source" title="' + escapeHtml(rangeNote) + '">' + escapeHtml(rangeNote) + '</div>' +
        '<div class="wvp-quick-stat-grid">' + choices.slice(0, 4).map(button).join('') + '</div>' +
        (choices.length > 4 ? '<details><summary class="wvp-extra-stats">更多统计</summary><div class="wvp-quick-stat-grid mt-1">' +
          choices.slice(4).map((item, i) => button(item, i + 4)).join('') + '</div></details>' : '') : '') +
      (entry.binding ? '<button type="button" data-dom-unbind class="wvp-extra-stats">清除来源</button>' : '');

    pop.querySelector('[data-dom-close]')?.addEventListener('click', () => this.closePopover());
    pop.querySelector('[data-dom-unbind]')?.addEventListener('click', () => {
      this.clearBinding(entry.fieldId);
      this.closePopover();
    });
    const mode = pop.querySelector<HTMLSelectElement>('[data-dom-mode]');
    mode?.addEventListener('change', () => {
      this.draftMode = mode.value as ScopeFieldSourceMode;
      this.renderPopoverContent(entry);
      this.positionPopover();
      pop.querySelector<HTMLSelectElement>('[data-dom-mode]')?.focus();
    });
    const channel = pop.querySelector<HTMLSelectElement>('[data-dom-channel]');
    channel?.addEventListener('change', () => {
      this.draftChannelId = channel.value;
      this.renderPopoverContent(entry);
      this.positionPopover();
      pop.querySelector<HTMLSelectElement>('[data-dom-channel]')?.focus();
    });
    for (const control of pop.querySelectorAll<HTMLButtonElement>('[data-dom-pick]')) {
      control.addEventListener('click', () => {
        const selected = choices[Number(control.dataset.domPick)];
        this.applyChoice(entry, selected.query, target, selected.result);
      });
    }
  }

  private applyChoice(entry: AttachedFieldEntry, query: ScopeFieldQuery, target: ScopeFieldTargetSpec, result: ScopeFieldReadResult): void {
    if (!result.valid || result.value === null || !this.isWithinBounds(entry.input, result.value)) return;
    const binding = createScopeFieldBinding(entry.fieldId, query, target, result);
    if (!binding) return;
    this.writeValueToInput(entry, result.value);
    entry.binding = binding;
    this.renderFieldStatus(entry);
    this.renderToolbarState();
    this.closePopover();
  }
}
