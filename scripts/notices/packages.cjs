const crypto = require('node:crypto');

const fs = require('node:fs');

const path = require('node:path');

const YAML = require('yaml');

const { PLATFORM_OPTIONAL_METADATA } = require('./platform.cjs');

const { assertPublicText, fail, noticeText, read, resolveStaleMatchers } = require('./rust-text.cjs');

const NOTICE_NAMES =
    /^(?:license|licence|copying|notices?|third[._-]party[._-](?:license|licence|notices?))(?:[._-].*)?$/i;

function parseLock(file) {
    const documents = YAML.parseAllDocuments(read(file)).map((document) => document.toJS());
    const matching = documents.filter(
        (document) =>
            document?.lockfileVersion === '9.0' &&
            (document.importers?.['.']?.dependencies || document.importers?.['.']?.optionalDependencies),
    );
    if (matching.length !== 1) fail(`Expected one pnpm v9 production lock document in ${file}`);
    return matching[0];
}

function packageIdFor(name, version) {
    if (typeof version !== 'string') fail(`Invalid lock reference for ${name}`);
    if (version.startsWith('link:')) return null;
    const reference = version.startsWith('npm:') ? version.slice(4) : version;
    const peerStart = reference.indexOf('(');
    const urlStart = reference.indexOf(':');
    const aliasEnd = [peerStart, urlStart].filter((index) => index >= 0).reduce((a, b) => Math.min(a, b), Infinity);
    const aliasAt = reference.lastIndexOf('@');
    const aliasName = reference.slice(0, aliasAt);
    const aliased =
        aliasAt > 0 && aliasAt < aliasEnd && (/^@[^/]+\/[^/]+$/.test(aliasName) || /^[a-z\d._-]+$/i.test(aliasName));
    return aliased ? reference : `${name}@${reference}`;
}

function virtualStoreName(id) {
    return id.replace(/^\//, '').replaceAll('/', '+').replaceAll('(', '_').replaceAll(')', '');
}

function sanitizedStoreName(id) {
    return id
        .replace(/^\//, '')
        .replace(/[\\/:*?"<>|]/g, '+')
        .replaceAll('(', '_')
        .replaceAll(')', '');
}

function lockIdentity(id, packages, snapshots = {}) {
    const bare = id.replace(/^\//, '');
    const snapshotKey = [bare, `/${bare}`].find((key) => snapshots[key]) ?? bare;
    const packageId = bare.split('(', 1)[0];
    const key = [bare, `/${bare}`, packageId, `/${packageId}`].find((candidate) => packages[candidate]);
    if (key) return { key, snapshotKey, record: packages[key] };
    fail(`Lockfile has no package record for ${id}`);
}

function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .map((key) => [key, stable(value[key])]),
        );
    }
    return value;
}

function targetOf(record, inherited) {
    const axis = (values) => {
        const names = [...new Set(values ?? [])]
            .sort()
            .map((value) => (value.startsWith('!') ? `not-${value.slice(1)}` : value));
        return names.length ? names.join('+') : null;
    };
    const os = axis(record.os);
    const cpu = axis(record.cpu);
    const libc = axis(record.libc);
    return os || cpu || libc ? [os, cpu, libc].filter(Boolean).join('-') : inherited;
}

function repositoryOf(repository) {
    if (typeof repository === 'string' && repository.trim()) return repository.trim();
    if (repository && typeof repository === 'object' && typeof repository.url === 'string' && repository.url.trim()) {
        return repository.url.trim();
    }
    return null;
}

function sourceOf(manifest, record, id) {
    const repo = repositoryOf(manifest.repository);
    if (repo) return repo;
    const resolution = record.resolution ?? {};
    if (typeof resolution.repo === 'string' && resolution.repo.trim() && typeof resolution.commit === 'string') {
        return `${resolution.repo}#${resolution.commit}`;
    }
    if (typeof resolution.tarball === 'string' && resolution.tarball.trim()) return resolution.tarball;
    if (typeof resolution.integrity === 'string' && resolution.integrity.trim()) {
        return `npm:${manifest.name}@${manifest.version}`;
    }
    fail(`Missing source provenance for ${id}`);
}

function licenseOf(manifest, id) {
    const entries = [];
    if (manifest.license !== undefined) {
        entries.push(...(Array.isArray(manifest.license) ? manifest.license : [manifest.license]));
    }
    if (manifest.licenses !== undefined) {
        entries.push(...(Array.isArray(manifest.licenses) ? manifest.licenses : [manifest.licenses]));
    }
    const names = entries.map((value) => (typeof value === 'string' ? value : value?.type));
    if (
        !names.length ||
        !names.every(
            (value) =>
                typeof value === 'string' &&
                value.trim() &&
                !/^(?:unknown|unlicensed|see\s+licen[cs]e(?:\s+in\s+.*|\s+file)?|file:.*)$/i.test(value.trim()),
        )
    ) {
        fail(`Missing or invalid license metadata for ${id}`);
    }
    return [...new Set(names.map((value) => value.trim()))].sort();
}

function readNotices(packageDir, id, staleMatchers = resolveStaleMatchers()) {
    const files = fs
        .readdirSync(packageDir)
        .filter((name) => NOTICE_NAMES.test(name))
        .sort();
    return files.map((name) => {
        const file = path.join(packageDir, name);
        const content = noticeText(read(file));
        if (!content) fail(`Empty license or notice file ${file}`);
        assertPublicText(content, `${id} (${name})`, staleMatchers);
        return { name, content };
    });
}

function upstreamAttribution(packageDir, manifest) {
    if (manifest.name !== 'elkjs') return null;
    const readme = read(path.join(packageDir, 'README.md'));
    const link = readme.match(/\[Eclipse Layout Kernel \(ELK\)\]\((https?:\/\/[^)]+)\)/)?.[1];
    if (!link) fail('Missing Eclipse ELK attribution in the elkjs payload');
    return `Eclipse Layout Kernel (ELK) — ${link}`;
}

function readPackageManifest(file, name, version) {
    try {
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        return manifest.name === name && manifest.version === version ? manifest : null;
    } catch {
        return null;
    }
}

function packagePath(store, id, name, version) {
    const exactNames = [...new Set([virtualStoreName(id), sanitizedStoreName(id)])];
    for (const dirName of exactNames) {
        const exact = path.join(store, dirName, 'node_modules', name, 'package.json');
        if (fs.existsSync(exact)) return path.dirname(exact);
    }
    const entries = fs.readdirSync(store);
    const candidates = entries
        .filter((entry) => exactNames.some((prefix) => entry.startsWith(prefix)))
        .map((entry) => path.join(store, entry, 'node_modules', name, 'package.json'))
        .filter((file) => fs.existsSync(file));
    if (candidates.length > 0) {
        if (candidates.length !== 1) fail(`Ambiguous payload metadata for ${id} (${name}) in ${store}`);
        return path.dirname(candidates[0]);
    }
    if (id.includes('(') || id.includes('file:') || sanitizedStoreName(id).length > 80) {
        const baseId = id.replace(/^\//, '').split('(', 1)[0];
        const basePrefixes = [...new Set([virtualStoreName(baseId), sanitizedStoreName(baseId)])];
        const pkgPrefix = `${name.replace('/', '+')}@`;
        const hashed = entries
            .filter((entry) => {
                if (basePrefixes.some((prefix) => entry === prefix || entry.startsWith(`${prefix}_`))) return true;
                return entry.startsWith(pkgPrefix) && /_[a-z0-9]{16,}$/i.test(entry);
            })
            .map((entry) => path.join(store, entry, 'node_modules', name, 'package.json'))
            .filter((file) => fs.existsSync(file) && readPackageManifest(file, name, version));
        if (hashed.length > 0) {
            if (hashed.length !== 1) fail(`Ambiguous payload metadata for ${id} (${name}) in ${store}`);
            return path.dirname(hashed[0]);
        }
    }
    return null;
}

function artifactIdentity(root, record, id) {
    const integrity = record.resolution?.integrity ?? record.resolution?.commit;
    if (integrity) return integrity;
    const tarball = record.resolution?.tarball;
    if (typeof tarball === 'string' && tarball.startsWith('file:')) {
        const file = path.resolve(root, tarball.slice(5));
        if (fs.existsSync(file)) {
            return `sha512-${crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64')}`;
        }
    }
    fail(`Missing artifact identity for ${id}`);
}

function productionRoots(lock) {
    const importer = lock.importers?.['.'];
    if (!importer?.dependencies && !importer?.optionalDependencies) {
        fail('pnpm-lock.yaml has no root production dependencies');
    }
    return [...Object.entries(importer.dependencies ?? {}), ...Object.entries(importer.optionalDependencies ?? {})]
        .map(([name, item]) => packageIdFor(name, typeof item === 'string' ? item : item?.version))
        .filter(Boolean);
}

function inventoryForClosure(lock, store, root, staleMatchers = resolveStaleMatchers()) {
    const packages = lock.packages ?? {};
    const snapshots = lock.snapshots ?? {};
    const installedLock = parseLock(path.join(store, 'lock.yaml'));
    if (installedLock?.lockfileVersion !== '9.0') {
        fail(`Expected pnpm v9 installed lock at ${path.join(store, 'lock.yaml')}`);
    }
    const found = new Map();
    const visited = new Set();
    const pending = productionRoots(lock).map((id) => ({ id, target: 'all' }));
    while (pending.length) {
        const { id, target: inheritedTarget } = pending.pop();
        const { key, snapshotKey, record } = lockIdentity(id, packages, snapshots);
        const target = targetOf(record, inheritedTarget);
        const visit = `${snapshotKey}:${target}`;
        if (visited.has(visit)) continue;
        visited.add(visit);
        const snapshot = snapshots[snapshotKey] ?? record;
        const installed = lockIdentity(key, installedLock.packages ?? {}).record;
        if (JSON.stringify(stable(installed.resolution)) !== JSON.stringify(stable(record.resolution))) {
            fail(`Installed artifact identity conflicts with pnpm-lock.yaml for ${id}`);
        }
        const name = key.replace(/^\//, '').match(/^(@[^/]+\/[^@]+|[^@]+)@/)?.[1];
        if (!name) fail(`Cannot determine package name from lock identity ${key}`);
        const rawVersion = key
            .replace(/^\//, '')
            .slice(name.length + 1)
            .split('(', 1)[0];
        const version = record.version ?? (/^(?:file|git\+|https?):/i.test(rawVersion) ? null : rawVersion);
        if (!version) fail(`Missing locked version for ${id}`);
        const pkgDir = packagePath(store, id, name, version);
        let row;
        if (pkgDir) {
            const manifest = JSON.parse(read(path.join(pkgDir, 'package.json')));
            if (manifest.name !== name || manifest.version !== version) {
                fail(`Payload identity mismatch for ${id}: found ${manifest.name}@${manifest.version}`);
            }
            const source = sourceOf(manifest, record, id);
            assertPublicText(manifest.name, id, staleMatchers);
            assertPublicText(source, `${id} source`, staleMatchers);
            row = {
                package: manifest.name,
                version: manifest.version,
                target,
                license: licenseOf(manifest, id),
                source,
                attribution: upstreamAttribution(pkgDir, manifest),
                notices: readNotices(pkgDir, id, staleMatchers),
            };
        } else {
            const isPlatformOptional = Boolean(record.os || record.cpu || record.libc);
            const fallback = isPlatformOptional ? PLATFORM_OPTIONAL_METADATA[`${name}@${version}`] : null;
            if (!fallback || fallback.integrity !== record.resolution?.integrity) {
                fail(`Missing payload metadata for ${id} (${name}) in ${store}`);
            }
            assertPublicText(name, id, staleMatchers);
            assertPublicText(fallback.source, `${id} source`, staleMatchers);
            row = {
                package: name,
                version,
                target,
                license: [...fallback.license],
                source: fallback.source,
                attribution: null,
                notices: [],
            };
        }
        // Provenance is checked before artifact identity, so a payload with neither reports the source gap.
        found.set(visit, { ...row, artifact: artifactIdentity(root, record, id) });
        for (const [dependency, depVersion] of Object.entries(snapshot.dependencies ?? {})) {
            const child = packageIdFor(dependency, depVersion);
            if (child) pending.push({ id: child, target });
        }
        for (const [dependency, depVersion] of Object.entries(snapshot.optionalDependencies ?? {})) {
            const child = packageIdFor(dependency, depVersion);
            if (child) pending.push({ id: child, target });
        }
    }
    const rows = [...found.values()];
    for (const row of rows) {
        if (row.notices.length) continue;
        const sources = rows.filter(
            (candidate) =>
                candidate !== row &&
                candidate.target === 'all' &&
                candidate.version === row.version &&
                candidate.source === row.source &&
                JSON.stringify(candidate.license) === JSON.stringify(row.license) &&
                candidate.notices.length,
        );
        if (sources.length !== 1) {
            fail(
                `${sources.length ? 'Ambiguous' : 'Missing'} license or notice file for ${row.package}@${row.version}`,
            );
        }
        row.notices = sources[0].notices.map((notice) => ({
            name: `${notice.name} (shared from ${sources[0].package})`,
            content: notice.content,
        }));
    }
    return rows;
}

module.exports = { inventoryForClosure, parseLock };
