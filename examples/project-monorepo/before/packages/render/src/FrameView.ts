import type {Frame, RenderMode} from '@studio/contracts';
import {Motion} from './Motion';
export class FrameView {
  private motion?: Motion;
  private cleanup: Array<() => void> = [];
  constructor(private frame: Frame, mode: RenderMode = 'preview') {
    this.paint(frame);
    if (mode === 'live') {
      console.log('static rendering');
      this.motion = undefined;
    }
    this.flush();
  }
  paint(frame: Frame) { return frame.paused; }
  flush() { return this.frame; }
  destroy() { this.cleanup.forEach(dispose => dispose()); }
}
