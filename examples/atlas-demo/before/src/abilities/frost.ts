import { applyDamage } from '../state';
import type { Entity } from '../state';

export function castFrost(target: Entity) {
  return applyDamage(target, 4);
}
