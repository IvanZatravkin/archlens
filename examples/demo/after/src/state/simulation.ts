import type {Frame} from "./types";
import {spawn} from "./spawn";
import {flash} from "../engine/renderer";
export function step(dt:number,paused:boolean):Frame { return {units:paused?[]:[spawn("one")],tick:paused?0:1}; }
export function applyDamage(id:string,amount:number,critical:boolean):number { flash(id); return critical?amount*2:amount; }
