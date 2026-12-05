/**
 * FOC DynoLab Unified 3-Theme Chart Palette
 * Synchronized with Daylight / Obsidian / Midnight themes in themeManager.ts
 */

import { useEffect, useState } from 'react';
import type { ThemeId } from '../../types/models';

export interface FocChartPalette {
  themeId: ThemeId;
  isLight: boolean;
  primary: string;      // Cyan / Cobalt (Iq, Vq_motor, Ia, Id)
  secondary: string;    // Amber / Gold (I_bus_filt, Vq_cmd, Ib)
  tertiary: string;     // Emerald (Ic, ok series)
  danger: string;       // Rose / Crimson (m_cmd, saturation, Iq transient)
  violet: string;       // Violet (Speed n_rpm)
  orange: string;       // Orange (Te torque)
  neutral: string;      // Slate muted (I_bus_raw, T_load)
  crosshair: string;    // Interactive vertical hover cursor
  hoverOutline: string; // Heatmap cell highlight stroke
  borderSubtle: string; // Grid / subtle axis line synced with --border-subtle
  borderControl: string;// Control/frame stroke synced with --border-control
  textMuted: string;    // Axis label color synced with --text-muted
}

function readCssToken(name: string, fallback: string): string {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

export function getFocChartPalette(themeId: ThemeId): FocChartPalette {
  if (themeId === 'daylight') {
    return {
      themeId: 'daylight',
      isLight: true,
      primary: readCssToken('--accent', '#0369a1'),
      secondary: '#b45309',
      tertiary: '#059669',
      danger: '#be123c',
      violet: '#6d28d9',
      orange: '#c2410c',
      neutral: readCssToken('--text-muted', '#566579'),
      crosshair: '#d97706',
      hoverOutline: '#0f172a',
      borderSubtle: readCssToken('--border-subtle', '#d8e0ea'),
      borderControl: readCssToken('--border-control', '#8190a6'),
      textMuted: readCssToken('--text-muted', '#566579'),
    };
  }
  if (themeId === 'midnight') {
    return {
      themeId: 'midnight',
      isLight: false,
      primary: readCssToken('--accent', '#38bdf8'),
      secondary: '#fbbf24',
      tertiary: '#34d399',
      danger: '#fb7185',
      violet: '#c084fc',
      orange: '#fb923c',
      neutral: readCssToken('--text-muted', '#94a3b8'),
      crosshair: '#fbbf24',
      hoverOutline: '#f8fafc',
      borderSubtle: readCssToken('--border-subtle', '#2c4065'),
      borderControl: readCssToken('--border-control', '#62779c'),
      textMuted: readCssToken('--text-muted', '#94a3b8'),
    };
  }
  return {
    themeId: 'obsidian',
    isLight: false,
    primary: readCssToken('--accent', '#06b6d4'),
    secondary: '#f59e0b',
    tertiary: '#34d399',
    danger: '#f43f5e',
    violet: '#a78bfa',
    orange: '#fb923c',
    neutral: readCssToken('--text-muted', '#8b9ab0'),
    crosshair: '#f59e0b',
    hoverOutline: '#f8fafc',
    borderSubtle: readCssToken('--border-subtle', '#2b3748'),
    borderControl: readCssToken('--border-control', '#5d6c82'),
    textMuted: readCssToken('--text-muted', '#8b9ab0'),
  };
}

export function readCurrentDocumentThemeId(): ThemeId {
  if (typeof document === 'undefined') return 'daylight';
  const raw = document.documentElement.getAttribute('data-theme');
  if (raw === 'obsidian' || raw === 'midnight' || raw === 'daylight') return raw;
  return document.documentElement.classList.contains('dark') ? 'obsidian' : 'daylight';
}

export function useFocChartPalette(): FocChartPalette {
  const [themeId, setThemeId] = useState<ThemeId>(() => readCurrentDocumentThemeId());

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => {
      const next = readCurrentDocumentThemeId();
      setThemeId((prev) => (prev === next ? prev : next));
    };
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
    window.addEventListener('wvp-theme-changed', sync);
    sync();
    return () => {
      obs.disconnect();
      window.removeEventListener('wvp-theme-changed', sync);
    };
  }, []);

  return getFocChartPalette(themeId);
}
