import type {Frame} from '@studio/contracts';
export class Motion {
  constructor(private frame:Frame, private speed=1) {}
  advance() { return this.frame.paused ? 0 : this.speed; }
  destroy() {}
}
