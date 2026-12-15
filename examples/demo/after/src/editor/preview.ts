import {step} from "../state/simulation";
import {render} from "../engine/renderer";
export const preview=()=>render(step(0));
