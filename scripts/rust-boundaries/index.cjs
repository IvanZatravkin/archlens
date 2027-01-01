'use strict';

const {
    checkCycles,
    checkFamilyCycles,
    checkModuleReexports,
    checkSiblingCycles,
    reportUnresolved,
} = require('./cycles.cjs');
const { checkNagaVersion } = require('./cargo-policy.cjs');
const { checkResolvedDispatch, readSourceRegistrations } = require('./dispatch.cjs');
const { convertedEntries } = require('./families.cjs');
const { modules } = require('./modules.cjs');
const { checkBoundaryNotices } = require('./notices.cjs');
const { checkOwnership } = require('./ownership.cjs');
const { readRegistries, checkDispatch } = require('./registries.cjs');
const { checkResolvedCommandDispatch } = require('./registry-dispatch.cjs');
const { checkSourcePolicy, integrationTestSources, packageSpecs, sources } = require('./source.cjs');
const { prepareReferences } = require('./references.cjs');
const { validateTs7Data } = require('./source-shape.cjs');
const { withRustSources } = require('./syntax.cjs');
const {
    inventorySummary,
    measureRustFiles,
    readInventory,
    repoPath,
    rustFileFindings,
    validateInventory,
} = require('./inventory.cjs');

function createFailureReporter(options, report, issues) {
    return (file, message) => {
        const error = 'crates/archlens-' + file + ': ' + message;
        if (options.inventory) issues.push(error);
        else report(error);
    };
}

function createDeduplicatedFailureReporter(fail) {
    const seenRule6 = new Set();
    return (file, message) => {
        const rule6Match = /instead of (\w+)/.exec(message);
        if (rule6Match) {
            const key = file + ':' + rule6Match[1];
            if (seenRule6.has(key)) return;
            seenRule6.add(key);
        }
        fail(file, message);
    };
}

function createScanState() {
    return {
        checked: new Set(),
        productionPaths: new Set(),
        testOnlyPaths: new Set(),
        functions: [],
        modules: [],
        testOnlyScopes: [],
        counts: [],
    };
}

function scanPackage({ pkg, files, read, lists, fail, failDedup, families, state }) {
    const tree = modules(pkg.crate, files, read, lists, failDedup, pkg.roots);
    for (const rootMod of tree.rootModules) {
        const kind = rootMod.file.endsWith('/build.rs') ? 'build' : 'normal';
        rootMod.externalCrates = pkg.externalCrates[kind];
    }
    state.modules.push(...tree);
    state.testOnlyScopes.push(...tree.testOnlyScopes);
    for (const file of tree.productionFiles) state.productionPaths.add(file);
    for (const file of tree.testOnlyFiles) state.testOnlyPaths.add(file);
    for (const fn of tree.functions) state.functions.push(fn);
    for (const mod of tree) {
        if (state.checked.has(mod.file)) continue;
        state.checked.add(mod.file);
        checkDispatch(mod.file, read(mod.file).code, lists, fail);
    }
    for (const rootMod of tree.rootModules) {
        const branch = tree.filter((mod) => {
            let current = mod;
            while (current.parent) current = current.parent;
            return current === rootMod;
        });
        const familyBranches = new Set();
        for (const entry of families) {
            if (!entry.file.startsWith(pkg.crate + '/')) continue;
            for (const mod of tree) {
                if (mod.file !== entry.file || mod.root !== rootMod) continue;
                if (mod.top) familyBranches.add(mod.top);
                if (mod === rootMod) for (const name of entry.publicChildren ?? []) familyBranches.add(name);
            }
        }
        state.counts.push(pkg.crate + ' ' + checkCycles(branch, fail, [], familyBranches));
    }
}

function validateRegisteredDispatch({ root, lists, state, fail }) {
    const staticLists = readSourceRegistrations(() => {}, root);
    const dispatchLists = Object.assign(Object.fromEntries(staticLists.map((list) => [list.name, list])), lists);
    prepareReferences(state.modules);
    checkResolvedDispatch(state.modules, dispatchLists, fail);
    checkResolvedCommandDispatch(state.modules, dispatchLists.commands, fail);
    for (const { file, modFile, entries } of Object.values(lists)) {
        if (!state.checked.has(file)) fail(file, 'mount the registry from its Cargo root');
        if (file !== modFile && !state.checked.has(modFile))
            fail(modFile, 'mount the parser registry from its Cargo root');
        for (const entry of entries) {
            if (!state.checked.has(entry.file))
                fail(file, 'supply ' + entry.file + ' and mount it through the registry');
        }
    }
}

function checkModuleBoundaries(state, families, inventoryData, fail) {
    checkOwnership(state.modules, families, inventoryData, fail, (message) =>
        console.warn('[check-rust-boundaries] INSPECT: ' + message),
    );
    reportUnresolved(state.modules, fail);
    checkModuleReexports(state.modules, families, fail);
    checkFamilyCycles(state.modules, families, fail);
    checkSiblingCycles(state.modules, families, fail);
    checkBoundaryNotices(state.modules, (message) => console.warn('[check-rust-boundaries] INSPECT: ' + message));
}

function collectSuppressions(file, parsed, state, suppressions, seenFiles) {
    if (seenFiles.has(file)) return;
    seenFiles.add(file);
    for (const suppression of parsed.suppressions) {
        const owners = [...state.modules, ...state.testOnlyScopes].filter(
            (mod) => mod.file === file && mod.scopeStart <= suppression.start && mod.scopeEnd >= suppression.end,
        );
        const deepest = Math.max(0, ...owners.map((owner) => owner.qualified.length));
        const selected = owners.filter((owner) => owner.qualified.length === deepest);
        const implKey = suppression.implType
            ? suppression.implTrait
                ? '<' + suppression.implType + ' as ' + suppression.implTrait + '>'
                : suppression.implType
            : undefined;
        for (const owner of selected.length ? selected : [undefined]) {
            const item = suppression.itemName
                ? [...(owner?.qualified ?? []), ...(implKey ? [implKey] : []), suppression.itemName].join('::')
                : (owner?.qualified.join('::') ?? '');
            suppressions.push({
                path: repoPath(file),
                item,
                text: suppression.text,
                directive: suppression.directive,
                lints: suppression.lints,
                attributeKind: suppression.attributeKind,
                itemKind: suppression.itemKind,
                reason: suppression.reason,
                line: suppression.line,
                testOnly: suppression.testOnly,
            });
        }
    }
}

function collectSourceInventory({ files, integrationTests, read, fail, failDedup, state }) {
    const productionFiles = new Map();
    const suppressions = [];
    const seenSuppressionFiles = new Set();
    for (const [file, source] of files) {
        if (typeof source !== 'string') continue;
        const isTestOnly = state.testOnlyPaths.has(file) && !state.productionPaths.has(file);
        if (!state.productionPaths.has(file) && !isTestOnly)
            fail(file, 'orphan production source file; mount it from a Cargo root or through a registered module');
        const parsed = read(file);
        if (!isTestOnly) {
            for (const name of parsed.productionModuleNames) {
                if (/^(?:part_?\d+|helpers|utils|misc)$/.test(name))
                    failDedup(
                        file,
                        'use a purpose-specific module name instead of ' +
                            name +
                            ' (for example, name its domain or responsibility)',
                    );
            }
            const pathPartsAfterCrate = file.split('/').slice(1);
            for (const component of pathPartsAfterCrate) {
                if (component === 'src' || component === 'mod.rs') continue;
                const name = component.replace(/\.rs$/, '');
                if (
                    name &&
                    name !== 'lib' &&
                    name !== 'main' &&
                    name !== 'bin' &&
                    name !== 'build' &&
                    /^(?:part_?\d+|helpers|utils|misc)$/.test(name)
                )
                    failDedup(
                        file,
                        'use a purpose-specific module or file name instead of ' +
                            name +
                            ' (for example, name its domain or responsibility)',
                    );
            }
            productionFiles.set(file, true);
        }
        collectSuppressions(file, parsed, state, suppressions, seenSuppressionFiles);
    }
    const integrationFunctions = [];
    // Scan integration tests for lint suppressions and long-function inventory matching.
    for (const [file] of integrationTests) {
        const parsed = read(file);
        collectSuppressions(file, parsed, state, suppressions, seenSuppressionFiles);
        for (const decl of parsed.declarations) {
            if (decl.kind === 'function_item' && decl.name) {
                integrationFunctions.push({
                    path: file,
                    item: decl.name,
                    name: decl.name,
                    lines: decl.bodyLines,
                    attributes: decl.attributes,
                    testOnly: true,
                });
            }
        }
    }
    return { productionFiles, suppressions, integrationFunctions };
}

function uniqueFunctions(functions) {
    const unique = new Map();
    for (const fn of functions) unique.set(repoPath(fn.path) + '::' + fn.item, fn);
    return [...unique.values()];
}

function finishScan({
    options,
    productionFiles,
    codeFiles,
    functions,
    suppressions,
    report,
    families,
    issues,
    state,
    inventoryData,
}) {
    if (options.inventory) {
        const productionCodeFiles = new Map(
            [...productionFiles.keys()].map((file) => [repoPath(file), codeFiles.get(repoPath(file))]),
        );
        return inventorySummary(productionCodeFiles, functions, issues);
    }
    for (const finding of rustFileFindings(codeFiles)) report(finding);
    validateInventory(inventoryData, codeFiles, functions, suppressions, report, families);
    console.log(
        '[check-rust-boundaries] ' +
            productionFiles.size +
            ' production files, top-level modules: ' +
            state.counts.join(', '),
    );
    const macroGeneratedNames = new Set(state.modules.flatMap((mod) => [...(mod.root.macroGeneratedNames ?? [])]));
    console.log('[check-rust-boundaries] macro-generated names accepted: ' + macroGeneratedNames.size);
}

async function scanSources({
    root,
    report,
    workspacePackages,
    options,
    packages,
    files,
    integrationTests,
    inventoryData,
    families,
    read,
}) {
    const issues = [];
    const fail = createFailureReporter(options, report, issues);
    const failDedup = createDeduplicatedFailureReporter(fail);
    const state = createScanState();
    const lists = readRegistries(files, read, fail);
    checkNagaVersion(root, files, read, workspacePackages, fail);
    if (workspacePackages) {
        checkSourcePolicy(files, integrationTests, workspacePackages, read, fail);
        validateTs7Data(files, read, fail);
    }
    for (const pkg of packages) scanPackage({ pkg, files, read, lists, fail, failDedup, families, state });
    validateRegisteredDispatch({ root, lists, state, fail });
    if (!options.inventory) checkModuleBoundaries(state, families, inventoryData, fail);
    const collected = collectSourceInventory({ files, integrationTests, read, fail, failDedup, state });
    const functions = uniqueFunctions([...state.functions, ...collected.integrationFunctions]);
    const codeFiles = await measureRustFiles(new Map([...files, ...integrationTests]));
    return finishScan({
        options,
        productionFiles: collected.productionFiles,
        codeFiles,
        functions,
        suppressions: collected.suppressions,
        report,
        families,
        issues,
        state,
        inventoryData,
    });
}

module.exports = async function checkRustBoundaries(root, report, workspacePackages, options = {}) {
    const packages = packageSpecs(root, workspacePackages);
    const files = sources(root, packages);
    const integrationTests = integrationTestSources(packages);
    const allSources = new Map([...files, ...integrationTests]);
    const inventoryData = options.inventoryData ?? (options.inventory ? undefined : readInventory());
    const families = options.families ?? convertedEntries;
    return withRustSources(allSources, (read) =>
        scanSources({
            root,
            report,
            workspacePackages,
            options,
            packages,
            files,
            integrationTests,
            inventoryData,
            families,
            read,
        }),
    );
};
