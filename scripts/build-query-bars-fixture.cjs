#!/usr/bin/env node
'use strict';

// Builds a small three-source paired barPicture fixture from extracted ArchLens measurements
// (Git changed functions + CPU self time in ms + Istanbul line coverage share + one unmeasured row).

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { commonCheckoutRoot } = require('./check-fast.cjs');

const ROOT = path.resolve(__dirname, '..');

// Extracted real CPU measurements from ArchLens (c34c8a82..f0db0a95) with multi-line bodies
// so Istanbul statementMap emits real coveredLines/executableLines alongside one unmeasured row.
const FILES = [
    {
        file: 'src/workspace/projection.ts',
        functions: [
            { name: 'projectWorkspace', changed: true, selfUs: 113658, hits: 31, covered: 4, total: 4 },
            { name: 'untouchedHelper', changed: false, selfUs: 50000, hits: 10, covered: 4, total: 4 },
        ],
    },
    {
        file: 'src/review/flow-observations.ts',
        functions: [
            { name: 'collectSideObservations', changed: true, selfUs: 82587, hits: 50, covered: 3, total: 4 },
            { name: 'projectObservations', changed: true, selfUs: 16796, hits: 50, covered: 4, total: 4 },
            { name: 'unmeasuredHelper', changed: true, selfUs: 12000, hits: null, covered: null, total: null },
            { name: 'bindFlowArrow', changed: true, selfUs: 8598, hits: 2284, covered: 2, total: 4 },
        ],
    },
];

const QUERY = {
    v: 1,
    steps: [
        ['extensions', { kind: 'changed-function' }],
        ['join', 'declaration'],
        ['attach', { kind: 'cpu-profile-by-function', as: 'cpu' }],
        ['attach', { kind: 'istanbul-by-function', as: 'test' }],
        ['where', { gt: { 'cpu.selfUs': 0 } }],
        ['orderBy', { attr: 'cpu.selfUs', direction: 'desc' }],
        ['limit', 10],
    ],
};

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function resolveArchlensBinary(env = process.env) {
    const bin = process.platform === 'win32' ? 'archlens.exe' : 'archlens';
    const sharedRoot = commonCheckoutRoot(ROOT);
    const dirs = [
        env.CARGO_TARGET_DIR && path.resolve(ROOT, env.CARGO_TARGET_DIR),
        path.join(ROOT, 'target'),
        sharedRoot && path.join(sharedRoot, 'target'),
    ].filter(Boolean);
    const candidates = [
        env.ARCHLENS_BINARY,
        path.join(ROOT, 'dist', 'bin', bin),
        ...dirs.flatMap((dir) => [path.join(dir, 'release', bin), path.join(dir, 'debug', bin)]),
    ];
    for (const candidate of candidates) {
        if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return path.resolve(candidate);
    }
    throw new Error(
        'Cannot find the Rust archlens binary for query-bars-fixture. Set ARCHLENS_BINARY or CARGO_TARGET_DIR.',
    );
}

function git(repo, args) {
    const date = '2026-12-29T12:00:00Z';
    return execFileSync('git', ['-C', repo, ...args], {
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'ArchLens Fixture',
            GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
            GIT_COMMITTER_NAME: 'ArchLens Fixture',
            GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
            GIT_AUTHOR_DATE: date,
            GIT_COMMITTER_DATE: date,
        },
    }).trim();
}

function renderFunctionLines(fn, version) {
    const v = fn.changed ? version : 0;
    return [
        `export function ${fn.name}(n: number) {`,
        `    const a = n + ${v};`,
        `    const b = a + 1;`,
        `    const c = b + 2;`,
        `    return c;`,
        `}`,
    ];
}

function renderSource(entry, version) {
    const lines = [];
    const spans = [];
    for (const fn of entry.functions) {
        const startLine = lines.length + 1;
        const body = renderFunctionLines(fn, version);
        lines.push(...body);
        const endLine = lines.length;
        spans.push({ fn, startLine, endLine, header: body[0] });
    }
    return { text: lines.join('\n') + '\n', spans };
}

function writeJson(filePath, data) {
    const bytes = Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, bytes);
    return sha256(bytes);
}

function writeCapturedInputs(tmp, head) {
    const nodes = [];
    const samples = [];
    const timeDeltas = [];
    const bundles = [];
    const coverage = {};
    let nodeId = 1;
    for (const entry of FILES) {
        const { text, spans } = renderSource(entry, 2);
        const bundlePath = path.join(tmp, entry.file);
        fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
        fs.writeFileSync(bundlePath, text);
        bundles.push({ bundlePath: entry.file, sha256: sha256(Buffer.from(text, 'utf8')) });
        const fnMap = {};
        const f = {};
        const statementMap = {};
        const s = {};
        let stmtId = 0;
        spans.forEach(({ fn, startLine, endLine, header }, index) => {
            const col = header.indexOf('{');
            nodes.push({
                id: nodeId,
                callFrame: { functionName: fn.name, url: entry.file, lineNumber: startLine - 1, columnNumber: col },
            });
            samples.push(nodeId++);
            timeDeltas.push(fn.selfUs);
            fnMap[String(index)] = {
                name: fn.name,
                loc: { start: { line: startLine, column: col }, end: { line: endLine, column: 1 } },
            };
            if (fn.hits !== null) {
                f[String(index)] = fn.hits;
                for (let offset = 0; offset < fn.total; offset += 1) {
                    const line = startLine + 1 + offset;
                    const id = String(stmtId++);
                    statementMap[id] = {
                        start: { line, column: 4 },
                        end: { line, column: 20 },
                    };
                    s[id] = offset < fn.covered ? fn.hits : 0;
                }
            }
        });
        coverage[entry.file] = { path: entry.file, fnMap, f, statementMap, s };
    }
    const profileSha = writeJson(path.join(tmp, 'profile.cpuprofile'), { nodes, samples, timeDeltas });
    const runtimeSha = writeJson(path.join(tmp, 'runtime.json'), {
        schemaVersion: 1,
        revision: head,
        cpuProfilePath: 'profile.cpuprofile',
        cpuProfileSha256: profileSha,
        bundles,
    });
    const coverageSha = writeJson(path.join(tmp, 'coverage-final.json'), coverage);
    writeJson(path.join(tmp, 'archlens-inputs.json'), {
        schemaVersion: 1,
        revision: head,
        inputs: [
            { kind: 'runtime', path: 'runtime.json', sha256: runtimeSha },
            { kind: 'istanbul-coverage', path: 'coverage-final.json', sha256: coverageSha },
        ],
    });
}

function buildFixture(outDir = path.resolve(ROOT, 'out/query-bars')) {
    const binary = resolveArchlensBinary();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-query-bars-'));
    try {
        const repo = path.join(tmp, 'repo');
        fs.mkdirSync(repo, { recursive: true });
        git(repo, ['init', '-q']);
        fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}\n');
        const commit = (version) => {
            for (const entry of FILES) {
                const full = path.join(repo, entry.file);
                fs.mkdirSync(path.dirname(full), { recursive: true });
                fs.writeFileSync(full, renderSource(entry, version).text);
            }
            git(repo, ['add', '.']);
            git(repo, ['commit', '-qm', `v${version}`]);
            return git(repo, ['rev-parse', 'HEAD']);
        };
        const base = commit(1);
        const head = commit(2);
        writeCapturedInputs(tmp, head);

        const facts = execFileSync(
            binary,
            ['report', 'facts', '--no-cache', '--repo', repo, '--base', base, '--head', head],
            { encoding: 'utf8' },
        );
        const reportPath = path.join(tmp, 'report.yaml');
        fs.writeFileSync(
            reportPath,
            [
                'format: archlens-report/1',
                facts.split('\n').slice(0, 3).join('\n'),
                'title: Which recently changed functions cost the most time, and how much of their code ran in tests?',
                'barPicture:',
                '  lead: Sampled CPU self time paired with the share of executable lines run in tests.',
                `  query: ${JSON.stringify(QUERY)}`,
                '  value: cpu.selfUs',
                '  unit: ms',
                '  label: CPU self time',
                '  rowLabel: Changed function',
                '  compare:',
                '    value: test.coveredLines',
                '    total: test.executableLines',
                '    unit: lines',
                '    label: Code run in tests',
                '    partLabel: Ran in tests',
                '    restLabel: Never ran',
                '  highlight: lowest-share',
                '',
            ].join('\n'),
        );
        fs.mkdirSync(outDir, { recursive: true });
        execFileSync(
            binary,
            [
                'report',
                'check',
                '--no-cache',
                '--report',
                reportPath,
                '--repo',
                repo,
                '--base',
                base,
                '--head',
                head,
                '--inputs',
                path.join(tmp, 'archlens-inputs.json'),
                '--render',
                '--out',
                outDir,
            ],
            { stdio: 'inherit' },
        );
        const expected = FILES.flatMap((entry) => {
            const { spans } = renderSource(entry, 2);
            return spans
                .filter(({ fn }) => fn.changed)
                .map(({ fn, startLine }) => ({
                    file: entry.file,
                    name: fn.name,
                    line: startLine,
                    valueMs: fn.selfUs / 1000,
                    covered: fn.covered,
                    total: fn.total,
                    highlight: fn.name === 'bindFlowArrow' ? 'Lowest share: 50 %' : null,
                }));
        }).sort((a, b) => b.valueMs - a.valueMs);
        writeJson(path.join(outDir, 'expected.json'), { unit: 'ms', rows: expected });
        process.stdout.write(`Wrote ${path.join(outDir, 'report.html')} (${expected.length} bars)\n`);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

if (require.main === module) buildFixture(process.argv[2] ? path.resolve(process.argv[2]) : undefined);
module.exports = { buildFixture, resolveArchlensBinary };
