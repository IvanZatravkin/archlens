const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { deduplicateFindings, matches, normalizePrivateValues, safeLocator } = require('./privacy.cjs');
const { inspectPackageManifest, scanTree, SURFACES } = require('./surfaces.cjs');
const { readGzipHeaderText, readTarBlockMetadata } = require('./metadata.cjs');

function parseTarListingLine(line) {
    const typeChar = line[0];
    if (['b', 'c', 'p', 's'].includes(typeChar)) {
        throw new Error('Unsupported tarball member type');
    }
    const match =
        line.match(/^[bcdhlps-]\S+\s+.+?\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?\s+(.+)$/) ||
        line.match(/^[bcdhlps-]\S+\s+(?:\S+\s+){1,3}\d+\s+[A-Z][a-z]{2}\s+\d+\s+(?:\d{2}:\d{2}|\d{4})\s+(.+)$/);
    if (!match) throw new Error('Unrecognized tar listing entry');
    let rawMember = match[1];
    let linkTarget = null;
    if (typeChar === 'l') {
        const arrowIndex = rawMember.indexOf(' -> ');
        if (arrowIndex === -1) throw new Error('Malformed symlink entry in tarball');
        linkTarget = rawMember.slice(arrowIndex + 4);
        rawMember = rawMember.slice(0, arrowIndex);
    } else if (typeChar === 'h') {
        const linkIndex = rawMember.indexOf(' link to ');
        if (linkIndex === -1) throw new Error('Malformed hardlink entry in tarball');
        linkTarget = rawMember.slice(linkIndex + 9);
        rawMember = rawMember.slice(0, linkIndex);
    }
    const cleanPath = rawMember.replace(/^\.\//, '').replace(/\/$/, '');
    if (typeChar === 'd' && (rawMember === '.' || rawMember === './')) {
        return { typeChar, memberPath: '.' };
    }
    if (!cleanPath || cleanPath.startsWith('/') || cleanPath.split('/').includes('..')) {
        throw new Error('Unsafe archive member path');
    }
    if (linkTarget !== null) {
        if (linkTarget.startsWith('/')) throw new Error('External archive link target');
        const resolved =
            typeChar === 'l'
                ? path.posix.normalize(path.posix.join(path.posix.dirname(cleanPath), linkTarget))
                : path.posix.normalize(linkTarget);
        if (resolved.startsWith('/') || resolved === '..' || resolved.startsWith('../')) {
            throw new Error('Archive link escapes package root');
        }
    }
    return { typeChar, memberPath: cleanPath };
}

const MAX_NESTED_ARCHIVE_DEPTH = 3;
const ARCHIVE_FILE_PATTERN = /\.(?:tgz|tar\.gz|tar)$/i;

function archiveFilesUnder(dir) {
    return fs
        .readdirSync(dir, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile() && ARCHIVE_FILE_PATTERN.test(entry.name))
        .map((entry) => path.join(entry.parentPath ?? entry.path, entry.name));
}

function scanTarball(tarballPath, privateValues = [], depth = 0) {
    const normalizedValues = normalizePrivateValues(privateValues);
    if (!tarballPath || typeof tarballPath !== 'string') throw new Error('Tarball scope is absent');
    if (!fs.existsSync(tarballPath)) throw new Error('Tarball scope does not exist');
    const lstat = fs.lstatSync(tarballPath);
    const resolved = lstat.isSymbolicLink() ? fs.realpathSync(tarballPath) : path.resolve(tarballPath);
    if (!fs.statSync(resolved).isFile()) throw new Error('Tarball path is not a regular file');

    const findings = [];
    for (const headerText of readGzipHeaderText(resolved)) {
        const rules = matches(headerText, normalizedValues);
        if (rules.length) {
            findings.push({ surface: SURFACES.tarballMetadata, file: '<tar-gzip-header>', rules });
        }
    }
    for (const tarMetaText of readTarBlockMetadata(resolved)) {
        const rules = matches(tarMetaText, normalizedValues);
        if (rules.length) {
            findings.push({ surface: SURFACES.tarballMetadata, file: '<tar-header>', rules });
        }
    }

    const listing = cp.execFileSync('tar', ['-tvf', resolved], { encoding: 'utf8', timeout: 30000 });
    const lines = listing.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (!lines.length) throw new Error('Empty tarball archive');

    let hasPackageJson = false;
    let hasDist = false;
    let hasSkills = false;
    for (const line of lines) {
        const { typeChar, memberPath } = parseTarListingLine(line);
        if (typeChar !== 'd') {
            if (memberPath === 'package/package.json') hasPackageJson = true;
            if (memberPath.startsWith('package/dist/')) hasDist = true;
            if (memberPath.startsWith('package/skills/')) hasSkills = true;
        }
        const headerRules = matches(line, normalizedValues);
        if (headerRules.length) {
            findings.push({ surface: SURFACES.tarballMetadata, file: '<tar-header>', rules: headerRules });
        }
    }
    if (depth === 0 && (!hasPackageJson || !hasDist || !hasSkills)) {
        throw new Error('Incomplete engine tarball population');
    }

    const unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-tar-'));
    try {
        cp.execFileSync('tar', ['-xzf', resolved, '-C', unpackDir], { stdio: 'ignore', timeout: 30000 });
        const realUnpackDir = fs.realpathSync(unpackDir);
        const nestedArchives = archiveFilesUnder(realUnpackDir);
        if (depth >= MAX_NESTED_ARCHIVE_DEPTH && nestedArchives.length) {
            throw new Error('Nested archive depth limit exceeded');
        }
        const nestedArchiveRelPaths = new Set(
            nestedArchives.map((nested) => path.relative(realUnpackDir, nested).split(path.sep).join('/')),
        );
        // Nested archives are unpacked and inspected below by scanTarball, so skip scanning their raw compressed bytes.
        const memberResult = scanTree(unpackDir, normalizedValues, SURFACES.tarballMembers, {
            skipContentPaths: nestedArchiveRelPaths,
        });
        for (const finding of memberResult.findings) {
            if (finding.file === 'package/package.json') {
                findings.push({
                    surface: SURFACES.tarballMetadata,
                    file: 'package/package.json',
                    rules: finding.rules,
                });
            } else {
                findings.push(finding);
            }
        }
        let nestedMemberCount = 0;
        let nestedHeaderCount = 0;
        for (const nested of nestedArchives) {
            const inner = scanTarball(nested, normalizedValues, depth + 1);
            nestedMemberCount += inner.memberCount;
            nestedHeaderCount += inner.headerCount;
            findings.push(
                ...inner.findings.map((finding) => ({ ...finding, file: `<nested-archive>/${finding.file}` })),
            );
        }
        if (depth === 0) {
            const pkgPath = path.join(unpackDir, 'package/package.json');
            const pkgContent = fs.readFileSync(pkgPath, 'utf8');
            findings.push(
                ...inspectPackageManifest(
                    'package/package.json',
                    pkgContent,
                    SURFACES.tarballMetadata,
                    normalizedValues,
                ),
            );
        }
        return {
            memberCount: memberResult.fileCount + nestedMemberCount,
            headerCount: lines.length + nestedHeaderCount,
            findings: deduplicateFindings(findings),
        };
    } finally {
        fs.rmSync(unpackDir, { recursive: true, force: true });
    }
}

function scanTrackedArchives(repoDir, privateValues, scannedArchives) {
    const tracked = cp.execFileSync('git', ['-C', repoDir, 'ls-files', '-z', '--cached'], { encoding: 'buffer' });
    const findings = [];
    const paths = new Set();
    for (const entry of tracked.toString('utf8').split('\0').filter(Boolean)) {
        if (!ARCHIVE_FILE_PATTERN.test(entry)) continue;
        paths.add(entry);
        const archivePath = path.join(repoDir, entry);
        const digest = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
        let result = scannedArchives.get(digest);
        if (!result) {
            result = scanTarball(archivePath, privateValues);
            scannedArchives.set(digest, result);
        }
        const prefix = path.relative(repoDir, archivePath).split(path.sep).join('/');
        findings.push(
            ...result.findings.map((finding) => ({
                ...finding,
                file: safeLocator(`${prefix}!${finding.file}`, privateValues),
            })),
        );
    }
    return { findings, paths };
}

module.exports = {
    scanTarball,
    scanTrackedArchives,
};
