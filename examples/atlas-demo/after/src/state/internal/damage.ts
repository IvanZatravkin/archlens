import type { Entity, DamageResult } from '../entities';

export function applyDamage(
  target: Entity,
  amount: number,
  bypassShield = false,
): DamageResult {
  const absorbed = bypassShield ? 0 : Math.min(target.shield, amount);
  target.shield -= absorbed;
  target.health = Math.max(0, target.health - (amount - absorbed));
  return {remaining: target.health, absorbed};
}
