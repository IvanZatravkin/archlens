import type {Frame} from "../state/types";
import {applyDamage} from "../state/simulation";
import {getAnimation} from "../resources/animations";
export function render(frame:Frame):number { return frame.units.length; }
export function flash(id:string):void { const animation=getAnimation("hit"); console.log(id,animation); }
export function onImpact(id:string):number { return applyDamage(id,1,false); }
