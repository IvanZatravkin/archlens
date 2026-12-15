import {step} from "../state/simulation";
export function publish(dt:number){ const frame=step(dt,false); self.postMessage({type:"frame",frame}); }
