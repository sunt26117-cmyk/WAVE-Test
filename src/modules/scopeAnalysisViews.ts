import type { FFTChannelView, FFTOptions, TabState, XYConfig } from '../types/models';

const defaultFFTOptions: FFTOptions = {
  range: 'view', window: 'hann', scale: 'db', zeroPadding: 1, removeDC: true,
};

export function selectFFTChannel(tab: TabState, channelId: string): void {
  if (!tab.drawOrder.includes(channelId) || !tab.channels[channelId] || channelId === tab.selectedFftChannelId) return;
  const previous = tab.selectedFftChannelId;
  if (previous && tab.channels[previous]) {
    const state: FFTChannelView = {
      options: { ...tab.fftOptions },
      fMin: tab.view.fMin,
      fMax: tab.view.fMax,
      span: tab.fftSpan,
    };
    tab.fftChannelViews = { ...tab.fftChannelViews, [previous]: state };
  }
  const saved = Object.hasOwn(tab.fftChannelViews || {}, channelId) ? tab.fftChannelViews?.[channelId] : undefined;
  tab.selectedFftChannelId = channelId;
  tab.fftOptions = { ...(saved?.options || defaultFFTOptions) };
  tab.view.fMin = saved?.fMin;
  tab.view.fMax = saved?.fMax;
  tab.fftSpan = saved?.span;
}

export function normalizeXYPair(tab: Pick<TabState, 'drawOrder' | 'channels'>, pair: 0 | 1, config?: XYConfig): XYConfig {
  const first = tab.drawOrder[0] || '';
  const second = tab.drawOrder[1] || first;
  const valid = (id?: string): id is string => Boolean(id && tab.drawOrder.includes(id) && tab.channels[id]);
  const xChannelId = valid(config?.xChannelId) ? config.xChannelId : (pair === 1 ? tab.drawOrder[2] || first : first);
  const yFallback = pair === 1 ? tab.drawOrder[3] || second : second;
  const yChannelId = valid(config?.yChannelId) ? config.yChannelId :
    (yFallback !== xChannelId ? yFallback : tab.drawOrder.find(id => id !== xChannelId) || xChannelId);
  const range = config?.range === 'cursors' || config?.range === 'entire' ? config.range : 'view';
  return { xChannelId, yChannelId, range };
}

export function selectXYPair(tab: TabState, pair: 0 | 1): void {
  if ((tab.xyPair ?? 0) === pair) return;
  const next = normalizeXYPair(tab, pair, tab.xyOtherPair);
  tab.xyOtherPair = tab.xyConfig;
  tab.xyConfig = next;
  tab.xyPair = pair;
}
