/* Portable monorepo fixture. No project-specific analysis rules or narrative facts. */
const fs = require('node:fs'),
    path = require('node:path');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { writeReviewReport } = require('../dist/review/stored');
const before = {
    'package.json': JSON.stringify({ name: 'studio', private: true, workspaces: ['apps/*', 'packages/*'] }, null, 2),
    'tsconfig.json': JSON.stringify(
        {
            compilerOptions: {
                target: 'ES2022',
                module: 'ESNext',
                moduleResolution: 'bundler',
                strict: true,
                baseUrl: '.',
                paths: {
                    '@studio/contracts': ['packages/contracts/src/index.ts'],
                    '@studio/render': ['packages/render/src/index.ts'],
                },
            },
            include: ['apps', 'packages'],
        },
        null,
        2,
    ),
    'README.md':
        '# Studio monorepo\n\nSynthetic source fixture for cross-package review.\n\nRendering always paints static frames.\n',
    'apps/web/package.json': '{"name":"@studio/web"}\n',
    'apps/web/index.html': '<script type="module" src="./src/main.ts"></script>\n',
    'apps/web/src/main.ts': `import {FrameView} from '@studio/render';
const worker = new Worker(new URL('./render.worker.ts', import.meta.url), {type:'module'});
const preview = new FrameView({paused:false}, 'preview');
worker.postMessage({paused:false});
window.addEventListener('pagehide', () => worker.terminate());
`,
    'apps/web/src/render.worker.ts': `import {FrameView} from '@studio/render';
declare const self: DedicatedWorkerGlobalScope;
self.onmessage = event => {
  const view = new FrameView(event.data, 'live');
  self.postMessage({ready:true});
};
`,
    'apps/cli/package.json': '{"name":"@studio/cli"}\n',
    'apps/cli/src/main.ts': `import {FrameView} from '@studio/render';
const exportView = new FrameView({paused:true}, 'preview');
`,
    'packages/contracts/package.json': '{"name":"@studio/contracts"}\n',
    'packages/contracts/src/index.ts': `export interface Frame { paused: boolean; }
export type RenderMode = 'preview' | 'live';
`,
    'packages/render/package.json': '{"name":"@studio/render"}\n',
    'packages/render/src/index.ts': `export {FrameView} from './FrameView';\n`,
    'packages/render/src/FrameView.ts': `import type {Frame, RenderMode} from '@studio/contracts';
import {Motion} from './Motion';
export class FrameView {
  private motion?: Motion;
  private cleanup: Array<() => void> = [];
  constructor(private frame: Frame, mode: RenderMode = 'preview') {
    this.paint(frame);
    if (mode === 'live') {
      console.log('static rendering');
      this.motion = undefined;
    }
    this.flush();
  }
  paint(frame: Frame) { return frame.paused; }
  flush() { return this.frame; }
  destroy() { this.cleanup.forEach(dispose => dispose()); }
}
`,
    'packages/render/src/Motion.ts': `import type {Frame} from '@studio/contracts';
export class Motion {
  constructor(private frame:Frame) {}
  advance() { return this.frame.paused ? 0 : 1; }
  destroy() {}
}
`,
    'packages/render/settings.json': '{\n  "animation": false,\n  "rate": 30\n}\n',
    'packages/render/README.md': '# Renderer\n\n## Contract\n\nStatic previews and live frames share FrameView.\n',
    'packages/export/package.json': '{"name":"@studio/export"}\n',
    'packages/export/src/export.ts': `import {FrameView} from '@studio/render';
export function exportPreview() { return new FrameView({paused:true}, 'preview'); }
`,
};
const after = {
    ...before,
    'README.md': before['README.md'].replace(
        'Rendering always paints static frames.',
        'The live worker can supply resource-authored animation. Preview callers still omit it.',
    ),
    'packages/contracts/src/index.ts':
        before['packages/contracts/src/index.ts'] +
        `export interface Presentation {
  enabled: boolean;
  speed: number;
}
`,
    'packages/render/src/FrameView.ts': before['packages/render/src/FrameView.ts']
        .replace('Frame, RenderMode', 'Frame, RenderMode, Presentation')
        .replace("mode: RenderMode = 'preview')", "mode: RenderMode = 'preview', presentation?: Presentation)")
        .replace(
            `if (mode === 'live') {
      console.log('static rendering');
      this.motion = undefined;
    }`,
            `if (presentation?.enabled && mode === 'live') {
      const motion = new Motion(frame, presentation.speed);
      this.motion = motion;
      this.cleanup.push(() => motion.destroy());
    }`,
        ),
    'packages/render/src/Motion.ts': before['packages/render/src/Motion.ts']
        .replace('private frame:Frame)', 'private frame:Frame, private speed=1)')
        .replace(' ? 0 : 1;', ' ? 0 : this.speed;'),
    'apps/web/src/render.worker.ts': before['apps/web/src/render.worker.ts'].replace(
        "new FrameView(event.data, 'live')",
        "new FrameView(event.data, 'live', {enabled:true, speed:2})",
    ),
    'packages/render/settings.json': '{\n  "animation": true,\n  "rate": 60\n}\n',
    'packages/render/README.md':
        before['packages/render/README.md'] +
        '\nLive rendering accepts optional Presentation. Without it, only paint and flush run.\n',
};
const config = {
    execution: { entries: [{ file: 'apps/cli/src/main.ts', kind: 'node-main', mode: 'export', label: 'CLI' }] },
};
const dir = path.resolve(__dirname, '../examples/project-monorepo');
for (const [side, files] of Object.entries({ before, after }))
    for (const [p, text] of Object.entries(files)) {
        const dest = path.join(dir, side, p);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, text);
    }
fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config, null, 2));
const d = buildViews(snapshotFromText(before, 'Fixture base'), snapshotFromText(after, 'Fixture head'), config);
d.title = 'Studio · cross-package changes';
d.note = 'Synthetic monorepo · complete fixture source';
delete d.initialFunction;
const out = path.resolve(__dirname, '../out/project-monorepo');
writeReviewReport(out, d, { replace: true });
console.log(
    JSON.stringify({
        out,
        modules: d.moduleRoots,
        files: d.artifacts.length,
        changed: d.artifacts.filter((f) => f.status !== 'unchanged').length,
        nodes: d.review.nodes.length,
        contexts: d.execution.head.contexts.map((c) => c.label),
    }),
);
