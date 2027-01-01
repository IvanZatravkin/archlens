'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { openEngine, typescript } = require('arch-engine/engine');
const { defineFactKey } = require('arch-engine/querying');
const { snapshotFromFiles } = require('arch-engine/snapshot');
const { addContext, invoke } = require('../dist/execution/propagation');
const { bindPattern, ValueState } = require('../dist/execution/value-state');
const { walkStatement } = require('../dist/execution/walk-statements');

const location = { file: 'fixture.ts', line: 1, column: 1, endLine: 1, endColumn: 1, start: 0, end: 0 };

function suppliedCompiler(ast) {
    const calls = new Map();
    const compiler = new Proxy(ast, {
        get(target, property) {
            const value = Reflect.get(target, property, target);
            if (typeof value === 'function' && String(property).startsWith('is')) {
                return (...args) => {
                    calls.set(property, (calls.get(property) ?? 0) + 1);
                    return value(...args);
                };
            }
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    return { compiler, calls: (method) => calls.get(method) ?? 0 };
}

function withSource(code, run) {
    const key = defineFactKey('test-u10-execution-propagation');
    const capture = snapshotFromFiles(
        {
            'fixture.ts': code,
            'tsconfig.json': JSON.stringify({
                compilerOptions: { target: 'ESNext', allowJs: true },
                files: ['fixture.ts'],
            }),
        },
        'u10-execution-propagation',
    );
    let ran = false;
    openEngine(capture, {
        providers: [
            typescript({
                mode: 'review',
                tsconfig: 'tsconfig.json',
                extensions: [
                    {
                        key,
                        collect(context) {
                            const source = context.typescript.sourceFor('fixture.ts');
                            assert.ok(source);
                            const supplied = suppliedCompiler(context.typescript.session.ast);
                            run(source, supplied, context.typescript.session.ast);
                            ran = true;
                            return [];
                        },
                    },
                ],
            }),
        ],
        cache: false,
    });
    assert.equal(ran, true);
}

test('value state only reports new values and fields as growth', () => {
    let growth = 0;
    const state = new ValueState(() => growth++);
    const value = state.value('object:1', 'object');

    state.field(value, 'x', ['value:1']);
    state.field(value, 'x', ['value:1']);

    assert.deepEqual([...state.property(new Set([value.id]), 'x')], ['value:1']);
    assert.equal(growth, 2);
});

test('bindPattern destructures object and array bindings from value fields', () => {
    withSource('function target({ a: renamed, b }, [first]) {}', (source, supplied) => {
        const fn = source.statements[0];
        const values = new ValueState(() => {});
        const obj = values.value('object:in', 'object');
        values.field(obj, 'a', ['v:a']);
        values.field(obj, 'b', ['v:b']);
        const arr = values.value('array:in', 'object');
        values.field(arr, '0', ['v:0']);

        const keyFor = (node, context) => `${context}|${node.text}`;
        bindPattern(
            fn.parameters[0].name,
            values.one(obj),
            { context: 'entry', procedure: 'target' },
            values,
            keyFor,
            supplied.compiler,
        );
        bindPattern(
            fn.parameters[1].name,
            values.one(arr),
            { context: 'entry', procedure: 'target' },
            values,
            keyFor,
            supplied.compiler,
        );

        assert.deepEqual([...values.environment.get('entry|renamed')], ['v:a']);
        assert.deepEqual([...values.environment.get('entry|b')], ['v:b']);
        assert.deepEqual([...values.environment.get('entry|first')], ['v:0']);
        assert.ok(supplied.calls('isObjectBindingPattern') > 0);
    });
});

test('addContext enforces maxContexts and emits context-limit gap', () => {
    const gaps = [];
    let growth = 0;
    const state = {
        contexts: new Map(),
        procedures: new Map(),
        invokes: new Map(),
        reaches: new Map(),
        values: new ValueState(() => growth++),
        defaults: new Set(),
        maxContexts: 1,
        compiler: {},
        key: (...parts) => parts.join('|'),
        location: () => location,
        addGap: (code, detail) => gaps.push({ code, detail }),
        onGrowth: () => growth++,
    };
    const ctx1 = {
        id: 'c1',
        label: 'c1',
        kind: 'browser-main',
        mode: 'm',
        entryFile: 'a.ts',
        entrySource: 'configuration',
        family: false,
    };
    const ctx2 = { ...ctx1, id: 'c2', label: 'c2' };

    assert.equal(addContext(state, ctx1), true);
    assert.equal(addContext(state, ctx1), true);
    assert.equal(addContext(state, ctx2), false);
    assert.equal(state.contexts.size, 1);
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0].code, 'context-limit');
});

test('invoke records reach, receiver, defaults, arrow lexical this, and constructor parameter properties', () => {
    withSource(
        'class Box { constructor(public item, extra = 1) {} }\n' +
            'const arrow = (x) => x;\n' +
            'new Box(argVal, undefined);',
        (source, supplied, ast) => {
            const ctor = source.statements[0].members[0];
            const arrow = source.statements[1].declarationList.declarations[0].initializer;
            const callSite = source.statements[2].expression;
            let growth = 0;
            const values = new ValueState(() => growth++);
            const state = {
                contexts: new Map(),
                procedures: new Map([
                    ['Box.ctor', { fact: { id: 'Box.ctor' }, fn: ctor }],
                    ['arrow', { fact: { id: 'arrow' }, fn: arrow }],
                ]),
                invokes: new Map(),
                reaches: new Map(),
                values,
                defaults: new Set(),
                maxContexts: 10,
                compiler: supplied.compiler,
                key: (...parts) => parts.join('|'),
                location: () => location,
                addGap: () => assert.fail('unexpected context gap'),
                onGrowth: () => growth++,
            };
            const receiver = values.value('instance:box', 'instance');
            const argument = values.value('object:arg', 'object');
            const lexicalThis = values.value('object:lexical', 'object');
            values.addSet(values.environment, 'entry|lexical-this:arrow', [lexicalThis.id]);

            invoke(
                state,
                'Box.ctor',
                [new Set([argument.id]), new Set()],
                { context: 'entry', procedure: 'caller' },
                callSite,
                (node) => node.text,
                (expr) => ast.isIdentifier(expr) && expr.text === 'undefined',
                'constructor',
                new Set([receiver.id]),
            );
            invoke(
                state,
                'arrow',
                [new Set([argument.id])],
                { context: 'entry', procedure: 'caller' },
                arrow,
                (node) => `arrow:${node.text}`,
                () => false,
                'call',
                new Set([receiver.id]),
            );

            assert.equal(state.invokes.get('entry|Box.ctor').procedure, 'Box.ctor');
            assert.deepEqual([...values.environment.get('entry|this:Box.ctor')], [receiver.id]);
            assert.deepEqual([...values.environment.get('item')], [argument.id]);
            assert.deepEqual([...receiver.fields.get('item')], [argument.id]);
            assert.equal(state.defaults.has('entry|Box.ctor|1'), true);
            assert.deepEqual([...values.environment.get('entry|this:arrow')], [lexicalThis.id]);
            assert.ok(growth > 0);
            assert.ok(supplied.calls('isArrowFunction') > 0);
            assert.ok(supplied.calls('isIdentifier') > 0);
            assert.ok(supplied.calls('isNewExpression') > 0);
        },
    );
});

test('statement walking follows literal branches, stops after return, and walks class statics and multi-child blocks', () => {
    withSource(
        'function run() {\n' +
            '  class Holder { static prop = initProp(); static { initBlock(); } method() { skipMethod(); } }\n' +
            '  try { firstTry(); } catch { secondCatch(); }\n' +
            '  if ((true)) { return value; } else { miss(); }\n' +
            '  after();\n' +
            '}',
        (source, supplied) => {
            const body = source.statements[0].body;
            const evaluated = [];
            const returns = new Map();
            const state = {
                values: {
                    returns,
                    addSet: (map, id, items) => {
                        map.set(id, new Set(items));
                    },
                },
                compiler: supplied.compiler,
                key: (...parts) => parts.join('|'),
                evaluate: (expression) => {
                    if (!expression) return new Set();
                    const text = expression.getText(source);
                    evaluated.push(text);
                    return new Set([text]);
                },
                bind: () => assert.fail('fixture contains no variable binding'),
            };

            assert.equal(walkStatement(body, { context: 'entry', procedure: 'run' }, state), false);
            assert.deepEqual(evaluated, [
                'initProp()',
                'initBlock()',
                'firstTry()',
                'secondCatch()',
                '(true)',
                'value',
            ]);
            assert.deepEqual([...returns.get('entry|run')], ['value']);
            assert.ok(supplied.calls('isClassLikeDeclaration') > 0);
            assert.ok(supplied.calls('isClassStaticBlockDeclaration') > 0);
            assert.ok(supplied.calls('isIfStatement') > 0);
        },
    );
});
