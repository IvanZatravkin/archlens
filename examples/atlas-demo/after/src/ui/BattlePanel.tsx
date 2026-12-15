import { HealthBar } from './HealthBar';
import type { Entity } from '../state';
export function BattlePanel(props: {entity: Entity}) {
  return <section><HealthBar entity={props.entity}/></section>;
}
