'use strict';

const { checkCycles, reportUnresolved } = require('../../scripts/rust-boundaries/cycles.cjs');
const { validateInventory } = require('../../scripts/rust-boundaries/inventory.cjs');
const { modules } = require('../../scripts/rust-boundaries/modules.cjs');
const { withRustSources } = require('../../scripts/rust-boundaries/syntax.cjs');

async function pictureCycleFindings(fileSources, baseline = [], blockedBranches = new Set(), externalCrates = []) {
    const files = new Map(Object.entries(fileSources));
    const errors = [];
    const fail = (file, message) => errors.push(file + ': ' + message);
    await withRustSources(files, (read) => {
        const viewRows = fileSources['pictures/src/views/mod.rs'] ?? '';
        const views = [...viewRows.matchAll(/\b([A-Za-z_]\w*)\s+[A-Za-z_]\w*\s+"[^"]+"/g)].map((match) => ({
            module: match[1],
        }));
        const tree = modules(
            'pictures',
            files,
            read,
            { views: { file: 'pictures/src/views/mod.rs', entries: views }, formats: { entries: [] } },
            fail,
            [{ file: 'pictures/src/lib.rs' }],
        );
        for (const root of tree.rootModules) root.externalCrates = new Set(externalCrates);
        checkCycles(tree, fail, baseline, blockedBranches);
        reportUnresolved(tree, fail);
    });
    return errors.join('\n');
}

function inventoryFindings(changes = {}, fileLines = {}, functions = [], suppressions = [], families = []) {
    const inventory = {
        privateStateOwners: [],
        ...changes,
    };
    const files = new Map(Object.entries(fileLines).map(([file, lines]) => [file, { lines }]));
    const errors = [];
    validateInventory(inventory, files, functions, suppressions, (error) => errors.push(error), families);
    return errors.join('\n');
}

const registerMountCases = require('./boundary-resolution-mounts.cjs');
const registerMacroCases = require('./boundary-resolution-macros.cjs');
const registerCycleCases = require('./boundary-resolution-cycles.cjs');
const registerExternalCases = require('./boundary-resolution-externals.cjs');

function registerResolutionTests(test, fixture) {
    const mounts = registerMountCases(test, fixture);
    const macros = registerMacroCases(test, fixture);
    const cycles = registerCycleCases(test, fixture);
    const externals = registerExternalCases(test, fixture);
    return {
        useTrees: mounts.useTrees,
        pathMounts: mounts.pathMounts,
        moduleNames: mounts.moduleNames,
        qualifiedBackEdge: mounts.qualifiedBackEdge,
        itemMacros: macros.itemMacros,
        emptyInlineChildren: mounts.emptyInlineChildren,
        ...cycles,
        ...externals,
    };
}

module.exports = registerResolutionTests;
module.exports.pictureCycleFindings = pictureCycleFindings;
module.exports.inventoryFindings = inventoryFindings;
