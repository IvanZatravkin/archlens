import type { Entity } from '../state';
export function HealthBar(props: { entity: Entity }) {
  return <div className="health">{props.entity.health}</div>;
}
