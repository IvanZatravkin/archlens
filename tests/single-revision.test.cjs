const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateConfig } = require('../dist/core/config');
const { parseReportFile } = require('../dist/report/file');
const { resolveReport } = require('../dist/report/resolve');
const { renderReportPages } = require('../dist/report/html');
const { renderReportText } = require('../dist/report/text');
const { selectLines } = require('../dist/report/anchor-select');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');

const BODY = [
    'pub fn encode(e: &mut Enc) {',
    '    // a comment with an open { brace',
    '    let s = "}";',
    '    e.begin_render_pass(&pass);',
    '    e.finish();',
    '}',
].join('\n');

test('within and match select the same line after the lines above the block shift', () => {
    const spec = { within: 'pub fn encode(', match: 'begin_render_pass' };
    const before = selectLines('src/enc.rs', BODY, spec);
    const after = selectLines('src/enc.rs', `// added header\n${BODY}`, spec);
    assert.deepEqual(before, { ok: true, startLine: 4, endLine: 4 });
    assert.deepEqual(after, { ok: true, startLine: 5, endLine: 5 });
});

test('an ambiguous match fails and names every colliding line', () => {
    const text = [BODY.split('\n').slice(0, 5).join('\n'), '    e.begin_render_pass(&other);', '}'].join('\n');
    const result = selectLines('src/enc.rs', text, { within: 'pub fn encode(', match: 'begin_render_pass' });
    assert.equal(result.ok, false);
    assert.match(result.reason, /matches 2 places, at lines 4, 6/);
});

test('braces inside strings and comments do not move the block end', () => {
    // The `"}"` string and the `// ... {` comment must not close or unbalance the block: `finish` sits
    // after both and must still resolve inside `encode`.
    const result = selectLines('src/enc.rs', BODY, { within: 'pub fn encode(', match: 'finish' });
    assert.deepEqual(result, { ok: true, startLine: 5, endLine: 5 });
});

test('within takes the body block, not the destructured parameter braces', () => {
    const text = ['function mix({ gain }: { gain: number }): { out: number } {', '    writeSample(gain);', '}'].join(
        '\n',
    );
    assert.deepEqual(selectLines('src/mix.ts', text, { within: 'function mix', match: 'writeSample' }), {
        ok: true,
        startLine: 2,
        endLine: 2,
    });
    const rust = 'fn mix<T: Copy>(a: Foo<{ N }>) -> Out where T: Fn() {\n    write_sample(a);\n}';
    assert.deepEqual(selectLines('src/mix.rs', rust, { within: 'fn mix', match: 'write_sample' }), {
        ok: true,
        startLine: 2,
        endLine: 2,
    });
});

test('Rust raw strings, with or without the b prefix, hide their braces', () => {
    const text = [
        'fn f() {',
        '    let a = br#"quoted " brace }"#;',
        '    let b = r##"} "# }"##;',
        '    tail();',
        '}',
    ].join('\n');
    assert.deepEqual(selectLines('src/f.rs', text, { within: 'fn f', match: 'tail' }), {
        ok: true,
        startLine: 4,
        endLine: 4,
    });
});

test('a nested TS template literal does not end the block early', () => {
    const text = ['function f() {', '    const a = `outer ${`inner } literal`}`;', '    tail();', '}'].join('\n');
    assert.deepEqual(selectLines('src/f.ts', text, { within: 'function f', match: 'tail' }), {
        ok: true,
        startLine: 3,
        endLine: 3,
    });
});

test('a header ending in an open call takes the callback body', () => {
    const ts = [
        'app.get("/", (req, res) => {',
        '    handle(req);',
        '});',
        'function other() {',
        '    handle(2);',
        '}',
    ].join('\n');
    assert.deepEqual(selectLines('src/a.ts', ts, { within: 'app.get(', match: 'handle' }), {
        ok: true,
        startLine: 2,
        endLine: 2,
    });
    const rust = 'fn main() {\n    thread::spawn(|| {\n        work();\n    });\n}\nfn other() {\n    work();\n}';
    assert.deepEqual(selectLines('src/a.rs', rust, { within: 'thread::spawn(', match: 'work' }), {
        ok: true,
        startLine: 3,
        endLine: 3,
    });
    const spawn = 'async fn main() {\n    tokio::spawn(async move {\n        tail();\n    });\n}';
    assert.deepEqual(selectLines('src/a.rs', spawn, { within: 'tokio::spawn(', match: 'tail' }), {
        ok: true,
        startLine: 3,
        endLine: 3,
    });
    const effect = ['useEffect(() => {', '    one();', '}, []);', 'function next() {', '    other();', '}'].join('\n');
    assert.equal(selectLines('src/a.ts', effect, { within: 'useEffect(', match: 'other' }).ok, false);
});

test('a header ending on its open bracket still skips parameter braces and `;`', () => {
    const mix = 'function mix({ gain }: { gain: number }) {\n    write(gain);\n}';
    assert.deepEqual(selectLines('src/a.ts', mix, { within: 'function mix(', match: 'write' }), {
        ok: true,
        startLine: 2,
        endLine: 2,
    });
    const generic = 'function f<T extends { a: 1 }>(x: T) {\n    use(x);\n}';
    assert.deepEqual(selectLines('src/a.ts', generic, { within: 'function f<', match: 'use' }), {
        ok: true,
        startLine: 2,
        endLine: 2,
    });
    const loop = 'for (let i = 0; i < 3; i++) {\n    step(i);\n}';
    assert.deepEqual(selectLines('src/a.ts', loop, { within: 'for (', match: 'step' }), {
        ok: true,
        startLine: 2,
        endLine: 2,
    });
});

test('headers resolve to the body whether or not they include the parameter list', () => {
    const pick = (file, text, within, match) => selectLines(file, text, { within, match });
    const at = (line) => ({ ok: true, startLine: line, endLine: line });
    const full = 'function mix(): { gain: number } {\n    write();\n}';
    assert.deepEqual(pick('src/a.ts', full, 'function mix()', 'write'), at(2));
    const mix = 'function mix({ gain }: { gain: number }) {\n    write(gain);\n}';
    assert.deepEqual(pick('src/a.ts', mix, 'function mix(', 'write'), at(2));
    assert.deepEqual(pick('src/a.ts', mix, 'function mix({ gain }: { gain: number })', 'write'), at(2));
    const defaults = 'function f(a, b = a > 1, o = { x: 1 }) {\n    use(o);\n}';
    assert.deepEqual(pick('src/a.ts', defaults, 'function f', 'use'), at(2));
    const predicate = 'function f(a): a is { x: 1 } {\n    use(a);\n}';
    assert.deepEqual(pick('src/a.ts', predicate, 'function f', 'use'), at(2));
    const callbackType = 'function f(cb: (x: number) => { y: 1 }) {\n    use(cb);\n}';
    assert.deepEqual(pick('src/a.ts', callbackType, 'function f(', 'use'), at(2));
    const array = 'fn f() -> [u8; 4] {\n    use_it();\n}';
    assert.deepEqual(pick('src/a.rs', array, 'fn f', 'use_it'), at(2));
});

test('a header without its bracket still takes a call callback body and never widens past it', () => {
    const effect = ['useEffect(() => {', '    one();', '})', 'function g() {', '    other();', '}'].join('\n');
    assert.equal(selectLines('src/a.ts', effect, { within: 'useEffect', match: 'other' }).ok, false);
    assert.deepEqual(selectLines('src/a.ts', effect, { within: 'useEffect', match: 'one' }), {
        ok: true,
        startLine: 2,
        endLine: 2,
    });
    const get = 'app.get("/", function (req, res) {\n    handle(req);\n});';
    assert.deepEqual(selectLines('src/a.ts', get, { within: 'app.get', match: 'handle' }), {
        ok: true,
        startLine: 2,
        endLine: 2,
    });
    const spawn = 'fn main() {\n    thread::spawn(|| {\n        work();\n    });\n}';
    assert.deepEqual(selectLines('src/a.rs', spawn, { within: 'thread::spawn', match: 'work' }), {
        ok: true,
        startLine: 3,
        endLine: 3,
    });
});

const SINGLE_YAML = (revision) => `format: archlens-report/1
revision: '${revision}'
title: Single revision
lanes:
  - id: encode
    label: Encode
    anchor: { file: src/enc.rs, within: 'pub fn encode(', match: 'begin_render_pass' }
pictures:
  - id: pass
    side: head
    title: Pass
    boxes:
      - id: encode
        lane: encode
        title: encode pass
        panel: Encodes the pass.
        anchors:
          - { at: head, file: src/enc.rs, within: 'pub fn encode(', match: 'begin_render_pass' }
`;

async function bundleFor(base, head) {
    return assembleReviewBundle(base, head, { config: validateConfig({}), title: 'Single revision' });
}

test('a single-revision report passes on one revision and fails when base differs from head', async () => {
    const files = { 'src/enc.rs': BODY };
    const one = { ...snapshotFromText(files, 'One'), revision: '1'.repeat(40) };
    const doc = parseReportFile(SINGLE_YAML(one.revision));

    const passing = resolveReport(doc, await bundleFor(one, one));
    assert.equal(passing.ok, true, JSON.stringify(passing.findings.filter((x) => x.level === 'fail')));

    const other = { ...snapshotFromText(files, 'Two'), revision: '2'.repeat(40) };
    const guarded = resolveReport(doc, await bundleFor(one, other));
    assert.equal(guarded.ok, false);
    assert.ok(
        guarded.findings.some(
            (x) => x.level === 'fail' && /single-revision report needs a review of one revision/.test(x.message),
        ),
    );
});

test('a single-revision report renders no diff output in HTML or text', async () => {
    const files = { 'src/enc.rs': BODY };
    const one = { ...snapshotFromText(files, 'One'), revision: '1'.repeat(40) };
    const result = resolveReport(parseReportFile(SINGLE_YAML(one.revision)), await bundleFor(one, one));
    assert.equal(result.ok, true, JSON.stringify(result.findings.filter((x) => x.level === 'fail')));

    const text = renderReportText(result.model);
    assert.match(text, /check passed for 111111111/);
    assert.doesNotMatch(text, /also changed|\+\[|\[unchanged\]|\[unmarked\]/);

    const { page } = await renderReportPages(result.model);
    assert.match(page, /check passed for 111111111:/);
    assert.doesNotMatch(page, /Also changed|agrees with the diff|badges: added|>unchanged<|>unmarked</);
});

test('within accepts a Rust array return type and rejects an empty header', () => {
    const text = 'fn f() -> [u8; 4] {\n    tail();\n}';
    assert.deepEqual(selectLines('src/f.rs', text, { within: 'fn f', match: 'tail' }), {
        ok: true,
        startLine: 2,
        endLine: 2,
    });
    const empty = selectLines('src/f.rs', text, { within: '', match: 'tail' });
    assert.equal(empty.ok, false);
    assert.match(empty.reason, /within is empty/);
});

test('within supports HOC-wrapped functions with return types and concise-body arrow expressions', () => {
    const hoc = [
        'export const Comp = observer(function Comp({ id }: { id: string }): JSX.Element {',
        '    return <Child key={id} />;',
        '});',
        'export const Other = () => <Child />;',
    ].join('\n');
    assert.deepEqual(selectLines('src/Comp.tsx', hoc, { within: 'export const Comp =', match: '<Child key={id}' }), {
        ok: true,
        startLine: 2,
        endLine: 2,
    });
    assert.equal(selectLines('src/Comp.tsx', hoc, { within: 'export const Comp =', match: 'Other' }).ok, false);

    const concise = [
        'export const itemKey = (item: string) => formatItem(item, {',
        '    side: "north",',
        '});',
        'export const other = () => formatItem("other", {});',
    ].join('\n');
    assert.deepEqual(
        selectLines('src/items.ts', concise, { within: 'export const itemKey =', match: 'formatItem(item,' }),
        {
            ok: true,
            startLine: 1,
            endLine: 1,
        },
    );
    assert.equal(
        selectLines('src/items.ts', concise, { within: 'export const itemKey =', match: '"other"' }).ok,
        false,
    );

    const fnType = 'declare const f: (x: number) => string;\nexport const g = () => "ok";\n';
    assert.equal(selectLines('src/fn-type.ts', fnType, { within: 'declare const f:', match: 'string' }).ok, false);

    const strArrows = "export const a = () => 'hi'\nexport const b = () => 'bye'\n";
    assert.deepEqual(selectLines('src/str-arrows.ts', strArrows, { within: 'export const a =', match: "'hi'" }), {
        ok: true,
        startLine: 1,
        endLine: 1,
    });
    assert.equal(selectLines('src/str-arrows.ts', strArrows, { within: 'export const a =', match: "'bye'" }).ok, false);
});
