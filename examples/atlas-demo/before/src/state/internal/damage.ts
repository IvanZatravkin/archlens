import type { Entity, DamageResult } from '../entities';

export function applyDamage(target: Entity, amount: number): DamageResult {
  const absorbed = Math.min(target.shield, amount);
  target.shield -= absorbed;
  target.health = Math.max(0, target.health - (amount - absorbed));
  return {remaining: target.health, absorbed};
}
