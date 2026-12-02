import InlineXYWorker from './xyView.worker?worker&inline';
import type { TabState, WaveformChannel } from '../types/models';
import { getXYViewInput, type XYViewResult } from './xyViewData';

function withoutReferenceBuffers(channel: WaveformChannel): WaveformChannel {
  return { ...channel, refV: undefined, timeShiftBaseT: undefined, timeShiftBaseRawT: undefined };
}

export class XYViewWorker {
  private worker?: Worker;
  private timer?: ReturnType<typeof setTimeout>;
  private pendingKey?: string;
  private results = new Map<string, XYViewResult>();

  constructor(private readonly onResult: () => void) {}

  get(tab: TabState, editVersion: number): XYViewResult | null {
    const input = getXYViewInput(tab);
    if (typeof input === 'string') {
      this.cancelPending();
      return { message: input };
    }
    const { xChannel, yChannel, tStart, tEnd } = input;
    const channelKey = (ch: WaveformChannel) => [ch.id, ch.name, ch.dataVersion, ch.coupling, ch.inverted];
    const key = JSON.stringify([tab.id, editVersion, channelKey(xChannel), channelKey(yChannel), tStart, tEnd]);
    const cached = this.results.get(key);
    if (cached) {
      this.cancelPending();
      return cached;
    }
    if (key === this.pendingKey) return null;
    this.cancelPending();
    this.pendingKey = key;
    // Wait for viewport movement to settle before copying arrays to the worker.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const complete = (result: XYViewResult) => {
        if (this.pendingKey !== key) return;
        this.worker?.terminate();
        this.worker = undefined;
        this.pendingKey = undefined;
        this.results.set(key, result);
        if (this.results.size > 4) this.results.delete(this.results.keys().next().value!);
        this.onResult();
      };
      try {
        const worker = new InlineXYWorker();
        this.worker = worker;
        worker.onmessage = (event: MessageEvent<XYViewResult>) => complete(event.data);
        worker.onerror = event => {
          event.preventDefault();
          complete({ message: 'XY 后台计算失败。' });
        };
        worker.postMessage({
          ...input, xChannel: withoutReferenceBuffers(xChannel), yChannel: withoutReferenceBuffers(yChannel),
        });
      } catch {
        complete({ message: '当前浏览器无法启动 XY 后台计算。' });
      }
    }, 90);
    return null;
  }

  cancelPending(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.worker?.terminate();
    this.worker = undefined;
    this.pendingKey = undefined;
  }
}
