const { test } = require('node:test');
const assert = require('node:assert/strict');
const { analyze, compare, layoutReview, renderHtml } = require('../dist/core');
const { semanticHash, glob, assertPath } = require('../dist/core/util');
const snapshot = (files, label = 'test') => ({ files, label, scope: 'fixture' });
const review = (a, b, config = {}, renames = {}) => {
    a = snapshot(a, 'before');
    b = snapshot(b, 'after');
    return compare(analyze(a, config), analyze(b, config), a, b, config, renames);
};
const node = (a, name) => a.nodes.find((n) => n.qualifiedName === name && n.kind !== 'file');
const edge = (a, source, target, kind = 'call') =>
    a.edges.find((e) => e.source === node(a, source)?.id && e.target === node(a, target)?.id && e.kind === kind);
test('glob dialect matches root and nested files without regex injection', () => {
    assert(glob('**/*.test.*', 'a.test.ts'));
    assert(glob('**/*.test.*', 'src/a.test.ts'));
    assert(glob('src/*', 'src/a.ts'));
    assert(!glob('src/*', 'src/sub/a.ts'));
    assert(glob('src/**', 'src/sub/a.ts'));
    assert(glob('x[1].ts', 'x[1].ts'));
    assert(!glob('x[1].ts', 'x1.ts'));
});
test('paths reject traversal, NUL, absolute and Windows paths', () => {
    for (const p of ['../x', 'src/../x', '/x', 'C:/x', 'a\\b', 'a\0b']) assert.throws(() => assertPath(p));
    assertPath('src/a b.ts');
});
test('semantic fingerprint ignores comments and whitespace but retains literals', () => {
    assert.equal(semanticHash('const x = 1;'), semanticHash('// doc\nconst   x=1;'));
    assert.notEqual(semanticHash('const x="a b"'), semanticHash('const x="ab"'));
    assert.notEqual(semanticHash('const x=1'), semanticHash('const x=2'));
    assert.notEqual(semanticHash('export const t = `${a + 1}`;'), semanticHash('export const t = `${a + 2}`;'));
});
test('spaces inside regex literals change structure while outer formatting remains trivia', () => {
    const r = review({ 'a.ts': 'export const matcher=/a b/;' }, { 'a.ts': 'export const matcher = /a  b/;' });
    assert.equal(r.files[0].formattingOnly, false);
    assert.equal(node(r, 'matcher').status, 'modified');
    const formatted = review(
        { 'a.ts': 'export const matcher=/a b/;' },
        { 'a.ts': '// note\nexport const matcher = /a b/;' },
    );
    assert.equal(formatted.files[0].formattingOnly, true);
});
test('comment edits after a regex in a template expression remain formatting only', () => {
    const before = 'export const text = `result: ${/a/.test(input)}`;\nexport function read() { return 1; }';
    const after =
        'export const text = `result: ${/a/.test(input)}`;\n// formatting note\nexport function read() { return 1; }';
    const result = review({ 'a.ts': before }, { 'a.ts': after });
    assert.equal(result.files[0].formattingOnly, true);
    assert.equal(node(result, 'read').status, 'unchanged');
});
test('parser-classified regexes after conditions stay structural and keyword-property division stays trivia', () => {
    const regex = review(
        { 'a.ts': 'export function test(s: string) { if (s) /a b/.test(s); }' },
        { 'a.ts': 'export function test(s: string) { if (s) /a  b/.test(s); }' },
    );
    assert.equal(regex.files[0].formattingOnly, false);
    assert.equal(node(regex, 'test').status, 'modified');

    const division = review(
        { 'a.ts': 'export function test(o, a, b) { return o.return / a / b; }' },
        { 'a.ts': 'export function test(o, a, b) { return o.return / a /* division */ / b; }' },
    );
    assert.equal(division.files[0].formattingOnly, true);
    assert.equal(node(division, 'test').status, 'unchanged');
});
test('type checker resolves aliased imports across tsconfig paths and barrel', () => {
    const a = analyze(
        snapshot({
            'tsconfig.json': '{"compilerOptions":{"paths":{"@core/*":["./src/core/*"]}}}',
            'src/core/calc.ts': 'export function plus(x:number){return x+1}',
            'src/core/index.ts': 'export {plus as increment} from "./calc";',
            'src/app.ts': 'import {increment as add} from "@core/index"; export function run(){return add(2)}',
        }),
    );
    assert(edge(a, 'run', 'plus'));
    assert(a.edges.some((e) => e.kind === 'reexport'));
    assert.equal(a.unknowns.filter((u) => u.kind === 'unresolved-import').length, 0);
});
test('line shifts do not change symbol identity or call edges', () => {
    const r = review(
        { 'a.ts': 'export function a(){return 1}\nexport function b(){return a()}' },
        { 'a.ts': '// shifted\n\nexport function a(){return 1}\nexport function b(){return a()}' },
    );
    assert(r.nodes.every((n) => n.status === 'unchanged'));
    assert(r.edges.every((e) => e.status === 'unchanged'));
    assert.equal(r.summary.formattingOnly, 1);
});
test('same names in different files remain separate', () => {
    const a = analyze(
        snapshot({ 'a.ts': 'export function run(){return 1}', 'b.ts': 'export function run(){return 2}' }),
    );
    const ns = a.nodes.filter((n) => n.name === 'run');
    assert.equal(ns.length, 2);
    assert.notEqual(ns[0].id, ns[1].id);
});
test('method calls and top-level arrow functions resolve', () => {
    const a = analyze(
        snapshot({
            'a.ts': 'export class Store { read(){return 1} } export const arrow=()=>new Store().read(); export function main(){return arrow()}',
        }),
    );
    assert(edge(a, 'arrow', 'Store.read'));
    assert(edge(a, 'main', 'arrow'));
    assert(a.edges.some((e) => e.kind === 'construct'));
});
test('overload declarations have one stable symbol with signatures', () => {
    const a = analyze(
        snapshot({
            'a.ts': 'export function f(x:number):number; export function f(x:string):string; export function f(x:any):any{return x}',
        }),
    );
    assert.equal(a.nodes.filter((n) => n.name === 'f').length, 1);
    assert.match(node(a, 'f').signature, /number/);
    assert.match(node(a, 'f').signature, /string/);
});
test('namespace symbols have qualified identities', () => {
    const a = analyze(
        snapshot({
            'a.ts': 'export namespace A { export function run(){} } export namespace B {export function run(){}}',
        }),
    );
    assert(node(a, 'A.run'));
    assert(node(a, 'B.run'));
});
test('JSX component use resolves to source declaration', () => {
    const a = analyze(
        snapshot({ 'a.tsx': 'export function Card(){return <div/>} export function App(){return <Card/>}' }),
    );
    assert(edge(a, 'App', 'Card', 'jsx'));
});
test('type imports are separate from runtime imports', () => {
    const a = analyze(
        snapshot({
            'a.ts': 'export interface A {x:number}',
            'b.ts': 'import {type A} from "./a"; export const x:A={x:1}',
        }),
    );
    assert.equal(a.edges.filter((e) => e.kind === 'type-import').length, 1);
    assert.equal(a.edges.filter((e) => e.kind === 'import').length, 0);
});
test('runtime SCC is flagged, type-only cycle is not', () => {
    const a = { 'a.ts': 'export const a=1', 'b.ts': 'import {a} from "./a"; export const b=a;' };
    const b = { ...a, 'a.ts': 'import {b} from "./b"; export const a=()=>b;' };
    assert.equal(review(a, b).findings.filter((f) => f.kind === 'cycle').length, 1);
    const t = {
        'a.ts': 'import type {B} from "./b"; export interface A {b:B}',
        'b.ts': 'import type {A} from "./a"; export interface B {a:A}',
    };
    assert.equal(review({}, t).findings.filter((f) => f.kind === 'cycle').length, 0);
});
test('existing cycle is not reported as newly introduced', () => {
    const a = {
        'a.ts': 'import {b} from "./b"; export const a=()=>b',
        'b.ts': 'import {a} from "./a"; export const b=()=>a',
    };
    assert.equal(review(a, { ...a, 'c.ts': 'export const c=1' }).findings.filter((f) => f.kind === 'cycle').length, 0);
});
test('new architecture rule violations are explicit and baseline violations excluded', () => {
    const config = { rules: [{ name: 'State must not import Engine', from: 'src/state/**', to: 'src/engine/**' }] };
    const a = { 'src/state/a.ts': 'export const a=1', 'src/engine/b.ts': 'export const b=2' };
    const b = { ...a, 'src/state/a.ts': 'import {b} from "../engine/b"; export const a=b' };
    assert.equal(review(a, b, config).findings.filter((f) => f.kind === 'boundary').length, 1);
    assert.equal(review(b, b, config).findings.filter((f) => f.kind === 'boundary').length, 0);
});
test('export signature change reveals unchanged callers', () => {
    const a = {
            'a.ts': 'export function read(id:string):number{return 1}',
            'b.ts': 'import {read} from "./a"; export function run(){return read("a")}',
        },
        b = { ...a, 'a.ts': 'export function read(id:string, strict:boolean):number{return 2}' };
    const r = review(a, b);
    assert(r.findings.some((f) => f.kind === 'public-contract'));
    assert(r.findings.some((f) => f.kind === 'caller'));
    assert(node(r, 'run').impact);
    assert.equal(node(r, 'run').status, 'unchanged');
});
test('unchanged type-reference consumers are prompted when the contract changes', () => {
    const before = {
        'types.ts': 'export interface Model { value: string }',
        'reader.ts': 'import type {Model} from "./types"; export function read(x:Model){return x.value}',
    };
    const r = review(before, { ...before, 'types.ts': 'export interface Model { value: number }' });
    const finding = r.findings.find((f) => f.kind === 'caller' && f.title === 'Unchanged consumers of Model');
    assert(finding);
    assert.equal(finding.edgeIds.length, 1);
    assert(r.edges.some((e) => e.kind === 'type-reference' && finding.edgeIds.includes(e.id)));
});
test('removed exports retain base evidence and affected callers', () => {
    const a = {
        'a.ts': 'export function read(){return 1}',
        'b.ts': 'import {read} from "./a"; export function run(){return read()}',
    };
    const r = review(a, { ...a, 'a.ts': 'export {};' });
    assert(r.findings.some((f) => f.kind === 'removed-export'));
    assert(r.findings.some((f) => f.kind === 'caller'));
    assert.equal(node(r, 'read').status, 'removed');
});
test('private class changes do not claim a public contract change', () => {
    const a = { 'a.ts': 'export class A {private x=1; read():number{return this.x}}' };
    const r = review(a, { 'a.ts': 'export class A {private x=2; read():number{return this.x}}' });
    assert(!node(r, 'A').apiChanged);
    assert(!r.findings.some((f) => f.kind === 'public-contract'));
});
test('computed imports and dynamic routing are visible unknowns', () => {
    const a = analyze(
        snapshot({
            'a.ts': 'export function f(path:string){import(path); bus.postMessage({type:"tick"}); autorun(()=>run())}',
        }),
    );
    assert(a.unknowns.some((u) => u.kind === 'dynamic-import'));
    assert.equal(a.unknowns.filter((u) => u.kind === 'dynamic-boundary').length, 2);
});
test('missing alias matches are unresolved-local not external-package', () => {
    const a = analyze(
        snapshot({
            'tsconfig.json': '{"compilerOptions":{"paths":{"@core/*":["./src/core/*"]}}}',
            'package.json': '{"dependencies":{"some-package":"1"}}',
            'a.ts': 'import {f} from "@core/missing"; import {x} from "some-package";',
        }),
    );
    assert(a.unknowns.some((u) => u.kind === 'unresolved-import' && u.detail === '@core/missing'));
    assert(a.unknowns.some((u) => u.kind === 'external-import' && u.detail === 'some-package'));
});
test('syntax errors remain explicit diagnostics', () => {
    const a = analyze(snapshot({ 'a.ts': 'export function bad( {' }));
    assert(a.diagnostics.length > 0);
});
test('Git-identified renames canonicalize identity but retain new display path', () => {
    const r = review(
        { 'src/old.ts': 'export function f(){return 1}' },
        { 'src/new.ts': 'export function f(){return 1}' },
        {},
        { 'src/new.ts': 'src/old.ts' },
    );
    assert.equal(node(r, 'f').status, 'unchanged');
    assert.equal(node(r, 'f').file, 'src/new.ts');
    assert.equal(r.files[0].previousPath, 'src/old.ts');
});
test('generated and test tags do not silently exclude analyzed source', () => {
    const a = analyze(snapshot({ 'src/foo.generated.ts': 'export const a=1', 'src/foo.test.ts': 'export const b=2' }));
    assert(a.nodes.some((n) => n.generated));
    assert(a.nodes.some((n) => n.test));
    assert.equal(a.files.length, 2);
});
test('declaration files help resolution without becoming graph implementation', () => {
    const a = analyze(snapshot({ 'types.d.ts': 'declare const X:number', 'a.ts': 'export const value=X;' }));
    assert.equal(a.files.length, 1);
    assert.equal(node(a, 'value').signature, 'number');
});
test('analysis never executes project code', () => {
    delete global.__ARCHLENS_TARGET_EXECUTED;
    analyze(snapshot({ 'a.ts': 'globalThis.__ARCHLENS_TARGET_EXECUTED=true; throw new Error("must not run");' }));
    assert.equal(global.__ARCHLENS_TARGET_EXECUTED, undefined);
});
test('ELK runs, returns nonoverlapping nodes, routed edges and deterministic layout', async () => {
    const r = review(
        { 'a.ts': 'export function f(){return 1}' },
        { 'a.ts': 'export function f(){return 2}', 'b.ts': 'import {f} from "./a";export const b=()=>f()' },
    );
    const one = await layoutReview(r),
        two = await layoutReview(r);
    assert.deepEqual(one, two);
    for (const d of one) {
        assert(d.width > 0 && d.height > 0);
        for (let i = 0; i < d.nodes.length; i++)
            for (let j = i + 1; j < d.nodes.length; j++) {
                const a = d.nodes[i],
                    b = d.nodes[j];
                assert(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y);
            }
        for (const e of d.edges) assert(e.points.length >= 2);
    }
});
test('ELK cap discloses omissions and hard worker timeout rejects', async () => {
    const a = {};
    for (let i = 0; i < 8; i++) a[`src/x/f${i}.ts`] = `export const f${i}=${i}`;
    const r = review({}, a),
        d = await layoutReview(r, 2);
    assert(d.find((x) => x.level === 'files').omitted === 6);
    assert(d.every((x) => x.nodes.length <= 2));
    await assert.rejects(() => layoutReview(r, 10, 1), /exceeded/);
    await assert.rejects(() => layoutReview(r, 501), /maxNodes/);
});
test(
    'layout rejects when its real worker exits successfully without delivering a result',
    { timeout: 2000 },
    async (t) => {
        const threads = require('node:worker_threads');
        const NativeWorker = threads.Worker;
        t.mock.method(threads, 'Worker', function () {
            return new NativeWorker('', { eval: true });
        });
        await assert.rejects(layoutReview({ nodes: [], edges: [] }, 10, 1000), /Layout worker exited 0/);
    },
);
test('empty analysis yields a usable empty diagram', async () => {
    const d = await layoutReview(review({}, {}));
    assert.equal(d.length, 3);
    assert(d.every((x) => x.nodes.length === 0));
});
test('HTML report escapes hostile source and has no external scripts', async () => {
    const r = review({}, { 'a.ts': 'export const x="</script><script>globalThis.PWNED=true</script>";' });
    const html = renderHtml({ ...r, diagrams: await layoutReview(r) });
    assert(!html.includes('</script><script>globalThis.PWNED'));
    assert(html.includes("connect-src 'none'"));
    assert(!/<script[^>]+src=/.test(html));
    assert(html.includes('sha256-'));
});
test('automatic-semicolon-insertion changes are not dismissed as formatting', () => {
    const r = review({ 'a.ts': 'export function f(){return 1}' }, { 'a.ts': 'export function f(){return\n1}' });
    assert.equal(r.files[0].formattingOnly, false);
    assert.equal(node(r, 'f').status, 'modified');
    assert.equal(r.nodes.find((n) => n.kind === 'file').status, 'modified');
});
test('named type-only re-exports are not runtime dependencies', () => {
    const a = analyze(snapshot({ 'a.ts': 'export interface A {x:number}', 'b.ts': 'export {type A} from "./a";' }));
    assert.equal(a.edges.filter((e) => e.kind === 'type-import').length, 1);
    assert.equal(a.edges.filter((e) => e.kind === 'reexport').length, 0);
});
test('parameter calls are not attributed to the enclosing function as resolved targets', () => {
    const a = analyze(snapshot({ 'a.ts': 'export function run(callback:()=>void){callback()}' }));
    assert.equal(a.metrics.resolvedCalls, 0);
    assert(a.unknowns.some((u) => u.kind === 'unresolved-call' && u.detail === 'callback'));
});
test('report identity includes compiler configuration contents', () => {
    const a = { 'a.ts': 'export const a=1', 'tsconfig.json': '{"compilerOptions":{"strict":true}}' },
        b = { ...a, 'tsconfig.json': '{"compilerOptions":{"strict":false}}' };
    assert.notEqual(review(a, a).fingerprint, review(a, b).fingerprint);
});
test('mixed separate type/value imports retain both relationship kinds', () => {
    const a = analyze(
        snapshot({
            'a.ts': 'export interface A{};export const a=1',
            'b.ts': 'import type {A} from "./a";import {a} from "./a";export const b:A=a;',
        }),
    );
    assert(a.edges.some((e) => e.kind === 'type-import'));
    assert(a.edges.some((e) => e.kind === 'import'));
});
test('type import expressions and .mts source are included', () => {
    const a = analyze(
        snapshot({ 'a.mts': 'export interface A {x:number}', 'b.mts': 'export type B=import("./a.mjs").A;' }),
    );
    assert.equal(a.files.length, 2);
    assert(a.edges.some((e) => e.kind === 'type-import'));
});
test('repository filenames containing # retain distinct dependency identities', async () => {
    const r = review(
        {},
        {
            'src/a#x.ts': 'export function a(){return 1}',
            'src/use.ts': 'import {a} from "./a#x";export const b=()=>a()',
        },
    );
    const d = await layoutReview(r);
    assert(d.find((x) => x.level === 'files').nodes.some((n) => n.label === 'a#x.ts'));
    assert(d.find((x) => x.level === 'files').edges.length > 0);
});
test('recursive calls retain declaration evidence even when collapsed in the diagram', () => {
    const a = analyze(snapshot({ 'a.ts': 'export function recur(x:number):number{return x?recur(x-1):0}' }));
    assert(edge(a, 'recur', 'recur'));
});
test('nested type-literal members keep their own qualified identity and signature', () => {
    const before = { 'a.ts': 'export interface X {\n    id: string;\n    meta: {\n        id: string;\n    };\n}' };
    const after = { 'a.ts': 'export interface X {\n    id: string;\n    meta: {\n        id: number;\n    };\n}' };
    const base = analyze(snapshot(before, 'before'));
    const head = analyze(snapshot(after, 'after'));
    const topId = 'a.ts#property:X.id';
    const nestedId = 'a.ts#property:X.meta.id';
    assert.notEqual(topId, nestedId);
    assert.equal(base.nodes.find((n) => n.id === topId).signature, 'string');
    assert.equal(base.nodes.find((n) => n.id === nestedId).signature, 'string');
    assert.equal(head.nodes.find((n) => n.id === topId).signature, 'string');
    assert.equal(head.nodes.find((n) => n.id === nestedId).signature, 'number');
    assert.notEqual(
        base.nodes.find((n) => n.id === topId).location.line,
        base.nodes.find((n) => n.id === nestedId).location.line,
    );
    const r = review(before, after);
    assert.equal(node(r, 'X.meta.id').apiChanged, true);
    assert.equal(node(r, 'X.id').apiChanged, false);
});
