const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { operationDeltas } = require('../dist/decision/compare');
const { smallEdits, foldedFiles } = require('../dist/review/small-edit');
// Same shape as sample project #350's BattleViewport constructor: a boolean flag becomes an optional host object in the last
// parameter, two gates read it, and the guarded subscriptions stop calling getHost().
const host = `export interface Host { subscribe(event: string, listener: () => void): () => void }
export declare function getHost(): Host;`;
const viewport = (flag, guarded, extra = '') => `import { getHost, type Host } from './host';
declare const renderer: { canvas: { getBoundingClientRect(): { width: number; height: number } }; screen: { width: number; height: number }; on(event: string, f: () => void): void; off(event: string, f: () => void): void };
export class BattleViewport {
    ready: Promise<void>;
    constructor(private readonly width: number, private readonly height: number, ${flag}) {
        let resetZoom = true;
        const updateViewport = () => {
            const rect = ${flag.split(':')[0]} ? renderer.canvas.getBoundingClientRect() : renderer.screen;
            this.update(rect.width > 0 ? rect.width : width, rect.height > 0 ? rect.height : height, resetZoom);
            resetZoom = false;
        };
        ${guarded}
        renderer.on('resize', updateViewport);
        this.addSubscription(() => renderer.off('resize', updateViewport));
        updateViewport();${extra}
        this.ready = Promise.resolve();
    }
    addSubscription(stop: () => void) {}
    update(width: number, height: number, reset: boolean) {}
}`;
const before = viewport(
    'interactive: boolean',
    `if (interactive) {
            this.addSubscription(getHost().subscribe('resize', updateViewport));
            this.addSubscription(getHost().subscribe('fullscreenchange', updateViewport));
        }`,
);
const after = (guarded, extra) => viewport('host: Host | undefined', guarded, extra);
const rewritten = `if (host) {
            this.addSubscription(host.subscribe('resize', updateViewport));
            this.addSubscription(host.subscribe('fullscreenchange', updateViewport));
        }`;
function review(head, extraBase = {}, extraHead = {}) {
    return buildViews(
        snapshotFromText({ 'host.ts': host, 'viewport.ts': before, ...extraBase }, 'base'),
        snapshotFromText({ 'host.ts': host, 'viewport.ts': head, ...extraHead }, 'head'),
    );
}
const CTOR = 'viewport.ts#constructor:BattleViewport.constructor';
test('a rewritten condition and the steps it guards keep the decision shape, unlike the comparison graph', () => {
    const d = review(after(rewritten));
    const a = d.decisions.base.functions[CTOR],
        b = d.decisions.head.functions[CTOR];
    assert.deepEqual(
        b.gates.map((g) => g.condition.text),
        ['host', 'rect.width > 0', 'rect.height > 0', 'host'],
    );
    assert(operationDeltas(a, b).some((o) => o.status === 'removed' && o.before.text.includes('getHost()')));
    assert.equal(smallEdits(d).get(CTOR), true);
});
test('an added gate is not a small edit', () => {
    const d = review(after(rewritten, `\n        if (width > height) this.update(height, width, false);`));
    assert.equal(smallEdits(d).get(CTOR), false);
});
test('a guarded step moved to the other branch is not a small edit', () => {
    const moved = `if (host) {
            this.addSubscription(host.subscribe('resize', updateViewport));
        } else {
            this.addSubscription(() => renderer.off('fullscreenchange', updateViewport));
        }`;
    assert.equal(smallEdits(review(after(moved))).get(CTOR), false);
});
test('a declaration added inside the edited one is not a small edit', () => {
    const d = review(after(rewritten, `\n        const onFullscreen = () => updateViewport();`));
    assert(d.review.nodes.some((n) => n.status === 'added' && n.ownerId === CTOR));
    assert.equal(smallEdits(d).get(CTOR), false);
});
test('a declaration whose flow is not loaded stays unclassified', () => {
    assert.equal(smallEdits(review(after(rewritten)), () => false).get(CTOR), undefined);
});
test('folded files are counted by kind and production code is not folded', () => {
    const base = {
        'viewport.test.ts': `export const cases = 1;`,
        'README.md': '# Viewport\n',
        'rsbuild.config.ts': 'export default { mode: "a" };',
        'package.json': '{"name":"x"}',
        'index.ts': `export * from './host';`,
        'generated/methods.json': '{"a":1}',
    };
    const head = {
        'viewport.test.ts': `export const cases = 2;`,
        'README.md': '# Viewport\nHost-aware.\n',
        'rsbuild.config.ts': 'export default { mode: "b" };',
        'package.json': '{"name":"y"}',
        'index.ts': `export * from './host';\nexport * from './viewport';`,
        'generated/methods.json': '{"a":2}',
    };
    const folded = foldedFiles(review(after(rewritten), base, head));
    assert.deepEqual(Object.fromEntries(folded.map((f) => [f.artifact.path, f.kind])), {
        'viewport.test.ts': 'tests',
        'README.md': 'docs',
        'rsbuild.config.ts': 'configuration',
        'package.json': 'configuration',
        'index.ts': 're-export-only',
        'generated/methods.json': 'generated',
    });
});
