import {step} from "../state/simulation";
import {render} from "../engine/renderer";
export function battle() { return render(step(0.016)); }
