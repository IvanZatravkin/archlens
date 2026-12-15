const ctx = new AudioContext();
export function startAudio() {
    const dsp = new Worker(new URL('./dsp.worker.ts', import.meta.url));
    const out = new Float32Array(128);
    dsp.postMessage({ out }, [out.buffer]);
    return ctx.destination;
}
startAudio();
