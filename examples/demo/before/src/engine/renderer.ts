import type {Frame} from "../state/types";
export function render(frame:Frame):number { return frame.units.length; }
export function flash(id:string):void { console.log(id); }
