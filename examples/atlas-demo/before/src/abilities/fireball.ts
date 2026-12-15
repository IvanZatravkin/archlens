import { applyDamage } from '../state';
import type { Entity } from '../state';

export function castFireball(target: Entity, power: number) {
  const impact = applyDamage(target, power);
  return impact;
}
