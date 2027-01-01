'use strict';

const {
    firstChildFor,
    firstChildUnder,
    isDescendant,
    prepareReferences,
    resolvePath,
    visibleFrom,
} = require('./references.cjs');

function resolvedChild(resolution, ancestor, source) {
    if (resolution.kind !== 'module' && resolution.kind !== 'item') return undefined;
    const surfaced = firstChildFor(resolution, ancestor);
    return surfaced === source ? firstChildUnder(resolution.module, ancestor) : surfaced;
}

function ensureReferences(modules) {
    if (modules.some((mod) => !mod.referencesPrepared)) prepareReferences(modules);
}

function reportUnresolved(modules, fail) {
    for (const mod of modules) {
        for (const ref of mod.refs ?? []) {
            if (!ref.unresolved || ref.unresolvedReported) continue;
            ref.unresolvedReported = true;
            const target = ref.resolution.at?.qualified?.join('::') || '<crate root>';
            fail(
                ref.file,
                ref.line +
                    ': unresolved local path ' +
                    JSON.stringify(ref.text) +
                    ' at ' +
                    target +
                    '::' +
                    ref.resolution.segment +
                    ' (' +
                    ref.resolution.reason +
                    '); use a complete local path or a named re-export',
            );
        }
    }
}

function addEdges(modules, edges, sourceFor, targetFor) {
    for (const mod of modules) {
        const source = sourceFor(mod);
        if (!source) continue;
        for (const ref of mod.refs ?? []) {
            if (ref.resolution.kind === 'unresolved') continue;
            const target = targetFor(ref.resolution, source);
            if (!target || target === source || !edges.has(source.name) || !edges.has(target.name)) continue;
            const outgoing = edges.get(source.name);
            if (!outgoing.has(target.name)) outgoing.set(target.name, ref.file + ':' + ref.line);
        }
    }
}

function findCycles(edges, fail, label = '') {
    const done = new Set();
    const chain = [];
    function visit(name) {
        if (done.has(name)) return;
        const start = chain.indexOf(name);
        if (start !== -1) {
            const cycle = chain.slice(start);
            const sites = cycle.map((from, i) => edges.get(from).get(cycle[i + 1] ?? name));
            fail(
                sites[0],
                (label ? label + ' ' : '') +
                    'production module cycle ' +
                    [...cycle, name].join(' -> ') +
                    ' via ' +
                    sites.join(', ') +
                    ', move shared dependencies below the cycle',
            );
            return;
        }
        chain.push(name);
        for (const target of edges.get(name).keys()) visit(target);
        chain.pop();
        done.add(name);
    }
    for (const name of edges.keys()) visit(name);
}

function cycleParticipants(edges) {
    const participating = new Map();
    function reaches(from, target, seen) {
        if (from === target) return true;
        if (seen.has(from)) return false;
        seen.add(from);
        for (const next of edges.get(from)?.keys() ?? []) if (reaches(next, target, seen)) return true;
        return false;
    }
    for (const [from, outgoing] of edges) {
        for (const [to, site] of outgoing) {
            if (reaches(to, from, new Set())) participating.set(from + '\0' + to, { from, to, site });
        }
    }
    return participating;
}

function checkFrozenCycles(edges, baseline, blockedBranches, fail) {
    const expected = new Map();
    for (const entry of baseline) {
        if (blockedBranches.has(entry.from) || blockedBranches.has(entry.to)) {
            fail(
                entry.exampleSite,
                'converted-family cycle edge ' + entry.from + ' -> ' + entry.to + ' cannot be frozen',
            );
        } else expected.set(entry.from + '\0' + entry.to, entry);
    }
    const actual = cycleParticipants(edges);
    for (const [key, edge] of actual) {
        if (blockedBranches.has(edge.from) || blockedBranches.has(edge.to))
            fail(
                edge.site,
                'converted-family production cycle edge ' + edge.from + ' -> ' + edge.to + ' must be removed',
            );
        else if (!expected.has(key))
            fail(
                edge.site,
                'unlisted production module cycle edge ' + edge.from + ' -> ' + edge.to + '; break the cycle',
            );
        else if (expected.get(key).exampleSite !== edge.site)
            fail(
                edge.site,
                'update the example site for frozen production module cycle edge ' + edge.from + ' -> ' + edge.to,
            );
    }
    for (const [key, entry] of expected) {
        if (!actual.has(key))
            fail(
                entry.exampleSite,
                'stale frozen production module cycle edge ' + entry.from + ' -> ' + entry.to + '; remove the row',
            );
    }
}

function checkCycles(modules, fail, baseline, blockedBranches = new Set()) {
    const [root] = modules;
    if (!root) return 0;
    ensureReferences(modules);
    const edges = new Map([...root.children.keys()].map((name) => [name, new Map()]));
    if (!edges.size) return 0;
    addEdges(
        modules,
        edges,
        (mod) => (mod === root ? undefined : firstChildUnder(mod, root)),
        (resolution, source) => resolvedChild(resolution, root, source),
    );
    if (baseline?.length) checkFrozenCycles(edges, baseline, blockedBranches, fail);
    else findCycles(edges, fail);
    return edges.size;
}

function checkFamilyCycles(modules, entries, fail) {
    ensureReferences(modules);
    for (const entry of entries) {
        const roots = modules.filter((mod) => mod.file === entry.file);
        for (const root of roots) {
            const edges = new Map([...root.children.keys()].map((name) => [name, new Map()]));
            if (!edges.size) continue;
            const descendants = modules.filter((mod) => mod !== root && isDescendant(mod, root));
            addEdges(
                descendants,
                edges,
                (mod) => firstChildUnder(mod, root),
                (resolution, source) => resolvedChild(resolution, root, source),
            );
            findCycles(edges, fail, root.qualified.join('::') || entry.file);
        }
    }
}

function checkSiblingCycles(modules, families, fail) {
    ensureReferences(modules);
    const familyFiles = new Set(families.map((entry) => entry.file));
    for (const parent of modules) {
        if (!parent.parent || !parent.children?.size || familyFiles.has(parent.file)) continue;
        const edges = new Map([...parent.children.keys()].map((name) => [name, new Map()]));
        if (edges.size < 2) continue;
        const descendants = modules.filter((mod) => mod !== parent && isDescendant(mod, parent));
        addEdges(
            descendants,
            edges,
            (mod) => firstChildUnder(mod, parent),
            (resolution, source) => resolvedChild(resolution, parent, source),
        );
        findCycles(edges, fail, parent.qualified.join('::'));
    }
}

function blockedFamilyForModule(targetModule, modules, entries) {
    return entries.find((entry) =>
        modules.some((root) => {
            if (root.file !== entry.file) return false;
            if (targetModule === root || !isDescendant(targetModule, root)) return false;
            const publicNames = new Set(entry.publicChildren ?? []);
            if (targetModule.parent === root && publicNames.has(targetModule.name)) return false;
            return true;
        }),
    );
}

function checkModuleReexports(modules, entries, fail) {
    ensureReferences(modules);
    for (const mod of modules) {
        const outside = mod.parent ?? [...mod.root.children.values()].find((child) => child !== mod);
        for (const [name, bindings] of mod.bindings ?? []) {
            for (const binding of bindings) {
                const target = resolvePath(mod.root, mod, binding.parts, { expectModule: true });
                if (target.kind !== 'module') continue;
                const family = blockedFamilyForModule(target.module, modules, entries);
                if (!family) continue;
                if (!outside || !visibleFrom(mod.root, mod, binding.visibility, outside)) continue;
                fail(
                    mod.file,
                    binding.line +
                        ': re-export of child module ' +
                        name +
                        ' reaches ' +
                        target.module.qualified.join('::') +
                        ' from converted family ' +
                        family.file +
                        '; re-export named items from the family entry instead',
                );
            }
        }
        for (const binding of mod.globs ?? []) {
            const target = resolvePath(mod.root, mod, binding.parts, { expectModule: true });
            if (target.kind !== 'module') continue;
            const family = blockedFamilyForModule(target.module, modules, entries);
            if (!family) continue;
            if (!outside || !visibleFrom(mod.root, mod, binding.visibility, outside)) continue;
            fail(
                mod.file,
                binding.line +
                    ': glob re-export of child module ' +
                    binding.parts.join('::') +
                    ' reaches ' +
                    target.module.qualified.join('::') +
                    ' from converted family ' +
                    family.file +
                    '; re-export named items from the family entry instead',
            );
        }
    }
}

module.exports = { checkCycles, checkFamilyCycles, checkModuleReexports, checkSiblingCycles, reportUnresolved };
