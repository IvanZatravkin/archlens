import { applyDamage } from '../state';
import type { Entity } from '../state';

export function castFireball(target: Entity, power: number) {
  const impact = applyDamage(target, power);
  // The second hit is new; endpoints of the dependency did not change.
  if (target.health > 0) {
    return applyDamage(target, power * 0.2, true);
  }
  return impact;
}
