/**
 * Shared CSV / Excel Import Wizard Preferences & 10-Tier Sample-Rate Presets
 */

export type ImportTimeUnit = 's' | 'ms' | 'us' | 'ns' | 'ps';
export type ImportDisposition = 'merge' | 'separate' | 'append';
export type ImportMergeTimeMode = 'auto-best' | 'preserve' | 'align-start';

export interface SampleRatePresetOption {
  value: string;
  hz: number;
  label: string;
}

export const SHARED_SAMPLE_RATE_PRESETS: readonly SampleRatePresetOption[] = [
  { value: '1e9', hz: 1e9, label: '1 GSa/s (1 ns)' },
  { value: '5e8', hz: 5e8, label: '500 MSa/s (2 ns)' },
  { value: '2.5e8', hz: 2.5e8, label: '250 MSa/s (4 ns)' },
  { value: '1e8', hz: 1e8, label: '100 MSa/s (10 ns)' },
  { value: '1e7', hz: 1e7, label: '10 MSa/s (100 ns)' },
  { value: '1e6', hz: 1e6, label: '1 MSa/s (1 µs)' },
  { value: '1e5', hz: 1e5, label: '100 kSa/s (10 µs)' },
  { value: '1e4', hz: 1e4, label: '10 kSa/s (100 µs)' },
  { value: '1e3', hz: 1e3, label: '1 kSa/s (1 ms)' },
];

export interface ImportWizardPrefs {
  remember: boolean;
  timeUnit?: ImportTimeUnit;
  sampleRateOverrideHz?: number | null;
  disposition?: ImportDisposition;
  mergeTimeMode?: ImportMergeTimeMode;
}

export const IMPORT_PREFS_STORAGE_KEY = 'wvp_import_prefs_v1';

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

const VALID_TIME_UNITS = new Set<string>(['s', 'ms', 'us', 'ns', 'ps']);
const VALID_DISPOSITIONS = new Set<string>(['merge', 'separate', 'append']);
const VALID_MERGE_MODES = new Set<string>(['auto-best', 'preserve', 'align-start']);

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadImportPrefs(storage: StorageLike | null = getDefaultStorage()): ImportWizardPrefs {
  if (!storage) return { remember: false };
  try {
    const raw = storage.getItem(IMPORT_PREFS_STORAGE_KEY);
    if (!raw) return { remember: false };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return { remember: false };

    const out: ImportWizardPrefs = {
      remember: Boolean(parsed.remember),
    };
    if (typeof parsed.timeUnit === 'string' && VALID_TIME_UNITS.has(parsed.timeUnit)) {
      out.timeUnit = parsed.timeUnit as ImportTimeUnit;
    }
    if (parsed.sampleRateOverrideHz === null) {
      out.sampleRateOverrideHz = null;
    } else if (typeof parsed.sampleRateOverrideHz === 'number' && Number.isFinite(parsed.sampleRateOverrideHz) && parsed.sampleRateOverrideHz > 0) {
      out.sampleRateOverrideHz = parsed.sampleRateOverrideHz;
    }
    if (typeof parsed.disposition === 'string' && VALID_DISPOSITIONS.has(parsed.disposition)) {
      out.disposition = parsed.disposition as ImportDisposition;
    }
    if (typeof parsed.mergeTimeMode === 'string' && VALID_MERGE_MODES.has(parsed.mergeTimeMode)) {
      out.mergeTimeMode = parsed.mergeTimeMode as ImportMergeTimeMode;
    }
    return out;
  } catch {
    return { remember: false };
  }
}

export function saveImportPrefs(
  prefs: ImportWizardPrefs,
  storage: StorageLike | null = getDefaultStorage()
): void {
  if (!storage) return;
  try {
    if (!prefs.remember) {
      storage.setItem(IMPORT_PREFS_STORAGE_KEY, JSON.stringify({ remember: false }));
      return;
    }
    const clean: ImportWizardPrefs = {
      remember: true,
      ...(prefs.timeUnit && VALID_TIME_UNITS.has(prefs.timeUnit) ? { timeUnit: prefs.timeUnit } : {}),
      sampleRateOverrideHz:
        typeof prefs.sampleRateOverrideHz === 'number' &&
        Number.isFinite(prefs.sampleRateOverrideHz) &&
        prefs.sampleRateOverrideHz > 0
          ? prefs.sampleRateOverrideHz
          : null,
      ...(prefs.disposition && VALID_DISPOSITIONS.has(prefs.disposition)
        ? { disposition: prefs.disposition }
        : {}),
      ...(prefs.mergeTimeMode && VALID_MERGE_MODES.has(prefs.mergeTimeMode)
        ? { mergeTimeMode: prefs.mergeTimeMode }
        : {}),
    };
    storage.setItem(IMPORT_PREFS_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Ignore quota/storage errors
  }
}

export interface KeyEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  target?: EventTarget | { tagName?: string; isContentEditable?: boolean } | null;
}

/**
 * Determines whether a keydown inside an import modal should trigger quick-confirm.
 * - Ctrl/Cmd + Enter always confirms (unless IME composing).
 * - Plain Enter confirms unless focus is on an interactive form control (input, textarea, select, button, link).
 */
export function shouldTriggerImportEnterConfirm(e: KeyEventLike): boolean {
  if (e.key !== 'Enter' || e.isComposing || e.altKey) return false;
  if (e.ctrlKey || e.metaKey) return true;
  const target = e.target as { tagName?: string; isContentEditable?: boolean } | null | undefined;
  if (!target) return true;
  if (target.isContentEditable) return false;
  const tag = (target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'A') {
    return false;
  }
  return true;
}
