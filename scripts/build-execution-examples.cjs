const fs = require('node:fs'),
    path = require('node:path');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { writeReviewReport } = require('../dist/review/stored');
const ROOT = path.resolve(__dirname, '..');
function save(name, base, head, config, initialFunction, title) {
    const dir = path.join(ROOT, 'examples', name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [side, files] of Object.entries({ before: base, after: head }))
        for (const [p, text] of Object.entries(files)) {
            const f = path.join(dir, side, p);
            fs.mkdirSync(path.dirname(f), { recursive: true });
            fs.writeFileSync(f, text);
        }
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config, null, 2) + '\n');
    const a = snapshotFromText(base, 'Before'),
        b = snapshotFromText(head, 'After');
    const data = buildViews(a, b, config);
    data.initialFunction = initialFunction;
    data.title = title;
    const out = path.join(ROOT, 'out', name);
    writeReviewReport(out, data, { replace: true });
    console.log(
        name,
        data.execution.head.contexts.length,
        'contexts',
        data.execution.head.messages.length,
        'routes',
        data.execution.head.gaps.length,
        'gaps',
        data.execution.head.converged ? 'converged' : 'LIMIT',
    );
    return data;
}
const shared = {
    'index.html':
        '<!doctype html>\n<title>Image pipeline fixture</title>\n<script type="module" src="./src/main.ts"></script>\n',
    'README.md':
        '# Image pipeline fixture\n\nA main-thread preview and a worker renderer share FrameView.\n\n## Ownership\n\nThis is a source-analysis fixture, not a runnable image editor.\n',
    'src/settings.json': '{\n  "preview": {"animate": false},\n  "render": {"animate": false}\n}\n',
    'src/main.ts': `import {FrameView} from './view/FrameView';\nconst coordinator = new Worker(new URL('./workers/coordinator.ts', import.meta.url), {type:'module'});\nconst previewState = { paused: false };\nconst preview = new FrameView(previewState, 'preview');\ncoordinator.postMessage({type:'start'});\nwindow.addEventListener('pagehide', () => coordinator.terminate());\n`,
    'src/workers/coordinator.ts': `const decoder = new Worker(new URL('./decoder.ts', import.meta.url), {type:'module'});\nconst renderer = new Worker(new URL('./renderer.ts', import.meta.url), {type:'module'});\nconst channel = new MessageChannel();\ndecoder.postMessage({port:channel.port1}, [channel.port1]);\nrenderer.postMessage({port:channel.port2}, [channel.port2]);\nself.onmessage = event => { decoder.postMessage(event.data); };\n`,
    'src/workers/decoder.ts': `self.onmessage = event => {\n  const port = event.data.port;\n  if (port) {\n    const pixels = new ArrayBuffer(64);\n    port.postMessage({paused:false, pixels}, [pixels]);\n  }\n};\n`,
    'src/workers/renderer.ts': `import {FrameView} from '../view/FrameView';\nself.onmessage = event => {\n  const port = event.data.port;\n  port.onmessage = message => {\n    const receivedFrame = message.data;\n    const view = new FrameView(receivedFrame, 'live');\n  };\n  port.start();\n};\n`,
    'src/view/Motion.ts': `export class Motion {\n  constructor(private state: {paused:boolean}) {}\n  update() { return this.state.paused ? 0 : 1; }\n  destroy() {}\n}\n`,
    'src/view/FrameView.ts': `import {Motion} from './Motion';\nexport interface Frame { paused: boolean }\nexport interface Presentation { animate: boolean }\nexport class FrameView {\n  private motion?: Motion;\n  private cleanup: Array<() => void> = [];\n  constructor(frame: Frame, mode: 'preview' | 'live' = 'preview') {\n    this.paint(frame);\n  }\n  private paint(frame:Frame) { return frame.paused; }\n  dispose() { this.cleanup.forEach(fn => fn()); }\n}\n`,
};
const after = {
    ...shared,
    'README.md':
        shared['README.md'] +
        '\n## Change under review\n\nThe live renderer supplies animation settings; the main-thread preview omits them.\n',
    'src/settings.json': shared['src/settings.json'].replace(
        '"render": {"animate": false}',
        '"render": {"animate": true}',
    ),
    'src/workers/renderer.ts': shared['src/workers/renderer.ts'].replace(
        "new FrameView(receivedFrame, 'live')",
        "new FrameView(receivedFrame, 'live', {animate:true})",
    ),
    'src/view/FrameView.ts': shared['src/view/FrameView.ts']
        .replace("= 'preview')", "= 'preview', presentation?: Presentation)")
        .replace(
            '    this.paint(frame);',
            `    this.paint(frame);\n    if (presentation && mode === 'live') {\n      const motion = new Motion(frame);\n      this.motion = motion;\n      this.cleanup.push(() => motion.destroy());\n    }`,
        ),
};
save(
    'execution-browser',
    shared,
    after,
    {},
    'src/view/FrameView.ts#constructor:FrameView.constructor',
    'Image pipeline · execution-aware change',
);
const nodeBase = {
    'README.md': '# Batch normalization\n\nSynthetic Node worker_threads review case.\n',
    'main.ts': `import {normalize} from './normalize';\nconst source = new Float64Array([1,2,3]);\nconst result = normalize(source);\nconsole.log(result);\n`,
    'normalize.ts': `export function normalize(samples: Float64Array): number {\n  const sum = samples.reduce((a,b)=>a+b,0);\n  return sum / samples.length;\n}\n`,
    'worker.ts': `import {parentPort} from 'node:worker_threads';\nparentPort.on('message', data => { parentPort.postMessage(data); });\n`,
    'settings.json': '{"mode":"main"}\n',
};
const nodeHead = {
    ...nodeBase,
    'main.ts': `import {Worker} from 'node:worker_threads';\nconst worker = new Worker(new URL('./worker.ts', import.meta.url));\nconst source = new ArrayBuffer(24);\nworker.postMessage({source},[source]);\nworker.on('message', result => { console.log(result); worker.terminate(); });\n`,
    'worker.ts': `import {parentPort} from 'node:worker_threads';\nimport {normalize} from './normalize';\nparentPort.on('message', data => {\n  const result = normalize(new Float64Array(data.source));\n  parentPort.postMessage(result);\n});\n`,
    'settings.json': '{"mode":"worker"}\n',
};
save(
    'execution-node',
    nodeBase,
    nodeHead,
    { execution: { entries: [{ file: 'main.ts', kind: 'node-main', mode: 'batch' }] } },
    'normalize.ts#function:normalize',
    'Node batch · unchanged function moves to worker',
);
const cache = {
    'index.html': '<script type="module" src="main.ts"></script>',
    'main.ts': `const cache = new SharedWorker(new URL('./cache.ts', import.meta.url));\ncache.port.postMessage({key:'image'});\ncache.port.onmessage = event => console.log(event.data);\ncache.port.start();`,
    'cache.ts': `function lookup(key:string){return key;}\nonconnect = event => {\n const port = event.ports[0];\n port.onmessage = message => port.postMessage(lookup(message.data.key));\n port.start();\n};`,
};
save(
    'execution-shared',
    cache,
    { ...cache, 'cache.ts': cache['cache.ts'].replace('return key;', 'return key.toLowerCase();') },
    {},
    'cache.ts#function:lookup',
    'SharedWorker cache · connect and message events',
);
