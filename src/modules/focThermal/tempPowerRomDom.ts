/**
 * WAVE-Test Temp-Power ROM UI Controller (Tab 2 Mode A & Tab 5 Mode B)
 * Connects the pure TypeScript Temp-Power ROM engine & SPICE exporter to DOM controls.
 */

import type { TabState, WaveformChannel } from '../../types/models';
import type { DptAnalysisResult, DptOperatingPoint } from '../dptAnalyzer';
import { parseCrossDptSamples, parseStaticRdsSamples, scanPowerRuns, signalInRun, waveformRunKey } from './tempPowerRomInputs';
import { escapeHtml } from '../../utils/html';
import { scopeChannelLabel } from '../scopeReadoutHelper';
import { parseLtspiceLogStepRuns } from '../../parsers/ltspiceParser';
import { parseRdsOnTempCurveImportJson, validateRdsOnTempCurve } from './lossModel';
import {
  extractTempPowerRomModeA,
  extractTempPowerRomModeB,
  generateModeADemoTempChannels,
  generateModeBDemoDptMatrix,
  inferTemperaturesFromChannel,
  solveLinearSystemGaussian,
} from './tempPowerRomEngine';
import {
  exportModeASpiceBundle,
  exportModeBSpiceBundle,
  generateThermalPolarityTestCir,
} from './tempPowerSpiceExporter';
import type {
  PowerRailKey,
  PowerSourceMode,
  RomTopologyMode,
  SingleTempFallbackCoeffs,
  TempLabelProvenance,
  TempPowerRomModeAResult,
  TempPowerRomModeBResult,
  TempPowerSpiceBundle,
  TempStepWaveform,
} from './tempPowerRomTypes';

export interface TempPowerRomHost {
  getActiveTab: () => TabState | null;
  addDemoTab: (tab: TabState) => void;
  getGateRange: (tab: TabState, ch: WaveformChannel, gate: 'entire' | 'view' | 'cursors') => { tStart?: number; tEnd?: number };
  getDptMatrix: () => DptOperatingPoint[];
  setDptMatrix: (pts: DptOperatingPoint[]) => void;
  getConfirmedDptPoint: () => DptOperatingPoint | null;
  getLastDptResult: () => DptAnalysisResult | null;
  switchTab: (tab: 'deconv' | 'loss' | 'soa' | 'foc' | 'dpt') => void;
  refreshChannelSelectors: () => void;
  showToast: (msg: string, level?: 'info' | 'warn' | 'error') => void;
}

interface ModeAStepRowState {
  rowId: string;
  enabled: boolean;
  channelId: string;
  vdsChannelId: string;
  idsChannelId: string;
  lowChannelId: string;
  lowIdsId: string;
  lowVgsId: string;
  tjRaw: string;
  tjLowRaw: string;
  qrrNcRaw: string;
  provenance: TempLabelProvenance;
}

const PROVENANCE_BADGE_MAP: Record<TempLabelProvenance, { label: string; cls: string }> = {
  step_param: { label: 'step参数', cls: 'border-emerald-600/60 bg-emerald-950/50 text-emerald-200' },
  log_matched: { label: '.log匹配', cls: 'border-cyan-600/60 bg-cyan-950/50 text-cyan-200' },
  channel_label: { label: '通道标签', cls: 'border-sky-600/60 bg-sky-950/50 text-sky-200' },
  user_mapped: { label: '手工映射', cls: 'border-amber-600/60 bg-amber-950/50 text-amber-200' },
  unverified: { label: '待填温度', cls: 'border-rose-600/60 bg-rose-950/50 text-rose-200' },
};

function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function parseOptionalFinite(raw: string | undefined | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function triggerWatchLtspice(showToast: (msg: string, level?: 'info' | 'warn' | 'error') => void): void {
  const watchBtn = document.getElementById('watchLtspiceBtn') as HTMLButtonElement | null;
  if (watchBtn) {
    watchBtn.click();
    showToast('已触发主界面 Watch LTspice 目录联动，保存仿真 .raw/.log 后将自动回流对比。', 'info');
  } else {
    showToast('未找到主界面 Watch LTspice 按钮，请先下载 .lib/.asy/.cir 后在 LTspice 中运行。', 'warn');
  }
}

export class TempPowerRomDomController {
  private readonly host: TempPowerRomHost;
  private modeASteps: ModeAStepRowState[] = [];
  private lastScannedTabId: string | null = null;
  private rowSeq = 1;

  private lastModeAResult: TempPowerRomModeAResult | null = null;
  private lastModeABundle: TempPowerSpiceBundle | null = null;

  private lastModeBResult: TempPowerRomModeBResult | null = null;
  private lastModeBBundle: TempPowerSpiceBundle | null = null;

  constructor(host: TempPowerRomHost) {
    this.host = host;
    this.bindEvents();
    this.syncPowerSourceUi();
    this.syncTopologyUi();
  }

  public getPowerSourceMode(): PowerSourceMode {
    const el = document.getElementById('thermLossPowerSourceSelect') as HTMLSelectElement | null;
    return el?.value === 'silicon_direct' ? 'silicon_direct' : 'port_vds_ids';
  }

  public refreshChannels(): void {
    const tab = this.host.getActiveTab();
    const tabId = tab?.id ?? null;
    if (tabId !== this.lastScannedTabId) {
      this.lastScannedTabId = tabId;
      this.scanStepsFromActiveTab(false);
    } else {
      this.renderModeAStepRows();
    }
  }

  public refreshDptState(): void {
    this.invalidateResult('B');
    const matrix = this.host.getDptMatrix();
    const last = this.host.getLastDptResult();
    const badge = document.getElementById('thermRomModeBStatusBadge');
    if (!badge) return;
    if (matrix.length > 0) {
      const temps = new Set(matrix.map((p) => Math.round(p.tjC * 10) / 10));
      const currents = new Set(matrix.map((p) => Math.round(p.iLoadA * 10) / 10));
      badge.className = 'px-1.5 py-0.5 bg-emerald-950/50 border border-emerald-600/60 text-emerald-200 font-mono text-[10px] rounded-xs';
      badge.textContent = `就绪 · ${matrix.length} 点 (${currents.size} I × ${temps.size} Tj)`;
    } else if (last) {
      badge.className = 'px-1.5 py-0.5 bg-amber-950/50 border border-amber-600/60 text-amber-200 font-mono text-[10px] rounded-xs';
      badge.textContent = '单点 DPT · 请确认测试工况';
    } else {
      badge.className = 'px-1.5 py-0.5 bg-panel border border-line text-fg-muted font-mono text-[10px] rounded-xs';
      badge.textContent = '待载入 DPT 矩阵';
    }
  }

  private invalidateResult(mode: 'A' | 'B'): void {
    if (mode === 'A') {
      this.lastModeAResult = null;
      this.lastModeABundle = null;
    } else {
      this.lastModeBResult = null;
      this.lastModeBBundle = null;
    }
    const prefix = `thermRomMode${mode}`;
    for (const suffix of ['CopyLibBtn', 'DownloadLibBtn', 'DownloadAsyBtn', 'DownloadCirBtn', 'SyncTab4Btn']) {
      const button = document.getElementById(prefix + suffix) as HTMLButtonElement | null;
      if (button) button.disabled = true;
    }
    document.getElementById(prefix + 'ResultWrap')?.classList.add('hidden');
    const badge = document.getElementById(prefix + 'SpiceBadge');
    if (badge) badge.textContent = '待提取';
    if (mode === 'A') {
      const source = document.getElementById('thermRomModeAProvenanceBadge');
      if (source) source.textContent = '待提取';
    }
  }

  private bindEvents(): void {
    for (const [panel, mode] of [['thermalPanelLoss', 'A'], ['thermalPanelDpt', 'B']] as const) {
      document.getElementById(panel)?.addEventListener('input', () => this.invalidateResult(mode));
    }
    // Tab 2 power source switch
    document.getElementById('thermLossPowerSourceSelect')?.addEventListener('change', () => {
      this.syncPowerSourceUi();
      this.scanStepsFromActiveTab(false);
    });

    // Mode A topology switch
    document.getElementById('thermRomModeATopoSelect')?.addEventListener('change', () => {
      this.syncTopologyUi();
      this.renderModeAStepRows();
    });

    // Mode A toolbar actions
    document.getElementById('thermRomModeAScanBtn')?.addEventListener('click', () => {
      this.scanStepsFromActiveTab(true);
    });
    document.getElementById('thermRomModeAAddRowBtn')?.addEventListener('click', () => {
      this.addEmptyModeAStepRow();
    });
    document.getElementById('thermRomModeADemoBtn')?.addEventListener('click', () => {
      this.loadModeADemoWaveforms();
    });
    document.getElementById('thermRomModeAImportLogBtn')?.addEventListener('click', () => {
      (document.getElementById('thermRomModeALogFileInput') as HTMLInputElement | null)?.click();
    });
    document.getElementById('thermRomModeALogFileInput')?.addEventListener('change', (ev) => {
      const input = ev.target as HTMLInputElement;
      const file = input.files?.[0];
      if (file) void this.importCompanionLogFile(file);
      input.value = '';
    });
    document.getElementById('thermRomModeAReadTab4RdsBtn')?.addEventListener('click', () => {
      this.readTab4RdsCurveIntoCondCoeffs();
    });

    // Mode A extract & export buttons
    document.getElementById('thermRomModeAExtractBtn')?.addEventListener('click', () => {
      this.runModeAExtraction();
    });
    document.getElementById('thermRomModeACopyLibBtn')?.addEventListener('click', async () => {
      if (!this.lastModeABundle) return;
      const ok = await copyTextToClipboard(this.lastModeABundle.libText);
      this.host.showToast(ok ? `已复制 ${this.lastModeABundle.libFileName} 到剪贴板。` : '复制失败，请手动选中文本框复制。', ok ? 'info' : 'warn');
    });
    document.getElementById('thermRomModeADownloadLibBtn')?.addEventListener('click', () => {
      if (!this.lastModeABundle) return;
      downloadTextFile(this.lastModeABundle.libFileName, this.lastModeABundle.libText);
      this.host.showToast(`已下载 ${this.lastModeABundle.libFileName}。`, 'info');
    });
    document.getElementById('thermRomModeADownloadAsyBtn')?.addEventListener('click', () => {
      if (!this.lastModeABundle) return;
      downloadTextFile(this.lastModeABundle.asyFileName, this.lastModeABundle.asyText);
      this.host.showToast(`已下载 ${this.lastModeABundle.asyFileName}（引脚与 .SUBCKT 严格对齐）。`, 'info');
    });
    document.getElementById('thermRomModeADownloadCirBtn')?.addEventListener('click', () => {
      if (!this.lastModeABundle) return;
      downloadTextFile(this.lastModeABundle.cirFileName, this.lastModeABundle.cirText);
      this.host.showToast(`已下载整段积分校验网表 ${this.lastModeABundle.cirFileName}。`, 'info');
    });
    document.getElementById('thermRomModeADownloadPolCirBtn')?.addEventListener('click', () => {
      const polCir = generateThermalPolarityTestCir({ tAmbC: 25, rThCPerW: 10, pConstW: 1 });
      downloadTextFile('THERM_POLARITY_TEST.cir', polCir);
      this.host.showToast('已下载热流极性自检网表 THERM_POLARITY_TEST.cir（预期稳态 Tj = 35°C）。', 'info');
    });
    document.getElementById('thermRomModeAWatchBtn')?.addEventListener('click', () => {
      triggerWatchLtspice(this.host.showToast);
    });

    // Mode B actions
    document.getElementById('thermRomModeBDemoBtn')?.addEventListener('click', () => {
      this.loadModeBDemoMatrix();
    });
    document.getElementById('thermRomModeBExtractBtn')?.addEventListener('click', () => {
      this.runModeBExtraction();
    });
    document.getElementById('thermRomModeBSyncTab4Btn')?.addEventListener('click', () => {
      this.syncModeBRdsCurveToTab4();
    });
    document.getElementById('thermRomModeBCopyLibBtn')?.addEventListener('click', async () => {
      if (!this.lastModeBBundle) return;
      const ok = await copyTextToClipboard(this.lastModeBBundle.libText);
      this.host.showToast(ok ? `已复制 ${this.lastModeBBundle.libFileName} 到剪贴板。` : '复制失败，请手动复制。', ok ? 'info' : 'warn');
    });
    document.getElementById('thermRomModeBDownloadLibBtn')?.addEventListener('click', () => {
      if (!this.lastModeBBundle) return;
      downloadTextFile(this.lastModeBBundle.libFileName, this.lastModeBBundle.libText);
      this.host.showToast(`已下载 ${this.lastModeBBundle.libFileName}。`, 'info');
    });
    document.getElementById('thermRomModeBDownloadAsyBtn')?.addEventListener('click', () => {
      if (!this.lastModeBBundle) return;
      downloadTextFile(this.lastModeBBundle.asyFileName, this.lastModeBBundle.asyText);
      this.host.showToast(`已下载 ${this.lastModeBBundle.asyFileName}。`, 'info');
    });
    document.getElementById('thermRomModeBDownloadCirBtn')?.addEventListener('click', () => {
      if (!this.lastModeBBundle) return;
      downloadTextFile(this.lastModeBBundle.cirFileName, this.lastModeBBundle.cirText);
      this.host.showToast(`已下载恒温网格校验网表 ${this.lastModeBBundle.cirFileName}。`, 'info');
    });
    document.getElementById('thermRomModeBWatchBtn')?.addEventListener('click', () => {
      triggerWatchLtspice(this.host.showToast);
    });
  }

  private syncPowerSourceUi(): void {
    const mode = this.getPowerSourceMode();
    const portWrap = document.getElementById('thermLossPortInputsWrap');
    const silWrap = document.getElementById('thermLossSiliconInputsWrap');
    const tuningWrap = document.getElementById('thermLossPortTuningWrap');
    const rdsFbWrap = document.getElementById('thermLossRdsFeedbackWrap');
    const modeSourceTag = document.getElementById('thermRomModeASourceTag');

    if (portWrap) portWrap.classList.toggle('hidden', mode === 'silicon_direct');
    if (silWrap) silWrap.classList.toggle('hidden', mode !== 'silicon_direct');
    if (tuningWrap) tuningWrap.classList.toggle('hidden', mode === 'silicon_direct');
    if (rdsFbWrap) rdsFbWrap.classList.toggle('hidden', mode === 'silicon_direct');
    if (modeSourceTag) {
      modeSourceTag.textContent = mode === 'silicon_direct' ? '功率源: 硅片直通 P(t)' : '功率源: 端口 Vds×Ids 剥离';
    }
  }

  private syncTopologyUi(): void {
    const topo = ((document.getElementById('thermRomModeATopoSelect') as HTMLSelectElement | null)?.value || 'single_mos') as RomTopologyMode;
    const subcktInp = document.getElementById('thermRomModeASubcktInput') as HTMLInputElement | null;
    if (subcktInp) {
      if (topo === 'half_bridge' && (!subcktInp.value || subcktInp.value === 'MOS_LOSS_ENV')) {
        subcktInp.value = 'HB_LOSS_ENV';
      } else if (topo === 'single_mos' && (!subcktInp.value || subcktInp.value === 'HB_LOSS_ENV')) {
        subcktInp.value = 'MOS_LOSS_ENV';
      }
    }
    const lowColHeaders = document.querySelectorAll('.therm-rom-hb-only');
    lowColHeaders.forEach((el) => el.classList.toggle('hidden', topo !== 'half_bridge'));
  }

  private scanStepsFromActiveTab(notify: boolean): void {
    this.invalidateResult('A');
    const tab = this.host.getActiveTab();
    if (!tab) {
      this.modeASteps = [];
      this.renderModeAStepRows();
      return;
    }

    const chs = tab.drawOrder.map((id) => tab.channels[id]).filter(Boolean);
    const powerMode = this.getPowerSourceMode();
    const field = (id: string) => (document.getElementById(id) as HTMLSelectElement | null)?.value ?? '';
    const runs = scanPowerRuns(chs, powerMode, field('thermLossSiliconPowerSelect'), field('thermLossVdsSelect'), field('thermLossIdsSelect'));
    const rows = runs.map(({ anchor, ...mapping }) => {
      const inferred = inferTemperaturesFromChannel(anchor);
      return {
        ...mapping, rowId: `step_${this.rowSeq++}`, enabled: true,
        lowChannelId: '', lowIdsId: '', lowVgsId: '',
        tjRaw: inferred.tjC?.toString() ?? '', tjLowRaw: inferred.tjLowC?.toString() ?? '',
        qrrNcRaw: '', provenance: inferred.provenance,
      };
    });
    this.modeASteps = rows;
    this.renderModeAStepRows();
    if (notify) {
      const verified = rows.filter((r) => r.tjRaw.trim() !== '').length;
      this.host.showToast(
        `已扫描 ${rows.length} 条候选波形行（其中 ${verified} 行含可核对温度标签；未标注行须手动填入实际结温或导入配套 .log）。`,
        verified > 0 ? 'info' : 'warn'
      );
    }
  }

  private addEmptyModeAStepRow(): void {
    this.invalidateResult('A');
    const tab = this.host.getActiveTab();
    const chs = tab ? tab.drawOrder.map((id) => tab.channels[id]).filter(Boolean) : [];
    const defaultP = (document.getElementById('thermLossSiliconPowerSelect') as HTMLSelectElement | null)?.value || chs[0]?.id || '';
    const defaultVds = (document.getElementById('thermLossVdsSelect') as HTMLSelectElement | null)?.value || chs[0]?.id || '';
    const defaultIds = (document.getElementById('thermLossIdsSelect') as HTMLSelectElement | null)?.value || chs[1]?.id || chs[0]?.id || '';

    this.modeASteps.push({
      rowId: `step_${this.rowSeq++}`,
      enabled: true,
      channelId: defaultP,
      vdsChannelId: defaultVds,
      idsChannelId: defaultIds,
      lowChannelId: '', lowIdsId: '', lowVgsId: '',
      tjRaw: '',
      tjLowRaw: '',
      qrrNcRaw: '',
      provenance: 'unverified',
    });
    this.renderModeAStepRows();
  }

  private renderModeAStepRows(): void {
    const tbody = document.getElementById('thermRomModeAStepBody');
    if (!tbody) return;
    const tab = this.host.getActiveTab();
    const chs = tab ? tab.drawOrder.map((id) => tab.channels[id]).filter(Boolean) : [];
    const powerMode = this.getPowerSourceMode();
    const topo = ((document.getElementById('thermRomModeATopoSelect') as HTMLSelectElement | null)?.value || 'single_mos') as RomTopologyMode;
    const isHb = topo === 'half_bridge';

    if (this.modeASteps.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="px-2 py-2 text-center text-fg-muted font-sans">暂无温度映射行；点击「扫描通道」、「+ 添加行」或「载入 3 温演示波形」。</td></tr>`;
      return;
    }

    const buildChannelOptions = (selectedId: string, allowEmpty?: string) => {
      let opts = allowEmpty ? `<option value="">${escapeHtml(allowEmpty)}</option>` : '';
      for (const ch of chs) {
        const sel = ch.id === selectedId ? ' selected' : '';
        opts += `<option value="${escapeHtml(ch.id)}"${sel}>${escapeHtml(scopeChannelLabel(ch))}</option>`;
      }
      if (!opts) opts = '<option value="">无可用通道</option>';
      return opts;
    };

    tbody.innerHTML = this.modeASteps
      .map((row) => {
        const badge = PROVENANCE_BADGE_MAP[row.provenance] || PROVENANCE_BADGE_MAP.unverified;
        const sourceCell =
          powerMode === 'silicon_direct'
            ? `<select data-rom-field="channelId" data-row="${row.rowId}" aria-label="Silicon Power Channel" class="w-full bg-panel border border-line rounded-xs px-1 py-0.5 text-cyan-200 font-mono text-[10px]">${buildChannelOptions(row.channelId, '选择硅片功率')}</select>`
            : `<div class="grid grid-cols-2 gap-1">
                <select data-rom-field="vdsChannelId" data-row="${row.rowId}" aria-label="Vds Channel" class="w-full bg-panel border border-line rounded-xs px-1 py-0.5 text-cyan-200 font-mono text-[10px]">${buildChannelOptions(row.vdsChannelId, '选择 Vds')}</select>
                <select data-rom-field="idsChannelId" data-row="${row.rowId}" aria-label="Ids Channel" class="w-full bg-panel border border-line rounded-xs px-1 py-0.5 text-emerald-200 font-mono text-[10px]">${buildChannelOptions(row.idsChannelId, '选择 Ids')}</select>
              </div>`;

        return `
          <tr class="border-t border-line/70">
            <td class="px-1.5 py-1 text-center">
              <input type="checkbox" data-rom-field="enabled" data-row="${row.rowId}" ${row.enabled ? 'checked' : ''} class="accent-cyan-400 cursor-pointer" />
            </td>
            <td class="px-1.5 py-1 min-w-[140px]">${sourceCell}</td>
            <td class="px-1.5 py-1 w-20">
              <input type="number" step="0.5" data-rom-field="tjRaw" data-row="${row.rowId}" value="${escapeHtml(row.tjRaw)}" placeholder="实际°C" class="w-full bg-panel border border-line rounded-xs px-1.5 py-0.5 text-white font-mono text-[10px]" />
            </td>
            <td class="px-1.5 py-1 w-20 therm-rom-hb-only ${isHb ? '' : 'hidden'}">
              <input type="number" step="0.5" data-rom-field="tjLowRaw" data-row="${row.rowId}" value="${escapeHtml(row.tjLowRaw)}" placeholder="同温" class="w-full bg-panel border border-line rounded-xs px-1.5 py-0.5 text-fg font-mono text-[10px]" />
            </td>
            <td class="px-1.5 py-1 min-w-[110px] therm-rom-hb-only ${isHb ? '' : 'hidden'}">
              <select data-rom-field="lowChannelId" data-row="${row.rowId}" aria-label="下管功率或 Vds" class="w-full bg-panel border border-line rounded-xs px-1 py-0.5 text-fg font-mono text-[10px]">${buildChannelOptions(row.lowChannelId, powerMode === 'silicon_direct' ? '选择下管功率' : '选择下管 Vds')}</select>
              ${powerMode === 'port_vds_ids' ? `<select data-rom-field="lowIdsId" data-row="${row.rowId}" aria-label="下管 Ids" class="w-full bg-panel border border-line">${buildChannelOptions(row.lowIdsId, '选择下管 Ids')}</select>` : ''}
              <select data-rom-field="lowVgsId" data-row="${row.rowId}" aria-label="下管 Vgs" class="w-full bg-panel border border-line">${buildChannelOptions(row.lowVgsId, '下管 Vgs（可选）')}</select>
              <input type="number" min="0" step="any" data-rom-field="qrrNcRaw" data-row="${row.rowId}" value="${escapeHtml(row.qrrNcRaw)}" aria-label="恢复电荷 (nC)" placeholder="Qrr (nC，可选)" class="w-full bg-panel border border-line" />
            </td>
            <td class="px-1.5 py-1 whitespace-nowrap">
              <span class="inline-block px-1.5 py-0.5 border rounded-xs font-mono text-[9px] ${badge.cls}">${badge.label}</span>
            </td>
            <td class="px-1.5 py-1 text-center">
              <button type="button" data-rom-del="${row.rowId}" aria-label="Remove temperature row" class="text-fg-muted hover:text-rose-300 px-1 cursor-pointer">×</button>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-rom-field]').forEach((el) => {
      const eventName = el.tagName === 'INPUT' && el.getAttribute('type') !== 'checkbox' ? 'input' : 'change';
      el.addEventListener(eventName, () => {
        const rowId = el.getAttribute('data-row');
        const field = el.getAttribute('data-rom-field');
        const row = this.modeASteps.find((r) => r.rowId === rowId);
        if (!row || !field) return;
        if (field === 'enabled') {
          row.enabled = (el as HTMLInputElement).checked;
        } else if (field === 'channelId' || field === 'vdsChannelId') {
          row[field] = el.value;
          const ch = tab?.channels[el.value];
          const inferred = ch && inferTemperaturesFromChannel(ch);
          row.tjRaw = inferred?.tjC?.toString() ?? '';
          row.tjLowRaw = inferred?.tjLowC?.toString() ?? '';
          row.provenance = inferred?.provenance ?? 'unverified';
          this.renderModeAStepRows();
        } else if (field === 'idsChannelId') {
          row.idsChannelId = el.value;
        } else if (field === 'lowChannelId' || field === 'lowIdsId' || field === 'lowVgsId' || field === 'qrrNcRaw') {
          row[field] = el.value;
        } else if (field === 'tjRaw') {
          row.tjRaw = el.value;
          const num = parseOptionalFinite(row.tjRaw);
          row.provenance = num !== undefined ? 'user_mapped' : 'unverified';
        } else if (field === 'tjLowRaw') {
          row.tjLowRaw = el.value;
        }
      });
    });

    tbody.querySelectorAll<HTMLButtonElement>('button[data-rom-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rowId = btn.getAttribute('data-rom-del');
        this.invalidateResult('A');
        this.modeASteps = this.modeASteps.filter((r) => r.rowId !== rowId);
        this.renderModeAStepRows();
      });
    });
  }

  private async importCompanionLogFile(file: File): Promise<void> {
    const tab = this.host.getActiveTab();
    if (!tab) {
      this.host.showToast('当前没有激活的波形标签页，请先导入 .raw/.txt 波形再匹配配套 .log。', 'warn');
      return;
    }
    try {
      const text = await file.text();
      const runs = parseLtspiceLogStepRuns(text);
      if (runs.length === 0) {
        this.host.showToast('未在该 .log 文件中解析到任何 `.step` 行。', 'warn');
        return;
      }

      // Match channels that carry a `Run <n>` tag against exact 1-based log run indices
      const chs = tab.drawOrder.map((id) => tab.channels[id]).filter(Boolean);
      const runIndexRegex = /\[(?:Run|Step)\s+(\d+)/i;
      let maxRunIdx = 0;
      const runChannels: Array<{ ch: WaveformChannel; runIdx: number }> = [];
      for (const ch of chs) {
        const m = runIndexRegex.exec(ch.name) || runIndexRegex.exec(ch.ltspiceStepLabel || '');
        if (m) {
          const idx = parseInt(m[1], 10);
          if (idx >= 1) {
            if (idx > maxRunIdx) maxRunIdx = idx;
            runChannels.push({ ch, runIdx: idx });
          }
        }
      }

      if (runChannels.length === 0) {
        this.host.showToast(`已从 ${file.name} 解析到 ${runs.length} 组 .step，但当前标签页通道未包含 [Run N] 步进标记。`, 'warn');
        return;
      }
      if (maxRunIdx !== runs.length) {
        this.host.showToast(
          `拒绝静默对齐：.log 包含 ${runs.length} 组 .step，但当前波形最大 Run 编号为 ${maxRunIdx}，数量不匹配。`,
          'error'
        );
        return;
      }

      let matchedCount = 0;
      for (const { ch, runIdx } of runChannels) {
        const run = runs[runIdx - 1];
        if (!run) continue;
        ch.stepParams = { ...(ch.stepParams || {}), ...run.stepParams };
        ch.ltspiceStepLabel = `log:${run.stepLabel}`;
        matchedCount++;
      }

      this.scanStepsFromActiveTab(false);
      this.host.showToast(`已按 run 严格核对并写入 ${matchedCount} 个通道的 .log 步进参数 (${runs.length} runs)。`, 'info');
    } catch (err: any) {
      this.host.showToast(`读取 .log 失败: ${err?.message || err}`, 'error');
    }
  }

  private loadModeADemoWaveforms(): void {
    const demo = generateModeADemoTempChannels();
    const firstP = demo.channels.find((c) => c.id.startsWith('rom_demo_p_')) || demo.channels[0];
    const vgsCh = demo.channels.find((c) => c.id === 'rom_demo_vgs');

    const channelsMap: Record<string, WaveformChannel> = {};
    const drawOrder: string[] = [];
    for (const ch of demo.channels) {
      channelsMap[ch.id] = ch;
      drawOrder.push(ch.id);
    }

    const newTab: TabState = {
      id: `rom_mode_a_demo_${Date.now()}`,
      fileName: 'MOS_3Temp_SiliconPower_Demo.raw',
      channels: channelsMap,
      drawOrder,
      activeChannelId: firstP.id,
      separateView: true,
      plotMode: 'time',
      view: { startIndex: 0, endIndex: firstP.t.length },
      cursors: { enabled: false, mode: 'off', x1: null, x2: null, y1: null, y2: null, trackingChannel: firstP.id },
      measurementGate: 'entire',
      selectedMeasurements: [],
      triggerConfig: { enabled: false, channelId: (vgsCh || firstP).id, type: 'rising', level: 5, positionPercent: 10 },
      fftOptions: { window: 'hann', scale: 'db', range: 'view', removeDC: true, zeroPadding: 1 },
      motorConfig: { enabled: false, rpm: null, polePairs: null },
      annotations: [],
      annotationMode: false,
      annotationsVisible: true,
      isOverlap: false,
    };

    // Switch Tab 2 to silicon_direct and entire gate
    const sourceSel = document.getElementById('thermLossPowerSourceSelect') as HTMLSelectElement | null;
    if (sourceSel) sourceSel.value = 'silicon_direct';
    const gateSel = document.getElementById('thermLossGateSelect') as HTMLSelectElement | null;
    if (gateSel) gateSel.value = 'entire';
    this.syncPowerSourceUi();

    this.host.addDemoTab(newTab);
    this.lastScannedTabId = newTab.id;
    this.host.refreshChannelSelectors();

    const pSel = document.getElementById('thermLossSiliconPowerSelect') as HTMLSelectElement | null;
    if (pSel) pSel.value = firstP.id;
    const vgsSel = document.getElementById('thermLossVgsSelect') as HTMLSelectElement | null;
    if (vgsSel && vgsCh) vgsSel.value = vgsCh.id;

    this.scanStepsFromActiveTab(false);
    this.host.showToast('已载入 3 温硅片功率演示波形（Tj = 25°C / 85°C / 150°C，含 Vgs 三态切分）。', 'info');
  }

  private readTab4RdsCurveIntoCondCoeffs(): void {
    const raw = (document.getElementById('focRdsTempCurveJsonInput') as HTMLTextAreaElement | null)?.value?.trim();
    if (!raw) {
      this.host.showToast('Tab 4 的 Rds(on)-Tj JSON 输入框为空，请先在 Tab 4 载入或同步器件曲线。', 'warn');
      return;
    }
    try {
      const curve = parseRdsOnTempCurveImportJson(raw);
      validateRdsOnTempCurve(curve);
      const pts = curve.points;
      if (pts.length < 2) {
        throw new Error('Rds(on)-Tj 曲线至少需要 2 个温度点。');
      }

      // Fit k(T) = 1 + c1*dT + c2*dT^2 (where dT = T - 25) against ratioTo25C
      let c1 = 0;
      let c2 = 0;
      if (pts.length >= 3) {
        let s11 = 0, s12 = 0, s22 = 0, b1 = 0, b2 = 0;
        for (const pt of pts) {
          const dT = pt.tjC - 25;
          const y = pt.ratioTo25C - 1;
          const dT2 = dT * dT;
          s11 += dT * dT;
          s12 += dT * dT2;
          s22 += dT2 * dT2;
          b1 += dT * y;
          b2 += dT2 * y;
        }
        const sol = solveLinearSystemGaussian(
          [
            [s11, s12],
            [s12, s22],
          ],
          [b1, b2]
        );
        if (sol) {
          c1 = sol[0];
          c2 = sol[1];
        }
      } else {
        const dT = pts[1].tjC - pts[0].tjC;
        if (Math.abs(dT) > 1e-6) {
          c1 = (pts[1].ratioTo25C - pts[0].ratioTo25C) / dT;
        }
      }

      const c1El = document.getElementById('thermRomModeAC1CondInput') as HTMLInputElement | null;
      const c2El = document.getElementById('thermRomModeAC2CondInput') as HTMLInputElement | null;
      const srcEl = document.getElementById('thermRomModeACondSourceInput') as HTMLInputElement | null;
      if (c1El) c1El.value = (c1 * 100).toFixed(4);
      if (c2El) c2El.value = (c2 * 100).toExponential(3);
      if (srcEl) srcEl.value = `Tab 4 Rds(on)-Tj (${curve.partNumber || curve.label || '已确认曲线'})`;
      this.host.showToast(
        `已读取 Tab 4 Rds(on)-Tj 到导通项 cond（c1=${(c1 * 100).toFixed(3)}%/°C；不外推到开关/死区或总功率单轨）。`,
        'info'
      );
    } catch (err: any) {
      this.host.showToast(`读取 Tab 4 Rds(on)-Tj 失败: ${err?.message || err}`, 'error');
    }
  }

  private runModeAExtraction(): void {
    this.invalidateResult('A');
    const tab = this.host.getActiveTab();
    if (!tab) {
      this.host.showToast('请先载入波形（或点击「载入 3 温演示波形」）。', 'warn');
      return;
    }

    const powerMode = this.getPowerSourceMode();
    const topo = ((document.getElementById('thermRomModeATopoSelect') as HTMLSelectElement | null)?.value || 'single_mos') as RomTopologyMode;
    const gate = ((document.getElementById('thermLossGateSelect') as HTMLSelectElement | null)?.value || 'view') as 'entire' | 'view' | 'cursors';
    const vgsId = (document.getElementById('thermLossVgsSelect') as HTMLSelectElement | null)?.value || '';
    const gateTemplate = tab.channels[vgsId];
    const channels = Object.values(tab.channels);

    const enabledRows = this.modeASteps.filter((r) => r.enabled);
    if (enabledRows.length === 0) {
      this.host.showToast('请至少启用 1 行温度映射数据。', 'warn');
      return;
    }

    const steps: TempStepWaveform[] = [];
    for (let idx = 0; idx < enabledRows.length; idx++) {
      const row = enabledRows[idx];
      const tjC = parseOptionalFinite(row.tjRaw);
      if (tjC === undefined) {
        this.host.showToast(`第 ${idx + 1} 行缺少可核对结温 Tj (°C)。请填入实际结温或导入配套 .log（绝不按 Run 编号猜测）。`, 'error');
        return;
      }
      const tjLowC = topo === 'half_bridge' ? parseOptionalFinite(row.tjLowRaw) : undefined;
      const qrrNc = parseOptionalFinite(row.qrrNcRaw);

      const anchor = tab.channels[powerMode === 'silicon_direct' ? row.channelId : row.vdsChannelId];
      const lowSignal = topo === 'half_bridge' ? tab.channels[row.lowChannelId] : undefined;
      const lowIds = topo === 'half_bridge' && powerMode === 'port_vds_ids' ? tab.channels[row.lowIdsId] : undefined;
      const lowGate = topo === 'half_bridge' ? tab.channels[row.lowVgsId] : undefined;
      const mapped = [anchor, lowSignal, lowIds, lowGate];
      if (powerMode === 'port_vds_ids') mapped.push(tab.channels[row.idsChannelId]);
      const runKeys = new Set(mapped.filter(ch => ch !== undefined).map(waveformRunKey).filter(Boolean));
      if (runKeys.size > 1) {
        this.host.showToast(`第 ${idx + 1} 行含有不同 run 的通道，请核对映射。`, 'error');
        return;
      }
      const vgsCh = anchor && gateTemplate && waveformRunKey(gateTemplate)
        ? signalInRun(channels, gateTemplate, anchor) : gateTemplate;
      if (powerMode === 'silicon_direct') {
        const pCh = tab.channels[row.channelId];
        if (!pCh) {
          this.host.showToast(`第 ${idx + 1} 行未选择有效的硅片功率通道。`, 'error');
          return;
        }
        steps.push({
          id: `${pCh.id}_${idx}`,
          label: `${pCh.name} (Tj=${tjC}°C)`,
          tjC,
          tjLowC,
          tempProvenance: row.provenance === 'unverified' ? 'user_mapped' : row.provenance,
          powerSource: 'silicon_direct',
          pSilicon: pCh,
          pSiliconLow: lowSignal,
          vgsLow: lowGate,
          vgs: vgsCh,
          stepParams: pCh.stepParams,
          recoveryMeasurement: qrrNc !== undefined ? { qRrNc: qrrNc, sourceNote: '用户输入恢复电荷' } : undefined,
        });
      } else {
        const vdsCh = tab.channels[row.vdsChannelId];
        const idsCh = tab.channels[row.idsChannelId];
        if (!vdsCh || !idsCh) {
          this.host.showToast(`第 ${idx + 1} 行未选择有效的 Vds / Ids 通道。`, 'error');
          return;
        }
        steps.push({
          id: `${vdsCh.id}_${idsCh.id}_${idx}`,
          label: `${vdsCh.name}×${idsCh.name} (Tj=${tjC}°C)`,
          tjC,
          tjLowC,
          tempProvenance: row.provenance === 'unverified' ? 'user_mapped' : row.provenance,
          powerSource: 'port_vds_ids',
          vds: vdsCh,
          vdsLow: lowSignal,
          idsLow: lowIds,
          vgsLow: lowGate,
          ids: idsCh,
          vgs: vgsCh,
          stepParams: vdsCh.stepParams || idsCh.stepParams,
          recoveryMeasurement: qrrNc !== undefined ? { qRrNc: qrrNc, sourceNote: '用户输入恢复电荷' } : undefined,
        });
      }
    }

    const refCh = steps[0].pSilicon || steps[0].vds!;
    const rng = this.host.getGateRange(tab, refCh, gate);

    const winUs = parseOptionalFinite((document.getElementById('thermRomModeAWinUsInput') as HTMLInputElement | null)?.value);
    const maxPts = parseOptionalFinite((document.getElementById('thermRomModeAMaxPtsInput') as HTMLInputElement | null)?.value) ?? 200;
    const repeatForever = (document.getElementById('thermRomModeARepeatChk') as HTMLInputElement | null)?.checked ?? false;
    const subcktName = (document.getElementById('thermRomModeASubcktInput') as HTMLInputElement | null)?.value?.trim() || (topo === 'half_bridge' ? 'HB_LOSS_ENV' : 'MOS_LOSS_ENV');
    const deskewNs = parseOptionalFinite((document.getElementById('thermLossDeskewInput') as HTMLInputElement | null)?.value) ?? 0;
    const eossUj = parseOptionalFinite((document.getElementById('thermLossEossInput') as HTMLInputElement | null)?.value) ?? 0;

    // Single-temp component coefficients (strictly scoped by rail)
    const c1CondPct = parseOptionalFinite((document.getElementById('thermRomModeAC1CondInput') as HTMLInputElement | null)?.value);
    const c2CondPct = parseOptionalFinite((document.getElementById('thermRomModeAC2CondInput') as HTMLInputElement | null)?.value);
    const s1SwPct = parseOptionalFinite((document.getElementById('thermRomModeAS1SwInput') as HTMLInputElement | null)?.value);
    const d1DtPct = parseOptionalFinite((document.getElementById('thermRomModeAD1DtInput') as HTMLInputElement | null)?.value);
    const c1TotPct = parseOptionalFinite((document.getElementById('thermRomModeAC1TotInput') as HTMLInputElement | null)?.value);

    const condSource = (document.getElementById('thermRomModeACondSourceInput') as HTMLInputElement | null)?.value?.trim();
    const swSource = (document.getElementById('thermRomModeASwSourceInput') as HTMLInputElement | null)?.value?.trim();
    const dtSource = (document.getElementById('thermRomModeADtSourceInput') as HTMLInputElement | null)?.value?.trim();
    const totSource = (document.getElementById('thermRomModeATotSourceInput') as HTMLInputElement | null)?.value?.trim();

    const singleTempFallback: SingleTempFallbackCoeffs = {
      c1CondPerC: c1CondPct !== undefined ? c1CondPct / 100 : undefined,
      c2CondPerC2: c2CondPct !== undefined ? c2CondPct / 100 : undefined,
      condSourceNote: condSource || undefined,
      s1SwPerC: s1SwPct !== undefined ? s1SwPct / 100 : undefined,
      swSourceNote: swSource || undefined,
      d1DtPerC: d1DtPct !== undefined ? d1DtPct / 100 : undefined,
      dtSourceNote: dtSource || undefined,
      c1TotPerC: c1TotPct !== undefined ? c1TotPct / 100 : undefined,
      totSourceNote: totSource || undefined,
    };

    try {
      const result = extractTempPowerRomModeA(steps, {
        topology: topo,
        tRefC: 25,
        tStart: rng.tStart,
        tEnd: rng.tEnd,
        envelopeWindowSec: winUs !== undefined && winUs > 0 ? winUs * 1e-6 : undefined,
        maxPwlPoints: Math.max(10, Math.round(maxPts)),
        energyTolerancePct: 0.5,
        repeatForever,
        deskewNs,
        eossUj,
        singleTempFallback,
        subcktName,
        deviceLabel: tab.fileName,
      });

      const bundle = exportModeASpiceBundle(result);
      this.lastModeAResult = result;
      this.lastModeABundle = bundle;
      this.renderModeAResult(result, bundle);

      this.host.showToast(
        `模式 A 模型 ${bundle.subcktName} 生成完成（${result.runCoverage.participatingRuns} runs，PWL 能量误差 ${bundle.verificationSummary.pwlEnergyDriftPct.toFixed(3)}%）。`,
        result.physicsAudit.severity === 'error' ? 'warn' : 'info'
      );
    } catch (err: any) {
      this.host.showToast(`模式 A 提取失败: ${err?.message || err}`, 'error');
    }
  }

  private renderModeAResult(result: TempPowerRomModeAResult, bundle: TempPowerSpiceBundle): void {
    const wrap = document.getElementById('thermRomModeAResultWrap');
    if (wrap) wrap.classList.remove('hidden');

    // Enable export buttons
    ['thermRomModeACopyLibBtn', 'thermRomModeADownloadLibBtn', 'thermRomModeADownloadAsyBtn', 'thermRomModeADownloadCirBtn'].forEach((id) => {
      const btn = document.getElementById(id) as HTMLButtonElement | null;
      if (btn) btn.disabled = false;
    });

    // Provenance & coverage
    const provBadge = document.getElementById('thermRomModeAProvenanceBadge');
    if (provBadge) {
      const isOk = result.provenance === 'MEASURED_MULTI_TEMP_QUADRATIC' || result.provenance === 'MEASURED_MULTI_TEMP_LINEAR';
      provBadge.className = isOk
        ? 'px-1.5 py-0.5 bg-emerald-950/50 border border-emerald-600/60 text-emerald-200 font-mono text-[10px] rounded-xs'
        : 'px-1.5 py-0.5 bg-amber-950/50 border border-amber-600/60 text-amber-200 font-mono text-[10px] rounded-xs';
      provBadge.textContent = result.provenanceLabel;
    }

    const covEl = document.getElementById('thermRomModeACoverageText');
    if (covEl) {
      const tempList = result.runCoverage.distinctTempsC.map((t) => `${t}°C`).join(', ');
      const splitStr = result.splitMode === 'three_rail' ? '三轨 (cond/sw/dt)' : '单轨总功率 (tot)';
      covEl.textContent = `参与 ${result.runCoverage.participatingRuns} runs · 温度覆盖 [${tempList}] · 基线采自 Tb=${result.baseCaptureTempC}°C (归一 Tref=25°C) · ${splitStr} · Δt_env=${(result.envelopeWindowSec * 1e6).toFixed(1)}µs`;
    }

    // Unknown total-power temp response banner
    const unknownBanner = document.getElementById('thermRomModeAUnknownBanner');
    if (unknownBanner) {
      unknownBanner.classList.toggle('hidden', !result.totalPowerTempResponseUnknown);
    }

    // 3 Separate Error Metrics
    const setText = (id: string, text: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    const pwlErr = bundle.verificationSummary.pwlEnergyDriftPct;
    const gridErr = result.maxIntegralRelErrPct;
    const winErr = result.maxWindowRelErrPct;

    setText('thermRomModeAKpiPwlErr', `${pwlErr.toFixed(3)}% (<0.5% ${pwlErr < 0.5 ? '✓' : '⚠'})`);
    setText('thermRomModeAKpiGridErr', `整段 ${gridErr.toFixed(2)}% / 逐窗 ${winErr.toFixed(2)}% (<3% ${gridErr < 3 ? '✓' : '⚠'})`);
    setText('thermRomModeAKpiLtspiceErr', '待验证（需 LTspice 实跑 .cir <1%）');

    // Coefficient & Provenance Table
    const coeffBody = document.getElementById('thermRomModeACoeffBody');
    if (coeffBody) {
      const railOrder: PowerRailKey[] = result.splitMode === 'three_rail' ? ['cond', 'sw', 'dt'] : ['tot'];
      const railLabels: Record<PowerRailKey, string> = {
        cond: '导通 (cond)',
        sw: '开关 (sw)',
        dt: '死区续流 (dt)',
        tot: '总功率 (tot)',
      };
      coeffBody.innerHTML = railOrder
        .filter((k) => Boolean(result.fits[k] && result.railsHigh[k]))
        .map((k) => {
          const fit = result.fits[k]!;
          const rail = result.railsHigh[k]!;
          return `
            <tr class="border-t border-line/70">
              <td class="px-2 py-1 font-semibold text-fg">${railLabels[k]}</td>
              <td class="px-2 py-1 text-cyan-200">${rail.compressedPointCount}/${rail.originalPointCount} 点 (${rail.energyErrorPct.toFixed(3)}%)</td>
              <td class="px-2 py-1">${fit.pRefW.toFixed(3)} W</td>
              <td class="px-2 py-1">${(fit.c1 * 100).toFixed(3)}%/°C</td>
              <td class="px-2 py-1">${fit.c2 === 0 ? '0' : (fit.c2 * 100).toExponential(2) + '%/°C²'}</td>
              <td class="px-2 py-1">${rail.kAtBaseCapture.toFixed(4)}</td>
              <td class="px-2 py-1">${fit.maxIntegralRelErrPct.toFixed(2)}% / ${(fit.maxWindowRelErrPct ?? 0).toFixed(2)}%</td>
              <td class="px-2 py-1 font-sans text-[10px] text-fg-secondary">${escapeHtml(fit.sourceNote)}</td>
            </tr>
          `;
        })
        .join('');
    }

    // Physics audit pills
    const checksEl = document.getElementById('thermRomModeAAuditChecks');
    if (checksEl) {
      checksEl.innerHTML = result.physicsAudit.checks
        .map((c) => {
          const cls =
            c.status === 'pass'
              ? 'border-emerald-600/60 bg-emerald-950/50 text-emerald-200'
              : c.status === 'warn'
                ? 'border-amber-600/60 bg-amber-950/50 text-amber-200'
                : 'border-rose-600/60 bg-rose-950/50 text-rose-200';
          const icon = c.status === 'pass' ? '✓' : c.status === 'warn' ? '▲' : '✖';
          return `<span class="px-1.5 py-0.5 border rounded-xs ${cls}" title="${escapeHtml(c.detail)}">${icon} ${escapeHtml(c.label)}</span>`;
        })
        .join('');
    }

    // Warnings
    const warnBox = document.getElementById('thermRomModeAWarningsBox');
    if (warnBox) {
      const allWarns = [...result.warnings, ...bundle.validation.errors, ...bundle.validation.warnings];
      if (allWarns.length > 0) {
        warnBox.classList.remove('hidden');
        warnBox.innerHTML = allWarns.map((w) => `<div>▲ ${escapeHtml(w)}</div>`).join('');
      } else {
        warnBox.classList.add('hidden');
        warnBox.innerHTML = '';
      }
    }

    // Spice validation badge & textarea
    const spiceBadge = document.getElementById('thermRomModeASpiceBadge');
    if (spiceBadge) {
      spiceBadge.className = bundle.validation.valid
        ? 'px-1.5 py-0.5 bg-emerald-950/50 border border-emerald-600/60 text-emerald-200 font-mono text-[10px] rounded-xs'
        : 'px-1.5 py-0.5 bg-rose-950/50 border border-rose-600/60 text-rose-200 font-mono text-[10px] rounded-xs';
      spiceBadge.textContent = bundle.validation.valid
        ? `VALID · ${bundle.pins.join(' ')}`
        : `ERR (${bundle.validation.errors.length})`;
    }

    const ta = document.getElementById('thermRomModeASpiceTextarea') as HTMLTextAreaElement | null;
    if (ta) ta.value = bundle.libText;
  }

  // ==================== Mode B (Tab 5 HB_LOSS_ROM) ====================

  private loadModeBDemoMatrix(): void {
    const pts = generateModeBDemoDptMatrix();
    this.host.setDptMatrix(pts);
    this.refreshDptState();
    this.host.showToast(
      `已载入 ${pts.length} 组多电流×多温度 DPT 演示矩阵（48V · 20/40/60A · 25/85/150°C），可直接提取 HB_LOSS_ROM。`,
      'info'
    );
  }

  private runModeBExtraction(): void {
    this.invalidateResult('B');
    let dptPoints = this.host.getDptMatrix();
    if (!dptPoints.length) {
      const point = this.host.getConfirmedDptPoint();
      if (!point) return;
      dptPoints = [point];
    }

    const rdsOn25Mohm = parseOptionalFinite((document.getElementById('thermRomModeBRds25Input') as HTMLInputElement | null)?.value);
    const alphaPct = parseOptionalFinite((document.getElementById('thermRomModeBAlphaInput') as HTMLInputElement | null)?.value);
    const vsd25V = parseOptionalFinite((document.getElementById('thermRomModeBVsdInput') as HTMLInputElement | null)?.value);
    const tDeadNs = parseOptionalFinite((document.getElementById('thermRomModeBTdeadInput') as HTMLInputElement | null)?.value);
    const iEpsA = parseOptionalFinite((document.getElementById('thermRomModeBIEpsInput') as HTMLInputElement | null)?.value) ?? 0.5;
    const kRrPct = parseOptionalFinite((document.getElementById('thermRomModeBKrrInput') as HTMLInputElement | null)?.value);
    const vsdSource = (document.getElementById('thermRomModeBVsdSourceInput') as HTMLInputElement | null)?.value?.trim() || '用户输入';
    const tDeadSource = (document.getElementById('thermRomModeBTdeadSourceInput') as HTMLInputElement | null)?.value?.trim() || '用户输入';
    const subcktName = (document.getElementById('thermRomModeBSubcktInput') as HTMLInputElement | null)?.value?.trim() || 'HB_LOSS_ROM';

    if (!(rdsOn25Mohm && rdsOn25Mohm > 0)) {
      this.host.showToast('请填入有效的 25°C 导通电阻 Rds(on)@25°C (mΩ)。', 'error');
      return;
    }
    if (vsd25V === undefined || vsd25V < 0) {
      this.host.showToast('请填入有效的体二极管压降 Vsd@25°C (V)。', 'error');
      return;
    }
    if (tDeadNs === undefined || tDeadNs < 0) {
      this.host.showToast('请填入有效的死区时间 t_dead (ns)。', 'error');
      return;
    }

    try {
      const rdsTempSamples = parseStaticRdsSamples((document.getElementById('thermRomStaticSamples') as HTMLTextAreaElement).value);
      const dptCrossPoints = parseCrossDptSamples((document.getElementById('thermRomCrossSamples') as HTMLTextAreaElement).value);
      const sampleSource = (document.getElementById('thermRomSampleSource') as HTMLSelectElement).value;
      const result = extractTempPowerRomModeB({
        rdsTempSamples,
        dptCrossPoints,
        sampleSource: sampleSource === 'simulation' ? 'simulation' : sampleSource === 'measured' ? 'measured' : 'user_import',
        dptPoints,
        rdsOn25Mohm,
        rdsAlphaPerC: alphaPct !== undefined ? alphaPct / 100 : 0.0045,
        vsd25V,
        vsdSource,
        tDeadNs,
        tDeadSource,
        iEpsA,
        qrrCrossSlopePerC: kRrPct !== undefined ? kRrPct / 100 : undefined,
        subcktName,
        deviceLabel: this.host.getActiveTab()?.fileName || 'DPT_4D_LUT',
      });

      const bundle = exportModeBSpiceBundle(result);
      this.lastModeBResult = result;
      this.lastModeBBundle = bundle;
      this.renderModeBResult(result, bundle);

      this.host.showToast(
        `模式 B ${bundle.subcktName} 提取完成（网格最大误差 ${result.maxFitRelErrPct.toFixed(2)}%，支持一键同步 Rds(on)-Tj 到 Tab 4）。`,
        result.physicsAudit.severity === 'error' ? 'warn' : 'info'
      );
    } catch (err: any) {
      this.host.showToast(`模式 B 提取失败: ${err?.message || err}`, 'error');
    }
  }

  private renderModeBResult(result: TempPowerRomModeBResult, bundle: TempPowerSpiceBundle): void {
    const wrap = document.getElementById('thermRomModeBResultWrap');
    if (wrap) wrap.classList.remove('hidden');

    [
      'thermRomModeBSyncTab4Btn',
      'thermRomModeBCopyLibBtn',
      'thermRomModeBDownloadLibBtn',
      'thermRomModeBDownloadAsyBtn',
      'thermRomModeBDownloadCirBtn',
    ].forEach((id) => {
      const btn = document.getElementById(id) as HTMLButtonElement | null;
      if (btn) btn.disabled = false;
    });

    const convEl = document.getElementById('thermRomModeBConventionsBox');
    if (convEl) {
      const c = result.conventions;
      convEl.innerHTML = [
        `<div><span class="text-cyan-300">电流与占空比约定：</span>${escapeHtml(c.iPhPositiveDirection)} · ${escapeHtml(c.dutyArmMapping)}</div>`,
        `<div><span class="text-cyan-300">周期开关与死区：</span>每周期 ${c.hardSwitchEventsPerCycle} 次硬开通 + ${c.hardSwitchEventsPerCycle} 次硬关断 · ${c.deadTimeIntervalsPerCycle}×t_dead (${(result.tDeadSec * 1e9).toFixed(0)} ns, 来源: ${escapeHtml(c.tDeadSource)}) · Vsd=${result.vsd25V.toFixed(2)} V (来源: ${escapeHtml(c.vsdSource)})</div>`,
        `<div><span class="text-cyan-300">Eon / Qrr 归属：</span>${escapeHtml(c.attributionNote)}</div>`,
      ].join('');
    }

    const setText = (id: string, text: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    setText('thermRomModeBKpiFitErr', `${result.maxFitRelErrPct.toFixed(2)}% (<3% ${result.maxFitRelErrPct < 3 ? '✓' : '⚠'})`);
    setText('thermRomModeBKpiAxes', `${result.activeAxes.join(', ') || '--'}${result.collapsedAxes.length > 0 ? ` (折叠: ${result.collapsedAxes.join(',')})` : ''}`);
    setText('thermRomModeBKpiCross', `${result.crossCoupling.status} (k_rr=${(result.crossCoupling.kRrSlopePerC * 100).toFixed(3)}%/°C)`);
    setText('thermRomModeBKpiLtspice', '待验证（需 LTspice 实跑 .cir <1%）');

    const paramsEl = document.getElementById('thermRomModeBParamsGrid');
    if (paramsEl) {
      paramsEl.innerHTML = `
        <div class="bg-panel border border-line rounded-xs p-1.5"><div class="text-[9px] text-fg-muted">Rds(on)@25°C / c1</div><div class="text-fg font-semibold">${(result.rdsOn25Ohm * 1e3).toFixed(2)} mΩ · ${(result.c1Cond * 100).toFixed(3)}%/°C</div></div>
        <div class="bg-panel border border-line rounded-xs p-1.5"><div class="text-[9px] text-fg-muted">Eon(Iref) / s1_on</div><div class="text-emerald-300 font-semibold">${((result.eOn0J + result.eOn1JPerA * result.iRefA + result.eOn2JPerA2 * result.iRefA * result.iRefA) * 1e6).toFixed(2)} µJ · ${(result.s1OnPerC * 100).toFixed(3)}%/°C</div></div>
        <div class="bg-panel border border-line rounded-xs p-1.5"><div class="text-[9px] text-fg-muted">Eoff(Iref) / s1_off</div><div class="text-cyan-300 font-semibold">${((result.eOff0J + result.eOff1JPerA * result.iRefA + result.eOff2JPerA2 * result.iRefA * result.iRefA) * 1e6).toFixed(2)} µJ · ${(result.s1OffPerC * 100).toFixed(3)}%/°C</div></div>
        <div class="bg-panel border border-line rounded-xs p-1.5"><div class="text-[9px] text-fg-muted">tanh I_eps / 引脚</div><div class="text-pink-200 font-semibold">${result.iEpsA} A · ${bundle.pins.length} pins</div></div>
      `;
    }

    const checksEl = document.getElementById('thermRomModeBAuditChecks');
    if (checksEl) {
      checksEl.innerHTML = result.physicsAudit.checks
        .map((c) => {
          const cls =
            c.status === 'pass'
              ? 'border-emerald-600/60 bg-emerald-950/50 text-emerald-200'
              : c.status === 'warn'
                ? 'border-amber-600/60 bg-amber-950/50 text-amber-200'
                : 'border-rose-600/60 bg-rose-950/50 text-rose-200';
          const icon = c.status === 'pass' ? '✓' : c.status === 'warn' ? '▲' : '✖';
          return `<span class="px-1.5 py-0.5 border rounded-xs ${cls}" title="${escapeHtml(c.detail)}">${icon} ${escapeHtml(c.label)}</span>`;
        })
        .join('');
    }

    const warnBox = document.getElementById('thermRomModeBWarningsBox');
    if (warnBox) {
      const allWarns = [...result.warnings, ...bundle.validation.errors, ...bundle.validation.warnings];
      if (allWarns.length > 0) {
        warnBox.classList.remove('hidden');
        warnBox.innerHTML = allWarns.map((w) => `<div>▲ ${escapeHtml(w)}</div>`).join('');
      } else {
        warnBox.classList.add('hidden');
        warnBox.innerHTML = '';
      }
    }

    const spiceBadge = document.getElementById('thermRomModeBSpiceBadge');
    if (spiceBadge) {
      spiceBadge.className = bundle.validation.valid
        ? 'px-1.5 py-0.5 bg-emerald-950/50 border border-emerald-600/60 text-emerald-200 font-mono text-[10px] rounded-xs'
        : 'px-1.5 py-0.5 bg-rose-950/50 border border-rose-600/60 text-rose-200 font-mono text-[10px] rounded-xs';
      spiceBadge.textContent = bundle.validation.valid
        ? `VALID · ${bundle.pins.join(' ')}`
        : `ERR (${bundle.validation.errors.length})`;
    }

    const ta = document.getElementById('thermRomModeBSpiceTextarea') as HTMLTextAreaElement | null;
    if (ta) ta.value = bundle.libText;
  }

  private syncModeBRdsCurveToTab4(): void {
    if (!this.lastModeBResult) {
      this.host.showToast('请先提取 HB_LOSS_ROM 模型。', 'warn');
      return;
    }
    const curve = this.lastModeBResult.rdsTempCurve;
    try {
      validateRdsOnTempCurve(curve);
    } catch (err: any) {
      this.host.showToast(`Rds(on)-Tj 曲线校验未通过: ${err?.message || err}`, 'error');
      return;
    }

    const doc = {
      schema: 'wave-test-rdson-temperature',
      schemaVersion: 1,
      label: curve.label || `${this.lastModeBResult.subcktName} Rds(on)-Tj`,
      provenance: curve.provenance || 'user_import',
      manufacturer: curve.manufacturer,
      partNumber: curve.partNumber || this.lastModeBResult.deviceLabel,
      referenceTemperatureC: 25,
      referenceGateVoltageV: curve.referenceGateVoltageV ?? 10,
      sourceNote: curve.sourceNote || `Synced from Tab 5 ${this.lastModeBResult.subcktName}`,
      points: curve.points.map((pt) => ({ tjC: pt.tjC, ratioTo25C: pt.ratioTo25C })),
    };

    const target = document.getElementById('focRdsTempCurveJsonInput') as HTMLTextAreaElement | null;
    if (!target) {
      this.host.showToast('未找到 Tab 4 的 Rds(on)-Tj 曲线输入框 (#focRdsTempCurveJsonInput)。', 'error');
      return;
    }

    target.value = JSON.stringify(doc, null, 2);
    target.dispatchEvent(new Event('input', { bubbles: true }));
    // Expand any collapsed <details> container around the Tab 4 Rds(on)-Tj input so the user sees the synced curve
    let ancestor: HTMLElement | null = target.parentElement;
    while (ancestor) {
      if (ancestor.tagName === 'DETAILS') {
        (ancestor as HTMLDetailsElement).open = true;
      }
      ancestor = ancestor.parentElement;
    }
    this.host.switchTab('foc');
    requestAnimationFrame(() => target.scrollIntoView({ block: 'nearest' }));
    this.host.showToast(
      `已将 ${curve.points.length} 点 Rds(on)-Tj 曲线同步到 Tab 4 FOC (#focRdsTempCurveJsonInput)。`,
      'info'
    );
  }
}
