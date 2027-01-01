const { execFileSync } = require('node:child_process');

const fs = require('node:fs');

const path = require('node:path');

const { evaluateSpdxExpression, verifySelectedLicenseTexts } = require('./spdx.cjs');

const {
    RUST_LICENSE_DIRS,
    RUST_NESTED_SKIP_DIRS,
    RUST_NOTICE_NAMES,
    assertPublicText,
    compareBytes,
    fail,
    isActualLicenseFile,
    loadUpstreamRustNotices,
    noticeText,
    read,
    resolveStaleMatchers,
} = require('./rust-text.cjs');

const DEFAULT_RUST_ROOT_PACKAGE = 'archlens-cli';
const RUST_SHIPPED_TARGETS = ['x86_64-unknown-linux-gnu'];

function parseCargoLock(content) {
    const entries = new Map();
    const blocks = content.split(/^\[\[package\]\]\s*$/m).slice(1);
    for (const block of blocks) {
        const name = block.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
        const version = block.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
        const source = block.match(/^source\s*=\s*"([^"]+)"/m)?.[1] ?? null;
        const checksum = block.match(/^checksum\s*=\s*"([^"]+)"/m)?.[1] ?? null;
        if (name && version) entries.set(`${name}@${version}`, { name, version, source, checksum });
    }
    return entries;
}

function collectNestedRustNotices(crateDir, rootDir = crateDir, out = []) {
    const entries = fs.readdirSync(crateDir, { withFileTypes: true }).sort((a, b) => compareBytes(a.name, b.name));
    const inLicenseDir = crateDir !== rootDir && RUST_LICENSE_DIRS.has(path.basename(crateDir).toLowerCase());
    for (const entry of entries) {
        const full = path.join(crateDir, entry.name);
        if (entry.isDirectory()) {
            if (!RUST_NESTED_SKIP_DIRS.has(entry.name)) collectNestedRustNotices(full, rootDir, out);
        } else if (entry.isFile() && crateDir !== rootDir && (RUST_NOTICE_NAMES.test(entry.name) || inLicenseDir)) {
            out.push(path.relative(rootDir, full).split(path.sep).join('/'));
        }
    }
    return out;
}

function readRustNotices(crateDir, pkg, id, staleMatchers, upstreamEntry = null) {
    const rootFiles = fs
        .readdirSync(crateDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && RUST_NOTICE_NAMES.test(entry.name))
        .map((entry) => entry.name)
        .sort(compareBytes);
    let licenseFileRel = null;
    if (typeof pkg.license_file === 'string' && pkg.license_file.trim()) {
        const resolved = path.resolve(crateDir, pkg.license_file);
        const rel = path.relative(crateDir, resolved);
        if (
            rel &&
            !rel.startsWith('..') &&
            !path.isAbsolute(rel) &&
            fs.existsSync(resolved) &&
            fs.statSync(resolved).isFile()
        ) {
            licenseFileRel = rel.split(path.sep).join('/');
        }
    }
    const ownFiles = [...new Set([...(licenseFileRel ? [licenseFileRel] : []), ...rootFiles])].sort(compareBytes);
    const nestedFiles = collectNestedRustNotices(crateDir)
        .filter((rel) => !ownFiles.includes(rel))
        .sort(compareBytes);
    const notices = [];
    for (const rel of ownFiles) {
        const file = path.join(crateDir, rel);
        const content = noticeText(read(file));
        if (!content) fail(`Empty license or notice file ${file} for ${id}`);
        assertPublicText(content, `${id} (${rel})`, staleMatchers);
        notices.push({
            name: rel,
            baseName: path.posix.basename(rel),
            content,
            isLicenseFile: isActualLicenseFile(rel),
        });
    }
    if (upstreamEntry) {
        if (!upstreamEntry.additional) {
            const vcsPath = path.join(crateDir, '.cargo_vcs_info.json');
            if (fs.existsSync(vcsPath)) {
                const vcsSha = JSON.parse(read(vcsPath))?.git?.sha1;
                if (vcsSha && vcsSha !== upstreamEntry.commit) {
                    fail(
                        `Upstream license commit mismatch for ${id}: manifest has ${upstreamEntry.commit}, .cargo_vcs_info.json has ${vcsSha}`,
                    );
                }
            }
        }
        if (upstreamEntry.additional || !notices.some((n) => n.isLicenseFile)) {
            for (const notice of upstreamEntry.notices) {
                notices.push(notice);
            }
        }
    }
    for (const rel of nestedFiles) {
        const file = path.join(crateDir, rel);
        const content = noticeText(read(file));
        if (!content) fail(`Empty license or notice file ${file} for ${id}`);
        assertPublicText(content, `${id} (${rel})`, staleMatchers);
        notices.push({
            name: rel,
            baseName: path.posix.basename(rel),
            content,
            isLicenseFile: isActualLicenseFile(rel),
        });
    }
    return { notices };
}

function readCargoMetadata(root, target) {
    const args = ['metadata', '--format-version', '1', '--offline', '--locked'];
    if (target) args.push('--filter-platform', target);
    let raw;
    try {
        raw = execFileSync('cargo', args, {
            cwd: root,
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
        });
    } catch (error) {
        const detail =
            error.code === 'ENOENT' ? 'cargo is not installed or not on PATH' : error.stderr || error.message;
        fail(`Cannot run cargo metadata --offline: ${String(detail).trim()}`);
    }
    return JSON.parse(raw);
}

function rustShippedPackages(meta, rootPackageName = DEFAULT_RUST_ROOT_PACKAGE) {
    const byId = new Map(meta.packages.map((pkg) => [pkg.id, pkg]));
    const workspaceIds = new Set(meta.workspace_members ?? []);
    const rootPkg = meta.packages.find((pkg) => workspaceIds.has(pkg.id) && pkg.name === rootPackageName);
    if (!rootPkg) fail(`Cargo workspace has no shipped binary crate named "${rootPackageName}"`);
    const resolveNodes = meta.resolve?.nodes;
    if (!Array.isArray(resolveNodes)) fail('cargo metadata output is missing resolve.nodes');
    const resolveById = new Map(resolveNodes.map((node) => [node.id, node]));
    const visited = new Set();
    const pending = [rootPkg.id];
    while (pending.length) {
        const id = pending.pop();
        if (visited.has(id)) continue;
        visited.add(id);
        const node = resolveById.get(id);
        if (!node) fail(`cargo metadata resolve is missing node for ${id}`);
        for (const dep of node.deps ?? []) {
            const runtimeEdge = (dep.dep_kinds ?? []).some((dk) => dk.kind === null);
            if (runtimeEdge) pending.push(dep.pkg);
        }
    }
    return [...visited]
        .map((id) => byId.get(id))
        .filter((pkg) => pkg && !workspaceIds.has(pkg.id))
        .sort((a, b) => compareBytes(a.name, b.name) || compareBytes(a.version, b.version));
}

function rustInventory(
    root,
    staleMatchers = resolveStaleMatchers(),
    {
        cargoMetadata,
        rustRootPackage = DEFAULT_RUST_ROOT_PACKAGE,
        rustTargets = RUST_SHIPPED_TARGETS,
        requireUpstreamManifest = !cargoMetadata,
    } = {},
) {
    const cargoTomlPath = path.join(root, 'Cargo.toml');
    const cargoLockPath = path.join(root, 'Cargo.lock');
    if (!cargoMetadata && !fs.existsSync(cargoTomlPath)) {
        fail(`Missing Cargo.toml at ${cargoTomlPath}`);
    }
    if (!fs.existsSync(cargoLockPath)) {
        fail(`Missing Cargo.lock at ${cargoLockPath}`);
    }
    const lockEntries = parseCargoLock(read(cargoLockPath));
    const upstreamNotices = loadUpstreamRustNotices(root, lockEntries, staleMatchers, {
        requireManifest: requireUpstreamManifest,
    });
    const shippedByKey = new Map();
    if (cargoMetadata) {
        for (const pkg of rustShippedPackages(cargoMetadata, rustRootPackage)) {
            shippedByKey.set(`${pkg.name}@${pkg.version}`, pkg);
        }
    } else {
        for (const target of rustTargets) {
            const meta = readCargoMetadata(root, target);
            for (const pkg of rustShippedPackages(meta, rustRootPackage)) {
                shippedByKey.set(`${pkg.name}@${pkg.version}`, pkg);
            }
        }
    }
    const shipped = [...shippedByKey.values()].sort(
        (a, b) => compareBytes(a.name, b.name) || compareBytes(a.version, b.version),
    );
    const rows = [];
    const missingNotices = [];
    const disallowedLicenses = [];
    const lockErrors = [];

    for (const pkg of shipped) {
        const id = `${pkg.name}@${pkg.version}`;
        const lockEntry = lockEntries.get(id);
        if (!lockEntry || !lockEntry.checksum) {
            lockErrors.push(`${id} (missing Cargo.lock checksum)`);
            continue;
        }
        const licCheck = evaluateSpdxExpression(pkg.license);
        if (!licCheck.ok) {
            disallowedLicenses.push(`${id}: ${licCheck.error}`);
            continue;
        }
        const source =
            (typeof pkg.repository === 'string' && pkg.repository.trim()) ||
            (typeof pkg.source === 'string' && pkg.source.trim()) ||
            lockEntry.source;
        if (!source) {
            lockErrors.push(`${id} (missing source provenance)`);
            continue;
        }
        assertPublicText(pkg.name, `cargo:${id}`, staleMatchers);
        assertPublicText(source, `cargo:${id} source`, staleMatchers);
        const crateDir = path.dirname(pkg.manifest_path);
        if (!fs.existsSync(crateDir)) {
            missingNotices.push(`${id} (crate directory missing: ${crateDir})`);
            continue;
        }
        const upstreamEntry = upstreamNotices.get(id) ?? null;
        const { notices } = readRustNotices(crateDir, pkg, `cargo:${id}`, staleMatchers, upstreamEntry);
        const missingSelected = verifySelectedLicenseTexts(licCheck.selected, notices);
        if (missingSelected.length) {
            missingNotices.push(`${id} (missing text for ${missingSelected.join(', ')})`);
            continue;
        }
        const expr = pkg.license.trim();
        const licenseLabel = licCheck.hasChoice ? `${expr} (selected: ${licCheck.selected.join(' AND ')})` : expr;
        const usedUpstream =
            upstreamEntry && (upstreamEntry.additional || notices.some((n) => n.name.includes('upstream commit')));
        const upstreamSources = usedUpstream
            ? upstreamEntry.notices.map((n) => `${n.source} (sha256:${n.sha256})`)
            : null;
        rows.push({
            package: pkg.name,
            version: pkg.version,
            target: 'cargo',
            license: [licenseLabel],
            source,
            artifact: `sha256-${lockEntry.checksum}`,
            attribution: upstreamSources ? `Upstream license texts: ${upstreamSources.join(', ')}` : null,
            notices: notices.map(({ name, content }) => ({ name, content })),
        });
    }

    const errors = [];
    if (lockErrors.length) errors.push(`Cargo lockfile errors: ${lockErrors.join(', ')}`);
    if (disallowedLicenses.length) errors.push(`Disallowed Rust crate licenses: ${disallowedLicenses.join('; ')}`);
    if (missingNotices.length) errors.push(`Missing Rust crate license text: ${missingNotices.join(', ')}`);
    if (errors.length) fail(errors.join('\n'));
    return rows;
}

module.exports = { RUST_SHIPPED_TARGETS, parseCargoLock, rustInventory };
