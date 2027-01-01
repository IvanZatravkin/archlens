#!/usr/bin/env node
'use strict';
/**
 * Compares the Rust analysis with TypeScript on the small inputs of the tests.
 *
 *   node scripts/rust-small-parity.cjs              record the tests' calls, answer them in Rust, compare
 *   node scripts/rust-small-parity.cjs --self-test  break each comparison rule and see it fail
 *   node scripts/rust-small-parity.cjs --approve    also write the answers of a passing run for cargo test
 *
 * Preloaded with ARCHLENS_SMALL_OUT set, it records every outermost `analyze`, `compare` and `buildViews`
 * call with TypeScript's answer, and the sources each u10 test captures. Those sources, and the inputs
 * below that reach the extractors' limits, go through `buildViews` as well.
 *
 * TypeScript decides. Accepted: elapsedMs, key order in fixed-shape objects (counted), and signature
 * text as rust-signature-check.cjs reads it. An error on both sides matches only if REFUSED lists the
 * test it came from and the whole messages are equal.
 */
const fs = require('node:fs');
// a test may replace fs functions to inject a fault; the recorder keeps the real ones
const { existsSync, writeFileSync, renameSync } = fs;
const path = require('node:path');
const Module = require('node:module');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { gzipSync, gunzipSync } = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist') + path.sep;
/** Where `--approve` writes the cases the Rust test replays, a gzipped line per case. */
const APPROVED = path.join(ROOT, 'crates/archlens-replay/small-cases');
const OUT = process.env.ARCHLENS_SMALL_OUT;
const NOTES = process.env.ARCHLENS_SMALL_NOTES;

/** The calls recorded, and how many of each one's parameters are data. */
const SEAMS = {
    'core/analyze': { analyze: 2 },
    'core/diff': { compare: 6 },
    'review/build': { buildViews: 6 },
};

/** Test files (by the line that made the call) whose refusal both programs are meant to give. */
const REFUSED = [
    'tests/compiler.test.cjs:826',
    'regression:blockFunction',
    'regression:conditionalFunction',
    'regression:withStatement',
];

/** Calls Rust cannot be given: the test injects a fault into the JavaScript engine first. */
const INJECTED_FAULT = [55, 61, 116, 1018].map((line) => `tests/compiler.test.cjs:${line}`);

/**
 * The only differences accepted, each by the case that shows it and no wider than the paths given.
 * `rust`: Rust answers better and keeps its answer. `tolerated`: accepted here but not stored as an
 * approved answer, so that a later Rust may match TypeScript. A third member states what Rust has to
 * answer. A key may add the hash of one call's inputs. docs/rust-port.md says what each is. A listed case that no longer differs fails the run.
 */
const COLUMN_OFF_BY_ONE = {
    test: (failure) => {
        const at = /\.location\.(?:start|column): today (\d+), Rust (\d+)$/.exec(failure);
        return at !== null && Math.abs(at[1] - at[2]) === 1;
    },
};
// The two lone-surrogate encodings used by tsrs 7.1.0, paired with their exact input code units.
const LONE_SURROGATE = /\.value: today "(?:\\ud83d", Rust "\uFDD0\uFDE3\uFDED|\\ud83e", Rust "\uFDD0\uFDE3\uFDEE)"$/;
const EXECUTION = /^\$\.execution\./;
const LABELS = /^\$\.review(\.base|\.head)?\.(title|label)\b|^\$\.title\b|^\$\.review\.(base|head): /;

/** Whether each context of Rust's head execution is of the listed kind and file, in order. */
const contexts = (result, ...ends) => {
    const ids = result.execution.head.contexts.map((context) => context.id);
    return ids.length === ends.length && ends.every((end, i) => ids[i].endsWith(end));
};
const STATED = {
    urlInterface: (result) => contexts(result, 'main.ts|browser-main', '|dedicated-worker|w.ts|0'),
    classFieldChannels: ({ execution: { head } }) =>
        head.messages.length === 0 && head.gaps.length === 1 && head.gaps[0].id.startsWith('unmatched:'),
    classFieldWorkers: (result) =>
        contexts(result, 'main.ts|browser-main', '|dedicated-worker|w.ts|0', '|dedicated-worker|w.ts|1'),
    debuggerStatement: ({ decisions }) =>
        [decisions.base, decisions.head].every((side) =>
            Object.values(side.functions).some((f) => f.operations[0]?.label === 'DebuggerStatement · inspect source'),
        ),
    emptyImport: ({ review }) => {
        const nodes = review.nodes.filter((node) => node.kind === 'unresolved');
        const [node] = nodes;
        return (
            nodes.length === 1 &&
            node.id === '@unresolved/unknown/' &&
            node.signature === 'bare module has no captured resolution or declaration' &&
            node.location.endColumn === 11
        );
    },
};

const DIFFERENCES = {
    // the compiler prints the same sentence once for each of its two printers
    'regression:unavailableSignatureCall': ['tolerated', /\.detail: today "(.+) \1", Rust "\1"$/],
    'regression:halfSurrogate': ['tolerated', LONE_SURROGATE],
    'regression:halfSurrogateChanged': ['tolerated', LONE_SURROGATE],
    // only in a file with a syntax error, where the missing node has no text of its own
    'regression:missingCondition': ['tolerated', COLUMN_OFF_BY_ONE],
    'regression:urlInterface': ['rust', EXECUTION, STATED.urlInterface],
    'regression:classFieldChannels': ['rust', EXECUTION, STATED.classFieldChannels],
    'regression:classFieldWorkers': ['rust', EXECUTION, STATED.classFieldWorkers],
    'regression:removedToString': ['rust', /^\$\.review\.findings\b/],
    'regression:addedConstructor': ['rust', /^\$\.review\.findings\b/],
    'regression:debuggerStatement': ['rust', /\.operations\[\d+\]\.label: /, STATED.debuggerStatement],
    'hunt:05-decision-truncate-astral-87': ['rust', /\.operations\[\d+\]\.label: today "(.*)\\ud83d…", Rust "\1…"$/],
    'hunt:07-decision-invalid-stmt-kind': [
        'rust',
        /\.operations\[\d+\]\.label: today "NamespaceExportDeclaration · inspect source", Rust "Statement · inspect source"$/,
    ],
    'regression:emptyImport': ['rust', /^only TypeScript refuses: .*moduleName is empty/, STATED.emptyImport],
    'tests/report.test.cjs:431': ['rust', LABELS],
    'tests/report.test.cjs:433': ['rust', LABELS],
};

/** The key under which a call is listed: its test line, narrowed by the hash of its inputs where need be. */
const listedAs = (origin, hash, list = DIFFERENCES) => [`${origin} ${hash}`, origin].find((key) => key in list);

/** The accepted difference that covers every failure of a case, or nothing. */
function accepted(key, failures, actual, list = DIFFERENCES) {
    const [whose, paths, stated] = list[key] ?? [];
    const covered = whose && failures.every((failure) => paths.test(failure));
    return covered && (!stated || stated(actual.result)) ? whose : undefined;
}

/** Listed cases none of whose calls differed. */
const stale = (hit, list = DIFFERENCES) => Object.keys(list).filter((origin) => !hit.has(origin));

/** What a `buildViews` answer holds that this replay does not assemble, and when. The whole reviews compare them. */
const NOT_PORTED = [
    { key: 'changeFlows', why: 'this replay does not assemble change flows', applies: () => true },
    { key: 'diagrams', why: 'this replay does not resolve diagrams', applies: () => true },
    {
        key: 'decisions',
        why: 'this replay does not canonicalize the decisions of a renamed file',
        applies: (item) => Object.keys(item.args[3] ?? {}).length > 0,
    },
];

const sha = (text) => createHash('sha256').update(text).digest('hex').slice(0, 20);
const untimed = (text) => text.replace(/"elapsedMs":\d+/g, '"elapsedMs":0');

/** Writes one call under the hash of its inputs, so that repeats which differ only in time are kept once. */
function save(folder, seam, args, origin, outcome) {
    const inputs = JSON.stringify(args);
    const file = path.join(folder, `${seam}-${sha(untimed(inputs))}.json`);
    if (existsSync(file)) return;
    const partial = `${file}.${process.pid}.partial`;
    writeFileSync(partial, JSON.stringify({ seam, origin, args: JSON.parse(inputs), expected: outcome }));
    renameSync(partial, file);
}

const origin = () => /tests[/\\][^():]+:\d+/.exec(new Error().stack ?? '')?.[0] ?? `pid ${process.pid}`;

let depth = 0;
function recorded(folder, seam, parameters, fn) {
    return function (...args) {
        if (depth > 0) return fn.apply(this, args);
        const data = args.slice(0, parameters).map((arg) => (typeof arg === 'function' ? undefined : arg));
        // taken before the call, which may change its arguments
        const inputs = JSON.parse(JSON.stringify(data));
        // The shared store hands later calls the same execution object, so a test that edits one answer
        // would change what the next call is recorded to say. `buildViews` takes the store eighth.
        const passed = seam === 'buildViews' && args[7] === undefined ? Object.assign([...args], { 7: false }) : args;
        const from = origin();
        depth++;
        try {
            const result = fn.apply(this, passed);
            save(folder, seam, inputs, from, { result });
            return result;
        } catch (error) {
            save(folder, seam, inputs, from, { error: error.message });
            throw error;
        } finally {
            depth--;
        }
    };
}

function replace(exports, name, wrap) {
    const value = wrap(exports[name]);
    Object.defineProperty(exports, name, { configurable: true, enumerable: true, get: () => value });
}

function preload() {
    const cases = path.join(OUT, 'cases');
    const sources = path.join(OUT, 'sources');
    const test = /(u10-[\w-]+|decision)\.test\.cjs$/.exec(process.argv[1] ?? '')?.[1];
    const load = Module._load;
    const wrapped = new WeakSet();
    Module._load = function (request, parent, isMain) {
        const exports = load.call(this, request, parent, isMain);
        if (wrapped.has(exports)) return exports;
        if (request === 'arch-engine/snapshot' && test && parent?.filename.startsWith(path.join(ROOT, 'tests'))) {
            wrapped.add(exports);
            replace(exports, 'snapshotFromFiles', (fn) => (files, label) => {
                const text = JSON.stringify(files);
                fs.writeFileSync(path.join(sources, `${test}-${sha(text)}.json`), text);
                return fn(files, label);
            });
            return exports;
        }
        if (!request.startsWith('.') && !path.isAbsolute(request)) return exports;
        const file = Module._resolveFilename(request, parent, isMain);
        if (!file.startsWith(DIST)) return exports;
        const seams = SEAMS[file.slice(DIST.length).replace(/\.js$/, '').split(path.sep).join('/')];
        if (!seams) return exports;
        wrapped.add(exports);
        for (const [name, parameters] of Object.entries(seams)) {
            if (typeof exports[name] !== 'function') throw new Error(`Recorder: ${file} has no export ${name}`);
            replace(exports, name, (fn) => recorded(cases, name, parameters, fn));
        }
        return exports;
    };
}

/**
 * Made-up sources that each pass one bound of an extractor. The decision bounds: 240 operations and 120
 * gates a function, evaluator depth 18, 64 object properties. The execution bounds: 96 contexts, 48
 * passes, clone depth 32, expression depth 40, call depth 8. A lowered bound is given by configuration.
 */
function limitInputs() {
    const repeat = (n, line) => Array.from({ length: n }, (_, i) => line(i)).join('\n');
    const nested = (n, leaf) => `${'{a:'.repeat(n)}${leaf}${'}'.repeat(n)}`;
    const main = { entries: [{ file: 'main.ts', kind: 'browser-main', label: 'Main', mode: 'app' }] };
    const worker = "new Worker(new URL('./task.worker.ts',import.meta.url))";
    const task = 'self.onmessage=(e)=>{ self.postMessage(e.data); };';
    return {
        operations: [
            {
                'main.ts': `declare function f(n:number):void;\nexport function many(){\n${repeat(260, (i) => `f(${i});`)}\n}`,
            },
        ],
        gates: [
            {
                'main.ts': `declare function f(n:number):void;\nexport function many(x:number){\n${repeat(130, (i) => `if (x > ${i}) f(${i});`)}\n}`,
            },
        ],
        longSwitch: [
            {
                'main.ts': `export function pick(x:number){ switch (x) {\n${repeat(130, (i) => `case ${i}: return ${i};`)}\n} return -1; }`,
            },
        ],
        expressionDepth: [
            {
                'main.ts': `export function deep(x:number){ if (${'!('.repeat(45)}x${')'.repeat(45)}) return 1; return 0; }`,
            },
        ],
        properties: [
            { 'main.ts': `export function wide(){ if ({${repeat(70, (i) => `p${i}: ${i},`)}}) return 1; return 0; }` },
        ],
        calls: [
            {
                'main.ts': `${repeat(12, (i) => `function f${i}(n:string){ return f${i + 1}(n); }`)}\nfunction f12(n:string){ return n; }\nnew Worker(f0('./task.worker.ts'));`,
                'task.worker.ts': task,
            },
            { execution: main },
        ],
        cloneDepth: [
            { 'main.ts': `const w=${worker};\nw.postMessage(${nested(40, '1')});`, 'task.worker.ts': task },
            { execution: main },
        ],
        contexts: [
            { 'main.ts': `const a=${worker};\nconst b=${worker};\nconst c=${worker};`, 'task.worker.ts': task },
            { execution: { ...main, maxContexts: 2 } },
        ],
        manyContexts: [
            { 'main.ts': repeat(100, (i) => `const w${i}=${worker};`), 'task.worker.ts': task },
            { execution: main },
        ],
        passes: [
            {
                'main.ts': `const w=${worker};\nw.postMessage(1);\nw.onmessage=(e)=>{ w.postMessage(e.data); };`,
                'task.worker.ts': task,
            },
            { execution: { ...main, maxPasses: 1 } },
        ],
    };
}

/**
 * Sources that once made the two extractors answer differently: constructions in parameter defaults and
 * class fields, a property on a function expression, a captured `interface URL`, rooted and slashed worker
 * paths, an instantiation expression, `finally` over two ports, `await using`, and a cut text that starts
 * with a surrogate pair.
 */
function regressionInputs() {
    const config = { execution: { entries: [{ file: 'main.ts', kind: 'browser-main' }] } };
    const main = (text, extra = {}) => [{ 'main.ts': text, ...extra }, config];
    const worker = "new Worker(new URL('./w.ts', import.meta.url))";
    const empty = { 'w.ts': 'export {};' };
    const html = { 'index.html': '<script type="module" src="/main.ts"></script>', 'w.ts': 'onmessage = () => {};' };
    const rooted = (path) => [
        { ...html, 'main.ts': `const w = new Worker(${path}, { type: 'module' });\nw.postMessage(1);` },
        {},
    ];
    const instantiation = 'function handler<T>() {}\n';
    return {
        parameterDefaultChannels: main(
            "function run(c = new MessageChannel()) {\n  const d = new MessageChannel();\n  c.port1.postMessage('x');\n  d.port2.onmessage = () => {};\n}\nrun();",
        ),
        parameterDefaultWorkers: main(`function run(a = ${worker}, b = ${worker}) {}\nrun();`, empty),
        boundFunctionExpression: main('setTimeout(function () { work(); }.bind(null), 0);\nfunction work() {}'),
        urlInterface: main(`export {};\ndeclare global { interface URL { tag?: string } }\n${worker};`, empty),
        classFieldChannels: main(
            "class Hub {\n  a = new MessageChannel();\n  b = new MessageChannel();\n}\nconst h = new Hub();\nh.a.port1.postMessage('x');\nh.b.port2.onmessage = () => {};",
        ),
        classFieldWorkers: main(`class Hub {\n  a = ${worker};\n  b = ${worker};\n}\nnew Hub();`, empty),
        rootedPath: rooted("'/w.ts'"),
        rootedUrl: rooted("new URL('/w.ts', import.meta.url)"),
        trailingSlash: main("new Worker(new URL('./w/', import.meta.url));", empty),
        instantiationReturn: main(`${instantiation}const pick = () => handler<string>;\nsetTimeout(pick(), 0);`),
        instantiationElement: main(`${instantiation}const [first] = [handler<string>];\nsetTimeout(first, 0);`),
        finallyOrder: main(
            'const c = new MessageChannel(), d = new MessageChannel();\nconst other = () => d.port1;\nother();\nfunction run() {\n  const q = Promise.resolve(c.port1);\n  const r = q.finally(other);\n  r.then((p) => { p.close(); });\n}\nrun();',
        ),
        awaitUsingWorkerPath: main("await using u = new URL('./w.ts', import.meta.url);\nnew Worker(u);", empty),
        longEmojiText: main(
            `setTimeout(() => { use('\u{1F600}${'a'.repeat(1300)}'); }, 0);\nfunction use(s: string) {}\n`,
        ),
    };
}

/** A removed or added side: the inputs `compare` answers about two different snapshots. */
const changed = (base, head, config = {}) => [base, config, head];

/** More of the same, for the projection, decision and diff answers. */
function decisionRegressionInputs() {
    const one = (text, file = 'main.ts') => [{ [file]: text }, {}];
    const api = (body) => ({ 'a.ts': body });
    const label = 'export function label() { return ": ...;" as const; }\nexport function main() { label(); }';
    const wide = 'export const \uFF21 = 1; export const \u{1D400} = 1;';
    return {
        astralPackages: one(
            "import { a } from '\uFF21';\nimport { b } from '\u{1D400}';\nexport function f() { a(); b(); }",
        ),
        ambiguousWorkspace: [
            {
                'package.json': '{"workspaces":["packages/*"]}',
                'packages/\uFF21/package.json': '{"name":"p"}',
                'packages/\u{1D400}/package.json': '{"name":"p"}',
                'main.ts': "import 'p';",
            },
            {},
        ],
        forAwaitParameter: one(
            'export async function f(x: number, xs: AsyncIterable<number>) {\n  for await (x of xs) {}\n  if (x > 1) {}\n}',
        ),
        forAwaitPattern: one(
            'export async function f(x: number, y: number, xs: AsyncIterable<any>) {\n  for await ({ x } of xs) {}\n  for await (var y of xs) {}\n  if (x > y) {}\n}',
        ),
        destructuringInstantiation: one(
            'function id<T>(v: T) { return v; }\nexport function f({ g = id<string> }: { g?: (v: string) => string }) {\n  if (g) {}\n}',
        ),
        awaitUsingAlias: one(
            'export async function f(p: { res: AsyncDisposable }) {\n  await using r = p.res;\n  if (r) {}\n}',
        ),
        unavailableSignatureCall: one(label),
        removedToString: changed(api('export function toString() {}'), api('export {};')),
        addedConstructor: changed(
            api('export {};'),
            api('export function constructor() {}\nexport function valueOf() {}'),
        ),
        dotImport: one("import '.foo';"),
        debuggerStatement: one('export function f() { debugger; }'),
        withStatement: one('function f(o) { with (o) {} }', 'main.js'),
        emptyImport: one("import '';"),
        longUnresolvedCall: one(`(globalThis as any)["\u{1F600}${'a'.repeat(200)}"]();\n`),
        astralNames: changed(api(wide), api('export {};')),
        integerExportNames: one('const a = 1; export { a as "b", a as "1" };'),
        binaryBigintKey: one('export function f() { if (g({ 0b10n: 1 })) {} }\nfunction g(o: any) { return o; }'),
        emptyAssignmentTarget: one('export function f() { (= 5); }'),
        missingCondition: one('export function f() { if ( ) {} }'),
        jsdocBlankLine: one('/** @param {{\n *\n * a: number }} o */\nexport function f(o) { if (o.a) {} }', 'main.js'),
        halfSurrogateChanged: changed(
            { 'main.ts': "export function f(s: string) { if (s === '\\ud83d') {} }" },
            { 'main.ts': "export function f(s: string) { if (s === '\\ud83e') {} }" },
        ),
        halfSurrogate: one("export function f(s: string) { if (s === '\\ud83d') {} }"),
        equalCompareIds: one('export const \u00e9 = 1;\nexport const e\u0301 = 2;'),
        questionGlob: [{ 'a\u{1F600}.ts': 'export const a = 1;' }, { tests: ['a?.ts'] }],
    };
}

/** The cases of the engine's `typescript_reading` test, compared here through the whole views. */
function readingRegressionInputs() {
    const cases = require('../crates/archlens-lang-ts/tests/typescript_reading.json');
    return Object.fromEntries(Object.entries(cases).map(([name, { files }]) => [name, [files, {}]]));
}

/**
 * The three causes that recur across files, put wherever a source can put them: a text that starts with a
 * surrogate pair at every limit, so that counting units and counting characters differ, names that UTF-16 units and bytes sort differently, and an instantiation
 * expression in each expression position.
 */
function variationInputs() {
    const long = (n) => `'\u{1F600}${'a'.repeat(n)}'`;
    const texts = [60, 87, 90, 120, 160, 200, 500, 1200].map((n, i) =>
        [
            `export function f${i}(s: string) { if (s === ${long(n)}) { g(${long(n)}); } return ${long(n)}; }`,
            `(globalThis as any)[${long(n)}]();\nsetTimeout(() => g(${long(n)}), 0);`,
        ].join('\n'),
    );
    const names = ['\uFF21', '\u{1D400}', 'a', 'Z', '_a', '\u00e9'];
    const declared = names.map((n) => `export function ${n}() { ${names.map((m) => `${m}();`).join(' ')} }`).join('\n');
    const files = Object.fromEntries(names.map((n) => [`${n}.ts`, declared]));
    const imports = {
        ...files,
        'main.ts': names.map((n, i) => `import { ${n} as n${i} } from './${n}';\nn${i}();`).join('\n'),
    };
    const at = 'h<string>';
    const positions = [
        `g(${at});`,
        `export function r() { return ${at}; }`,
        `export function d(p = ${at}) { if (p) {} }`,
        `export function o({ p = ${at} }: any) { if (p) {} }`,
        `export function q([p = ${at}]: any) { if (p) {} }`,
        `const list = [${at}]; list[0]();`,
        `const bag = { p: ${at} }; bag.p();`,
        `export function c(x: boolean) { if (x ? ${at} : undefined) {} }`,
        `export function w() { let p; p = ${at}; p(); }`,
        `export function i() { if (${at}) {} }`,
        `const pick = () => ${at}; setTimeout(pick(), 0);`,
        `const k = ${at}; setTimeout(k, 0);`,
    ];
    const made = {
        cutTexts: [
            { 'main.ts': `declare function g(v: unknown): void;\n${texts.join('\n')}` },
            { execution: { entries: [{ file: 'main.ts', kind: 'browser-main' }] } },
        ],
        nameOrder: changed(imports, { 'main.ts': imports['main.ts'] }),
        nameOrderReverse: changed({ 'main.ts': imports['main.ts'] }, imports),
    };
    positions.forEach((line, i) => {
        const text = `function h<T>() {}\ndeclare function g(v: unknown): void;\n${line}`;
        made[`instantiation${i}`] = [
            { 'main.ts': text },
            { execution: { entries: [{ file: 'main.ts', kind: 'browser-main' }] } },
        ];
    });
    return made;
}

function step(label, command, argv, env) {
    console.log(`=== ${label}`);
    const result = spawnSync(command, argv, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } });
    if (result.status !== 0) throw new Error(`${label} failed (${result.status ?? result.signal})`);
}

/** The test files that import one of the recorded modules or capture sources of their own. */
const testFiles = () =>
    fs
        .readdirSync(path.join(ROOT, 'tests'))
        .filter((name) => name.endsWith('.test.cjs'))
        .filter((name) =>
            /dist\/(?:review\/|core\/|cli\/)|fixtures\/report|^u10-/.test(
                name.startsWith('u10-') ? name : fs.readFileSync(path.join(ROOT, 'tests', name), 'utf8'),
            ),
        )
        .map((name) => `tests/${name}`);

/** Records the tests' calls; returns the folder of cases and the test files that failed while recorded. */
function record() {
    const folder = path.join(NOTES, 'record');
    fs.rmSync(folder, { recursive: true, force: true });
    for (const name of ['cases', 'sources']) fs.mkdirSync(path.join(folder, name), { recursive: true });
    const env = { ARCHLENS_SMALL_OUT: folder, NODE_OPTIONS: `--require=${__filename}` };
    const failed = [];
    for (const file of testFiles()) {
        const argv = ['--test', '--test-concurrency=1', '--test-reporter=dot', file];
        try {
            step(`record ${file}`, process.execPath, argv, env);
        } catch (error) {
            failed.push(error.message);
        }
    }
    const inputs = fs.readdirSync(path.join(folder, 'sources')).map((name) => ({
        name: `tests/${name.replace(/-[0-9a-f]{20}\.json$/, '.test.cjs')}:sources`,
        files: JSON.parse(fs.readFileSync(path.join(folder, 'sources', name), 'utf8')),
    }));
    const madeUp = {
        limit: limitInputs(),
        regression: { ...regressionInputs(), ...decisionRegressionInputs(), ...readingRegressionInputs() },
        variation: variationInputs(),
        hunt: require('./rust-small-hunt-cases.cjs').huntInputs(),
    };
    for (const [kind, made] of Object.entries(madeUp)) {
        for (const [name, [files, config, head]] of Object.entries(made)) {
            inputs.push({ name: `${kind}:${name}`, files, config, head });
        }
    }
    const { buildViews, snapshotFromText } = require(path.join(DIST, 'review/build.js'));
    for (const { name, files, config, head } of inputs) {
        const snapshot = snapshotFromText(files, 'source');
        const after = head ? snapshotFromText(head, 'changed') : snapshot;
        // an execution test names its entry `main.ts`: without it no context is found
        const configs = [config ?? {}];
        if (!config && files['main.ts']) {
            configs.push({ execution: { entries: [{ file: 'main.ts', kind: 'browser-main', mode: 'app' }] } });
        }
        for (const each of configs) {
            const args = [snapshot, after, each];
            let outcome;
            try {
                outcome = { result: buildViews(...args) };
            } catch (error) {
                outcome = { error: error.message };
            }
            save(path.join(folder, 'cases'), 'buildViews', args, name, outcome);
        }
    }
    return { folder: path.join(folder, 'cases'), failed, sources: inputs.length };
}

function strip(value) {
    if (Array.isArray(value)) return value.map(strip);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.entries(value)
            .filter(([key]) => key !== 'elapsedMs')
            .map(([key, child]) => [key, strip(child)]),
    );
}

const HASHES = new Set(['fingerprint', 'semanticHash']);

/**
 * Node, occurrence and file hashes are of each program's own bytes: what has to agree is which of them
 * are equal, over the whole answer. Each is renamed by where it is first met, walking keys in one order.
 * The review's own fingerprint hashes file contents and settings alone and stays as written. A file that
 * starts with `#!` counts that line in Rust only, so its file node stands apart from the pattern.
 */
function hashPattern(result, shebang) {
    const names = new Map();
    const walk = (value) => {
        if (Array.isArray(value)) return value.map(walk);
        if (!value || typeof value !== 'object') return value;
        const review = Object.hasOwn(value, 'findings');
        const apart = shebang.has(value.path) || (value.kind === 'file' && shebang.has(value.file));
        const renamed = new Map();
        for (const key of Object.keys(value).sort()) {
            const child = value[key];
            if (!HASHES.has(key) || typeof child !== 'string' || (review && key === 'fingerprint')) {
                renamed.set(key, walk(child));
            } else if (apart) renamed.set(key, 'hash of a file with #!');
            else {
                if (!names.has(child)) names.set(child, `hash ${names.size + 1}`);
                renamed.set(key, names.get(child));
            }
        }
        return Object.fromEntries(Object.keys(value).map((key) => [key, renamed.get(key)]));
    };
    return walk(result);
}

/** The snapshots among a call's arguments, base first. */
const snapshots = ({ seam, args }) =>
    seam === 'compare' ? args.slice(2, 4) : args.slice(0, seam === 'analyze' ? 1 : 2);

const byteOrder = (names) => [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

/** The order Rust writes a snapshot's sources in: that of its inventory, then the other files in byte order. */
function capturedOrder(names, inventory = []) {
    const known = new Set(names);
    return [...new Set([...inventory.filter((name) => known.has(name)), ...byteOrder(names)])];
}

/**
 * Rust keeps a snapshot's files sorted, and writes a review's `sources` in the order they were captured in. An
 * input made by hand with `files` in another order has TypeScript's `sources` put in that order; an input
 * already in it is compared as written.
 */
function sourcesInCapturedOrder(item, review) {
    const [base, head] = snapshots(item);
    for (const [side, snapshot] of Object.entries({ base, head })) {
        const sources = review?.sources?.[side];
        const written = Object.keys(snapshot?.files ?? {});
        if (!sources || written.join('\0') === capturedOrder(written, snapshot.inventory).join('\0')) continue;
        const names = capturedOrder(Object.keys(sources), snapshot.inventory);
        review.sources[side] = Object.fromEntries(names.map((name) => [name, sources[name]]));
    }
}

/** Each answer under the path names the review comparison knows its records and maps by. */
function asReview(seam, result) {
    if (seam === 'buildViews') return result;
    if (seam === 'compare') return { review: result };
    const { files, unknowns, ...rest } = result;
    return { review: { ...rest, files: files?.map((after) => ({ after })), unknowns: { base: unknowns } } };
}

/**
 * Compares one case's answers. Returns `{ kind, failures, fieldOrder, signatures, notCompared }`, where
 * `kind` is `compared`, `refused` or `different`.
 */
function judge(item, actual, refused = REFUSED) {
    const none = { failures: [], fieldOrder: [], signatures: 0, notCompared: [] };
    const differs = (message) => ({ ...none, kind: 'different', failures: [message] });
    if (INJECTED_FAULT.includes(item.origin)) {
        return {
            ...none,
            kind: 'skipped',
            notCompared: ['the whole call: a fault is injected into the JavaScript engine'],
        };
    }
    if (actual.failed) return differs(`Rust gave no answer: ${actual.failed}`);
    const { expected } = item;
    if ('error' in expected || 'error' in actual) {
        if (!('error' in expected)) return differs(`only Rust refuses: ${actual.error}`);
        if (!('error' in actual)) return differs(`only TypeScript refuses: ${expected.error}`);
        if (expected.error !== actual.error) return differs(`refusals: today ${expected.error}, Rust ${actual.error}`);
        if (refused.includes(item.origin)) return { ...none, kind: 'refused' };
        return differs(`both refuse, and ${item.origin} is not listed in REFUSED: ${expected.error}`);
    }
    const { compareValues, newTally } = require('./rust-review-compare.cjs');
    const shebang = new Set(
        snapshots(item).flatMap((snapshot) =>
            Object.entries(snapshot?.files ?? {})
                .filter(([, text]) => text.startsWith('#!'))
                .map(([name]) => name),
        ),
    );
    const sides = [strip(expected.result), strip(actual.result)];
    const notCompared = [];
    if (item.seam === 'buildViews') {
        for (const { key, why, applies } of NOT_PORTED) {
            if (!applies(item) || sides.every((side) => side[key] === undefined)) continue;
            notCompared.push(`${key}: ${why}`);
            for (const side of sides) delete side[key];
        }
    }
    // after the parts left out, so that their hashes take no numbers
    const [today, rust] = sides.map((side) => hashPattern(side, shebang));
    if (item.seam !== 'analyze') sourcesInCapturedOrder(item, item.seam === 'compare' ? today : today.review);
    const tally = newTally();
    // the review comparison keeps only the first messages; a case accepted by name is judged on every one
    const failures = [];
    tally.failures = { length: 0, push: (message) => failures.push(message) };
    compareValues(asReview(item.seam, today), asReview(item.seam, rust), 'repository', '$', { tally, delta: 0 });
    const fieldOrder = [...tally.fieldOrder.keys()];
    const counted = [...tally.fieldOrder.values()].reduce((n, entry) => n + entry.count, 0);
    const signatures = [...tally.signatures.values()].reduce((n, entry) => n + entry.count, 0);
    const kind = tally.failed > counted ? 'different' : 'compared';
    return { kind, failures, fieldOrder, signatures, notCompared };
}

/** A difference without its positions and values, so that one cause makes one line. */
const cause = (failure) =>
    failure
        .replace(/\[\d+\]/g, '[]')
        .replace(
            /(\.(?:functions|exports|sources\.(?:base|head)))\.[^:[]*?(?=\.(?:id|name|operations|gates|inputs|outputs|file|location|signature)\b|\[|:)/g,
            '$1.*',
        )
        .replace(/: today (?!\d+ items).*, Rust .*$/s, ': value differs')
        .replace(/(refus\w+|no answer|listed in REFUSED):.*$/s, '$1')
        .replace(/today \d+ items, Rust \d+/, 'list length differs');

function answer(binary, file, out) {
    fs.rmSync(out, { force: true });
    const result = spawnSync(binary, ['small-cases', '--case', file, '--out', out], {
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 1 << 26,
    });
    if (result.status === 0 && fs.existsSync(out)) return JSON.parse(fs.readFileSync(out, 'utf8'));
    const why = (result.stderr || String(result.error)).trim().split('\n').slice(0, 3).join(' | ');
    return { failed: `${result.status ?? result.signal}: ${why.slice(0, 400)}` };
}

/**
 * Writes Rust's approved answers, one file per test file or generator. A case naming this checkout is
 * left out, as it would not replay elsewhere. The answer is copied as written, keeping its key order.
 */
function approve(cases, folder = APPROVED) {
    const groups = new Map();
    let local = 0;
    for (const { file, out } of cases) {
        const { seam, origin, args } = JSON.parse(fs.readFileSync(file, 'utf8'));
        const answered = fs.readFileSync(out, 'utf8');
        const call = JSON.stringify(args);
        if (call.includes(ROOT)) {
            local++;
            continue;
        }
        // a process number differs in every run
        const from = origin.startsWith('pid ') ? 'subprocess' : origin;
        // one file per test file or generator; a test's helper file may sit in a folder of its own
        const group = from
            .replace(/:.*$/, '')
            .replace(/^tests\/|(\.test)?\.cjs$/g, '')
            .replace(/[/\\]/g, '-');
        const line = `{"seam":"${seam}","origin":${JSON.stringify(from)},"args":${untimed(call)},"answer":${answered}}`;
        groups.set(group, [...(groups.get(group) ?? []), line]);
    }
    fs.rmSync(folder, { recursive: true, force: true });
    fs.mkdirSync(folder, { recursive: true });
    for (const [group, lines] of groups) {
        fs.writeFileSync(path.join(folder, `${group}.jsonl.gz`), gzipSync(`${lines.sort().join('\n')}\n`));
    }
    console.log(`approved: ${cases.length - local} cases in ${groups.size} files; ${local} name this checkout`);
}

function main() {
    const target = process.env.CARGO_TARGET_DIR;
    if (!target || path.basename(path.resolve(target)) === '.cargo-target') {
        throw new Error("Set CARGO_TARGET_DIR to this worktree's own build folder.");
    }
    if (!NOTES) {
        throw new Error('Set ARCHLENS_SMALL_NOTES to the output directory for recorded small cases.');
    }
    step('build TypeScript', 'pnpm', ['run', 'build']);
    // `--built` measures the binary already there, while the Rust sources are being edited
    if (!process.argv.includes('--built')) {
        step('cargo build', 'cargo', ['build', '--release', '--offline', '-p', 'archlens-replay']);
    }
    const { folder, failed, sources } = record();
    const binary = path.join(target, 'release', 'archlens-replay');
    const answers = path.join(NOTES, 'answers');
    fs.mkdirSync(answers, { recursive: true });

    const names = fs
        .readdirSync(folder)
        .filter((name) => name.endsWith('.json'))
        .sort();
    const counts = { compared: 0, refused: 0, skipped: 0, different: 0 };
    const byName = { rust: 0, tolerated: 0 };
    const hit = new Set();
    const seams = {};
    const causes = new Map();
    const notCompared = new Map();
    const fieldOrder = new Set();
    let signatures = 0;
    const report = [];
    // answers that are right: not a tolerated one, not a call Rust cannot be given
    const right = [];
    for (const name of names) {
        const file = path.join(folder, name);
        const item = JSON.parse(fs.readFileSync(file, 'utf8'));
        const actual = answer(binary, file, path.join(answers, name));
        const verdict = judge(item, actual);
        counts[verdict.kind]++;
        if (verdict.kind === 'skipped') console.log(`NOT COMPARED: ${item.origin}: ${verdict.notCompared.join('; ')}`);
        seams[item.seam] = (seams[item.seam] ?? 0) + 1;
        signatures += verdict.signatures;
        for (const at of verdict.fieldOrder) fieldOrder.add(at);
        for (const what of verdict.notCompared) notCompared.set(what, (notCompared.get(what) ?? 0) + 1);
        const out = path.join(answers, name);
        if (verdict.kind === 'compared' || verdict.kind === 'refused') right.push({ file, out });
        if (verdict.kind !== 'different') continue;
        const key = listedAs(item.origin, name.slice(name.lastIndexOf('-') + 1, -'.json'.length));
        const whose = accepted(key, verdict.failures, actual);
        if (whose) {
            counts.different--;
            counts.compared++;
            byName[whose]++;
            hit.add(key);
            if (whose === 'rust') right.push({ file, out });
            continue;
        }
        report.push(`${name} ${item.origin}\n${verdict.failures.map((f) => `    ${f}`).join('\n')}`);
        for (const key of new Set(verdict.failures.map(cause))) {
            const entry = causes.get(key) ?? { cases: 0, sample: `${name} (${item.origin})` };
            entry.cases++;
            causes.set(key, entry);
        }
    }
    const list = [...causes].sort((a, b) => b[1].cases - a[1].cases);
    fs.writeFileSync(path.join(NOTES, 'differences.txt'), `${report.join('\n')}\n`);
    fs.writeFileSync(
        path.join(NOTES, 'causes.txt'),
        list.map(([key, { cases, sample }]) => `${cases}\t${key}\t${sample}`).join('\n') + '\n',
    );
    const unused = stale(hit);
    for (const origin of unused) console.log(`LISTED AS DIFFERENT BUT MATCHES: ${origin}`);
    console.log(
        `of the compared, accepted by case name: ${byName.rust} where Rust is right, ` +
            `${byName.tolerated} tolerated and not stored`,
    );
    for (const line of failed) console.log(`TEST FAILED WHILE RECORDED: ${line}`);
    for (const [key, { cases }] of list.slice(0, 40)) console.log(`${cases} cases: ${key.slice(0, 200)}`);
    console.log(`=== ${names.length} calls (${JSON.stringify(seams)}), ${sources} captured sources`);
    for (const [what, n] of notCompared) console.log(`part not compared in ${n} calls: ${what}`);
    console.log(`accepted: ${signatures} signature texts; field order differs at ${fieldOrder.size} paths`);
    for (const at of fieldOrder) console.log(`  field order: ${at}`);
    console.log(
        `compared with real output: ${counts.compared}; refused by both as intended: ${counts.refused}; ` +
            `not compared: ${counts.skipped}; ` +
            `different: ${counts.different} (${list.length} causes, all in ${NOTES}/differences.txt)`,
    );
    process.exitCode = counts.different || unused.length || failed.length || !names.length ? 1 : 0;
    if (process.argv.includes('--approve') && !process.exitCode) approve(right);
}

function selfTest() {
    const item = (result, extra = {}) => ({
        seam: 'compare',
        origin: 'tests/a.test.cjs:1',
        args: [],
        expected: { result },
        ...extra,
    });
    const kind = (today, rust) => judge(item(today), { result: rust }).kind;
    assert.equal(kind({ nodes: [], elapsedMs: 3 }, { nodes: [], elapsedMs: 9 }), 'compared', 'elapsedMs');
    assert.equal(kind({ nodes: [1, 2] }, { nodes: [2, 1] }), 'different', 'list order');
    assert.equal(kind({ nodes: [1] }, { nodes: [1, 2] }), 'different', 'list length');
    assert.equal(kind({ a: 1 }, { a: 1, b: 2 }), 'different', 'added key');
    assert.equal(
        kind(
            { files: [{ after: { exports: { a: '', b: '' } } }] },
            { files: [{ after: { exports: { b: '', a: '' } } }] },
        ),
        'different',
        'name order',
    );
    const turned = judge(item({ x: 1, y: 2 }), { result: { y: 2, x: 1 } });
    assert.deepEqual([turned.kind, turned.fieldOrder.length], ['compared', 1], 'field order is counted');
    const signature = (text) => ({ nodes: [{ signature: text }] });
    assert.equal(kind(signature('f(a: {\n  b: 1,\n}): void'), signature('f(a: { b: 1 }): void')), 'compared', 'layout');
    assert.equal(kind(signature('f(a: A): void'), signature('f(a: B): void')), 'different', 'signature');

    const refusal = item(undefined, { expected: { error: 'no' } });
    const listed = ['tests/a.test.cjs:1'];
    assert.equal(judge(refusal, { error: 'no' }, listed).kind, 'refused');
    assert.equal(judge(refusal, { error: 'no' }, []).kind, 'different', 'unlisted refusal');
    assert.equal(judge(refusal, { error: 'other' }, listed).kind, 'different', 'other message');
    assert.equal(judge(refusal, { result: {} }, listed).kind, 'different', 'one side refuses');
    assert.equal(judge(item({}), { failed: 'gone' }).kind, 'different', 'no answer');

    const injected = judge(item({}, { origin: INJECTED_FAULT[0] }), { result: { a: 1 } });
    assert.deepEqual([injected.kind, injected.notCompared.length], ['skipped', 1], 'injected faults are named');

    const hashed = (...hashes) => ({ nodes: hashes.map((fingerprint) => ({ fingerprint })) });
    assert.equal(kind(hashed('a', 'a', 'b'), hashed('x', 'x', 'y')), 'compared', 'other hash values');
    assert.equal(kind(hashed('a', 'a'), hashed('x', 'y')), 'different', 'equal hashes must stay equal');
    assert.equal(kind(hashed('a', 'b'), hashed('x', 'x')), 'different', 'different hashes must stay different');
    const across = (a, b) => ({ before: { fingerprint: a }, after: { fingerprint: b } });
    assert.equal(kind(across('a', 'a'), across('x', 'y')), 'different', 'base against head');
    assert.equal(kind({ findings: [], fingerprint: 'a' }, { findings: [], fingerprint: 'b' }), 'different', 'review');
    const script = (hashes, text) =>
        judge(
            item(
                { nodes: [{ kind: 'file', file: 'a.ts', fingerprint: hashes }, { fingerprint: 'h' }] },
                { seam: 'analyze', args: [{ files: { 'a.ts': text } }] },
            ),
            { result: { nodes: [{ kind: 'file', file: 'a.ts', fingerprint: 'x' }, { fingerprint: 'y' }] } },
        ).kind;
    assert.equal(script('h', '#!/usr/bin/env node'), 'compared', 'a #! file stands apart');
    assert.equal(script('h', 'export {};'), 'different', 'only a #! file stands apart');

    const flows = (fingerprint) => ({ changeFlows: { fingerprint }, nodes: [{ fingerprint: 'n' }] });
    assert.equal(
        judge(item(flows('a'), { seam: 'buildViews', args: [] }), { result: { nodes: [{ fingerprint: 'm' }] } }).kind,
        'compared',
        'left out',
    );

    const ordered = (names, rust, inventory) => {
        const sources = (list) => ({ sources: { base: Object.fromEntries(list.map((name) => [name, ''])) } });
        const args = [null, null, { files: sources(names).sources.base, inventory }, null];
        return judge(item(sources(names), { args }), { result: sources(rust) }).kind;
    };
    assert.equal(ordered(['b', 'a'], ['a', 'b']), 'compared', 'without an inventory, byte order');
    assert.equal(ordered(['a', 'b'], ['b', 'a']), 'different', 'a byte-ordered input stays strict');
    assert.equal(ordered(['b', 'c', 'a'], ['c', 'a', 'b'], ['c', 'a']), 'compared', 'the inventory, then the others');
    for (const [rust, what] of [
        [['a', 'b', 'c'], 'byte order'],
        [['b', 'c', 'a'], 'the order of the files'],
        [['c', 'a'], 'a file left out'],
    ])
        assert.equal(ordered(['b', 'c', 'a'], rust, ['c', 'a']), 'different', `not the inventory: ${what}`);
    assert.equal(ordered(['a', 'b'], ['b', 'a'], ['b', 'a', 'b']), 'compared', 'a file the inventory names twice');
    assert.equal(ordered(['a', 'b'], ['a', 'b'], ['b', 'a', 'b']), 'different', 'its first place counts');
    assert.equal(ordered(['a', 'b'], ['b'], ['b', 'a', 'b']), 'different', 'no file is lost with it');

    const views = (result, args = []) => item(result, { seam: 'buildViews', args });
    const left = judge(views({ changeFlows: {}, decisions: {} }), { result: { decisions: {} } });
    assert.deepEqual([left.kind, left.notCompared.length], ['compared', 1], 'unported parts are named');
    assert.equal(judge(views({ decisions: { a: 1 } }), { result: { decisions: { a: 2 } } }).kind, 'different');
    const renamed = views({ decisions: {} }, [null, null, null, { 'b.ts': 'a.ts' }]);
    assert.equal(judge(renamed, { result: {} }).kind, 'compared', 'renamed decisions');

    const list = { a: ['rust', /^\$\.x\b/], 'b 12': ['tolerated', /^\$\.x\b/] };
    assert.equal(accepted('a', ['$.x: 1'], {}, list), 'rust');
    assert.equal(accepted('a', ['$.x: 1', '$.y: 2'], {}, list), undefined, 'no wider than the paths given');
    assert.equal(accepted('c', ['$.x: 1'], {}, list), undefined, 'no wider than the case');
    assert.deepEqual([listedAs('b', '12', list), listedAs('b', '34', list)], ['b 12', undefined], 'one call');
    assert.deepEqual(stale(new Set(['a']), list), ['b 12'], 'a listed case that matches is reported');
    const long = judge(item({ x: Array(30).fill(1), y: 1 }), { result: { x: Array(30).fill(2), y: 2 } });
    assert.equal(long.failures.length, 31, 'every failure is kept');
    assert.equal(accepted('a', long.failures, {}, list), undefined, 'the 31st failure is judged');
    const stated = { a: ['rust', /x/, (result) => result === 1] };
    assert.deepEqual(
        [1, 2].map((result) => accepted('a', ['x'], { result }, stated)),
        ['rust', undefined],
        'the stated answer',
    );
    const column = (rust) =>
        accepted('regression:missingCondition', [`$.a.location.start: today 26, Rust ${rust}`], {});
    assert.deepEqual([column(27), column(28)], ['tolerated', undefined], 'one column');
    const surrogate = (today, rust) =>
        accepted('regression:halfSurrogate', [`$.operands[1].value: today "${today}", Rust "${rust}"`], {});
    assert.deepEqual(
        [
            surrogate('\\ud83d', '\uFDD0\uFDE3\uFDED'),
            surrogate('\\ud83e', '\uFDD0\uFDE3\uFDEE'),
            surrogate('\\ud83d', '\uFDD0\uFDE3\uFDEE'),
            surrogate('\\ud83d', '\uFFFD\uFFFD\uFFFD'),
            surrogate('a', '\uFDD0\uFDE3\uFDED'),
        ],
        ['tolerated', 'tolerated', undefined, undefined, undefined],
        'only the exact tsrs lone-surrogate encodings',
    );
    const twice = (rust) =>
        accepted('regression:unavailableSignatureCall', [`$.a.detail: today "No. No.", Rust "${rust}"`], {});
    assert.deepEqual([twice('No.'), twice('Other.')], ['tolerated', undefined], 'only the sentence twice');

    const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'small-parity-'));
    try {
        save(folder, 'analyze', [{ elapsedMs: 1 }], 'a', {});
        save(folder, 'analyze', [{ elapsedMs: 2 }], 'b', {});
        save(folder, 'analyze', [{ elapsedMs: 2, x: 1 }], 'c', {});
        assert.equal(fs.readdirSync(folder).length, 2, 'repeats that differ in time are kept once');
        const seen = recorded(folder, 'compare', 1, (value) => value.push(1));
        seen([]);
        let store;
        recorded(folder, 'buildViews', 0, (...args) => (store = args[7]))();
        assert.equal(store, false, 'recorded without the shared store');
        const throwing = recorded(folder, 'buildViews', 1, () => {
            throw new Error('refused');
        });
        assert.throws(() => throwing(1), /refused/);
        const saved = fs
            .readdirSync(folder)
            .map((name) => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')));
        assert.deepEqual(saved.find((c) => c.seam === 'compare').args, [[]], 'inputs are taken before the call');
        assert.ok(saved.some((c) => c.seam === 'buildViews' && c.expected.error === 'refused'));

        const out = path.join(folder, 'out');
        fs.writeFileSync(out, '{"result":{"b":1,"1":2}}');
        const kept = ['pid 7', ROOT, 'helper'].map((arg, i) => {
            const file = path.join(folder, `case${i}`);
            const origin = arg === 'helper' ? 'tests/fixtures/a.cjs:1' : 'pid 7';
            fs.writeFileSync(file, JSON.stringify({ seam: 'analyze', origin, args: [arg] }));
            return { file, out };
        });
        approve(kept, path.join(folder, 'approved'));
        assert.ok(fs.existsSync(path.join(folder, 'approved', 'fixtures-a.jsonl.gz')), 'a helper in a folder');
        const lines = gunzipSync(fs.readFileSync(path.join(folder, 'approved', 'subprocess.jsonl.gz')));
        assert.equal(
            String(lines),
            '{"seam":"analyze","origin":"subprocess","args":["pid 7"],"answer":{"result":{"b":1,"1":2}}}\n',
            'approved as written, without this checkout',
        );
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
    console.log('PASS: every comparison rule fails when broken');
}

if (require.main === module) {
    if (process.argv.includes('--self-test')) selfTest();
    else main();
} else if (OUT) preload();

module.exports = { judge, cause };
