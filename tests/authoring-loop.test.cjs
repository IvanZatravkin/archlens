const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DEMO_DIR = path.join(ROOT, 'examples', 'demo');
const LOOP_DIR = path.join(ROOT, 'examples', 'authoring-loop');
const FIXTURE_DIR = path.join(LOOP_DIR, 'fixture');

function runCli(script, args) {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'dist', 'cli', script), ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60_000,
    });
    assert.ifError(result.error);
    return result;
}

test('authoring loop rejects wrong channel/anchor, shows unchecked call label, renders HTML, and flags an extra Mermaid edge', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-authoring-loop-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const reviewDir = path.join(tmp, 'review');
    const reviewRun = runCli('review.js', [
        '--base-dir',
        path.join(FIXTURE_DIR, 'before'),
        '--head-dir',
        path.join(FIXTURE_DIR, 'after'),
        '--config',
        path.join(FIXTURE_DIR, 'archlens.config.json'),
        '--out',
        reviewDir,
    ]);
    assert.equal(reviewRun.status, 0, reviewRun.stderr);

    // A wrong worker channel fails check while an anchor-backed call arrow still passes honestly as "not checked yet".
    const badReport = runCli('report.js', [
        'check',
        '--report',
        path.join(LOOP_DIR, 'report.bad.yaml'),
        '--review',
        reviewDir,
    ]);
    assert.equal(badReport.status, 1);
    const expectedReportError = fs.readFileSync(path.join(LOOP_DIR, 'report-check-error.txt'), 'utf8').trim();
    assert.equal(badReport.stdout.trim(), expectedReportError);

    // Changing an anchor quote also fails check.
    const badAnchorYaml = path.join(tmp, 'bad-anchor.yaml');
    fs.writeFileSync(
        badAnchorYaml,
        fs
            .readFileSync(path.join(LOOP_DIR, 'report.yaml'), 'utf8')
            .replace("quote: 'ctx.destination'", "quote: 'missingSink()'"),
    );
    const badAnchor = runCli('report.js', ['check', '--report', badAnchorYaml, '--review', reviewDir]);
    assert.equal(badAnchor.status, 1);
    assert.match(
        badAnchor.stdout,
        /FAIL before\/box out anchor 1: quote "missingSink\(\)" is not in src\/main\.ts:6-6 at base/,
    );

    // Fixed editable report passes check (including the unverified call arrow) and renders to HTML and text.
    const goodCheck = runCli('report.js', [
        'check',
        '--report',
        path.join(LOOP_DIR, 'report.yaml'),
        '--review',
        reviewDir,
    ]);
    assert.equal(goodCheck.status, 0, goodCheck.stdout + goodCheck.stderr);
    assert.match(goodCheck.stdout, /PASS after\/arrow unchecked_call/);

    const htmlOut = path.join(tmp, 'report-html');
    const renderRun = runCli('report.js', [
        'render',
        '--report',
        path.join(LOOP_DIR, 'report.yaml'),
        '--review',
        reviewDir,
        '--out',
        htmlOut,
    ]);
    assert.equal(renderRun.status, 0, renderRun.stderr);
    const html = fs.readFileSync(path.join(htmlOut, 'report.html'), 'utf8');
    const txt = fs.readFileSync(path.join(htmlOut, 'report.txt'), 'utf8');
    assert.match(html, /Audio mixing moves to a DSP worker \(#12\)/);
    assert.match(html, /not checked yet/);
    assert.match(txt, /arrow unchecked_call mix -> out call \[unmarked\] "not checked yet"/);
    assert.ok(fs.existsSync(path.join(htmlOut, 'diffs.html')));

    const checkDiagram = (name, docFile) => {
        const headCopy = path.join(tmp, `after-${name}`);
        fs.cpSync(path.join(DEMO_DIR, 'after'), headCopy, { recursive: true });
        fs.mkdirSync(path.join(headCopy, 'docs'), { recursive: true });
        fs.copyFileSync(path.join(LOOP_DIR, docFile), path.join(headCopy, 'docs', 'architecture.md'));

        const diagReview = path.join(tmp, `diag-review-${name}`);
        const diagRevRun = runCli('review.js', [
            '--base-dir',
            path.join(DEMO_DIR, 'before'),
            '--head-dir',
            headCopy,
            '--links',
            path.join(LOOP_DIR, 'diagram.links.yaml'),
            '--out',
            diagReview,
        ]);
        assert.equal(diagRevRun.status, 0, diagRevRun.stderr);

        const diagCmd = runCli('diagram.js', ['--report', diagReview, '--diagram', 'diagram']);
        assert.equal(diagCmd.status, 0, diagCmd.stderr);
        return diagCmd.stdout.trim();
    };

    const badDiagramOut = checkDiagram('bad', 'diagram.bad.md');
    const expectedDiagramOut = fs.readFileSync(path.join(LOOP_DIR, 'diagram-check-output.txt'), 'utf8').trim();
    assert.equal(badDiagramOut, expectedDiagramOut);

    const goodDiagramOut = checkDiagram('good', 'diagram.md');
    assert.match(goodDiagramOut, /\*\*Backed \(8\/8\)\*\*/);
    assert.doesNotMatch(goodDiagramOut, /No captured edge/);
    assert.doesNotMatch(goodDiagramOut, /Omitted links/);
});

test('authoring loop v2 E2E: contract ports, call checks, WGSL Naga IR, omitted links, proof counts, cache + check --render, and previewOnFault', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-authoring-loop-v2-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const runGit = (repoDir, args) => {
        const res = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', timeout: 20_000 });
        assert.ifError(res.error);
        assert.equal(res.status, 0, res.stderr || res.stdout);
        return res.stdout.trim();
    };

    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'shaders'), { recursive: true });
    runGit(repo, ['init', '-q']);
    runGit(repo, ['config', 'user.name', 'Test']);
    runGit(repo, ['config', 'user.email', 'test@localhost']);

    fs.writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }));
    fs.writeFileSync(
        path.join(repo, 'src', 'contracts.ts'),
        [
            'export function mixGain(samples: Float32Array, gain: number): number {',
            '    return samples.length * gain;',
            '}',
            '',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(repo, 'src', 'omitted.ts'),
        ['export function auditTelemetry(code: number): number {', '    return code + 1;', '}', ''].join('\n'),
    );
    fs.writeFileSync(
        path.join(repo, 'src', 'caller.ts'),
        [
            "import { mixGain } from './contracts';",
            "import { auditTelemetry } from './omitted';",
            '',
            'export interface Renderer {',
            '    draw(count: number): void;',
            '}',
            'export function runFrame(r: Renderer, buf: Float32Array): number {',
            '    r.draw(1);',
            '    auditTelemetry(1);',
            '    return mixGain(buf, 0.5);',
            '}',
            '',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(repo, 'shaders', 'pass.wgsl'),
        [
            'struct Params {',
            '    gain: f32,',
            '};',
            '@group(0) @binding(0) var<uniform> params: Params;',
            '@group(0) @binding(1) var accumTex: texture_2d<f32>;',
            '@compute @workgroup_size(1)',
            'fn cs_main() {',
            '    let _g = params.gain;',
            '    let _d = textureDimensions(accumTex);',
            '}',
            '',
        ].join('\n'),
    );
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-qm', 'base']);
    const baseSha = runGit(repo, ['rev-parse', 'HEAD']);

    fs.writeFileSync(
        path.join(repo, 'src', 'caller.ts'),
        [
            "import { mixGain } from './contracts';",
            "import { auditTelemetry } from './omitted';",
            '',
            'export interface Renderer {',
            '    draw(count: number): void;',
            '}',
            'export function runFrame(r: Renderer, buf: Float32Array): number {',
            '    r.draw(1);',
            '    auditTelemetry(1);',
            '    return mixGain(buf, 0.75);',
            '}',
            '',
        ].join('\n'),
    );
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-qm', 'head']);
    const headSha = runGit(repo, ['rev-parse', 'HEAD']);

    const reviewDir = path.join(tmp, 'review');
    const revRun = runCli('review.js', ['--repo', repo, '--base', baseSha, '--head', headSha, '--out', reviewDir]);
    assert.equal(revRun.status, 0, revRun.stderr);
    const { readReviewReport } = require('../dist/review/stored');
    const { data } = readReviewReport(reviewDir);
    const fingerprint = data.review.fingerprint;

    const goodYamlText = [
        'format: archlens-report/1',
        `baseRevision: '${baseSha}'`,
        `headRevision: '${headSha}'`,
        `fingerprint: ${fingerprint}`,
        'title: Module contract and call verification',
        'types:',
        '  Params:',
        '    kind: wgsl',
        '    label: Params',
        "    definition: 'struct Params { gain: f32; }'",
        "    anchor: { at: head, file: shaders/pass.wgsl, lines: '1-3' }",
        '  GainFn:',
        '    kind: ts',
        '    label: mixGain',
        "    anchor: { at: head, file: src/contracts.ts, lines: '1-3' }",
        'lanes:',
        "  - { id: cpu, label: CPU, anchor: { at: head, file: src/caller.ts, lines: '1' } }",
        "  - { id: gpu, label: GPU, anchor: { at: head, file: shaders/pass.wgsl, lines: '4' } }",
        'pictures:',
        '  - id: sys_ov',
        '    side: head',
        '    title: System overview',
        '    level: overview',
        '    bundle: true',
        '    boxes:',
        '      - id: caller',
        '        lane: cpu',
        '        row: 0',
        '        title: runFrame',
        '        marker: modified',
        '        zoom: sys_detail',
        "        anchors: [{ at: head, file: src/caller.ts, lines: '7-11' }]",
        '        outputs:',
        '          - { id: gain_out, name: runFrame, toTag: frame-result }',
        '      - id: contracts',
        '        lane: cpu',
        '        row: 1',
        '        title: contracts',
        "        anchors: [{ at: head, file: src/contracts.ts, lines: '1-3' }]",
        '        inputs:',
        "          - { id: mix_in, name: mixGain, typeRef: GainFn, anchor: { at: head, file: src/contracts.ts, lines: '1-3' } }",
        "          - { id: mix_prev, name: mixGain, typeRef: GainFn, anchor: { at: head, file: src/contracts.ts, lines: '1-3' } }",
        '      - id: omitted_box',
        '        lane: cpu',
        '        row: 2',
        '        title: telemetry',
        "        anchors: [{ at: head, file: src/omitted.ts, lines: '1-3' }]",
        '      - id: shader',
        '        lane: gpu',
        '        row: 0',
        '        title: pass.wgsl',
        "        anchors: [{ at: head, file: shaders/pass.wgsl, lines: '1-10' }]",
        '        inputs:',
        "          - { id: params_in, name: params, slot: '@group(0) @binding(0)', mode: sample, typeRef: Params }",
        '    arrows:',
        '      - id: call_mix',
        '        from: caller',
        '        to: contracts.mix_in',
        '        kind: call',
        "        anchors: [{ at: head, file: src/caller.ts, lines: '10', quote: 'mixGain(buf, 0.75)' }]",
        '      - id: call_dispatch',
        '        from: caller',
        '        to: contracts',
        '        kind: call',
        "        anchors: [{ at: head, file: src/caller.ts, lines: '8', quote: 'r.draw(1)' }]",
        '  - id: sys_detail',
        '    side: head',
        '    title: Shader detail',
        '    level: detail',
        '    overview: sys_ov',
        '    boxes:',
        '      - id: pass_fn',
        '        lane: gpu',
        '        row: 0',
        '        title: cs_main',
        "        anchors: [{ at: head, file: shaders/pass.wgsl, lines: '6-10' }]",
        'frame:',
        '  title: Compute frame',
        '  side: head',
        '  resources:',
        '    - { id: params_res, title: Params, seeded: true }',
        '    - { id: accum_res, title: Accum, seeded: true }',
        '  steps:',
        '    - id: cs',
        '      title: Compute pass',
        '      kind: compute-pass',
        "      anchors: [{ at: head, file: shaders/pass.wgsl, lines: '6-10' }]",
        '      reads:',
        "        - { resource: params_res, mode: sample, slot: '@group(0) @binding(0)', anchor: { at: head, file: shaders/pass.wgsl, lines: '8' } }",
        '',
    ].join('\n');

    const goodYamlPath = path.join(tmp, 'good.report.yaml');
    fs.writeFileSync(goodYamlPath, goodYamlText);
    const cacheDir = path.join(tmp, 'cache');
    const out1 = path.join(tmp, 'out-1');
    const out2 = path.join(tmp, 'out-2');

    // 1. One-shot check --render with disk caching
    const run1 = runCli('report.js', [
        'check',
        '--report',
        goodYamlPath,
        '--repo',
        repo,
        '--base',
        baseSha,
        '--head',
        headSha,
        '--cache',
        cacheDir,
        '--render',
        '--out',
        out1,
    ]);
    assert.equal(run1.status, 0, run1.stdout + run1.stderr);
    assert.match(run1.stdout, /PASS sys_ov\/arrow call_mix: verified \(TypeScript\)/);
    assert.match(run1.stdout, /WARN sys_ov\/arrow call_dispatch: not checked:/);
    assert.match(run1.stdout, /WARN picture sys_ov: omitted call link caller -> omitted_box/);
    assert.match(run1.stderr, /^Cache: .+ \(\d+ stores, 1 bundles,/m);
    assert.ok(fs.existsSync(path.join(out1, 'report.html')));
    assert.ok(fs.existsSync(path.join(out1, 'diffs.html')));
    assert.ok(fs.existsSync(path.join(out1, 'report.txt')));

    // 2. Repeat check --render hits bundle + store caches
    const run2 = runCli('report.js', [
        'check',
        '--report',
        goodYamlPath,
        '--repo',
        repo,
        '--base',
        baseSha,
        '--head',
        headSha,
        '--cache',
        cacheDir,
        '--render',
        '--out',
        out2,
    ]);
    assert.equal(run2.status, 0, run2.stdout + run2.stderr);
    assert.doesNotMatch(run2.stderr, /Inventoried /);
    assert.match(run2.stderr, /^Cache: .+ \(\d+ stores, 1 bundles,/m);

    // 3. Direct resolveReport + summarizeReportProofs contract assertions
    const { parseReportFile } = require('../dist/report/file');
    const { resolveReport } = require('../dist/report/resolve');
    const { summarizeReportProofs } = require('../dist/report/report-footer');
    const { getWgslParser } = require('../dist/cli/wgsl-loader');
    const { parser: wgslParser, parserKey: wgslParserKey } = await getWgslParser();

    const doc = parseReportFile(goodYamlText);
    const resolved = resolveReport(doc, data, { wgslParser, wgslParserKey });
    assert.equal(resolved.ok, true);
    assert.ok(resolved.model);
    assert.equal(resolved.model.previewFaults, undefined);
    assert.equal(resolved.model.types.find((x) => x.id === 'Params').proof, 'ir-wgsl');
    assert.equal(resolved.model.types.find((x) => x.id === 'GainFn').proof, 'verified-ts');

    const ovPic = resolved.model.pictures.find((p) => p.id === 'sys_ov');
    assert.ok(ovPic);
    assert.equal(ovPic.level, 'overview');
    assert.equal(ovPic.bundles.length, 1);
    assert.equal(ovPic.bundles[0].proof, 'not-checked');
    assert.ok(resolved.model.panels.some((p) => p.kind === 'bundle' && p.id === ovPic.bundles[0].panelId));
    assert.ok(resolved.model.panels.some((p) => p.kind === 'type' && p.typeDef?.id === 'Params'));
    assert.ok(resolved.model.panels.some((p) => p.kind === 'port' && p.port?.id === 'params_in'));

    const callerBox = ovPic.elements.find((e) => e.id === 'caller');
    const contractsBox = ovPic.elements.find((e) => e.id === 'contracts');
    const shaderBox = ovPic.elements.find((e) => e.id === 'shader');
    assert.equal(callerBox.zoom, 'sys_detail');
    assert.equal(callerBox.outputs[0].proof, 'verified-ts');
    assert.equal(contractsBox.inputs[0].proof, 'verified-ts');
    assert.equal(shaderBox.inputs[0].proof, 'ir-wgsl');
    assert.equal(ovPic.elements.find((e) => e.id === 'call_mix').arrowProof.proof, 'verified-ts');
    assert.equal(ovPic.elements.find((e) => e.id === 'call_dispatch').arrowProof.proof, 'not-checked');
    assert.equal(ovPic.elements.find((e) => e.id === 'call_dispatch').arrowProof.reason, 'dispatch');
    assert.equal(ovPic.omittedLinks.length, 1);
    assert.equal(ovPic.omittedLinks[0].from, 'caller');
    assert.equal(ovPic.omittedLinks[0].to, 'omitted_box');
    assert.equal(resolved.model.frame.steps[0].reads[0].proof, 'ir-wgsl');

    const summary = summarizeReportProofs(resolved.model);
    assert.equal(summary.arrows['verified-ts'], 1);
    assert.equal(summary.arrows['not-checked'], 1);
    assert.equal(summary.ports['verified-ts'], 3);
    assert.equal(summary.ports['ir-wgsl'], 1);
    assert.equal(summary.frameAccesses['ir-wgsl'], 1);
    assert.equal(summary.omittedLinkCount, 1);
    assert.equal(summary.faultCount, 0);

    const renderedHtml = fs.readFileSync(path.join(out1, 'report.html'), 'utf8');
    const renderedTxt = fs.readFileSync(path.join(out1, 'report.txt'), 'utf8');
    assert.match(renderedHtml, /omitted|Not drawn/i);
    assert.match(renderedTxt, /omitted links between drawn boxes \(sys_ov\):/);
    assert.match(renderedTxt, /input mixGain:.*\(port id=mix_in\)/);
    assert.match(renderedTxt, /input mixGain:.*\(port id=mix_prev\)/);

    // 4. Fault checks: refuse by default, preview only when previewOnFault === true and no structural/anchor errors
    const faultYamlText = goodYamlText
        .replace('to: contracts.mix_in', 'to: omitted_box')
        .replace(
            "slot: '@group(0) @binding(0)', mode: sample, typeRef: Params",
            "slot: '@group(0) @binding(0)', mode: storage-write, typeRef: Params",
        )
        .replace(
            "mode: sample, slot: '@group(0) @binding(0)', anchor: { at: head, file: shaders/pass.wgsl, lines: '8' }",
            "mode: storage-write, slot: '@group(0) @binding(1)', anchor: { at: head, file: shaders/pass.wgsl, lines: '9' }",
        )
        .replace('reads:\n        - { resource: params_res', 'writes:\n        - { resource: accum_res');
    const faultDoc = parseReportFile(faultYamlText);

    const defaultFaultRes = resolveReport(faultDoc, data, { wgslParser, wgslParserKey });
    assert.equal(defaultFaultRes.ok, false);
    assert.equal(defaultFaultRes.model, undefined);

    const previewFaultRes = resolveReport(faultDoc, data, { wgslParser, wgslParserKey, previewOnFault: true });
    assert.equal(previewFaultRes.ok, false);
    assert.ok(previewFaultRes.model);
    assert.equal(previewFaultRes.model.previewFaults, true);
    const previewOv = previewFaultRes.model.pictures.find((p) => p.id === 'sys_ov');
    assert.equal(previewOv.elements.find((e) => e.id === 'call_mix').arrowProof.proof, 'fault');
    assert.equal(previewOv.elements.find((e) => e.id === 'shader').inputs[0].proof, 'fault');
    assert.equal(previewFaultRes.model.frame.steps[0].writes[0].proof, 'fault');
    assert.ok(summarizeReportProofs(previewFaultRes.model).faultCount >= 3);

    // Non-fault error (unresolved anchor) MUST suppress model even when previewOnFault is true
    const badAnchorDoc = parseReportFile(
        faultYamlText.replace("quote: 'mixGain(buf, 0.75)'", "quote: 'nonexistentCall()'"),
    );
    const badAnchorPreview = resolveReport(badAnchorDoc, data, { wgslParser, wgslParserKey, previewOnFault: true });
    assert.equal(badAnchorPreview.ok, false);
    assert.equal(badAnchorPreview.model, undefined);

    // CLI --render --preview-faults exits 1 AND writes diagnostic HTML
    const faultYamlPath = path.join(tmp, 'fault.report.yaml');
    const faultOut = path.join(tmp, 'out-fault');
    fs.writeFileSync(faultYamlPath, faultYamlText);
    const faultCli = runCli('report.js', [
        'check',
        '--report',
        faultYamlPath,
        '--repo',
        repo,
        '--base',
        baseSha,
        '--head',
        headSha,
        '--cache',
        cacheDir,
        '--render',
        '--preview-faults',
        '--out',
        faultOut,
    ]);
    assert.equal(faultCli.status, 1);
    assert.ok(fs.existsSync(path.join(faultOut, 'report.html')));
    assert.match(fs.readFileSync(path.join(faultOut, 'report.html'), 'utf8'), /proof-fault/);

    const missingPortYaml = path.join(tmp, 'missing-port.report.yaml');
    const missingPortOut = path.join(tmp, 'out-missing-port');
    fs.writeFileSync(missingPortYaml, goodYamlText.replace('to: contracts.mix_in', 'to: contracts.nonexistent'));
    const missingPortCli = runCli('report.js', [
        'check',
        '--report',
        missingPortYaml,
        '--repo',
        repo,
        '--base',
        baseSha,
        '--head',
        headSha,
        '--cache',
        cacheDir,
        '--render',
        '--preview-faults',
        '--out',
        missingPortOut,
    ]);
    assert.equal(missingPortCli.status, 1);
    const missingPortText = fs.readFileSync(path.join(missingPortOut, 'report.txt'), 'utf8');
    assert.match(missingPortText, /DIAGNOSTIC PREVIEW/);
    assert.match(missingPortText, /wire caller → contracts\.nonexistent/);
    assert.match(missingPortText, /proof \[fault\]/);
    assert.ok(fs.existsSync(path.join(missingPortOut, 'report.html')));
    assert.ok(fs.existsSync(path.join(missingPortOut, 'diffs.html')));
});
