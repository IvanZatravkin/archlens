import type { Entity } from '../state';
import { sound } from '@pixi/sound';
export function renderImpact(target: Entity) {
  sound.play('impact');
  return target.health;
}
