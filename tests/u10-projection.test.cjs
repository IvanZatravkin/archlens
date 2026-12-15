'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { idOf, projectDeclarations } = require('../dist/core/project-declarations');

const span = (file, start, end, line) => ({
    file,
    start,
    end,
    line,
    endLine: line,
    column: 1,
    endColumn: end - start + 1,
});
const ref = (file, start, kind, name, qualifiedName) => ({ file, start, kind, name, qualifiedName });
const declaration = (identity, line, extra = {}) => ({
    ref: identity,
    location: span(identity.file, identity.start, identity.start + 8, line),
    signature: `${identity.name}(): ${line}`,
    signatureEvidence: [
        {
            location: span(identity.file, identity.start, identity.start + 8, line),
            basis: 'declared',
            status: 'available',
        },
    ],
    fingerprint: `fingerprint-${line}`,
    ...extra,
});
const emptyFacts = (overrides = {}) => ({
    modules: [],
    declarations: [],
    moduleSites: [],
    symbolSites: [],
    dynamicBoundaries: [],
    diagnostics: [],
    ...overrides,
});

test('projects overloads to stable logical IDs and retains merged signatures, locations, flags, and fingerprint evidence', () => {
    const first = ref('src/api.ts', 10, 'function', 'open', 'open'),
        overload = ref('src/api.ts', 40, 'function', 'open', 'open');
    const firstDecl = declaration(first, 1, { callable: true });
    const overloadDecl = declaration(overload, 3, { callable: true, component: true });
    const facts = emptyFacts({ declarations: [firstDecl, overloadDecl] });

    const {
        nodes: [node],
    } = projectDeclarations(facts, { files: {} });

    assert.equal(idOf(first), idOf(overload));
    assert.equal(node.id, 'src/api.ts#function:open');
    assert.equal(node.signature, 'open(): 1\nopen(): 3');
    assert.deepEqual(
        node.signatureEvidence.map((item) => [item.location.line, item.location.start]),
        [
            [1, 10],
            [3, 40],
        ],
    );
    assert.deepEqual(node.location, { ...span('src/api.ts', 10, 18, 1), endLine: 3, endColumn: 9, end: 48 });
    assert.equal(node.fingerprint, crypto.createHash('sha256').update('fingerprint-1fingerprint-3').digest('hex'));
    assert.equal(node.callable, true);
    assert.equal(node.component, true);

    node.signatureEvidence[0].location.line = 999;
    assert.equal(firstDecl.signatureEvidence[0].location.line, 1);
});

test('preserves file nodes, owner identity, declaration policy flags, and module-export metadata', () => {
    const file = 'tests/generated/api.test.ts',
        owner = ref(file, 0, 'class', 'Widget', 'Widget'),
        member = ref(file, 30, 'method', 'render', 'Widget.render'),
        typed = ref('src/model.ts', 0, 'interface', 'Model', 'Model');
    const source = 'export class Widget {}\n';
    const { nodes, files } = projectDeclarations(
        emptyFacts({
            declarations: [
                declaration(owner, 1),
                declaration(member, 2, { owner, component: true, callable: true }),
                declaration(typed, 1, { typeOnly: true }),
            ],
            modules: [
                {
                    file,
                    lines: 4,
                    semanticFingerprint: 'module-fp',
                    exports: [
                        { name: 'Widget', target: owner, signature: 'class Widget' },
                        { name: 'opaque', signature: null },
                    ],
                },
            ],
        }),
        { files: { [file]: source } },
    );

    const fileNode = nodes.find((node) => node.id === `${file}#file`),
        widget = nodes.find((node) => node.id === 'tests/generated/api.test.ts#class:Widget'),
        render = nodes.find((node) => node.id === 'tests/generated/api.test.ts#method:Widget.render'),
        model = nodes.find((node) => node.id === 'src/model.ts#interface:Model');
    assert.equal(fileNode.kind, 'file');
    assert.equal(fileNode.name, 'api.test.ts');
    assert.equal(fileNode.fingerprint, 'module-fp');
    assert.equal(fileNode.test, true);
    assert.equal(fileNode.generated, true);
    assert.deepEqual(fileNode.location, { file, line: 1, endLine: 4, column: 1 });
    assert.equal(widget.ownerId, fileNode.id);
    assert.equal(widget.exported, true);
    assert.equal(widget.test, true);
    assert.equal(widget.generated, true);
    assert.equal(render.ownerId, widget.id);
    assert.equal(render.component, true);
    assert.equal(render.callable, true);
    assert.equal(model.ownerId, undefined);
    assert.equal(model.typeOnly, true);
    assert.equal(model.callable, undefined);
    assert.deepEqual(files, [
        {
            path: file,
            hash: crypto.createHash('sha256').update(source).digest('hex'),
            semanticHash: 'module-fp',
            lines: 4,
            exports: { Widget: 'class Widget', opaque: null },
            test: true,
            generated: true,
        },
    ]);
});

test('consumes injected idOf key across declarations, owners, and exports, and merges overloaded export signatures', () => {
    const file = 'spec/overloaded.ts',
        cls = ref(file, 0, 'class', 'Box', 'Box'),
        method = ref(file, 20, 'method', 'size', 'Box.size'),
        fn1 = ref(file, 50, 'function', 'format', 'format'),
        fn2 = ref(file, 90, 'function', 'format', 'format'),
        unavail = ref(file, 130, 'function', 'broken', 'broken');
    const customIdOf = (item) => `custom:${item.file}::${item.kind}::${item.qualifiedName}`;
    const source = 'export function format(x: number): number;\n';

    const { nodes, files } = projectDeclarations(
        emptyFacts({
            declarations: [
                declaration(cls, 1),
                declaration(method, 2, { owner: cls }),
                declaration(fn1, 3, { callable: true }),
                declaration(fn2, 4, { callable: true }),
                declaration(unavail, 5, { callable: true }),
            ],
            modules: [
                {
                    file,
                    lines: 6,
                    semanticFingerprint: 'fp-overloaded',
                    exports: [
                        { name: 'format', target: fn1, signature: '(x: number) => number' },
                        { name: 'format', target: fn2, signature: '(x: string) => string' },
                        { name: 'broken', target: unavail, signature: '(x: any) => any' },
                        { name: 'broken', target: unavail, signature: null },
                    ],
                },
            ],
        }),
        { files: { [file]: source } },
        customIdOf,
        { tests: ['spec/**'], generated: ['dist/**'] },
    );

    const box = nodes.find((node) => node.id === customIdOf(cls));
    const size = nodes.find((node) => node.id === customIdOf(method));
    const format = nodes.find((node) => node.id === customIdOf(fn1));
    assert.ok(box);
    assert.equal(size.ownerId, customIdOf(cls));
    assert.equal(format.exported, true);
    assert.equal(format.test, true);
    assert.equal(format.generated, false);
    assert.deepEqual(files[0].exports, {
        format: '(x: number) => number\n(x: string) => string',
        broken: null,
    });
});

test('fails explicitly when a module source text is missing from the snapshot', () => {
    assert.throws(
        () =>
            projectDeclarations(
                emptyFacts({
                    modules: [{ file: 'src/missing.ts', lines: 1, semanticFingerprint: 'fp', exports: [] }],
                }),
                { files: {} },
            ),
        /Missing captured source text/,
    );
});
