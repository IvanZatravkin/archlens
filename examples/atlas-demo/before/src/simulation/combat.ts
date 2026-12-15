import { applyDamage } from '../state';
import type { Entity } from '../state';

export function resolveAttack(target: Entity, power: number) {
  if (target.health <= 0) return;
  return applyDamage(target, power);
}
