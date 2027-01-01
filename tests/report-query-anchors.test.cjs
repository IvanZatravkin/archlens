const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateConfig } = require('../dist/core/config');
const { selectLines } = require('../dist/report/anchor-select');
const { parseReportFile } = require('../dist/report/file');
const { resolveReport } = require('../dist/report/resolve');
const { reportQueryAnchorSides } = require('../dist/report/engine-anchor');
const { getRustParser } = require('../dist/rust/modules');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');

const REV = 'a'.repeat(40);

const PASS_TS = 'export function beginRenderPass(label: string): number {\n    return label.length;\n}\n';
const AUDIO_TS = [
    "import { beginRenderPass as openPass } from '../gpu/pass';",
    '',
    '// export function encodeSpectrum(frames: number[]): number { beginRenderPass("x"); }',
    'export function encodeSpectrum(',
    '    frames: readonly number[],',
    '    gain: number,',
    '): number {',
    "    const label = 'beginRenderPass(frames)';",
    '    const pass = openPass(label);',
    '    return pass * gain;',
    '}',
    '',
].join('\n');
const VIDEO_TS = [
    "import { beginRenderPass } from '../gpu/pass';",
    '',
    'export function encodeSpectrum(frames: readonly number[]): number {',
    "    return beginRenderPass('video') + frames.length;",
    '}',
    '',
].join('\n');

const AUDIO_RS = [
    '// pub fn encode_spectrum(frames: &[f32]) -> usize {',
    'pub fn encode_spectrum(',
    '    frames: &[f32],',
    ') -> usize {',
    '    frames.len()',
    '}',
    '',
].join('\n');

async function singleRevisionBundle(files) {
    const snap = { ...snapshotFromText({ 'tsconfig.json': '{}', ...files }, 'One'), revision: REV };
    return assembleReviewBundle(snap, snap, { config: validateConfig({}), title: 'Query anchors' });
}

function reportYaml(anchorLine, extraAnchorLine = anchorLine) {
    return [
        'format: archlens-report/1',
        `revision: '${REV}'`,
        'title: Query anchor proof',
        'lanes:',
        '  - id: audio',
        '    label: Audio',
        `    anchor: ${anchorLine}`,
        'pictures:',
        '  - id: flow',
        '    side: head',
        '    title: Flow',
        '    boxes:',
        '      - id: call_site',
        '        lane: audio',
        '        title: encodeSpectrum -> beginRenderPass',
        '        anchors:',
        `          - ${extraAnchorLine}`,
        '',
    ].join('\n');
}

test('query anchor resolves an aliased TypeScript call where a text anchor mis-hits a string literal', async () => {
    const textHit = selectLines('src/audio/encode.ts', AUDIO_TS, {
        within: 'export function encodeSpectrum(',
        match: 'beginRenderPass(',
    });
    assert.deepEqual(textHit, { ok: true, startLine: 8, endLine: 8 });

    const data = await singleRevisionBundle({
        'src/gpu/pass.ts': PASS_TS,
        'src/audio/encode.ts': AUDIO_TS,
    });
    const doc = parseReportFile(
        reportYaml(
            "{ at: head, query: [['files', 'src/audio/**'], ['declarations', { kind: 'function', name: 'encodeSpectrum' }]] }",
            "{ query: [['files', 'src/audio/**'], ['declarations', { kind: 'function', name: 'encodeSpectrum' }], ['sites', { kind: 'call', target: { name: 'beginRenderPass' } }]], quote: 'openPass(label)' }",
        ),
    );
    const result = resolveReport(doc, data);
    assert.equal(result.ok, true, JSON.stringify(result.findings.filter((f) => f.level === 'fail')));

    const panel = result.model.panels.find((p) => p.id === 'flow-call_site');
    assert.deepEqual([panel.code[0].file, panel.code[0].line, panel.code[0].endLine], ['src/audio/encode.ts', 9, 9]);
    const lanePanel = result.model.panels.find((p) => p.id === 'lane-audio');
    assert.deepEqual(
        [lanePanel.code[0].file, lanePanel.code[0].line, lanePanel.code[0].endLine],
        ['src/audio/encode.ts', 4, 11],
    );
});

test('a file-scoped YAML symbol anchor ignores same-name TypeScript declarations', async () => {
    const data = await singleRevisionBundle({
        'src/first.ts': 'export function main() { return 1; }\n',
        'src/second.ts': 'export function main() { return 2; }\n',
        'config.yml': 'main:\n  enabled: true\n',
    });
    const anchor = "{ at: head, file: 'config.yml', symbol: main }";
    const result = resolveReport(parseReportFile(reportYaml(anchor, anchor)), data);

    assert.equal(result.ok, true, JSON.stringify(result.findings.filter((finding) => finding.level === 'fail')));
    assert.equal(result.model.panels.find((panel) => panel.id === 'lane-audio').code[0].file, 'config.yml');
    assert.equal(result.model.panels.find((panel) => panel.id === 'flow-call_site').code[0].file, 'config.yml');
});

test('query anchor failures report the engine trace and relaxed counts for zero and multiple matches', async () => {
    const data = await singleRevisionBundle({
        'src/gpu/pass.ts': PASS_TS,
        'src/audio/encode.ts': AUDIO_TS,
        'src/video/encode.ts': VIDEO_TS,
    });

    const noneDoc = parseReportFile(
        reportYaml(
            "{ at: head, query: [['files', 'src/gpu/**'], ['declarations', { kind: 'function', name: 'encodeSpectrum' }]] }",
        ),
    );
    const none = resolveReport(noneDoc, data);
    assert.equal(none.ok, false);
    const noneMsg = none.findings.find((f) => f.level === 'fail').message;
    assert.match(noneMsg, /Expected one result, got 0/);
    assert.match(noneMsg, /1 files\("src\/gpu\/\*\*"\)\s+1/);
    assert.match(
        noneMsg,
        /0 in the 1 module selected; 2 found elsewhere: src\/audio\/encode\.ts:4, src\/video\/encode\.ts:3/,
    );

    const severalDoc = parseReportFile(
        reportYaml("{ at: head, query: [['declarations', { kind: 'function', name: 'encodeSpectrum' }]] }"),
    );
    const several = resolveReport(severalDoc, data);
    assert.equal(several.ok, false);
    const severalMsg = several.findings.find((f) => f.level === 'fail').message;
    assert.match(severalMsg, /Expected one result, got 2/);
    assert.match(severalMsg, /src\/audio\/encode\.ts:4, src\/video\/encode\.ts:3/);
});

test('query anchors select their declared base and head revisions independently', async () => {
    const base = {
        ...snapshotFromText({ 'tsconfig.json': '{}', 'src/anchor.ts': 'export function beforeName() {}\n' }, 'Base'),
        revision: 'b'.repeat(40),
    };
    const head = {
        ...snapshotFromText({ 'tsconfig.json': '{}', 'src/anchor.ts': '\n\nexport function afterName() {}\n' }, 'Head'),
        revision: 'c'.repeat(40),
    };
    const data = await assembleReviewBundle(base, head, { config: validateConfig({}), title: 'Two revisions' });
    const doc = parseReportFile(
        [
            'format: archlens-report/1',
            `baseRevision: '${'b'.repeat(40)}'`,
            `headRevision: '${'c'.repeat(40)}'`,
            `fingerprint: ${data.review.fingerprint}`,
            'title: Two revisions',
            'lanes:',
            '  - id: before',
            '    anchor: { at: base, query: [[declarations, { kind: function, name: beforeName }]] }',
            'pictures:',
            '  - id: flow',
            '    side: head',
            '    title: Flow',
            '    boxes:',
            '      - id: after',
            '        lane: before',
            '        title: After',
            '        marker: modified',
            '        anchors: [{ at: head, query: [[declarations, { kind: function, name: afterName }]] }]',
        ].join('\n'),
    );
    assert.deepEqual(reportQueryAnchorSides(doc), { base: true, head: true });
    const result = resolveReport(doc, data);
    assert.equal(result.ok, true, JSON.stringify(result.findings));
    const lane = result.model.panels.find((panel) => panel.id === 'lane-before');
    const box = result.model.panels.find((panel) => panel.id === 'flow-after');
    assert.deepEqual([lane.code[0].line, box.code[0].line], [1, 3]);
});

test('query anchors reject conflicting location keys and invalid step lists', async () => {
    const data = await singleRevisionBundle({
        'src/gpu/pass.ts': PASS_TS,
        'src/audio/encode.ts': AUDIO_TS,
    });

    const combined = resolveReport(
        parseReportFile(reportYaml("{ at: head, file: 'src/audio/encode.ts', query: [['files', 'src/audio/**']] }")),
        data,
    );
    assert.equal(combined.ok, false);
    assert.ok(
        combined.findings.some((f) => f.level === 'fail' && /query selects file and lines itself/.test(f.message)),
    );

    const emptySymbol = resolveReport(
        parseReportFile(reportYaml("{ at: head, symbol: '', query: [['files', 'src/audio/**']] }")),
        data,
    );
    assert.ok(
        emptySymbol.findings.some((f) => f.level === 'fail' && /query selects file and lines itself/.test(f.message)),
    );

    const badStep = resolveReport(parseReportFile(reportYaml("{ at: head, query: [['targets']] }")), data);
    assert.equal(badStep.ok, false);
    assert.ok(badStep.findings.some((f) => f.level === 'fail' && /cannot open a query/.test(f.message)));
});

test('query-side discovery preserves checker findings for malformed frame collections', async () => {
    const data = await singleRevisionBundle({ 'src/audio/encode.ts': AUDIO_TS });
    const doc = parseReportFile(reportYaml("{ at: head, query: [['files', 'src/audio/**']] }"));
    doc.frame = { resources: 'bad', steps: { reads: 'bad', coalesces: [] } };
    assert.doesNotThrow(() => reportQueryAnchorSides(doc));
    const result = resolveReport(doc, data);
    assert.ok(result.findings.some((finding) => /resources must be a nonempty list/.test(finding.message)));
    assert.ok(result.findings.some((finding) => /steps must be a nonempty list/.test(finding.message)));

    doc.frame = {
        resources: [],
        steps: [
            {
                anchors: [{ at: 'head', query: [['files', 'src/audio/**']] }],
                reads: 'bad',
                writes: {},
                coalesces: 'bad',
            },
        ],
    };
    assert.deepEqual(reportQueryAnchorSides(doc), { base: false, head: true });
});

test('query anchor resolves a Rust declaration with the shared Rust parser', async () => {
    const snap = {
        ...snapshotFromText(
            {
                'crates/render/src/lib.rs': 'pub mod audio;\n',
                'crates/render/src/audio.rs': AUDIO_RS,
            },
            'RustOne',
        ),
        revision: REV,
    };
    const data = await assembleReviewBundle(snap, snap, { config: validateConfig({}), title: 'Rust query anchor' });
    const doc = parseReportFile(
        reportYaml(
            "{ at: head, query: [['files', 'crates/**'], ['declarations', { kind: 'function', name: 'encode_spectrum' }]] }",
        ),
    );
    const result = resolveReport(doc, data, { rustParser: await getRustParser() });
    assert.equal(result.ok, true, JSON.stringify(result.findings.filter((f) => f.level === 'fail')));

    const panel = result.model.panels.find((p) => p.id === 'flow-call_site');
    assert.deepEqual(
        [panel.code[0].file, panel.code[0].line, panel.code[0].endLine],
        ['crates/render/src/audio.rs', 2, 6],
    );
});

test('query anchor resolves JavaScript-only reviews with allowJs and rejects missing explicit tsconfig', async () => {
    const snap = {
        ...snapshotFromText(
            {
                'tsconfig.json': JSON.stringify({ include: [] }),
                'configs/review.json': JSON.stringify({
                    compilerOptions: { allowJs: true },
                    include: ['../src/**/*.js'],
                }),
                'src/plain.js': 'export function f() {}\n',
            },
            'JavaScriptOnly',
        ),
        revision: REV,
    };
    const data = await assembleReviewBundle(snap, snap, {
        config: validateConfig({}),
        title: 'JavaScript query anchor',
    });
    const doc = parseReportFile(
        reportYaml("{ at: head, query: [['files', 'src/**'], ['declarations', { kind: 'function', name: 'f' }]] }"),
    );
    const result = resolveReport(doc, data, { tsconfig: 'configs/review.json' });
    assert.equal(result.ok, true, JSON.stringify(result.findings.filter((finding) => finding.level === 'fail')));
    const lane = result.model.panels.find((panel) => panel.id === 'lane-audio');
    assert.deepEqual([lane.code[0].file, lane.code[0].line], ['src/plain.js', 1]);

    const missing = resolveReport(doc, data, { tsconfig: 'custom/tsconfig.missing.json' });
    assert.equal(missing.ok, false);
    assert.ok(
        missing.findings.some(
            (finding) => finding.level === 'fail' && finding.message.includes('custom/tsconfig.missing.json'),
        ),
    );
});

test('query anchor resolves a jsconfig-only snapshot without an explicit tsconfig', async () => {
    const snap = {
        ...snapshotFromText({ 'jsconfig.json': '{}', 'src/plain.js': 'export function f() {}\n' }, 'JsconfigOnly'),
        revision: REV,
    };
    const data = await assembleReviewBundle(snap, snap, { config: validateConfig({}), title: 'jsconfig query anchor' });
    const doc = parseReportFile(
        reportYaml("{ at: head, query: [['files', 'src/**'], ['declarations', { kind: 'function', name: 'f' }]] }"),
    );
    const result = resolveReport(doc, data);
    assert.equal(result.ok, true, JSON.stringify(result.findings.filter((finding) => finding.level === 'fail')));
    const lane = result.model.panels.find((panel) => panel.id === 'lane-audio');
    assert.deepEqual([lane.code[0].file, lane.code[0].line], ['src/plain.js', 1]);
});

test('excluded source makes a broad query anchor uncertain while a narrow anchor stays unique', async () => {
    const base = snapshotFromText(
        {
            'tsconfig.json': '{}',
            'src/a.ts': 'export function f() {}\n',
        },
        'ExcludedSource',
    );
    const snap = {
        ...base,
        revision: REV,
        inventory: [...base.inventory, 'src/b.ts'],
        entries: [...base.entries, { path: 'src/b.ts', availability: 'excluded' }],
    };
    const data = await assembleReviewBundle(snap, snap, {
        config: validateConfig({}),
        title: 'Uncollected anchor source',
    });
    const broad = resolveReport(
        parseReportFile(
            reportYaml("{ at: head, query: [['files', 'src/**'], ['declarations', { kind: 'function', name: 'f' }]] }"),
        ),
        data,
    );
    assert.equal(broad.ok, false);
    assert.match(broad.findings.map(({ message }) => message).join('\n'), /src\/b\.ts|uncertain|incomplete/iu);

    const narrow = resolveReport(
        parseReportFile(
            reportYaml(
                "{ at: head, query: [['files', 'src/a.ts'], ['declarations', { kind: 'function', name: 'f' }]] }",
            ),
        ),
        data,
    );
    assert.equal(narrow.ok, true, JSON.stringify(narrow.findings.filter(({ level }) => level === 'fail')));
});
