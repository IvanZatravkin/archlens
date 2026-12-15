const { test } = require('node:test');
const assert = require('node:assert/strict');

const { checkTsAssignability } = require('../dist/report/ts-assignability');
const { buildViews, snapshotFromText } = require('../dist/review/build');

function makeViews(files) {
    const snap = snapshotFromText(files, 'Head');
    return buildViews(snap, snap);
}

test('checkTsAssignability verifies subtype assignability, rejects reversed pairs, and guards any and uncaptured imports', () => {
    const data = makeViews({
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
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
    });

    const superTarget = { file: 'src/types.ts', line: 1, endLine: 3, name: 'SuperPayload' };
    const subTarget = { file: 'src/types.ts', line: 4, endLine: 6, name: 'SubPayload' };
    const anyTarget = { file: 'src/types.ts', line: 7, endLine: 7, name: 'UntypedPayload' };
    const missingDepTarget = { file: 'src/uncaptured.ts', line: 2, endLine: 5, name: 'WithMissingDep' };
    const strictExtTarget = { file: 'src/uncaptured.ts', line: 6, endLine: 9, name: 'ExpectsStrictExt' };

    const outcomes = checkTsAssignability(data, 'head', [
        { key: 'sub-to-super', source: subTarget, target: superTarget },
        { key: 'super-to-sub', source: superTarget, target: subTarget },
        { key: 'any-to-super', source: anyTarget, target: superTarget },
        { key: 'uncaptured-import', source: missingDepTarget, target: strictExtTarget },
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
