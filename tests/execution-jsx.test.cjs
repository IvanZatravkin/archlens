const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');

const main = {
    entries: [{ file: 'main.tsx', symbol: 'P', kind: 'browser-main', label: 'main', mode: 'jsx-test' }],
};

function analyze(source, config = {}) {
    const { files = {}, ...executionConfig } = config;
    const snapshot = snapshotFromText({ 'main.tsx': source, ...files }, 'execution-jsx');
    return buildViews(snapshot, snapshot, { execution: { ...main, ...executionConfig } }).execution.head;
}

function procedureId(execution, name, file = 'main.tsx') {
    const procedure = execution.procedures.find((item) => item.file === file && item.name === name);
    assert.ok(procedure, `expected procedure ${file} / ${name}`);
    return procedure.id;
}

function reaches(execution, name, file = 'main.tsx') {
    const id = procedureId(execution, name, file);
    const context = execution.contexts.find((item) => item.label === 'main');
    assert.ok(context, 'expected the configured main context');
    return execution.reachable.some((item) => item.contextId === context.id && item.procedureId === id);
}

for (const component of [
    { declaration: 'function C() { return null; }', label: 'function declaration' },
    { declaration: 'const C = () => null;', label: 'const arrow' },
]) {
    test(`execution JSX: main entry P reaches rendered C (${component.label})`, () => {
        const execution = analyze(`${component.declaration} function P() { return <C />; }`);
        assert.equal(execution.contexts[0].label, 'main');
        const parent = procedureId(execution, 'P');
        const child = procedureId(execution, 'C');
        assert.ok(reaches(execution, 'P'));
        assert.ok(
            execution.reachable.some(
                (item) =>
                    item.contextId === execution.contexts[0].id &&
                    item.procedureId === child &&
                    item.fromProcedure === parent,
            ),
        );
    });
}

test('execution JSX: omitted callback preset leaves useEffect unresolved', () => {
    const execution = analyze(`
        import { useEffect } from 'react';
        function helper() {}
        function P() { useEffect(() => helper(), []); }
    `);

    assert.ok(execution.gaps.some((gap) => gap.code === 'callback-contract-unknown'));
    assert.equal(reaches(execution, 'helper'), false);
});

test('execution JSX: React preset schedules all four imported hook callbacks as configured', () => {
    const execution = analyze(
        `
            import { useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
            function effectWork() {}
            function layoutWork() {}
            function callbackWork() {}
            function memoWork() {}
            function P() {
                useEffect(() => effectWork(), []);
                useLayoutEffect(() => layoutWork(), []);
                useCallback(() => callbackWork(), []);
                useMemo(() => memoWork(), []);
            }
        `,
        { callbackPresets: ['react'] },
    );
    const triggers = [
        'preset react: React useEffect',
        'preset react: React useLayoutEffect',
        'preset react: React useCallback',
        'preset react: React useMemo',
    ];

    for (const helper of ['effectWork', 'layoutWork', 'callbackWork', 'memoWork'])
        assert.ok(reaches(execution, helper), `${helper} should be reachable`);
    for (const trigger of triggers) {
        assert.ok(execution.reachable.some((item) => item.trigger === trigger && item.policy === true));
        assert.ok(
            execution.events.some(
                (item) => item.kind === 'schedule' && item.trigger === `Configured callback contract: ${trigger}`,
            ),
        );
    }
});

test('execution JSX: local useEffect import does not match the React preset', () => {
    const execution = analyze(
        `
            import { useEffect } from './hooks';
            function helper() {}
            function P() { useEffect(() => helper()); }
        `,
        { callbackPresets: ['react'], files: { 'hooks.ts': 'export function useEffect(callback: () => void) {}' } },
    );

    assert.ok(reaches(execution, 'useEffect', 'hooks.ts'));
    assert.equal(reaches(execution, 'helper'), false);
    assert.equal(
        execution.events.some((item) => item.trigger?.startsWith('Configured callback contract: preset react:')),
        false,
    );
});

test('execution JSX: React DOM props invoke handlers but component props stay props', () => {
    const execution = analyze(
        `
            function onSave() {}
            function onChild() {}
            function Child(props: { onClick: () => void }) {}
            function P() {
                return <><button onClick={onSave} /><Child onClick={onChild} /></>;
            }
        `,
        { callbackPresets: ['react'] },
    );

    assert.ok(reaches(execution, 'onSave'));
    assert.ok(reaches(execution, 'Child'));
    assert.equal(reaches(execution, 'onChild'), false);
    assert.ok(
        execution.reachable.some(
            (item) =>
                item.procedureId === procedureId(execution, 'onSave') &&
                item.policy === true &&
                item.trigger === 'preset react: React DOM prop onClick',
        ),
    );
    assert.ok(
        execution.events.some(
            (item) =>
                item.kind === 'schedule' &&
                item.trigger === 'Configured callback contract: preset react: React DOM prop onClick',
        ),
    );
});
