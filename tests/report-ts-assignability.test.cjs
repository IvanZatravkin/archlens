const { test } = require('node:test');
const assert = require('node:assert/strict');

const { checkTsAssignability, createTsReturnReceiptChecker } = require('../dist/report/ts-assignability');
const { buildViews, snapshotFromText } = require('../dist/review/build');

function makeViews(files) {
    const snap = snapshotFromText(files, 'Head');
    return buildViews(snap, snap);
}

test('checkTsAssignability verifies subtype assignability, rejects reversed pairs, and guards any and uncaptured imports', () => {
    const data = makeViews({
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
        'src/types.ts': [
            'export interface SuperPayload {',
            '    id: string;',
            '}',
            'export interface SubPayload extends SuperPayload {',
            '    extra: number;',
            '}',
            'export type UntypedPayload = any;',
            '',
        ].join('\n'),
        'src/uncaptured.ts': [
            "import type { MissingDep } from 'uncaptured-pkg';",
            'export interface WithMissingDep {',
            '    id: string;',
            '    ext: MissingDep;',
            '}',
            'export interface ExpectsStrictExt {',
            '    id: string;',
            '    ext: number;',
            '}',
            '',
        ].join('\n'),
        'src/import-noise.ts': [
            "import type { ComponentType } from 'react';",
            "import { observer } from 'mobx-react-lite';",
            'export type PlainSource = { x: number };',
            'export type PlainTarget = { x: number; y?: number };',
            'export type PoisonedSource = { value: ComponentType };',
            'export type StrictTarget = { value: number };',
            'export type PrimitiveSource = {',
            '    n: number; s: string; b: boolean; bi: bigint; sym: symbol;',
            '    u: undefined; nu: null; v: void; nev: never;',
            '    o: Object; boxedNumber: Number; boxedString: String;',
            '};',
            'export type PrimitiveTarget = {',
            '    n: number; s: string; b: boolean; bi: bigint; sym: symbol;',
            '    u: undefined; nu: null; v: void; nev: never;',
            '    o: Object; boxedNumber: Number; boxedString: String;',
            '};',
            'export type PoisonedPromise = Promise<ComponentType>;',
            'export type StrictPromise = Promise<number>;',
            'export type PoisonedCallback = { value: (arg: number) => ComponentType };',
            'export type StrictCallback = { value: (arg: number) => number };',
            '',
        ].join('\n'),
    });

    const superTarget = { file: 'src/types.ts', line: 1, endLine: 3, name: 'SuperPayload' };
    const subTarget = { file: 'src/types.ts', line: 4, endLine: 6, name: 'SubPayload' };
    const anyTarget = { file: 'src/types.ts', line: 7, endLine: 7, name: 'UntypedPayload' };
    const missingDepTarget = { file: 'src/uncaptured.ts', line: 2, endLine: 5, name: 'WithMissingDep' };
    const strictExtTarget = { file: 'src/uncaptured.ts', line: 6, endLine: 9, name: 'ExpectsStrictExt' };
    const plainSource = { file: 'src/import-noise.ts', line: 3, endLine: 3, name: 'PlainSource' };
    const plainTarget = { file: 'src/import-noise.ts', line: 4, endLine: 4, name: 'PlainTarget' };
    const poisonedSource = { file: 'src/import-noise.ts', line: 5, endLine: 5, name: 'PoisonedSource' };
    const strictTarget = { file: 'src/import-noise.ts', line: 6, endLine: 6, name: 'StrictTarget' };
    const primitiveSource = { file: 'src/import-noise.ts', line: 7, endLine: 11, name: 'PrimitiveSource' };
    const primitiveTarget = { file: 'src/import-noise.ts', line: 12, endLine: 16, name: 'PrimitiveTarget' };
    const poisonedPromise = { file: 'src/import-noise.ts', line: 17, endLine: 17, name: 'PoisonedPromise' };
    const strictPromise = { file: 'src/import-noise.ts', line: 18, endLine: 18, name: 'StrictPromise' };
    const poisonedCallback = { file: 'src/import-noise.ts', line: 19, endLine: 19, name: 'PoisonedCallback' };
    const strictCallback = { file: 'src/import-noise.ts', line: 20, endLine: 20, name: 'StrictCallback' };

    const outcomes = checkTsAssignability(data, 'head', [
        { key: 'sub-to-super', source: subTarget, target: superTarget },
        { key: 'super-to-sub', source: superTarget, target: subTarget },
        { key: 'any-to-super', source: anyTarget, target: superTarget },
        { key: 'uncaptured-import', source: missingDepTarget, target: strictExtTarget },
        { key: 'plain-with-unresolved-imports', source: plainSource, target: plainTarget },
        { key: 'poisoned-import-property', source: poisonedSource, target: strictTarget },
        { key: 'primitives-and-built-ins-with-unresolved-imports', source: primitiveSource, target: primitiveTarget },
        { key: 'poisoned-type-argument', source: poisonedPromise, target: strictPromise },
        { key: 'poisoned-function-signature', source: poisonedCallback, target: strictCallback },
    ]);

    const byKey = new Map(outcomes.map((outcome) => [outcome.key, outcome]));

    const subToSuper = byKey.get('sub-to-super');
    assert.deepEqual(subToSuper, {
        key: 'sub-to-super',
        status: 'assignable',
        sourceType: 'SubPayload',
        targetType: 'SuperPayload',
        identical: false,
    });

    const superToSub = byKey.get('super-to-sub');
    assert.deepEqual(superToSub, {
        key: 'super-to-sub',
        status: 'not-assignable',
        sourceType: 'SuperPayload',
        targetType: 'SubPayload',
        identical: false,
    });

    const anyToSuper = byKey.get('any-to-super');
    assert.equal(anyToSuper.status, 'not-checked');
    assert.equal(anyToSuper.reason, 'unresolved-type');
    assert.match(anyToSuper.detail, /UntypedPayload/);

    const uncaptured = byKey.get('uncaptured-import');
    assert.equal(uncaptured.status, 'not-checked');
    assert.equal(uncaptured.reason, 'unresolved-import');
    assert.match(uncaptured.detail, /uncaptured-pkg/);

    assert.deepEqual(byKey.get('plain-with-unresolved-imports'), {
        key: 'plain-with-unresolved-imports',
        status: 'assignable',
        sourceType: 'PlainSource',
        targetType: 'PlainTarget',
        identical: false,
    });

    const poisoned = byKey.get('poisoned-import-property');
    assert.equal(poisoned.status, 'not-checked');
    assert.equal(poisoned.reason, 'unresolved-import');
    assert.match(poisoned.detail, /react/);

    assert.deepEqual(byKey.get('primitives-and-built-ins-with-unresolved-imports'), {
        key: 'primitives-and-built-ins-with-unresolved-imports',
        status: 'assignable',
        sourceType: 'PrimitiveSource',
        targetType: 'PrimitiveTarget',
        identical: false,
    });

    for (const key of ['poisoned-type-argument', 'poisoned-function-signature']) {
        const outcome = byKey.get(key);
        assert.equal(outcome.status, 'not-checked');
        assert.equal(outcome.reason, 'unresolved-import');
        assert.match(outcome.detail, /react/);
    }

    const missingConfig = checkTsAssignability(
        data,
        'head',
        [{ key: 'no-cfg', source: subTarget, target: superTarget }],
        { tsconfig: 'missing.tsconfig.json' },
    );
    assert.equal(missingConfig.length, 1);
    assert.equal(missingConfig[0].status, 'not-checked');
    assert.equal(missingConfig[0].reason, 'no-tsconfig');
});

test('createTsReturnReceiptChecker ignores unrelated imports but keeps imported any returns unchecked', () => {
    const data = makeViews({
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
        'src/import-noise.ts': [
            "import type { ComponentType } from 'react';",
            "import { observer } from 'mobx-react-lite';",
            'export function getPlain(): { x: number } { return { x: 1 }; }',
            'export type PoisonedResult = { value: ComponentType };',
            'declare const component: ComponentType;',
            'export function getPoisoned(): PoisonedResult { return { value: component }; }',
            'const p = getPlain();',
            'const q = getPoisoned();',
        ].join('\n'),
    });
    const checkReturns = createTsReturnReceiptChecker(data, 'head');
    const outcomes = checkReturns([
        { file: 'src/import-noise.ts', line: 7, column: 11 },
        { file: 'src/import-noise.ts', line: 8, column: 11 },
    ]);

    assert.equal(outcomes[0].status, 'received');
    assert.equal(outcomes[1].status, 'not-checked');
    assert.equal(outcomes[1].reason, 'unresolved-import');
    assert.match(outcomes[1].detail, /react/);
});

test('an unresolved inherited base keeps port and return-receipt proofs unchecked', () => {
    const data = makeViews({
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
        'src/base.ts': [
            "import type { Missing } from 'uncaptured-pkg';",
            'export interface Target extends Missing { id: string }',
        ].join('\n'),
        'src/use.ts': [
            "import type { Target } from './base';",
            'export interface Source { id: string }',
            'export interface Derived extends Target {}',
            'declare function make(): Target;',
            'const made = make();',
        ].join('\n'),
    });
    const source = { file: 'src/use.ts', line: 2, endLine: 2, name: 'Source' };

    // `Derived` reaches the missing base only through another file.
    const outcomes = checkTsAssignability(data, 'head', [
        { key: 'direct', source, target: { file: 'src/base.ts', line: 2, endLine: 2, name: 'Target' } },
        { key: 'inherited', source, target: { file: 'src/use.ts', line: 3, endLine: 3, name: 'Derived' } },
    ]);
    const receipt = createTsReturnReceiptChecker(data, 'head')([{ file: 'src/use.ts', line: 5, column: 14 }])[0];

    for (const outcome of [...outcomes, receipt]) {
        assert.equal(outcome.status, 'not-checked', outcome.key);
        assert.equal(outcome.reason, 'unresolved-import', outcome.key);
        assert.match(outcome.detail, /uncaptured-pkg/);
    }
});

test('an unresolved import reached through a nested property or keyof keeps port and return-receipt proofs unchecked', () => {
    const data = makeViews({
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
        'src/base.ts': [
            "import type { Missing } from './unavailable';",
            'export interface Target extends Missing { id: string }',
        ].join('\n'),
        'src/ports.ts': [
            "import type { Target } from './base';",
            'export interface Source { value: { id: string } }',
            'export interface Sink { value: Target }',
            'declare function make(): Sink;',
            'const made = make();',
        ].join('\n'),
        'src/direct.ts': [
            "import type { Missing } from './unavailable';",
            'export interface KeySource { value: string }',
            'export interface KeySink { value: keyof Missing }',
            'export type KeyOf = keyof Missing;',
            'declare function makeKey(): KeySink;',
            'const madeKey = makeKey();',
        ].join('\n'),
    });
    const outcomes = checkTsAssignability(data, 'head', [
        {
            key: 'nested-inherited',
            source: { file: 'src/ports.ts', line: 2, endLine: 2, name: 'Source' },
            target: { file: 'src/ports.ts', line: 3, endLine: 3, name: 'Sink' },
        },
        {
            key: 'keyof-property',
            source: { file: 'src/direct.ts', line: 2, endLine: 2, name: 'KeySource' },
            target: { file: 'src/direct.ts', line: 3, endLine: 3, name: 'KeySink' },
        },
        {
            key: 'keyof-alias',
            source: { file: 'src/direct.ts', line: 2, endLine: 2, name: 'KeySource' },
            target: { file: 'src/direct.ts', line: 4, endLine: 4, name: 'KeyOf' },
        },
    ]);
    const receipts = createTsReturnReceiptChecker(
        data,
        'head',
    )([
        { file: 'src/ports.ts', line: 5, column: 14 },
        { file: 'src/direct.ts', line: 6, column: 17 },
    ]);

    assert.equal(outcomes.length, 3);
    for (const outcome of [...outcomes, ...receipts]) {
        assert.equal(outcome.status, 'not-checked', outcome.key);
        assert.equal(outcome.reason, 'unresolved-import', outcome.key);
        assert.match(outcome.detail, /\.\/unavailable/);
    }
});

test('reduced keyof inline imports block only the affected directional checks and receipts', () => {
    const file = 'src/inline.ts';
    const data = makeViews({
        'tsconfig.json': '{}',
        'src/available.ts': 'export interface Available { id: string }',
        [file]: [
            "import type { Noise } from './unrelated';",
            "export type Key = 'id';",
            "export type Broken = keyof import('./unavailable').Missing;",
            "export type Valid = keyof import('./available').Available;",
            "declare function bad(): keyof import('./unavailable').Missing;",
            "declare function good(): keyof import('./available').Available;",
            'const x = bad();',
            'const y = good();',
        ].join('\n'),
    });
    const at = (name, line) => ({ file, line, endLine: line, name });
    const key = at('Key', 2);
    const broken = at('Broken', 3);
    const [forward, reverse, valid] = checkTsAssignability(data, 'head', [
        { key: 'forward', source: key, target: broken },
        { key: 'reverse', source: broken, target: key },
        { key: 'valid', source: key, target: at('Valid', 4) },
    ]);
    const [bad, good] = createTsReturnReceiptChecker(
        data,
        'head',
    )([
        { file, line: 7, column: 11 },
        { file, line: 8, column: 11 },
    ]);
    for (const outcome of [forward, reverse, bad]) {
        assert.equal(outcome.status, 'not-checked', outcome.key);
        assert.equal(outcome.reason, 'unresolved-import', outcome.key);
        assert.match(outcome.detail, /\.\/unavailable/);
        assert.doesNotMatch(outcome.detail, /unrelated/);
    }
    assert.equal(valid.status, 'assignable');
    assert.equal(good.status, 'received');
});
