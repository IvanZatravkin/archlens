'use strict';

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function slash(p) {
    return p.split(path.sep).join('/');
}

function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

function readGitState(repoDir) {
    try {
        const revision = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        const status = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        return { revision: revision || undefined, dirty: status.length > 0 };
    } catch {
        return { revision: undefined, dirty: false };
    }
}

function copyBundlesWithMaps(bundleSourceDir, outDir) {
    if (!bundleSourceDir || !fs.existsSync(bundleSourceDir)) return [];
    const destRoot = path.join(outDir, 'bundle');
    fs.mkdirSync(destRoot, { recursive: true });
    fs.cpSync(bundleSourceDir, destRoot, { recursive: true });

    const allFiles = fs
        .readdirSync(destRoot, { recursive: true })
        .map((f) => slash(String(f)))
        .filter((f) => fs.statSync(path.join(destRoot, f)).isFile())
        .sort();

    const fileSet = new Set(allFiles);
    const bundles = [];
    for (const rel of allFiles) {
        if (!/\.(?:js|mjs|cjs)$/.test(rel)) continue;
        const bundleAbs = path.join(destRoot, rel);
        const mapRel = `${rel}.map`;
        const hasMap = fileSet.has(mapRel);
        const entry = {
            bundlePath: `bundle/${rel}`,
            sha256: sha256File(bundleAbs),
        };
        if (hasMap) {
            entry.sourceMapPath = `bundle/${mapRel}`;
            entry.sourceMapSha256 = sha256File(path.join(destRoot, mapRel));
        }
        bundles.push(entry);
    }
    return bundles;
}

function writeRuntimeManifest(outDir, opts) {
    const cpuAbs = path.join(outDir, opts.cpuProfilePath);
    const covAbs = opts.coveragePath ? path.join(outDir, opts.coveragePath) : undefined;
    const manifest = {
        schemaVersion: 1,
        ...(opts.revision ? { revision: opts.revision } : {}),
        cpuProfilePath: slash(opts.cpuProfilePath),
        cpuProfileSha256: sha256File(cpuAbs),
        ...(opts.coveragePath && covAbs && fs.existsSync(covAbs)
            ? {
                  coveragePath: slash(opts.coveragePath),
                  coverageSha256: sha256File(covAbs),
              }
            : {}),
        bundles: opts.bundles || [],
        ...(opts.sourceRoot ? { sourceRoot: slash(opts.sourceRoot) } : {}),
        ...(opts.command ? { command: opts.command } : {}),
        ...(opts.toolVersions ? { toolVersions: opts.toolVersions } : {}),
        createdAt: opts.createdAt || new Date().toISOString(),
    };
    const dest = path.join(outDir, 'runtime.json');
    fs.writeFileSync(dest, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    return dest;
}

function writeInputsManifest(outDir, entries, opts) {
    const createdAt = opts.createdAt || new Date().toISOString();
    const inputs = entries.map((entry) => {
        const abs = path.join(outDir, entry.path);
        return {
            kind: entry.kind,
            path: slash(entry.path),
            sha256: entry.sha256 || sha256File(abs),
            ...(entry.revision || opts.revision ? { revision: entry.revision || opts.revision } : {}),
            ...(entry.command || opts.command ? { command: entry.command || opts.command } : {}),
            ...(entry.toolVersions || opts.toolVersions
                ? { toolVersions: entry.toolVersions || opts.toolVersions }
                : {}),
            createdAt: entry.createdAt || createdAt,
        };
    });
    const manifest = {
        schemaVersion: 1,
        ...(opts.revision ? { revision: opts.revision } : {}),
        inputs,
        ...(opts.command ? { command: opts.command } : {}),
        ...(opts.toolVersions ? { toolVersions: opts.toolVersions } : {}),
        createdAt,
    };
    const dest = path.join(outDir, 'archlens-inputs.json');
    fs.writeFileSync(dest, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    return dest;
}

module.exports = {
    copyBundlesWithMaps,
    readGitState,
    sha256File,
    slash,
    writeInputsManifest,
    writeRuntimeManifest,
};
