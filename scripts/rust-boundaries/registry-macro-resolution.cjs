'use strict';

const { cleanName, parseUseTree } = require('./use-tree.cjs');

function moduleAt(state, owner, parts) {
    let current = owner;
    let names = [...parts].map(cleanName);
    if (names[0] === 'crate') {
        current = owner.root;
        names.shift();
    } else if (names[0] === 'self') names.shift();
    else if (names[0] === 'super') {
        while (names[0] === 'super') {
            current = current?.parent;
            names.shift();
        }
    } else current = owner.root;
    for (const name of names) {
        current = current?.children.get(name);
        if (!current) return undefined;
    }
    return current;
}

function directMacroDefinitions(state, mod, name) {
    const direct = mod.macroDefinitionMap?.get(cleanName(name)) ?? mod.macroDefinitions?.get(cleanName(name));
    if (direct?.length || (direct && !Array.isArray(direct))) return Array.isArray(direct) ? direct : [direct];
    const stored = state.macroDefinitions?.get(cleanName(name));
    const definitions = Array.isArray(stored) ? stored : stored ? [stored] : [];
    return definitions.filter((definition) =>
        definition.module ? definition.module === mod : definition.file === mod.file,
    );
}

function importedMacroDefinitions(state, mod, name, seen = new Set(), before) {
    const key = mod.file + '::' + (mod.qualified ?? []).join('::') + '::' + cleanName(name);
    if (seen.has(key)) return [];
    const visited = new Set(seen).add(key);
    const definitions = [];
    for (const use of mod.uses ?? []) {
        if (before !== undefined && (use.line === undefined || use.line > before)) continue;
        for (const binding of parseUseTree(use.text)) {
            if (binding.glob) {
                const target = moduleAt(state, mod, binding.parts);
                if (target) definitions.push(...macroCandidates(state, target, name, visited));
            } else if (binding.name === cleanName(name)) {
                const sourceName = binding.parts.at(-1);
                const target = moduleAt(state, mod, binding.parts.slice(0, -1));
                if (target) definitions.push(...macroCandidates(state, target, sourceName, visited));
            }
        }
    }
    return definitions;
}

function macroCandidates(state, mod, name, seen = new Set()) {
    if (!mod) return [];
    const direct = directMacroDefinitions(state, mod, name);
    return direct.length ? direct : importedMacroDefinitions(state, mod, name, seen);
}

function uniqueMacro(definitions) {
    const unique = new Map();
    for (const definition of definitions) {
        const identity =
            definition.identity ??
            (definition.file || definition.start !== undefined || definition.line !== undefined
                ? [
                      definition.file ?? definition.module?.file,
                      definition.sourceIdentity ?? definition.start ?? definition.line,
                      cleanName(definition.name),
                  ].join(':')
                : definition);
        unique.set(identity, definition);
    }
    return unique.size === 1 ? unique.values().next().value : undefined;
}

function moduleOnPath(ancestor, descendant) {
    let current = descendant;
    while (current?.parent && current.parent !== ancestor) current = current.parent;
    return current?.parent === ancestor ? current : undefined;
}

function macroDefinitionFor(state, mod, name) {
    const simple = cleanName(name);
    if (!mod || !simple) return undefined;
    for (let scope = mod; scope; scope = scope.parent) {
        const branch = moduleOnPath(scope, mod);
        const before = scope === mod ? (mod.macroResolutionLine ?? mod.generated?.call?.line) : branch?.mountLine;
        const direct = directMacroDefinitions(state, scope, simple);
        const visibleDirect = before === undefined ? direct : direct.filter((definition) => definition.line <= before);
        if (visibleDirect.length) return uniqueMacro(visibleDirect);
        const imported = importedMacroDefinitions(state, scope, simple, new Set(), before);
        if (imported.length) return uniqueMacro(imported);
        const macroUses = [];
        for (const child of scope.children.values()) {
            if (!child.mountAttributes?.some((attribute) => /#\s*\[\s*macro_use\b/.test(attribute))) continue;
            if (before !== undefined && (child.mountLine === undefined || child.mountLine >= before)) continue;
            macroUses.push(...macroCandidates(state, child, simple));
        }
        if (macroUses.length) return uniqueMacro(macroUses);
    }
    return undefined;
}

module.exports = { macroDefinitionFor };
