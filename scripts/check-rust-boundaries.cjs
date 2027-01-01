#!/usr/bin/env node
'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { checkDependencies, checkWorkspaceEdges } = require('./rust-boundaries/dependencies.cjs');
const {
    checkDrawingDependencies,
    checkExternalOwnership,
    checkLicenses,
    checkTsrsDependencies,
} = require('./rust-boundaries/cargo-policy.cjs');
const {
    checkRegistrations,
    checkSource,
    extractRegistrationKeys,
    macroModules,
} = require('./rust-boundaries/dispatch.cjs');
const { packageCode, production } = require('./rust-boundaries/source.cjs');

const ROOT = path.resolve(__dirname, '..');

function fail(message) {
    console.error(`[check-rust-boundaries] FAIL: ${message}`);
    process.exitCode = 1;
}

function metadata(root) {
    try {
        const raw = execFileSync('cargo', ['metadata', '--format-version', '1', '--offline'], {
            cwd: root,
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
        });
        return JSON.parse(raw);
    } catch (error) {
        const detail =
            error.code === 'ENOENT' ? 'cargo is not installed or not on PATH' : error.stderr || error.message;
        console.error(`[check-rust-boundaries] FAIL: cannot run cargo metadata --offline: ${String(detail).trim()}`);
        process.exit(1);
    }
}

function checkCargo(meta, packages, root, report) {
    checkWorkspaceEdges(packages, report);
    for (const pkg of packages)
        checkDependencies(pkg, new Set(packages.map((item) => item.name)), packageCode(root, pkg), report);
    const tsrsCrateCount = checkTsrsDependencies(meta, packages, report);
    checkExternalOwnership(packages, report);
    checkLicenses(meta, root, report);
    checkDrawingDependencies(packages, report);
    return tsrsCrateCount;
}

async function main() {
    const inventoryRoot = process.argv[2] === '--inventory' ? path.resolve(process.argv[3] ?? ROOT) : undefined;
    const root = inventoryRoot ?? ROOT;
    const meta = metadata(root);
    const packageById = new Map(meta.packages.map((pkg) => [pkg.id, pkg]));
    const packages = meta.workspace_members.map((id) => packageById.get(id));
    if (inventoryRoot) {
        const issues = [];
        checkCargo(meta, packages, root, (issue) => issues.push(issue));
        const inventory = await require('./rust-boundaries/index.cjs')(root, (issue) => issues.push(issue), packages, {
            inventory: true,
        });
        inventory.issues.push(...issues);
        console.log(JSON.stringify(inventory, null, 2));
        if (inventory.issues.length) process.exitCode = 1;
        return;
    }
    const tsrsCrateCount = checkCargo(meta, packages, root, fail);
    checkRegistrations((file, rule) => fail('crates/archlens-' + file + ': ' + rule), root);
    await require('./rust-boundaries/index.cjs')(root, fail, packages);
    if (process.exitCode) process.exit(process.exitCode);
    console.log(
        `[check-rust-boundaries] PASS: ${packages.length} workspace crates, ${meta.packages.length} total packages, ${tsrsCrateCount} pinned tsrs_* deps in archlens-tsrs only, 0 copyleft deps.`,
    );
}

if (require.main === module) main().catch((error) => fail(error.stack ?? String(error)));
module.exports = {
    macroModules,
    checkDependencies,
    checkRegistrations,
    checkSource,
    production,
    extractRegistrationKeys,
};
