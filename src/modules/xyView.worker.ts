import { computeXYView, type XYViewInput, type XYViewResult } from './xyViewData';

self.onmessage = (event: MessageEvent<XYViewInput>) => {
  try {
    const data = computeXYView(event.data);
    const result: XYViewResult = { data };
    self.postMessage(result, { transfer: [data.time.buffer, data.xValues.buffer, data.yValues.buffer] });
  } catch (error) {
    const result: XYViewResult = { message: error instanceof Error ? error.message : 'XY 计算失败。' };
    self.postMessage(result);
  }
};
