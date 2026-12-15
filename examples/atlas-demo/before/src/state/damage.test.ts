import { applyDamage } from './index';
export function testDamage() {
  return applyDamage({id:'test',health:100,shield:0}, 5).remaining;
}
