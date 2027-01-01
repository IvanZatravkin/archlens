#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { READONLY_GIT_FLAGS, readonlyGitEnv, git, resolveRevision, mergeBase } = require('../dist/core/snapshots.js');
const { resolveBinary: launchResolveBinary } = require('../dist/cli/launch.js');

const REPO_ROOT = path.resolve(__dirname, '..');

function assertGitRef(ref) {
    // oxlint-disable-next-line no-control-regex -- C0 control bytes are rejected in Git revisions.
    if (!ref || ref.startsWith('-') || /[\x00-\x1f]/.test(ref)) {
        throw new Error(`Invalid Git revision: ${JSON.stringify(ref)}`);
    }
}

function gitErrDetail(error) {
    const stderr = error?.stderr ? String(error.stderr).trim() : '';
    return stderr || error?.message || String(error);
}

function parseArgs(argv) {
    const opts = {
        base: undefined,
        head: 'HEAD',
        all: false,
        noHints: false,
        requireBinary: false,
        strictGaps: false,
        tagsFile: '.archlens/tags.yaml',
        mapDir: '.archlens/project-map',
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--all') opts.all = true;
        else if (arg === '--no-hints') opts.noHints = true;
        else if (arg === '--require-binary') opts.requireBinary = true;
        else if (arg === '--strict-gaps') opts.strictGaps = true;
        else if (arg === '--base' && argv[i + 1]) opts.base = argv[++i];
        else if (arg === '--head' && argv[i + 1]) opts.head = argv[++i];
        else if (arg === '--tags-file' && argv[i + 1]) opts.tagsFile = argv[++i];
        else if (arg === '--map-dir' && argv[i + 1]) opts.mapDir = argv[++i];
        else throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
    return opts;
}

function isRegularFile(filePath) {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function resolveBinary(repoRoot) {
    try {
        return launchResolveBinary('query', { packageRoot: repoRoot });
    } catch {
        if (process.env.ARCHLENS_BINARY) return undefined;
    }
    const exe = process.platform === 'win32' ? 'archlens.exe' : 'archlens';
    const bases = [process.env.CARGO_TARGET_DIR, path.join(repoRoot, 'target')].filter(Boolean);
    for (const base of bases) {
        for (const profile of ['release', 'debug']) {
            const candidate = path.join(base, profile, exe);
            if (isRegularFile(candidate)) return candidate;
        }
    }
    return undefined;
}

function detectBase(repoRoot, explicitBase, head) {
    if (explicitBase) {
        assertGitRef(explicitBase);
        return explicitBase;
    }
    assertGitRef(head);
    let hasOriginDev = true;
    try {
        git(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/dev']);
    } catch (error) {
        if (error && error.status === 1) hasOriginDev = false;
        else throw new Error(`Failed to check refs/remotes/origin/dev: ${gitErrDetail(error)}`, { cause: error });
    }
    if (!hasOriginDev) return undefined;
    try {
        const headSha = resolveRevision(repoRoot, head);
        const baseSha = mergeBase(repoRoot, 'origin/dev', headSha);
        return baseSha && baseSha !== headSha ? baseSha : undefined;
    } catch (error) {
        throw new Error(`Failed to compute merge-base with origin/dev: ${gitErrDetail(error)}`, { cause: error });
    }
}

function formatError(err) {
    if (err.code === 'unknown-tag' || err.code === 'dangling-feature') {
        const suggestions = (err.suggestions ?? []).map((s) => s.id).join(', ');
        const where = `${err.file}:${err.tagLine || err.line}`;
        const hint = suggestions ? ` (nearest: ${suggestions})` : '';
        return `Error [${err.code}] ${where}: @${err.dimension} ${err.value}${hint}`;
    }
    if (err.code === 'missing-topic') {
        return `Error [missing-topic] ${err.file}:${err.line}: ${err.kind} ${err.symbol} lacks @topic`;
    }
    if (err.code === 'untagged-feature') {
        return `Error [untagged-feature] ${err.featureId} (${err.status}): ${err.title}`;
    }
    return `Error [${err.code}] ${JSON.stringify(err)}`;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const binary = resolveBinary(REPO_ROOT);
    if (!binary) {
        console.log('[check-tags] NOT RUN: native archlens binary absent (run node scripts/build-rust.cjs)');
        process.exitCode = opts.requireBinary ? 1 : 0;
        return;
    }
    const tagsPath = path.isAbsolute(opts.tagsFile) ? opts.tagsFile : path.join(REPO_ROOT, opts.tagsFile);
    if (!isRegularFile(tagsPath)) {
        console.log(`[check-tags] SKIP: ${opts.tagsFile} not present`);
        process.exitCode = 0;
        return;
    }

    const base = detectBase(REPO_ROOT, opts.base, opts.head);
    const rulesMod = await import(pathToFileURL(path.join(REPO_ROOT, 'clients', 'query', 'tag-rules.mjs')).href);
    const report = await rulesMod.checkTagRules({
        repo: REPO_ROOT,
        head: opts.head,
        base,
        tagsFile: opts.tagsFile,
        mapDir: opts.mapDir,
        binary,
        rules: { unknownValues: true, requireTags: true, duplicateHint: !opts.noHints },
        showAll: opts.all,
    });

    const stats = report.stats ?? {
        totalTags: 0,
        newExportedDeclarations: 0,
        checkedFeatures: 0,
        duplicateCandidates: 0,
    };
    console.log(
        `[check-tags] Checked ${stats.totalTags} tag(s), ${stats.newExportedDeclarations} new exported declaration(s), ${stats.checkedFeatures} map feature(s), ${stats.duplicateCandidates} duplicate candidate(s) (head=${opts.head}${base ? `, base=${base}` : ''}, status=${report.status}).`,
    );

    for (const err of report.errors) console.error(formatError(err));
    for (const hint of report.hints) console.log(`Hint (non-blocking): ${hint.message}`);

    if (report.limits.length || report.unmeasured.length) {
        console.log(
            `[check-tags] Gaps: ${report.limits.length} limit(s), ${report.unmeasured.length} unmeasured step(s).`,
        );
        for (const lim of report.limits.slice(0, 10)) {
            console.log(`  - [${lim.kind}] ${lim.detail}`);
        }
    }

    if (report.errors.length > 0 || report.status === 'violation') {
        process.exitCode = 1;
    } else if (opts.strictGaps && report.status === 'unknown') {
        process.exitCode = 1;
    } else {
        process.exitCode = 0;
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(`[check-tags] FAILED: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = { detectBase, READONLY_GIT_FLAGS, readonlyGitEnv };
