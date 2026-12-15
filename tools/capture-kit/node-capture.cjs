'use strict';

// Node wrapper: runs a project command with --cpu-prof and NODE_V8_COVERAGE,
// collects the raw files without converting them, and writes runtime.json + archlens-inputs.json.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { copyBundlesWithMaps, readGitState, writeInputsManifest, writeRuntimeManifest } = require('./manifest.cjs');

function parseCli(argv) {
    const sep = argv.indexOf('--');
    const head = sep >= 0 ? argv.slice(0, sep) : argv;
    const cmd = sep >= 0 ? argv.slice(sep + 1) : [];
    const opts = { repo: '.', out: '', bundleDir: '', sourceRoot: '' };
    for (let i = 0; i < head.length; i++) {
        const a = head[i];
        if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--repo') opts.repo = head[++i] || '.';
        else if (a === '--out') opts.out = head[++i] || '';
        else if (a === '--bundle-dir') opts.bundleDir = head[++i] || '';
        else if (a === '--source-root') opts.sourceRoot = head[++i] || '';
        else throw new Error(`Unknown option: ${a}`);
    }
    return { opts, cmd };
}

function mergeV8CoverageFiles(covDir) {
    if (!fs.existsSync(covDir)) return [];
    const merged = [];
    for (const file of fs.readdirSync(covDir).sort()) {
        if (!file.endsWith('.json')) continue;
        const data = JSON.parse(fs.readFileSync(path.join(covDir, file), 'utf8'));
        if (Array.isArray(data.result)) merged.push(...data.result);
    }
    return merged;
}

function main() {
    const { opts, cmd } = parseCli(process.argv.slice(2));
    if (opts.help) {
        console.log('Usage: node node-capture.cjs --repo <dir> --out <dir> [--bundle-dir <dir>] -- <cmd> [args...]');
        return;
    }
    if (!opts.out || !cmd.length) {
        throw new Error('Provide --out <dir> and a command after `--`.');
    }

    const repoDir = path.resolve(opts.repo);
    const outDir = path.resolve(opts.out);
    fs.mkdirSync(outDir, { recursive: true });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-node-capture-'));
    const cpuTmp = path.join(tmp, 'cpu');
    const covTmp = path.join(tmp, 'cov');
    fs.mkdirSync(cpuTmp, { recursive: true });
    fs.mkdirSync(covTmp, { recursive: true });

    try {
        const extraNodeOpts = `--cpu-prof --cpu-prof-dir=${cpuTmp}`;
        const existingNodeOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
        const res = spawnSync(cmd[0], cmd.slice(1), {
            cwd: repoDir,
            stdio: 'inherit',
            env: {
                ...process.env,
                NODE_OPTIONS: `${existingNodeOpts}${extraNodeOpts}`,
                NODE_V8_COVERAGE: covTmp,
            },
        });
        if (res.error) throw res.error;
        if (res.status !== 0) {
            throw new Error(`Target command exited with status ${res.status}`);
        }

        const cpuFiles = fs
            .readdirSync(cpuTmp)
            .filter((f) => f.endsWith('.cpuprofile'))
            .sort((a, b) => fs.statSync(path.join(cpuTmp, b)).size - fs.statSync(path.join(cpuTmp, a)).size || a.localeCompare(b));
        if (!cpuFiles.length) {
            throw new Error(`No .cpuprofile emitted in ${cpuTmp}`);
        }
        const cpuProfilePath = 'node.cpuprofile';
        fs.copyFileSync(path.join(cpuTmp, cpuFiles[0]), path.join(outDir, cpuProfilePath));

        const covScripts = mergeV8CoverageFiles(covTmp);
        const coveragePath = covScripts.length ? 'coverage.json' : undefined;
        if (coveragePath) {
            fs.writeFileSync(path.join(outDir, coveragePath), JSON.stringify({ result: covScripts }));
        }

        const bundles = opts.bundleDir ? copyBundlesWithMaps(path.resolve(opts.bundleDir), outDir) : [];
        const git = readGitState(repoDir);
        const command = cmd.join(' ');
        const toolVersions = { node: process.versions.node };

        writeRuntimeManifest(outDir, {
            revision: git.revision,
            cpuProfilePath,
            coveragePath,
            bundles,
            sourceRoot: opts.sourceRoot || path.basename(repoDir),
            command,
            toolVersions,
        });
        writeInputsManifest(
            outDir,
            [{ kind: 'runtime', path: 'runtime.json' }],
            { revision: git.revision, command, toolVersions },
        );
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

try {
    main();
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
}
