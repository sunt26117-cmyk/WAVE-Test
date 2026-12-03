/**
 * Unified Modal Stack Manager
 * - Auto-annotates all .modal-overlay dialogs with role="dialog", aria-modal="true", and aria-labelledby
 * - Tracks last focused element before open and restores focus on close
 * - Centralizes topmost floating modal resolution and Escape dismissal
 */

export interface ModalCandidate {
  id: string;
  zIndex: number;
  domOrder: number;
}

/**
 * Pure helper to pick the topmost modal by z-index (tie-breaking by later DOM order).
 */
export function pickTopmostModal(candidates: readonly ModalCandidate[]): ModalCandidate | null {
  if (candidates.length === 0) return null;
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i];
    if (cur.zIndex > best.zIndex || (cur.zIndex === best.zIndex && cur.domOrder > best.domOrder)) {
      best = cur;
    }
  }
  return best;
}

const customClosers = new Map<string, () => void>();
const prevFocusMap = new WeakMap<HTMLElement, HTMLElement | null>();
let initialized = false;

export function registerModalCloser(modalId: string, closer: () => void): void {
  customClosers.set(modalId, closer);
}

function isOverlayVisible(el: HTMLElement): boolean {
  if (el.classList.contains('hidden')) {
    return el.style.display === 'flex' || el.style.display === 'block';
  }
  const styleDisplay = el.style.display;
  if (styleDisplay === 'none') return false;
  if (styleDisplay === 'flex' || styleDisplay === 'block') return true;
  return getComputedStyle(el).display !== 'none';
}

function annotateDialogAccessibility(overlay: HTMLElement, idx: number): void {
  if (!overlay.getAttribute('role')) {
    overlay.setAttribute('role', 'dialog');
  }
  overlay.setAttribute('aria-modal', 'true');
  if (!overlay.getAttribute('aria-labelledby') && !overlay.getAttribute('aria-label')) {
    const heading = overlay.querySelector('h2, h3, h1') as HTMLElement | null;
    if (heading) {
      if (!heading.id) {
        heading.id = `${overlay.id || `wvpModal${idx}`}Title`;
      }
      overlay.setAttribute('aria-labelledby', heading.id);
    }
  }
}

export function initModalManager(): void {
  if (initialized) return;
  initialized = true;

  const overlays = Array.from(document.querySelectorAll('.modal-overlay')) as HTMLElement[];
  overlays.forEach((overlay, idx) => {
    annotateDialogAccessibility(overlay, idx);

    let wasVisible = isOverlayVisible(overlay);
    const obs = new MutationObserver(() => {
      if (overlay.classList.contains('tool-dockable')) {
        wasVisible = false;
        return;
      }
      const nowVisible = isOverlayVisible(overlay);
      if (!wasVisible && nowVisible) {
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (active && !overlay.contains(active)) {
          prevFocusMap.set(overlay, active);
        }
      } else if (wasVisible && !nowVisible) {
        const prev = prevFocusMap.get(overlay);
        prevFocusMap.delete(overlay);
        if (prev && prev.isConnected && prev.offsetParent !== null) {
          requestAnimationFrame(() => {
            try {
              prev.focus({ preventScroll: true });
            } catch {
              // ignore focus error
            }
          });
        }
      }
      wasVisible = nowVisible;
    });

    obs.observe(overlay, { attributes: true, attributeFilter: ['style', 'class'] });
  });
}

/**
 * Closes the topmost visible non-docked floating .modal-overlay.
 * Returns true if a modal was closed.
 */
export function closeTopmostFloatingModal(): boolean {
  const overlays = Array.from(document.querySelectorAll('.modal-overlay')) as HTMLElement[];
  const visible: Array<{ el: HTMLElement; meta: ModalCandidate }> = [];

  overlays.forEach((el, domOrder) => {
    if (el.closest('#toolDrawerBody')) return;
    if (el.classList.contains('wvp-thermal-minimized')) return;
    if (!isOverlayVisible(el)) return;
    const zIndex = parseInt(getComputedStyle(el).zIndex || '0', 10) || 0;
    visible.push({
      el,
      meta: { id: el.id || `modal_${domOrder}`, zIndex, domOrder },
    });
  });

  const top = pickTopmostModal(visible.map((v) => v.meta));
  if (!top) return false;
  const entry = visible.find((v) => v.meta === top);
  if (!entry) return false;

  const closer = entry.el.id ? customClosers.get(entry.el.id) : undefined;
  if (closer) {
    closer();
  } else {
    entry.el.style.display = 'none';
  }
  return true;
}
