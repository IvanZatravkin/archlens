import {Motion} from './Motion';
export interface Frame { paused: boolean }
export interface Presentation { animate: boolean }
export class FrameView {
  private motion?: Motion;
  private cleanup: Array<() => void> = [];
  constructor(frame: Frame, mode: 'preview' | 'live' = 'preview') {
    this.paint(frame);
  }
  private paint(frame:Frame) { return frame.paused; }
  dispose() { this.cleanup.forEach(fn => fn()); }
}
