/**
 * Global delayed tooltip (~900ms hover, immediate on keyboard :focus-visible)
 * and full-text <select> / <option> tooltip synchronization utilities.
 */

let initialized = false;
let tooltipEl: HTMLDivElement | null = null;
let hoverTimer: number | null = null;
let activeTarget: HTMLElement | null = null;
let lastTooltipShownAt = 0;

const WARMUP_WINDOW_MS = 650;
const WARMUP_DELAY_MS = 60;

function ensureTooltipEl(): HTMLDivElement {
  if (tooltipEl && document.body.contains(tooltipEl)) return tooltipEl;
  const el = document.createElement('div');
  el.id = 'wvpDelayedTooltip';
  el.setAttribute('role', 'tooltip');
  el.className = 'wvp-delayed-tooltip hidden';
  document.body.appendChild(el);
  tooltipEl = el;
  return el;
}

function clearPendingTimer(): void {
  if (hoverTimer !== null) {
    window.clearTimeout(hoverTimer);
    hoverTimer = null;
  }
}

export function hideDelayedTooltip(): void {
  clearPendingTimer();
  const wasVisible = Boolean(tooltipEl && !tooltipEl.classList.contains('hidden'));
  if (wasVisible) {
    lastTooltipShownAt = performance.now();
  }
  activeTarget = null;
  if (tooltipEl) {
    tooltipEl.classList.add('hidden');
    tooltipEl.removeAttribute('data-visible');
  }
}

/**
 * Refreshes the currently visible tooltip if its target element's `data-tooltip` changed dynamically.
 */
export function refreshDelayedTooltipIfVisible(target: HTMLElement | null | undefined): void {
  if (!target || target !== activeTarget || !tooltipEl || tooltipEl.classList.contains('hidden')) return;
  showTooltipFor(target);
}

function positionTooltip(target: HTMLElement, tip: HTMLDivElement): void {
  const rect = target.getBoundingClientRect();
  tip.style.left = '0px';
  tip.style.top = '0px';
  tip.classList.remove('hidden');

  const tipRect = tip.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 8;

  let left = rect.left + rect.width / 2 - tipRect.width / 2;
  left = Math.max(margin, Math.min(left, vw - tipRect.width - margin));

  // Prefer placing below target; flip above if near bottom edge
  let top = rect.bottom + 7;
  if (top + tipRect.height + margin > vh) {
    top = rect.top - tipRect.height - 7;
  }
  top = Math.max(margin, Math.min(top, vh - tipRect.height - margin));

  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
  tip.setAttribute('data-visible', 'true');
}

function showTooltipFor(target: HTMLElement): void {
  if (!document.body.contains(target)) {
    hideDelayedTooltip();
    return;
  }
  const text = (target.getAttribute('data-tooltip') || '').trim();
  if (!text) {
    hideDelayedTooltip();
    return;
  }
  const shortcut = (target.getAttribute('data-shortcut') || '').trim();
  const tip = ensureTooltipEl();
  tip.replaceChildren();

  const labelSpan = document.createElement('span');
  labelSpan.className = 'wvp-delayed-tooltip-label';
  labelSpan.textContent = text;
  tip.appendChild(labelSpan);

  if (shortcut) {
    const kbd = document.createElement('kbd');
    kbd.className = 'wvp-delayed-tooltip-kbd';
    kbd.textContent = shortcut;
    tip.appendChild(kbd);
  }

  activeTarget = target;
  positionTooltip(target, tip);
}

/**
 * Initializes global delayed tooltip delegation for elements carrying `data-tooltip`.
 * Shows after `delayMs` (default 900ms) on pointer hover, and immediately on keyboard `:focus-visible`.
 */
export function initDelayedTooltips(delayMs: number = 900): void {
  if (initialized || typeof document === 'undefined') return;
  initialized = true;

  document.addEventListener(
    'pointerover',
    (e: Event) => {
      const target = (e.target as HTMLElement | null)?.closest?.('[data-tooltip]') as HTMLElement | null;
      if (!target) {
        if (activeTarget) hideDelayedTooltip();
        else clearPendingTimer();
        return;
      }
      if (target === activeTarget && tooltipEl && !tooltipEl.classList.contains('hidden')) {
        return;
      }
      if (target === activeTarget && hoverTimer !== null) {
        return;
      }
      const wasWarm =
        (tooltipEl && !tooltipEl.classList.contains('hidden')) ||
        performance.now() - lastTooltipShownAt <= WARMUP_WINDOW_MS;
      hideDelayedTooltip();
      activeTarget = target;
      const effectiveDelay = wasWarm ? Math.min(WARMUP_DELAY_MS, delayMs) : delayMs;
      hoverTimer = window.setTimeout(() => {
        hoverTimer = null;
        if (activeTarget === target) {
          showTooltipFor(target);
          lastTooltipShownAt = performance.now();
        }
      }, effectiveDelay);
    },
    true
  );

  document.addEventListener(
    'pointerout',
    (e: PointerEvent) => {
      if (!activeTarget) return;
      const related = e.relatedTarget as HTMLElement | null;
      if (related && activeTarget.contains(related)) return;
      const leaving = (e.target as HTMLElement | null)?.closest?.('[data-tooltip]');
      if (leaving === activeTarget) {
        hideDelayedTooltip();
      }
    },
    true
  );

  document.addEventListener(
    'focusin',
    (e: FocusEvent) => {
      const target = (e.target as HTMLElement | null)?.closest?.('[data-tooltip]') as HTMLElement | null;
      if (!target) return;
      let isFocusVisible = false;
      try {
        isFocusVisible = target.matches(':focus-visible');
      } catch {
        isFocusVisible = false;
      }
      if (isFocusVisible) {
        clearPendingTimer();
        showTooltipFor(target);
      }
    },
    true
  );

  document.addEventListener(
    'focusout',
    () => {
      hideDelayedTooltip();
    },
    true
  );

  document.addEventListener('pointerdown', () => hideDelayedTooltip(), true);
  document.addEventListener('scroll', () => hideDelayedTooltip(), true);
  window.addEventListener('resize', () => hideDelayedTooltip());
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape') hideDelayedTooltip();
  });
}

/**
 * Synchronizes full-text hover tooltips (`title`) on both every `<option>` and the collapsed `<select>` itself.
 */
export function syncSelectTooltip(sel: HTMLSelectElement | null | undefined): void {
  if (!sel) return;
  for (let i = 0; i < sel.options.length; i++) {
    const opt = sel.options[i];
    const full = (opt.dataset.fullLabel || opt.title || opt.textContent || '').trim();
    if (full && opt.title !== full) {
      opt.title = full;
    }
  }
  // Avoid duplicate native + custom tooltips when <select> already uses our delayed tooltip
  if (sel.hasAttribute('data-tooltip')) {
    if (sel.hasAttribute('title')) {
      sel.removeAttribute('title');
    }
    return;
  }
  const selected = sel.selectedOptions?.[0] || sel.options[sel.selectedIndex];
  const currentTitle = selected ? (selected.dataset.fullLabel || selected.title || selected.textContent || '').trim() : '';
  if (currentTitle) {
    sel.title = currentTitle;
  } else {
    sel.removeAttribute('title');
  }
}

let selectSyncInstalled = false;

/**
 * Installs a lightweight global delegation + DOM observer so all `<select>` controls
 * (both vanilla DOM and React) automatically expose full option text on hover when collapsed or expanded.
 */
export function installGlobalSelectTooltipSync(): void {
  if (selectSyncInstalled || typeof document === 'undefined') return;
  selectSyncInstalled = true;

  const syncAll = () => {
    document.querySelectorAll('select').forEach((el) => {
      syncSelectTooltip(el as HTMLSelectElement);
    });
  };
  syncAll();

  document.addEventListener(
    'change',
    (e: Event) => {
      const target = e.target;
      if (target instanceof HTMLSelectElement) {
        syncSelectTooltip(target);
      }
    },
    true
  );

  document.addEventListener(
    'pointerover',
    (e: Event) => {
      const target = (e.target as HTMLElement | null)?.closest?.('select');
      if (target instanceof HTMLSelectElement) {
        syncSelectTooltip(target);
      }
    },
    true
  );

  document.addEventListener(
    'focusin',
    (e: Event) => {
      const target = (e.target as HTMLElement | null)?.closest?.('select');
      if (target instanceof HTMLSelectElement) {
        syncSelectTooltip(target);
      }
    },
    true
  );

  const observer = new MutationObserver((mutations) => {
    const touched = new Set<HTMLSelectElement>();
    for (const m of mutations) {
      if (m.target instanceof HTMLSelectElement) {
        touched.add(m.target);
      } else if (m.target instanceof HTMLElement) {
        const parentSel = m.target.closest('select');
        if (parentSel instanceof HTMLSelectElement) {
          touched.add(parentSel);
        }
        m.addedNodes.forEach((node) => {
          if (node instanceof HTMLSelectElement) {
            touched.add(node);
          } else if (node instanceof HTMLElement) {
            node.querySelectorAll?.('select').forEach((s) => touched.add(s as HTMLSelectElement));
          }
        });
      }
    }
    touched.forEach((sel) => syncSelectTooltip(sel));
  });

  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
}
