const { buildViews, snapshotFromText } = require('../../dist/review/build');

const config = { execution: { entries: [{ file: 'src/main.ts', kind: 'browser-main', label: 'Main', mode: 'app' }] } };
const dsp = `export function mixBlock(out: Float32Array) {
    for (let i = 0; i < out.length; i++) out[i] = Math.sin(i);
}
`;
const before = {
    'src/main.ts': `import { mixBlock } from './dsp';
const ctx = new AudioContext();
export function startAudio() {
    const out = new Float32Array(128);
    mixBlock(out);
    return ctx.destination;
}
startAudio();
`,
    'src/dsp.ts': dsp,
};
const after = {
    'src/main.ts': `const ctx = new AudioContext();
export function startAudio() {
    const dsp = new Worker(new URL('./dsp.worker.ts', import.meta.url));
    const out = new Float32Array(128);
    dsp.postMessage({ out }, [out.buffer]);
    return ctx.destination;
}
startAudio();
`,
    'src/dsp.worker.ts': `import { mixBlock } from './dsp';
self.onmessage = (event) => {
    mixBlock(event.data.out);
};
`,
    'src/dsp.ts': dsp,
};

/** A synthetic audio app that mixed on the page at base and mixes in a DSP worker at head. */
const audioFixture = () => buildViews(snapshotFromText(before, 'Before'), snapshotFromText(after, 'After'), config);

module.exports = { audioFixture };
