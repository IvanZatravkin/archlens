const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateConfig } = require('../dist/core/config');
const { snapshotFromText } = require('../dist/review/build');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { parseReportFile } = require('../dist/report/file');
const { reportFacts } = require('../dist/report/facts');
const { checkReport } = require('../dist/report/check');
const { resolveReport } = require('../dist/report/resolve');
const { formatStrictArrowSummary, renderReportTextWithLedger } = require('../dist/report/text');
const { openReportEngine, resolveQueryAnchor, sideTreeSitterLanguages } = require('../dist/report/engine-anchor');
const { presence } = require('../dist/report/engine-symbol');
const { preloadTreeSitterRuntimes } = require('../dist/cli/tree-sitter-loader');
const { getRustParser } = require('../dist/rust/modules');

const BASE_REV = 'a'.repeat(40);
const HEAD_REV = 'b'.repeat(40);

async function buildBundle(baseFiles, headFiles, title = 'Polyglot Review') {
    const baseSnap = { ...snapshotFromText(baseFiles, 'Base'), revision: BASE_REV };
    const headSnap = { ...snapshotFromText(headFiles, 'Head'), revision: HEAD_REV };
    return assembleReviewBundle(baseSnap, headSnap, {
        config: validateConfig({}),
        title,
    });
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

function mixedLanguageFiles() {
    const tsShared = {
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
        'src/util.ts': ['export function formatId(n: number): string {', '    return String(n);', '}', ''].join('\n'),
        'src/app.ts': [
            "import { formatId } from './util';",
            '',
            'export function boot(n: number): string {',
            '    return formatId(n);',
            '}',
            '',
        ].join('\n'),
    };
    const pyCodec = ['def encode() -> int:', '    return 1', ''].join('\n');
    const goCodec = ['package srv', '', 'func decode() {}', ''].join('\n');
    const rbRunner = ['module M', '  def run_job(x)', '  end', 'end', ''].join('\n');
    const rsShared = {
        'crates/core/src/lib.rs': ['pub mod helper;', '', 'pub fn start() {', '    helper::ping();', '}', ''].join(
            '\n',
        ),
        'crates/core/src/helper.rs': ['pub fn ping() {}', ''].join('\n'),
    };
    const javaShared = [
        'package jvm;',
        '',
        'class Service {',
        '    void run() {',
        '        helper();',
        '    }',
        '    void helper() {}',
        '}',
        '',
    ].join('\n');

    const baseFiles = {
        ...tsShared,
        ...rsShared,
        'pkg/codec.py': pyCodec,
        'pkg/pack.py': [
            'class Other:',
            '    mask: int = 0',
            '',
            'class LanePack:',
            '    def pack(self) -> int:',
            '        return 1',
            '',
        ].join('\n'),
        'srv/codec.go': goCodec,
        'srv/client.go': [
            'package srv',
            '',
            'type socketClient struct {',
            '\tconn int',
            '}',
            '',
            'func (s *socketClient) read() {',
            '\tdecode()',
            '}',
            '',
        ].join('\n'),
        'lib/runner.rb': rbRunner,
        'lib/worker.rb': [
            'module M',
            '  class C',
            '    def foo',
            '      run_job(1)',
            '    end',
            '',
            '    def bare',
            '      helper',
            '    end',
            '  end',
            'end',
            '',
        ].join('\n'),
        'jvm/Service.java': javaShared,
    };

    const headFiles = {
        ...tsShared,
        ...rsShared,
        'pkg/codec.py': pyCodec,
        'pkg/pack.py': [
            'from pkg.codec import encode',
            '',
            'class Other:',
            '    mask: int = 0',
            '',
            'class LanePack:',
            '    mask: int = 1',
            '    def pack(self) -> int:',
            '        return encode()',
            '',
        ].join('\n'),
        'srv/codec.go': goCodec,
        'srv/client.go': [
            'package srv',
            '',
            'type socketClient struct {',
            '\tconn int',
            '\tbuf  []byte',
            '}',
            '',
            'func (s *socketClient) read() {',
            '\tdecode()',
            '}',
            '',
        ].join('\n'),
        'lib/runner.rb': rbRunner,
        'lib/worker.rb': [
            'module M',
            '  class C',
            '    def foo',
            '      run_job(1)',
            '    end',
            '',
            '    def bare',
            '      helper',
            '    end',
            '',
            '    def bar',
            '    end',
            '  end',
            'end',
            '',
        ].join('\n'),
        'jvm/Service.java': javaShared,
    };

    return { baseFiles, headFiles };
}

test('mixed-language acceptance: TS, Python, Go, Ruby, Rust symbols, calls, bare Ruby vs fault Python, and strict Rust footer', async () => {
    const { baseFiles, headFiles } = mixedLanguageFiles();
    const data = await buildBundle(baseFiles, headFiles, 'Polyglot Mixed Acceptance');
    const preloaded = await preloadTreeSitterRuntimes(sideTreeSitterLanguages(data, 'head'));
    const rustParser = await getRustParser();
    assert.deepEqual(preloaded.unavailableLanguages, {});

    const mixedDoc = parseReportFile(
        [
            ...reportHeader(data, 'Polyglot Mixed Acceptance'),
            'lanes:',
            '  - { id: ts-lane, label: TS, anchor: { at: head, file: src/app.ts, lines: "3" } }',
            '  - { id: py-lane, label: Python, anchor: { at: head, file: pkg/pack.py, lines: "6" } }',
            '  - { id: go-lane, label: Go, anchor: { at: head, file: srv/client.go, lines: "3" } }',
            '  - { id: rb-lane, label: Ruby, anchor: { at: head, file: lib/worker.rb, lines: "2" } }',
            '  - { id: rs-lane, label: Rust, anchor: { at: head, file: crates/core/src/lib.rs, lines: "3" } }',
            'pictures:',
            '  - id: mixed',
            '    side: head',
            '    title: Mixed Languages',
            '    boxes:',
            '      - { id: ts-app, lane: ts-lane, title: boot, anchors: [{ at: head, symbol: src/app.ts#function:boot }] }',
            '      - { id: ts-util, lane: ts-lane, title: formatId, anchors: [{ at: head, symbol: src/util.ts#function:formatId }] }',
            '      - { id: py-mask, lane: py-lane, title: LanePack.mask, marker: added, anchors: [{ at: head, symbol: pkg/pack.py#LanePack.mask }] }',
            '      - { id: py-pack, lane: py-lane, title: LanePack.pack, marker: modified, anchors: [{ at: head, symbol: pkg/pack.py#LanePack.pack }] }',
            '      - { id: py-codec, lane: py-lane, title: encode, anchors: [{ at: head, symbol: pkg/codec.py#encode }] }',
            '      - { id: go-buf, lane: go-lane, title: socketClient.buf, marker: added, anchors: [{ at: head, symbol: srv/client.go#socketClient.buf }] }',
            '      - { id: go-read, lane: go-lane, title: socketClient.read, anchors: [{ at: head, symbol: srv/client.go#socketClient.read }] }',
            '      - { id: go-decode, lane: go-lane, title: decode, anchors: [{ at: head, symbol: srv/codec.go#decode }] }',
            '      - { id: rb-bar, lane: rb-lane, title: M::C.bar, marker: added, anchors: [{ at: head, symbol: lib/worker.rb#M::C.bar }] }',
            '      - { id: rb-foo, lane: rb-lane, title: M::C.foo, anchors: [{ at: head, symbol: lib/worker.rb#M::C.foo }] }',
            '      - { id: rb-bare, lane: rb-lane, title: M::C.bare, anchors: [{ at: head, symbol: lib/worker.rb#M::C.bare }] }',
            '      - { id: rb-run, lane: rb-lane, title: M.run_job, anchors: [{ at: head, symbol: lib/runner.rb#M.run_job }] }',
            '      - { id: rs-start, lane: rs-lane, title: start, anchors: [{ at: head, file: crates/core/src/lib.rs, lines: "3-5" }] }',
            '      - { id: rs-ping, lane: rs-lane, title: ping, anchors: [{ at: head, file: crates/core/src/helper.rs, lines: "1" }] }',
            '    arrows:',
            '      - { id: ts-call, from: ts-app, to: ts-util, kind: call, anchors: [{ at: head, file: src/app.ts, lines: "4" }] }',
            '      - { id: py-call, from: py-pack, to: py-codec, kind: call, anchors: [{ at: head, file: pkg/pack.py, lines: "9" }] }',
            '      - { id: go-call, from: go-read, to: go-decode, kind: call, anchors: [{ at: head, file: srv/client.go, lines: "9" }] }',
            '      - { id: rb-call, from: rb-foo, to: rb-run, kind: call, anchors: [{ at: head, file: lib/worker.rb, lines: "4" }] }',
            '      - { id: rb-bare-call, from: rb-bare, to: rb-run, kind: call, anchors: [{ at: head, file: lib/worker.rb, lines: "8" }] }',
            '      - { id: rs-call, from: rs-start, to: rs-ping, kind: call, anchors: [{ at: head, file: crates/core/src/lib.rs, lines: "4" }] }',
        ].join('\n'),
    );

    const opts = { ...preloaded, rustParser, cache: false };
    const resolved = resolveReport(mixedDoc, data, opts);
    assert.equal(resolved.ok, true);

    for (const boxId of ['ts-app', 'py-mask', 'go-buf', 'go-read', 'rb-bar', 'rb-foo']) {
        assert.ok(
            resolved.findings.some((f) => f.level === 'pass' && f.what === `mixed/box ${boxId}`),
            `expected pass finding for mixed/box ${boxId}`,
        );
    }

    const pic = resolved.model.pictures.find((p) => p.id === 'mixed');
    const byId = new Map(pic.elements.map((el) => [el.id, el]));

    assert.equal(byId.get('ts-call').arrowProof.proof, 'verified-ts');
    assert.equal(byId.get('rs-call').arrowProof.proof, 'syntactic-rust');

    const pyProof = byId.get('py-call').arrowProof;
    assert.equal(pyProof.proof, 'syntactic-python');
    assert.match(pyProof.proofDetail, /syntactic \(Python\)/);
    assert.equal(pyProof.matchedSites, 1);
    assert.ok(resolved.findings.some((f) => f.level === 'pass' && f.what === 'mixed/arrow py-call'));

    const goProof = byId.get('go-call').arrowProof;
    assert.equal(goProof.proof, 'not-checked');
    assert.equal(goProof.reason, 'name-only');
    assert.match(goProof.proofDetail, /Name-only match/);
    assert.match(goProof.proofDetail, /decode -> decode at srv\/codec\.go:3/);

    const rbProof = byId.get('rb-call').arrowProof;
    assert.equal(rbProof.proof, 'not-checked');
    assert.equal(rbProof.reason, 'name-only');
    assert.match(rbProof.proofDetail, /Name-only match/);
    assert.match(rbProof.proofDetail, /run_job -> M\.run_job at lib\/runner\.rb:2/);

    const rbBareProof = byId.get('rb-bare-call').arrowProof;
    assert.equal(rbBareProof.proof, 'not-checked');
    assert.equal(rbBareProof.reason, 'bare-call-ambiguous');

    const strictFailed = resolveReport(mixedDoc, data, { ...opts, strict: true });
    assert.equal(strictFailed.ok, false);
    for (const arrowId of ['go-call', 'rb-call', 'rb-bare-call']) {
        assert.ok(
            strictFailed.findings.some((f) => f.level === 'unknown' && f.what === `mixed/arrow ${arrowId}`),
            `expected --strict unknown finding for ${arrowId}`,
        );
    }

    // A Python call arrow anchored on a non-call line produces a contradiction fault.
    const faultDoc = parseReportFile(
        [
            ...reportHeader(data, 'Python Non-Call Fault'),
            'lanes:',
            '  - { id: py-lane, label: Python, anchor: { at: head, file: pkg/pack.py, lines: "6" } }',
            'pictures:',
            '  - id: py-fault',
            '    side: head',
            '    title: Python Fault',
            '    boxes:',
            '      - { id: py-mask, lane: py-lane, title: LanePack.mask, marker: added, anchors: [{ at: head, symbol: pkg/pack.py#LanePack.mask }] }',
            '      - { id: py-codec, lane: py-lane, title: encode, anchors: [{ at: head, symbol: pkg/codec.py#encode }] }',
            '    arrows:',
            '      - { id: bad-py-call, from: py-mask, to: py-codec, kind: call, anchors: [{ at: head, file: pkg/pack.py, lines: "7" }] }',
        ].join('\n'),
    );
    const faultState = checkReport(faultDoc, reportFacts(data), opts);
    const faultProof = faultState.pictures
        .get(faultState.doc.pictures[0])
        .arrowProofs.get(faultState.doc.pictures[0].arrows[0]);
    assert.equal(faultProof.proof, 'fault');
    assert.ok(faultState.findings.some((f) => f.level === 'fail' && f.what === 'py-fault/arrow bad-py-call'));

    // A strict-clean report with Rust (and TS) call arrows passes --strict and renders "1 syntactic (Rust)".
    const strictCleanDoc = parseReportFile(
        [
            ...reportHeader(data, 'Strict Clean Rust + TS'),
            'lanes:',
            '  - { id: ts-lane, label: TS, anchor: { at: head, file: src/app.ts, lines: "3" } }',
            '  - { id: rs-lane, label: Rust, anchor: { at: head, file: crates/core/src/lib.rs, lines: "3" } }',
            'pictures:',
            '  - id: clean',
            '    side: head',
            '    title: Clean Strict',
            '    boxes:',
            '      - { id: ts-app, lane: ts-lane, title: boot, anchors: [{ at: head, symbol: src/app.ts#function:boot }] }',
            '      - { id: ts-util, lane: ts-lane, title: formatId, anchors: [{ at: head, symbol: src/util.ts#function:formatId }] }',
            '      - { id: rs-start, lane: rs-lane, title: start, anchors: [{ at: head, file: crates/core/src/lib.rs, lines: "3-5" }] }',
            '      - { id: rs-ping, lane: rs-lane, title: ping, anchors: [{ at: head, file: crates/core/src/helper.rs, lines: "1" }] }',
            '    arrows:',
            '      - { id: ts-call, from: ts-app, to: ts-util, kind: call, anchors: [{ at: head, file: src/app.ts, lines: "4" }] }',
            '      - { id: rs-call, from: rs-start, to: rs-ping, kind: call, anchors: [{ at: head, file: crates/core/src/lib.rs, lines: "4" }] }',
        ].join('\n'),
    );
    const strictClean = resolveReport(strictCleanDoc, data, { ...opts, strict: true });
    assert.equal(strictClean.ok, true);
    assert.equal(strictClean.strictArrowCounts.verified, 1);
    assert.equal(strictClean.strictArrowCounts.syntactic.rust, 1);
    assert.match(formatStrictArrowSummary(strictClean.strictArrowCounts), /1 syntactic \(Rust\)/);
    const { text } = renderReportTextWithLedger(strictClean.model);
    assert.match(text, /\n {2}1 syntactic \(Rust\)\n/);

    // A strict TS-only report (0 Rust syntactic arrows) still emits "0 syntactic (Rust)".
    const strictTsOnlyDoc = parseReportFile(
        [
            ...reportHeader(data, 'Strict Clean TS Only'),
            'lanes:',
            '  - { id: ts-lane, label: TS, anchor: { at: head, file: src/app.ts, lines: "3" } }',
            'pictures:',
            '  - id: ts-only',
            '    side: head',
            '    title: TS Only Strict',
            '    boxes:',
            '      - { id: ts-app, lane: ts-lane, title: boot, anchors: [{ at: head, symbol: src/app.ts#function:boot }] }',
            '      - { id: ts-util, lane: ts-lane, title: formatId, anchors: [{ at: head, symbol: src/util.ts#function:formatId }] }',
            '    arrows:',
            '      - { id: ts-call, from: ts-app, to: ts-util, kind: call, anchors: [{ at: head, file: src/app.ts, lines: "4" }] }',
        ].join('\n'),
    );
    const strictTsOnly = resolveReport(strictTsOnlyDoc, data, { ...opts, strict: true });
    assert.equal(strictTsOnly.ok, true);
    assert.equal(strictTsOnly.strictArrowCounts.verified, 1);
    assert.equal(strictTsOnly.strictArrowCounts.syntactic.rust ?? 0, 0);
    assert.match(formatStrictArrowSummary(strictTsOnly.strictArrowCounts), /0 syntactic \(Rust\)/);
    const { text: tsOnlyText } = renderReportTextWithLedger(strictTsOnly.model);
    assert.match(tsOnlyText, /\n {2}0 syntactic \(Rust\)\n/);
});

test('deliberately removed Python grammar reports not collected on call arrows and unknown on added symbols', async () => {
    const { baseFiles, headFiles } = mixedLanguageFiles();
    const data = await buildBundle(baseFiles, headFiles, 'Removed Python Grammar');
    const missingPy = await preloadTreeSitterRuntimes(['python'], {
        wasmPaths: { python: '/nonexistent/tree-sitter-python.wasm' },
    });
    assert.ok(missingPy.unavailableLanguages.python);
    assert.equal(missingPy.treeSitter.python, undefined);

    const doc = parseReportFile(
        [
            ...reportHeader(data, 'Removed Python Grammar'),
            'lanes:',
            '  - { id: py-lane, label: Python, anchor: { at: head, file: pkg/pack.py, lines: "6" } }',
            'pictures:',
            '  - id: py-missing',
            '    side: head',
            '    title: Missing Python Grammar',
            '    boxes:',
            '      - { id: py-mask, lane: py-lane, title: LanePack.mask, marker: added, anchors: [{ at: head, symbol: pkg/pack.py#LanePack.mask }] }',
            '      - { id: py-pack, lane: py-lane, title: LanePack.pack, anchors: [{ at: head, file: pkg/pack.py, lines: "8-9" }] }',
            '      - { id: py-codec, lane: py-lane, title: encode, anchors: [{ at: head, file: pkg/codec.py, lines: "1-2" }] }',
            '    arrows:',
            '      - { id: py-call, from: py-pack, to: py-codec, kind: call, anchors: [{ at: head, file: pkg/pack.py, lines: "9" }] }',
        ].join('\n'),
    );

    const checked = checkReport(doc, reportFacts(data), { ...missingPy, cache: false });
    const arrowProof = checked.pictures.get(checked.doc.pictures[0]).arrowProofs.get(checked.doc.pictures[0].arrows[0]);
    assert.equal(arrowProof.proof, 'not-checked');
    assert.match(arrowProof.proofDetail, /not collected/i);

    assert.ok(
        checked.findings.some((f) => f.level === 'unknown' && f.what.startsWith('py-missing/box py-mask')),
        'Python symbol added check must report unknown when grammar is unavailable',
    );
    assert.equal(
        checked.findings.some((f) => f.level === 'pass' && f.what === 'py-missing/box py-mask'),
        false,
    );

    const strictRes = resolveReport(doc, data, { ...missingPy, strict: true, cache: false });
    assert.equal(strictRes.ok, false);
    assert.ok(strictRes.findings.some((f) => f.level === 'unknown' && f.what === 'py-missing/arrow py-call'));
});

test('listed language with no grammar (.java / .JAVA) reports not collected / unknown and never silent pass or zero', async () => {
    const { baseFiles, headFiles } = mixedLanguageFiles();
    const hiJava = ['class Hi {', '    void go() {', '        ping();', '    }', '    void ping() {}', '}', ''].join(
        '\n',
    );
    const data = await buildBundle(
        { ...baseFiles, 'HI.JAVA': hiJava },
        { ...headFiles, 'HI.JAVA': hiJava },
        'Java Unimplemented Grammar',
    );

    const doc = parseReportFile(
        [
            ...reportHeader(data, 'Java Unimplemented Grammar'),
            'lanes:',
            '  - { id: java-lane, label: Java, anchor: { at: head, file: jvm/Service.java, lines: "3" } }',
            'pictures:',
            '  - id: java-pic',
            '    side: head',
            '    title: Java Without Grammar',
            '    boxes:',
            '      - { id: java-sym, lane: java-lane, title: Service, anchors: [{ at: head, symbol: jvm/Service.java#Service }] }',
            '      - { id: java-run, lane: java-lane, title: run, anchors: [{ at: head, file: jvm/Service.java, lines: "4-6" }] }',
            '      - { id: java-helper, lane: java-lane, title: helper, anchors: [{ at: head, file: jvm/Service.java, lines: "7" }] }',
            '      - { id: hi-sym, lane: java-lane, title: Hi, anchors: [{ at: head, symbol: HI.JAVA#Hi }] }',
            '      - { id: hi-go, lane: java-lane, title: go, anchors: [{ at: head, file: HI.JAVA, lines: "2-4" }] }',
            '      - { id: hi-ping, lane: java-lane, title: ping, anchors: [{ at: head, file: HI.JAVA, lines: "5" }] }',
            '    arrows:',
            '      - { id: java-call, from: java-run, to: java-helper, kind: call, anchors: [{ at: head, file: jvm/Service.java, lines: "5" }] }',
            '      - { id: hi-call, from: hi-go, to: hi-ping, kind: call, anchors: [{ at: head, file: HI.JAVA, lines: "3" }] }',
        ].join('\n'),
    );

    const checked = checkReport(doc, reportFacts(data), { cache: false });
    const arrowProofs = checked.pictures.get(checked.doc.pictures[0]).arrowProofs;
    for (const arrow of checked.doc.pictures[0].arrows) {
        const arrowProof = arrowProofs.get(arrow);
        assert.equal(arrowProof.proof, 'not-checked');
        assert.match(arrowProof.proofDetail, /not collected/i);
    }

    for (const boxId of ['java-sym', 'hi-sym']) {
        const symUnknown = checked.findings.find(
            (f) => f.level === 'unknown' && f.what.startsWith(`java-pic/box ${boxId}`),
        );
        assert.ok(symUnknown, `Java symbol reference for ${boxId} must report unknown`);
        assert.match(symUnknown.message, /no .*facts|no grammar/i);
        assert.equal(
            checked.findings.some((f) => f.level === 'pass' && f.what === `java-pic/box ${boxId}`),
            false,
        );
    }

    const strictRes = resolveReport(doc, data, { strict: true, cache: false });
    assert.equal(strictRes.ok, false);
    assert.ok(strictRes.findings.some((f) => f.level === 'unknown' && f.what === 'java-pic/arrow java-call'));
    assert.ok(strictRes.findings.some((f) => f.level === 'unknown' && f.what === 'java-pic/arrow hi-call'));
});

test('paired added honesty fixture: added vs moved vs chained/conditional vs broken base parse vs same-file duplicate symbol', async () => {
    const preloaded = await preloadTreeSitterRuntimes(['python']);
    assert.deepEqual(preloaded.unavailableLanguages, {});
    const opts = { ...preloaded, cache: false };

    // 1. LanePack.mask added in existing pkg/pack.py alongside pre-existing Other.mask -> added PASSES.
    const addedData = await buildBundle(
        {
            'pkg/pack.py': ['class Other:', '    mask: int = 0', '', 'class LanePack:', '    pass', ''].join('\n'),
        },
        {
            'pkg/pack.py': ['class Other:', '    mask: int = 0', '', 'class LanePack:', '    mask: int = 1', ''].join(
                '\n',
            ),
        },
        'Paired Added Pass',
    );
    const addedDoc = parseReportFile(
        [
            ...reportHeader(addedData, 'Paired Added Pass'),
            'lanes:',
            '  - { id: py, label: Python, anchor: { at: head, file: pkg/pack.py, lines: "4" } }',
            'pictures:',
            '  - id: p',
            '    side: head',
            '    title: Added Mask',
            '    boxes:',
            '      - { id: mask, lane: py, title: LanePack.mask, marker: added, anchors: [{ at: head, symbol: pkg/pack.py#LanePack.mask }] }',
        ].join('\n'),
    );
    const addedRes = resolveReport(addedDoc, addedData, opts);
    assert.equal(addedRes.ok, true);
    assert.ok(addedRes.findings.some((f) => f.level === 'pass' && f.what === 'p/box mask'));

    // 2. LanePack.mask already present at base (moved to a different line at head) -> added FAILS with "use modified".
    const movedData = await buildBundle(
        {
            'pkg/pack.py': ['class LanePack:', '    mask: int = 1', '    other: int = 2', ''].join('\n'),
        },
        {
            'pkg/pack.py': ['class LanePack:', '    other: int = 2', '    flag: int = 3', '    mask: int = 1', ''].join(
                '\n',
            ),
        },
        'Paired Added Moved Fail',
    );
    const movedDoc = parseReportFile(
        [
            ...reportHeader(movedData, 'Paired Added Moved Fail'),
            'lanes:',
            '  - { id: py, label: Python, anchor: { at: head, file: pkg/pack.py, lines: "1" } }',
            'pictures:',
            '  - id: p',
            '    side: head',
            '    title: Moved Mask',
            '    boxes:',
            '      - { id: mask, lane: py, title: LanePack.mask, marker: added, anchors: [{ at: head, symbol: pkg/pack.py#LanePack.mask }] }',
        ].join('\n'),
    );
    const movedRes = checkReport(movedDoc, reportFacts(movedData), opts);
    const movedFail = movedRes.findings.find((f) => f.level === 'fail' && f.what === 'p/box mask');
    assert.ok(movedFail, 'moved pre-existing symbol marked added must fail');
    assert.match(movedFail.message, /use modified/);

    // 3. Broken base parse (syntax error in base pkg/pack.py) -> added reports unknown (never passes).
    const brokenBaseData = await buildBundle(
        {
            'pkg/pack.py': ['class LanePack(', '    def broken(: pass', ''].join('\n'),
        },
        {
            'pkg/pack.py': ['class LanePack:', '    mask: int = 1', ''].join('\n'),
        },
        'Paired Broken Base',
    );
    const brokenBaseDoc = parseReportFile(
        [
            ...reportHeader(brokenBaseData, 'Paired Broken Base'),
            'lanes:',
            '  - { id: py, label: Python, anchor: { at: head, file: pkg/pack.py, lines: "1" } }',
            'pictures:',
            '  - id: p',
            '    side: head',
            '    title: Broken Base',
            '    boxes:',
            '      - { id: mask, lane: py, title: LanePack.mask, marker: added, anchors: [{ at: head, symbol: pkg/pack.py#LanePack.mask }] }',
        ].join('\n'),
    );
    const brokenRes = checkReport(brokenBaseDoc, reportFacts(brokenBaseData), opts);
    assert.ok(brokenRes.findings.some((f) => f.level === 'unknown' && f.what === 'p/box mask'));
    assert.equal(
        brokenRes.findings.some((f) => f.level === 'pass' && f.what === 'p/box mask'),
        false,
    );

    // 4. Same-file duplicate symbol (@property + @v.setter LanePack.v) -> reports unknown / ambiguous (never passes added).
    const dupData = await buildBundle(
        {
            'pkg/pack.py': ['class LanePack:', '    pass', ''].join('\n'),
        },
        {
            'pkg/pack.py': [
                'class LanePack:',
                '    @property',
                '    def v(self) -> int:',
                '        return 1',
                '    @v.setter',
                '    def v(self, val: int) -> None:',
                '        pass',
                '',
            ].join('\n'),
        },
        'Paired Duplicate Symbol',
    );
    const dupDoc = parseReportFile(
        [
            ...reportHeader(dupData, 'Paired Duplicate Symbol'),
            'lanes:',
            '  - { id: py, label: Python, anchor: { at: head, file: pkg/pack.py, lines: "1" } }',
            'pictures:',
            '  - id: p',
            '    side: head',
            '    title: Duplicate Symbol',
            '    boxes:',
            '      - { id: prop, lane: py, title: LanePack.v, marker: added, anchors: [{ at: head, symbol: pkg/pack.py#LanePack.v }] }',
        ].join('\n'),
    );
    const dupRes = checkReport(dupDoc, reportFacts(dupData), opts);
    const dupUnknown = dupRes.findings.find((f) => f.level === 'unknown' && f.what.startsWith('p/box prop'));
    assert.ok(dupUnknown, 'duplicate symbol must report unknown');
    assert.match(dupUnknown.message, /Ambiguous symbol/);
    assert.equal(
        dupRes.findings.some((f) => f.level === 'pass' && f.what === 'p/box prop'),
        false,
    );

    // 5. Chained assignment in base class body (`other = mask = 1`) -> added FAILS with "use modified".
    const chainedData = await buildBundle(
        {
            'pkg/pack.py': ['class LanePack:', '    other = mask = 1', ''].join('\n'),
        },
        {
            'pkg/pack.py': ['class LanePack:', '    mask: int = 2', ''].join('\n'),
        },
        'Paired Chained Assignment Fail',
    );
    const chainedDoc = parseReportFile(
        [
            ...reportHeader(chainedData, 'Paired Chained Assignment Fail'),
            'lanes:',
            '  - { id: py, label: Python, anchor: { at: head, file: pkg/pack.py, lines: "1" } }',
            'pictures:',
            '  - id: p',
            '    side: head',
            '    title: Chained Mask',
            '    boxes:',
            '      - { id: mask, lane: py, title: LanePack.mask, marker: added, anchors: [{ at: head, symbol: pkg/pack.py#LanePack.mask }] }',
        ].join('\n'),
    );
    const chainedRes = checkReport(chainedDoc, reportFacts(chainedData), opts);
    const chainedFail = chainedRes.findings.find((f) => f.level === 'fail' && f.what === 'p/box mask');
    assert.ok(chainedFail, 'chained assignment pre-existing symbol marked added must fail');
    assert.match(chainedFail.message, /use modified/);

    // 6. Conditional assignment in base class body (`if True:\n    mask = 1`) -> added FAILS with "use modified".
    const conditionalData = await buildBundle(
        {
            'pkg/pack.py': ['class LanePack:', '    if True:', '        mask = 1', ''].join('\n'),
        },
        {
            'pkg/pack.py': ['class LanePack:', '    mask: int = 2', ''].join('\n'),
        },
        'Paired Conditional Assignment Fail',
    );
    const conditionalDoc = parseReportFile(
        [
            ...reportHeader(conditionalData, 'Paired Conditional Assignment Fail'),
            'lanes:',
            '  - { id: py, label: Python, anchor: { at: head, file: pkg/pack.py, lines: "1" } }',
            'pictures:',
            '  - id: p',
            '    side: head',
            '    title: Conditional Mask',
            '    boxes:',
            '      - { id: mask, lane: py, title: LanePack.mask, marker: added, anchors: [{ at: head, symbol: pkg/pack.py#LanePack.mask }] }',
        ].join('\n'),
    );
    const conditionalRes = checkReport(conditionalDoc, reportFacts(conditionalData), opts);
    const conditionalFail = conditionalRes.findings.find((f) => f.level === 'fail' && f.what === 'p/box mask');
    assert.ok(conditionalFail, 'conditional assignment pre-existing symbol marked added must fail');
    assert.match(conditionalFail.message, /use modified/);

    // 7. Multi-anchor added box with both a broken base file and a brand-new file -> reports unknown (never passes) and fails --strict.
    const multiBrokenData = await buildBundle(
        {
            'pkg/pack.py': ['class LanePack(', '    def broken(: pass', ''].join('\n'),
        },
        {
            'pkg/pack.py': ['class LanePack:', '    mask: int = 1', ''].join('\n'),
            'pkg/new.py': ['def run() -> int:', '    return 1', ''].join('\n'),
        },
        'Paired Multi-Anchor Broken Base',
    );
    const multiBrokenDoc = parseReportFile(
        [
            ...reportHeader(multiBrokenData, 'Paired Multi-Anchor Broken Base'),
            'lanes:',
            '  - { id: py, label: Python, anchor: { at: head, file: pkg/pack.py, lines: "1" } }',
            'pictures:',
            '  - id: p',
            '    side: head',
            '    title: Multi-Anchor Broken Base',
            '    boxes:',
            '      - id: mask',
            '        lane: py',
            '        title: LanePack.mask + run',
            '        marker: added',
            '        anchors:',
            '          - { at: head, symbol: pkg/pack.py#LanePack.mask }',
            '          - { at: head, symbol: pkg/new.py#run }',
        ].join('\n'),
    );
    const multiBrokenRes = checkReport(multiBrokenDoc, reportFacts(multiBrokenData), opts);
    assert.ok(multiBrokenRes.findings.some((f) => f.level === 'unknown' && f.what === 'p/box mask'));
    assert.equal(
        multiBrokenRes.findings.some((f) => f.level === 'pass' && f.what === 'p/box mask'),
        false,
    );
    const multiBrokenStrict = resolveReport(multiBrokenDoc, multiBrokenData, { ...opts, strict: true });
    assert.equal(multiBrokenStrict.ok, false);
    assert.ok(multiBrokenStrict.findings.some((f) => f.level === 'unknown' && f.what === 'p/box mask'));
});

test('target-box membership regression: call does not name-match sibling outside target box anchor', async () => {
    const preloaded = await preloadTreeSitterRuntimes(['python']);
    assert.deepEqual(preloaded.unavailableLanguages, {});

    const files = {
        'target.py': ['def other(): pass', 'def encode(): return 1', ''].join('\n'),
        'caller.py': ['from target import encode', 'def run():', '    return encode()', ''].join('\n'),
    };
    const data = await buildBundle(files, files, 'Target Box Membership');
    const doc = parseReportFile(
        [
            ...reportHeader(data, 'Target Box Membership'),
            'lanes:',
            '  - { id: py, label: Python, anchor: { at: head, file: caller.py, lines: "2" } }',
            'pictures:',
            '  - id: p',
            '    side: head',
            '    title: Sibling Excluded',
            '    boxes:',
            '      - { id: caller, lane: py, title: run, anchors: [{ at: head, symbol: caller.py#run }] }',
            '      - { id: target-other, lane: py, title: other, anchors: [{ at: head, symbol: target.py#other }] }',
            '    arrows:',
            '      - { id: call-outside, from: caller, to: target-other, kind: call, anchors: [{ at: head, file: caller.py, lines: "3" }] }',
        ].join('\n'),
    );

    const checked = checkReport(doc, reportFacts(data), { ...preloaded, cache: false });
    const arrowProof = checked.pictures.get(checked.doc.pictures[0]).arrowProofs.get(checked.doc.pictures[0].arrows[0]);
    assert.equal(arrowProof.proof, 'not-checked');
    assert.equal(arrowProof.reason, 'unresolved');
    assert.doesNotMatch(arrowProof.proofDetail, /Name-only match/);
    assert.doesNotMatch(arrowProof.proofDetail, /target\.py:2/);
    assert.match(arrowProof.proofDetail, /resolves to .* outside/);
});

test('target-box membership regression: same-line Ruby sibling outside target box anchor is excluded', async () => {
    const preloaded = await preloadTreeSitterRuntimes(['ruby']);
    assert.deepEqual(preloaded.unavailableLanguages, {});

    const files = {
        'target.rb': ['def other(arg); puts arg; end; def encode; end', ''].join('\n'),
        'caller.rb': ['def run', '  encode()', 'end', ''].join('\n'),
    };
    const data = await buildBundle(files, files, 'Same-Line Ruby Sibling');
    const doc = parseReportFile(
        [
            ...reportHeader(data, 'Same-Line Ruby Sibling'),
            'lanes:',
            '  - { id: rb, label: Ruby, anchor: { at: head, file: caller.rb, lines: "1" } }',
            'pictures:',
            '  - id: p',
            '    side: head',
            '    title: Same-Line Sibling Excluded',
            '    boxes:',
            '      - { id: caller, lane: rb, title: run, anchors: [{ at: head, symbol: caller.rb#run }] }',
            '      - { id: target-other, lane: rb, title: other, anchors: [{ at: head, symbol: target.rb#other }] }',
            '    arrows:',
            '      - { id: call-outside, from: caller, to: target-other, kind: call, anchors: [{ at: head, file: caller.rb, lines: "2" }] }',
        ].join('\n'),
    );

    const checked = checkReport(doc, reportFacts(data), { ...preloaded, cache: false });
    const arrowProof = checked.pictures.get(checked.doc.pictures[0]).arrowProofs.get(checked.doc.pictures[0].arrows[0]);
    assert.equal(arrowProof.proof, 'not-checked');
    assert.equal(arrowProof.reason, 'unresolved');
    assert.doesNotMatch(arrowProof.proofDetail, /Name-only match/);
    assert.doesNotMatch(arrowProof.proofDetail, /target\.rb:1/);
});

test('indexed call regression: Python calls are dynamic while Go and Ruby stay unresolved', async () => {
    const preloaded = await preloadTreeSitterRuntimes(['python', 'go', 'ruby']);
    assert.deepEqual(preloaded.unavailableLanguages, {});

    const files = {
        'target.py': ['def handle():', '    return 1', ''].join('\n'),
        'caller.py': ['def run(handlers, key):', '    return handlers[key]()', ''].join('\n'),
        'srv/target.go': ['package srv', '', 'func handle() {}', ''].join('\n'),
        'srv/caller.go': [
            'package srv',
            '',
            'func run(handlers []func(), key int) {',
            '\thandlers[key]()',
            '}',
            '',
        ].join('\n'),
        'lib/target.rb': ['module M', '  def self.handle; end', 'end', ''].join('\n'),
        'lib/caller.rb': [
            'module M',
            '  def self.run(handlers, key)',
            '    handlers[key].call',
            '  end',
            'end',
            '',
        ].join('\n'),
    };
    const data = await buildBundle(files, files, 'Indexed Call Unresolved');
    const doc = parseReportFile(
        [
            ...reportHeader(data, 'Indexed Call Unresolved'),
            'lanes:',
            '  - { id: py, label: Python, anchor: { at: head, file: caller.py, lines: "1" } }',
            '  - { id: go, label: Go, anchor: { at: head, file: srv/caller.go, lines: "3" } }',
            '  - { id: rb, label: Ruby, anchor: { at: head, file: lib/caller.rb, lines: "2" } }',
            'pictures:',
            '  - id: idx',
            '    side: head',
            '    title: Indexed Calls',
            '    boxes:',
            '      - { id: py-caller, lane: py, title: run, anchors: [{ at: head, symbol: caller.py#run }] }',
            '      - { id: py-target, lane: py, title: handle, anchors: [{ at: head, symbol: target.py#handle }] }',
            '      - { id: go-caller, lane: go, title: go run, anchors: [{ at: head, symbol: srv/caller.go#run }] }',
            '      - { id: go-target, lane: go, title: go handle, anchors: [{ at: head, symbol: srv/target.go#handle }] }',
            '      - { id: rb-caller, lane: rb, title: Ruby run, anchors: [{ at: head, symbol: lib/caller.rb#M.run }] }',
            '      - { id: rb-target, lane: rb, title: Ruby handle, anchors: [{ at: head, symbol: lib/target.rb#M.handle }] }',
            '    arrows:',
            '      - { id: py-idx-call, from: py-caller, to: py-target, kind: call, anchors: [{ at: head, file: caller.py, lines: "2" }] }',
            '      - { id: go-idx-call, from: go-caller, to: go-target, kind: call, anchors: [{ at: head, file: srv/caller.go, lines: "4" }] }',
            '      - { id: rb-idx-call, from: rb-caller, to: rb-target, kind: call, anchors: [{ at: head, file: lib/caller.rb, lines: "3" }] }',
        ].join('\n'),
    );

    const checked = checkReport(doc, reportFacts(data), { ...preloaded, cache: false });
    const arrowProofs = checked.pictures.get(checked.doc.pictures[0]).arrowProofs;
    for (const [arrowId, reason] of [
        ['py-idx-call', 'dynamic'],
        ['go-idx-call', 'unresolved'],
        ['rb-idx-call', 'unresolved'],
    ]) {
        const arrow = checked.doc.pictures[0].arrows.find((candidate) => candidate.id === arrowId);
        const proof = arrowProofs.get(arrow);
        assert.equal(proof.proof, 'not-checked');
        assert.equal(proof.reason, reason);
        assert.notEqual(proof.proof, 'fault');
    }
    assert.equal(
        checked.findings.some((f) => f.level === 'fail'),
        false,
    );
});

test('YAML provider & declaration-only presence regression: ci.yml#build opens yaml() and resolves cleanly', async () => {
    const baseFiles = {
        'ci.yml': ['build:', '  script: test', ''].join('\n'),
    };
    const headFiles = {
        'ci.yml': ['build:', '  script: test', 'deploy:', '  script: release', ''].join('\n'),
    };
    const data = await buildBundle(baseFiles, headFiles, 'YAML Declaration Anchors');

    const engine = openReportEngine(data, 'head', { cache: false });
    assert.ok(engine, 'openReportEngine must open yaml() provider for ci.yml');
    const decl = engine
        .fromJSON([
            ['files', 'ci.yml'],
            ['declarations', { name: 'build' }],
        ])
        .one();
    assert.equal(decl.location.file, 'ci.yml');
    assert.equal(decl.location.line, 1);

    const doc = parseReportFile(
        [
            ...reportHeader(data, 'YAML Declaration Anchors'),
            'lanes:',
            '  - { id: ci, label: CI, anchor: { at: head, file: ci.yml, lines: "1" } }',
            'pictures:',
            '  - id: yaml-pic',
            '    side: head',
            '    title: CI Jobs',
            '    boxes:',
            '      - { id: build, lane: ci, title: build, anchors: [{ at: head, symbol: ci.yml#build }] }',
            '      - { id: deploy, lane: ci, title: deploy, marker: added, anchors: [{ at: head, symbol: ci.yml#deploy }] }',
            '      - { id: script, lane: ci, title: build.script, anchors: [{ at: head, query: [[files, ci.yml], [declarations, { qualifiedName: build.script }]] }] }',
        ].join('\n'),
    );

    const strictRes = resolveReport(doc, data, { strict: true, cache: false });
    assert.equal(strictRes.ok, true, JSON.stringify(strictRes.findings.filter((f) => f.level !== 'pass')));
    assert.equal(
        strictRes.findings.some((f) => f.level === 'unknown' || f.level === 'fail'),
        false,
    );
    for (const boxId of ['build', 'deploy', 'script']) {
        assert.ok(
            strictRes.findings.some((f) => f.level === 'pass' && f.what === `yaml-pic/box ${boxId}`),
            `expected pass finding for yaml-pic/box ${boxId}`,
        );
    }
});

test('exact literal file query is case-sensitive: app.py does not resolve app.PY:1', async () => {
    const preloaded = await preloadTreeSitterRuntimes(['python']);
    assert.deepEqual(preloaded.unavailableLanguages, {});

    const files = {
        'app.PY': ['def run() -> int:', '    return 1', ''].join('\n'),
    };
    const data = await buildBundle(files, files, 'Exact Literal File Query Case');
    const engine = openReportEngine(data, 'head', { ...preloaded, cache: false });
    assert.ok(engine, 'openReportEngine must open python provider for app.PY');

    const wrongCase = resolveQueryAnchor(engine, [['files', 'app.py'], ['declarations']]);
    assert.equal(wrongCase.ok, false);

    const exactCase = resolveQueryAnchor(engine, [['files', 'app.PY'], ['declarations']]);
    assert.equal(exactCase.ok, true);
    assert.equal(exactCase.file, 'app.PY');
    assert.equal(exactCase.line, 1);
});

test('Go anchors resolve with or without package prefix within the anchored file and flag prefix collisions', async () => {
    const preloaded = await preloadTreeSitterRuntimes(['go']);
    assert.deepEqual(preloaded.unavailableLanguages, {});

    const files = {
        'root.go': ['package api', '', 'func Root() {}', ''].join('\n'),
        'srv/codec.go': ['package srv', '', 'func decode() {}', ''].join('\n'),
        'srv/client.go': [
            'package srv',
            '',
            'type socketClient struct {',
            '\tbuf []byte',
            '}',
            '',
            'func foo() {}',
            '',
            'type srv struct {',
            '\tfoo int',
            '}',
            '',
        ].join('\n'),
    };
    const data = await buildBundle(files, files, 'Go Prefix Resolution');
    const engine = openReportEngine(data, 'head', { ...preloaded, cache: false });
    assert.ok(engine);

    const prefixed = presence(engine, 'srv/client.go', 'srv.socketClient.buf');
    const unprefixed = presence(engine, 'srv/client.go', 'socketClient.buf');
    assert.equal(prefixed.state, 'found');
    assert.equal(unprefixed.state, 'found');
    assert.equal(prefixed.entity.id, unprefixed.entity.id);

    const rootPrefixed = presence(engine, 'root.go', 'api.Root');
    const rootUnprefixed = presence(engine, 'root.go', 'Root');
    assert.equal(rootPrefixed.state, 'found');
    assert.equal(rootUnprefixed.state, 'found');
    assert.equal(rootPrefixed.entity.id, rootUnprefixed.entity.id);

    assert.equal(presence(engine, 'srv/client.go', 'decode').state, 'absent');

    const collision = presence(engine, 'srv/client.go', 'srv.foo');
    assert.equal(collision.state, 'unknown');
    assert.match(collision.reason, /Ambiguous symbol/);

    const doc = parseReportFile(
        [
            ...reportHeader(data, 'Go Prefix Resolution'),
            'lanes:',
            '  - { id: go, label: Go, anchor: { at: head, file: srv/client.go, lines: "3" } }',
            'pictures:',
            '  - id: go-prefix',
            '    side: head',
            '    title: Go Prefixed',
            '    boxes:',
            '      - { id: buf, lane: go, title: srv.socketClient.buf, anchors: [{ at: head, symbol: srv/client.go#srv.socketClient.buf }] }',
        ].join('\n'),
    );
    const resolved = resolveReport(doc, data, { ...preloaded, cache: false });
    assert.equal(resolved.ok, true);
    assert.ok(resolved.findings.some((f) => f.level === 'pass' && f.what === 'go-prefix/box buf'));
});
