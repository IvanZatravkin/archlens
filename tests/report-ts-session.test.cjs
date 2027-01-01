const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { createMemoryStoreCache, readLimits, yamlFactsKey } = require('arch-engine/engine');
const { withReportEngines } = require('../dist/report/engine-anchor');
const {
    checkScopedPairs,
    checkTsAssignability,
    createTsReturnReceiptChecker,
    scopedReturnChecker,
} = require('../dist/report/ts-assignability');
const { compilerLaunch, withCompilerOnly } = require('./fixtures/compiler-process.cjs');

function views(head, base = head) {
    const meta = (files) => ({ label: 'fixture', inventory: Object.keys(files), scope: 'fixture' });
    return { review: { base: meta(base), head: meta(head), nodes: [], sources: { base, head } } };
}

const files = {
    'tsconfig.json': '{}',
    'types.ts': 'export type From = string | null; export type To = string;',
    'a.ts': 'export function one(): number { return 1; }\nconst x = one();',
    'b.ts': "import { one } from './a';\nconst y = one();",
    'data.yaml': 'key: value\n',
};
const target = (name, file = 'types.ts') => ({ file, line: 1, endLine: 1, name });
const pair = { key: 'direction', source: target('From'), target: target('To') };
const doc = { types: { From: { kind: 'ts' } } };
const call = (file) => ({ file, line: 2, column: 11 });

function countLaunches(expected, run, broken = false) {
    const original = cp.spawn;
    let attempts = 0;
    try {
        cp.spawn = (...args) => {
            attempts++;
            assert.deepEqual(args, compilerLaunch(args[1]?.[6]));
            if (broken) throw new Error('Missing compiler binary');
            return original(...args);
        };
        syncBuiltinESMExports();
        const value = run();
        assert.equal(attempts, expected);
        return value;
    } finally {
        cp.spawn = original;
        syncBuiltinESMExports();
    }
}

test('one compiler for shared sides, graph, pair and successive return files, including after a graph hit', () => {
    const cache = createMemoryStoreCache();
    const run = (live) =>
        withReportEngines(doc, views(files), { cache }, ({ engineFor, queryFor }) => {
            const engine = engineFor('head');
            assert.equal(engineFor('base'), engine);
            assert.equal(engine.query().declarations({ name: 'one' }).one().name, 'one');
            if (!live) return;
            const query = queryFor('head');
            assert.equal(query().session, queryFor('base')().session);
            const [direction] = checkScopedPairs(query, [pair]);
            assert.equal(direction.status, 'not-assignable');
            const returns = scopedReturnChecker(query);
            const answers = ['a.ts', 'b.ts'].map((file) => returns([call(file)])[0]);
            for (const answer of answers) assert.deepEqual(answer, { status: 'received', returnType: 'number' });
            return [direction, ...answers];
        });
    const cold = withCompilerOnly(() => run(true));
    countLaunches(0, () => run(false));
    assert.deepEqual(
        withCompilerOnly(() => run(true)),
        cold,
    );
});

test('disabled and TS-free graph work and empty batches never start the compiler', () => {
    const data = views(files);
    countLaunches(0, () => {
        for (const [report, options] of [
            [{}, undefined],
            [doc, { includeTypeScript: false }],
        ]) {
            withReportEngines(report, data, options, ({ engineFor, queryFor }) => {
                assert.equal(engineFor('head').facts(yamlFactsKey)[0].file, 'data.yaml');
                assert.equal(queryFor('head')().reason, 'compiler-unavailable');
            });
        }
        assert.deepEqual(checkTsAssignability(data, 'head', []), []);
        assert.deepEqual(createTsReturnReceiptChecker(data, 'head')([]), []);
    });
});

test('different inputs use separate sessions, and a thrown report callback closes both', () => {
    const base = { ...files, 'tsconfig.json': '{"compilerOptions":{"strict":false}}' };
    const saved = [];
    countLaunches(2, () =>
        assert.throws(
            () =>
                withReportEngines(doc, views(files, base), {}, ({ queryFor }) => {
                    for (const side of ['base', 'head']) {
                        const query = queryFor(side);
                        saved.push(query().session);
                        assert.equal(
                            checkScopedPairs(query, [pair])[0].status,
                            side === 'base' ? 'assignable' : 'not-assignable',
                        );
                    }
                    throw new Error('report interrupted');
                }),
            /report interrupted/,
        ),
    );
    assert.notEqual(saved[0], saved[1]);
    for (const session of saved) assert.throws(() => session.sourceFor('types.ts'), /closed/);
});

test('a missing compiler or invalid config leaves YAML intact and no cached TS success or retry', () => {
    const cache = createMemoryStoreCache();
    const failure = (input, pattern) =>
        withReportEngines(doc, views(input), { cache }, ({ engineFor, queryFor }) => {
            const engine = engineFor('head');
            assert.equal(engine.facts(yamlFactsKey)[0].file, 'data.yaml');
            const [limit] = readLimits(engine, 'typescript');
            assert.equal(limit.kind, 'parse-error');
            assert.match(limit.detail, pattern);
            const query = queryFor('head');
            for (const answer of [checkScopedPairs(query, [pair])[0], scopedReturnChecker(query)([call('a.ts')])[0]]) {
                assert.equal(answer.reason, 'compiler-unavailable');
                assert.match(answer.detail, pattern);
            }
        });
    countLaunches(1, () => failure(files, /Missing compiler binary/), true);
    withCompilerOnly(() =>
        failure({ ...files, 'tsconfig.json': '{"compilerOptions": {' }, /Invalid TypeScript config/),
    );
    withCompilerOnly(() =>
        withReportEngines(doc, views(files), { cache }, ({ engineFor, queryFor }) => {
            assert.equal(engineFor('head').query().declarations({ name: 'one' }).one().name, 'one');
            assert.equal(checkScopedPairs(queryFor('head'), [pair])[0].status, 'not-assignable');
        }),
    );
});

test('nullable direction follows the review default and explicit config, with strictNullChecks taking precedence', () => {
    for (const [compilerOptions, nullable] of [
        [{}, false],
        [{ strict: true }, false],
        [{ strict: false }, true],
        [{ strictNullChecks: true }, false],
        [{ strictNullChecks: false }, true],
        [{ strict: true, strictNullChecks: false }, true],
        [{ strict: false, strictNullChecks: true }, false],
    ]) {
        const data = views({ ...files, 'custom.json': JSON.stringify({ compilerOptions }) });
        const [forward, reverse] = checkTsAssignability(
            data,
            'head',
            [pair, { key: 'reverse', source: pair.target, target: pair.source }],
            { tsconfig: 'custom.json' },
        );
        assert.equal(forward.status, nullable ? 'assignable' : 'not-assignable', JSON.stringify(compilerOptions));
        assert.equal(reverse.status, 'assignable');
    }
});

test('type walk follows overloaded re-exports, merged and cyclic types, and refuses missing evidence', () => {
    const data = views({
        ...files,
        'types.ts': [
            'export interface Link { next?: Link }',
            'export interface Link { id: string }',
            'export function read(x: string): string;',
            'export function read(x: number): number;',
            'export function read(x: string | number) { return x; }',
            'export type Reader = (x: number) => number;',
            'export type Id = { id: string };',
        ].join('\n'),
        'public.ts': "export { read as take, Link as Chain } from './types';",
        'broken.ts': [
            "import type { Missing } from 'lost-package';",
            'export type Dict = { [key: string]: Missing };',
            'export type Factory = { new (): Missing };',
            'export type Deep = { a: { b: { c: { d: { e: { f: number } } } } } };',
            'declare global { interface Date { extra: Missing } }',
            'export type Mixed = Date;',
        ].join('\n'),
    });
    const checks = [
        { key: 'overloads', source: target('take', 'public.ts'), target: target('Reader') },
        { key: 'merged', source: target('Chain', 'public.ts'), target: target('Id') },
        ...['Dict', 'Factory', 'Deep', 'Mixed'].map((key) => ({
            key,
            source: target(key, 'broken.ts'),
            target: target('Id'),
        })),
    ];
    withReportEngines(doc, data, {}, ({ queryFor }) => {
        const query = queryFor('head');
        const answers = checkScopedPairs(query, checks);
        assert.deepEqual(
            answers.map((item) => item.key),
            checks.map((item) => item.key),
        );
        for (const answer of answers.slice(0, 2)) assert.equal(answer.status, 'assignable', answer.key);
        for (const answer of answers.slice(2)) {
            assert.equal(answer.reason, 'unresolved-import', answer.key);
            assert.match(answer.detail, /lost-package/);
        }
        const { session } = query();
        const partial = {
            ...session,
            symbolDeclarations(symbols) {
                return session.symbolDeclarations(symbols).map((group) => [...group, undefined]);
            },
        };
        const [answer] = checkScopedPairs(
            () => ({ session: partial }),
            [{ key: 'partial', source: target('Link'), target: { ...target('Id'), line: 7, endLine: 7 } }],
        );
        assert.equal(answer.reason, 'unresolved-type');
    });
});

test('native call spans keep UTF-16 columns, CR/LF and Unicode line breaks, disambiguating equal starts by end', () => {
    const prefix = '/*😀*/ const x = ';
    const code =
        'declare function f(): number;\r\n' +
        prefix +
        'f();\rf();\u2028f();\u2029f();\n' +
        'declare function chain(): () => number;\nconst c = chain()();';
    const invoke = createTsReturnReceiptChecker(views({ ...files, 'spans.ts': code }), 'head');
    const calls = [2, 3, 4, 5, 7].map((line) => ({
        file: 'spans.ts',
        line,
        column: line === 2 ? prefix.length + 1 : line === 7 ? 11 : 1,
    }));
    const answers = invoke([...calls, ...[20, 21].map((endColumn) => ({ ...calls[4], endLine: 7, endColumn }))]);
    assert.deepEqual(
        answers.map((item) => item.reason ?? item.status),
        ['received', 'not-received', 'not-received', 'not-received', 'ambiguous-call', 'received', 'call-not-found'],
    );
    assert.equal(answers[5].returnType, 'number');
    assert.equal(invoke([calls[0]])[0].status, 'received');
});

test('return evidence follows nested await and forwarding, keeping void, never, ignored and any distinct', () => {
    const expressions = [
        ['const a = await await ', 'num()', 'received'],
        ['const b = await (', 'loose() as Promise<number>)', 'unresolved-type'],
        ['const c = (await ', 'empty()) as unknown as number', 'void-return'],
        ['const d = ', 'stopNow()', 'void-return'],
        ['void ', 'num()', 'not-received'],
        ['const e = (', 'num(), 1)', 'not-received'],
        ['const h = (0, ', 'num())', 'received'],
        ['true && ', 'num()', 'not-received'],
        ['const i = true ? ', 'num() : 0', 'received'],
        ['const j = ', 'new Box()', 'received'],
        ['function parameter(value = ', 'num()) {}', 'received'],
    ];
    const code = [
        'export {}; declare function num(): Promise<number>; declare function loose(): Promise<any>;',
        'declare function empty(): Promise<void>; declare function stopNow(): never; class Box { constructor() {} }',
        ...expressions.map(([prefix, callText]) => prefix + callText + ';'),
    ].join('\n');
    const check = createTsReturnReceiptChecker(views({ ...files, 'receipt.ts': code }), 'head');
    const answers = check(
        expressions.map(([prefix, callText], i) => ({
            file: 'receipt.ts',
            line: i + 3,
            column: prefix.length + 1,
            kind: callText.startsWith('new ') ? 'constructs' : 'calls',
        })),
    );
    assert.deepEqual(
        answers.map((item) => item.reason ?? item.status),
        expressions.map((row) => row[2]),
    );
    assert.equal(answers[0].returnType, 'number');
    assert.equal(answers[3].returnType, 'never');
});
