'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { wgslFactsKey } = require('arch-engine/wgsl');
const { openEngine, readLimits } = require('arch-engine/engine');
const { createSnapshot } = require('arch-engine/snapshot');
const { parseDataOnlyConfig, validateConfig } = require('../dist/core/config');
const { getWgslParser } = require('../dist/cli/wgsl-loader');
const { openReportEngine } = require('../dist/report/engine-anchor');
const { parseReportFile } = require('../dist/report/file');
const { resolveReport } = require('../dist/report/resolve');
const { createComposedWgslProvider, extractRustStringConst } = require('../dist/report/wgsl-compose');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { snapshotFromText } = require('../dist/review/build');

const REV = 'a'.repeat(40);

test('validateConfig and parseDataOnlyConfig enforce data-only wgsl.compose schema and reject executable configs', () => {
    const jsonCfg = parseDataOnlyConfig(
        JSON.stringify({
            wgsl: {
                compose: [
                    {
                        shaders: ['shaders/vfx/*.wgsl'],
                        preamble: [
                            'shaders/common.wgsl',
                            { file: 'crates/engine/src/shader.rs', rustConst: 'PRELUDE' },
                        ],
                    },
                ],
            },
        }),
        'trusted.json',
    );
    assert.equal(jsonCfg.wgsl.compose.length, 1);

    const yamlCfg = parseDataOnlyConfig(
        [
            'wgsl:',
            '  compose:',
            '    - shaders: ["shaders/*.wgsl"]',
            '      preamble:',
            '        - { file: src/shader.rs, rustConst: COLOR }',
        ].join('\n'),
        'trusted.YAML',
    );
    assert.equal(yamlCfg.wgsl.compose[0].preamble[0].rustConst, 'COLOR');

    for (const badPath of ['config.js', 'config.ts', 'config.mjs', 'config.cjs', 'config.mts', 'config.cts']) {
        assert.throws(() => parseDataOnlyConfig('export default {};', badPath), /Refusing executable config/);
    }

    assert.throws(
        () =>
            validateConfig({
                wgsl: { unknownKey: true },
            }),
        /Unknown wgsl key/,
    );
    assert.throws(
        () =>
            validateConfig({
                wgsl: { compose: [{ shaders: ['a.wgsl'], preamble: ['b.wgsl'], extra: 1 }] },
            }),
        /Unknown wgsl\.compose\[0\] key/,
    );
    assert.throws(
        () =>
            validateConfig({
                wgsl: { compose: [{ shaders: ['a.wgsl'], preamble: [{ file: 'b.rs', extra: 1 }] }] },
            }),
        /Unknown wgsl\.compose\[0\]\.preamble\[0\] key/,
    );
    assert.throws(
        () =>
            validateConfig({
                wgsl: { compose: [{ shaders: [], preamble: ['b.wgsl'] }] },
            }),
        /at least 1/,
    );
    assert.throws(
        () =>
            validateConfig({
                wgsl: { compose: [{ shaders: ['a.wgsl'], preamble: [] }] },
            }),
        /1 to 16/,
    );
    for (const unsafePath of ['/abs/prelude.wgsl', '../escape.wgsl', './rel.wgsl', 'a\\b.wgsl', 'C:drive.wgsl']) {
        assert.throws(() =>
            validateConfig({
                wgsl: { compose: [{ shaders: ['a.wgsl'], preamble: [unsafePath] }] },
            }),
        );
    }
    assert.throws(
        () =>
            validateConfig({
                wgsl: { compose: [{ shaders: ['a.wgsl'], preamble: [{ file: 'a.wgsl', rustConst: 'PRELUDE' }] }] },
            }),
        /requires a \.rs file/,
    );
    assert.throws(
        () =>
            validateConfig({
                wgsl: { compose: [{ shaders: ['a.wgsl'], preamble: [{ file: 'a.rs', rustConst: '1BAD' }] }] },
            }),
        /valid Rust identifier/,
    );
});

test('extractRustStringConst parses raw and escaped strings and fails closed on non-literals or ambiguity', () => {
    const rs = `
// const PRELUDE: &str = "commented out";
/*
   nested /* comment */
   pub const PRELUDE: &str = r#"also commented"#;
*/
const OTHER: &str = "const PRELUDE: &str = \\"inside string\\";";

pub(crate) const PRELUDE: &'static str = r##"
// comment with "quotes" and #hash
struct Frame { time: f32, }
"##;

const ESCAPED: &str = "a\\nb\\tc\\r\\n\\"q\\'s\\\\z\\0\\x41\\u{03A9}";
const MACRO_RHS: &str = concat!("a", "b");
const IDENT_RHS: &str = OTHER;
const DUP: &str = "one";
#[cfg(test)]
const DUP: &str = "two";
`;

    const prelude = extractRustStringConst(rs, 'PRELUDE');
    assert.equal(prelude.ok, true);
    assert.match(prelude.text, /struct Frame \{ time: f32, \}/);
    assert.match(prelude.text, /"quotes" and #hash/);

    const escaped = extractRustStringConst(rs, 'ESCAPED');
    assert.equal(escaped.ok, true);
    assert.equal(escaped.text, 'a\nb\tc\r\n"q\'s\\z\0A\u03A9');

    assert.equal(extractRustStringConst(rs, 'MISSING').ok, false);
    assert.equal(extractRustStringConst(rs, 'MACRO_RHS').ok, false);
    assert.equal(extractRustStringConst(rs, 'IDENT_RHS').ok, false);
    const dup = extractRustStringConst(rs, 'DUP');
    assert.equal(dup.ok, false);
    assert.match(dup.reason, /2 definitions/);
});

test('createComposedWgslProvider composes Rust + WGSL preambles, remaps spans & errors, and fails closed per file', async () => {
    const { parser, parserKey } = await getWgslParser();

    const rustPrelude = `
pub const PRELUDE: &str = r#"// café Ω prelude
struct FrameUniforms {
    time: f32,
};
@group(0) @binding(0) var<uniform> frame: FrameUniforms;
fn prelude_helper(v: f32) -> f32 {
    return v * frame.time;
}
"#;
`;
    const commonWgsl = `fn common_tint(c: vec4<f32>) -> vec4<f32> {
    return c;
}
`;
    const shaderOk = `// Ω shader line 1
struct Mat {
    gain: f32,
};
@group(1) @binding(0) var<uniform> mat: Mat;

@fragment
fn fs_main() -> @location(0) vec4<f32> {
    let v = prelude_helper(mat.gain);
    return common_tint(vec4<f32>(v, 0.0, 0.0, 1.0));
}
`;
    const shaderLocalErr = `struct Mat { gain: f32, };
@group(1) @binding(0) var<uniform> mat: Mat;
@fragment
fn fs_err() -> @location(0) vec4<f32> {
    return vec4<f32>(unknown_ident, 0.0, 0.0, 1.0);
}
`;
    const shaderMissingPreamble = `@fragment fn fs_unmet() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }\n`;
    const shaderUncomposedFail = `@fragment fn fs_fail() -> @location(0) vec4<f32> { return vec4<f32>(frame.time); }\n`;

    const wgslConfig = {
        compose: [
            {
                shaders: ['shaders/ok/*.wgsl'],
                preamble: [{ file: 'crates/engine/src/shader.rs', rustConst: 'PRELUDE' }, 'shaders/common.wgsl'],
            },
            {
                shaders: ['shaders/missing/*.wgsl'],
                preamble: [{ file: 'crates/engine/src/absent.rs', rustConst: 'PRELUDE' }],
            },
        ],
    };

    const engine = openEngine(
        createSnapshot({
            files: {
                'crates/engine/src/shader.rs': rustPrelude,
                'shaders/common.wgsl': commonWgsl,
                'shaders/ok/good.wgsl': shaderOk,
                'shaders/ok/bad_local.wgsl': shaderLocalErr,
                'shaders/missing/unmet.wgsl': shaderMissingPreamble,
                'shaders/uncomposed_fail.wgsl': shaderUncomposedFail,
            },
            label: 'wgsl-compose',
        }),
        {
            providers: [createComposedWgslProvider({ parser, parserKey, wgslConfig })],
        },
    );

    const facts = engine.facts(wgslFactsKey)[0];
    const byPath = new Map(facts.files.map((f) => [f.filePath, f]));

    // 1. Composed shader: local items have remapped 1-based lines, preamble functions are excluded,
    //    and preamble structs/bindings are retained with undefined start/end.
    const good = byPath.get('shaders/ok/good.wgsl');
    assert.ok(good?.irOnly);
    assert.equal(good.irOnly.error, undefined);
    assert.deepEqual(
        good.irOnly.functions.map((f) => f.name),
        ['fs_main'],
    );
    assert.equal(good.irOnly.functions[0].start.line, 8);

    const matStruct = good.irOnly.structs.find((s) => s.name === 'Mat');
    const frameStruct = good.irOnly.structs.find((s) => s.name === 'FrameUniforms');
    assert.ok(matStruct?.start && matStruct.start.line === 2);
    assert.ok(frameStruct && frameStruct.start === undefined && frameStruct.end === undefined);

    const frameBinding = good.irOnly.bindings.find((b) => b.group === 0 && b.binding === 0);
    const matBinding = good.irOnly.bindings.find((b) => b.group === 1 && b.binding === 0);
    assert.ok(frameBinding && frameBinding.start === undefined);
    assert.ok(matBinding?.start && matBinding.start.line === 5);

    // 2. Local Naga error line is remapped back to original shader line (line 5, not line 16).
    const badLocal = byPath.get('shaders/ok/bad_local.wgsl');
    assert.ok(badLocal?.irOnly?.error);
    assert.match(badLocal.irOnly.error, /wgsl:5:\d+/);

    // 3. Missing preamble fails closed per file without breaking sibling shaders.
    const unmet = byPath.get('shaders/missing/unmet.wgsl');
    assert.ok(unmet?.irOnly?.error);
    assert.match(unmet.irOnly.error, /unavailable in captured snapshot/);

    // 4. Uncomposed Naga failure appends compose configuration hint.
    const uncomposed = byPath.get('shaders/uncomposed_fail.wgsl');
    assert.ok(uncomposed?.irOnly?.error);
    assert.match(uncomposed.irOnly.error, /no wgsl\.compose rule matched/);

    // 5. Preamble-side Naga error is annotated with preamble file/const and local line.
    const badPreambleEngine = openEngine(
        createSnapshot({
            files: {
                'crates/engine/src/bad.rs': 'pub const BAD: &str = "struct X { bad: MissingType, };\\n";\n',
                'shaders/use_bad.wgsl': '@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }\n',
            },
            label: 'bad-preamble',
        }),
        {
            providers: [
                createComposedWgslProvider({
                    parser,
                    parserKey,
                    wgslConfig: {
                        compose: [
                            {
                                shaders: ['shaders/use_bad.wgsl'],
                                preamble: [{ file: 'crates/engine/src/bad.rs', rustConst: 'BAD' }],
                            },
                        ],
                    },
                }),
            ],
        },
    );
    const badPreambleFact = badPreambleEngine.facts(wgslFactsKey)[0].files[0];
    assert.match(badPreambleFact.irOnly.error, /\(preamble crates\/engine\/src\/bad\.rs::BAD:1:\d+\)/);

    // 6. ConfigKey invalidation when compose rules change.
    const p1 = createComposedWgslProvider({ parser, parserKey, wgslConfig });
    const p2 = createComposedWgslProvider({
        parser,
        parserKey,
        wgslConfig: { compose: [{ shaders: ['shaders/other/*.wgsl'], preamble: ['shaders/common.wgsl'] }] },
    });
    assert.notEqual(p1.configKey, p2.configKey);

    // 7. Limits on unmet file carry file location so provider-wide unavailable limits remain absent.
    const limits = readLimits(engine, 'wgsl');
    assert.ok(
        limits.some(
            (l) =>
                l.location?.file === 'shaders/missing/unmet.wgsl' && /unavailable in captured snapshot/.test(l.detail),
        ),
    );
    assert.equal(
        limits.some((l) => !l.location?.file && /unavailable in captured snapshot/.test(l.detail)),
        false,
    );
});

test('createComposedWgslProvider remaps syntax+ir functions and spans when syntax parser is present', () => {
    const preamble = 'fn pre_fn() -> f32 { return 1.0; }\n';
    const shader = 'fn local_fn() -> f32 { return pre_fn(); }\n';
    const preBytes = Buffer.byteLength(preamble, 'utf8');
    const fnStart = preBytes;
    const fnEnd = preBytes + Buffer.byteLength(shader, 'utf8') - 1;
    const callStart = preBytes + shader.indexOf('pre_fn');
    const callEnd = callStart + 'pre_fn'.length;

    const mockParser = {
        key: 'mock-syntax-ir',
        syntaxAvailable: true,
        parse(full) {
            assert.equal(full, preamble + shader);
            return {
                syntax: {
                    aliases: [],
                    types: [],
                    functions: [
                        { name: 'pre_fn', stages: [], span: [0, preBytes - 1], calls: [], bindings: [] },
                        {
                            name: 'local_fn',
                            stages: [],
                            span: [fnStart, fnEnd],
                            bindings: [],
                            calls: [
                                {
                                    name: 'pre_fn',
                                    shape: 'expression',
                                    nameSpan: [callStart, callEnd],
                                    phrase: [callStart, callEnd + 2],
                                },
                            ],
                        },
                    ],
                },
                ir: {
                    ok: true,
                    version: '30.0.2',
                    functions: [
                        {
                            name: 'pre_fn',
                            span: { start: 0, end: preBytes - 1 },
                            stage: null,
                            locationDerived: false,
                            isTrivial: false,
                            canonicalForm: 'pre',
                            canonicalKind: 'naga-ir',
                            canonicalVersion: '30.0.2',
                            canonicalCertainty: 'structural (IR)',
                            calls: [],
                        },
                        {
                            name: 'local_fn',
                            span: { start: fnStart, end: fnEnd },
                            stage: null,
                            locationDerived: false,
                            isTrivial: false,
                            canonicalForm: 'local',
                            canonicalKind: 'naga-ir',
                            canonicalVersion: '30.0.2',
                            canonicalCertainty: 'structural (IR)',
                            calls: [
                                {
                                    callee: 'pre_fn',
                                    target: 'pre_fn',
                                    callKind: 'user',
                                    span: { start: callStart, end: callEnd + 2 },
                                },
                            ],
                        },
                    ],
                },
            };
        },
    };

    const engine = openEngine(
        createSnapshot({
            files: { 'shaders/pre.wgsl': preamble, 'shaders/main.wgsl': shader },
            label: 'syntax-ir',
        }),
        {
            providers: [
                createComposedWgslProvider({
                    parser: mockParser,
                    wgslConfig: { compose: [{ shaders: ['shaders/main.wgsl'], preamble: ['shaders/pre.wgsl'] }] },
                }),
            ],
        },
    );

    const mainFact = engine.facts(wgslFactsKey)[0].files.find((f) => f.filePath === 'shaders/main.wgsl');
    assert.deepEqual(
        mainFact.functions.map((f) => f.name),
        ['local_fn'],
    );
    assert.equal(mainFact.functions[0].start.line, 1);
    assert.equal(mainFact.functions[0].calls[0].nameSpanValid, true);
});

test('openReportEngine + resolveReport verify composed WGSL port and frame access with local vertex priority', async () => {
    const { parser, parserKey } = await getWgslParser();
    const config = validateConfig({
        wgsl: {
            compose: [
                {
                    shaders: ['shaders/hud.wgsl'],
                    preamble: [{ file: 'src/shader.rs', rustConst: 'PRELUDE' }],
                },
            ],
        },
    });
    const snap = {
        ...snapshotFromText(
            {
                'src/shader.rs': `
pub const PRELUDE: &str = r#"
struct FrameUniforms { time: f32, };
@group(0) @binding(0) var<uniform> frame: FrameUniforms;
@vertex
fn vs_fullscreen(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
"#;
`,
                'shaders/hud.wgsl': `struct Mat { alpha: f32, };
@group(1) @binding(0) var<uniform> mat: Mat;
@vertex
fn vs_panel(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(frame.time, mat.alpha, 0.0, 1.0);
}
@fragment
fn fs_panel() -> @location(0) vec4<f32> {
    return vec4<f32>(mat.alpha, 0.0, 0.0, 1.0);
}
`,
                'shaders/broken_unmet.wgsl':
                    '@fragment fn fs_bad() -> @location(0) vec4<f32> { return vec4<f32>(frame.time); }\n',
            },
            'ComposedWGSL',
        ),
        revision: REV,
    };

    const data = await assembleReviewBundle(snap, snap, { config, title: 'ComposedWGSL' });
    assert.deepEqual(data.wgslConfig, config.wgsl);

    const doc = parseReportFile(
        [
            'format: archlens-report/1',
            `revision: '${REV}'`,
            'title: Composed WGSL report',
            'lanes:',
            '  - id: gpu',
            '    label: GPU',
            "    anchor: { at: head, file: shaders/hud.wgsl, lines: '1' }",
            'pictures:',
            '  - id: pipeline',
            '    side: head',
            '    boxes:',
            '      - id: hud',
            '        lane: gpu',
            '        title: HudPass',
            "        anchors: [{ at: head, file: shaders/hud.wgsl, lines: '3-10' }]",
            '        inputs:',
            '          - id: mat_in',
            '            name: mat',
            '            slot: "@group(1) @binding(0)"',
            '            type: Mat',
            "            anchor: { at: head, file: shaders/hud.wgsl, lines: '2' }",
            'frame:',
            '  title: HUD pass reads material uniform',
            '  resources:',
            '    - { id: mat-buf, title: Mat uniform, seeded: true }',
            '  steps:',
            '    - id: draw-hud',
            '      title: Draw HUD',
            '      kind: render-pass',
            "      anchors: [{ at: head, file: shaders/hud.wgsl, lines: '3-6' }]",
            '      reads:',
            '        - resource: mat-buf',
            '          mode: sample',
            '          slot: "@vertex @group(1) @binding(0)"',
            "          anchor: { at: head, file: shaders/hud.wgsl, lines: '5' }",
            '',
        ].join('\n'),
    );

    const engineFromData = openReportEngine(data, 'head', {
        wgslParser: parser,
        wgslParserKey: parserKey,
        cache: false,
    });
    assert.ok(engineFromData);
    const hudFact = engineFromData.facts(wgslFactsKey)[0].files.find((f) => f.filePath === 'shaders/hud.wgsl');
    assert.equal(hudFact.irOnly.error, undefined);

    const res = resolveReport(doc, data, { wgslParser: parser, wgslParserKey: parserKey, cache: false });
    assert.equal(res.ok, true, JSON.stringify(res.findings));
    const hudBox = res.model.pictures[0].elements.find((e) => e.kind === 'box');
    assert.equal(hudBox.inputs[0].proof, 'ir-wgsl');
    assert.equal(res.model.frame.steps[0].reads[0].proof, 'ir-wgsl');
});
