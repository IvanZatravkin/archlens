import {Motion} from './Motion';
export interface Frame { paused: boolean }
export interface Presentation { animate: boolean }
export class FrameView {
  private motion?: Motion;
  private cleanup: Array<() => void> = [];
  constructor(frame: Frame, mode: 'preview' | 'live' = 'preview', presentation?: Presentation) {
    this.paint(frame);
    if (presentation && mode === 'live') {
      const motion = new Motion(frame);
      this.motion = motion;
      this.cleanup.push(() => motion.destroy());
    }
  }
  private paint(frame:Frame) { return frame.paused; }
  dispose() { this.cleanup.forEach(fn => fn()); }
}
