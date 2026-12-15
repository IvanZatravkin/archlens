import { applyDamage } from '../state/internal/damage';
import type { Entity } from '../state';

export function forceDamage(target: Entity) {
  return applyDamage(target, 25, true);
}
