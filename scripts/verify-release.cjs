const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const {
    PUBLIC_EXCLUDED_DOCS,
    PUBLIC_SCOPES,
    SURFACES,
    detectPrivateData,
    inside,
    scanTree,
    scanTreeEntries,
    treeRelativePath,
    validateTreeEntries,
} = require('./release/surfaces.cjs');
const { formatPrivateFindingError, normalizePrivateValues } = require('./release/privacy.cjs');
const { scanTarball, scanTrackedArchives } = require('./release/archive.cjs');
const { scanCommitMetadata } = require('./release/metadata.cjs');

function verifyPrivacy({
    base = process.cwd(),
    engineBase,
    tarball,
    commitRepos,
    commitRef = 'HEAD',
    privateValues = [],
} = {}) {
    const normalizedValues = normalizePrivateValues(privateValues);
    if (!base) throw new Error('ArchLens export scope is absent');
    if (!engineBase) throw new Error('Engine export scope is absent');
    if (!tarball) throw new Error('Engine tarball scope is absent');

    const archlensEntries = validateTreeEntries(base);
    const engineEntries = validateTreeEntries(engineBase);
    const tarballResult = scanTarball(tarball, normalizedValues);
    const scannedArchives = new Map([
        [crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex'), tarballResult],
    ]);
    const archlensTracked = scanTrackedArchives(base, normalizedValues, scannedArchives);
    const engineTracked = scanTrackedArchives(engineBase, normalizedValues, scannedArchives);
    const explicitArchlensRel = treeRelativePath(base, tarball);
    if (explicitArchlensRel) archlensTracked.paths.add(explicitArchlensRel);
    const explicitEngineRel = treeRelativePath(engineBase, tarball);
    if (explicitEngineRel) engineTracked.paths.add(explicitEngineRel);
    // Tracked archives and the explicit --tarball input are unpacked and inspected above by scanTarball, so skip scanning their raw compressed bytes.
    const archlensResult = scanTreeEntries(
        archlensEntries,
        normalizedValues,
        SURFACES.archlensExport,
        archlensTracked.paths,
    );
    const engineResult = scanTreeEntries(engineEntries, normalizedValues, SURFACES.engineExport, engineTracked.paths);
    const trackedArchiveFindings = [...archlensTracked.findings, ...engineTracked.findings];

    const resolvedCommitRepos = commitRepos && commitRepos.length ? commitRepos : [base, engineBase];
    const commitFindings = resolvedCommitRepos.flatMap(
        (repoDir) => scanCommitMetadata(repoDir, normalizedValues, commitRef).findings,
    );

    const findings = [
        ...archlensResult.findings,
        ...engineResult.findings,
        ...tarballResult.findings,
        ...trackedArchiveFindings,
        ...commitFindings,
    ];
    if (findings.length) throw new Error(formatPrivateFindingError(findings));

    return {
        surfaces: Object.values(SURFACES),
        counts: {
            archlensFiles: archlensResult.fileCount,
            engineFiles: engineResult.fileCount,
            tarballMembers: tarballResult.memberCount,
            tarballHeaders: tarballResult.headerCount,
            commitRepos: resolvedCommitRepos.length,
        },
        findings,
    };
}

function configuredPrivateValues() {
    try {
        return normalizePrivateValues(JSON.parse(process.env.ARCHLENS_PRIVATE_VALUES || '[]'));
    } catch {
        throw new Error('Invalid configured private values');
    }
}

function verifyRelease({ base = process.cwd(), privateValues = configuredPrivateValues(), skipContentPaths } = {}) {
    const findings = detectPrivateData(base, privateValues, { skipContentPaths }).map((finding) => ({
        surface: SURFACES.archlensExport,
        ...finding,
    }));
    if (findings.length) throw new Error(formatPrivateFindingError(findings));
    return findings;
}

function hashes(root) {
    const dirs = ['src', 'dist', 'node_modules'].map((dir) => path.join(root, dir)).filter((dir) => fs.existsSync(dir));
    const roots = dirs.map((dir) => fs.realpathSync(dir));
    for (const asset of [
        require.resolve('elkjs/lib/elk.bundled.js', { paths: [root] }),
        path.join(root, 'dist/core/layout-worker.js'),
        ...['viewer', 'atlas-viewer', 'review-viewer'].flatMap((viewer) =>
            ['bundle.js', 'shell.html', 'style.css'].map((name) => path.join(root, 'dist', viewer, name)),
        ),
    ]) {
        const real = fs.realpathSync(asset);
        if (!roots.some((dir) => inside(dir, real)) || !fs.statSync(real).isFile()) {
            throw new Error('Runtime asset outside release population');
        }
    }
    const files = [];
    function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(file);
            else files.push(file);
        }
    }
    dirs.forEach(walk);
    return Object.fromEntries(
        files.sort().map((file) => {
            const link = fs.lstatSync(file).isSymbolicLink();
            const real = fs.realpathSync(file);
            if (link && !roots.some((dir) => inside(dir, real))) {
                throw new Error('Package link outside release population');
            }
            return [
                path.relative(root, file),
                crypto
                    .createHash('sha256')
                    .update(link ? 'symlink:' + fs.readlinkSync(file) : fs.readFileSync(file))
                    .digest('hex'),
            ];
        }),
    );
}

function parseCliArgs(args) {
    let base = process.cwd();
    let engineBase = null;
    let tarball = null;
    const commitRepos = [];
    let commitRef = 'HEAD';
    let privacyOnly = false;
    let rebuildFlag = false;
    const privateValues = configuredPrivateValues();

    const readValue = (index) => {
        const value = args[index + 1];
        if (!value || value.startsWith('--')) throw new Error('Unknown or incomplete verifier option');
        return value;
    };

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--privacy-only') {
            privacyOnly = true;
        } else if (arg === '--rebuild') {
            rebuildFlag = true;
        } else if (arg === '--base') {
            base = readValue(i);
            i++;
        } else if (arg === '--engine-base' || arg === '--engine') {
            engineBase = readValue(i);
            i++;
        } else if (arg === '--tarball') {
            tarball = readValue(i);
            i++;
        } else if (arg === '--commit-repo') {
            commitRepos.push(readValue(i));
            i++;
        } else if (arg === '--commit-ref') {
            commitRef = readValue(i);
            i++;
        } else if (arg === '--private-value') {
            privateValues.push(readValue(i));
            i++;
        } else {
            throw new Error('Unknown or incomplete verifier option');
        }
    }
    if (privacyOnly && rebuildFlag) throw new Error('Conflicting verifier mode options');
    return {
        base: path.resolve(base),
        engineBase: engineBase ? path.resolve(engineBase) : null,
        tarball: tarball ? path.resolve(tarball) : null,
        commitRepos: commitRepos.map((repo) => path.resolve(repo)),
        commitRef,
        privacyOnly,
        privateValues,
    };
}

function runVerification(args = []) {
    const options = parseCliArgs(args);
    if (options.privacyOnly) {
        const summary = verifyPrivacy(options);
        const total = summary.counts.archlensFiles + summary.counts.engineFiles + summary.counts.tarballMembers;
        console.log(`Release privacy verification passed; surfaces: ${summary.surfaces.length}; files: ${total}`);
        return summary;
    }

    const baseSkip = new Set();
    if (options.engineBase || options.tarball || options.commitRepos.length) {
        const extraFindings = [];
        const engineSkip = new Set();
        if (options.tarball) {
            extraFindings.push(...scanTarball(options.tarball, options.privateValues).findings);
            const engineRel = treeRelativePath(options.engineBase, options.tarball);
            if (engineRel) engineSkip.add(engineRel);
            const baseRel = treeRelativePath(options.base, options.tarball);
            if (baseRel) baseSkip.add(baseRel);
        }
        if (options.engineBase) {
            extraFindings.push(
                ...scanTree(options.engineBase, options.privateValues, SURFACES.engineExport, {
                    skipContentPaths: engineSkip,
                }).findings,
            );
        }
        for (const repo of options.commitRepos) {
            extraFindings.push(...scanCommitMetadata(repo, options.privateValues, options.commitRef).findings);
        }
        if (extraFindings.length) throw new Error(formatPrivateFindingError(extraFindings));
    }

    verifyRelease({ base: options.base, privateValues: options.privateValues, skipContentPaths: baseSkip });
    const before = hashes(options.base);
    cp.execFileSync('pnpm', ['run', 'build'], { cwd: options.base, stdio: 'ignore', timeout: 120000 });
    const after = hashes(options.base);
    const mismatches = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
        (key) => before[key] !== after[key],
    );
    const out = path.join(options.base, 'evidence/v07/release');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(
        path.join(out, 'integrity.json'),
        JSON.stringify(
            { files: Object.keys(after).length, mismatchCount: mismatches.length, node: process.version },
            null,
            2,
        ),
    );
    if (mismatches.length) throw new Error('Clean rebuild changed package bytes');
    for (const [label, scriptArgs] of [
        [
            'Third-party notices check',
            [path.join(__dirname, 'generate-third-party-notices.cjs'), '--check', '--root', options.base],
        ],
        ['Rust boundaries check', [path.join(__dirname, 'check-rust-boundaries.cjs')]],
    ]) {
        try {
            cp.execFileSync(process.execPath, scriptArgs, {
                cwd: options.base,
                stdio: 'pipe',
                encoding: 'utf8',
                timeout: 120000,
            });
        } catch (error) {
            const detail = String(error.stderr || error.stdout || error.message || '').trim();
            throw new Error(`${label} failed${detail ? `: ${detail}` : ''}`, { cause: error });
        }
    }
    console.log('Release verification passed; files:', Object.keys(after).length);
    return { files: Object.keys(after).length, mismatches };
}

function main(args = []) {
    try {
        return runVerification(args);
    } catch (error) {
        const passthrough =
            error.message.startsWith('Private release content') ||
            error.message.startsWith('Third-party notices check failed') ||
            error.message.startsWith('Rust boundaries check failed');
        console.error(passthrough ? error.message : 'Release verification failed');
        process.exitCode = 1;
        return undefined;
    }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = {
    PUBLIC_EXCLUDED_DOCS,
    PUBLIC_SCOPES,
    SURFACES,
    detectPrivateData,
    verifyRelease,
    verifyPrivacy,
    scanTree,
    scanTarball,
    scanCommitMetadata,
    main,
};
