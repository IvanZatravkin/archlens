const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    DEFAULT_TEST_CONCURRENCY,
    STATIC_CONCURRENCY,
    STATIC_STEPS,
    browserPython,
    main,
    resolveTestConcurrency,
    runCheckFast,
    runCheckFull,
} = require('../scripts/check-fast.cjs');

const { checkSource, extractRegistrationKeys, production } = require('../scripts/check-rust-boundaries.cjs');

test('resolveTestConcurrency defaults to 4 and validates ARCHLENS_TEST_CONCURRENCY', () => {
    assert.equal(DEFAULT_TEST_CONCURRENCY, 4);
    assert.equal(resolveTestConcurrency({}), 4);
    assert.equal(resolveTestConcurrency({ ARCHLENS_TEST_CONCURRENCY: '   ' }), 4);
    assert.equal(resolveTestConcurrency({ ARCHLENS_TEST_CONCURRENCY: ' 2 ' }), 2);
    for (const bad of ['0', '-1', '1.5', 'abc']) {
        assert.throws(
            () => resolveTestConcurrency({ ARCHLENS_TEST_CONCURRENCY: bad }),
            /Invalid ARCHLENS_TEST_CONCURRENCY/,
        );
    }
});

test('runCheckFast bounds static steps to 2 at a time and caps node --test concurrency', async () => {
    let active = 0;
    let maxStaticActive = 0;
    const calls = [];
    const logs = [];

    const passed = await runCheckFast({
        env: {},
        log: (line) => logs.push(line),
        runStep: async (label, command, args) => {
            calls.push({ label, command, args });
            if (label !== 'node tests') {
                active++;
                maxStaticActive = Math.max(maxStaticActive, active);
                await new Promise((resolve) => setTimeout(resolve, 15));
                active--;
            }
            return true;
        },
    });

    assert.equal(passed, true);
    assert.equal(STATIC_CONCURRENCY, 2);
    assert.equal(maxStaticActive, 2);
    assert.deepEqual(STATIC_STEPS, [
        'format:check',
        'lint',
        'lint:architecture',
        'lint:rust-boundaries',
        'lint:source-size',
        'check:context',
        'build',
    ]);
    assert.deepEqual(
        calls.slice(0, STATIC_STEPS.length).map((call) => call.label),
        STATIC_STEPS,
    );
    const testCall = calls[STATIC_STEPS.length];
    assert.equal(testCall.label, 'node tests');
    assert.equal(testCall.args[0], '--test');
    assert.equal(testCall.args[1], '--test-concurrency=4');
    const tagsCall = calls[STATIC_STEPS.length + 1];
    assert.equal(tagsCall.label, 'check:tags');
    assert.deepEqual(tagsCall.args, ['run', 'check:tags']);
    assert.match(logs.at(-1), /^check:fast passed in /);

    const overrideCalls = [];
    await runCheckFast({
        env: { ARCHLENS_TEST_CONCURRENCY: '2' },
        log: () => {},
        runStep: async (label, command, args) => {
            overrideCalls.push({ label, command, args });
            return true;
        },
    });
    const overrideTestCall = overrideCalls.find((call) => call.label === 'node tests');
    assert.equal(overrideTestCall.command, process.execPath);
    assert.equal(overrideTestCall.args[1], '--test-concurrency=2');
    assert.deepEqual(overrideCalls.find((call) => call.label === 'check:tags')?.args, ['run', 'check:tags']);

    const formatFailureCalls = [];
    const formatFailed = await runCheckFast({
        env: {},
        log: (line) => formatFailureCalls.push(line),
        runStep: async (label) => {
            formatFailureCalls.push(label);
            return label !== 'format:check';
        },
    });
    assert.equal(formatFailed, false);
    assert.ok(formatFailureCalls.includes('node tests'));
    assert.ok(formatFailureCalls.includes('check:tags'));
    assert.match(formatFailureCalls.at(-2), /^check:fast failed in \d+\.\d+s$/);
    assert.equal(formatFailureCalls.at(-1), 'check:fast issues: format:check failed');

    const sourceSizeFailureLogs = [];
    const sourceSizePassed = await runCheckFast({
        env: {},
        log: (line) => sourceSizeFailureLogs.push(line),
        runStep: async (label) => label !== 'lint:source-size',
    });
    assert.equal(sourceSizePassed, false);
    assert.ok(sourceSizeFailureLogs.includes('lint:source-size failed'));
    assert.ok(sourceSizeFailureLogs.includes('node tests passed'));
    assert.ok(sourceSizeFailureLogs.includes('check:tags passed'));

    const buildFailureLogs = [];
    const exitCode = await main({
        env: {},
        log: (line) => buildFailureLogs.push(line),
        runStep: async (label) => {
            buildFailureLogs.push(label);
            return label !== 'build';
        },
    });
    assert.equal(exitCode, 1);
    assert.ok(!buildFailureLogs.includes('node tests'));
    assert.ok(!buildFailureLogs.includes('check:tags'));
    assert.ok(buildFailureLogs.includes('node tests blocked by prerequisite: build (failed)'));
    assert.ok(buildFailureLogs.includes('check:tags blocked by prerequisite: build (failed)'));
    assert.match(buildFailureLogs.at(-2), /^check:fast failed in \d+\.\d+s$/);
    assert.equal(buildFailureLogs.at(-1), 'check:fast issues: build failed, node tests blocked, check:tags blocked');
});

test('runCheckFull continues independent checks and orders browser prerequisites', async () => {
    const calls = [];
    const logs = [];
    const passed = await runCheckFull({
        log: (line) => logs.push(line),
        runStep: async (label) => {
            calls.push(label);
            if (label === 'execution-examples') throw new Error('no execution');
            return label !== 'format:check';
        },
    });
    assert.equal(passed, false);
    assert.ok(calls.includes('node tests'));
    assert.ok(calls.includes('workspace-examples'));
    assert.ok(calls.indexOf('workspace-examples') < calls.indexOf('serve-browser'));
    assert.ok(calls.includes('query-bars-fixture'));
    assert.ok(calls.indexOf('query-bars-fixture') < calls.indexOf('query-bars-browser'));
    assert.ok(logs.includes('execution-examples failed: no execution'));
    assert.ok(!calls.includes('execution-browser'));
    assert.ok(logs.includes('execution-browser blocked by prerequisite: execution-examples (failed)'));
    assert.ok(logs.includes('format:check failed'));
    assert.ok(logs.includes('lint:source-size passed'));

    const sourceSizeFailureLogs = [];
    const sourceSizePassed = await runCheckFull({
        log: (line) => sourceSizeFailureLogs.push(line),
        runStep: async (label) => label !== 'lint:source-size',
    });
    assert.equal(sourceSizePassed, false);
    assert.ok(sourceSizeFailureLogs.includes('lint:source-size failed'));
});

function createRustBoundaryLists() {
    const lists = [
        {
            name: 'sections',
            file: 'report/src/sections/mod.rs',
            modules: new Set(['frame', 'bars']),
            keys: new Map([
                ['frame', 'frame'],
                ['barPicture', 'bars'],
            ]),
            fields: new Map([
                ['frame', 'frame'],
                ['bar_picture', 'bars'],
            ]),
            variants: new Set(['Frame', 'Bars']),
        },
        {
            name: 'formats',
            file: 'core/src/format_list.rs',
            modFile: 'inputs/src/formats/mod.rs',
            modules: new Set(['gates', 'runtime']),
            keys: new Map([['gate-alias', 'gates']]),
            fields: new Map(),
            variants: new Set(),
        },
        {
            name: 'steps',
            file: 'query/src/query/steps/mod.rs',
            modules: new Set(['limit']),
            keys: new Map([['limit', 'limit']]),
            fields: new Map(),
            variants: new Set(['Limit']),
        },
        {
            name: 'sources',
            file: 'evidence/src/lib.rs',
            modules: new Set(['history', 'cpu']),
            keys: new Map([['git-history', 'history']]),
            fields: new Map(),
            variants: new Set(),
        },
    ];
    return lists;
}

function assertRustBoundarySourceCases(lists) {
    const runSource = (file, code) => {
        const hits = [];
        checkSource(file, production(code), lists, (f, rule) => hits.push(`${f}: ${rule}`));
        return hits;
    };
    const cases = [
        ['cli/src/cmd.rs', 'fn f() { load_inputs_from_manifest(); }', /load_cli_bundle_inputs/],
        ['cli/src/cmd.rs', 'fn f() { evidence::engine(); }', /open_engine/],
        ['pictures/src/layout.rs', 'fn f() { SidecarMark { id: 1 }; }', /pictures\/src\/adapters\//],
        ['query/src/query.rs', 'fn f(k: &str) { match k { "limit" => 1, _ => 0 } }', /manual steps name dispatch/],
        ['query/src/attach.rs', 'fn f(k: &str) { k == "git-history" }', /manual sources name dispatch/],
        ['report/src/lib.rs', 'use sections::frame::Model;', /private sections import/],
        ['report/src/sections/mod.rs', 'pub mod frame;', /keep registered feature modules private/],
        [
            'report/src/lib.rs',
            'fn f() { match s { Section::Frame => 1, Section::Bars => 2 } }',
            /manual sections variant dispatch/,
        ],
        ['report/src/lib.rs', 'fn f(model: &M) { let _ = &model.bar_picture; }', /direct section read/],
        [
            'report/src/lib.rs',
            'fn f(k: &str) { match k { "barPicture" => 1, _ => 0 } }',
            /manual sections name dispatch/,
        ],
        [
            'report/src/sections/mod.rs',
            'macro_rules! sections { ($($v:ident)*) => { match self { $(Self::$v => 1,)* _ => 0 } }; }',
            /wildcard or named catch-all.*_ =>/,
        ],
        [
            'report/src/sections/mod.rs',
            'macro_rules! sections { ($($v:ident)*) => { match self { $(Self::$v => 1,)* other => 0 } }; }',
            /wildcard or named catch-all.*other =>/,
        ],
        [
            'report/src/sections/mod.rs',
            'macro_rules! sections { ($($v:ident)*) => { match self { $(Self::$v => 1,)* _other => 0 } }; }',
            /wildcard or named catch-all.*_other =>/,
        ],
        [
            'report/src/sections/mod.rs',
            'macro_rules! sections { ($($v:ident)*) => { match self { $(Self::$v => 1,)*other => 0 } }; }',
            /wildcard or named catch-all.*other =>/,
        ],
        ['report/src/sections/bars/mod.rs', 'use super::frame;', /sibling feature import.*super::frame/],
        ['report/src/sections/bars/mod.rs', 'use super:: /* x */ frame;', /sibling feature import.*super::frame/],
        ['report/src/sections/bars/mod.rs', 'use super::{other, frame};', /sibling feature import.*frame/],
        ['report/src/sections/bars/html.rs', 'use super::super::{frame, other};', /sibling feature import.*frame/],
        ['report/src/lib.rs', '#[path = "other.rs"] mod other;', /avoid #\[path = \.\.\.\] module bypasses/],
        [
            'report/src/lib.rs',
            '#[cfg_attr(unix, path = "unix.rs")] mod imp;',
            /avoid #\[path = \.\.\.\] module bypasses/,
        ],
        ['cli/src/inputs.rs', 'fn f() { load_inputs_from_manifest(); }', null],
        ['pictures/src/adapters/svg.rs', 'fn f() { SidecarMark { id: 1 }; }', null],
        ['report/src/sections/mod.rs', 'fn f(x: Option<u8>) { match x { Some(v) => v, other => other } }', null],
        [
            'report/src/sections/mod.rs',
            'macro_rules! sections { ($($v:ident)*) => { match self { $(Self::$v => 1,)* true => 2 } }; }',
            null,
        ],
        ['report/src/sections/bars/mod.rs', 'use super::{Capture, other::{frame}, frame_utils};', null],
        ['inputs/src/formats/gates/mod.rs', 'use archlens_core::runtime;', null],
        ['inputs/src/formats/gates/mod.rs', 'use crate::runtime as parser;', /sibling feature import/],
        ['inputs/src/formats/gates/mod.rs', 'use super::runtime as parser;', /sibling feature import/],
        ['inputs/src/formats/gates/mod.rs', 'fn owns(k: &str) { k == "gate-alias" }', null],
        ['inputs/src/join.rs', 'fn bypass(k: &str) { k == "gate-alias" }', /manual formats name dispatch/],
        ['report/src/lib.rs', '#[path = "t.rs"] #[cfg(test)] mod tests;', null],
        [
            'report/src/lib.rs',
            'const S: &str = "#[path = \\"x.rs\\"]"; #[cfg(test)] #[path = "t.rs"] mod tests {}',
            null,
        ],
    ];
    for (const [file, code, expected] of cases) {
        const hits = runSource(file, code);
        if (expected) {
            assert.ok(
                hits.some((h) => expected.test(h)),
                `${code} -> ${JSON.stringify(hits)}`,
            );
        } else {
            assert.deepEqual(hits, [], `${file}: ${code}`);
        }
    }
}

function assertRustBoundaryRegistrationKeys() {
    const keyCases = [
        [
            'sources',
            'alpha',
            'const F: Family = Family { kind: "a-kind", provider: "a-prov", key: JoinKey::File };',
            ['a-kind', 'a-prov'],
            null,
        ],
        [
            'sources',
            'beta',
            'const F: Family = Family { provider: "b-prov", kind: "b-kind", key: JoinKey::File };',
            ['b-prov', 'b-kind'],
            null,
        ],
        [
            'sources',
            'partial',
            'const F: Family = Family { provider: "shared", kind: "first" }; const G: Family = Family { provider: "shared", kind: KIND };',
            ['shared', 'first'],
            /every Family \{ provider, kind \}.*partial\/mod\.rs/,
        ],
        ['sources', 'empty', 'pub struct Family { provider: &str }', [], /Family \{ provider, kind \}.*empty\/mod\.rs/],
        ['formats', 'bare', 'pub(super) const KINDS: &[&str] = &[];', [], /KINDS.*bare\/mod\.rs/],
        ['formats', 'ok', 'pub(super) const KINDS: &[&str] = &["fmt-a"];', ['fmt-a'], null],
    ];
    for (const [name, id, code, expectedKeys, expectedError] of keyCases) {
        const keys = new Map();
        const hits = [];
        extractRegistrationKeys(name, 'list/mod.rs', id, production(code), keys, (f, r) => hits.push(`${f}: ${r}`));
        assert.deepEqual([...keys.keys()], expectedKeys, `${name}/${id}`);
        if (expectedError)
            assert.ok(
                hits.some((h) => expectedError.test(h)),
                `${name}/${id} -> ${JSON.stringify(hits)}`,
            );
        else assert.deepEqual(hits, [], `${name}/${id}`);
    }
}

test('check-rust-boundaries enforces rule families and preserves lookalikes', () => {
    assertRustBoundarySourceCases(createRustBoundaryLists());
    assertRustBoundaryRegistrationKeys();
});

test('browserPython prefers .cache/browser-venv/bin/python3 in checkout or worktree common root', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-venv-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const mainCheckout = path.join(dir, 'main');
    const worktree = path.join(mainCheckout, '.worktrees', 'wt');
    const wtGitDir = path.join(mainCheckout, '.git', 'worktrees', 'wt');
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${wtGitDir}\n`);
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');

    assert.equal(browserPython(mainCheckout), 'python3');
    assert.equal(browserPython(worktree), 'python3');

    const sharedVenv = path.join(mainCheckout, '.cache', 'browser-venv', 'bin', 'python3');
    fs.mkdirSync(path.dirname(sharedVenv), { recursive: true });
    fs.writeFileSync(sharedVenv, '');
    assert.equal(browserPython(mainCheckout), sharedVenv);
    assert.equal(browserPython(worktree), sharedVenv);

    const localVenv = path.join(worktree, '.cache', 'browser-venv', 'bin', 'python3');
    fs.mkdirSync(path.dirname(localVenv), { recursive: true });
    fs.writeFileSync(localVenv, '');
    assert.equal(browserPython(worktree), localVenv);
});
