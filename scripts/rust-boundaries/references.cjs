'use strict';

const { cleanName, parseUseTree, pathParts } = require('./use-tree.cjs');
const {
    delegatedMacroName,
    extractMacroTemplateItems,
    macroBodyFor,
    macroTokensHaveStructuralItems,
    rootedPathReferences,
} = require('./macro-items.cjs');
const { externalMacroFor, isDescendant, moduleId, resolvePath, unresolved, visibleFrom } = require('./lookup.cjs');
const { macroDefinitionFor } = require('./registry-macros.cjs');

const typeKinds = new Set(['struct_item', 'enum_item', 'union_item', 'type_item']);

function initializeModuleIndexes(modules) {
    const allUseFacts = new Map();
    const topUseStartsByMod = new Map();
    for (const mod of modules) {
        mod.items = new Map();
        mod.bindings = new Map();
        mod.localBindings = new Map();
        mod.globs = [];
        mod.localGlobs = [];
        mod.refs = [];
        for (const item of mod.generatedItems ?? []) {
            const list = mod.items.get(item.name) ?? [];
            list.push(item);
            mod.items.set(item.name, list);
        }
        for (const binding of mod.generatedBindings ?? []) {
            const list = mod.bindings.get(binding.name) ?? [];
            list.push({ ...binding, module: mod, macroGenerated: true });
            mod.bindings.set(binding.name, list);
        }
        mod.globs.push(...(mod.generatedGlobs ?? []).map((binding) => ({ ...binding, module: mod })));
        mod.refs.push(...(mod.generatedRefs ?? []));
        for (const registryCall of mod.registryCalls ?? []) {
            mod.refs.push({
                parts: registryCall.parts,
                file: mod.file,
                line: registryCall.line ?? mod.line,
                text: registryCall.text,
                kind: 'registry-macro',
                registryCall,
            });
        }
        const topUseStarts = new Set();
        topUseStartsByMod.set(mod, topUseStarts);
        for (const declaration of mod.declarations ?? []) {
            if (declaration.testOnly) continue;
            if (declaration.kind === 'use_declaration') {
                topUseStarts.add(declaration.start);
                addUseBindings(mod, declaration);
            } else if (declaration.name) {
                const name = cleanName(declaration.name);
                const list = mod.items.get(name) ?? [];
                list.push(declaration);
                mod.items.set(name, list);
            }
        }
        for (const body of templateBodies(mod)) {
            for (const item of extractMacroTemplateItems(body)) {
                const list = mod.items.get(item.name) ?? [];
                list.push(item);
                mod.items.set(item.name, list);
            }
        }
        for (const use of (mod.uses ?? []).filter((item) => !item.testOnly)) {
            const key = mod.file + ':' + use.start;
            const previous = allUseFacts.get(key);
            if (!previous || mod.qualified.length > previous.mod.qualified.length) allUseFacts.set(key, { mod, use });
        }
    }
    return { allUseFacts, topUseStartsByMod };
}

function addUseBindings(mod, declaration) {
    for (const entry of parseUseTree(declaration.text)) {
        const binding = {
            ...entry,
            visibility: declaration.visibility,
            line: declaration.line,
            module: mod,
        };
        if (entry.glob) mod.globs.push(binding);
        else {
            const list = mod.bindings.get(entry.name) ?? [];
            list.push(binding);
            mod.bindings.set(entry.name, list);
        }
    }
}

function templateBodies(mod) {
    return [
        ...(mod.template?.body ? [mod.template.body] : []),
        ...(mod.invokedMacros ?? []).map((entry) => entry.body),
    ];
}

function hoistExportedMacros(modules) {
    for (const mod of modules) {
        for (const list of mod.items.values()) {
            for (const item of list) {
                if (
                    item.kind !== 'macro_definition' ||
                    !(
                        item.macroExport ||
                        (item.attributes ?? []).some((attr) => /^#\s*\[\s*macro_export\s*\]$/.test(attr))
                    )
                )
                    continue;
                const rootList = mod.root.items.get(item.name) ?? [];
                if (
                    !rootList.some(
                        (existing) =>
                            existing.kind === 'macro_definition' &&
                            (existing.macroOrigin ?? mod) === (item.macroOrigin ?? mod) &&
                            existing.name === item.name,
                    )
                ) {
                    rootList.push({
                        ...item,
                        visibility: 'pub',
                        macroOrigin: item.macroOrigin ?? mod,
                        macroBody: item.macroBody ?? mod.macroBodies?.get(item.name),
                    });
                    mod.root.items.set(item.name, rootList);
                }
            }
        }
    }
}

function markSafeMacroCalls(mod, modules) {
    mod.safeMacroCalls = [];
    for (const call of mod.itemMacroCalls ?? []) {
        const callPath = /^\s*((?:(?:r#)?[\w]+\s*::\s*)*(?:r#)?[\w]+)\s*!/.exec(call)?.[1];
        if (!callPath) continue;
        const parts = pathParts(callPath);
        const resolved = resolvePath(mod.root, mod, parts, { namespace: 'macro' });
        const targetParts = resolved.surfaceBinding?.parts ?? parts;
        const external = resolved.kind === 'external' ? externalMacroFor(mod, targetParts, modules) : undefined;
        if (external?.ambiguous) continue;
        const declaration = external?.declaration ?? resolved.declaration;
        const macroModule = external?.module ?? resolved.module;
        const body = declaration?.kind === 'macro_definition' ? macroBodyFor(macroModule, declaration) : undefined;
        if (!body) continue;
        if (!/\$\w+\s*!/.test(body)) {
            if (!macroTokensHaveStructuralItems(body)) mod.safeMacroCalls.push(declaration.name);
            continue;
        }
        const delegatedName = delegatedMacroName(call, body);
        const delegatedBody = delegatedName && mod.macroBodies?.get(delegatedName);
        if (delegatedBody && !macroTokensHaveStructuralItems(delegatedBody)) mod.safeMacroCalls.push(delegatedName);
    }
}

function resolveRegistryMacro(mod, ref, modules) {
    const registryCall = ref.registryCall;
    const previousLine = mod.macroResolutionLine;
    if (ref.parts.length === 1) mod.macroResolutionLine = ref.line;
    const localDefinition = ref.parts.length === 1 ? macroDefinitionFor(modules, mod, ref.parts[0]) : undefined;
    if (previousLine === undefined) delete mod.macroResolutionLine;
    else mod.macroResolutionLine = previousLine;
    const resolution = localDefinition
        ? { kind: 'item', module: localDefinition.module, declaration: localDefinition.declaration }
        : resolvePath(mod.root, mod, ref.parts, {
              namespace: 'macro',
              source: mod,
              useLocal: true,
          });
    if (resolution.kind === 'unresolved') return resolution;
    if (resolution.kind === 'external' && registryCall.role !== 'callback') {
        const targetParts = resolution.surfaceBinding?.parts ?? ref.parts;
        const exported = externalMacroFor(mod, targetParts, modules);
        if (!exported || exported.ambiguous)
            return unresolved(
                mod,
                targetParts.at(-1) ?? ref.parts.at(-1),
                'registry callback needs one visible exported macro; export it from the registered crate or use its named re-export',
            );
        resolution.kind = 'item';
        resolution.module = exported.module;
        resolution.declaration = exported.declaration;
    }
    if (resolution.kind !== 'item' || resolution.declaration?.kind !== 'macro_definition')
        return unresolved(
            mod,
            ref.parts.at(-1),
            registryCall.role === 'callback'
                ? 'registry callback must resolve to a visible macro definition; import it or define it beside the registry call'
                : 'registry macro must resolve to a visible macro definition; import or re-export that macro by name',
        );
    const body = macroBodyFor(resolution.module, resolution.declaration);
    if (!body || (registryCall.role === 'registry' && !/\$\w+\s*!/.test(body)))
        return unresolved(
            mod,
            ref.parts.at(-1),
            registryCall.role === 'callback'
                ? 'registry callback needs a readable macro body; define the callback beside its registry call'
                : registryCall.role === 'template'
                  ? 'registered list macro needs a readable definition; define it beside the registry call'
                  : 'registered macro must invoke its callback; keep the registry expansion in the exported macro definition',
        );
    return resolution;
}

function collectLocalAndPathReferences(modules, allUseFacts, topUseStartsByMod) {
    for (const { mod, use } of allUseFacts.values()) {
        const entries = parseUseTree(use.text);
        const isTop = topUseStartsByMod.get(mod)?.has(use.start);
        for (const entry of entries) {
            mod.refs.push({ parts: entry.parts, file: mod.file, line: use.line, text: use.text, kind: 'use' });
            if (isTop) continue;
            const binding = {
                ...entry,
                visibility: 'private',
                line: use.line,
                start: use.start,
                module: mod,
                local: true,
            };
            if (entry.glob) mod.localGlobs.push(binding);
            else {
                const list = mod.localBindings.get(entry.name) ?? [];
                list.push(binding);
                mod.localBindings.set(entry.name, list);
            }
        }
    }
    for (const mod of modules) {
        const paths = (mod.paths ?? [])
            .filter((candidate) => !candidate.testOnly)
            .filter(
                (candidate) =>
                    !(mod.uses ?? []).some((use) => candidate.start >= use.start && candidate.end <= use.end),
            )
            .filter(
                (candidate, index, all) =>
                    !all.some(
                        (other, otherIndex) =>
                            otherIndex !== index &&
                            other.start <= candidate.start &&
                            other.end >= candidate.end &&
                            (other.start < candidate.start || other.end > candidate.end),
                    ),
            );
        for (const item of paths) {
            const parts = pathParts(item.text);
            if (parts.length > 1)
                mod.refs.push({ parts, file: mod.file, line: item.line, text: item.text, kind: 'path' });
        }
        mod.refs.push(...rootedPathReferences(mod.code, mod.file, mod.line));
        if (mod.template)
            mod.refs.push(...rootedPathReferences(mod.template.body, mod.template.file, mod.template.line));
        const unique = new Map();
        for (const ref of mod.refs) {
            const key = ref.file + ':' + ref.line + ':' + ref.parts.join('::');
            if (!unique.has(key)) unique.set(key, ref);
        }
        mod.refs = [...unique.values()];
    }
}

function resolveReferences(modules) {
    for (const mod of modules) {
        for (const ref of mod.refs) {
            ref.resolution =
                ref.kind === 'registry-macro'
                    ? resolveRegistryMacro(mod, ref, modules)
                    : resolvePath(mod.root, mod, ref.parts, { useLocal: ref.kind !== 'use' });
            if (ref.resolution.kind === 'unresolved') ref.unresolved = true;
        }
        mod.referencesPrepared = true;
    }
}

function prepareReferences(modules) {
    const { allUseFacts, topUseStartsByMod } = initializeModuleIndexes(modules);
    hoistExportedMacros(modules);
    for (const mod of modules) markSafeMacroCalls(mod, modules);
    collectLocalAndPathReferences(modules, allUseFacts, topUseStartsByMod);
    resolveReferences(modules);
    return modules;
}

function resolveType(root, mod, value, selfIdentity) {
    let parts = pathParts(value);
    if (parts[0] === 'Self' && selfIdentity) return { kind: 'type', identity: selfIdentity };
    const seen = new Set();
    let currentMod = mod;
    while (parts.length) {
        const result = resolvePath(root, currentMod, parts, { namespace: 'type' });
        if (result.kind !== 'item') return result;
        const declaration = result.declaration;
        if (typeKinds.has(declaration.kind) && declaration.kind !== 'type_item') {
            const identity = moduleId(result.module) + '::' + cleanName(declaration.name);
            return { kind: 'type', identity, module: result.module, declaration };
        }
        if (declaration.kind !== 'type_item' || !declaration.type) return result;
        const identity = moduleId(result.module) + '::' + cleanName(declaration.name);
        if (seen.has(identity)) return unresolved(result.module, declaration.name, 'cyclic type alias');
        seen.add(identity);
        currentMod = result.module;
        parts = pathParts(declaration.type);
        if (parts[0] === 'Self' && selfIdentity) return { kind: 'type', identity: selfIdentity };
    }
    return { kind: 'external' };
}

function referenceModule(resolution) {
    if (resolution.kind === 'module') return resolution.module;
    if (resolution.kind === 'item') return resolution.surfaceModule ?? resolution.module;
    return undefined;
}

function firstChildUnder(mod, ancestor) {
    let current = mod;
    while (current?.parent && current.parent !== ancestor) current = current.parent;
    return current?.parent === ancestor ? current : undefined;
}

function firstChildFor(resolution, ancestor) {
    if (resolution.kind === 'module' || resolution.kind === 'item')
        return firstChildUnder(resolution.surfaceModule, ancestor) ?? firstChildUnder(resolution.module, ancestor);
    return undefined;
}

module.exports = {
    firstChildFor,
    firstChildUnder,
    isDescendant,
    moduleId,
    parseUseTree,
    pathParts,
    prepareReferences,
    referenceModule,
    resolvePath,
    resolveType,
    visibleFrom,
};
