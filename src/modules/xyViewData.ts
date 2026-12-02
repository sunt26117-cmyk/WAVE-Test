import type { TabState, WaveformChannel } from '../types/models';
import { getTabViewTimeBounds } from './oscilloscopeScale';
import { hasActiveXCursorWindow } from './scopeReadoutHelper';
import { computeXYAlignedTrajectory, type XYAlignedResult } from './xyAnalysis';

export interface XYViewInput {
  xChannel: WaveformChannel;
  yChannel: WaveformChannel;
  tStart?: number;
  tEnd?: number;
}

export type XYViewResult = { data: XYAlignedResult } | { message: string };

export function getXYViewInput(tab: TabState): XYViewInput | string {
  const first = tab.drawOrder[0];
  const xChannel = tab.channels[tab.xyConfig?.xChannelId || first];
  const yChannel = tab.channels[tab.xyConfig?.yChannelId || tab.drawOrder[1] || first];
  if (!xChannel || !yChannel) return '请选择 X、Y 通道。';
  const range = tab.xyConfig?.range || 'view';
  if (range === 'entire') return { xChannel, yChannel };
  if (range === 'cursors') {
    if (!hasActiveXCursorWindow(tab)) return '请先在时域设置光标区间。';
    const { x1, x2 } = tab.cursors;
    return { xChannel, yChannel, tStart: Math.min(x1!, x2!), tEnd: Math.max(x1!, x2!) };
  }
  const { tStart, tEnd } = getTabViewTimeBounds(tab);
  return { xChannel, yChannel, tStart, tEnd };
}

export function computeXYView({ xChannel, yChannel, tStart, tEnd }: XYViewInput): XYAlignedResult {
  const aligned = computeXYAlignedTrajectory(xChannel, yChannel, tStart, tEnd);
  const { time, xValues, yValues } = aligned;
  const length = time.length;
  const stride = Math.ceil(length / 8000);
  if (stride <= 1) return aligned;

  const drawTime: number[] = [];
  const drawX: number[] = [];
  const drawY: number[] = [];
  let hasGap = false;
  for (let i = 0; i < length; i++) {
    if (!Number.isFinite(xValues[i]) || !Number.isFinite(yValues[i])) {
      hasGap = true;
      continue;
    }
    if (drawTime.length && i % stride !== 0 && i < length - 1) continue;
    if (hasGap && drawTime.length) {
      drawTime.push(time[i]);
      drawX.push(NaN);
      drawY.push(NaN);
    }
    hasGap = false;
    drawTime.push(time[i]);
    drawX.push(xValues[i]);
    drawY.push(yValues[i]);
  }
  return {
    metrics: aligned.metrics,
    time: Float64Array.from(drawTime),
    xValues: Float32Array.from(drawX),
    yValues: Float32Array.from(drawY),
  };
}
