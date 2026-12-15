'use strict';

// Test wrapper: runs Jest or Playwright with the JSON reporter and optionally captures
// per-test-file coverage so ArchLens knows which tests exercise which source files.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { readGitState, slash, writeInputsManifest } = require('./manifest.cjs');

function extractExercisedFilesFromIstanbul(covJson, repoDir) {
    const prefix = slash(path.resolve(repoDir)).replace(/\/+$/, '') + '/';
    const files = new Set();
    for (const [rawKey, entry] of Object.entries(covJson)) {
        if (!entry || typeof entry !== 'object') continue;
        const sHit = Object.values(entry.s || {}).some((n) => n > 0);
        const fHit = Object.values(entry.f || {}).some((n) => n > 0);
        if (!sHit && !fHit) continue;
        const cand = slash(entry.path || rawKey);
        const rel = cand.startsWith(prefix) ? cand.slice(prefix.length) : cand;
        if (!rel.includes('node_modules/')) files.add(rel);
    }
    return [...files].sort();
}

function extractExercisedFilesFromV8Dir(covDir, repoDir) {
    const prefix = slash(path.resolve(repoDir)).replace(/\/+$/, '') + '/';
    const files = new Set();
    for (const file of fs.readdirSync(covDir)) {
        if (!file.endsWith('.json')) continue;
        const data = JSON.parse(fs.readFileSync(path.join(covDir, file), 'utf8'));
        for (const script of data.result || []) {
            if (!script.url || script.url.startsWith('node:') || script.url.includes('node_modules/')) continue;
            const hit = (script.functions || []).some((fn) => (fn.ranges || []).some((r) => r.count > 0));
            if (!hit) continue;
            const clean = slash(script.url.replace(/^file:\/\//, ''));
            const rel = clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
            files.add(rel);
        }
    }
    return [...files].sort();
}

function collectTestFilesFromReport(framework, report, repoDir) {
    const prefix = slash(path.resolve(repoDir)).replace(/\/+$/, '') + '/';
    const normalize = (p) => {
        const s = slash(p);
        return s.startsWith(prefix) ? s.slice(prefix.length) : s;
    };
    const files = new Set();
    if (framework === 'jest') {
        for (const suite of report.testResults || []) {
            if (suite && suite.name) files.add(normalize(suite.name));
        }
    } else if (framework === 'playwright') {
        const walk = (suite) => {
            if (suite.file) files.add(normalize(suite.file));
            for (const spec of suite.specs || []) {
                if (spec.file) files.add(normalize(spec.file));
            }
            for (const child of suite.suites || []) walk(child);
        };
        for (const suite of report.suites || []) walk(suite);
    }
    return [...files].sort();
}

function main() {
    const { values: v } = parseArgs({
        options: {
            repo: { type: 'string' },
            out: { type: 'string' },
            framework: { type: 'string' },
            'per-test-coverage': { type: 'boolean' },
            help: { type: 'boolean' },
        },
        allowPositionals: true,
    });

    if (v.help) {
        console.log(
            'Usage: node test-capture.cjs --repo <dir> --out <dir> --framework jest|playwright [--per-test-coverage]',
        );
        return;
    }
    if (!v.out || !v.framework || !['jest', 'playwright'].includes(v.framework)) {
        throw new Error('Provide --out <dir> and --framework jest|playwright.');
    }

    const repoDir = path.resolve(v.repo || '.');
    const outDir = path.resolve(v.out);
    fs.mkdirSync(outDir, { recursive: true });
    const git = readGitState(repoDir);

    const reportName = 'test-results.json';
    const reportPath = path.join(outDir, reportName);

    if (v.framework === 'jest') {
        const res = spawnSync('npx', ['jest', '--json', `--outputFile=${reportPath}`], {
            cwd: repoDir,
            stdio: 'inherit',
        });
        if (res.error) throw res.error;
        if (!fs.existsSync(reportPath)) {
            throw new Error(`Jest did not write ${reportPath} (exit ${res.status})`);
        }
    } else {
        const res = spawnSync('npx', ['playwright', 'test', '--reporter=json'], {
            cwd: repoDir,
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
        });
        if (res.error) throw res.error;
        if (!res.stdout.trim()) {
            throw new Error(`Playwright produced no JSON output (exit ${res.status}): ${res.stderr}`);
        }
        fs.writeFileSync(reportPath, res.stdout, 'utf8');
    }

    const entries = [{ kind: v.framework === 'jest' ? 'jest-json' : 'playwright-json', path: reportName }];

    if (v['per-test-coverage']) {
        const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        const testFiles = collectTestFilesFromReport(v.framework, report, repoDir);
        const perTestFiles = {};
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-test-cov-'));
        try {
            for (let i = 0; i < testFiles.length; i++) {
                const tf = testFiles[i];
                const stepDir = path.join(tmp, `t-${i}`);
                fs.mkdirSync(stepDir, { recursive: true });
                if (v.framework === 'jest') {
                    spawnSync(
                        'npx',
                        [
                            'jest',
                            '--runTestsByPath',
                            tf,
                            '--coverage',
                            '--coverageReporters=json',
                            `--coverageDirectory=${stepDir}`,
                        ],
                        { cwd: repoDir, stdio: 'ignore' },
                    );
                    const covFile = path.join(stepDir, 'coverage-final.json');
                    if (fs.existsSync(covFile)) {
                        perTestFiles[tf] = extractExercisedFilesFromIstanbul(
                            JSON.parse(fs.readFileSync(covFile, 'utf8')),
                            repoDir,
                        );
                    }
                } else {
                    spawnSync('npx', ['playwright', 'test', tf], {
                        cwd: repoDir,
                        stdio: 'ignore',
                        env: { ...process.env, NODE_V8_COVERAGE: stepDir },
                    });
                    perTestFiles[tf] = extractExercisedFilesFromV8Dir(stepDir, repoDir);
                }
            }
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }

        const mapName = 'test-file-coverage.json';
        fs.writeFileSync(path.join(outDir, mapName), JSON.stringify({ perTestFiles }, null, 2) + '\n', 'utf8');
        entries.push({ kind: 'test-file-coverage', path: mapName });
    }

    writeInputsManifest(outDir, entries, {
        revision: git.revision,
        command: `node test-capture.cjs --framework ${v.framework}${v['per-test-coverage'] ? ' --per-test-coverage' : ''}`,
        toolVersions: { node: process.versions.node },
    });
}

try {
    main();
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
}
