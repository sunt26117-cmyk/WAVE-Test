/**
 * Pure, DOM-free interaction helpers for keyboard shortcut routing and toast lifecycle policy.
 */

export type ToastLevel = 'info' | 'warn' | 'error' | 'success';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  undoable?: boolean;
  sticky?: boolean;
  action?: ToastAction;
}

export interface ToastPolicy {
  sticky: boolean;
  durationMs: number;
  alertClass: 'wvp-alert-info' | 'wvp-alert-ok' | 'wvp-alert-warn' | 'wvp-alert-danger';
}

export interface ActiveElementLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox',
  'radio',
  'range',
  'button',
  'submit',
  'reset',
  'color',
  'file',
]);

const SELECT_NAV_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Enter',
  ' ',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

/**
 * Determines whether a global oscilloscope keyboard shortcut should be suppressed
 * because the user is actively typing in an editable control or navigating a focused <select>.
 */
export function shouldSuppressScopeShortcut(
  activeEl: ActiveElementLike | null | undefined,
  key: string
): boolean {
  if (!activeEl) return false;
  if (activeEl.isContentEditable) return true;
  const tag = (activeEl.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = (activeEl.type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  if (tag === 'SELECT') {
    return SELECT_NAV_KEYS.has(key);
  }
  return false;
}

/**
 * Resolves toast persistence, auto-dismiss duration, and semantic alert class.
 * Errors stay sticky by default until explicitly dismissed so critical failures are not missed.
 */
export function resolveToastPolicy(
  level: ToastLevel,
  options?: { hasUndoOrAction?: boolean; sticky?: boolean }
): ToastPolicy {
  const alertClass =
    level === 'error'
      ? 'wvp-alert-danger'
      : level === 'warn'
        ? 'wvp-alert-warn'
        : level === 'success'
          ? 'wvp-alert-ok'
          : 'wvp-alert-info';

  const sticky = options?.sticky !== undefined ? options.sticky : level === 'error';
  if (sticky) {
    return { sticky: true, durationMs: 0, alertClass };
  }
  if (level === 'warn') {
    return { sticky: false, durationMs: 5000, alertClass };
  }
  return {
    sticky: false,
    durationMs: options?.hasUndoOrAction ? 4500 : 2800,
    alertClass,
  };
}
