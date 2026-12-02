/**
 * Waveform Viewer Pro - Binary & Multi-Step Waveform Capture Setup Modal Controller
 * Supports .wfm, LTspice .raw, and multi-step LTspice .txt files when importing into Multi-Waveform Compare.
 * Allows channel/step subset selection, keyword filtering, sample-rate override, and original vs resampled loading.
 */

import { WaveformChannel } from '../types/models';
import { formatEng } from '../engine/canvasRenderer';
import { escapeHtml } from '../utils/html';
import { parseWfmBuffer } from '../parsers/wfmParser';
import { parseLtspiceRawBuffer, parseLtspiceText } from '../parsers/ltspiceParser';
import { analyzeSamplingQuality } from './qualityCheck';
import { computeBufferFingerprint, computeTextFingerprint, sanitizeMonotonicChannel } from './waveformCompare';
import { applyCaptureSamplingOptions } from './compareImportHelpers';
import { selectTimeDecimationIndices } from './timeDecimator';

export interface CaptureImportInputItem {
  file: File;
  kind: 'wfm' | 'raw' | 'ltspice-stepped-txt';
  text?: string;
}

interface CaptureChannelOption {
  index: number;
  channel: WaveformChannel;
  selected: boolean;
  sampleCount: number;
  nativeRateHz: number | null;
  durationSec: number;
  vMin: number;
  vMax: number;
}

interface CaptureFileSession {
  fileName: string;
  formatLabel: string;
  fingerprint: string;
  stepCount: number;
  channels: CaptureChannelOption[];
  sampleRateOverrideHz: number | null;
  explicitTimeConfig: boolean;
  searchQuery: string;
}

export interface CaptureImportConfirmedItem {
  fileName: string;
  fingerprint: string;
  channels: WaveformChannel[];
  sampleRateOverrideHz: number | null;
  resample: boolean;
  explicitTimeConfig: boolean;
}

export interface CaptureModalConfirmResult {
  resample: boolean;
  items: CaptureImportConfirmedItem[];
}

export interface OpenCaptureModalOptions {
  inputs: CaptureImportInputItem[];
  colors: string[];
  onConfirm: (result: CaptureModalConfirmResult) => Promise<void> | void;
  onCancel?: () => void;
  onNotify?: (message: string, type: 'info' | 'warn' | 'error') => void;
}

class CaptureImportModalController {
  private sessions: CaptureFileSession[] = [];
  private activeSessionIndex: number = 0;
  private onConfirmCb: ((res: CaptureModalConfirmResult) => Promise<void> | void) | null = null;
  private onCancelCb: (() => void) | null = null;
  private onNotifyCb: ((msg: string, type: 'info' | 'warn' | 'error') => void) | null = null;
  private listenersBound: boolean = false;

  public async open(opts: OpenCaptureModalOptions): Promise<void> {
    this.sessions = [];
    this.activeSessionIndex = 0;
    this.onConfirmCb = opts.onConfirm;
    this.onCancelCb = opts.onCancel || null;
    this.onNotifyCb = opts.onNotify || null;

    const modal = document.getElementById('captureImportModal');
    if (!modal) {
      opts.onCancel?.();
      return;
    }

    const parsedSessions: CaptureFileSession[] = [];
    for (const item of opts.inputs) {
      try {
        let fingerprint = '';
        let formatLabel = 'WFM';
        let rawChannels: WaveformChannel[] = [];
        let stepCount = 1;

        if (item.kind === 'wfm') {
          const buf = await item.file.arrayBuffer();
          fingerprint = computeBufferFingerprint(item.file.name, buf);
          const res = parseWfmBuffer(buf, item.file.name, opts.colors);
          rawChannels = res.drawOrder.map((id) => res.channels[id]).filter(Boolean);
          formatLabel = '示波器 WFM';
        } else if (item.kind === 'raw') {
          const buf = await item.file.arrayBuffer();
          fingerprint = computeBufferFingerprint(item.file.name, buf);
          const res = parseLtspiceRawBuffer(buf, opts.colors);
          rawChannels = res.drawOrder.map((id) => res.channels[id]).filter(Boolean);
          stepCount = (res as any).stepCount || 1;
          formatLabel = stepCount > 1 ? `LTspice RAW (${stepCount} 步)` : 'LTspice RAW';
        } else {
          const text = item.text ?? (await item.file.text());
          fingerprint = computeTextFingerprint(item.file.name, text);
          const res = parseLtspiceText(text, opts.colors);
          rawChannels = res.drawOrder.map((id) => res.channels[id]).filter(Boolean);
          stepCount = res.stepCount || 1;
          formatLabel = stepCount > 1 ? `LTspice 多步 TXT (${stepCount} 步)` : 'LTspice TXT';
        }

        const channelOptions: CaptureChannelOption[] = rawChannels.map((rawCh, idx) => {
          const ch = sanitizeMonotonicChannel(rawCh);
          const quality = ch.metadata || analyzeSamplingQuality(ch.t);
          const dur =
            ch.t.length >= 2 ? Math.max(0, ch.t[ch.t.length - 1] - ch.t[0]) : 0;
          let vMin = Infinity;
          let vMax = -Infinity;
          for (let i = 0; i < ch.v.length; i++) {
            const val = ch.v[i];
            if (!isFinite(val)) continue;
            if (val < vMin) vMin = val;
            if (val > vMax) vMax = val;
          }
          if (!isFinite(vMin) || !isFinite(vMax)) {
            vMin = ch.vMin;
            vMax = ch.vMax;
          }
          return {
            index: idx,
            channel: ch,
            selected: true,
            sampleCount: ch.t.length,
            nativeRateHz: quality?.sampleRate ?? null,
            durationSec: dur,
            vMin,
            vMax,
          };
        });

        if (channelOptions.length === 0) {
          opts.onNotify?.(`${item.file.name} 未检测到有效波形通道。`, 'warn');
          continue;
        }

        parsedSessions.push({
          fileName: item.file.name,
          formatLabel,
          fingerprint,
          stepCount,
          channels: channelOptions,
          sampleRateOverrideHz: null,
          explicitTimeConfig: false,
          searchQuery: '',
        });
      } catch (err: any) {
        opts.onNotify?.(`解析 ${item.file.name} 失败：${err?.message || err}`, 'error');
      }
    }

    if (parsedSessions.length === 0) {
      this.closeAndRelease(true);
      return;
    }

    this.sessions = parsedSessions;
    this.activeSessionIndex = 0;
    this.bindStaticEvents();
    modal.style.display = 'flex';
    this.render();
  }

  public isOpen(): boolean {
    const modal = document.getElementById('captureImportModal');
    return !!modal && modal.style.display === 'flex';
  }

  public closeAndRelease(invokeCancel: boolean = true): void {
    const modal = document.getElementById('captureImportModal');
    if (modal) modal.style.display = 'none';
    this.sessions = [];
    this.activeSessionIndex = 0;
    const cancel = this.onCancelCb;
    this.onConfirmCb = null;
    this.onCancelCb = null;
    if (invokeCancel) cancel?.();
  }

  private getActiveSession(): CaptureFileSession | null {
    return this.sessions[this.activeSessionIndex] || null;
  }

  private getFilteredChannels(session: CaptureFileSession): CaptureChannelOption[] {
    const q = session.searchQuery.trim().toLowerCase();
    if (!q) return session.channels;
    return session.channels.filter(
      (opt) =>
        opt.channel.name.toLowerCase().includes(q) ||
        (opt.channel.unit || '').toLowerCase().includes(q)
    );
  }

  private bindStaticEvents(): void {
    if (this.listenersBound) return;
    this.listenersBound = true;

    const modal = document.getElementById('captureImportModal');
    modal?.addEventListener('click', (e) => {
      if (e.target === modal) {
        this.closeAndRelease(true);
      }
    });

    document.getElementById('capCloseTopBtn')?.addEventListener('click', () => this.closeAndRelease(true));
    document.getElementById('capCancelBtn')?.addEventListener('click', () => this.closeAndRelease(true));

    document.getElementById('capSearchInput')?.addEventListener('input', (e: any) => {
      const s = this.getActiveSession();
      if (!s) return;
      s.searchQuery = String(e.target?.value || '');
      this.renderChannelList();
    });

    document.getElementById('capSelectAllBtn')?.addEventListener('click', () => {
      const s = this.getActiveSession();
      if (!s) return;
      this.getFilteredChannels(s).forEach((ch) => {
        ch.selected = true;
      });
      this.render();
    });

    document.getElementById('capSelectNoneBtn')?.addEventListener('click', () => {
      const s = this.getActiveSession();
      if (!s) return;
      this.getFilteredChannels(s).forEach((ch) => {
        ch.selected = false;
      });
      this.render();
    });

    document.getElementById('capInvertSelBtn')?.addEventListener('click', () => {
      const s = this.getActiveSession();
      if (!s) return;
      this.getFilteredChannels(s).forEach((ch) => {
        ch.selected = !ch.selected;
      });
      this.render();
    });

    document.getElementById('capApplyRateAllBtn')?.addEventListener('click', () => {
      const src = this.getActiveSession();
      if (!src || this.sessions.length <= 1) return;
      let count = 0;
      this.sessions.forEach((tgt, idx) => {
        if (idx === this.activeSessionIndex) return;
        tgt.sampleRateOverrideHz = src.sampleRateOverrideHz;
        tgt.explicitTimeConfig = src.explicitTimeConfig;
        count++;
      });
      this.render();
      this.onNotifyCb?.(`已将当前采样率设置应用到其余 ${count} 个波形文件。`, 'info');
    });

    document.getElementById('capSampleRateSelect')?.addEventListener('change', (e: any) => {
      const s = this.getActiveSession();
      if (!s) return;
      const val = String(e.target?.value || 'auto');
      const customInp = document.getElementById('capCustomRateInput') as HTMLInputElement | null;
      if (val === 'auto') {
        s.sampleRateOverrideHz = null;
        s.explicitTimeConfig = false;
        customInp?.classList.add('hidden');
      } else if (val === 'custom') {
        customInp?.classList.remove('hidden');
        const cur = parseFloat(customInp?.value || '');
        const fallback = s.channels[0]?.nativeRateHz || 1e5;
        s.sampleRateOverrideHz = isFinite(cur) && cur > 0 ? cur : fallback;
        s.explicitTimeConfig = true;
        if (customInp) {
          customInp.value = String(s.sampleRateOverrideHz);
          customInp.focus();
        }
      } else {
        s.sampleRateOverrideHz = Number(val);
        s.explicitTimeConfig = true;
        customInp?.classList.add('hidden');
      }
      this.render();
    });

    document.getElementById('capCustomRateInput')?.addEventListener('change', (e: any) => {
      const s = this.getActiveSession();
      if (!s) return;
      const val = parseFloat(e.target?.value || '');
      if (isFinite(val) && val > 0) {
        s.sampleRateOverrideHz = val;
        s.explicitTimeConfig = true;
      } else {
        s.sampleRateOverrideHz = null;
        s.explicitTimeConfig = false;
      }
      this.render();
    });

    document.getElementById('capLoadOriginalBtn')?.addEventListener('click', () => {
      void this.confirmImport(false);
    });
    document.getElementById('capLoadResampleBtn')?.addEventListener('click', () => {
      void this.confirmImport(true);
    });
  }

  private async confirmImport(resample: boolean): Promise<void> {
    if (this.sessions.length === 0) return;

    const items: CaptureImportConfirmedItem[] = [];
    for (const session of this.sessions) {
      const checked = session.channels.filter((c) => c.selected);
      if (checked.length === 0) continue;
      const prepared = checked.map((opt) =>
        applyCaptureSamplingOptions(opt.channel, {
          sampleRateOverrideHz: session.sampleRateOverrideHz,
          resample,
        })
      );
      items.push({
        fileName: session.fileName,
        fingerprint: session.fingerprint,
        channels: prepared,
        sampleRateOverrideHz: session.sampleRateOverrideHz,
        resample,
        explicitTimeConfig: session.explicitTimeConfig || resample,
      });
    }

    if (items.length === 0) {
      this.onNotifyCb?.('请至少勾选一条要加入对比队列的波形通道。', 'warn');
      return;
    }

    const cb = this.onConfirmCb;
    const modal = document.getElementById('captureImportModal');
    if (modal) modal.style.display = 'none';
    this.sessions = [];
    this.activeSessionIndex = 0;
    this.onConfirmCb = null;
    this.onCancelCb = null;

    if (cb) {
      await cb({ resample, items });
    }
  }

  private render(): void {
    const s = this.getActiveSession();
    if (!s) return;

    const subEl = document.getElementById('capModalSubtitle');
    if (subEl) {
      const filePart =
        this.sessions.length > 1
          ? `${s.fileName} · 第 ${this.activeSessionIndex + 1} / ${this.sessions.length} 个文件`
          : s.fileName;
      subEl.innerText = `${filePart} · 波形对比导入 · 确认后直接加入对比队列`;
    }

    // Multi-file bar
    const multiBar = document.getElementById('capMultiFileBar');
    const pillsWrap = document.getElementById('capFilePillsWrap');
    if (multiBar && pillsWrap) {
      if (this.sessions.length > 1) {
        multiBar.classList.remove('hidden');
        multiBar.classList.add('flex');
        pillsWrap.innerHTML = '';
        this.sessions.forEach((sess, idx) => {
          const selCount = sess.channels.filter((c) => c.selected).length;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className =
            idx === this.activeSessionIndex
              ? 'wvp-btn-primary px-2 py-1 text-[11px] font-mono whitespace-nowrap cursor-pointer'
              : 'wvp-btn px-2 py-1 text-[11px] font-mono whitespace-nowrap cursor-pointer';
          btn.innerText = `${sess.fileName} (${selCount}/${sess.channels.length})`;
          btn.addEventListener('click', () => {
            this.activeSessionIndex = idx;
            this.render();
          });
          pillsWrap.appendChild(btn);
        });
      } else {
        multiBar.classList.add('hidden');
        multiBar.classList.remove('flex');
      }
    }

    const fmtEl = document.getElementById('capFormatText');
    if (fmtEl) fmtEl.innerText = s.formatLabel;

    const totalSelAll = this.sessions.reduce(
      (acc, sess) => acc + sess.channels.filter((c) => c.selected).length,
      0
    );
    const curSel = s.channels.filter((c) => c.selected).length;
    const countEl = document.getElementById('capSelectedCountText');
    if (countEl) {
      countEl.innerText =
        this.sessions.length > 1
          ? `本文件已选 ${curSel}/${s.channels.length} · 全部已选 ${totalSelAll} 条`
          : `已选 ${curSel} / ${s.channels.length} 条通道`;
    }

    const searchInp = document.getElementById('capSearchInput') as HTMLInputElement | null;
    if (searchInp && searchInp.value !== s.searchQuery) {
      searchInp.value = s.searchQuery;
    }

    const rateSel = document.getElementById('capSampleRateSelect') as HTMLSelectElement | null;
    const customInp = document.getElementById('capCustomRateInput') as HTMLInputElement | null;
    if (rateSel && customInp) {
      if (!s.sampleRateOverrideHz) {
        rateSel.value = 'auto';
        customInp.classList.add('hidden');
      } else {
        const match = Array.from(rateSel.options).find(
          (opt) =>
            opt.value !== 'auto' &&
            opt.value !== 'custom' &&
            Math.abs(Number(opt.value) - s.sampleRateOverrideHz!) < 1e-3
        );
        if (match) {
          rateSel.value = match.value;
          customInp.classList.add('hidden');
        } else {
          rateSel.value = 'custom';
          customInp.classList.remove('hidden');
          if (document.activeElement !== customInp) {
            customInp.value = String(s.sampleRateOverrideHz);
          }
        }
      }
    }

    // Telemetry summary strip
    const auditEl = document.getElementById('capAuditSummaryRow');
    if (auditEl) {
      const firstCh = s.channels[0];
      const nativeRateStr = firstCh?.nativeRateHz ? formatEng(firstCh.nativeRateHz, 'Sa/s', 2) : 'N/A';
      const durStr = firstCh ? formatEng(firstCh.durationSec, 's', 3) : '--';
      const keptPreview =
        s.sampleRateOverrideHz && firstCh
          ? selectTimeDecimationIndices(firstCh.channel.t, s.sampleRateOverrideHz).length
          : firstCh?.sampleCount || 0;
      const modeDesc = s.sampleRateOverrideHz
        ? `<span class="text-accent font-semibold">目标采样率 ${formatEng(s.sampleRateOverrideHz, 'Sa/s', 2)}（按原始加入将按真实时间间隔抽取约 ${keptPreview.toLocaleString()} 点；重采样将线性重采至等间隔）</span>`
        : `<span style="color:var(--ok)" class="font-semibold">保持原始采样率与时间戳</span>`;

      auditEl.innerHTML = `
        <span>原生采样率: <strong class="text-fg">${nativeRateStr}</strong></span>
        <span>时长: <strong class="text-fg">${durStr}</strong></span>
        <span>${modeDesc}</span>
      `;
    }

    this.renderChannelList();
  }

  private renderChannelList(): void {
    const s = this.getActiveSession();
    const wrap = document.getElementById('capChannelListWrap');
    if (!s || !wrap) return;

    const visible = this.getFilteredChannels(s);
    if (visible.length === 0) {
      wrap.innerHTML =
        '<div class="p-6 text-center text-xs font-mono text-fg-muted">没有匹配当前筛选条件的通道。</div>';
      return;
    }

    let html = '<table class="min-w-full text-xs font-mono border-collapse tabular-nums text-fg">';
    html +=
      '<thead class="bg-elevated text-fg sticky top-0 z-10 border-b border-line"><tr>' +
      '<th class="p-2 text-center w-10">选用</th>' +
      '<th class="p-2 text-left">通道名称</th>' +
      '<th class="p-2 text-left w-16">单位</th>' +
      '<th class="p-2 text-right w-24">样本点</th>' +
      '<th class="p-2 text-right w-28">原生采样率</th>' +
      '<th class="p-2 text-right w-24">时长</th>' +
      '<th class="p-2 text-right w-36">幅值范围</th>' +
      '</tr></thead><tbody>';

    visible.forEach((opt) => {
      const rateStr = opt.nativeRateHz ? formatEng(opt.nativeRateHz, 'Sa/s', 2) : 'N/A';
      const durStr = formatEng(opt.durationSec, 's', 3);
      const rangeStr = `${formatEng(opt.vMin, '', 2)} ~ ${formatEng(opt.vMax, '', 2)}`;
      const nameVal = opt.channel.name || '';
      const unitVal = opt.channel.unit ?? 'V';
      html += `<tr class="cap-ch-row border-b border-line hover:bg-hover/60 cursor-pointer ${
        opt.selected ? '' : 'opacity-55'
      }" data-idx="${opt.index}">
        <td class="p-2 text-center">
          <input type="checkbox" class="cap-ch-chk accent-accent cursor-pointer" data-idx="${opt.index}" ${
        opt.selected ? 'checked' : ''
      } />
        </td>
        <td class="p-1.5 text-left font-medium text-fg min-w-[180px]">
          <input type="text" class="cap-ch-name-inp w-full bg-input border border-line rounded-xs px-1.5 py-0.5 font-mono text-xs text-fg focus:outline-none focus:border-accent" data-idx="${opt.index}" value="${escapeHtml(nameVal)}" placeholder="通道名称" aria-label="通道 ${opt.index + 1} 名称" title="${escapeHtml(nameVal || '导入前的通道名称')}" />
        </td>
        <td class="p-1.5 text-left text-fg-secondary w-20">
          <input type="text" class="cap-ch-unit-inp w-16 bg-input border border-line rounded-xs px-1.5 py-0.5 font-mono text-xs text-fg focus:outline-none focus:border-accent" data-idx="${opt.index}" list="wvpCommonUnitOptions" value="${escapeHtml(unitVal)}" placeholder="单位" aria-label="通道 ${opt.index + 1} 物理单位" title="${escapeHtml(unitVal ? `物理单位: ${unitVal}` : '原始数据的物理单位（如 V / mV / A / mA / W / RPM）')}" />
        </td>
        <td class="p-2 text-right text-fg">${opt.sampleCount.toLocaleString()}</td>
        <td class="p-2 text-right text-accent">${rateStr}</td>
        <td class="p-2 text-right text-fg-secondary">${durStr}</td>
        <td class="p-2 text-right text-fg-secondary">${escapeHtml(rangeStr)}</td>
      </tr>`;
    });

    html += '</tbody></table>';
    wrap.innerHTML = html;

    wrap.querySelectorAll('.cap-ch-chk').forEach((node) => {
      const chk = node as HTMLInputElement;
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        const idx = parseInt(chk.dataset.idx || '-1', 10);
        const target = s.channels.find((c) => c.index === idx);
        if (target) {
          target.selected = chk.checked;
          this.render();
        }
      });
    });

    wrap.querySelectorAll('.cap-ch-name-inp').forEach((node) => {
      const inp = node as HTMLInputElement;
      inp.addEventListener('click', (e) => e.stopPropagation());
      inp.addEventListener('input', () => {
        const idx = parseInt(inp.dataset.idx || '-1', 10);
        const target = s.channels.find((c) => c.index === idx);
        const trimmed = inp.value.trim();
        inp.title = trimmed || '导入前的通道名称';
        if (target && trimmed) {
          target.channel.name = trimmed;
        }
      });
      inp.addEventListener('blur', () => {
        const idx = parseInt(inp.dataset.idx || '-1', 10);
        const target = s.channels.find((c) => c.index === idx);
        if (target && !inp.value.trim()) {
          inp.value = target.channel.name;
          inp.title = target.channel.name || '导入前的通道名称';
        }
      });
    });

    wrap.querySelectorAll('.cap-ch-unit-inp').forEach((node) => {
      const inp = node as HTMLInputElement;
      inp.addEventListener('click', (e) => e.stopPropagation());
      inp.addEventListener('input', () => {
        const idx = parseInt(inp.dataset.idx || '-1', 10);
        const target = s.channels.find((c) => c.index === idx);
        const trimmed = inp.value.trim();
        inp.title = trimmed ? `物理单位: ${trimmed}` : '原始数据的物理单位（如 V / mV / A / mA / W / RPM）';
        if (target) {
          target.channel.unit = trimmed;
        }
      });
    });

    wrap.querySelectorAll('.cap-ch-row').forEach((row) => {
      row.addEventListener('click', () => {
        const idx = parseInt((row as HTMLElement).dataset.idx || '-1', 10);
        const target = s.channels.find((c) => c.index === idx);
        if (target) {
          target.selected = !target.selected;
          this.render();
        }
      });
    });
  }
}

export const captureImportModal = new CaptureImportModalController();
