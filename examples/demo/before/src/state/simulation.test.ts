import {step} from "./simulation";
export function testStep() {if(step(0).tick!==1)throw new Error("tick");}
