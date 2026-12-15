#!/usr/bin/env node
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const NOTICE_NAMES =
    /^(?:license|licence|copying|notices?|third[._-]party[._-](?:license|licence|notices?))(?:[._-].*)?$/i;
// Private package identifiers are never embedded here; supply them via ARCHLENS_STALE_PACKAGES or ARCHLENS_PRIVATE_WORDLIST.
const PLACEHOLDER_TEXT = new RegExp(
    `<${['COPYRIGHT', 'HOLDER'].join('\\s+')}>|<${['PACKAGE', 'NAME'].join('\\s+')}>|<${['REPO', 'URL'].join('\\s+')}>`,
);

const RESVG_SOURCE = 'git@github.com:yisibl/resvg-js.git';
const TYPESCRIPT_SOURCE = 'https://github.com/microsoft/TypeScript.git';

// Pinned metadata for optional platform packages absent from a single-host pnpm store.
const PLATFORM_OPTIONAL_METADATA = {
    '@resvg/resvg-js-android-arm-eabi@2.6.2': {
        integrity: 'sha512-FrJibrAk6v29eabIPgcTUMPXiEz8ssrAk7TXxsiZzww9UTQ1Z5KAbFJs+Z0Ez+VZTYgnE5IQJqBcoSiMebtPHA==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-android-arm64@2.6.2': {
        integrity: 'sha512-VcOKezEhm2VqzXpcIJoITuvUS/fcjIw5NA/w3tjzWyzmvoCdd+QXIqy3FBGulWdClvp4g+IfUemigrkLThSjAQ==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-darwin-arm64@2.6.2': {
        integrity: 'sha512-nmok2LnAd6nLUKI16aEB9ydMC6Lidiiq2m1nEBDR1LaaP7FGs4AJ90qDraxX+CWlVuRlvNjyYJTNv8qFjtL9+A==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-darwin-x64@2.6.2': {
        integrity: 'sha512-GInyZLjgWDfsVT6+SHxQVRwNzV0AuA1uqGsOAW+0th56J7Nh6bHHKXHBWzUrihxMetcFDmQMAX1tZ1fZDYSRsw==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-linux-arm-gnueabihf@2.6.2': {
        integrity: 'sha512-YIV3u/R9zJbpqTTNwTZM5/ocWetDKGsro0SWp70eGEM9eV2MerWyBRZnQIgzU3YBnSBQ1RcxRZvY/UxwESfZIw==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-linux-arm64-gnu@2.6.2': {
        integrity: 'sha512-zc2BlJSim7YR4FZDQ8OUoJg5holYzdiYMeobb9pJuGDidGL9KZUv7SbiD4E8oZogtYY42UZEap7dqkkYuA91pg==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-linux-arm64-musl@2.6.2': {
        integrity: 'sha512-3h3dLPWNgSsD4lQBJPb4f+kvdOSJHa5PjTYVsWHxLUzH4IFTJUAnmuWpw4KqyQ3NA5QCyhw4TWgxk3jRkQxEKg==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-linux-x64-gnu@2.6.2': {
        integrity: 'sha512-IVUe+ckIerA7xMZ50duAZzwf1U7khQe2E0QpUxu5MBJNao5RqC0zwV/Zm965vw6D3gGFUl7j4m+oJjubBVoftw==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-linux-x64-musl@2.6.2': {
        integrity: 'sha512-UOf83vqTzoYQO9SZ0fPl2ZIFtNIz/Rr/y+7X8XRX1ZnBYsQ/tTb+cj9TE+KHOdmlTFBxhYzVkP2lRByCzqi4jQ==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-win32-arm64-msvc@2.6.2': {
        integrity: 'sha512-7C/RSgCa+7vqZ7qAbItfiaAWhyRSoD4l4BQAbVDqRRsRgY+S+hgS3in0Rxr7IorKUpGE69X48q6/nOAuTJQxeQ==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-win32-ia32-msvc@2.6.2': {
        integrity: 'sha512-har4aPAlvjnLcil40AC77YDIk6loMawuJwFINEM7n0pZviwMkMvjb2W5ZirsNOZY4aDbo5tLx0wNMREp5Brk+w==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-win32-x64-msvc@2.6.2': {
        integrity: 'sha512-ZXtYhtUr5SSaBrUDq7DiyjOFJqBVL/dOBN7N/qmi/pO0IgiWW/f/ue3nbvu9joWE5aAKDoIzy/CxsY0suwGosQ==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@typescript/typescript-aix-ppc64@7.1.0-beta': {
        integrity: 'sha512-DXDG+jIWxBHGdoO70tcHON33rCnSzsEZj9P13oyf/r/KEGIo6awsdSNVNjAw0uMwEpqRu75IrgCcW58YcVkZHg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-android-arm64@7.1.0-beta': {
        integrity: 'sha512-UZx6PxoQavuvaVTrSf3aw0Oy/J/uJpRylipA0kzc038jMvZXh0UtE8vnQp20FqtdgD5bhXZ0aJrRJyoTSUO58Q==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-darwin-arm64@7.1.0-beta': {
        integrity: 'sha512-q7mxblcyX0E7hXsY4k+Q6KWKK5mGmfVq+BDesdTgRVgjodk27aIxER77Zyj9+TgSTlCje8F7+JM6f6hl2BuNdw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-darwin-x64@7.1.0-beta': {
        integrity: 'sha512-D5EYqG5Wm/guw9+0j8+Mn1Jbr/gfS/VtFTuoH8PJtFbcqeDaQGMulc7SW8q51QG6Y3wGOGX3nbsTOw6fIKWWAA==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-freebsd-arm64@7.1.0-beta': {
        integrity: 'sha512-9A0XX0tcnH9qPdolSKKzSjTb93dlB0UEcAJbHYEsrFX2fkFNSum9+dvkQQJ9vLc+7vxHetDPujq9Qe6wx+Xhow==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-freebsd-x64@7.1.0-beta': {
        integrity: 'sha512-EDf/dBHfY0TxX3NmUTek0hbffeyZlh3+ls6WQW3ICB8vYxwYLFnzg7wkgEUvl9eRlpiJ/nmc2S8arPMzINJ7rg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-arm@7.1.0-beta': {
        integrity: 'sha512-AvN9HmzOQh46G4312ooSgMHhbB7DtnLwg8D9mo324X49B7weMwtJrBG1MxT9IyI8kzDd7YRtW+1hWGun7WG7Qw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-arm64@7.1.0-beta': {
        integrity: 'sha512-hNqQBgQ5b5oGqN76QqbAU6CwYhJZ6iOcWc2kPTUs2OentgpxZktETziH6KIyRFJPaiBncognwn2ZLu3DNhHiWw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-loong64@7.1.0-beta': {
        integrity: 'sha512-xbUustlBrFflt2pNEyG5ye+d4WGPc/rfr2xK29MXeobPSw297JqwuKRrvbKM5o3fE/eUM/c+urVm6jQ3IaMVTw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-mips64el@7.1.0-beta': {
        integrity: 'sha512-fS4/G7/0bXZ3NSq3nBMAXyg65I3tO4S7j08VNQ2g1aNC/qq79gE7Qne1BNjVsjMFfHBVBFjQYoTQCjmVU2iFlg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-ppc64@7.1.0-beta': {
        integrity: 'sha512-0upCCxYPX8X6gOwkvfv+Ee7/ufyy7k97mTrGE0e5BxLlnUEa+w+rtgnv2dsKcxFdwdeZYVlZKCqgN/xCBV08+A==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-riscv64@7.1.0-beta': {
        integrity: 'sha512-0jKU9YRgOPRgiy5V/UWv37kB53PaTpIbwGCbbOMUPPAkrjVRNOIAJaz7Wa7s3H7mdDebX1LopUEPEJR+7Xa7zg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-s390x@7.1.0-beta': {
        integrity: 'sha512-j+d04s2kxaPQh6DLPb01sknAQfzsrdSZy15jBRHyLEZoaaQ19dVjbFRlkNVvYwUG7ZdP8+y5b/7RmPxdtHUKdQ==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-x64@7.1.0-beta': {
        integrity: 'sha512-kcD51ihf+pnI5KT4uQQYG04OpwznaZYBlIQhDhl8fflFd27NktxXsUeguxZyvUMyWfum7IF2bBS6Jv7ox0AgFQ==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-netbsd-arm64@7.1.0-beta': {
        integrity: 'sha512-8W85YyoGK+rgGoSU9jJQUpELbrKcZcbdJk2jPNQ6UKDKI7ryPlPFTrV2jCE5RQuv4Tt96hMDTc33s4YfRrLFBA==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-netbsd-x64@7.1.0-beta': {
        integrity: 'sha512-iGsTE0ve2PG0AcyZinwAR0LnGEZhu/y4dceS0hZsYCaKdYETvQtvtlNWlmYKempsBr6C7Il7dMXHVk+VFm9u0g==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-openbsd-arm64@7.1.0-beta': {
        integrity: 'sha512-Z2FERdHB9fAKI+KGqdWn04O7uNlnB+VYiEm6INE1aZuzzLNd3KBqQ6IpKUJF2ny4GigGU6nVu75XD9tAUODPng==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-openbsd-x64@7.1.0-beta': {
        integrity: 'sha512-NVG3qeyCq/rJEOhaRjR3LsWgjrjo5vJW25omVLeHAVnpKIG4pE4cenwwKGR06DiJ1s0QTOymcJeKXMEpsiNBVg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-sunos-x64@7.1.0-beta': {
        integrity: 'sha512-ovAdoWXEn2B5/fyWG69pLU3FWmQwPWOjQV5TFbcxtpnOv+R3g8ySGHl1NYRq7Lb/GYdFDvaGcZ+SiU7iKuiMsA==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-win32-arm64@7.1.0-beta': {
        integrity: 'sha512-lJbo71IEOfL7ZZIZnArRaOLqjn9BAfoSzyUQn0aSjfSpDZL4ru0afUsdBfo6PQEjD6ssdmi0n/RwaPADX6bsvQ==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-win32-x64@7.1.0-beta': {
        integrity: 'sha512-UKcHvbybY2tDTvFW2b1vwiAvDlIRooo69lh8CXWVhOQejcvpM5+IgbiFW9EIwR5Wi5X/v+BdN7gdWbigBuJ3rw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
};

function fail(message) {
    throw new Error(message);
}

function read(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (error) {
        throw new Error(`Cannot read ${file}: ${error.message}`, { cause: error });
    }
}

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

function noticeText(content) {
    return content
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n')
        .trim();
}

function parseStalePackagesEnv(raw) {
    if (!raw || !raw.trim()) return [];
    const trimmed = raw.trim();
    const values = trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split(',');
    if (!Array.isArray(values) || values.some((item) => typeof item !== 'string' || !item.trim())) {
        fail('Invalid ARCHLENS_STALE_PACKAGES: expected non-empty strings');
    }
    return values.map((item) => item.trim());
}

function wordlistStaleMatchers(wordlistPath) {
    if (!wordlistPath || !wordlistPath.trim()) return [];
    const words = JSON.parse(read(wordlistPath));
    const matchers = [];
    if (typeof words.authorHandle === 'string' && words.authorHandle.trim()) {
        matchers.push(new RegExp(`@${words.authorHandle}/`, 'i'));
    }
    if (Array.isArray(words.ownerScopes) && words.ownerScopes.length) {
        const scopes = words.ownerScopes.filter((item) => typeof item === 'string' && item.trim());
        if (scopes.length) {
            matchers.push(new RegExp(`(?:^|[\\s"'\`=:([,{/])(?:${scopes.join('|')})(?=$|[\\s"'\`)\\]},;:/])`, 'i'));
        }
    }
    if (typeof words.rejectedPackageName === 'string' && words.rejectedPackageName.trim()) {
        matchers.push(new RegExp(`\\b${words.rejectedPackageName}\\b`, 'i'));
    }
    return matchers;
}

function resolveStaleMatchers(staleIdentifiers, env = process.env) {
    if (staleIdentifiers !== undefined) {
        if (!Array.isArray(staleIdentifiers)) fail('Invalid staleIdentifiers: expected an array');
        return staleIdentifiers.map((item) => {
            if (item instanceof RegExp) return item;
            if (typeof item === 'string' && item.trim()) return item.trim();
            fail('Invalid staleIdentifiers entry');
        });
    }
    return [
        ...parseStalePackagesEnv(env.ARCHLENS_STALE_PACKAGES),
        ...wordlistStaleMatchers(env.ARCHLENS_PRIVATE_WORDLIST),
    ];
}

function assertPublicText(text, label, staleMatchers = resolveStaleMatchers()) {
    if (
        staleMatchers.some((matcher) =>
            matcher instanceof RegExp ? matcher.test(text) : text.toLowerCase().includes(matcher.toLowerCase()),
        )
    ) {
        fail(`Stale private package reference in ${label}`);
    }
    if (PLACEHOLDER_TEXT.test(text)) {
        fail(`Unresolved template placeholder in ${label}`);
    }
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

function inventory(lock, store, root, staleMatchers = resolveStaleMatchers()) {
    const rows = new Map();
    const artifacts = new Map();
    for (const row of inventoryForClosure(lock, store, root, staleMatchers)) {
        const identity = `${row.package}@${row.version}`;
        const artifact = artifacts.get(identity);
        if (artifact && artifact !== row.artifact) fail(`Conflicting artifacts share ${identity}`);
        artifacts.set(identity, row.artifact);
        rows.set(`${identity}:${row.target}`, row);
    }
    const universal = new Set(
        [...rows.values()].filter((row) => row.target === 'all').map((row) => `${row.package}@${row.version}`),
    );
    for (const [key, row] of rows) {
        if (row.target !== 'all' && universal.has(`${row.package}@${row.version}`)) rows.delete(key);
    }
    const font = fontRow(root, staleMatchers);
    rows.set(`${font.package}@${font.version}:all`, font);
    return [...rows.values()].sort(
        (a, b) =>
            a.package.localeCompare(b.package) ||
            a.version.localeCompare(b.version) ||
            a.target.localeCompare(b.target),
    );
}

function fontRow(root, staleMatchers = resolveStaleMatchers()) {
    const fontPath = path.join(root, 'src/pictures/LiberationSans-Regular.ttf');
    const licensePath = path.join(root, 'src/pictures/LiberationSans-LICENSE.txt');
    const fontModulePath = path.join(root, 'src/pictures/font.ts');
    const bytes = fs.readFileSync(fontPath);
    const version = bytes.toString('latin1').match(/Version ([\d.]+)/)?.[1];
    if (!version || !bytes.toString('latin1').includes('Liberation Sans')) {
        fail(`Cannot identify bundled font identity and version in ${fontPath}`);
    }
    const license = read(licensePath);
    const source = license.match(/downloaded from (https?:\/\/[^\s]+)/i)?.[1];
    if (!source || !/GNU General Public License v\.2/i.test(license) || !/special exception/i.test(license)) {
        fail(`Cannot identify bundled font source or license exception in ${licensePath}`);
    }
    const fontSource = read(fontModulePath);
    if (!fontSource.includes('Liberation Sans') || !fontSource.includes('GPL-2.0-only WITH Font-exception-2.0')) {
        fail(`Font module ${fontModulePath} does not match Liberation Sans license exception`);
    }
    const content = noticeText(license);
    assertPublicText(content, licensePath, staleMatchers);
    return {
        package: 'Liberation Sans',
        version,
        target: 'all',
        license: ['GPL-2.0-only WITH Font-exception-2.0'],
        source,
        artifact: `sha256-${crypto.createHash('sha256').update(bytes).digest('hex')}`,
        notices: [
            {
                name: 'LiberationSans-LICENSE.txt',
                content,
            },
        ],
    };
}

function render(rows, staleMatchers = resolveStaleMatchers()) {
    const scope = [
        'Generated from the production pnpm lockfile and matching package payloads.',
        'The inventory follows root production dependencies and their transitive runtime and optional dependencies.',
        'It excludes development and package-manager dependencies unless their files are copied into a shipped artifact.',
        'Bundled assets (Liberation Sans font) and upstream attributions (Eclipse Layout Kernel for elkjs; Code Graph View and dependency-cruiser consulted as non-copied design evidence) are included alongside locked packages.',
    ].join(' ');
    const output = `# Third-party notices\n\n${scope}\n\n${rows
        .map((row) =>
            [
                `## ${row.package} ${row.version} (${row.target})`,
                '',
                `License: ${row.license.join(' OR ')}`,
                `Source: ${row.source}`,
                `Artifact: ${row.artifact}`,
                ...(row.attribution ? [`Upstream attribution: ${row.attribution}`] : []),
                '',
                ...row.notices.flatMap((notice) => [`### ${notice.name}`, '', notice.content, '']),
            ].join('\n'),
        )
        .join('\n')
        .trimEnd()}\n`;
    assertPublicText(output, 'THIRD_PARTY_NOTICES.md', staleMatchers);
    return output;
}

function generate({ root = process.cwd(), store = path.join(root, 'node_modules', '.pnpm'), staleIdentifiers } = {}) {
    const lock = parseLock(path.join(root, 'pnpm-lock.yaml'));
    if (!lock || lock.lockfileVersion !== '9.0') fail('Expected pnpm lockfile v9');
    const staleMatchers = resolveStaleMatchers(staleIdentifiers);
    return render(inventory(lock, store, root, staleMatchers), staleMatchers);
}

function assertFresh({
    root = process.cwd(),
    store = path.join(root, 'node_modules', '.pnpm'),
    notices = path.join(root, 'THIRD_PARTY_NOTICES.md'),
    staleIdentifiers,
} = {}) {
    if (read(notices) !== generate({ root, store, staleIdentifiers })) fail('THIRD_PARTY_NOTICES.md is stale');
}

function parseCli(argv) {
    let check = false;
    let root = null;
    let store = null;
    const positional = [];
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--check') check = true;
        else if (arg === '--root' || arg === '--store') {
            const value = argv[++i];
            if (!value || value.startsWith('--')) fail(`Missing value for ${arg}`);
            if (arg === '--root') root = path.resolve(value);
            else store = path.resolve(value);
        } else {
            positional.push(arg);
        }
    }
    const resolvedRoot = root ?? (positional[0] ? path.resolve(positional[0]) : process.cwd());
    const resolvedStore =
        store ?? (positional[1] ? path.resolve(positional[1]) : path.join(resolvedRoot, 'node_modules', '.pnpm'));
    return { check, root: resolvedRoot, store: resolvedStore };
}

if (require.main === module) {
    try {
        const { check, root, store } = parseCli(process.argv.slice(2));
        if (check) {
            assertFresh({ root, store });
        } else {
            process.stdout.write(generate({ root, store }));
        }
    } catch (error) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    }
}

module.exports = { assertFresh, fontRow, generate, inventory, parseLock, render };
