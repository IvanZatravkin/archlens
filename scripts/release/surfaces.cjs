const fs = require('node:fs');
const path = require('node:path');
const {
    deduplicateFindings,
    isBinaryFile,
    loadWordlist,
    matchBinaryFileRules,
    matchEntryRules,
    matches,
    normalizePrivateValues,
    safeLocator,
} = require('./privacy.cjs');

const SURFACES = Object.freeze({
    archlensExport: 'archlens-export',
    engineExport: 'engine-export',
    tarballMembers: 'tarball-members',
    tarballMetadata: 'tarball-metadata',
    commitMetadata: 'commit-metadata',
});

const PUBLIC_SCOPES = Object.freeze(['arch-lens', 'arch-engine', 'ArchLens contributors']);
// Historical internal records that stay in the private repo and must never appear in a public export.
const PUBLIC_EXCLUDED_DOCS =
    /^docs\/(?:v0[^/]*|legacy-[^/]*|HANDOFF-0[^/]*|ARCHLENS-NEXT\.md|decision-log\.md|[^/]+-(?:decisions|validation|record|handoff)\.md)$/i;

function inside(base, file) {
    const rel = path.relative(base, file);
    return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function treeRelativePath(baseDir, targetPath) {
    if (!baseDir || !targetPath || !fs.existsSync(baseDir) || !fs.existsSync(targetPath)) return null;
    const realBase = fs.realpathSync(path.resolve(baseDir));
    if (!fs.statSync(realBase).isDirectory()) return null;
    const absTarget = path.resolve(targetPath);
    const parent = path.dirname(absTarget);
    const resolvedTarget = fs.existsSync(parent)
        ? path.join(fs.realpathSync(parent), path.basename(absTarget))
        : absTarget;
    for (const candidate of [resolvedTarget, fs.realpathSync(absTarget)]) {
        if (inside(realBase, candidate)) {
            return path.relative(realBase, candidate).split(path.sep).join('/');
        }
    }
    return null;
}

function validateTreeEntries(base) {
    if (!fs.existsSync(base)) throw new Error('Scan scope does not exist');
    const root = fs.realpathSync(path.resolve(base));
    if (!fs.statSync(root).isDirectory()) throw new Error('Scan scope is not a directory');
    const entries = [];
    const visited = new Set();

    function walk(dir) {
        const realDir = fs.realpathSync(dir);
        if (visited.has(realDir)) return;
        visited.add(realDir);
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === '.git') continue;
            const file = path.join(dir, entry.name);
            const rel = path.relative(root, file).split(path.sep).join('/');
            if (entry.isSymbolicLink()) {
                const real = fs.realpathSync(file);
                if (!inside(root, real)) throw new Error('External symbolic link in scan population');
                const stat = fs.statSync(real);
                if (stat.isDirectory()) {
                    entries.push([rel, null]);
                    walk(file);
                } else if (stat.isFile()) {
                    entries.push([rel, file]);
                }
            } else if (entry.isDirectory()) {
                entries.push([rel, null]);
                walk(file);
            } else if (entry.isFile()) {
                entries.push([rel, file]);
            }
        }
    }

    walk(root);
    if (!entries.some(([, filePath]) => filePath !== null)) {
        throw new Error('Empty scan population');
    }
    return entries;
}

function scanEntries(validated, skipContentPaths = new Set()) {
    return validated.map(([rel, filePath]) => [
        rel,
        filePath === null || skipContentPaths.has(rel) || isBinaryFile(filePath, rel)
            ? ''
            : fs.readFileSync(filePath, 'utf8'),
        filePath !== null,
        filePath,
    ]);
}

function scanFiles(base, skipContentPaths = new Set()) {
    return scanEntries(validateTreeEntries(base), skipContentPaths);
}

function inspectPackageManifest(file, content, surface, privateValues) {
    let pkg;
    try {
        pkg = JSON.parse(content);
    } catch (error) {
        throw new Error(`Invalid package manifest in ${surface}`, { cause: error });
    }
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
        throw new Error(`Invalid package manifest in ${surface}`);
    }
    const rules = [];
    if (pkg.name === loadWordlist().rejectedPackageName) rules.push('unapproved-package-name');
    if (surface === SURFACES.tarballMetadata && pkg.name !== 'arch-engine') rules.push('unapproved-package-name');
    if (surface === SURFACES.engineExport && pkg.name !== 'arch-engine') rules.push('unapproved-package-name');
    const metaRules = matches(content, privateValues);
    const combined = [...new Set([...rules, ...metaRules])];
    return combined.length ? [{ surface, file: safeLocator(file, privateValues), rules: combined }] : [];
}

function detectPrivateData(base, privateValues = [], options = {}) {
    const normalized = normalizePrivateValues(privateValues);
    const skip = options.skipContentPaths ?? new Set();
    return scanFiles(base, skip).flatMap(([file, content, isFile, filePath]) => {
        const rules =
            isFile && !skip.has(file) && isBinaryFile(filePath, file)
                ? matchBinaryFileRules(filePath, file, normalized)
                : matchEntryRules(file, content, normalized);
        return rules.length ? [{ file: safeLocator(file, normalized), rules }] : [];
    });
}

function scanTreeEntries(entries, privateValues = [], surface = SURFACES.archlensExport, skipContentPaths = new Set()) {
    const normalized = normalizePrivateValues(privateValues);
    const scanned = scanEntries(entries, skipContentPaths);
    const findings = [];
    let fileCount = 0;
    for (const [file, content, isFile, filePath] of scanned) {
        if (isFile) fileCount++;
        const rules =
            isFile && !skipContentPaths.has(file) && isBinaryFile(filePath, file)
                ? matchBinaryFileRules(filePath, file, normalized)
                : matchEntryRules(file, content, normalized);
        if (isFile && surface === SURFACES.archlensExport && PUBLIC_EXCLUDED_DOCS.test(file)) {
            rules.push('excluded-historical-doc');
        }
        if (rules.length) {
            findings.push({ surface, file: safeLocator(file, normalized), rules: [...new Set(rules)] });
        }
        if (isFile && file === 'package.json' && surface !== SURFACES.tarballMembers) {
            findings.push(...inspectPackageManifest(file, content, surface, normalized));
        }
    }
    return { surface, fileCount, findings: deduplicateFindings(findings) };
}

function scanTree(base, privateValues = [], surface = SURFACES.archlensExport, options = {}) {
    return scanTreeEntries(validateTreeEntries(base), privateValues, surface, options.skipContentPaths);
}

module.exports = {
    PUBLIC_EXCLUDED_DOCS,
    PUBLIC_SCOPES,
    SURFACES,
    detectPrivateData,
    inside,
    inspectPackageManifest,
    scanTree,
    scanTreeEntries,
    treeRelativePath,
    validateTreeEntries,
};
