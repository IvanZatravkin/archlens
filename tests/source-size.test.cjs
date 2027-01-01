'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { gate, presentFiles } = require('../scripts/check-source-size.cjs');
const { countPython } = require('../scripts/source-size/python.cjs');
const { createRustCounter } = require('../scripts/source-size/rust.cjs');
const { countShell } = require('../scripts/source-size/shell.cjs');
const { createTypeScriptCounter } = require('../scripts/source-size/typescript.cjs');
const { fileFinding, functionFinding, TS7_DATA_PATH } = require('../scripts/source-size/limits.cjs');
const { measureRustFiles, rustFileFindings } = require('../scripts/rust-boundaries/inventory.cjs');
const { frozenPaths, select, validateFrozenPaths } = require('./support/size-scope.cjs');
const { pythonSource, rustSource, scriptSource, shellSource } = require('./support/size-files.cjs');
const { pythonFunction, scriptFunction } = require('./support/size-functions.cjs');

const ROOT = path.resolve(__dirname, '..');
let rust;
let typescript;

before(async () => {
    rust = await createRustCounter();
    typescript = createTypeScriptCounter();
});

after(() => {
    rust.close();
    typescript.close();
});

function measure(language, source, file) {
    if (language === 'rust') return rust.count(source, file);
    if (language === 'javascript' || language === 'typescript') return typescript.count(source, file);
    if (language === 'python') return countPython(source, file);
    return countShell(source, file);
}

for (const fixture of [
    { language: 'rust', file: 'fixture.rs', source: rustSource },
    { language: 'javascript', file: 'fixture.cjs', source: scriptSource },
    { language: 'typescript', file: 'fixture.ts', source: scriptSource },
    { language: 'python', file: 'fixture.py', source: pythonSource },
    { language: 'shell', file: 'fixture.sh', source: shellSource },
]) {
    test(fixture.language + ' file boundary counts both 400 and 401 code lines', () => {
        for (const lines of [400, 401]) {
            const result = measure(fixture.language, fixture.source(lines), fixture.file);
            assert.equal(result.lines, lines);
            assert.equal(Boolean(fileFinding(fixture.file, result.lines)), lines === 401);
        }
    });
}

for (const fixture of [
    { language: 'typescript', file: 'callback.ts', source: scriptFunction },
    { language: 'python', file: 'callback.py', source: pythonFunction },
]) {
    test(fixture.language + ' function boundary includes signatures and callbacks', () => {
        for (const lines of [120, 121]) {
            const result = measure(fixture.language, fixture.source(lines), fixture.file);
            assert.equal(result.functions.length, 1);
            assert.equal(result.functions[0].lines, lines);
            assert.equal(Boolean(functionFinding(fixture.file, result.functions[0])), lines === 121);
        }
    });
}

test('syntax tokens count literal rows, macro tokens and trailing code but omit comments', () => {
    const tick = String.fromCharCode(96);
    const text = [
        'const text = ' + tick + 'first',
        '// literal row',
        tick + '; // trailing comment',
        '/** ignored JSDoc */',
        'const after = "/* literal */";',
    ].join('\n');
    assert.equal(typescript.count(text, 'literal.ts').lines, 4);
    const jsx = typescript.count('const view = <button onClick={() => 1} />;', 'jsx.tsx');
    assert.equal(jsx.lines, 1);
    assert.equal(jsx.functions.length, 1);
    const macro = [
        'macro_rules! text { () => {',
        '    // ignored macro comment',
        '    const VALUE: &str = r#"start',
        '    // literal row',
        '    "#; // trailing comment',
        '} };',
    ].join('\n');
    assert.equal(rust.count(macro, 'macro.rs').lines, 5);
});

test('shell lexer separates comments from mixed quotes, substitutions and here-document data', () => {
    const source = [
        '# full comment',
        'echo "mixed # text" # trailing comment',
        "value='quoted # text'",
        'printf "%s\\n" "$value" "$(printf inner)"',
        "cat <<'DOC'",
        '# literal payload',
        '$unchanged payload',
        'DOC',
        'cat <<-TABS',
        '\tvalue',
        '\tTABS',
    ].join('\n');
    assert.equal(countShell(source, 'fixture.sh').lines, 10);
    assert.throws(() => countShell("echo 'unfinished\n", 'broken.sh'), /broken\.sh:.*unterminated quote/);
    assert.throws(
        () => countShell('cat <<END\nbody\n', 'missing.sh'),
        /missing\.sh:.*missing here-document terminator/,
    );
    assert.throws(() => countShell('cat <<< value\n', 'here-string.sh'), /here-string\.sh:.*here-string/);
});

test('shell function-shaped blocks have no function limit', () => {
    const source =
        'long_task() {\n' + Array.from({ length: 130 }, (_, index) => '    echo item_' + index).join('\n') + '\n}\n';
    const result = countShell(source, 'function.sh');
    assert.equal(result.lines, 132);
    assert.deepEqual(result.functions, []);
});

test('syntax parse failures identify their source path', () => {
    assert.throws(() => rust.count('fn broken( {', 'broken.rs'), /broken\.rs:.*Rust syntax parse failed/);
    assert.throws(() => typescript.count('const = ;', 'broken.ts'), /broken\.ts:.*TypeScript syntax parse failed/);
    assert.throws(() => countPython('def broken(:\n    pass\n', 'broken.py'), /broken\.py:.*Python parse failed/);
});

test('the TS7 exception accepts only its ordered include_str data array at the exact path', () => {
    const valid = [
        'pub const TS7_LIB_FILES: &[(&str, &str)] = &[',
        '    ("a.d.ts", include_str!("a.d.ts.txt")),',
        '    ("b.d.ts", include_str!("b.d.ts.txt")),',
        '];',
    ].join('\n');
    const invalid = valid + '\nfn load() {}';
    assert.equal(TS7_DATA_PATH, 'crates/archlens-tsrs/src/ts7_libs/files.rs');
    assert.equal(rust.count(valid, TS7_DATA_PATH).dataOnly, true);
    assert.equal(rust.count(invalid, TS7_DATA_PATH).dataOnly, false);
});

test('frozen source paths are exact and newly added paths remain in scope', () => {
    const frozen = frozenPaths(ROOT);
    assert.equal(frozen.size, 236);
    assert.ok(frozen.has('scripts/benchmark.cjs'));
    assert.ok(!frozen.has('tests/ui-model.test.cjs'));
    assert.throws(() => validateFrozenPaths(['src/a.ts', 'src/a.ts']), /duplicate/);
    assert.throws(() => validateFrozenPaths(['src/**']), /invalid/);
    const selected = select(
        [
            'scripts/benchmark.cjs',
            'scripts/benchmark-neighbor.cjs',
            'tests/ui-model.test.cjs',
            'src/new-module.ts',
            'examples/captured.py',
            'third-party/input.js',
            'dist/generated.rs',
            'tools/extless',
        ],
        {
            frozenPaths: frozen,
            readFirstLine: (file) => (file === 'tools/extless' ? '#!/usr/bin/env node' : ''),
        },
    );
    assert.deepEqual(selected, [
        { path: 'scripts/benchmark-neighbor.cjs', language: 'javascript' },
        { path: 'src/new-module.ts', language: 'typescript' },
        { path: 'tests/ui-model.test.cjs', language: 'javascript' },
        { path: 'tools/extless', language: 'javascript' },
    ]);
    assert.throws(
        () =>
            select(['src/new.rs', 'tools/unknown'], {
                readFirstLine: (file) => (file === 'tools/unknown' ? '#!/usr/bin/env perl' : ''),
            }),
        /tools\/unknown: unsupported interpreter perl/,
    );
    assert.throws(() => select(['src/new.rb']), /src\/new\.rb: unhandled source language/);
    assert.throws(() => select(['src/new.unknown']), /src\/new\.unknown: unhandled source language/);
});

test('package archives are non-source while unsupported source neighbors still fail closed', () => {
    assert.deepEqual(select(['.staging/arch-engine-0.2.5.tgz', 'src/new.rs']), [
        { path: 'src/new.rs', language: 'rust' },
    ]);
    assert.throws(() => select(['src/new.rb']), /src\/new\.rb: unhandled source language/);
});

test('the census skips internal symlink aliases and rejects escaping links before reading', (context) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-size-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-size-outside-'));
    context.after(() => {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(root, 'authored.ts'), 'const value = 1;\n');
    fs.symlinkSync('authored.ts', path.join(root, 'alias.ts'));
    fs.writeFileSync(path.join(outside, 'secret.ts'), 'const secret = true;\n');
    fs.symlinkSync(path.join(outside, 'secret.ts'), path.join(root, 'escape.ts'));
    fs.symlinkSync('missing.ts', path.join(root, 'missing-link.ts'));

    assert.deepEqual(presentFiles(root, ['alias.ts', 'authored.ts']), ['authored.ts']);
    assert.throws(() => presentFiles(root, ['escape.ts']), /escape\.ts: symlink target escapes root/);
    assert.throws(() => presentFiles(root, ['missing-link.ts']), /missing-link\.ts: cannot inspect symlink target/);
    assert.throws(() => presentFiles(root, ['../secret.ts']), /source path escapes root/);
});

test('findings include the contract remediation', () => {
    assert.match(fileFinding('large.ts', 401), /extract the operation or fixture the entry calls/);
    assert.match(fileFinding('large.rs', 401, 'rust'), /move one decision with its inputs and tests into a child/);
    assert.match(functionFinding('large.ts', { name: 'callback', line: 3, lines: 121 }), /split setup from assertions/);
});

test('the TS7 exception rejects invalid, missing and no-longer-needed entries', () => {
    assert.deepEqual(gate([{ path: TS7_DATA_PATH, lines: 401 }], { status: 'active' }), []);
    assert.match(
        gate([{ path: TS7_DATA_PATH, lines: 401 }], { status: 'invalid' }).join('\n'),
        /only the ordered include_str! table/,
    );
    assert.match(
        gate([{ path: TS7_DATA_PATH, lines: 400 }], { status: 'stale' }).join('\n'),
        /data-only exception is stale/,
    );
    assert.match(gate([], { status: 'missing' }).join('\n'), /exception entry is stale because its path is missing/);
});

test('new Rust paths use the shared 400 code-line boundary without inventory rows', async () => {
    const measured = await measureRustFiles(
        new Map([
            ['engine/src/new-at-limit.rs', rustSource(400)],
            ['engine/src/new-over-limit.rs', rustSource(401)],
        ]),
    );
    assert.deepEqual(rustFileFindings(measured), [
        'crates/archlens-engine/src/new-over-limit.rs: 401 code lines (limit 400); move one decision with its inputs and tests into a child.',
    ]);
});

test('Rust file boundary counts multibyte comments around short code', () => {
    const base = [
        'fn read() {',
        '    let glyphs = "→😀"; // trailing comment → 😀',
        '    /* block before short code → 😀',
        '       still a comment',
        '    */',
        '} /* block after short code → 😀',
        '       still a comment',
        '    */',
        'macro_rules! rows { () => {',
        '    const RAW: &str = r#"start',
        '    // literal row → 😀',
        '    "#;',
        '} };',
        '// comment-only line → 😀',
        'const AFTER: &str = "/* literal */";',
    ];
    for (const count of [400, 401]) {
        const source = base
            .concat(Array.from({ length: count - 9 }, (_, index) => `const LINE_${index}: usize = ${index};`))
            .join('\n');
        const result = rust.count(source, 'multibyte.rs');
        assert.equal(result.lines, count);
        assert.equal(Boolean(fileFinding('multibyte.rs', result.lines)), count === 401);
    }
});
