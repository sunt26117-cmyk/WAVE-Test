/**
 * Waveform Viewer Pro - Shared Target MOSFET Rds(on)-Tj Module Controller
 * Single source of truth for Rds(on)@25°C, linear alpha, Vgs matching, and
 * normalized Rds(on)-Tj curve state/calculation reused across Tab 4 (FOC) and Tab 2 (Loss).
 */

import type { RdsOnTempCurve } from './focThermal/types';
import {
  createRdsOnTempCurveImportTemplate,
  evaluateRdsOnTempCurveRatio,
  parseRdsOnTempCurveImportJson,
  validateRdsOnTempCurve,
} from './focThermal/lossModel';
import { solveLinearSystemGaussian } from './focThermal/tempPowerRomEngine';

export interface SharedRdsOnTjState {
  rdsOn25Mohm: number;
  alphaPctPerC: number;
  operatingVgsV: number | null;
  rds25ReferenceVgsV: number | null;
  confirmed: boolean;
  curveJsonText: string;
}

export interface SharedRdsOnTjEvaluation {
  state: SharedRdsOnTjState;
  curve: RdsOnTempCurve | null;
  curveError: string | null;
  mode: 'curve' | 'linear_alpha' | 'invalid';
  summaryText: string;
  fittedC1PerC: number;
  fittedC2PerC2: number;
  previewPoints: Array<{ tjC: number; rdsMohm: number | null; factor: number | null }>;
}

/**
 * Fits (c1, c2) for k(Tj) = 1 + c1*(Tj - 25) + c2*(Tj - 25)^2 from a validated Rds(on)-Tj curve.
 */
export function fitQuadraticCoeffsFromRdsCurve(curve: RdsOnTempCurve): { c1PerC: number; c2PerC2: number } {
  const pts = curve.points;
  if (pts.length < 2) return { c1PerC: 0, c2PerC2: 0 };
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
    if (sol && Number.isFinite(sol[0]) && Number.isFinite(sol[1])) {
      return { c1PerC: sol[0], c2PerC2: sol[1] };
    }
  }
  const dT = pts[pts.length - 1].tjC - pts[0].tjC;
  const c1PerC = Math.abs(dT) > 1e-6 ? (pts[pts.length - 1].ratioTo25C - pts[0].ratioTo25C) / dT : 0;
  return { c1PerC, c2PerC2: 0 };
}

/**
 * Evaluates normalized Rds(on)(Tj) / Rds(on)(25°C) using the shared target MOS config.
 * Prioritizes validated Rds(on)-Tj curve over linear alpha.
 */
export function evaluateSharedRdsFactorAtTj(
  params: { alphaPctPerC: number; curve?: RdsOnTempCurve | null },
  tjC: number
): number {
  if (params.curve) {
    return evaluateRdsOnTempCurveRatio(params.curve, tjC);
  }
  const alphaPerC = Number.isFinite(params.alphaPctPerC) ? params.alphaPctPerC / 100 : 0;
  return Math.max(0.1, 1 + alphaPerC * (tjC - 25));
}

export function evaluateSharedRdsOnTjState(state: SharedRdsOnTjState): SharedRdsOnTjEvaluation {
  const rdsValid = Number.isFinite(state.rdsOn25Mohm) && state.rdsOn25Mohm > 0;
  const alphaValid = Number.isFinite(state.alphaPctPerC) && state.alphaPctPerC >= 0 && state.alphaPctPerC <= 5;

  let curve: RdsOnTempCurve | null = null;
  let curveError: string | null = null;
  const trimmed = state.curveJsonText.trim();
  if (trimmed) {
    try {
      const parsed = parseRdsOnTempCurveImportJson(trimmed);
      validateRdsOnTempCurve(parsed);
      curve = parsed;
    } catch (err) {
      curveError = err instanceof Error ? err.message : String(err);
    }
  }

  let mode: 'curve' | 'linear_alpha' | 'invalid' = 'invalid';
  if (rdsValid && curve) mode = 'curve';
  else if (rdsValid && !trimmed && alphaValid) mode = 'linear_alpha';

  const fitted = curve
    ? fitQuadraticCoeffsFromRdsCurve(curve)
    : { c1PerC: alphaValid ? state.alphaPctPerC / 100 : 0, c2PerC2: 0 };

  const previewTemps = [25, 85, 125, 150];
  const previewPoints = previewTemps.map((tjC) => {
    if (!rdsValid || curveError) return { tjC, rdsMohm: null, factor: null };
    try {
      const factor = evaluateSharedRdsFactorAtTj({ alphaPctPerC: state.alphaPctPerC, curve }, tjC);
      return { tjC, factor, rdsMohm: state.rdsOn25Mohm * factor };
    } catch {
      return { tjC, rdsMohm: null, factor: null };
    }
  });

  let summaryText = '未配置 Rds(on)-Tj';
  if (curveError) {
    summaryText = `曲线格式待修正 · Rds25=${rdsValid ? state.rdsOn25Mohm.toFixed(2) : '--'} mΩ`;
  } else if (curve && rdsValid) {
    const tag = curve.partNumber?.trim() || `${curve.points.length}点曲线`;
    summaryText = `${tag} · ${state.rdsOn25Mohm.toFixed(2)} mΩ · 曲线优先 (c1≈${(fitted.c1PerC * 100).toFixed(2)}%/°C)`;
  } else if (rdsValid) {
    summaryText = `${state.rdsOn25Mohm.toFixed(2)} mΩ · 线性 α=${state.alphaPctPerC.toFixed(2)}%/°C`;
  }

  return {
    state,
    curve,
    curveError,
    mode,
    summaryText,
    fittedC1PerC: fitted.c1PerC,
    fittedC2PerC2: fitted.c2PerC2,
    previewPoints,
  };
}

export interface SharedRdsOnTjControllerHost {
  onSharedStateChanged: (ev: SharedRdsOnTjEvaluation, source: 'shared_card' | 'loss_inline' | 'external') => void;
  showToast: (msg: string, level?: 'info' | 'warn' | 'error' | 'success') => void;
}

/**
 * Single DOM controller owning #sharedRdsOnTjModuleCard.
 * Mounts the exact same DOM node inside Tab 4 (FOC) by default, and reparents it into
 * #sharedRdsOnTjModalBody when opened from Tab 2 (Loss Analysis), keeping all state & UI 100% synced.
 */
export class SharedRdsOnTjController {
  private isSyncing = false;
  private isModalOpen = false;

  constructor(private readonly host: SharedRdsOnTjControllerHost) {
    this.bindEvents();
    this.refreshUI('external', false);
  }

  private parseOptionalNum(id: string): number | null {
    const raw = (document.getElementById(id) as HTMLInputElement | null)?.value?.trim() || '';
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  public readState(): SharedRdsOnTjState {
    const rdsRaw = (document.getElementById('focRdsInput') as HTMLInputElement | null)?.value?.trim() || '';
    const alphaRaw = (document.getElementById('focAlphaInput') as HTMLInputElement | null)?.value?.trim() || '';
    return {
      rdsOn25Mohm: rdsRaw === '' ? Number.NaN : Number(rdsRaw),
      alphaPctPerC: alphaRaw === '' ? Number.NaN : Number(alphaRaw),
      operatingVgsV: this.parseOptionalNum('focRdsOperatingVgsInput'),
      rds25ReferenceVgsV: this.parseOptionalNum('focRds25ReferenceVgsInput'),
      confirmed: (document.getElementById('focRdsConfirmedChk') as HTMLInputElement | null)?.checked ?? false,
      curveJsonText: (document.getElementById('focRdsTempCurveJsonInput') as HTMLTextAreaElement | null)?.value ?? '',
    };
  }

  public getEvaluation(): SharedRdsOnTjEvaluation {
    return evaluateSharedRdsOnTjState(this.readState());
  }

  public openModalFromLoss(): void {
    const modal = document.getElementById('sharedRdsOnTjModal');
    const modalBody = document.getElementById('sharedRdsOnTjModalBody');
    const card = document.getElementById('sharedRdsOnTjModuleCard');
    if (!modal || !modalBody || !card) return;
    if (card.parentElement !== modalBody) {
      modalBody.appendChild(card);
    }
    const details = card.querySelector('details');
    if (details) details.open = true;
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    this.isModalOpen = true;
    this.refreshUI('external', false);
  }

  public closeModalToFocSlot(): void {
    const modal = document.getElementById('sharedRdsOnTjModal');
    const focSlot = document.getElementById('focRdsModuleSlot');
    const card = document.getElementById('sharedRdsOnTjModuleCard');
    if (focSlot && card && card.parentElement !== focSlot) {
      focSlot.appendChild(card);
    }
    if (modal) {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }
    this.isModalOpen = false;
  }

  public isOpenInModal(): boolean {
    return this.isModalOpen;
  }

  /**
   * Call whenever external code (e.g., BUK7 preset, Mode B sync, JSON import) mutates #focRds* inputs.
   */
  public syncFromExternal(notify = false): SharedRdsOnTjEvaluation {
    return this.refreshUI('external', notify);
  }

  private bindEvents(): void {
    const sharedInputIds = [
      'focRdsInput',
      'focAlphaInput',
      'focRdsOperatingVgsInput',
      'focRds25ReferenceVgsInput',
      'focRdsConfirmedChk',
      'focRdsTempCurveJsonInput',
    ];
    for (const id of sharedInputIds) {
      const el = document.getElementById(id);
      if (!el) continue;
      const evName = el instanceof HTMLInputElement && el.type === 'checkbox' ? 'change' : 'input';
      el.addEventListener(evName, () => {
        if (this.isSyncing) return;
        this.refreshUI('shared_card', true);
      });
    }

    // Template & JSON file import live inside the shared card — handled once here for both FOC and Loss
    document.getElementById('focRdsTempCurveTemplateBtn')?.addEventListener('click', () => {
      const target = document.getElementById('focRdsTempCurveJsonInput') as HTMLTextAreaElement | null;
      if (target) target.value = JSON.stringify(createRdsOnTempCurveImportTemplate(), null, 2);
      this.refreshUI('shared_card', true);
      this.host.showToast('已生成 Rds(on)-Tj JSON 模板；请替换为目标 MOS 数据手册/实测曲线，不能直接把空模板作为计算输入。', 'info');
    });
    document.getElementById('focRdsTempCurveJsonFileInput')?.addEventListener('change', async (ev) => {
      const input = ev.target as HTMLInputElement;
      const file = input.files?.[0];
      if (!file) return;
      try {
        const raw = await file.text();
        parseRdsOnTempCurveImportJson(raw);
        const target = document.getElementById('focRdsTempCurveJsonInput') as HTMLTextAreaElement | null;
        if (target) target.value = raw;
        this.refreshUI('shared_card', true);
        this.host.showToast(`已载入 Rds(on)-Tj 曲线：${file.name}`, 'info');
      } catch (err) {
        this.host.showToast(`Rds(on)-Tj 曲线导入失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        input.value = '';
      }
    });

    // Sync inline Loss Rds25 & alpha inputs back into the shared module
    const bindLossInline = (lossId: string, sharedId: string) => {
      const lossEl = document.getElementById(lossId) as HTMLInputElement | null;
      lossEl?.addEventListener('input', () => {
        if (this.isSyncing) return;
        const sharedEl = document.getElementById(sharedId) as HTMLInputElement | null;
        if (sharedEl) {
          this.isSyncing = true;
          try {
            sharedEl.value = lossEl.value;
          } finally {
            this.isSyncing = false;
          }
        }
        this.refreshUI('loss_inline', true);
      });
    };
    bindLossInline('thermLossRdsInput', 'focRdsInput');
    bindLossInline('thermLossAlphaInput', 'focAlphaInput');

    // Entry button on Tab 2 Loss Analysis & modal close triggers
    document.getElementById('thermLossOpenRdsModalBtn')?.addEventListener('click', () => {
      this.openModalFromLoss();
    });
    document.getElementById('sharedRdsOnTjModalCloseBtn')?.addEventListener('click', () => {
      this.closeModalToFocSlot();
    });
    document.getElementById('sharedRdsOnTjModalDoneBtn')?.addEventListener('click', () => {
      this.closeModalToFocSlot();
    });
    document.getElementById('sharedRdsOnTjModal')?.addEventListener('click', (ev) => {
      if (ev.target === ev.currentTarget) {
        this.closeModalToFocSlot();
      }
    });
  }

  private refreshUI(source: 'shared_card' | 'loss_inline' | 'external', notify: boolean): SharedRdsOnTjEvaluation {
    const ev = this.getEvaluation();

    // Sync shared Rds25 & alpha down to Tab 2 Loss inline inputs (unless Loss inline just typed them)
    if (source !== 'loss_inline') {
      this.isSyncing = true;
      try {
        const lossRds = document.getElementById('thermLossRdsInput') as HTMLInputElement | null;
        const lossAlpha = document.getElementById('thermLossAlphaInput') as HTMLInputElement | null;
        if (lossRds && Number.isFinite(ev.state.rdsOn25Mohm)) {
          lossRds.value = String(ev.state.rdsOn25Mohm);
        }
        if (lossAlpha && Number.isFinite(ev.state.alphaPctPerC)) {
          lossAlpha.value = String(ev.state.alphaPctPerC);
        }
      } finally {
        this.isSyncing = false;
      }
    }

    // Update live multi-temperature preview bar inside the shared card
    const previewEl = document.getElementById('sharedRdsOnTjLivePreview');
    if (previewEl) {
      if (ev.curveError) {
        previewEl.textContent = `⚠ 曲线校验未通过：${ev.curveError}`;
        previewEl.className = 'text-[10px] font-mono text-amber-300 mt-1';
      } else {
        const ptsText = ev.previewPoints
          .map((p) => `${p.tjC}°C:${p.rdsMohm !== null ? `${p.rdsMohm.toFixed(2)}mΩ` : '超界'}`)
          .join(' · ');
        const modeTag = ev.mode === 'curve' ? '曲线模式' : ev.mode === 'linear_alpha' ? '线性α' : '待补全';
        previewEl.textContent = `[${modeTag}] ${ptsText}`;
        previewEl.className = 'text-[10px] font-mono text-fg-secondary mt-1 tabular-nums';
      }
    }

    // Update Tab 2 Loss summary badge
    const lossBadge = document.getElementById('thermLossSharedRdsSummary');
    if (lossBadge) {
      lossBadge.textContent = ev.summaryText;
    }

    if (notify) {
      this.host.onSharedStateChanged(ev, source);
    }
    return ev;
  }
}
