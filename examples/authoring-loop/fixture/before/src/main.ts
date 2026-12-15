import { mixBlock } from './dsp';
const ctx = new AudioContext();
export function startAudio() {
    const out = new Float32Array(128);
    mixBlock(out);
    return ctx.destination;
}
startAudio();
