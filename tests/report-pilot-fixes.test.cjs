const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openEngine, typescript } = require('arch-engine/engine');
const { createSnapshot } = require('arch-engine/snapshot');
const { getRustParser } = require('../dist/rust/modules');
const { snapshotFromText } = require('../dist/review/build');
const { validateConfig } = require('../dist/core/config');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { parseReportFile } = require('../dist/report/file');
const { openReportEngine, reportNeedsTypeScript } = require('../dist/report/engine-anchor');
const { reportFacts } = require('../dist/report/facts');
const { checkReport } = require('../dist/report/check');
const { resolveReport } = require('../dist/report/resolve');
const { renderFindingsText, renderReportText } = require('../dist/report/text');
const {
    buildCallSideIndex,
    buildBoxScopes,
    checkPictureArrowCall,
    checkPictureArrowRender,
    checkPictureArrowReturn,
} = require('../dist/report/call-check');
const { reportFixture, reportYaml } = require('./fixtures/report.cjs');

function anchor(file, line, endLine = line) {
    return { side: 'head', file, line, endLine };
}

function box(id) {
    return { id, lane: 'main', title: id, anchors: [] };
}

test('uncaptured declaration imports mark the declaration target, not either importer', () => {
    const snap = createSnapshot({
        label: 'uncaptured declaration imports',
        source: 'memory',
        files: {
            'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
            'src/type-only.ts': "import type { Shape } from './types';\nexport type Value = Shape;\n",
            'src/value-import.ts': "import { makeShape } from './types';\nexport const shape = makeShape();\n",
        },
        uncaptured: [{ path: 'src/types.d.ts', kind: 'file', reason: 'not-selected' }],
    });
    const index = buildCallSideIndex(
        openEngine(snap, { providers: [typescript({ tsconfig: 'tsconfig.json' })] }),
        'head',
    );

    assert.equal(index.uncapturedFiles.has('src/types.d.ts'), true);
    const imports = index.limits.filter(
        (limit) => limit.kind === 'uncaptured' && limit.targetFile === 'src/types.d.ts',
    );
    assert.ok(imports.some((limit) => limit.location?.file === 'src/type-only.ts' && limit.typeOnly === true));
    assert.ok(imports.some((limit) => limit.location?.file === 'src/value-import.ts' && limit.typeOnly === false));
    assert.equal(index.uncapturedFiles.has('src/type-only.ts'), false);
    assert.equal(index.uncapturedFiles.has('src/value-import.ts'), false);
});

test('concrete call and return contradictions survive global dependency type limits', () => {
    const snap = createSnapshot({
        label: 'concrete call contradictions',
        source: 'memory',
        files: {
            'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noImplicitAny: false } }),
            'src/c.ts': [
                'interface Dispatcher {',
                '    run(): void;',
                '}',
                'export function f(dynamic: any, dispatcher: Dispatcher): void {',
                '    wrong();',
                '    dynamic.invoke();',
                '    dispatcher.run();',
                '}',
                'export function k(): void {}',
                'function wrong(): void {}',
                '',
            ].join('\n'),
            'src/expected.ts': 'export function expectedTarget(): void {}\n',
        },
    });
    const baseIndex = buildCallSideIndex(
        openEngine(snap, { providers: [typescript({ tsconfig: 'tsconfig.json' })] }),
        'head',
    );
    const index = {
        ...baseIndex,
        uncapturedFiles: new Set([...baseIndex.uncapturedFiles, 'src/expected.ts']),
        globalLimits: [
            ...baseIndex.globalLimits,
            { kind: 'dependency-types-off', detail: 'dependency declaration types were not loaded' },
        ],
    };
    assert.equal(
        index.globalLimits.some((limit) => limit.kind === 'dependency-types-off'),
        true,
    );
    assert.equal(index.uncapturedFiles.has('src/expected.ts'), true);
    const picture = { id: 'same-file', side: 'head', boxes: [box('f'), box('k')], arrows: [] };
    const scopes = buildBoxScopes(
        picture,
        new Map([
            ['f', [anchor('src/c.ts', 4, 8)]],
            ['k', [anchor('src/c.ts', 9), anchor('src/expected.ts', 1)]],
        ]),
        index,
    );
    assert.equal(scopes.overlaps.length, 0);

    const wrongCall = checkPictureArrowCall(
        { id: 'wrong-call', kind: 'call' },
        'f',
        'k',
        [anchor('src/c.ts', 5)],
        index,
        scopes,
    );
    assert.equal(wrongCall.proof.proof, 'fault');
    assert.equal(wrongCall.findingLevel, 'fail');

    const wrongReturn = checkPictureArrowReturn(
        { id: 'wrong-return', kind: 'return' },
        'k',
        'f',
        [anchor('src/c.ts', 5)],
        index,
        scopes,
    );
    assert.equal(wrongReturn.proof.proof, 'fault');
    assert.equal(wrongReturn.findingLevel, 'fail');

    for (const line of [6, 7]) {
        const unresolvedOrDispatch = checkPictureArrowCall(
            { id: `inconclusive-${line}`, kind: 'call' },
            'f',
            'k',
            [anchor('src/c.ts', line)],
            baseIndex,
            scopes,
        );
        assert.equal(unresolvedOrDispatch.proof.proof, 'not-checked');
    }
});

test('JSX render arrows verify component sites and preserve unresolved render cases', () => {
    const tsconfig = JSON.stringify({ compilerOptions: { strict: true, jsx: 'react-jsx' } });
    const snap = createSnapshot({
        label: 'render arrows',
        source: 'memory',
        files: {
            'tsconfig.json': tsconfig,
            'page.tsx': [
                "import { C as FunctionC } from './function-component';",
                "import { C as ArrowC } from './arrow-component';",
                "import { D, Wrapper } from './other-components';",
                'export function P(flag: boolean) {',
                '    if (flag) return <FunctionC />;',
                '    return <Wrapper component={D} />;',
                '}',
                'export function Q() { return <ArrowC />; }',
                'export function S() { return <div />; }',
                '',
            ].join('\n'),
            'function-component.tsx': 'export function C() { return <div />; }\n',
            'arrow-component.tsx': 'export const C = () => <div />;\n',
            'other-components.tsx': [
                'export function D() { return <span />; }',
                'export function Wrapper({ component: Component }: { component: any }) { return <Component />; }',
                '',
            ].join('\n'),
        },
    });
    const index = buildCallSideIndex(
        openEngine(snap, { providers: [typescript({ tsconfig: 'tsconfig.json' })] }),
        'head',
    );
    const boxes = ['P', 'Q', 'R', 'S', 'FunctionC', 'ArrowC', 'D', 'Wrapper'].map(box);
    const scopes = buildBoxScopes(
        { id: 'render', side: 'head', boxes, arrows: [] },
        new Map([
            ['P', [anchor('page.tsx', 4, 7)]],
            ['Q', [anchor('page.tsx', 8)]],
            ['S', [anchor('page.tsx', 9)]],
            ['FunctionC', [anchor('function-component.tsx', 1)]],
            ['ArrowC', [anchor('arrow-component.tsx', 1)]],
            ['D', [anchor('other-components.tsx', 1)]],
            ['Wrapper', [anchor('other-components.tsx', 2)]],
        ]),
        index,
    );
    assert.equal(scopes.overlaps.length, 0);

    const check = (from, to, line) =>
        checkPictureArrowRender(
            { id: `${from}-${to}`, kind: 'render' },
            from,
            to,
            [anchor('page.tsx', line)],
            index,
            scopes,
        );

    const functionComponent = check('P', 'FunctionC', 5);
    assert.equal(functionComponent.proof.proof, 'verified-ts');
    assert.equal(functionComponent.proof.matchedSites, 1);

    const arrowComponent = check('Q', 'ArrowC', 8);
    assert.equal(arrowComponent.proof.proof, 'verified-ts');

    const wrongFunctionTarget = check('P', 'D', 5);
    assert.equal(wrongFunctionTarget.proof.proof, 'fault');
    assert.match(wrongFunctionTarget.proof.proofDetail, /outside D/);

    const reversed = check('FunctionC', 'P', 5);
    assert.equal(reversed.proof.proof, 'fault');

    const componentProp = check('P', 'D', 6);
    assert.equal(componentProp.proof.proof, 'not-checked');

    const arrowFunctionDispatch = check('Q', 'D', 8);
    assert.equal(arrowFunctionDispatch.proof.proof, 'not-checked');
    assert.equal(arrowFunctionDispatch.proof.reason, 'dispatch');

    const borrowedSite = check('S', 'FunctionC', 5);
    assert.equal(borrowedSite.proof.proof, 'fault');
    assert.match(borrowedSite.proof.proofDetail, /no JSX component sites/);

    const intrinsicOnly = check('S', 'D', 9);
    assert.equal(intrinsicOnly.proof.proof, 'fault');
    assert.match(intrinsicOnly.proof.proofDetail, /no JSX component sites/);
});

test('a TypeScript render arrow passes strict report checking', () => {
    const tsconfig = JSON.stringify({ compilerOptions: { strict: true, jsx: 'react-jsx' } });
    const page = ["import { C } from './components';", 'export function P() {', '    return <C />;', '}', ''].join(
        '\n',
    );
    const components = 'export function C() { return <div />; }\n';
    const data = reportFixture({
        'tsconfig.json': [tsconfig, tsconfig],
        'page.tsx': ['export function P() { return 0; }\n', page],
        'components.tsx': ['', components],
    });
    const doc = parseReportFile(reportYaml(data));
    doc.pictures = [
        {
            id: 'render',
            side: 'head',
            title: 'Component render',
            boxes: [
                {
                    id: 'P',
                    lane: 'screen',
                    title: 'page component',
                    anchors: [{ at: 'head', file: 'page.tsx', lines: '2-4' }],
                },
                {
                    id: 'C',
                    lane: 'screen',
                    title: 'rendered component',
                    anchors: [{ at: 'head', file: 'components.tsx', lines: '1' }],
                },
            ],
            arrows: [
                {
                    id: 'renders',
                    from: 'P',
                    to: 'C',
                    kind: 'render',
                    anchors: [{ at: 'head', file: 'page.tsx', lines: '3' }],
                },
            ],
        },
    ];

    const checked = checkReport(doc, reportFacts(data), { strict: true });
    const picture = checked.doc.pictures[0];
    const arrow = picture.arrows[0];
    const proof = checked.pictures.get(picture).arrowProofs.get(arrow);
    assert.equal(proof.proof, 'verified-ts');
    assert.equal(
        checked.findings.some((finding) => finding.level === 'unknown' && finding.what === 'render/arrow renders'),
        false,
    );
});

test('channel arrows validate their id and resolve the configured label', () => {
    const data = reportFixture();
    const original = parseReportFile(reportYaml(data));
    const channel = {
        id: 'worker-events',
        label: 'Worker events',
        send: { scope: ['page'], call: 'postMessage', keyArg: 0 },
        receive: { scope: ['worker'], call: 'onmessage', keyArg: 0 },
    };
    const addChannelArrow = (doc, fields) => {
        const picture = doc.pictures.find((candidate) => candidate.id === 'after');
        picture.arrows.push({
            id: 'channel-arrow',
            from: 'start',
            to: 'helper',
            kind: 'channel',
            anchors: [{ at: 'head', file: 'main.ts', lines: '1' }],
            ...fields,
        });
        return doc;
    };

    const missingId = checkReport(addChannelArrow(structuredClone(original), {}), reportFacts(data), {
        channels: [channel],
    });
    assert.ok(missingId.findings.some((finding) => /channel arrow requires channel id/.test(finding.message)));

    const undeclared = checkReport(
        addChannelArrow(structuredClone(original), { channel: 'missing-channel' }),
        reportFacts(data),
        { channels: [channel] },
    );
    assert.ok(
        undeclared.findings.some((finding) =>
            /channel missing-channel is not declared in --config/.test(finding.message),
        ),
    );

    const wrongKind = structuredClone(original);
    const keep = wrongKind.pictures
        .find((candidate) => candidate.id === 'after')
        .arrows.find((arrow) => arrow.id === 'keep');
    keep.channel = channel.id;
    const kindCheck = checkReport(wrongKind, reportFacts(data), { channels: [channel] });
    assert.ok(kindCheck.findings.some((finding) => /only channel arrows may name a channel id/.test(finding.message)));

    const channelAndMessage = structuredClone(original);
    const post = channelAndMessage.pictures
        .find((candidate) => candidate.id === 'after')
        .arrows.find((arrow) => arrow.id === 'post');
    post.channel = channel.id;
    const messageCheck = checkReport(channelAndMessage, reportFacts(data), { channels: [channel] });
    assert.ok(
        messageCheck.findings.some((finding) => /channel arrows cannot also name a message id/.test(finding.message)),
    );

    const validDoc = structuredClone(original);
    validDoc.pictures
        .find((candidate) => candidate.id === 'after')
        .arrows.push({
            id: 'channel-arrow',
            from: 'start',
            to: 'helper',
            kind: 'channel',
            channel: channel.id,
            anchors: [{ at: 'head', file: 'main.ts', lines: '1' }],
        });
    const resolved = resolveReport(validDoc, data, { channels: [channel] });
    assert.equal(resolved.ok, true);
    const arrow = resolved.model.pictures
        .find((picture) => picture.id === 'after')
        .elements.find((element) => element.id === 'channel-arrow');
    assert.equal(arrow.channel, channel.id);
    assert.equal(arrow.channelLabel, channel.label);
});

test('strict reports unknown arrows while Rust-only verified pages pass with warning text', async () => {
    const data = reportFixture();
    const uncheckedDoc = parseReportFile(reportYaml(data));
    const uncheckedArrow = uncheckedDoc.pictures
        .find((picture) => picture.id === 'after')
        .arrows.find((arrow) => arrow.id === 'keep');
    uncheckedArrow.kind = 'render';
    uncheckedArrow.anchors = [];
    const unchecked = resolveReport(uncheckedDoc, data, { strict: true });
    assert.equal(unchecked.ok, false);
    assert.ok(unchecked.findings.some((finding) => finding.level === 'unknown' && finding.what === 'after/arrow keep'));
    assert.match(renderFindingsText(unchecked.findings), /UNKNOWN\nUNKNOWN after\/arrow keep:/);
    assert.match(renderFindingsText(unchecked.findings), /, 1 unknown/);

    const authoredDoc = parseReportFile(reportYaml(data));
    authoredDoc.pictures
        .find((picture) => picture.id === 'after')
        .arrows.push({
            id: 'authored',
            from: 'missing-box',
            to: 'helper',
            kind: 'render',
        });
    const authored = resolveReport(authoredDoc, data, { strict: true });
    assert.equal(authored.ok, false);
    assert.ok(
        authored.findings.some(
            (finding) =>
                finding.level === 'unknown' &&
                finding.what === 'after/arrow authored' &&
                /authored arrow/.test(finding.message),
        ),
    );

    const rustParser = await getRustParser();
    const files = {
        'crates/app/src/lib.rs': [
            'pub mod target;',
            'use crate::target::target_fn;',
            'pub fn caller() {',
            '    target_fn();',
            '}',
            '',
        ].join('\n'),
        'crates/app/src/target.rs': 'pub fn target_fn() {}\n',
    };
    const base = { ...snapshotFromText(files, 'Base'), revision: 'c'.repeat(40) };
    const head = { ...snapshotFromText(files, 'Head'), revision: 'd'.repeat(40) };
    const bundle = await assembleReviewBundle(base, head, { config: validateConfig({}), title: 'Rust call proof' });
    bundle.artifacts.push(
        ...['private-a.bin', 'private-b.bin'].map((path) => ({
            path,
            category: 'binary',
            status: 'modified',
            before: { path, availability: 'excluded' },
            after: { path, availability: 'excluded' },
        })),
    );
    const rustDoc = parseReportFile(
        [
            'format: archlens-report/1',
            `baseRevision: ${bundle.review.base.revision}`,
            `headRevision: ${bundle.review.head.revision}`,
            `fingerprint: ${bundle.review.fingerprint}`,
            'title: Rust call proof',
            'lanes:',
            '  - { id: caller-lane, label: Caller, anchor: { at: head, file: crates/app/src/lib.rs, lines: "3" } }',
            '  - { id: target-lane, label: Target, anchor: { at: head, file: crates/app/src/target.rs, lines: "1" } }',
            'pictures:',
            '  - id: call',
            '    side: head',
            '    title: Rust call',
            '    boxes:',
            '      - { id: caller, lane: caller-lane, title: caller, anchors: [{ at: head, file: crates/app/src/lib.rs, lines: "3-5" }] }',
            '      - { id: target, lane: target-lane, title: target, anchors: [{ at: head, file: crates/app/src/target.rs, lines: "1" }] }',
            '    arrows:',
            '      - { id: target-call, from: caller, to: target, kind: call, anchors: [{ at: head, file: crates/app/src/lib.rs, lines: "4" }] }',
        ].join('\n'),
    );
    const rustResult = resolveReport(rustDoc, bundle, { strict: true, rustParser });
    assert.equal(rustResult.ok, true);
    assert.ok(rustResult.findings.some((finding) => finding.level === 'warn' && finding.what === 'files'));
    const text = renderReportText(rustResult.model);
    assert.match(text, /arrows \(1\):.*0 verified/);
    assert.match(text, /\n {2}1 syntactic \(Rust\)\n/);
});

test('excluded changed files aggregate while binary file limits retain their per-file warning', () => {
    const data = reportFixture();
    data.artifacts.push(
        ...['private-a.bin', 'private-b.bin'].map((path) => ({
            path,
            category: 'binary',
            status: 'modified',
            before: { path, availability: 'excluded' },
            after: { path, availability: 'excluded' },
        })),
        {
            path: 'asset.bin',
            category: 'binary',
            status: 'modified',
            before: { path: 'asset.bin', availability: 'binary' },
            after: { path: 'asset.bin', availability: 'binary' },
        },
    );
    const findings = checkReport(parseReportFile(reportYaml(data)), reportFacts(data)).findings;
    const excludedWarnings = findings.filter(
        (finding) => finding.level === 'warn' && finding.what === 'files' && /excluded by config/.test(finding.message),
    );
    assert.equal(excludedWarnings.length, 1);
    assert.match(excludedWarnings[0].message, /private-a\.bin/);
    assert.match(excludedWarnings[0].message, /private-b\.bin/);
    assert.equal(
        findings.some((finding) => finding.what === 'file private-a.bin'),
        false,
    );
    assert.ok(
        findings.some(
            (finding) =>
                finding.level === 'warn' &&
                finding.what === 'file asset.bin' &&
                /text not captured/.test(finding.message),
        ),
    );
});

test('also validates plain-object string entries and suppresses binary line-limit warnings when acknowledged', () => {
    const data = reportFixture();
    data.artifacts.push({
        path: 'sprite.png',
        category: 'binary',
        status: 'modified',
        before: { path: 'sprite.png', availability: 'binary' },
        after: { path: 'sprite.png', availability: 'binary' },
    });
    const baseYaml = reportYaml(data).replace(/\nalso:\n {2}notes\.md: docs\n?$/, '');
    const facts = reportFacts(data);

    const arrayAlso = parseReportFile(`${baseYaml}\nalso:\n  - file: sprite.png\n    caption: Updated sprite.\n`);
    const arrayFindings = checkReport(arrayAlso, facts).findings;
    assert.ok(
        arrayFindings.some(
            (f) => f.level === 'fail' && f.what === 'also' && /mapping of <file>: <summary>/.test(f.message),
        ),
    );

    const badValAlso = parseReportFile(`${baseYaml}\nalso:\n  sprite.png: 123\n`);
    const badValFindings = checkReport(badValAlso, facts).findings;
    assert.ok(
        badValFindings.some(
            (f) => f.level === 'fail' && f.what === 'also sprite.png' && /must be a string/.test(f.message),
        ),
    );

    const okAlso = parseReportFile(`${baseYaml}\nalso:\n  notes.md: docs\n  sprite.png: Updated sprite.\n`);
    const okFindings = checkReport(okAlso, facts).findings;
    assert.deepEqual(
        okFindings.filter((f) => f.level === 'fail'),
        [],
    );
    assert.equal(
        okFindings.some(
            (f) => f.level === 'warn' && (/sprite\.png/.test(f.what) || /text not captured/.test(f.message)),
        ),
        false,
    );
});

test('marker added passes for new TS and Rust declarations inside modified files and rejects pre-existing ones', async () => {
    const baseFiles = {
        'src/helpers.ts': 'export function existingFn(): number {\n    return 1;\n}\n',
        'crates/app/src/lib.rs': 'pub fn existing_rs() -> u32 {\n    100\n}\n',
    };
    const headFiles = {
        'src/helpers.ts': [
            'export function existingFn(): number {',
            '    return 2;',
            '}',
            'export function addedFn(): number {',
            '    return 3;',
            '}',
            '',
        ].join('\n'),
        'crates/app/src/lib.rs': [
            'pub fn existing_rs() -> u32 {',
            '    200',
            '}',
            'pub fn added_rs() -> u32 {',
            '    300',
            '}',
            '',
        ].join('\n'),
    };
    const bundle = await assembleReviewBundle(
        { ...snapshotFromText(baseFiles, 'Base'), revision: 'a'.repeat(40) },
        { ...snapshotFromText(headFiles, 'Head'), revision: 'b'.repeat(40) },
        { config: validateConfig({}), title: 'Added in modified' },
    );
    const rustParser = await getRustParser();
    const makeDoc = (tsMarker, rsMarker, tsHeader, rsHeader) =>
        parseReportFile(
            [
                'format: archlens-report/1',
                `baseRevision: ${bundle.review.base.revision}`,
                `headRevision: ${bundle.review.head.revision}`,
                `fingerprint: ${bundle.review.fingerprint}`,
                'title: Added declarations in modified files',
                'lanes:',
                '  - { id: ts, label: TS, anchor: { at: head, file: src/helpers.ts, lines: "1" } }',
                '  - { id: rs, label: RS, anchor: { at: head, file: crates/app/src/lib.rs, lines: "1" } }',
                'pictures:',
                '  - id: after',
                '    side: head',
                '    boxes:',
                `      - { id: ts-box, lane: ts, title: TS fn, marker: ${tsMarker}, anchors: [{ at: head, file: src/helpers.ts, within: ${JSON.stringify(tsHeader)}, match: "return" }] }`,
                `      - { id: rs-box, lane: rs, title: RS fn, marker: ${rsMarker}, anchors: [{ at: head, file: crates/app/src/lib.rs, within: ${JSON.stringify(rsHeader)}, match: "300" }] }`,
            ].join('\n'),
        );

    const passRes = resolveReport(makeDoc('added', 'added', 'export function addedFn(', 'pub fn added_rs('), bundle, {
        rustParser,
    });
    assert.equal(passRes.ok, true, renderFindingsText(passRes.findings));

    const failTsDoc = parseReportFile(
        [
            'format: archlens-report/1',
            `baseRevision: ${bundle.review.base.revision}`,
            `headRevision: ${bundle.review.head.revision}`,
            `fingerprint: ${bundle.review.fingerprint}`,
            'title: Existing declaration marked added',
            'lanes:',
            '  - { id: ts, label: TS, anchor: { at: head, file: src/helpers.ts, lines: "1" } }',
            '  - { id: rs, label: RS, anchor: { at: head, file: crates/app/src/lib.rs, lines: "1" } }',
            'pictures:',
            '  - id: after',
            '    side: head',
            '    boxes:',
            '      - { id: ts-old, lane: ts, title: Old TS, marker: added, anchors: [{ at: head, file: src/helpers.ts, within: "export function existingFn(", match: "return 2" }] }',
            '      - { id: rs-old, lane: rs, title: Old RS, marker: added, anchors: [{ at: head, file: crates/app/src/lib.rs, within: "pub fn existing_rs(", match: "200" }] }',
        ].join('\n'),
    );
    const failRes = checkReport(failTsDoc, reportFacts(bundle), { rustParser });
    assert.ok(
        failRes.findings.some(
            (f) => f.level === 'fail' && f.what === 'after/box ts-old' && /use modified/.test(f.message),
        ),
    );
    assert.ok(
        failRes.findings.some(
            (f) => f.level === 'fail' && f.what === 'after/box rs-old' && /use modified/.test(f.message),
        ),
    );
});

test('Rust-only report skips TypeScript initialization in openReportEngine inside a mixed TS+Rust snapshot', async () => {
    const files = {
        'src/app.ts': 'export const app = 1;\n',
        'crates/core/src/lib.rs': 'pub fn step() -> u32 {\n    1\n}\n',
    };
    const bundle = await assembleReviewBundle(
        { ...snapshotFromText(files, 'Base'), revision: 'c'.repeat(40) },
        { ...snapshotFromText(files, 'Head'), revision: 'd'.repeat(40) },
        { config: validateConfig({}), title: 'Mixed repo Rust report' },
    );
    const doc = parseReportFile(
        [
            'format: archlens-report/1',
            `baseRevision: ${bundle.review.base.revision}`,
            `headRevision: ${bundle.review.head.revision}`,
            `fingerprint: ${bundle.review.fingerprint}`,
            'title: Rust only report',
            'lanes:',
            '  - { id: core, label: Core, anchor: { at: head, file: crates/core/src/lib.rs, lines: "1" } }',
            'pictures:',
            '  - id: after',
            '    side: head',
            '    boxes:',
            '      - { id: step, lane: core, title: step(), anchors: [{ at: head, file: crates/core/src/lib.rs, lines: "1-3" }] }',
        ].join('\n'),
    );
    assert.equal(reportNeedsTypeScript(doc, bundle, 'head'), false);
    const rustParser = await getRustParser();
    const eng = openReportEngine(bundle, 'head', {
        rustParser,
        includeTypeScript: reportNeedsTypeScript(doc, bundle, 'head'),
    });
    assert.ok(eng);
    assert.deepEqual(
        eng.graph.entities('module').map((m) => m.provider),
        ['rust'],
    );
});

test('member query anchors and missing base Rust engine fail closed on marker added', async () => {
    const baseFiles = {
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
        'src/svc.ts': ['export class Service {', '    existingMethod(): number { return 1; }', '}', ''].join('\n'),
        'crates/app/src/lib.rs': ['pub struct Config {', '    pub existing_field: u32,', '}', ''].join('\n'),
    };
    const headFiles = {
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
        'src/svc.ts': [
            'export class Service {',
            '    existingMethod(): number { return 2; }',
            '    addedMethod(): number {',
            '        return 3;',
            '    }',
            '}',
            '',
        ].join('\n'),
        'crates/app/src/lib.rs': [
            'pub struct Config {',
            '    pub existing_field: u64,',
            '    pub added_field: bool,',
            '}',
            '',
        ].join('\n'),
    };
    const bundle = await assembleReviewBundle(
        { ...snapshotFromText(baseFiles, 'Base'), revision: 'a'.repeat(40) },
        { ...snapshotFromText(headFiles, 'Head'), revision: 'b'.repeat(40) },
        { config: validateConfig({}), title: 'Member query anchors' },
    );
    const rustParser = await getRustParser();
    const makeDoc = (boxesYaml) =>
        parseReportFile(
            [
                'format: archlens-report/1',
                `baseRevision: ${bundle.review.base.revision}`,
                `headRevision: ${bundle.review.head.revision}`,
                `fingerprint: ${bundle.review.fingerprint}`,
                'title: Member query anchors',
                'lanes:',
                '  - { id: ts, label: TS, anchor: { at: head, file: src/svc.ts, lines: "1" } }',
                '  - { id: rs, label: RS, anchor: { at: head, file: crates/app/src/lib.rs, lines: "1" } }',
                'pictures:',
                '  - id: after',
                '    side: head',
                '    boxes:',
                boxesYaml,
            ].join('\n'),
        );

    const addedMembersDoc = makeDoc(
        [
            '      - id: ts-new',
            '        lane: ts',
            '        title: addedMethod',
            '        marker: added',
            '        anchors:',
            '          - at: head',
            '            query:',
            '              - [files, src/svc.ts]',
            '              - [members, { name: addedMethod }]',
            '      - id: rs-new',
            '        lane: rs',
            '        title: added_field',
            '        marker: added',
            '        anchors:',
            '          - at: head',
            '            query:',
            '              - [files, crates/app/src/lib.rs]',
            '              - [members, { name: added_field }]',
        ].join('\n'),
    );
    const addedRes = resolveReport(addedMembersDoc, bundle, { rustParser });
    assert.equal(addedRes.ok, true, renderFindingsText(addedRes.findings));

    const preExistingDoc = makeDoc(
        [
            '      - id: ts-old',
            '        lane: ts',
            '        title: existingMethod',
            '        marker: added',
            '        anchors:',
            '          - at: head',
            '            query:',
            '              - [files, src/svc.ts]',
            '              - [members, { name: existingMethod }]',
            '      - id: rs-old',
            '        lane: rs',
            '        title: existing_field',
            '        marker: added',
            '        anchors:',
            '          - at: head',
            '            query:',
            '              - [files, crates/app/src/lib.rs]',
            '              - [members, { name: existing_field }]',
        ].join('\n'),
    );
    const preExistingRes = checkReport(preExistingDoc, reportFacts(bundle), { rustParser });
    assert.ok(
        preExistingRes.findings.some(
            (f) => f.level === 'fail' && f.what === 'after/box ts-old' && /use modified/.test(f.message),
        ),
    );
    assert.ok(
        preExistingRes.findings.some(
            (f) => f.level === 'fail' && f.what === 'after/box rs-old' && /use modified/.test(f.message),
        ),
    );

    const headEng = openReportEngine(bundle, 'head', { rustParser, includeTypeScript: false });
    const missingBaseRes = checkReport(addedMembersDoc, reportFacts(bundle), { engines: { head: headEng } });
    assert.ok(
        missingBaseRes.findings.some(
            (f) => f.level === 'fail' && f.what === 'after/box rs-new' && /use modified/.test(f.message),
        ),
    );
});

test('single-revision report with base === head keeps TS enabled when only one side needs TS and defaults picSide', async () => {
    const files = {
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, jsx: 'react-jsx' } }),
        'crates/core/src/lib.rs': 'pub fn step() -> u32 {\n    1\n}\n',
        'src/app.tsx': [
            'export function Child() { return <div />; }',
            'export function Parent() { return <Child />; }',
            '',
        ].join('\n'),
    };
    const snap = { ...snapshotFromText(files, 'Same'), revision: 'e'.repeat(40) };
    const bundle = await assembleReviewBundle(snap, snap, { config: validateConfig({}), title: 'Shared sources' });
    bundle.review.sources.head = bundle.review.sources.base;
    const rustParser = await getRustParser();

    const doc = parseReportFile(
        [
            'format: archlens-report/1',
            `baseRevision: ${bundle.review.base.revision}`,
            `headRevision: ${bundle.review.head.revision}`,
            `fingerprint: ${bundle.review.fingerprint}`,
            'title: Asymmetric TS needs on shared sources',
            'lanes:',
            '  - { id: rs, label: RS, anchor: { at: base, file: crates/core/src/lib.rs, lines: "1" } }',
            '  - { id: ts, label: TS, anchor: { at: head, file: src/app.tsx, lines: "1" } }',
            'pictures:',
            '  - id: rust-only-base',
            '    side: base',
            '    boxes:',
            '      - id: step',
            '        lane: rs',
            '        title: step()',
            '        anchors:',
            '          - at: base',
            '            query:',
            '              - [files, crates/core/src/lib.rs]',
            '              - [declarations, { name: step }]',
            '  - id: ts-render-head',
            '    side: head',
            '    boxes:',
            '      - { id: parent, lane: ts, title: Parent, anchors: [{ at: head, file: src/app.tsx, lines: "2" }] }',
            '      - { id: child, lane: ts, title: Child, anchors: [{ at: head, file: src/app.tsx, lines: "1" }] }',
            '    arrows:',
            '      - { id: renders, from: parent, to: child, kind: render, anchors: [{ at: head, file: src/app.tsx, lines: "2" }] }',
        ].join('\n'),
    );
    assert.equal(reportNeedsTypeScript(doc, bundle, 'base'), false);
    assert.equal(reportNeedsTypeScript(doc, bundle, 'head'), true);
    const checked = checkReport(doc, reportFacts(bundle), { rustParser, strict: true });
    const renderPic = checked.doc.pictures.find((p) => p.id === 'ts-render-head');
    const proof = checked.pictures.get(renderPic).arrowProofs.get(renderPic.arrows[0]);
    assert.equal(proof.proof, 'verified-ts');

    const singleDoc = parseReportFile(
        [
            'format: archlens-report/1',
            `revision: ${bundle.review.head.revision}`,
            `fingerprint: ${bundle.review.fingerprint}`,
            'title: Single revision omitted picture side',
            'lanes:',
            '  - { id: ts, label: TS, anchor: { file: src/app.tsx, lines: "1" } }',
            'pictures:',
            '  - id: pic',
            '    boxes:',
            '      - { id: parent, lane: ts, title: Parent, anchors: [{ file: src/app.tsx, lines: "2" }] }',
            '      - { id: child, lane: ts, title: Child, anchors: [{ file: src/app.tsx, lines: "1" }] }',
            '    arrows:',
            '      - { id: renders, from: parent, to: child, kind: render, anchors: [{ file: src/app.tsx, lines: "2" }] }',
        ].join('\n'),
    );
    assert.equal(reportNeedsTypeScript(singleDoc, bundle, 'head'), true);
});
