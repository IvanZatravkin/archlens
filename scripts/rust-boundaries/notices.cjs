'use strict';

const { firstChildUnder, prepareReferences, resolveType } = require('./references.cjs');

const typeKinds = new Set(['enum_item', 'struct_item', 'union_item']);

function location(file, line) {
    return file + ':' + line;
}

function moduleLocation(mod) {
    return mod.parent ? location(mod.parent.file, mod.mountLine ?? mod.line) : location(mod.file, mod.line);
}

function resolvedChild(resolution, parent) {
    if (resolution?.kind !== 'module' && resolution?.kind !== 'item') return undefined;
    return firstChildUnder(resolution.module, parent);
}

function collectSiblingImporters(modules, parent) {
    const importers = new Map([...parent.children.values()].map((child) => [child, new Map()]));
    for (const mod of modules) {
        const importer = firstChildUnder(mod, parent);
        if (!importer) continue;
        for (const ref of mod.refs ?? []) {
            const target = resolvedChild(ref.resolution, parent);
            if (!target || target === importer || !importers.has(target)) continue;
            const sites = importers.get(target).get(importer) ?? [];
            sites.push(location(ref.file, ref.line));
            importers.get(target).set(importer, sites);
        }
    }
    return importers;
}

function sameNonemptyImporters(left, right) {
    return left.size > 0 && left.size === right.size && [...left.keys()].every((module) => right.has(module));
}

function reportSiblingPairs(parent, importers, inspect) {
    const siblings = [...parent.children.values()];
    for (let leftIndex = 0; leftIndex < siblings.length; leftIndex++) {
        const left = siblings[leftIndex];
        for (const right of siblings.slice(leftIndex + 1)) {
            const leftImporters = importers.get(left);
            const rightImporters = importers.get(right);
            if (!sameNonemptyImporters(leftImporters, rightImporters)) continue;
            const sites = [...leftImporters].map(([importer, leftSites]) => {
                const rightSites = rightImporters.get(importer);
                return (
                    importer.qualified.join('::') + ' (' + leftSites.join(', ') + ' / ' + rightSites.join(', ') + ')'
                );
            });
            inspect(
                moduleLocation(left) +
                    ' ' +
                    left.qualified.join('::') +
                    ' and ' +
                    moduleLocation(right) +
                    ' ' +
                    right.qualified.join('::') +
                    ' share the same nonempty resolved importer set: ' +
                    sites.join('; ') +
                    '; ask which decision can change independently and co-locate only code whose consumers require it.',
            );
        }
    }
}

function isTupleConstructor(mod, call, identity, declaration) {
    if (!call.path) return false;
    const resolved = resolveType(mod.root, mod, call.target, identity);
    const target = resolved.declaration ?? (resolved.identity === identity ? declaration : undefined);
    return target?.tupleStruct === true;
}

function collectForwardingTypes(modules) {
    const types = new Map();
    for (const mod of modules) {
        for (const implementation of mod.declarations ?? []) {
            if (implementation.kind !== 'impl_item' || !implementation.type) continue;
            const resolved = resolveType(mod.root, mod, implementation.type);
            if (resolved.kind !== 'type' || !typeKinds.has(resolved.declaration?.kind)) continue;
            const type = types.get(resolved.identity) ?? {
                module: resolved.module,
                declaration: resolved.declaration,
                forwards: [],
                otherMethods: [],
            };
            for (const method of implementation.methods ?? []) {
                if (!method.name || method.testOnly) continue;
                const site = { file: mod.file, line: method.line, name: method.name };
                const forwards =
                    method.forwardingCall &&
                    !isTupleConstructor(mod, method.forwardingCall, resolved.identity, resolved.declaration);
                (forwards ? type.forwards : type.otherMethods).push(site);
            }
            types.set(resolved.identity, type);
        }
    }
    return [...types.values()].filter((type) => type.forwards.length > type.otherMethods.length);
}

function reportForwardingTypes(modules, inspect) {
    for (const type of collectForwardingTypes(modules)) {
        const name = [...type.module.qualified, type.declaration.name].filter(Boolean).join('::');
        const sites = type.forwards.map((method) => location(method.file, method.line) + ' ' + method.name);
        inspect(
            location(type.module.file, type.declaration.line) +
                ': type ' +
                name +
                ' has ' +
                type.forwards.length +
                ' of ' +
                (type.forwards.length + type.otherMethods.length) +
                ' non-test methods as one-call forwards (' +
                sites.join(', ') +
                '); ask which operations can change independently, and move delegation to its owner unless a shared lifetime or required public or trait entry needs the wrapper.',
        );
    }
}

function checkBoundaryNotices(modules, inspect) {
    if (modules.some((mod) => !mod.referencesPrepared)) prepareReferences(modules);
    for (const parent of modules) {
        if (!parent.children?.size) continue;
        reportSiblingPairs(parent, collectSiblingImporters(modules, parent), inspect);
    }
    reportForwardingTypes(modules, inspect);
}

module.exports = { checkBoundaryNotices };
