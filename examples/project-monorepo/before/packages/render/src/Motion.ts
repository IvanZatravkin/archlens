import type {Frame} from '@studio/contracts';
export class Motion {
  constructor(private frame:Frame) {}
  advance() { return this.frame.paused ? 0 : 1; }
  destroy() {}
}
