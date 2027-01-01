#!/usr/bin/env node

const path = require('node:path');

const {
    assertPublicText,
    compareBytes,
    fail,
    loadUpstreamRustNotices,
    parseRustCopyrightLibrary,
    read,
    resolveStaleMatchers,
    UPSTREAM_RUST_LICENSES_DIR,
} = require('./notices/rust-text.cjs');

const { inventoryForClosure, parseLock } = require('./notices/packages.cjs');

const { PERMITTED_CRATE_LICENSES, evaluateSpdxExpression } = require('./notices/spdx.cjs');

const { RUST_SHIPPED_TARGETS, parseCargoLock, rustInventory } = require('./notices/crates.cjs');

const { loadStdExtraNotices, rustStdRow } = require('./notices/standard.cjs');

const { fdlibmRow, fontRow, highlightGrammarsRow, portedNoticeRows, ts7LibsRow } = require('./notices/assets.cjs');

function inventory(lock, store, root, staleMatchers = resolveStaleMatchers(), options = {}) {
    const { includeRust = true } = options;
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
    if (includeRust) {
        const ts7Libs = ts7LibsRow(root, staleMatchers);
        rows.set(`${ts7Libs.package}@${ts7Libs.version}:${ts7Libs.target}`, ts7Libs);
        const stdRow = rustStdRow(staleMatchers, options);
        rows.set(`${stdRow.package}@${stdRow.version}:${stdRow.target}`, stdRow);
        for (const extraRow of loadStdExtraNotices(root, staleMatchers)) {
            rows.set(`${extraRow.package}@${extraRow.version}:${extraRow.target}`, extraRow);
        }
        const fdlibm = fdlibmRow(root, staleMatchers);
        rows.set(`${fdlibm.package}@${fdlibm.version}:${fdlibm.target}`, fdlibm);
        for (const portedRow of portedNoticeRows(root, staleMatchers)) {
            rows.set(`${portedRow.package}@${portedRow.version}:${portedRow.target}`, portedRow);
        }
        for (const crateRow of rustInventory(root, staleMatchers, options)) {
            rows.set(`${crateRow.package}@${crateRow.version}:${crateRow.target}`, crateRow);
        }
    }
    return [...rows.values()].sort(
        (a, b) =>
            compareBytes(a.package, b.package) ||
            compareBytes(a.version, b.version) ||
            compareBytes(a.target, b.target),
    );
}

function render(rows, staleMatchers = resolveStaleMatchers()) {
    const scope = [
        'Generated from the production pnpm lockfile, matching package payloads, Cargo.lock, and the local Cargo registry.',
        'The npm inventory follows root production dependencies and their transitive runtime and optional dependencies while the TypeScript CLI ships (@resvg/resvg-js applies to the TypeScript CLI only; the Rust binary renders PNGs with tiny-skia, ab_glyph, and png).',
        `The Cargo inventory follows archlens-cli runtime dependencies for shipped targets (${RUST_SHIPPED_TARGETS.join(', ')}), excluding build-time-only, dev-only, and replay-only crates. When an OR license expression offers choices, MIT or Apache-2.0 is selected when available and recorded in the License line. Crates omitting a root license file from their registry archive use verified upstream texts in ${UPSTREAM_RUST_LICENSES_DIR}/manifest.json.`,
        'Embedded and ported assets (Liberation Sans font, Rust standard library from the toolchain docs, TypeScript library definitions, Sun fdlibm, minimatch, brace-expansion, balanced-match, yaml, highlight.js engine and compiled grammars, libyaml via unsafe-libyaml, QuickJS-NG via rquickjs-sys, and tree-sitter grammars via Cargo) and upstream attributions (Eclipse Layout Kernel for elkjs, used by browser viewers and Rust report pictures; Code Graph View and dependency-cruiser consulted as non-copied design evidence) are included alongside locked packages.',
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

function generate({
    root = process.cwd(),
    store = path.join(root, 'node_modules', '.pnpm'),
    staleIdentifiers,
    includeRust = true,
    cargoMetadata,
    rustRootPackage,
    rustVersion,
    rustSysroot,
    requireUpstreamManifest,
} = {}) {
    const lock = parseLock(path.join(root, 'pnpm-lock.yaml'));
    if (!lock || lock.lockfileVersion !== '9.0') fail('Expected pnpm lockfile v9');
    const staleMatchers = resolveStaleMatchers(staleIdentifiers);
    return render(
        inventory(lock, store, root, staleMatchers, {
            includeRust,
            cargoMetadata,
            rustRootPackage,
            rustVersion,
            rustSysroot,
            requireUpstreamManifest,
        }),
        staleMatchers,
    );
}

function assertFresh({
    root = process.cwd(),
    store = path.join(root, 'node_modules', '.pnpm'),
    notices = path.join(root, 'THIRD_PARTY_NOTICES.md'),
    staleIdentifiers,
    includeRust = true,
    cargoMetadata,
    rustRootPackage,
    rustVersion,
    rustSysroot,
    requireUpstreamManifest,
} = {}) {
    if (
        read(notices) !==
        generate({
            root,
            store,
            staleIdentifiers,
            includeRust,
            cargoMetadata,
            rustRootPackage,
            rustVersion,
            rustSysroot,
            requireUpstreamManifest,
        })
    ) {
        fail('THIRD_PARTY_NOTICES.md is stale');
    }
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

module.exports = {
    PERMITTED_CRATE_LICENSES,
    RUST_SHIPPED_TARGETS,
    assertFresh,
    evaluateSpdxExpression,
    fdlibmRow,
    fontRow,
    generate,
    highlightGrammarsRow,
    inventory,
    loadStdExtraNotices,
    loadUpstreamRustNotices,
    parseCargoLock,
    parseLock,
    parseRustCopyrightLibrary,
    portedNoticeRows,
    render,
    rustInventory,
    rustStdRow,
    ts7LibsRow,
};
