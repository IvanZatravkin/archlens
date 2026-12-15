import type {Frame} from "./types";
import {spawn} from "./spawn";
export function step(dt:number):Frame { return {units:[spawn("one")],tick:1}; }
export function applyDamage(id:string,amount:number):number { return amount; }
