'use strict';

const fs = require('node:fs');
const path = require('node:path');

function installedPackages(root, readJson) {
    const packages = new Map();
    const add = (directory) => {
        const manifestPath = path.join(directory, 'package.json');
        if (!fs.existsSync(manifestPath)) return;
        let manifest;
        try {
            manifest = readJson(manifestPath);
        } catch {
            return;
        }
        if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') return;
        const versions = packages.get(manifest.name) ?? new Map();
        if (!versions.has(manifest.version)) versions.set(manifest.version, { directory, manifest });
        packages.set(manifest.name, versions);
    };
    const addNodeModules = (directory) => {
        if (!fs.existsSync(directory)) return;
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const entryPath = path.join(directory, entry.name);
            if (entry.name.startsWith('@')) {
                if (!fs.statSync(entryPath).isDirectory()) continue;
                for (const child of fs.readdirSync(entryPath)) add(path.join(entryPath, child));
            } else {
                add(entryPath);
            }
        }
    };
    const nodeModules = path.join(root, 'node_modules');
    addNodeModules(nodeModules);
    const virtualStore = path.join(nodeModules, '.pnpm');
    if (fs.existsSync(virtualStore)) {
        for (const entry of fs.readdirSync(virtualStore))
            addNodeModules(path.join(virtualStore, entry, 'node_modules'));
    }
    return packages;
}

function createRegistry(tmp, server, packages, installed, run) {
    const tarballDir = path.join(tmp, 'registry-tarballs');
    fs.mkdirSync(tarballDir, { recursive: true });
    const add = (name, version, manifest, source) => {
        const versions = packages.get(name) ?? new Map();
        versions.set(version, { manifest, ...source });
        packages.set(name, versions);
    };
    for (const [name, versions] of installed) {
        for (const [version, source] of versions) add(name, version, source.manifest, { directory: source.directory });
    }

    let nextTarball = 0;
    const archiveFor = (entry) => {
        if (entry.tarball) return entry.tarball;
        const sourceDir = fs.realpathSync(entry.directory);
        const copy = fs.mkdtempSync(path.join(tarballDir, 'pkg-'));
        try {
            fs.cpSync(sourceDir, copy, {
                recursive: true,
                filter: (source) => source === sourceDir || path.basename(source) !== 'node_modules',
            });
            const [packed] = JSON.parse(
                run(copy, 'npm', 'pack', '--ignore-scripts', '--json', '--pack-destination', tarballDir),
            );
            entry.tarball = path.join(tarballDir, packed.filename);
            entry.integrity = packed.integrity;
            entry.shasum = packed.shasum;
            return entry.tarball;
        } finally {
            fs.rmSync(copy, { recursive: true, force: true });
        }
    };

    for (const versions of packages.values()) {
        for (const entry of versions.values()) {
            if (entry.tarball) continue;
            entry.key = String(nextTarball++);
        }
    }

    server.on('request', (req, res) => {
        try {
            const url = new URL(req.url, 'http://127.0.0.1');
            const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean);
            if (segments[0] === 'tarballs') {
                const entry = [...packages.values()]
                    .flatMap((versions) => [...versions.values()])
                    .find((item) => item.key === segments[1]);
                if (!entry) return res.writeHead(404).end();
                const tarball = archiveFor(entry);
                const stat = fs.statSync(tarball);
                res.writeHead(200, { 'Content-Length': stat.size, 'Content-Type': 'application/octet-stream' });
                return fs.createReadStream(tarball).pipe(res);
            }

            const scoped = segments[0]?.startsWith('@');
            const name = scoped ? `${segments[0]}/${segments[1]}` : segments[0];
            const requestedVersion = segments[scoped ? 2 : 1];
            const versions = packages.get(name);
            if (!versions) return res.writeHead(404).end(`No local package ${name}`);
            const metadata = {};
            for (const [version, entry] of versions) {
                metadata[version] = {
                    ...entry.manifest,
                    dist: {
                        tarball: `http://127.0.0.1:${server.address().port}/tarballs/${entry.key ?? `local-${nextTarball++}`}`,
                        ...(entry.integrity ? { integrity: entry.integrity } : {}),
                        ...(entry.shasum ? { shasum: entry.shasum } : {}),
                    },
                };
                entry.key ??= metadata[version].dist.tarball.split('/').at(-1);
            }
            if (requestedVersion && versions.has(requestedVersion)) {
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify(metadata[requestedVersion]));
            }
            const latest = [...versions.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ name, 'dist-tags': { latest }, versions: metadata }));
        } catch (error) {
            res.writeHead(500).end(error instanceof Error ? error.message : String(error));
        }
    });
}

module.exports = { createRegistry, installedPackages };
