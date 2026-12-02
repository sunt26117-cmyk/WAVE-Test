import type { OscilloscopeApp } from '../engine/uiController';
import type { TabState } from '../types/models';
import { formatTimeRangeSummary, hasActiveXCursorWindow } from './scopeReadoutHelper';

export class ScopeCursorPicker {
  private selection: {
    tab: TabState;
    cursors: TabState['cursors'];
    plotMode: TabState['plotMode'];
    finish: (tab: TabState | null) => void;
  } | null = null;

  constructor(private readonly app: OscilloscopeApp) {
    document.getElementById('thermApplyCursorPickBtn')?.addEventListener('click', () => this.finish(true));
    document.getElementById('thermCancelCursorPickBtn')?.addEventListener('click', () => this.cancel());
    for (const event of ['wvp-scope-cursor-sync', 'wvp-scope-hud-sync']) {
      window.addEventListener(event, () => this.refresh());
    }
    window.addEventListener('keydown', event => {
      if (!this.selection || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      this.cancel();
    }, { capture: true });
  }

  start(finish: (tab: TabState | null) => void): boolean {
    const tab = this.app.getActiveTab();
    if (!tab?.drawOrder.length || this.selection) return false;
    this.selection = { tab, cursors: { ...tab.cursors }, plotMode: tab.plotMode, finish };
    if (tab.plotMode !== 'time') this.app.setPlotMode('time');
    if (tab.cursors.mode !== 'x' || !hasActiveXCursorWindow(tab)) this.app.setCursorMode('x');
    document.getElementById('thermCursorPickBar')?.classList.remove('hidden');
    this.refresh();
    return true;
  }

  cancel(): void {
    this.finish(false);
  }

  private canApply(tab: TabState | null): tab is TabState {
    return Boolean(tab && tab === this.selection?.tab && tab.plotMode === 'time' && hasActiveXCursorWindow(tab));
  }

  private refresh(): void {
    if (!this.selection) return;
    const tab = this.app.getActiveTab();
    const readout = document.getElementById('thermCursorPickReadout');
    const apply = document.getElementById('thermApplyCursorPickBtn') as HTMLButtonElement | null;
    const valid = this.canApply(tab);
    if (apply) apply.disabled = !valid;
    if (!readout) return;
    const text = valid
      ? formatTimeRangeSummary(Math.min(tab.cursors.x1!, tab.cursors.x2!), Math.max(tab.cursors.x1!, tab.cursors.x2!))
      : tab !== this.selection.tab ? '请返回原波形' : '请拖动光标设置区间';
    if (readout.textContent !== text) readout.textContent = text;
  }

  private finish(apply: boolean): void {
    const selection = this.selection;
    if (!selection) return;
    const tab = this.app.getActiveTab();
    if (apply && !this.canApply(tab)) return;
    this.selection = null;
    document.getElementById('thermCursorPickBar')?.classList.add('hidden');
    if (!apply) {
      selection.tab.cursors = selection.cursors;
      selection.tab.plotMode = selection.plotMode;
      if (tab === selection.tab) {
        this.app.renderSidebar();
        this.app.draw();
      }
    }
    selection.finish(apply ? selection.tab : null);
  }
}
