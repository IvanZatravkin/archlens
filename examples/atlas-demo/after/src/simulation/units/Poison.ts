import { applyDamage } from '../../state';
import type { Entity } from '../../state';

export class Poison {
  constructor(private damagePerSecond: number) {}
  tick(target: Entity, elapsed: number) {
    return applyDamage(target, this.damagePerSecond * elapsed);
  }
}
