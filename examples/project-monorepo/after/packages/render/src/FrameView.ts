import type {Frame, RenderMode, Presentation} from '@studio/contracts';
import {Motion} from './Motion';
export class FrameView {
  private motion?: Motion;
  private cleanup: Array<() => void> = [];
  constructor(private frame: Frame, mode: RenderMode = 'preview', presentation?: Presentation) {
    this.paint(frame);
    if (presentation?.enabled && mode === 'live') {
      const motion = new Motion(frame, presentation.speed);
      this.motion = motion;
      this.cleanup.push(() => motion.destroy());
    }
    this.flush();
  }
  paint(frame: Frame) { return frame.paused; }
  flush() { return this.frame; }
  destroy() { this.cleanup.forEach(dispose => dispose()); }
}
