#!/usr/bin/env node
/* Reproducible whole authored-project snapshot, without executing target modules. */
const fs = require('node:fs'),
    path = require('node:path'),
    os = require('node:os'),
    { execFileSync } = require('node:child_process');
const { readGit, analyze, compare } = require('../dist/core');
const { atlasData, renderAtlasHtml } = require('../dist/atlas/report');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-self-'));
const dirs = ['src', 'scripts', 'tests'];
function copy(dir) {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isSymbolicLink()) throw new Error('Unexpected symlink ' + p);
        if (e.isDirectory()) copy(p);
        else {
            fs.mkdirSync(path.dirname(path.join(temp, p)), { recursive: true });
            fs.copyFileSync(path.join(root, p), path.join(temp, p));
        }
    }
}
try {
    for (const dir of dirs) copy(dir);
    for (const file of ['package.json', 'tsconfig.json', '.gitignore'])
        fs.copyFileSync(path.join(root, file), path.join(temp, file));
    const git = (...args) =>
        execFileSync('git', ['-C', temp, ...args], {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
                ...process.env,
                GIT_AUTHOR_DATE: '2026-10-21T00:00:00+00:00',
                GIT_COMMITTER_DATE: '2026-10-21T00:00:00+00:00',
            },
        }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'ArchLens local validation');
    git('config', 'user.email', 'validation@localhost');
    git('add', '.');
    git('commit', '-m', 'Reproducible authored-source snapshot for atlas validation');
    const s = readGit(temp, 'HEAD');
    s.label = 'ArchLens 0.2.1 authored source';
    s.scopeNote =
        'All authored src/, scripts/ and tests/ copied into a local Git snapshot. No installed package implementations, vendor engine, emitted dist/, generated examples or evidence. No target modules executed.';
    const a = analyze(s),
        review = compare(a, a, s, s);
    review.title = 'ArchLens 0.2.1 · whole authored codebase';
    const data = atlasData(review),
        out = path.join(root, 'out', 'atlas-self');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'atlas.json'), JSON.stringify(data));
    fs.writeFileSync(path.join(out, 'atlas.html'), renderAtlasHtml(data));
    const manifest = {
        description: s.scopeNote,
        revision: s.revision,
        inventory: s.inventory,
        analyzedFiles: a.files.map((f) => ({ path: f.path, hash: f.hash })),
        metrics: a.metrics,
        unknownCounts: Object.fromEntries(
            [...new Set(a.unknowns.map((x) => x.kind))].map((k) => [k, a.unknowns.filter((x) => x.kind === k).length]),
        ),
        diagnostics: a.diagnostics,
    };
    fs.writeFileSync(path.join(out, 'provenance.json'), JSON.stringify(manifest, null, 2));
    console.log(
        JSON.stringify({
            revision: s.revision,
            ...a.metrics,
            unknownCounts: manifest.unknownCounts,
            htmlBytes: fs.statSync(path.join(out, 'atlas.html')).size,
        }),
    );
} finally {
    fs.rmSync(temp, { recursive: true, force: true });
}
