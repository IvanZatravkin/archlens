import type { Entity } from '../state';
export function publish(target: Entity) {
  self.postMessage({kind: 'entity', entity: target});
}
