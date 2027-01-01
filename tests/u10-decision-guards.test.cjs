const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openEngine, typescript } = require('arch-engine/engine');
const { defineFactKey } = require('arch-engine/querying');
const { snapshotFromFiles } = require('arch-engine/snapshot');
const {
    bothArmsExit,
    branchGuard,
    branchPath,
    compilerGate,
    continuationAfterIf,
    continuationGuard,
    GATE_LIMIT_MESSAGE,
    MAX_DECISION_GATES,
    retainedGuards,
    statementExits,
} = require('../dist/decision/compiler-guards');
const {
    appendOperation,
    collectParameterWrites,
    createTryRegionFactory,
    deferredCallbacks,
    invalidatedInputs,
    lexicalRegionId,
    MAX_DECISION_OPERATIONS,
    OPERATION_LIMIT_MESSAGE,
    operationDisplayText,
    resolvedWriteTarget,
    rootDecisionRegion,
    terminalKind,
    tryRegions,
    writtenDeclarationId,
} = require('../dist/decision/compiler-operations');

const probeKey = defineFactKey('test-decision-guards-probe');

function inspectSource(sourceText, inspect) {
    let output;
    const capture = snapshotFromFiles(
        {
            'a.ts': sourceText,
            'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ESNext' }, files: ['a.ts'] }),
        },
        'decision-guards fixture',
    );
    openEngine(capture, {
        providers: [
            typescript({
                mode: 'review',
                tsconfig: 'tsconfig.json',
                extensions: [
                    {
                        key: probeKey,
                        collect(context) {
                            const collection = context.typescript;
                            const session = context.session;
                            const compiler = session.ast;
                            const source = collection.sourceFor('a.ts');
                            output = inspect({ collection, session, compiler, source });
                            return [output];
                        },
                    },
                ],
            }),
        ],
        cache: false,
    });
    return output;
}

test('nested decision branches and continuation guards preserve provenance', () => {
    const g0 = { id: 'g0' };
    const g1 = { id: 'g1' };
    assert.deepEqual(branchGuard(g0, 'true'), { id: 'g0', arm: 'true', origin: 'branch' });
    assert.deepEqual(continuationGuard(g0, 'false'), { id: 'g0', arm: 'false', origin: 'continuation' });

    const outer = branchPath([], g0, 'true');
    assert.deepEqual(branchPath(outer, g1, 'false'), [
        { id: 'g0', arm: 'true', origin: 'branch' },
        { id: 'g1', arm: 'false', origin: 'branch' },
    ]);

    const gates = [g0, g1];
    assert.deepEqual(continuationAfterIf(gates, 0, true, false, outer), [
        { id: 'g0', arm: 'true', origin: 'branch' },
        { id: 'g0', arm: 'false', origin: 'continuation' },
    ]);
    assert.equal(continuationAfterIf(gates, 1, false, false, []), undefined);
    assert.equal(continuationAfterIf(gates, 1, true, true, []), undefined);
    assert.equal(continuationAfterIf(gates, 9, true, false, []), undefined);
    assert.equal(bothArmsExit(true, true), true);
    assert.equal(bothArmsExit(true, false), false);
});

test('operation records retain checker identity, source text, guards and lexical regions', () => {
    const location = { file: 'a.ts', line: 1, column: 1, endLine: 1, endColumn: 8, start: 0, end: 7 };
    const guards = [{ id: 'g0', arm: 'true', origin: 'branch' }];
    const region = tryRegions([]);
    const operations = [];
    const operationInput = {
        kind: 'write',
        label: 'this.data ← input',
        text: 'this.data = input',
        displayText: 'this.data = input',
        location,
        guards,
        region: region.catch,
        lexicalRegionId: 'catch:0',
        refs: ['0'],
        writtenSymbolId: 'a.ts#property:W.data',
        callbacks: [],
    };
    const limits = new Set();
    assert.equal(appendOperation(operations, operationInput, limits), true);
    const operation = operations[0];
    guards.push({ id: 'g1', arm: 'false' });
    region.catch.push('nested');
    assert.equal(operation.id, 'o0');
    assert.equal(operation.writtenSymbolId, 'a.ts#property:W.data');
    assert.equal(operation.text, 'this.data = input');
    assert.equal(operation.lexicalRegionId, 'catch:0');
    assert.deepEqual(operation.guards, [{ id: 'g0', arm: 'true', origin: 'branch' }]);
    assert.deepEqual(operation.region, ['catch']);
    assert.deepEqual(tryRegions(['outer']).finally, ['outer', 'finally']);
    assert.deepEqual([...limits], []);
});

test('lexicalRegionId separates sibling and nested try/catch/finally regions while keeping fallback deterministic', () => {
    const nextTry = createTryRegionFactory();
    const root = rootDecisionRegion();
    const first = nextTry(root);
    const nested = nextTry(first.catch);
    const second = nextTry(root);

    assert.equal(root.lexicalRegionId, '');
    assert.equal(first.try.lexicalRegionId, 'try:0');
    assert.equal(first.catch.lexicalRegionId, 'catch:0');
    assert.equal(first.finally.lexicalRegionId, 'finally:0');
    assert.deepEqual(nested.try, { region: ['catch', 'try'], lexicalRegionId: 'catch:0/try:1' });
    assert.deepEqual(nested.catch, { region: ['catch', 'catch'], lexicalRegionId: 'catch:0/catch:1' });
    assert.equal(second.try.lexicalRegionId, 'try:2');
    assert.equal(second.catch.lexicalRegionId, 'catch:2');
    assert.notEqual(first.catch.lexicalRegionId, second.catch.lexicalRegionId);
    assert.notEqual(first.finally.lexicalRegionId, second.finally.lexicalRegionId);

    assert.equal(lexicalRegionId({ lexicalRegionId: 'catch:2', region: ['catch'] }), 'catch:2');
    assert.equal(lexicalRegionId({ region: ['try', 'catch'] }), 'try/catch');
    assert.equal(lexicalRegionId({ region: [] }), '');
});

test('operation expansion caps at 240 while retaining the source limit', () => {
    const operations = [];
    const limits = new Set();
    const input = {
        kind: 'opaque',
        label: 'statement',
        text: 'while (x) {}',
        location: { file: 'a.ts', line: 1, column: 1, endLine: 1, endColumn: 13, start: 0, end: 12 },
        guards: [],
        region: [],
        refs: [],
        callbacks: [],
    };
    for (let i = 0; i < MAX_DECISION_OPERATIONS + 1; i++) appendOperation(operations, input, limits);
    assert.equal(operations.length, MAX_DECISION_OPERATIONS);
    assert.deepEqual([...limits], [OPERATION_LIMIT_MESSAGE]);
});

test('gates retain nested branch and region evidence and enforce the 120-gate cap', () => {
    const location = { file: 'a.ts', line: 1, column: 1, endLine: 1, endColumn: 7, start: 0, end: 6 };
    const gates = [];
    const parents = [{ id: 'g0', arm: 'true', origin: 'branch' }];
    const gate = compilerGate(
        gates,
        'if',
        'operations',
        { kind: 'unknown', text: 'ready', refs: ['0'], location },
        location,
        parents,
        ['try'],
        location,
    );
    parents.push({ id: 'g1', arm: 'false' });
    assert.equal(gate.id, 'g0');
    assert.equal(gates[0].statement, location);
    assert.deepEqual(gate.parents, [{ id: 'g0', arm: 'true', origin: 'branch' }]);
    assert.deepEqual(gate.region, ['try']);

    const capped = [];
    const limits = new Set();
    const condition = { kind: 'unknown', text: 'ready', refs: ['0'], location };
    for (let i = 0; i < MAX_DECISION_GATES; i++) {
        const added = compilerGate(capped, 'if', 'operations', condition, location, [], [], location, limits);
        assert.equal(added.id, `g${i}`);
    }
    const dropped = compilerGate(capped, 'if', 'operations', condition, location, [], [], location, limits);
    assert.equal(dropped, undefined);
    assert.equal(capped.length, MAX_DECISION_GATES);
    assert.deepEqual([...limits], [GATE_LIMIT_MESSAGE]);
    assert.equal(continuationAfterIf(capped, MAX_DECISION_GATES, true, false, []), undefined);
    assert.deepEqual(
        retainedGuards(capped, [
            { id: 'g0', arm: 'true', origin: 'branch' },
            { id: `g${MAX_DECISION_GATES}`, arm: 'false', origin: 'continuation' },
        ]),
        [{ id: 'g0', arm: 'true', origin: 'branch' }],
    );
});

test('writes invalidate only known parameter roots and unresolved or ambiguous targets stay absent', () => {
    assert.deepEqual([...invalidatedInputs([{ position: 0 }, { position: 2 }, { position: 0 }])], [0, 2]);
    assert.equal(resolvedWriteTarget(true, [undefined, 'declaration-1']), 'declaration-1');
    assert.equal(resolvedWriteTarget(true, ['declaration-1', 'declaration-2']), undefined);
    assert.equal(resolvedWriteTarget(false, ['declaration-1']), undefined);
    assert.equal(resolvedWriteTarget(true, [undefined]), undefined);
});

test('only returned and thrown operations carry terminal provenance', () => {
    assert.equal(terminalKind(true, false), 'return');
    assert.equal(terminalKind(false, true), 'throw');
    assert.equal(terminalKind(false, false), undefined);
});

test('compiler-backed helpers detect var loop/body parameter writes while keeping let/const shadows intact', () => {
    const sourceText = [
        'export function varLoop(flag: boolean) { for (var flag of [false]) {} if (flag) return 1; }',
        'export function varBody(flag: boolean) { { var flag = false; } if (flag) return 1; }',
        'export function constShadow(flag: boolean) { for (const flag of [false]) {} if (flag) return 1; }',
        'export function nestedVar(flag: boolean) { const inner = () => { var flag = false; return flag; }; return inner(); }',
        'export function destructuringAndElement(flag: boolean, opts: Record<string, boolean>, key: string) {',
        '    ({ flag } = { flag: false });',
        '    for (opts[key] of [false]) {}',
        '}',
        'export function exitsCheck(a: boolean, b: boolean) {',
        '    if (a) { return 1; } else { throw new Error("stop"); }',
        '    if (b) { return 2; }',
        '}',
        'export class W {',
        '    private data = 0;',
        '    write(v: number) {',
        '        this.data = v;',
        '        this.data += v;',
        '        let local = 1;',
        '        local = v;',
        '        return () => local;',
        '    }',
        '}',
    ].join('\n');

    const observed = inspectSource(sourceText, ({ collection, session, compiler, source }) => {
        function findFn(name) {
            for (const stmt of source.statements) {
                if (compiler.isFunctionDeclaration(stmt) && stmt.name?.text === name) return stmt;
                if (compiler.isClassDeclaration(stmt)) {
                    for (const member of stmt.members) {
                        if (
                            compiler.isMethodDeclaration(member) &&
                            compiler.isIdentifier(member.name) &&
                            member.name.text === name
                        )
                            return member;
                    }
                }
            }
            return undefined;
        }
        function writesFor(fnName) {
            const fn = findFn(fnName);
            const bindings = new Map();
            const byDeclaration = new Map();
            fn.parameters.forEach((param, index) => {
                if (compiler.isIdentifier(param.name)) {
                    const [sym] = session.symbols([param.name]);
                    if (sym) bindings.set(sym, { position: index });
                    byDeclaration.set(param, { position: index });
                }
            });
            const positionForSymbol = (symbol) => {
                const direct = bindings.get(symbol);
                if (direct) return direct.position;
                const declarations = session.symbolDeclarations([symbol])[0] ?? [];
                if (declarations.some((d) => d === undefined)) return undefined;
                for (const d of declarations) {
                    const match = byDeclaration.get(d);
                    if (match) return match.position;
                }
                return undefined;
            };
            const access = (node) => {
                if (!compiler.isIdentifier(node)) return undefined;
                const [symbol] = session.symbols([node]);
                const position = symbol ? positionForSymbol(symbol) : undefined;
                return position === undefined ? undefined : { position };
            };
            return [...collectParameterWrites({ compiler, session, body: fn.body, access, positionForSymbol })].sort();
        }

        const exitsFn = findFn('exitsCheck');
        const exits = exitsFn.body.statements.map((stmt) => statementExits(compiler, stmt));
        const writeMethod = findFn('write');
        const [propWrite, compoundWrite, letDeclStmt, localWrite, returnStmt] = writeMethod.body.statements;
        const definitions = new Map();
        const visitDefs = (node) => {
            const decl = collection.declarationAt(node);
            if (decl) definitions.set(node, `${decl.file}#${decl.kind}:${decl.qualifiedName}`);
            node.forEachChild(visitDefs);
        };
        visitDefs(source);
        const partialHandleSession = {
            symbols: (nodes) => session.symbols(nodes),
            symbolDeclarations: (symbols) => session.symbolDeclarations(symbols).map((group) => [...group, undefined]),
        };

        return {
            varLoop: writesFor('varLoop'),
            varBody: writesFor('varBody'),
            constShadow: writesFor('constShadow'),
            nestedVar: writesFor('nestedVar'),
            destructuringAndElement: writesFor('destructuringAndElement'),
            exits,
            resolvedWrite: writtenDeclarationId(compiler, session, propWrite, (d) => definitions.get(d)),
            partialWrite: writtenDeclarationId(compiler, partialHandleSession, propWrite, (d) => definitions.get(d)),
            compoundWrite: writtenDeclarationId(compiler, session, compoundWrite, (d) => definitions.get(d)),
            unresolvedWrite: writtenDeclarationId(compiler, session, localWrite, (d) => definitions.get(d)),
            letDisplay: operationDisplayText(
                compiler,
                letDeclStmt.declarationList.declarations[0],
                letDeclStmt.declarationList.declarations[0].getText(source),
            ),
            callbacks: deferredCallbacks(
                compiler,
                returnStmt,
                (n) => n.getText(source),
                (n) => collection.positionOf(n),
            ),
        };
    });

    assert.deepEqual(observed.varLoop, [0]);
    assert.deepEqual(observed.varBody, [0]);
    assert.deepEqual(observed.constShadow, []);
    assert.deepEqual(observed.nestedVar, []);
    assert.deepEqual(observed.destructuringAndElement, [0, 1]);
    assert.deepEqual(observed.exits, [true, false]);
    assert.equal(observed.resolvedWrite, 'a.ts#property:W.data');
    assert.equal(observed.partialWrite, undefined);
    assert.equal(observed.compoundWrite, undefined);
    assert.equal(observed.unresolvedWrite, undefined);
    assert.equal(observed.letDisplay, 'let local = 1');
    assert.equal(observed.callbacks.length, 1);
    assert.equal(observed.callbacks[0].text, '() => local');
});
