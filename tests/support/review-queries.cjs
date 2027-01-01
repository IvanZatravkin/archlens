const { jsonChanges, markdownHeadings } = require('../../dist/review/metadata');
const {
    usages,
    selectExamples,
    preferredSite,
    modules,
    reviewModules,
    changedCallables,
} = require('../../dist/review/queries');

function registerMetadataAndQueryTests({ test, assert, base, head, make }) {
    test('review inventory and graph membership include Markdown and ordinary JSON', () => {
        const d = make();
        assert.equal(d.artifacts.length, 5);
        for (const p of ['README.md', 'config.json']) {
            assert(d.artifacts.find((f) => f.path === p && f.status === 'modified'));
            assert(d.review.nodes.find((n) => n.file === p && n.kind === 'file'));
        }
        assert.equal(
            modules(d).reduce((s, m) => s + m.files.length, 0),
            5,
        );
    });
    test('declaration body changes do not imply signature changes', () => {
        const d = make(),
            f = d.review.nodes.find((n) => n.name === 'f');
        assert.equal(f.apiChanged, false);
        assert.equal(f.status, 'modified');
        assert.equal(changedCallables(d)[0].name, 'f');
    });
    test('preferred call site points to added second occurrence, not unchanged first call', () => {
        const d = make(),
            f = d.review.nodes.find((n) => n.name === 'f');
        const u = usages(d, f.id);
        assert.equal(u.length, 1);
        assert.equal(u[0].edge.changes.beforeSites, 1);
        assert.equal(u[0].edge.changes.afterSites, 2);
        assert.deepEqual(preferredSite(u[0].edge), { side: 'head', index: 1 });
    });
    test('duplicate identical new invocation is found by multiplicity', () => {
        const d = make(base, { ...head, 'src/ui/a.ts': head['src/ui/a.ts'].replace('f(2)', 'f(1)') }),
            f = d.review.nodes.find((n) => n.name === 'f');
        assert.equal(preferredSite(usages(d, f.id)[0].edge).index, 1);
    });
    test('unchanged consumers are retained with unchanged target signature', () => {
        const d = make(base, { ...head, 'src/ui/a.ts': base['src/ui/a.ts'] }),
            f = d.review.nodes.find((n) => n.name === 'f');
        const u = usages(d, f.id);
        assert.equal(u.length, 1);
        assert.equal(u[0].caller.status, 'unchanged');
        assert.equal(u[0].reason, 'Unchanged caller / observed use');
    });
    test('caller samples are deterministic and retain access to full complement', () => {
        const a = { ...base },
            b = { ...head };
        for (let i = 0; i < 60; i++) {
            const p = `src/m${i % 10}/n${i}.ts`;
            a[p] = b[p] = `import {f} from '../core/f';export function n${i}(){return f(${i})}`;
        }
        const d = make(a, b),
            f = d.review.nodes.find((n) => n.name === 'f'),
            all = usages(d, f.id),
            sample = selectExamples(all);
        assert.equal(all.length, 61);
        assert.equal(sample.length, 6);
        assert.equal(new Set(sample.map((u) => u.module)).size, 6);
        assert.equal(sample[0].edge.changes.usage, true);
        assert.deepEqual(
            sample.map((u) => u.edge.id),
            selectExamples(all).map((u) => u.edge.id),
        );
    });
    test('constructor detail includes construction usages resolved to its owning class', () => {
        const d = make(
            {
                'a.ts': 'export class A{constructor(public n=1){}}',
                'b.ts': 'import {A} from "./a"; export function make(){return new A(3)}',
            },
            {
                'a.ts': 'export class A{constructor(public n=2){}}',
                'b.ts': 'import {A} from "./a"; export function make(){return new A(3)}',
            },
        );
        const n = d.review.nodes.find((n) => n.kind === 'constructor');
        assert(n.ownerId);
        assert.equal(usages(d, n.id).length, 1);
    });
    test('JSON imports can be real compiler observations; Markdown does not acquire fake calls', () => {
        const source = 'import c from "../../config.json";export function f(){return c.x;}';
        const files = { ...base, 'src/core/f.ts': source },
            d = make(files, files);
        assert(d.review.edges.some((e) => e.target === 'config.json#file' && e.kind === 'import'));
        assert(!d.review.edges.some((e) => e.target === 'README.md#file'));
    });
    registerMetadataParsingTests({ test, assert });
}

function registerMetadataParsingTests({ test, assert }) {
    test('JSON value diff is key-order independent and uses escaped pointers', () => {
        assert.deepEqual(jsonChanges('{"x":1,"y":2}', '{"y":2,"x":1}').changes, []);
        const d = jsonChanges('{"a/b":{"~v":1}}', '{"a/b":{"~v":2}}');
        assert.equal(d.changes[0].path, '/a~1b/~0v');
    });
    test('JSON added files expose leaf values, not one opaque root blob', () => {
        const d = jsonChanges(undefined, '{"presentation":{"kind":"sway","period":12}}');
        assert.deepEqual(
            d.changes.map((c) => c.path),
            ['/presentation/kind', '/presentation/period'],
        );
        assert(d.changes.every((c) => c.kind === 'added'));
    });
    test('JSON distinguishes null, absent, empty object and empty array', () => {
        assert.equal(jsonChanges('{"v":null}', '{}').changes[0].kind, 'removed');
        assert.equal(jsonChanges('{"v":{}}', '{"v":[]}').changes[0].kind, 'modified');
        assert.equal(jsonChanges('{}', '{"v":{}}').changes[0].kind, 'added');
    });
    test('JSON invalid and duplicate keys refuse misleading structured comparisons', () => {
        assert(jsonChanges('{bad', '{}').error);
        assert(jsonChanges('{"a":1,"a":2}', '{}').error);
        assert(jsonChanges('{"a":{"\\u0062":1,"b":2}}', '{}').error);
        assert(!jsonChanges('{"a":{"x":1},"b":{"x":2}}', '{}').error);
    });
    test('JSON __proto__ is treated as data and never pollutes objects', () => {
        const r = jsonChanges('{}', '{"__proto__":{"polluted":true}}');
        assert.equal(r.changes[0].path, '/__proto__/polluted');
        assert.equal({}.polluted, undefined);
    });
    test('Markdown heading index ignores fenced code and exposes actual sections', () => {
        const h = markdownHeadings('# Real\n```md\n# Fake\n```\n## Next');
        assert.deepEqual(
            h.map((h) => h.title),
            ['Real', 'Next'],
        );
    });
}

function registerRemainingQueryTests({ test, assert, base, head, make }) {
    test('removed invocation selects deleted source, not a surviving unchanged site', () => {
        const old = { ...base, 'src/ui/a.ts': 'import {f} from "../core/f";export function a(){return f(1)+f(2)}' };
        const d = make(old, { ...head, 'src/ui/a.ts': base['src/ui/a.ts'] }),
            f = d.review.nodes.find((n) => n.name === 'f');
        assert.deepEqual(preferredSite(usages(d, f.id)[0].edge), { side: 'base', index: 1 });
    });
    test('composition retains unchanged module endpoints of newly introduced boundaries', () => {
        const a = { ...base, 'src/render/draw.ts': 'export function draw(){return 1}' };
        const b = {
            ...head,
            'src/render/draw.ts': a['src/render/draw.ts'],
            'src/ui/a.ts': 'import {draw} from "../render/draw";export function a(){return draw()}',
        };
        const d = make(a, b),
            shown = reviewModules(d);
        assert.equal(shown.find((m) => m.id === 'src/render').changed.length, 0);
        assert(shown.find((m) => m.id === 'src/render'));
    });
}

module.exports = { registerMetadataAndQueryTests, registerRemainingQueryTests };
