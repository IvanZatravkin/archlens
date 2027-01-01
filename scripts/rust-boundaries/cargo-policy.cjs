'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getStaticTOMLValue, parseTOML } = require('toml-eslint-parser');

const FORBIDDEN_LICENSES = [
    /\bGPL\b/i,
    /\bAGPL\b/i,
    /\bLGPL\b/i,
    /\bMPL\b/i,
    /\bGPL-/i,
    /\bAGPL-/i,
    /\bLGPL-/i,
    /\bMPL-/i,
];

function checkTsrsDependencies(meta, workspacePackages, fail) {
    let count = 0;
    for (const pkg of workspacePackages) {
        for (const dep of pkg.dependencies ?? []) {
            if (!dep.name.startsWith('tsrs_')) continue;
            if (pkg.name !== 'archlens-tsrs') {
                fail(
                    `Workspace crate "${pkg.name}" depends on "${dep.name}"; only archlens-tsrs may depend on tsrs_*.`,
                );
            } else {
                count++;
                if (dep.req !== '=7.1.0')
                    fail(
                        `archlens-tsrs dependency "${dep.name}" has version req "${dep.req}", expected exact "=7.1.0".`,
                    );
            }
        }
    }
    if (!count) fail('archlens-tsrs has no tsrs_* dependencies.');
    for (const pkg of meta.packages) {
        if (pkg.name.startsWith('tsrs_') && pkg.version !== '7.1.0')
            fail(`Resolved ${pkg.name} version is ${pkg.version}, expected 7.1.0.`);
    }
    return count;
}

function checkExternalOwnership(workspacePackages, report) {
    for (const pkg of workspacePackages) {
        for (const dep of pkg.dependencies ?? []) {
            let owner;
            let remedy;
            if (dep.name.startsWith('tsrs_')) {
                owner = 'archlens-tsrs';
                remedy = 'move compiler implementation use behind archlens-tsrs';
            } else if (dep.name === 'naga') {
                owner = 'archlens-lang-wgsl';
                remedy = 'keep WGSL IR implementation in archlens-lang-wgsl';
            } else if (dep.name === 'tree-sitter') {
                const kind = dep.kind ?? 'normal';
                if (
                    pkg.name === 'archlens-lang-rust' ||
                    pkg.name === 'archlens-lang-syntax' ||
                    (pkg.name === 'archlens-evidence' && kind === 'dev')
                )
                    continue;
                owner = 'archlens-lang-syntax';
                remedy =
                    'keep generic grammar parsing in archlens-lang-syntax and test parsing in evidence as dev-only';
            } else if (dep.name === 'tree-sitter-rust') {
                owner = 'archlens-lang-rust';
                remedy = 'keep the Rust grammar with its Rust provider';
            } else if (/^tree-sitter-(?:go|python|ruby)$/.test(dep.name)) {
                owner = 'archlens-lang-syntax';
                remedy = 'keep generic grammar tables and parsing in archlens-lang-syntax';
            }
            if (owner && pkg.name !== owner)
                report('crates/' + pkg.name + '/Cargo.toml: ' + dep.name + ' belongs to ' + owner + '; ' + remedy);
        }
    }
}

function checkLicenses(meta, root, fail) {
    for (const pkg of meta.packages) {
        const license = pkg.license || '';
        if (FORBIDDEN_LICENSES.some((pattern) => pattern.test(license) && !/\bOR\b/i.test(license)))
            fail(`Copyleft license "${license}" found on dependency ${pkg.name}@${pkg.version}.`);
    }
    const noticesPath = path.join(root, 'THIRD_PARTY_NOTICES.md');
    if (!fs.existsSync(noticesPath)) {
        fail('Missing THIRD_PARTY_NOTICES.md.');
        return;
    }
    const notices = fs.readFileSync(noticesPath, 'utf8');
    if (!notices.includes('Apache License') || !notices.includes('Version 2.0'))
        fail('THIRD_PARTY_NOTICES.md is missing Apache-2.0 license text.');
}

function checkDrawingDependencies(workspacePackages, report) {
    const drawing = workspacePackages.find((pkg) => pkg.name === 'archlens-drawing');
    if (drawing?.dependencies.length !== 0) report('crates/archlens-drawing/Cargo.toml: keep drawing dependency-free');
}

function checkNagaVersion(root, files, read, workspacePackages, fail) {
    const file = ['lang-wgsl/src/naga_version.rs', 'types/src/naga_version.rs', 'engine/src/naga_version.rs'].find(
        (candidate) => files.has(candidate),
    );
    const pkg = workspacePackages?.find((candidate) => candidate.name === 'archlens-lang-wgsl');
    if (!file) return;
    let version = (pkg?.dependencies ?? []).find((candidate) => candidate.name === 'naga')?.req;
    if (!pkg) {
        const manifests = ['lang-wgsl', 'engine']
            .map((crate) => path.join(root, 'crates', 'archlens-' + crate, 'Cargo.toml'))
            .filter((manifest) => fs.existsSync(manifest));
        const manifest = manifests.map((filename) => getStaticTOMLValue(parseTOML(fs.readFileSync(filename, 'utf8'))));
        const dependency = manifest.map((item) => item.dependencies?.naga).find(Boolean);
        const pin = dependency?.workspace
            ? getStaticTOMLValue(parseTOML(fs.readFileSync(path.join(root, 'Cargo.toml'), 'utf8'))).workspace
                  ?.dependencies?.naga
            : dependency;
        version = typeof pin === 'string' ? pin : pin?.version;
    }
    const literal = /\bconst\s+NAGA_VERSION\s*:\s*&\s*str\s*=\s*"([^"]+)"\s*;/.exec(read(file).code)?.[1];
    if (!literal || version !== '=' + literal)
        fail(
            file,
            'set NAGA_VERSION (' +
                (literal ?? 'missing') +
                ') to the exact naga pin in Cargo.toml (' +
                (version ?? 'missing') +
                ')',
        );
}

module.exports = {
    checkDrawingDependencies,
    checkExternalOwnership,
    checkLicenses,
    checkNagaVersion,
    checkTsrsDependencies,
};
