'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { executeReportCheckAndRender } = require('../dist/cli/report');
const { validateConfig } = require('../dist/core/config');
const { parseReportFile } = require('../dist/report/file');
const { assembleReviewBundle } = require('../dist/review/assemble');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { writeReviewReport } = require('../dist/review/stored');
const { getRustParser } = require('../dist/rust/modules');

const reviewCli = path.resolve(__dirname, '../dist/cli/review.js');
const reportCli = path.resolve(__dirname, '../dist/cli/report.js');

function tempDir(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-cli-pilot-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

function write(file, contents) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
}

function sourcePair(root) {
    const base = path.join(root, 'base');
    const head = path.join(root, 'head');
    for (const dir of [base, head]) {
        write(path.join(dir, 'app.ts'), 'export const value = 1;\n');
        write(path.join(dir, 'excluded.ts'), 'export const ignored = true;\n');
    }
    return { base, head };
}

function run(cli, args, cwd, env = process.env) {
    return cp.spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
}

function initGitRepo(root) {
    fs.mkdirSync(root, { recursive: true });
    const git = (...args) => cp.execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'ArchLens Test');
    git('config', 'user.email', 'test@localhost');
    write(path.join(root, 'app.ts'), 'export const value = 1;\n');
    write(path.join(root, 'excluded.ts'), 'export const ignored = true;\n');
    git('add', '.');
    git('commit', '-qm', 'fixture');
}

function directoryBytes(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).reduce((total, entry) => {
        const child = path.join(dir, entry.name);
        return total + (entry.isDirectory() ? directoryBytes(child) : entry.isFile() ? fs.statSync(child).size : 0);
    }, 0);
}

test('archlens-review accepts YAML config and refuses executable JS/TS config', (t) => {
    const root = tempDir(t);
    const { base, head } = sourcePair(root);
    const yaml = path.join(root, 'review.yaml');
    write(yaml, 'exclude:\n  - excluded.ts\n');

    const accepted = run(
        reviewCli,
        ['--base-dir', base, '--head-dir', head, '--config', yaml, '--out', path.join(root, 'accepted')],
        root,
    );
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stderr, /Inventoried 2 → 2 paths \(1 → 1 selected\)/);
    assert.match(accepted.stderr, /review\.html: \d+ bytes \(\d+\.\d{2} MB\)/);

    for (const extension of ['js', 'ts']) {
        const config = path.join(root, `config.${extension}`);
        write(config, 'module.exports = {};\n');
        const refused = run(
            reviewCli,
            [
                '--base-dir',
                base,
                '--head-dir',
                head,
                '--config',
                config,
                '--out',
                path.join(root, `refused-${extension}`),
            ],
            root,
        );
        assert.notEqual(refused.status, 0, `${extension} config unexpectedly succeeded`);
        assert.match(refused.stderr, /Refusing executable config/);
    }
});

test('archlens-review --no-html writes the report folder, reports its path, and prints written sizes', (t) => {
    const root = tempDir(t);
    const { base, head } = sourcePair(root);
    const out = path.join(root, 'no-html');
    const result = run(reviewCli, ['--base-dir', base, '--head-dir', head, '--out', out, '--no-html'], root);

    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(path.join(out, 'report', 'folder.json')));
    assert.equal(fs.existsSync(path.join(out, 'review.html')), false);
    assert.match(result.stderr, new RegExp(`Wrote ${path.join(out, 'report')}`));
    const reportBytes = directoryBytes(path.join(out, 'report'));
    assert.match(result.stderr, new RegExp(`report: ${reportBytes} bytes \\(\\d+\\.\\d{2} MB\\)`));
});

test('both CLIs print phase progress and --timings includes phase durations and peak RSS', (t) => {
    const root = tempDir(t);
    const { base, head } = sourcePair(root);
    const review = run(
        reviewCli,
        ['--base-dir', base, '--head-dir', head, '--out', path.join(root, 'timed-review'), '--no-html', '--timings'],
        root,
    );
    assert.equal(review.status, 0, review.stderr);
    assert.match(
        review.stderr,
        /Capture: start[\s\S]*TS and execution analysis: start[\s\S]*Execution\/views assembly: start[\s\S]*Rust graph: start/,
    );
    assert.match(review.stderr, /Phase timings \(phase, ms\):[\s\S]*Peak RSS: \d+ MB/);
    assert.match(review.stderr, /Capture\t\d+/);
    assert.match(review.stderr, /TS and execution analysis\t\d+/);
    assert.match(review.stderr, /Execution\/views assembly\t\d+/);
    assert.match(review.stderr, /Rust graph\t\d+/);

    const repo = path.join(root, 'repo');
    initGitRepo(repo);
    const config = path.join(root, 'report.yaml');
    write(config, 'exclude:\n  - excluded.ts\n');
    const report = run(
        reportCli,
        ['facts', '--repo', repo, '--head', 'HEAD', '--config', config, '--no-cache', '--timings'],
        root,
    );
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stderr, /Inventoried 2 → 2 paths \(1 → 1 selected\)/);
    assert.match(
        report.stderr,
        /Capture: start[\s\S]*TS and execution analysis: start[\s\S]*Rust graph: start[\s\S]*Execution\/views assembly: start/,
    );
    assert.match(report.stderr, /Phase timings \(phase, ms\):[\s\S]*Peak RSS: \d+ MB/);
    assert.match(report.stderr, /Capture\t\d+/);
    assert.match(report.stderr, /TS and execution analysis\t\d+/);
    assert.match(report.stderr, /Execution\/views assembly\t\d+/);
    assert.match(report.stderr, /Rust graph\t\d+/);
});

test('report facts --review from a non-Git directory does not print Git fatal errors', (t) => {
    const root = tempDir(t);
    const reviewDir = path.join(root, 'saved-review');
    const data = buildViews(
        snapshotFromText({ 'src/app.ts': 'export const value = 1;\n' }, 'Before'),
        snapshotFromText({ 'src/app.ts': 'export const value = 2;\n' }, 'After'),
    );
    writeReviewReport(reviewDir, data, { skipHtml: true });
    const cwd = path.join(root, 'outside-git');
    const cache = path.join(root, 'cache');
    fs.mkdirSync(cwd);

    const result = run(reportCli, ['facts', '--review', reviewDir, '--cache', cache], cwd);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /fatal: not a git repository/i);
});

test('report check help documents strict arrow outcomes and proof counts', () => {
    const result = run(reportCli, ['check', '--help'], process.cwd());
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--strict/);
    assert.match(result.stdout, /including declared-channel\s+arrows/);
    assert.match(result.stdout, /under UNKNOWN/);
    assert.match(result.stdout, /listed per-language syntactic call arrows \(Rust, Python\) pass/);
    assert.match(result.stdout, /per-language syntactic count\(s\) alongside the verified count/);
});

test('report check --strict without --render prints verified and syntactic (Rust) arrow counts', async (t) => {
    const exitCode = process.exitCode;
    t.after(() => {
        process.exitCode = exitCode;
    });
    const log = t.mock.method(console, 'log', () => {});
    const files = {
        'crates/app/src/table.rs': 'pub fn lookup_cue(id: u32) -> u32 {\n    id\n}\n',
        'crates/app/src/lib.rs': [
            'pub mod table;',
            'use crate::table::lookup_cue;',
            'pub fn play_event(id: u32) -> u32 {',
            '    lookup_cue(id)',
            '}',
            '',
        ].join('\n'),
    };
    const data = await assembleReviewBundle(
        { ...snapshotFromText(files, 'Base'), revision: 'c'.repeat(40) },
        { ...snapshotFromText(files, 'Head'), revision: 'd'.repeat(40) },
        { config: validateConfig({}), title: 'Rust-only strict check' },
    );
    const doc = parseReportFile(
        [
            'format: archlens-report/1',
            `baseRevision: ${data.review.base.revision}`,
            `headRevision: ${data.review.head.revision}`,
            `fingerprint: ${data.review.fingerprint}`,
            'title: Rust call',
            'lanes:',
            '  - id: main',
            '    label: Main',
            '    anchor: { at: head, file: crates/app/src/lib.rs, lines: "3" }',
            '  - id: table',
            '    label: Table',
            '    anchor: { at: head, file: crates/app/src/table.rs, lines: "1" }',
            'pictures:',
            '  - id: after',
            '    side: head',
            '    title: Rust call',
            '    boxes:',
            '      - id: caller',
            '        lane: main',
            '        title: play_event()',
            '        anchors: [{ at: head, file: crates/app/src/lib.rs, lines: "3-5" }]',
            '      - id: callee',
            '        lane: table',
            '        title: lookup_cue()',
            '        anchors: [{ at: head, file: crates/app/src/table.rs, lines: "1-3" }]',
            '    arrows:',
            '      - id: rust-call',
            '        from: caller',
            '        to: callee',
            '        kind: call',
            '        anchors: [{ at: head, file: crates/app/src/lib.rs, lines: "4", quote: "lookup_cue(id)" }]',
        ].join('\n'),
    );
    const rustParser = await getRustParser();
    const check = (report) =>
        executeReportCheckAndRender(
            report,
            data,
            { strict: true, rustParser },
            { shouldRender: false, printFindings: true, outDir: 'unused' },
        );
    const printed = () => log.mock.calls.flatMap((call) => call.arguments[0].split('\n'));

    const passed = await check(doc);
    assert.equal(passed.ok, true, printed().join('\n'));
    assert.equal(process.exitCode, exitCode);
    assert.ok(printed().includes('Arrows: 0 verified'));
    assert.ok(printed().includes('1 syntactic (Rust)'));

    log.mock.resetCalls();
    const unproven = structuredClone(doc);
    unproven.pictures[0].arrows.push({
        ...unproven.pictures[0].arrows[0],
        id: 'rust-return',
        from: 'callee',
        to: 'caller',
        kind: 'return',
    });
    const failed = await check(unproven);
    assert.equal(failed.ok, false);
    assert.equal(process.exitCode, 1);
    assert.ok(printed().some((line) => line.startsWith('UNKNOWN after/arrow rust-return:')));
    assert.ok(printed().includes('Arrows: 0 verified'));
    assert.ok(printed().includes('1 syntactic (Rust)'));
});

test('git wrappers enforce read-only flags and CLIs reject --out or --cache inside analysed roots', (t) => {
    const root = tempDir(t);
    const repo = path.join(root, 'repo');
    initGitRepo(repo);

    const shimDir = path.join(root, 'bin');
    const logFile = path.join(root, 'git-invocations.jsonl');
    const realGit = cp.execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    fs.mkdirSync(shimDir, { recursive: true });
    const shimPath = path.join(shimDir, 'git');
    fs.writeFileSync(
        shimPath,
        `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), locks: process.env.GIT_OPTIONAL_LOCKS }) + '\\n');
const r = cp.spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: ['inherit', 'pipe', 'pipe'] });
if (r.stdout) process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr);
process.exit(r.status ?? 1);
`,
        { mode: 0o755 },
    );

    const outOk = path.join(root, 'facts-out');
    const factsRes = run(reportCli, ['facts', '--repo', repo, '--head', 'HEAD', '--cache', outOk], root, {
        ...process.env,
        PATH: `${shimDir}:${process.env.PATH}`,
    });
    assert.equal(factsRes.status, 0, factsRes.stderr);
    const calls = fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    assert.ok(calls.length >= 2);
    for (const call of calls) {
        assert.equal(call.locks, '0');
        const joined = call.argv.join(' ');
        assert.match(joined, /-c core\.fsmonitor=false/);
        assert.match(joined, /-c core\.hooksPath=\/dev\/null/);
        assert.match(joined, /-c gc\.auto=0/);
        assert.match(joined, /-c maintenance\.auto=false/);
    }

    const reportPath = path.join(root, 'r.report.yaml');
    write(reportPath, 'format: archlens-report/1\n');
    const badReportOut = path.join(repo, 'nested-report-out');
    const rejReport = run(reportCli, ['render', '--report', reportPath, '--repo', repo, '--out', badReportOut], root);
    assert.notEqual(rejReport.status, 0);
    assert.match(rejReport.stderr, /must be outside the analysed repository/);
    assert.equal(fs.existsSync(badReportOut), false);

    const badReviewOut = path.join(repo, 'nested-review-out');
    const rejReviewOut = run(reviewCli, ['--repo', repo, '--out', badReviewOut], root);
    assert.notEqual(rejReviewOut.status, 0);
    assert.match(rejReviewOut.stderr, /must be outside the analysed repository/);
    assert.equal(fs.existsSync(badReviewOut), false);

    const badReviewCache = path.join(repo, 'nested-review-cache');
    const rejReviewCache = run(
        reviewCli,
        ['--repo', repo, '--cache', badReviewCache, '--out', path.join(root, 'safe-review-out')],
        root,
    );
    assert.notEqual(rejReviewCache.status, 0);
    assert.match(rejReviewCache.stderr, /must be outside the analysed repository/);
    assert.equal(fs.existsSync(badReviewCache), false);
});

test('report facts surfaces nested tsconfigs when root tsconfig.json is absent and report --project selects one', (t) => {
    const root = tempDir(t);
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => cp.execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'ArchLens Test');
    git('config', 'user.email', 'test@localhost');
    write(path.join(repo, 'pkg-a/tsconfig.json'), '{"compilerOptions":{"strict":true}}');
    write(path.join(repo, 'pkg-b/tsconfig.json'), '{"compilerOptions":{"strict":true}}');
    write(path.join(repo, 'pkg-a/src/lib.ts'), 'export function greet(): string { return "hi"; }\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    write(path.join(repo, 'pkg-a/src/lib.ts'), 'export function greet(): string { return "hello"; }\n');
    git('add', '.');
    git('commit', '-qm', 'head');
    const headSha = git('rev-parse', 'HEAD');

    const cacheDir = path.join(root, 'cache');
    const defaultFacts = run(
        reportCli,
        ['facts', '--repo', repo, '--base', baseSha, '--head', headSha, '--cache', cacheDir],
        root,
    );
    assert.equal(defaultFacts.status, 0, defaultFacts.stderr);
    assert.match(
        defaultFacts.stdout,
        /no root tsconfig\.json at head; discovered nested tsconfig\(s\): pkg-a\/tsconfig\.json, pkg-b\/tsconfig\.json/,
    );

    const projectFacts = run(
        reportCli,
        [
            'facts',
            '--repo',
            repo,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--project',
            'pkg-a/tsconfig.json',
            '--cache',
            cacheDir,
        ],
        root,
    );
    assert.equal(projectFacts.status, 0, projectFacts.stderr);
    assert.doesNotMatch(projectFacts.stdout, /no root tsconfig\.json at head|relevant nested tsconfig/);
    assert.match(projectFacts.stderr, /\(4 stores, 2 bundles, /);
});
