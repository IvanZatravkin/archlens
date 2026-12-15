import { applyDamage } from '../state/internal/damage';
import type { Entity } from '../state';

export function previewDamage(target: Entity, power: number) {
  const scratch = { ...target };
  return applyDamage(scratch, power);
}
