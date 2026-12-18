'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openEngine, rust } = require('arch-engine/engine');
const { snapshotFromFiles } = require('arch-engine/snapshot');
const { validateConfig } = require('../dist/core/config');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');
const { checkReport } = require('../dist/report/check');
const { parseReportFile } = require('../dist/report/file');
const { reportFacts } = require('../dist/report/facts');
const { buildBoxScopes, buildCallSideIndex, checkPictureArrowCall } = require('../dist/report/call-check');
const { resolveReport } = require('../dist/report/resolve');
const { formatStrictArrowSummary, renderReportTextWithLedger } = require('../dist/report/text');
const { preloadTreeSitterRuntimes } = require('../dist/cli/tree-sitter-loader');
const { getRustParser } = require('../dist/rust/modules');

const BASE_REV = 'a'.repeat(40);
const HEAD_REV = 'b'.repeat(40);

async function buildBundle(files, title) {
    return assembleReviewBundle(
        { ...snapshotFromText(files, 'Base'), revision: BASE_REV },
        { ...snapshotFromText(files, 'Head'), revision: HEAD_REV },
        { config: validateConfig({}), title },
    );
}

function reportHeader(data, title) {
    return [
        'format: archlens-report/1',
        `baseRevision: ${data.review.base.revision}`,
        `headRevision: ${data.review.head.revision}`,
        `fingerprint: ${data.review.fingerprint}`,
        `title: ${title}`,
    ];
}

function reportDoc(data, title, lanes, boxes, arrows) {
    return parseReportFile(
        [
            ...reportHeader(data, title),
            'lanes:',
            ...lanes.map(
                ({ id, label, file, lines = '1' }) =>
                    `  - { id: ${id}, label: ${label}, anchor: { at: head, file: ${file}, lines: "${lines}" } }`,
            ),
            'pictures:',
            '  - id: p',
            '    side: head',
            `    title: ${title}`,
            '    boxes:',
            ...boxes.map(({ id, lane, file, symbol, lines, title: boxTitle = id }) => {
                const anchor = symbol ? `symbol: ${file}#${symbol}` : `file: ${file}, lines: "${lines}"`;
                return `      - { id: ${id}, lane: ${lane}, title: ${boxTitle}, anchors: [{ at: head, ${anchor} }] }`;
            }),
            '    arrows:',
            ...arrows.map(
                ({ id, from, to, file, line }) =>
                    `      - { id: ${id}, from: ${from}, to: ${to}, kind: call, anchors: [{ at: head, file: ${file}, lines: "${line}" }] }`,
            ),
        ].join('\n'),
    );
}

function lineOf(files, file, statement) {
    const lines = files[file].split('\n');
    const matches = lines.flatMap((line, index) => (line === statement ? [index + 1] : []));
    assert.equal(matches.length, 1, `${file} must contain one ${statement}`);
    return matches[0];
}

function arrowProof(result, arrowId) {
    const picture = result.model.pictures.find((candidate) => candidate.id === 'p');
    return picture.elements.find((element) => element.id === arrowId).arrowProof;
}

function arrowFinding(result, arrowId, level) {
    return result.findings.some((finding) => finding.level === level && finding.what === `p/arrow ${arrowId}`);
}

test('Python resolved calls pass strict and print Python counts beside Rust', async () => {
    const files = {
        'pkg/caller.py': [
            'from dataclasses import dataclass',
            'from .primitives import binding_trial',
            'import pkg.mod as m',
            'import pkg.a',
            'import pkg.b',
            'def identity(value): return value',
            '@identity',
            'def decorated(): return 1',
            '@dataclass',
            'class Cfg:',
            '    count: int = 0',
            'def exercise():',
            '    config = {"name": "caller"}',
            '    binding_trial()',
            '    m.run()',
            '    pkg.a.plain()',
            '    decorated()',
            '    Cfg()',
            '',
        ].join('\n'),
        'pkg/primitives/__init__.py': 'from .cues import binding_trial\n',
        'pkg/primitives/cues.py': 'def binding_trial(): return 1\n',
        'pkg/mod.py': 'def run(): return 1\n',
        'pkg/a.py': 'def plain(): return 1\n',
        'pkg/b.py': 'def other(): return 1\n',
        'crates/app/src/lib.rs': [
            'pub mod target;',
            'pub fn rust_caller() {',
            '    crate::target::rust_target();',
            '}',
            '',
        ].join('\n'),
        'crates/app/src/target.rs': 'pub fn rust_target() {}\n',
    };
    const data = await buildBundle(files, 'Python Resolved Calls');
    const preloaded = await preloadTreeSitterRuntimes(['python']);
    assert.deepEqual(preloaded.unavailableLanguages, {});
    const rustParser = await getRustParser();
    const options = { ...preloaded, rustParser, cache: false };
    const doc = reportDoc(
        data,
        'Python Resolved Calls',
        [
            { id: 'py', label: 'Python', file: 'pkg/caller.py', lines: '12' },
            { id: 'rs', label: 'Rust', file: 'crates/app/src/lib.rs', lines: '2' },
        ],
        [
            { id: 'py-caller', lane: 'py', file: 'pkg/caller.py', symbol: 'exercise' },
            { id: 'py-cue', lane: 'py', file: 'pkg/primitives/cues.py', symbol: 'binding_trial' },
            { id: 'py-module', lane: 'py', file: 'pkg/mod.py', symbol: 'run' },
            { id: 'py-a', lane: 'py', file: 'pkg/a.py', symbol: 'plain' },
            { id: 'py-decorated-target', lane: 'py', file: 'pkg/caller.py', symbol: 'decorated' },
            { id: 'py-cfg', lane: 'py', file: 'pkg/caller.py', symbol: 'Cfg' },
            { id: 'rs-caller', lane: 'rs', file: 'crates/app/src/lib.rs', symbol: 'rust_caller' },
            { id: 'rs-target', lane: 'rs', file: 'crates/app/src/target.rs', symbol: 'rust_target' },
        ],
        [
            { id: 'py-relative', from: 'py-caller', to: 'py-cue', file: 'pkg/caller.py', line: 14 },
            { id: 'py-alias', from: 'py-caller', to: 'py-module', file: 'pkg/caller.py', line: 15 },
            { id: 'py-package-chain', from: 'py-caller', to: 'py-a', file: 'pkg/caller.py', line: 16 },
            { id: 'py-decorated', from: 'py-caller', to: 'py-decorated-target', file: 'pkg/caller.py', line: 17 },
            { id: 'py-class', from: 'py-caller', to: 'py-cfg', file: 'pkg/caller.py', line: 18 },
            {
                id: 'rs-call',
                from: 'rs-caller',
                to: 'rs-target',
                file: 'crates/app/src/lib.rs',
                line: 3,
            },
        ],
    );

    const strict = resolveReport(doc, data, { ...options, strict: true });
    assert.equal(strict.ok, true);
    for (const id of ['py-relative', 'py-alias', 'py-package-chain', 'py-decorated', 'py-class']) {
        const proof = arrowProof(strict, id);
        assert.equal(proof.proof, 'syntactic-python');
        assert.equal(proof.matchedSites, 1);
        assert.match(proof.proofDetail, /syntactic \(Python\)/);
        assert.ok(arrowFinding(strict, id, 'pass'));
    }
    assert.equal(arrowProof(strict, 'rs-call').proof, 'syntactic-rust');
    assert.equal(strict.strictArrowCounts.syntactic.python, 5);
    assert.equal(strict.strictArrowCounts.syntactic.rust, 1);
    assert.match(formatStrictArrowSummary(strict.strictArrowCounts), /5 syntactic \(Python\)/);
    assert.match(formatStrictArrowSummary(strict.strictArrowCounts), /1 syntactic \(Rust\)/);
    const { text } = renderReportTextWithLedger(strict.model);
    assert.match(text, /\n {2}5 syntactic \(Python\)\n/);
    assert.match(text, /\n {2}1 syntactic \(Rust\)\n/);
});

test('Python refused calls keep their reason and make strict fail', async () => {
    const files = {
        'pkg/refused.py': [
            'from pkg.reassigned_target import fn',
            'from pkg.conditional import conditional',
            'from pkg.ambiguous_defs import duplicate',
            'from pkg.roots import root_pick',
            'import requests',
            'from pkg.good_target import good',
            'fn = wrap(fn)',
            'def governs(path): return path',
            'class CallSites:',
            '    def dispatch(self, obj):',
            '        self.m()',
            '        obj.m()',
            '    def comprehension(self, rules, path):',
            '        return [governs(path) for _, governs in rules]',
            '    def call_star(self): return star_fn()',
            '    def call_reassigned(self): return fn()',
            '    def call_conditional(self): return conditional()',
            '    def call_ambiguous_defs(self): return duplicate()',
            '    def call_ambiguous_roots(self): return root_pick()',
            '    def call_external(self): return requests.get()',
            '    def call_name_only(self): return name_only()',
            '    def call_good(self): return good()',
            '',
        ].join('\n'),
        'pkg/star_caller.py': [
            'from pkg.star_target import *',
            'class CallSites:',
            '    def call_star(self): return star_fn()',
            '',
        ].join('\n'),
        'pkg/star_target.py': 'def star_fn(): return 1\n',
        'pkg/reassigned_target.py': 'def fn(): return 1\n',
        'pkg/conditional.py': [
            'from typing import TYPE_CHECKING',
            'if TYPE_CHECKING:',
            '    def conditional(): return 1',
            '',
        ].join('\n'),
        'pkg/ambiguous_defs.py': ['def duplicate(): return 1', 'def duplicate(): return 2', ''].join('\n'),
        'pkg/roots.py': 'def root_pick(): return 1\n',
        'src/pkg/roots.py': 'def root_pick(): return 2\n',
        'pkg/method_target.py': 'def m(): return 1\n',
        'pkg/name_only_target.py': 'def name_only(): return 1\n',
        'pkg/good_target.py': 'def good(): return 1\n',
    };
    const data = await buildBundle(files, 'Python Refused Calls');
    const preloaded = await preloadTreeSitterRuntimes(['python']);
    assert.deepEqual(preloaded.unavailableLanguages, {});
    const options = { ...preloaded, cache: false };
    const source = (symbol, file = 'pkg/refused.py') => ({
        id: `from-${symbol}`,
        lane: 'py',
        file,
        symbol: `CallSites.${symbol}`,
    });
    const targets = [
        { id: 'method-target', lane: 'py', file: 'pkg/method_target.py', symbol: 'm' },
        { id: 'governs-target', lane: 'py', file: 'pkg/refused.py', symbol: 'governs' },
        { id: 'star-target', lane: 'py', file: 'pkg/star_target.py', symbol: 'star_fn' },
        { id: 'fn-target', lane: 'py', file: 'pkg/reassigned_target.py', symbol: 'fn' },
        { id: 'conditional-target', lane: 'py', file: 'pkg/conditional.py', symbol: 'conditional' },
        { id: 'duplicate-target', lane: 'py', file: 'pkg/ambiguous_defs.py', lines: '1-2' },
        { id: 'roots-target', lane: 'py', file: 'pkg/roots.py', symbol: 'root_pick' },
        { id: 'name-only-target', lane: 'py', file: 'pkg/name_only_target.py', symbol: 'name_only' },
        { id: 'good-target', lane: 'py', file: 'pkg/good_target.py', symbol: 'good' },
    ];
    const call = (id, symbol, to, statement, file = 'pkg/refused.py') => ({
        id,
        from: `from-${symbol}`,
        to,
        file,
        line: lineOf(files, file, statement),
    });
    const doc = reportDoc(
        data,
        'Python Refused Calls',
        [{ id: 'py', label: 'Python', file: 'pkg/refused.py', lines: '10-22' }],
        [
            source('dispatch'),
            source('comprehension'),
            source('call_star', 'pkg/star_caller.py'),
            source('call_reassigned'),
            source('call_conditional'),
            source('call_ambiguous_defs'),
            source('call_ambiguous_roots'),
            source('call_external'),
            source('call_name_only'),
            source('call_good'),
            ...targets,
        ],
        [
            call('self-dispatch', 'dispatch', 'method-target', '        self.m()'),
            call('object-dispatch', 'dispatch', 'method-target', '        obj.m()'),
            call(
                'comprehension-shadow',
                'comprehension',
                'governs-target',
                '        return [governs(path) for _, governs in rules]',
            ),
            call(
                'star-import',
                'call_star',
                'star-target',
                '    def call_star(self): return star_fn()',
                'pkg/star_caller.py',
            ),
            call('reassigned', 'call_reassigned', 'fn-target', '    def call_reassigned(self): return fn()'),
            call(
                'conditional',
                'call_conditional',
                'conditional-target',
                '    def call_conditional(self): return conditional()',
            ),
            call(
                'ambiguous-definitions',
                'call_ambiguous_defs',
                'duplicate-target',
                '    def call_ambiguous_defs(self): return duplicate()',
            ),
            call(
                'ambiguous-roots',
                'call_ambiguous_roots',
                'roots-target',
                '    def call_ambiguous_roots(self): return root_pick()',
            ),
            call('external', 'call_external', 'good-target', '    def call_external(self): return requests.get()'),
            call('name-only', 'call_name_only', 'name-only-target', '    def call_name_only(self): return name_only()'),
            call('good-call', 'call_good', 'good-target', '    def call_good(self): return good()'),
        ],
    );

    const inspected = resolveReport(doc, data, options);
    assert.equal(
        inspected.ok,
        true,
        inspected.findings
            .filter((finding) => finding.level === 'fail')
            .map((finding) => `${finding.what}: ${finding.message}`)
            .join('; '),
    );
    const strict = resolveReport(doc, data, { ...options, strict: true });
    assert.equal(strict.ok, false);
    for (const [id, reason] of [
        ['self-dispatch', 'dispatch'],
        ['object-dispatch', 'dispatch'],
        ['comprehension-shadow', 'dynamic'],
        ['star-import', 'star-import'],
        ['reassigned', 'reassigned'],
        ['conditional', 'conditional-import'],
        ['ambiguous-definitions', 'ambiguous'],
        ['ambiguous-roots', 'ambiguous'],
        ['external', 'external'],
        ['name-only', 'unresolved'],
    ]) {
        const proof = arrowProof(inspected, id);
        assert.equal(proof.proof, 'not-checked', id);
        assert.equal(proof.reason, reason, id);
        assert.ok(strict.findings.some((finding) => finding.level === 'unknown' && finding.what === `p/arrow ${id}`));
    }
    assert.equal(arrowProof(inspected, 'good-call').proof, 'syntactic-python');
    assert.ok(arrowFinding(strict, 'good-call', 'pass'));
});

test('Python call arrows on non-call syntax fault', async () => {
    const files = {
        'pkg/caller.py': [
            'from .primitives import binding_trial',
            'def exercise():',
            '    config = {"name": "caller"}',
            '    binding_trial()',
            '',
        ].join('\n'),
        'pkg/primitives/__init__.py': 'from .cues import binding_trial\n',
        'pkg/primitives/cues.py': 'def binding_trial(): return 1\n',
    };
    const data = await buildBundle(files, 'Python Non-Call Fault');
    const preloaded = await preloadTreeSitterRuntimes(['python']);
    assert.deepEqual(preloaded.unavailableLanguages, {});
    const doc = reportDoc(
        data,
        'Python Non-Call Fault',
        [{ id: 'py', label: 'Python', file: 'pkg/caller.py', lines: '2' }],
        [
            { id: 'caller', lane: 'py', file: 'pkg/caller.py', symbol: 'exercise' },
            { id: 'target', lane: 'py', file: 'pkg/primitives/cues.py', symbol: 'binding_trial' },
        ],
        [{ id: 'dict-fault', from: 'caller', to: 'target', file: 'pkg/caller.py', line: 3 }],
    );

    const checked = checkReport(doc, reportFacts(data), { ...preloaded, cache: false });
    const arrow = checked.doc.pictures[0].arrows[0];
    const proof = checked.pictures.get(checked.doc.pictures[0]).arrowProofs.get(arrow);
    assert.equal(proof.proof, 'fault');
    assert.ok(checked.findings.some((finding) => finding.level === 'fail' && finding.what === 'p/arrow dict-fault'));
});

test('Rust aliases and crate paths resolve while dispatch and zero-site anchors stay distinct', async () => {
    const rustParser = await getRustParser();
    const files = {
        'crates/app/src/lib.rs': [
            'pub mod target;',
            'use crate::target::target_fn as alias;',
            'pub struct Worker;',
            'impl Worker { pub fn method(&self) {} }',
            'pub fn caller(worker: &Worker) {',
            '    alias();',
            '    crate::target::target_fn();',
            '    worker.method();',
            '    let value = 1;',
            '}',
            '',
        ].join('\n'),
        'crates/app/src/target.rs': 'pub fn target_fn() {}\n',
    };
    const engine = openEngine(snapshotFromFiles(files, 'rust-parity'), {
        providers: [rust({ parser: rustParser })],
    });
    const index = buildCallSideIndex(engine, 'head');
    const picture = {
        id: 'p',
        side: 'head',
        boxes: [
            { id: 'caller', lane: 'rs', title: 'caller', anchors: [] },
            { id: 'target', lane: 'rs', title: 'target_fn', anchors: [] },
        ],
        arrows: [
            { id: 'alias', from: 'caller', to: 'target', kind: 'call' },
            { id: 'crate-path', from: 'caller', to: 'target', kind: 'call' },
            { id: 'method', from: 'caller', to: 'target', kind: 'call' },
            { id: 'zero-site', from: 'caller', to: 'target', kind: 'call' },
        ],
    };
    const scopes = buildBoxScopes(
        picture,
        new Map([
            ['caller', [{ side: 'head', file: 'crates/app/src/lib.rs', line: 5, endLine: 10 }]],
            ['target', [{ side: 'head', file: 'crates/app/src/target.rs', line: 1, endLine: 1 }]],
        ]),
        index,
    );
    const check = (arrowIndex, line) =>
        checkPictureArrowCall(
            picture.arrows[arrowIndex],
            'caller',
            'target',
            [{ side: 'head', file: 'crates/app/src/lib.rs', line, endLine: line }],
            index,
            scopes,
        );

    for (const [arrowIndex, line] of [
        [0, 6],
        [1, 7],
    ]) {
        const resolved = check(arrowIndex, line);
        assert.equal(resolved.proof.proof, 'syntactic-rust');
        assert.equal(resolved.findingLevel, 'pass');
        assert.equal(resolved.proof.matchedSites, 1);
    }
    const method = check(2, 8);
    assert.equal(method.proof.proof, 'not-checked');
    assert.equal(method.proof.reason, 'dispatch');
    assert.equal(method.findingLevel, 'warn');
    const zeroSite = check(3, 9);
    assert.equal(zeroSite.proof.proof, 'fault');
    assert.equal(zeroSite.findingLevel, 'fail');
});
