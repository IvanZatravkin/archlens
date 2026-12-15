const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { analyze } = require('../dist/core/analyze');
const { compare } = require('../dist/core/diff');
const { idOf } = require('../dist/core/project-declarations');
const { extractDecisions } = require('../dist/decision/extract');
const { extractExecution } = require('../dist/execution/extract');

function withPatchedChecker(queryingDir, patchChecker, run) {
    const tsMorph = require(require.resolve('ts-morph', { paths: [queryingDir] }));
    const originalGetTypeChecker = tsMorph.Project.prototype.getTypeChecker;
    const patchedCheckers = new WeakSet();
    tsMorph.Project.prototype.getTypeChecker = function (...args) {
        const tc = originalGetTypeChecker.apply(this, args);
        const checker = tc.compilerObject;
        if (!patchedCheckers.has(checker)) {
            patchedCheckers.add(checker);
            patchChecker(checker, tsMorph.ts);
        }
        return tc;
    };
    try {
        return run(tsMorph.ts);
    } finally {
        tsMorph.Project.prototype.getTypeChecker = originalGetTypeChecker;
    }
}

test('optional engine rendering failures retain constructor, declared, inferred and export evidence', () => {
    const queryingDir = path.dirname(require.resolve('arch-engine/querying'));
    const signatureEvidence = require(path.join(queryingDir, 'signature-evidence.js'));
    const originalRender = signatureEvidence.renderSignature;
    const originalDeclared = signatureEvidence.declaredSignature;
    let directRecovery;
    try {
        withPatchedChecker(
            queryingDir,
            (checker, ts) => {
                const originalTypeToString = checker.typeToString;
                checker.typeToString = function (type, enclosingDeclaration, ...rest) {
                    if (
                        enclosingDeclaration &&
                        ts.isVariableDeclaration(enclosingDeclaration) &&
                        ts.isIdentifier(enclosingDeclaration.name) &&
                        enclosingDeclaration.name.text === 'inferred'
                    ) {
                        throw new RangeError('native type rendering');
                    }
                    return originalTypeToString.call(this, type, enclosingDeclaration, ...rest);
                };
            },
            (ts) => {
                signatureEvidence.renderSignature = (node, checker, file, print) => {
                    if (ts.isConstructorDeclaration(node)) {
                        return originalRender(
                            node,
                            {
                                ...checker,
                                signatureToString: () => {
                                    throw new RangeError('native type rendering');
                                },
                            },
                            file,
                            () => '',
                        );
                    }
                    return originalRender(node, checker, file, print);
                };
                signatureEvidence.declaredSignature = (node, file) => {
                    const isFaultedClass = ts.isClassDeclaration(node) && node.name?.text === 'C';
                    const isFaultedDeclaredType =
                        ts.isTypeNode(node) &&
                        node.parent &&
                        ts.isVariableDeclaration(node.parent) &&
                        ts.isIdentifier(node.parent.name) &&
                        node.parent.name.text === 'declared';
                    const isFaultedUnboundExport =
                        ts.isBindingElement(node) && ts.isIdentifier(node.name) && node.name.text === 'unbound';
                    if (isFaultedClass || isFaultedDeclaredType || isFaultedUnboundExport) {
                        const base = originalDeclared(node, file);
                        return {
                            signature: `[Signature unavailable; declared source only] ${base.signature}`,
                            evidence: {
                                ...base.evidence,
                                basis: 'declared',
                                declaredSource: base.signature,
                                detail: 'Printer returned no signature.',
                                status: 'unavailable',
                            },
                        };
                    }
                    return originalDeclared(node, file);
                };
                const source = `export class C { constructor(x:number) {} good(){return 2;} }
export const declared:number = 1;
export const inferred = 1;
const [unbound] = [1]; export {unbound};`;
                const base = { label: 'base', scope: 'fixture', files: { 'old.ts': source } };
                const head = { label: 'head', scope: 'fixture', files: { 'new.ts': source } };
                const a = analyze(base, {}, (ctx) => {
                    const compiler = ctx.typescript.compiler;
                    const sf = ctx.typescript.sourceFor('old.ts');
                    const cls = sf.statements.find((s) => compiler.isClassDeclaration(s));
                    const good = cls.members.find((m) => compiler.isMethodDeclaration(m) && m.name?.text === 'good');
                    const checker = ctx.project.getTypeChecker().compilerObject;
                    directRecovery = originalRender(
                        good,
                        {
                            ...checker,
                            signatureToString: () => {
                                throw new RangeError('native type rendering');
                            },
                        },
                        'old.ts',
                        () => '',
                    );
                });
                const b = analyze(head);
                assert.equal(directRecovery.evidence.status, 'unavailable');
                assert.match(
                    directRecovery.evidence.detail,
                    /Printer returned no signature.*RangeError: native type rendering/,
                );
                assert.match(directRecovery.signature, /Signature unavailable; declared source only/);
                const cls = a.nodes.find((n) => n.id === 'old.ts#class:C');
                assert.equal(cls.signatureEvidence[0].status, 'unavailable');
                const ctor = a.nodes.find((n) => n.kind === 'constructor');
                assert.match(ctor.signature, /Signature unavailable; declared source only.*constructor\(x:number\)/);
                assert.match(ctor.signatureEvidence[0].detail, /Printer returned no signature/);
                const declaredNode = a.nodes.find((n) => n.name === 'declared');
                assert.equal(declaredNode.signatureEvidence[0].basis, 'declared');
                assert.equal(declaredNode.signatureEvidence[0].status, 'unavailable');
                const inferredNode = a.nodes.find((n) => n.name === 'inferred');
                assert.equal(inferredNode.signatureEvidence[0].basis, 'compiler');
                assert.equal(inferredNode.signatureEvidence[0].status, 'unavailable');
                assert.match(inferredNode.signatureEvidence[0].detail, /RangeError: native type rendering/);
                assert.deepEqual(a.files[0].exports, { C: null, declared: null, inferred: null, unbound: null });
                const signatureUnknowns = a.unknowns.filter((u) => u.kind === 'signature-unavailable');
                assert.equal(signatureUnknowns.length, 5);
                assert.equal(signatureUnknowns.filter((u) => u.file === 'old.ts' && u.line === 1).length, 2);
                assert(
                    signatureUnknowns.some(
                        (u) => u.file === 'old.ts' && u.line === 2 && /Printer returned no signature/.test(u.detail),
                    ),
                );
                assert(
                    signatureUnknowns.some(
                        (u) =>
                            u.file === 'old.ts' && u.line === 3 && /RangeError: native type rendering/.test(u.detail),
                    ),
                );
                assert(
                    signatureUnknowns.some(
                        (u) =>
                            u.file === 'old.ts' &&
                            u.line === 4 &&
                            /^export unbound: Printer returned no signature/.test(u.detail),
                    ),
                );
                const review = compare(a, b, base, head, {}, { 'new.ts': 'old.ts' });
                const renamed = review.nodes.find((n) => n.id === 'old.ts#constructor:C.constructor');
                assert.equal(renamed.status, 'unchanged');
                assert.equal(renamed.apiChanged, null);
                assert.equal(renamed.after.location.file, 'new.ts');
                assert.equal(renamed.after.signatureEvidence[0].location.file, 'new.ts');
                assert(review.unknowns.head.every((u) => u.file === 'new.ts'));
                assert.deepEqual(review.files[0].changedExports, []);
                assert.equal(
                    a.nodes.find((n) => n.qualifiedName === 'C.good').signatureEvidence[0].status,
                    'available',
                );
            },
        );
    } finally {
        signatureEvidence.renderSignature = originalRender;
        signatureEvidence.declaredSignature = originalDeclared;
    }
});

test('unexpected rendering errors and structural compiler failures still abort capture', () => {
    const queryingDir = path.dirname(require.resolve('arch-engine/querying'));
    const signatureEvidence = require(path.join(queryingDir, 'signature-evidence.js'));
    const contentEvidence = require(path.join(queryingDir, 'content-evidence.js'));
    const renderFailure = new TypeError('unexpected renderer failure');
    const printFailure = new RangeError('structural source printing failed');
    const lookupFailure = new RangeError('non-render signature lookup failed');
    const originalRender = signatureEvidence.renderSignature;
    const originalPrint = contentEvidence.printNode;
    try {
        signatureEvidence.renderSignature = () => {
            throw renderFailure;
        };
        assert.throws(
            () => analyze({ label: 'render', scope: 'fixture', files: { 'a.ts': 'export function f(){return 1;}' } }),
            (error) => error === renderFailure,
        );
    } finally {
        signatureEvidence.renderSignature = originalRender;
    }
    try {
        contentEvidence.printNode = () => {
            throw printFailure;
        };
        assert.throws(
            () => analyze({ label: 'print', scope: 'fixture', files: { 'a.ts': 'export const value=1;' } }),
            (error) => error === printFailure,
        );
    } finally {
        contentEvidence.printNode = originalPrint;
    }
    withPatchedChecker(
        queryingDir,
        (checker) => {
            checker.getSignatureFromDeclaration = () => {
                throw lookupFailure;
            };
        },
        () => {
            assert.throws(
                () =>
                    analyze({
                        label: 'lookup',
                        scope: 'fixture',
                        files: { 'a.ts': 'export function f(){return 1;}' },
                    }),
                (error) => error === lookupFailure,
            );
        },
    );
});

test('captured baseUrl reaches canonical imports, checker targets and shared extractors', () => {
    for (const [name, configs, config, targetFile, specifier] of [
        ['root', { 'tsconfig.json': '{"compilerOptions":{"baseUrl":"."}}' }, {}, 'lib/calc.ts', 'lib/calc'],
        ['nested', { 'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}' }, {}, 'src/lib/calc.tsx', 'lib/calc'],
        [
            'inherited',
            {
                'config/base.json': '{"compilerOptions":{"baseUrl":"../src"}}',
                'tsconfig.json': '{"extends":"./config/base.json"}',
            },
            {},
            'src/lib/calc.mts',
            'lib/calc.mjs',
        ],
        [
            'selected project',
            { 'config/project.json': '{"compilerOptions":{"baseUrl":".."}}' },
            { project: 'config/project.json' },
            'lib/calc.cts',
            'lib/calc.cjs',
        ],
        [
            'jsconfig',
            { 'jsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}' },
            {},
            'src/lib/calc/index.js',
            'lib/calc',
        ],
    ]) {
        const moduleName = JSON.stringify(specifier);
        const snapshot = {
            label: name,
            scope: 'fixture',
            files: {
                ...configs,
                [targetFile]: 'export class Settings {size=1;} export function calc(x){if(x>0)return 1;return 0;}',
                'app.ts': `import {calc} from ${moduleName}; import type {Settings} from ${moduleName};
                    export function main(s:Settings){return calc(s.size);} main({size:1});
                    const lazy=import(${moduleName}); const loaded=require(${moduleName});
                    import lib=require(${moduleName}); export {calc} from ${moduleName};
                    type S=import(${moduleName}).Settings;`,
            },
        };
        const target = `${targetFile}#function:calc`;
        let flow, execution, checkerTarget;
        const result = analyze(snapshot, config, (ctx) => {
            const ts = ctx.typescript.compiler;
            const main = ctx.typescript
                .sourceFor('app.ts')
                .statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'main');
            const call = main.body.statements[0].expression;
            const decl = ctx.project.getTypeChecker().compilerObject.getResolvedSignature(call)?.declaration;
            const ref = decl ? ctx.typescript.declarationAt(decl) : undefined;
            checkerTarget = ref ? idOf(ref) : undefined;
            flow = extractDecisions(ctx);
            execution = extractExecution(ctx, snapshot, idOf, {
                entries: [{ file: 'app.ts', kind: 'browser-main', mode: 'app' }],
            });
        });
        assert.deepEqual(
            {
                import: result.edges.find((e) => e.kind === 'import')?.target,
                call: result.edges.find((e) => e.kind === 'call' && e.source === 'app.ts#function:main')?.target,
                checkerTarget,
            },
            { import: `${targetFile}#file`, call: target, checkerTarget: target },
            name,
        );
        const moduleEdges = result.edges.filter((e) => e.target === `${targetFile}#file`);
        assert.equal(moduleEdges.find((e) => e.kind === 'import')?.occurrences.length, 4, name);
        assert.equal(moduleEdges.find((e) => e.kind === 'type-import')?.occurrences.length, 2, name);
        assert.equal(moduleEdges.find((e) => e.kind === 'reexport')?.occurrences.length, 1, name);
        assert(
            result.edges.some((e) => e.kind === 'type-reference' && e.target === `${targetFile}#class:Settings`),
            name,
        );
        // TypeScript 6.0.2 (via ts-morph 28.0.0) creates the union `1 | 0`; the retired typescript@7.1.0-beta printed `0 | 1`.
        assert.equal(
            result.nodes.find((n) => n.id === 'app.ts#function:main').signature,
            '(s: Settings) => 1 | 0',
            name,
        );
        assert(
            flow.calls.some((c) => c.ownerId === 'app.ts#function:main' && c.targetId === target),
            name,
        );
        const callee = execution.procedures.find((p) => p.symbolId === target);
        const caller = execution.procedures.find((p) => p.symbolId === 'app.ts#function:main');
        assert(
            execution.reachable.some(
                (r) => r.procedureId === callee.id && r.fromProcedure === caller.id && r.via === 'call',
            ),
            name,
        );
        assert.deepEqual(
            result.unknowns.filter((u) => u.kind === 'unresolved-import'),
            [],
            name,
        );
        assert.equal(JSON.parse(JSON.stringify(result)).baseUrlCompatibility, 'typescript-5.9');
    }
});

test('baseUrl preserves alias precedence, matched failure and native package policy', () => {
    for (const compilerOptions of [{}, { module: 'NodeNext', moduleResolution: 'NodeNext' }]) {
        const result = analyze({
            label: 'baseUrl precedence',
            scope: 'fixture',
            files: {
                'package.json':
                    '{"type":"module","workspaces":["packages/*"],"imports":{"#inside":"./private.ts","#policy":"./policy.ts"}}',
                'config/base.json': JSON.stringify({
                    compilerOptions: {
                        ...compilerOptions,
                        baseUrl: '../src',
                        paths: { alias: ['mapped.ts'], 'prefix/*': ['absent/*'], 'redirect/*': ['wild/*'] },
                    },
                }),
                'tsconfig.json': '{"extends":"./config/base.json"}',
                'src/mapped.ts': 'export function f(){return 1;}',
                'src/alias.ts': 'export function f(){return 2;}',
                'src/prefix/fallback.ts': 'export function f(){return 3;}',
                'src/wild/other.ts': 'export function f(){return 4;}',
                'src/other.ts': 'export function f(){return 5;}',
                'src/local.ts': 'export function f(){return 6;}',
                'packages/local/package.json': '{"name":"local","exports":"./index.ts"}',
                'packages/local/index.ts': 'export function f(){return 7;}',
                'packages/remaining/package.json': '{"name":"remaining","exports":"./index.ts"}',
                'packages/remaining/index.ts': 'export function f(){return 8;}',
                'private.ts': 'export function f(){return 9;}',
                'src/#inside.ts': 'export function f(){return 10;}',
                'policy.ts': 'export function f(){return 13;}',
                'relative.ts': 'export function f(){return 11;}',
                'src/relative.ts': 'export function f(){return 12;}',
                'app.ts': `import {f as a} from 'alias'; import {f as b} from 'prefix/fallback.js';
                    import {f as c} from 'redirect/other.js'; import {f as d} from 'local';
                    import {f as e} from 'remaining'; import {f as g} from '#inside';
                    import {f as h} from './relative.js'; import {f as i} from '#policy';
                    export function main(){return [a(),b(),c(),d(),e(),g(),h(),i()];}`,
            },
        });
        const targets = [
            'src/mapped.ts',
            'src/wild/other.ts',
            ...(compilerOptions.module === 'NodeNext'
                ? ['packages/local/index.ts', 'private.ts']
                : ['src/local.ts', 'src/#inside.ts']),
            'packages/remaining/index.ts',
            'relative.ts',
            'policy.ts',
        ];
        assert.deepEqual(
            result.edges
                .filter((e) => e.kind === 'import')
                .map((e) => e.target)
                .sort(),
            [...targets.map((p) => p + '#file'), '@unresolved/local/prefix/fallback.js'].sort(),
        );
        assert.deepEqual(
            result.edges
                .filter((e) => e.kind === 'call')
                .map((e) => e.target)
                .sort(),
            targets.map((p) => p + '#function:f').sort(),
        );
        assert.deepEqual(
            result.unknowns.filter((u) => u.kind === 'unresolved-import').map((u) => u.detail),
            ['prefix/fallback.js'],
        );
        assert.deepEqual(
            result.unknowns.filter((u) => u.kind === 'unresolved-call').map((u) => u.detail),
            ['b'],
        );
    }
    const wildcard = analyze({
        label: 'explicit wildcard',
        scope: 'fixture',
        files: {
            'tsconfig.json': '{"compilerOptions":{"baseUrl":"src","paths":{"*":["wild/*"]}}}',
            'src/wild/other.ts': 'export function f(){return 1;}',
            'src/other.ts': 'export function f(){return 2;}',
            'src/unmatched.ts': 'export const value=3;',
            'app.ts': "import {f} from 'other'; import 'unmatched'; export const value=f();",
        },
    });
    assert.deepEqual(
        wildcard.edges
            .filter((e) => e.kind === 'import')
            .map((e) => e.target)
            .sort(),
        ['@unresolved/local/unmatched', 'src/wild/other.ts#file'],
    );
    assert.equal(wildcard.edges.find((e) => e.kind === 'call')?.target, 'src/wild/other.ts#function:f');
});

test('baseUrl default follows declared empty-prefix paths patterns on success and failure', () => {
    for (const [pattern, specifier] of [
        ['*/feature', 'actual/feature'],
        ['*suffix', 'actualsuffix'],
    ]) {
        for (const [paths, targetFile] of [
            [{ [pattern]: ['mapped/*'] }, 'src/mapped/actual.ts'],
            [{ [pattern]: ['missing/*'] }, undefined],
            [{ '*': ['wild/*'], [pattern]: ['mapped/*'] }, `src/wild/${specifier}.ts`],
            [{ [pattern]: ['mapped/*'], '*': ['wild/*'] }, 'src/mapped/actual.ts'],
        ]) {
            const label = JSON.stringify(paths);
            const result = analyze({
                label,
                scope: 'fixture',
                files: {
                    'tsconfig.json': JSON.stringify({
                        compilerOptions: {
                            baseUrl: 'src',
                            paths,
                        },
                    }),
                    'src/mapped/actual.ts': 'export function f(){return 1;}',
                    [`src/${specifier}.ts`]: 'export function f(){return 2;}',
                    [`src/wild/${specifier}.ts`]: 'export function f(){return 3;}',
                    'app.ts': `import {f} from '${specifier}'; export function main(){return f();}`,
                },
            });
            assert.deepEqual(
                [
                    result.edges.find((e) => e.kind === 'import')?.target,
                    result.edges.find((e) => e.kind === 'call')?.target,
                ],
                targetFile
                    ? [`${targetFile}#file`, `${targetFile}#function:f`]
                    : [`@unresolved/local/${specifier}`, undefined],
                label,
            );
            assert.deepEqual(
                result.unknowns.map((u) => u.kind).sort(),
                targetFile ? [] : ['unresolved-call', 'unresolved-import'],
            );
        }
    }
});

test('baseUrl never supplies excluded, inventory-only, missing or uncaptured host bytes', (t) => {
    const result = analyze(
        {
            label: 'baseUrl unavailable',
            scope: 'fixture',
            inventory: ['src/unavailable.ts'],
            files: {
                'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}',
                'package.json': '{"dependencies":{"external":"*"}}',
                'src/excluded.ts': 'export function f(){return 1;}',
                'src/available.ts': 'export function f(){return 2;}',
                'app.ts': `import {f} from 'available'; import 'excluded'; import 'unavailable';
                import 'missing'; import 'external'; import 'node:fs'; export const value=f();`,
            },
        },
        { exclude: ['src/excluded.ts'] },
    );
    assert.equal(result.edges.find((e) => e.kind === 'call')?.target, 'src/available.ts#function:f');
    assert.deepEqual(
        result.unknowns
            .filter((u) => u.kind === 'unresolved-import')
            .map((u) => u.detail)
            .sort(),
        ['excluded', 'missing', 'unavailable'],
    );
    assert.deepEqual(
        result.unknowns
            .filter((u) => u.kind === 'external-import')
            .map((u) => u.detail)
            .sort(),
        ['external', 'node:fs'],
    );
    assert(!result.files.some((f) => f.path === 'src/excluded.ts'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-baseurl-host-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'secret.ts'), 'export function secret(){return 999;}');
    const denied = analyze({
        label: 'baseUrl host',
        scope: 'fixture',
        files: {
            'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: dir } }),
            'available.ts': 'export function f(){return 1;}',
            'app.ts':
                "import {secret} from 'secret'; import {f} from './available'; export const value=[secret(),f()];",
        },
    });
    assert.equal(denied.edges.find((e) => e.kind === 'call')?.target, 'available.ts#function:f');
    assert.deepEqual(
        denied.unknowns.filter((u) => u.kind === 'unresolved-import').map((u) => u.detail),
        ['secret'],
    );
    assert.deepEqual(
        denied.unknowns.filter((u) => u.kind === 'unresolved-call').map((u) => u.detail),
        ['secret'],
    );
});

test('review serialization discloses legacy baseUrl lookup without relabelling the other revision', () => {
    const { buildViews, snapshotFromText } = require('../dist/review/build');
    const files = {
        'lib/calc.ts': 'export function calc(){return 1;}',
        'app.ts': 'import {calc} from "lib/calc"; export const value=calc();',
    };
    const data = JSON.parse(
        JSON.stringify(
            buildViews(
                snapshotFromText(
                    { ...files, 'tsconfig.json': '{"compilerOptions":{"paths":{"lib/*":["./lib/*"]}}}' },
                    'before',
                ),
                snapshotFromText({ ...files, 'tsconfig.json': '{"compilerOptions":{"baseUrl":"."}}' }, 'after'),
            ),
        ),
    );
    assert.equal(data.review.base.baseUrlCompatibility, undefined);
    assert.equal(data.review.head.baseUrlCompatibility, 'typescript-5.9');
    assert(
        data.review.limitations.includes(
            'Captured baseUrl uses TypeScript 5.9 lookup compatibility through the pinned native compiler; this does not establish target compiler or runtime behavior.',
        ),
    );
});

test('captured workspace exports resolve to source before checker and extractor consumers run', () => {
    const snapshot = {
        label: 'workspace',
        scope: 'fixture',
        files: {
            'package.json': '{"workspaces":["packages/*"]}',
            'base.json': '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}',
            'packages/calc/package.json':
                '{"name":"@local/calc","type":"module","exports":{".":{"types":"./out/index.d.ts","import":"./out/index.js"},"./hidden":null}}',
            'packages/calc/tsconfig.json':
                '{"extends":"../../base.json","compilerOptions":{"rootDir":"src","outDir":"out"}}',
            'packages/calc/src/index.ts': 'export {calc} from "./calc.js"; export type Settings={size:number};',
            'packages/calc/src/calc.ts': 'export function calc(x:number){if(x>0)return x+1;return 0;}',
            'relative.ts': 'export const offset=1;',
            'app.ts':
                'import {calc,type Settings} from "@local/calc"; import {offset} from "./relative"; export function main(s:Settings){return calc(s.size)+offset;} main({size:1}); const lazy=import("@local/calc"); const loaded=require("@local/calc"); export {calc as again} from "@local/calc"; type S=import("@local/calc").Settings;',
        },
    };
    let flow, execution;
    const result = analyze(snapshot, {}, (ctx) => {
        flow = extractDecisions(ctx);
        execution = extractExecution(ctx, snapshot, idOf, {
            entries: [{ file: 'app.ts', kind: 'browser-main', mode: 'app' }],
        });
    });
    const target = 'packages/calc/src/calc.ts#function:calc';
    assert(result.edges.some((e) => e.kind === 'call' && e.source === 'app.ts#function:main' && e.target === target));
    const moduleEdges = result.edges.filter((e) => e.target === 'packages/calc/src/index.ts#file');
    assert.equal(moduleEdges.find((e) => e.kind === 'import').occurrences.length, 3);
    assert(moduleEdges.some((e) => e.kind === 'reexport'));
    assert(moduleEdges.some((e) => e.kind === 'type-import'));
    assert(result.edges.some((e) => e.kind === 'type-reference' && e.target.endsWith('#type:Settings')));
    assert(result.edges.some((e) => e.kind === 'import' && e.target === 'relative.ts#file'));
    assert.match(result.nodes.find((n) => n.id === 'app.ts#function:main').signature, /number/);
    assert(flow.calls.some((c) => c.ownerId === 'app.ts#function:main' && c.targetId === target));
    const callee = execution.procedures.find((p) => p.symbolId === target);
    const caller = execution.procedures.find((p) => p.symbolId === 'app.ts#function:main');
    assert(
        execution.reachable.some(
            (r) => r.procedureId === callee.id && r.fromProcedure === caller.id && r.via === 'call',
        ),
    );
    assert(!result.unknowns.some((u) => u.kind === 'unresolved-import'));
});

test('large captured workspaces resolve every caller without reentering native file loading', () => {
    const files = {
        'package.json': '{"workspaces":["packages/*"]}',
        'packages/library/package.json': '{"name":"@local/library","exports":"./index.ts"}',
        'packages/library/index.ts': 'export function shared(x:number){return x+1;}',
    };
    for (let i = 0; i < 1200; i++)
        files[`src/caller${i}.ts`] =
            `import {shared} from "@local/library"; export function caller${i}(){return shared(${i});}`;
    const result = analyze({ label: 'large-workspace', scope: 'fixture', files });
    assert.equal(result.files.length, 1201);
    assert.equal(
        result.edges.filter((e) => e.kind === 'call' && e.target === 'packages/library/index.ts#function:shared')
            .length,
        1200,
    );
    assert.equal(result.unknowns.filter((u) => u.kind === 'unresolved-import').length, 0);
});

test('workspace resolution retains missing, ambiguous, invalid and unexported targets as unknown', () => {
    const result = analyze({
        label: 'unknown-workspaces',
        scope: 'fixture',
        files: {
            'package.json': '{"workspaces":{"packages":["packages/*"]}}',
            'packages/one/package.json': '{"name":"duplicate","exports":"./index.ts"}',
            'packages/one/index.ts': 'export const value=1;',
            'packages/two/package.json': '{"name":"duplicate","exports":"./index.ts"}',
            'packages/two/index.ts': 'export const value=2;',
            'packages/generated/package.json': '{"name":"generated","exports":"./out/index.js"}',
            'packages/generated/tsconfig.json': '{"compilerOptions":{"rootDir":"src","outDir":"out"}}',
            'packages/generated/src/other.ts': 'export const value=3;',
            'packages/private/package.json': '{"name":"private-pkg","exports":{".":"./index.ts","./hidden":null}}',
            'packages/private/tsconfig.json': '{"compilerOptions":{"paths":{"private-pkg/*":["./*"]}}}',
            'packages/private/index.ts': 'export const value=4;',
            'packages/private/hidden.ts': 'export const value=5;',
            'packages/bad/package.json': '{"name":"bad","exports":"./index.ts"}',
            'packages/bad/tsconfig.json': '{"extends":"./uncaptured.json"}',
            'packages/bad/index.ts': 'export const value=6;',
            'outside/package.json': '{"name":"nonmember","exports":"./index.ts"}',
            'outside/index.ts': 'export const value=7;',
            'packages/malformed/package.json': '{"name":"malformed",',
            'main.ts':
                'import {value as a} from "duplicate"; import {value as b} from "generated"; import {value as c} from "private-pkg/hidden"; import {value as d} from "bad"; import {value as e} from "nonmember"; import {value as f} from "malformed"; export const result=[a,b,c,d,e,f];',
        },
    });
    assert.deepEqual(
        result.unknowns
            .filter((u) => u.kind === 'unresolved-import')
            .map((u) => u.detail)
            .sort(),
        ['bad', 'duplicate', 'generated', 'malformed', 'nonmember', 'private-pkg/hidden'],
    );
    assert(!result.edges.some((e) => e.kind === 'import' && !e.target.startsWith('@unresolved/')));
    const duplicate = result.nodes.find((n) => n.name === 'duplicate' && n.kind === 'unresolved');
    assert.deepEqual(duplicate.importCandidates, ['packages/one', 'packages/two']);
    assert.match(duplicate.signature, /ambiguous workspace/);
});

test('workspace fallback preserves caller conditions during package self-name resolution', () => {
    for (const [compilerOptions, expected] of [
        [{}, 'pkg/src/prod.ts#file'],
        [{ customConditions: ['caller'] }, 'pkg/src/caller.ts#file'],
    ]) {
        const result = analyze({
            label: 'caller-context',
            scope: 'fixture',
            files: {
                'package.json': '{"workspaces":["pkg"]}',
                'tsconfig.json': JSON.stringify({ compilerOptions }),
                'pkg/package.json':
                    '{"name":"pkg","exports":{".":{"dependency":"./src/dev.ts","caller":"./src/caller.ts","default":"./src/prod.ts"}}}',
                'pkg/tsconfig.json':
                    '{"compilerOptions":{"customConditions":["dependency"],"resolvePackageJsonExports":true}}',
                'pkg/src/dev.ts': 'export function f(){return "dev";}',
                'pkg/src/caller.ts': 'export function f(){return "caller";}',
                'pkg/src/prod.ts': 'export function f(){return "prod";}',
                'main.ts': 'import {f} from "pkg"; export const value=f();',
            },
        });
        assert.equal(result.edges.find((e) => e.kind === 'import').target, expected);
        assert.equal(
            result.edges.find((e) => e.kind === 'call')?.target,
            expected.startsWith('@') ? undefined : expected.replace('#file', '#function:f'),
        );
    }
});

test('fingerprinting regex hashes terminates and preserves changed tokens', () => {
    const script = `const assert=require('node:assert/strict'); const {semanticHash}=require('./dist/core/util');
        assert.equal(semanticHash('const r=/###/;'),semanticHash('const r = /###/;'));
        assert.notEqual(semanticHash('const r=/###/;'),semanticHash('const r=/##/;'));`;
    cp.execFileSync(process.execPath, ['-e', script], { cwd: path.resolve(__dirname, '..'), timeout: 3000 });
});

test('cached workspace relationships follow captured exports, compiler config and membership', () => {
    const { snapshotFromText } = require('../dist/review/build');
    const { analysisCache } = require('../dist/workspace/cache');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-workspace-cache-'));
    try {
        const files = {
            'package.json': '{"workspaces":["pkg"]}',
            'pkg/package.json': '{"name":"pkg","exports":"./out/one.js"}',
            'pkg/tsconfig.json':
                '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext","rootDir":"src","outDir":"out"}}',
            'pkg/src/one.ts': 'export function f(){return 1;}',
            'pkg/src/two.ts': 'export function f(){return 2;}',
            'pkg/other/two.ts': 'export function f(){return 3;}',
            'app.ts': 'import {f} from "pkg"; export const value=f();',
        };
        const cache = analysisCache(dir);
        const call = (input) => cache.analyze(snapshotFromText(input, 'cache')).edges.find((e) => e.kind === 'call');
        assert.equal(call(files).target, 'pkg/src/one.ts#function:f');
        const exportsChanged = { ...files, 'pkg/package.json': '{"name":"pkg","exports":"./out/two.js"}' };
        assert.equal(call(exportsChanged).target, 'pkg/src/two.ts#function:f');
        const configChanged = {
            ...exportsChanged,
            'pkg/tsconfig.json': files['pkg/tsconfig.json'].replace('"src"', '"other"'),
        };
        assert.equal(call(configChanged).target, 'pkg/other/two.ts#function:f');
        assert.equal(call({ ...files, 'package.json': '{"workspaces":[]}' }), undefined);
        assert.equal(call(files).target, 'pkg/src/one.ts#function:f');
        assert.deepEqual(cache.stats, { hits: 1, misses: 4, invalid: 0 });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('pnpm membership applies exclusions before package-name ambiguity', () => {
    for (const exclusion of ['!packages/copy', '!./packages/copy', '!x/../packages/copy']) {
        const files = {
            'package.json': '{"workspaces":["**"]}',
            'pnpm-workspace.yaml': `packages:\n  - "${exclusion}"\n  - "!**/excluded/**"\n  - "./{packages,apps}/**"\n`,
            'packages/calc/package.json': '{"name":"@local/calc","exports":"./index.ts"}',
            'packages/calc/index.ts': 'export function calc(){return 1;}',
            'packages/copy/package.json': '{"name":"@local/calc","exports":"./index.ts"}',
            'packages/copy/index.ts': 'export function calc(){return 2;}',
            'packages/excluded/nested/package.json': '{"name":"excluded","exports":"./index.ts"}',
            'packages/excluded/nested/index.ts': 'export const value=3;',
            'packages/excluded/package.json': '{"name":"excluded-root","exports":"./index.ts"}',
            'packages/excluded/index.ts': 'export const value=8;',
            'packages/one/package.json': '{"name":"duplicate","exports":"./index.ts"}',
            'packages/one/index.ts': 'export const value=4;',
            'apps/two/package.json': '{"name":"duplicate","exports":"./index.ts"}',
            'apps/two/index.ts': 'export const value=5;',
            'outside/package.json': '{"name":"outside","exports":"./index.ts"}',
            'outside/index.ts': 'export const value=6;',
            'app.ts':
                'import {calc} from "@local/calc"; import {value as a} from "excluded"; import {value as b} from "duplicate"; import {value as c} from "outside"; import {value as d} from "excluded-root"; export const result=[calc(),a,b,c,d];',
        };
        const result = analyze({ label: 'pnpm', scope: 'fixture', files });
        assert.equal(result.edges.find((e) => e.kind === 'call')?.target, 'packages/calc/index.ts#function:calc');
        assert.deepEqual(
            result.unknowns
                .filter((u) => u.kind === 'unresolved-import')
                .map((u) => u.detail)
                .sort(),
            ['duplicate', 'excluded', 'excluded-root', 'outside'],
        );
    }
});

test('invalid or dynamic pnpm metadata never falls back to broader manifest membership', () => {
    for (const yaml of [
        'packages: ["packages/*", false]',
        'packages: ["packages/*"',
        'packages: ["packages/*"]\npackages: []',
        'packages: !unknown ["packages/*"]',
        'packages: ["packages/*"]\n---\npackages: []',
        'packages: &loop ["packages/*", *loop]',
        'packages: ["packages/*", "!"]',
        'packages: ["packages/*", "! "]',
        'packages: ["packages/*", " "]',
        'packages: ["packages/*", "!${WORKSPACE_EXCLUDE}"]',
    ]) {
        const result = analyze({
            label: 'invalid-pnpm',
            scope: 'fixture',
            files: {
                'package.json': '{"workspaces":["packages/*"]}',
                'pnpm-workspace.yaml': yaml,
                'packages/calc/package.json': '{"name":"@local/calc","exports":"./index.ts"}',
                'packages/calc/index.ts': 'export function calc(){return 1;}',
                'app.ts': 'import {calc} from "@local/calc"; export const result=calc();',
            },
        });
        assert.deepEqual(
            result.unknowns.filter((u) => u.kind === 'unresolved-import').map((u) => u.detail),
            ['@local/calc'],
            yaml,
        );
        assert(!result.edges.some((e) => e.kind === 'call'), yaml);
    }
});

test('unavailable pnpm metadata cannot broaden manifest membership', () => {
    const files = {
        'package.json': '{"workspaces":["packages/*"]}',
        'packages/calc/package.json': '{"name":"@local/calc","exports":"./index.ts"}',
        'packages/calc/index.ts': 'export function calc(){return 1;}',
        'app.ts': 'import {calc} from "@local/calc"; export const result=calc();',
    };
    for (const [extra, config] of [
        [{}, {}],
        [{ 'pnpm-workspace.yaml': 'packages: ["packages/*", "!packages/calc"]' }, { exclude: ['pnpm-workspace.yaml'] }],
    ]) {
        const result = analyze(
            {
                label: 'uncaptured-pnpm',
                scope: 'fixture',
                inventory: [...Object.keys(files), 'pnpm-workspace.yaml'],
                files: { ...files, ...extra },
            },
            config,
        );
        assert.deepEqual(
            result.unknowns.filter((u) => u.kind === 'unresolved-import').map((u) => u.detail),
            ['@local/calc'],
        );
        assert(!result.edges.some((e) => e.kind === 'call'));
    }
});

test('directory capture retains excluded and symlink pnpm metadata without reading its bytes', (t) => {
    const { readDirectory } = require('../dist/core/snapshots');
    const { readReviewDirectory } = require('../dist/review/snapshot');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-pnpm-unavailable-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [file, text] of Object.entries({
        'package.json': '{"workspaces":["pkg"]}',
        'pkg/package.json': '{"name":"calc","exports":"./index.ts"}',
        'pkg/index.ts': 'export function calc(){return 1;}',
        'app.ts': 'import {calc} from "calc"; export const result=calc();',
    })) {
        const dest = path.join(dir, file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, text);
    }
    const yaml = path.join(dir, 'pnpm-workspace.yaml');
    fs.writeFileSync(yaml, 'packages: ["pkg", "!pkg"]');
    for (const config of [{ exclude: ['pnpm-workspace.yaml'] }, {}]) {
        if (!config.exclude) {
            fs.unlinkSync(yaml);
            fs.symlinkSync(path.join(dir, 'missing.yaml'), yaml);
        }
        for (const read of [readDirectory, readReviewDirectory]) {
            const snapshot = read(dir, 'unavailable-pnpm', config);
            assert(snapshot.inventory.includes('pnpm-workspace.yaml'));
            assert.equal(snapshot.files['pnpm-workspace.yaml'], undefined);
            const result = analyze(snapshot, config);
            assert.deepEqual(
                result.unknowns.filter((u) => u.kind === 'unresolved-import').map((u) => u.detail),
                ['calc'],
            );
            assert(!result.edges.some((e) => e.kind === 'call'));
        }
    }
});

test('report identity distinguishes unavailable pnpm metadata on either side with identical captured text', () => {
    const { snapshotFromText } = require('../dist/review/build');
    const { compare } = require('../dist/core/diff');
    const absent = snapshotFromText(
        {
            'package.json': '{"workspaces":["pkg"]}',
            'pkg/package.json': '{"name":"calc","exports":"./index.ts"}',
            'pkg/index.ts': 'export function calc(){return 1;}',
            'app.ts': 'import {calc} from "calc"; export const result=calc();',
        },
        'pnpm',
    );
    const unavailable = { ...absent, inventory: [...absent.inventory, 'pnpm-workspace.yaml'] };
    const a = analyze(absent),
        b = analyze(unavailable);
    assert.equal(a.edges.find((e) => e.kind === 'call')?.target, 'pkg/index.ts#function:calc');
    assert(!b.edges.some((e) => e.kind === 'call'));
    const original = compare(a, a, absent, absent).fingerprint;
    const unavailableBase = compare(b, a, unavailable, absent).fingerprint;
    const unavailableHead = compare(a, b, absent, unavailable).fingerprint;
    assert.notEqual(unavailableBase, original);
    assert.notEqual(unavailableHead, original);
    assert.notEqual(unavailableBase, unavailableHead);
});

test('captured pnpm membership changes invalidate cached relationships and report identity', (t) => {
    const { readDirectory } = require('../dist/core/snapshots');
    const { buildViews, snapshotFromText } = require('../dist/review/build');
    const { analysisCache } = require('../dist/workspace/cache');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-pnpm-cache-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = path.join(dir, 'source');
    const files = {
        'pnpm-workspace.yaml': 'packages: ["pkg"]',
        'pkg/package.json': '{"name":"calc","exports":"./out/index.js"}',
        'pkg/tsconfig.json': '{"compilerOptions":{"rootDir":"src","outDir":"out"}}',
        'pkg/src/index.ts': 'export function calc(){return 1;}',
        'app.ts': 'import {calc} from "calc"; export const result=calc();',
    };
    for (const [file, text] of Object.entries(files)) {
        const dest = path.join(source, file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, text);
    }
    const capture = () => snapshotFromText(readDirectory(source, 'pnpm').files, 'pnpm');
    const before = capture();
    assert.equal(before.files['pnpm-workspace.yaml'], files['pnpm-workspace.yaml']);
    const cache = analysisCache(path.join(dir, 'cache'));
    const call = (snapshot) => cache.analyze(snapshot).edges.find((e) => e.kind === 'call');
    assert.equal(call(before)?.target, 'pkg/src/index.ts#function:calc');
    fs.writeFileSync(path.join(source, 'pnpm-workspace.yaml'), 'packages: ["pkg", "!pkg"]');
    const after = capture();
    assert.equal(call(after), undefined);
    assert.equal(call(before)?.target, 'pkg/src/index.ts#function:calc');
    assert.deepEqual(cache.stats, { hits: 1, misses: 2, invalid: 0 });
    assert.notEqual(buildViews(before, before).review.fingerprint, buildViews(after, after).review.fingerprint);
});

test('an explicitly empty project selector cannot bypass path validation', () => {
    assert.throws(
        () => analyze({ label: 'empty', scope: 'fixture', files: {} }, { project: '' }),
        /Unsafe repository path/,
    );
});

test('captured roots outside project includes share native call identity with both extractors', () => {
    const snapshot = {
        label: 'native',
        scope: 'fixture',
        files: {
            'base.json': '{"compilerOptions":{"paths":{"@calc":["./calc.ts"]}}}',
            'tsconfig.json': '{"extends":"./base.json","include":["calc.ts"]}',
            'calc.ts':
                'export function calc(x:number){if(x>0)return x+1;return 0;} export const labels=[1,2].map(x=>x.toFixed()).join(",");',
            'app.ts':
                'import {calc} from "@calc"; export function main(x:number){return calc(x)} main(1); const w=new Worker(new URL("./worker.ts",import.meta.url)); w.postMessage({n:2});',
            'worker.ts': 'import {calc} from "@calc"; self.onmessage=e=>postMessage(calc(e.data.n));',
        },
    };
    let flow, execution;
    const result = analyze(snapshot, {}, (ctx) => {
        flow = extractDecisions(ctx);
        execution = extractExecution(ctx, snapshot, idOf, {
            entries: [{ file: 'app.ts', kind: 'browser-main', mode: 'app' }],
        });
    });
    assert.deepEqual(
        result.files.map((f) => f.path),
        ['app.ts', 'calc.ts', 'worker.ts'],
    );
    assert.match(result.nodes.find((n) => n.id === 'calc.ts#function:calc').signature, /number/);
    assert.equal(result.nodes.find((n) => n.id === 'calc.ts#variable:labels').signature, 'string');
    assert(
        result.edges.some(
            (e) => e.kind === 'call' && e.source === 'app.ts#function:main' && e.target === 'calc.ts#function:calc',
        ),
    );
    assert(flow.calls.some((c) => c.ownerId === 'app.ts#function:main' && c.targetId === 'calc.ts#function:calc'));
    assert(execution.contexts.some((c) => c.kind === 'dedicated-worker' && c.entryFile === 'worker.ts'));
    assert(execution.messages.length > 0);
});

test('native import resolution handles require fallback as well as cached module specifiers', () => {
    const result = analyze({
        label: 'modules',
        scope: 'fixture',
        files: {
            'target.ts': 'export const value=1;',
            'main.ts':
                'const m=require("./target"); const d=import("./target"); export {value} from "./target"; type T=typeof import("./target");',
        },
    });
    const edges = result.edges.filter((e) => e.target === 'target.ts#file');
    assert.deepEqual(
        edges.find((e) => e.kind === 'import').occurrences.map((o) => o.text),
        ['require("./target")', 'import("./target")'],
    );
    assert.equal(edges.filter((e) => e.kind === 'type-import').length, 1);
    assert.equal(edges.filter((e) => e.kind === 'reexport').length, 1);
    assert(!result.unknowns.some((u) => u.kind === 'unresolved-import'));
});

test('a locally bound require call stays a call instead of becoming a module import', () => {
    const result = analyze({
        label: 'local-require',
        scope: 'fixture',
        files: {
            'target.ts': 'export const value=1;',
            'main.ts': 'function require(name:string){return name} export function run(){return require("./target")}',
        },
    });
    assert(
        result.edges.some(
            (e) => e.kind === 'call' && e.source === 'main.ts#function:run' && e.target === 'main.ts#function:require',
        ),
    );
    assert(
        !result.edges.some((e) => e.kind === 'import' && e.source === 'main.ts#file' && e.target === 'target.ts#file'),
    );

    const paramShadow = analyze({
        label: 'param-shadow-require',
        scope: 'fixture',
        files: {
            'src/dep.ts': 'export const x = 1;',
            'src/app.ts':
                'export function useLocal(require: (id: string) => number) { return require("./dep"); }\nexport const real = require("./dep");',
        },
    });
    const importEdges = paramShadow.edges.filter(
        (e) => e.kind === 'import' && e.source === 'src/app.ts#file' && e.target === 'src/dep.ts#file',
    );
    assert.equal(importEdges.length, 1);
    assert.equal(importEdges[0].occurrences.length, 1);
    assert.match(importEdges[0].occurrences[0].text, /real|require\("\.\/dep"\)/);
});

test('native filesystem denies uncaptured source and inherited config on disk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-native-boundary-'));
    try {
        const secret = path.join(dir, 'secret.ts').replace(/\\/g, '/');
        const config = path.join(dir, 'base.json').replace(/\\/g, '/');
        fs.writeFileSync(secret, 'export function uncaptured(){return 999;}');
        fs.writeFileSync(config, '{"compilerOptions":{"paths":{"@host":["' + secret + '"]}}}');
        const result = analyze({
            label: 'boundary',
            scope: 'fixture',
            files: {
                'tsconfig.json': JSON.stringify({ extends: config }),
                'main.ts': `import {uncaptured} from ${JSON.stringify(secret)}; import {uncaptured as other} from "@host"; export const value=uncaptured()+other();`,
            },
        });
        assert.deepEqual(
            result.files.map((f) => f.path),
            ['main.ts'],
        );
        assert(!result.nodes.some((n) => n.kind === 'function' && n.name === 'uncaptured'));
        assert.equal(result.metrics.resolvedCalls, 0);
        assert(result.unknowns.some((u) => u.kind === 'unresolved-call'));
        assert(result.diagnostics.some((d) => /not found|TS5083/.test(d) && d.includes('base.json')));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('captured analysis never executes target plugins or launches target processes', () => {
    const spawned = [],
        spawn = cp.spawn;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-native-process-'));
    const marker = path.join(dir, 'executed');
    const plugin = path.join(dir, 'plugin.cjs');
    fs.writeFileSync(
        plugin,
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed'); throw new Error('target executed');`,
    );
    cp.spawn = function (...args) {
        const child = spawn.apply(this, args);
        spawned.push({ child, args });
        return child;
    };
    syncBuiltinESMExports();
    delete globalThis.__archlensU10TargetExecutionSentinel;
    try {
        const snapshot = {
            label: 'process',
            scope: 'fixture',
            files: {
                'tsconfig.json': JSON.stringify({
                    compilerOptions: { plugins: [{ name: plugin }], runExternalCode: true },
                    contentMappers: [{ package: plugin, extensions: ['.foo'] }],
                }),
                'a.ts': 'globalThis.__archlensU10TargetExecutionSentinel = true; export const a=1;',
                'custom.foo': 'export const forbidden=1;',
            },
        };
        const result = analyze(snapshot);
        assert(result.nodes.some((n) => n.name === 'a'));
        assert.throws(
            () =>
                analyze(snapshot, {}, () => {
                    throw new Error('observer failed');
                }),
            /observer failed/,
        );
        assert.equal(spawned.length, 0);
        assert.equal(globalThis.__archlensU10TargetExecutionSentinel, undefined);
        assert(!fs.existsSync(marker));
    } finally {
        delete globalThis.__archlensU10TargetExecutionSentinel;
        cp.spawn = spawn;
        syncBuiltinESMExports();
        for (const { child } of spawned) if (child.exitCode === null && child.signalCode === null) child.kill();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
