/**
 * Global Ctrl+K / Cmd+K Command Palette
 * Zero-intrusion launcher indexing existing scope tools, exports, themes, cursors, and workspaces.
 */

import { escapeHtml } from '../utils/html';
import type { ThemeId } from '../types/models';

export interface CommandPaletteItem {
  id: string;
  group: string;
  label: string;
  keywords: string;
  shortcut?: string;
  action: () => void;
}

export function filterCommandItems<T extends Pick<CommandPaletteItem, 'label' | 'group' | 'keywords'>>(
  items: readonly T[],
  query: string
): T[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [...items];

  return items.filter((item) => {
    const haystack = `${item.label} ${item.group} ${item.keywords}`.toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

export interface CommandPaletteCallbacks {
  onApplyTheme: (themeId: ThemeId) => void;
  onSwitchWorkspace: (ws: 'scope' | 'focDyno') => void;
}

let overlayEl: HTMLElement | null = null;
let inputEl: HTMLInputElement | null = null;
let listEl: HTMLElement | null = null;
let prevFocusEl: HTMLElement | null = null;
let allCommands: CommandPaletteItem[] = [];
let filteredCommands: CommandPaletteItem[] = [];
let activeIdx = 0;
let initialized = false;

function clickElementById(id: string): void {
  const el = document.getElementById(id) as HTMLElement | null;
  if (!el) return;
  el.click();
}

function buildCommands(cb: CommandPaletteCallbacks): CommandPaletteItem[] {
  const ensureScopeThenClick = (id: string) => {
    if (document.body.dataset.workspace === 'focDyno') {
      cb.onSwitchWorkspace('scope');
    }
    requestAnimationFrame(() => clickElementById(id));
  };

  return [
    // 分析工具
    { id: 'tool-measure', group: '分析工具', label: '自动测量面板', keywords: 'measure rms vpp freq duty 测量 统计', shortcut: 'M', action: () => ensureScopeThenClick('openMeasureModalBtn') },
    { id: 'tool-compare', group: '分析工具', label: '多波形对比与误差分析', keywords: 'compare diff overlay reference 对比 参考', action: () => ensureScopeThenClick('openCompareModalBtn') },
    { id: 'tool-filter', group: '分析工具', label: '数字滤波器工作台', keywords: 'filter lowpass highpass notch butterworth 滤波 去噪', action: () => ensureScopeThenClick('openFilterModalBtn') },
    { id: 'tool-math', group: '分析工具', label: '数学运算 / Clarke 变换', keywords: 'math clarke formula expression 数学 公式', action: () => ensureScopeThenClick('openMathModalBtn') },
    { id: 'tool-anomaly', group: '分析工具', label: '异常毛刺扫描与容差带', keywords: 'anomaly glitch golden band scan 异常 毛刺 容差', action: () => ensureScopeThenClick('openAnomalyModalBtn') },
    { id: 'tool-bldc', group: '分析工具', label: 'BLDC / 三相电机与 PWM 分析', keywords: 'bldc motor hall pwm deadtime three phase 电机 霍尔 死区', action: () => ensureScopeThenClick('openBldcModalBtn') },
    { id: 'tool-thermal', group: '分析工具', label: '6-MOS 热仿真与结温工作台', keywords: 'thermal mos mosfet tj soa foster loss 热仿真 结温 损耗', action: () => ensureScopeThenClick('openThermalModalBtn') },
    { id: 'tool-edit', group: '分析工具', label: '波形编辑与时间对齐', keywords: 'edit ref scale offset shift 波形 编辑 对齐 平移', action: () => ensureScopeThenClick('openEditModalBtn') },
    { id: 'tool-batch', group: '分析工具', label: '批量多文件测量', keywords: 'batch multi file report 批量 测量', action: () => ensureScopeThenClick('openBatchModalBtn') },

    // 视图与游标
    { id: 'view-fit', group: '视图与游标', label: '适配全波形视图 (Fit)', keywords: 'fit reset zoom view 适配 全貌 复位', shortcut: 'F', action: () => ensureScopeThenClick('fitViewBtn') },
    { id: 'view-autoset', group: '视图与游标', label: '自动设置 (AutoSet)', keywords: 'autoset auto scale 125 自动 刻度', action: () => ensureScopeThenClick('autoSetBtn') },
    { id: 'view-time', group: '视图与游标', label: '切换至时域波形视图', keywords: 'time domain waveform 时域', action: () => ensureScopeThenClick('timeModeBtn') },
    { id: 'view-fft', group: '视图与游标', label: '切换至 FFT 频谱视图', keywords: 'fft spectrum frequency 频谱 谐波', action: () => ensureScopeThenClick('freqModeBtn') },
    { id: 'view-xy', group: '视图与游标', label: '切换至 XY 李萨如轨迹图', keywords: 'xy lissajous phase alpha beta 轨迹 相角', action: () => ensureScopeThenClick('xyModeBtn') },
    { id: 'cur-x', group: '视图与游标', label: '开启 X 时间游标', keywords: 'cursor x time delta 游标 时间', action: () => ensureScopeThenClick('curModeX') },
    { id: 'cur-xy', group: '视图与游标', label: '开启 X+Y 双向游标', keywords: 'cursor xy both 双向 游标', action: () => ensureScopeThenClick('curModeXY') },
    { id: 'cur-track', group: '视图与游标', label: '开启波形追踪游标', keywords: 'cursor track snap 追踪 吸附', action: () => ensureScopeThenClick('curModeTrack') },
    { id: 'cur-off', group: '视图与游标', label: '关闭游标', keywords: 'cursor off hide 关闭 游标', action: () => ensureScopeThenClick('curModeOff') },
    { id: 'cur-measure-range', group: '视图与游标', label: '测量游标区间 (X1–X2)', keywords: 'cursor gate measure range 测量 区间 游标', action: () => ensureScopeThenClick('cursorMeasureRangeBtn') },

    // 数据与导出
    { id: 'data-open', group: '数据与导出', label: '打开波形文件 (CSV / Excel / WFM / RAW)', keywords: 'open load import csv xlsx wfm raw graphx 导入 文件', action: () => ensureScopeThenClick('loadBtn') },
    { id: 'export-png', group: '数据与导出', label: '导出 PNG 示波器截图', keywords: 'export png screenshot image 截图 图片', shortcut: 'Ctrl+S', action: () => ensureScopeThenClick('headerExportPngBtn') },
    { id: 'export-crop', group: '数据与导出', label: '区间切片导出 (CSV / JSON)', keywords: 'crop slice export csv json 切片 区间', action: () => ensureScopeThenClick('headerCropExportBtn') },
    { id: 'export-report', group: '数据与导出', label: '生成测试报告 (HTML / PDF)', keywords: 'report html pdf print 报告', action: () => ensureScopeThenClick('exportReportHtmlBtn') },
    { id: 'export-svg', group: '数据与导出', label: '导出 SVG 矢量波形图', keywords: 'svg vector export 矢量', action: () => ensureScopeThenClick('exportSvgBtn') },
    { id: 'export-csv', group: '数据与导出', label: '导出完整波形 CSV', keywords: 'csv waveform export 导出', action: () => ensureScopeThenClick('exportCsvWaveformBtn') },
    { id: 'export-session', group: '数据与导出', label: '保存工程文件 (.graphx)', keywords: 'save session graphx project 工程 保存', action: () => ensureScopeThenClick('saveSessionBtn') },
    { id: 'export-standalone', group: '数据与导出', label: '导出离线单文件 (.html)', keywords: 'standalone offline html 离线 单文件', action: () => ensureScopeThenClick('exportStandaloneHtmlBtn') },

    // 工作区与主题
    { id: 'ws-scope', group: '工作区与主题', label: '切换到 示波器 工作区', keywords: 'workspace scope oscilloscope 示波器', action: () => cb.onSwitchWorkspace('scope') },
    { id: 'ws-foc', group: '工作区与主题', label: '切换到 FOC 测功台 工作区', keywords: 'workspace foc dyno motor pmsm 测功台 电机', action: () => cb.onSwitchWorkspace('focDyno') },
    { id: 'theme-daylight', group: '工作区与主题', label: '主题：现代浅灰 (Daylight)', keywords: 'theme light daylight 浅灰 明亮 主题', action: () => cb.onApplyTheme('daylight') },
    { id: 'theme-obsidian', group: '工作区与主题', label: '主题：精密深灰 (Obsidian)', keywords: 'theme dark obsidian 深灰 暗色 主题', action: () => cb.onApplyTheme('obsidian') },
    { id: 'theme-midnight', group: '工作区与主题', label: '主题：深海蓝 (Midnight)', keywords: 'theme midnight blue 深海蓝 主题', action: () => cb.onApplyTheme('midnight') },
    {
      id: 'help-shortcuts',
      group: '工作区与主题',
      label: '查看键盘快捷键一览',
      keywords: 'help shortcuts keyboard cheat sheet 快捷键 帮助',
      shortcut: '?',
      action: () => {
        const m = document.getElementById('shortcutsModal');
        if (m) m.style.display = 'flex';
      },
    },
  ];
}

function renderList(): void {
  if (!listEl) return;
  if (filteredCommands.length === 0) {
    listEl.innerHTML =
      '<div class="px-4 py-8 text-center text-xs text-fg-muted font-mono">未找到匹配命令，可尝试输入「测量 / FFT / 主题 / 热仿真 / 导出」</div>';
    return;
  }

  let html = '';
  let lastGroup = '';
  filteredCommands.forEach((cmd, idx) => {
    if (cmd.group !== lastGroup) {
      lastGroup = cmd.group;
      html += `<div class="px-3 pt-2 pb-1 text-[10px] font-semibold tracking-wide text-fg-muted uppercase">${escapeHtml(cmd.group)}</div>`;
    }
    const activeCls = idx === activeIdx ? ' is-active' : '';
    const kbdHtml = cmd.shortcut
      ? `<span class="wvp-cmd-palette-kbd">${escapeHtml(cmd.shortcut)}</span>`
      : '';
    html += `<button type="button" class="wvp-cmd-palette-item${activeCls}" data-cmd-idx="${idx}" role="option" aria-selected="${idx === activeIdx ? 'true' : 'false'}">
      <span class="truncate font-medium">${escapeHtml(cmd.label)}</span>
      ${kbdHtml}
    </button>`;
  });
  listEl.innerHTML = html;

  const activeBtn = listEl.querySelector('.wvp-cmd-palette-item.is-active') as HTMLElement | null;
  activeBtn?.scrollIntoView({ block: 'nearest' });
}

function executeCommandAt(index: number): void {
  const cmd = filteredCommands[index];
  if (!cmd) return;
  closeCommandPalette();
  cmd.action();
}

export function isCommandPaletteOpen(): boolean {
  return Boolean(overlayEl && !overlayEl.classList.contains('hidden'));
}

export function openCommandPalette(): void {
  if (!overlayEl || !inputEl) return;
  prevFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  overlayEl.classList.remove('hidden');
  inputEl.value = '';
  filteredCommands = [...allCommands];
  activeIdx = 0;
  renderList();
  requestAnimationFrame(() => {
    inputEl?.focus();
    inputEl?.select();
  });
}

export function closeCommandPalette(): boolean {
  if (!overlayEl || overlayEl.classList.contains('hidden')) return false;
  overlayEl.classList.add('hidden');
  if (prevFocusEl && prevFocusEl.isConnected) {
    try {
      prevFocusEl.focus({ preventScroll: true });
    } catch {
      // ignore focus restore error
    }
  }
  prevFocusEl = null;
  return true;
}

export function initCommandPalette(cb: CommandPaletteCallbacks): void {
  if (initialized) return;
  initialized = true;
  allCommands = buildCommands(cb);

  const overlay = document.createElement('div');
  overlay.id = 'wvpCommandPaletteOverlay';
  overlay.className = 'wvp-cmd-palette-overlay hidden';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', '快捷命令面板');
  overlay.innerHTML = `
    <div class="wvp-cmd-palette-dialog">
      <div class="flex items-center gap-2 px-3 py-2.5 border-b border-line bg-panel">
        <svg class="w-4 h-4 text-accent shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
        <input id="wvpCommandPaletteInput" type="text" autocomplete="off" spellcheck="false" placeholder="搜索命令、工具、导出、主题或工作区..." class="flex-1 min-w-0 bg-transparent text-xs text-fg placeholder:text-fg-muted focus:outline-none" />
        <span class="wvp-cmd-palette-kbd">ESC</span>
      </div>
      <div id="wvpCommandPaletteList" role="listbox" class="flex-1 overflow-y-auto py-1"></div>
      <div class="flex items-center justify-between px-3 py-1.5 border-t border-line bg-panel text-[10px] text-fg-muted font-mono">
        <span>↑↓ 选择 · Enter 执行</span>
        <span>Ctrl+K 打开/关闭</span>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  overlayEl = overlay;
  inputEl = overlay.querySelector('#wvpCommandPaletteInput') as HTMLInputElement;
  listEl = overlay.querySelector('#wvpCommandPaletteList') as HTMLElement;

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeCommandPalette();
  });

  inputEl.addEventListener('input', () => {
    filteredCommands = filterCommandItems(allCommands, inputEl?.value || '');
    activeIdx = 0;
    renderList();
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredCommands.length > 0) {
        activeIdx = (activeIdx + 1) % filteredCommands.length;
        renderList();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredCommands.length > 0) {
        activeIdx = (activeIdx - 1 + filteredCommands.length) % filteredCommands.length;
        renderList();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      executeCommandAt(activeIdx);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeCommandPalette();
    }
  });

  listEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest('[data-cmd-idx]') as HTMLElement | null;
    if (!btn) return;
    const idx = parseInt(btn.dataset.cmdIdx || '-1', 10);
    if (idx >= 0) executeCommandAt(idx);
  });

  document.getElementById('openCommandPaletteBtn')?.addEventListener('click', () => {
    if (isCommandPaletteOpen()) closeCommandPalette();
    else openCommandPalette();
  });

  window.addEventListener(
    'keydown',
    (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        e.stopPropagation();
        if (isCommandPaletteOpen()) closeCommandPalette();
        else openCommandPalette();
      }
    },
    true
  );
}
