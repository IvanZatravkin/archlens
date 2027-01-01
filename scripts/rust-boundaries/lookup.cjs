'use strict';

const { cleanName, pathParts } = require('./use-tree.cjs');

function moduleId(mod) {
    return mod.file + '::' + mod.qualified.join('::');
}

function isDescendant(mod, ancestor) {
    for (let current = mod; current; current = current.parent) if (current === ancestor) return true;
    return false;
}

function visibilityScope(root, declaring, visibility) {
    if (!visibility || visibility === 'private' || visibility === 'pub(self)') return declaring;
    if (visibility === 'pub' || visibility === 'pub(crate)') return root;
    if (visibility === 'pub(super)') return declaring.parent ?? root;
    const within = /^pub\s*\(\s*in\s+([^)]*)\)$/.exec(visibility)?.[1];
    if (within) {
        const result = resolvePath(root, declaring, pathParts(within), { source: declaring, visibility: false });
        return result.kind === 'module' ? result.module : undefined;
    }
    return undefined;
}

function visibleFrom(root, declaring, visibility, source) {
    if (!source || visibility === 'pub') return true;
    if (source.root !== root) return false;
    const scope = visibilityScope(root, declaring, visibility);
    return Boolean(scope && isDescendant(source, scope));
}

function unresolved(at, segment, reason, trace = []) {
    return { kind: 'unresolved', at, segment, reason, trace };
}

function declarationNamespace(kind) {
    if (kind === 'function_item' || kind === 'const_item' || kind === 'static_item') return 'value';
    if (kind === 'macro_definition') return 'macro';
    return 'type';
}

function hasCfgAttribute(declaration) {
    return (declaration.attributes ?? []).some((attr) => /^#\s*\[\s*cfg\s*\(/.test(attr));
}

function directDeclarations(mod, name) {
    return (mod.items.get(name) ?? []).filter((item) => item.kind !== 'use_declaration');
}

function externalMacroFor(mod, parts, modules) {
    const dependency = parts[0];
    if (!mod.root.externalCrates?.has(dependency) || parts.length !== 2) return undefined;
    const crate = dependency.replace(/^archlens_/, '').replaceAll('_', '-');
    const externalRoot = modules.find((candidate) => candidate.root === candidate && candidate.crate === crate);
    if (!externalRoot) return undefined;
    const resolved = resolvePath(externalRoot, externalRoot, [cleanName(parts[1])], {
        namespace: 'macro',
        source: externalRoot,
    });
    if (resolved.kind === 'unresolved') return /ambiguous/.test(resolved.reason) ? { ambiguous: true } : undefined;
    if (resolved.kind !== 'item' || resolved.declaration?.kind !== 'macro_definition') return undefined;
    const declaration = resolved.declaration;
    const exported =
        declaration.macroExport ||
        (declaration.attributes ?? []).some((attr) => /^#\s*\[\s*macro_export\s*\]$/.test(attr)) ||
        resolved.surfaceBinding?.visibility === 'pub';
    return exported ? { module: resolved.module, declaration } : undefined;
}

function lookupDeclarations(root, mod, name, source, state) {
    const raw = directDeclarations(mod, name);
    const declarations = state.namespace
        ? raw.filter((item) => declarationNamespace(item.kind) === state.namespace)
        : raw;
    const byNamespace = new Map();
    for (const declaration of declarations) {
        const namespace = declarationNamespace(declaration.kind);
        const list = byNamespace.get(namespace) ?? [];
        list.push(declaration);
        byNamespace.set(namespace, list);
    }
    const candidateLists = state.expectModule
        ? [...byNamespace].filter(([namespace]) => namespace === 'type').map(([, list]) => list)
        : [...byNamespace.values()];
    let ambiguous = false;
    let hidden = false;
    for (const list of candidateLists) {
        const allCfg = list.length > 1 && list.every(hasCfgAttribute);
        const macroOnly = list.every((item) => item.macroGenerated);
        if (list.length > 1 && !allCfg && !macroOnly) {
            ambiguous = true;
            continue;
        }
        const visible = list.find(
            (declaration) => !state.visibility || visibleFrom(root, mod, declaration.visibility, source),
        );
        if (visible)
            return {
                found: {
                    kind: visible.kind === 'mod_item' && visible.macroGenerated ? 'module' : 'item',
                    module: mod,
                    declaration: visible,
                    macroGenerated: visible.macroGenerated,
                    trace: [{ kind: 'item', module: mod, declaration: visible }],
                },
            };
        hidden = true;
    }
    return { hidden, ambiguous };
}

function lookupBinding(root, mod, name, source, state, child) {
    const bindings = mod.bindings.get(name) ?? [];
    if (bindings.length > 1 && !bindings.every((binding) => binding.macroGenerated))
        return unresolved(mod, name, 'ambiguous import binding');
    if (!bindings.length) return undefined;
    const binding = bindings[0];
    if (state.visibility && !visibleFrom(root, mod, binding.visibility, source)) {
        if (child) return unresolved(mod, name, 'module is not visible from this path');
        return unresolved(mod, name, 'import binding is not visible from this path');
    }
    const id = moduleId(mod) + '::' + name;
    if (state.aliases.has(id)) return unresolved(mod, name, 'cyclic import binding');
    state.aliases.add(id);
    const target = resolvePath(root, mod, binding.parts, {
        source: mod,
        visibility: state.visibility,
        aliases: state.aliases,
        expectModule: state.expectModule,
        namespace: state.namespace,
        allowMacroItems: state.allowMacroItems,
    });
    state.aliases.delete(id);
    if (target.kind === 'unresolved') return target;
    if (target.kind === 'external')
        return {
            ...target,
            namedExternal: true,
            surfaceModule: mod,
            surfaceBinding: binding,
            trace: [{ kind: 'binding', module: mod, binding, target }, ...(target.trace ?? [])],
        };
    if (child && target.kind === 'module' && target.module === child)
        return unresolved(mod, name, 'module is not visible from this path');
    return {
        ...target,
        surfaceModule: mod,
        surfaceBinding: binding,
        trace: [{ kind: 'binding', module: mod, binding, target }, ...(target.trace ?? [])],
    };
}

function lookupGlobMatches(root, mod, name, source, state) {
    const matches = [];
    for (const binding of mod.globs) {
        const id = moduleId(mod) + '::glob::' + binding.line + '::' + binding.parts.join('::');
        if (state.aliases.has(id)) continue;
        state.aliases.add(id);
        const target = resolvePath(root, mod, binding.parts, {
            source: mod,
            visibility: state.visibility,
            aliases: state.aliases,
            expectModule: true,
        });
        if (target.kind !== 'module') {
            state.aliases.delete(id);
            continue;
        }
        const found = lookup(root, target.module, name, source, state);
        state.aliases.delete(id);
        if (found && found.kind !== 'unresolved' && (found.kind !== 'external' || found.namedExternal)) {
            matches.push({
                ...found,
                trace: [{ kind: 'glob', module: mod, binding, target: target.module }, ...(found.trace ?? [])],
            });
        } else if (found?.kind === 'unresolved' && found.segment === name) {
            const hidden = target.module.children.get(name);
            if (hidden)
                return unresolved(
                    mod,
                    name,
                    'glob path reaches a child module that is not visible to the importing sibling',
                    [{ kind: 'glob', module: mod, binding, target: target.module }],
                );
        }
    }
    if (matches.length > 1) return unresolved(mod, name, 'ambiguous glob imports');
    return matches[0];
}

function lookup(root, mod, name, source, state) {
    const child = mod.children.get(name);
    if (child && (!state.visibility || visibleFrom(root, mod, child.mountVisibility, source)))
        return { kind: 'module', module: child, trace: [{ kind: 'module', parent: mod, module: child, name }] };
    if (child && state.expectModule) return unresolved(mod, name, 'module is not visible from this path');

    const declarations = lookupDeclarations(root, mod, name, source, state);
    if (declarations.found) return declarations.found;
    if (declarations.ambiguous && !declarations.hidden) return unresolved(mod, name, 'ambiguous declaration');
    const hasBinding = (mod.bindings.get(name)?.length ?? 0) > 0;
    if (declarations.hidden && !child && !hasBinding)
        return unresolved(mod, name, 'item is not visible from this path');
    if (declarations.ambiguous) return unresolved(mod, name, 'ambiguous declaration');

    const binding = lookupBinding(root, mod, name, source, state, child);
    if (binding) return binding;
    if (child && state.visibility && !visibleFrom(root, mod, child.mountVisibility, source))
        return unresolved(mod, name, 'module is not visible from this path');

    const glob = lookupGlobMatches(root, mod, name, source, state);
    if (glob) return glob;
    if (state.allowMacroItems && mod.safeMacroCalls?.length) {
        root.macroGeneratedNames ??= new Set();
        root.macroGeneratedNames.add(moduleId(mod) + '::' + name);
        return {
            kind: 'item',
            module: mod,
            declaration: { kind: 'macro_generated_item', name, visibility: 'pub', macroGenerated: true },
            macroGenerated: true,
            trace: [{ kind: 'macro-generated-item', module: mod, name }],
        };
    }
    return undefined;
}

function lookupLocal(root, mod, name, source, state) {
    const bindings = mod.localBindings?.get(name) ?? [];
    let firstMatch;
    for (const binding of bindings) {
        const id = moduleId(mod) + '::local::' + binding.line + '::' + name;
        if (state.aliases.has(id)) continue;
        state.aliases.add(id);
        const target = resolvePath(root, mod, binding.parts, {
            source,
            visibility: state.visibility,
            aliases: state.aliases,
            expectModule: state.expectModule,
            namespace: state.namespace,
            allowMacroItems: state.allowMacroItems,
        });
        state.aliases.delete(id);
        if (target.kind === 'unresolved') return target;
        if (target.kind !== 'external' && !firstMatch) {
            firstMatch = {
                ...target,
                surfaceModule: mod,
                surfaceBinding: binding,
                trace: [{ kind: 'binding', module: mod, binding, target }, ...(target.trace ?? [])],
            };
        }
    }
    if (firstMatch) return firstMatch;
    for (const binding of mod.localGlobs ?? []) {
        const id = moduleId(mod) + '::local-glob::' + (binding.start ?? binding.line) + '::' + binding.parts.join('::');
        if (state.aliases.has(id)) continue;
        state.aliases.add(id);
        const target = resolvePath(root, mod, binding.parts, {
            source,
            visibility: state.visibility,
            aliases: state.aliases,
            expectModule: true,
        });
        if (target.kind !== 'module') {
            state.aliases.delete(id);
            continue;
        }
        const found = lookup(root, target.module, name, source, state);
        state.aliases.delete(id);
        if (found?.kind === 'unresolved' && found.segment === name) {
            const hidden = target.module.children.get(name);
            if (hidden)
                return unresolved(
                    mod,
                    name,
                    'glob path reaches a child module that is not visible to the importing sibling',
                    [{ kind: 'glob', module: mod, binding, target: target.module }],
                );
        }
        if (found && found.kind !== 'unresolved' && found.kind !== 'external')
            return {
                ...found,
                trace: [{ kind: 'glob', module: mod, binding, target: target.module }, ...(found.trace ?? [])],
            };
    }
    return undefined;
}

function resolvePath(root, start, parts, options = {}) {
    if (!parts?.length) return { kind: 'external' };
    const state = {
        visibility: options.visibility !== false,
        aliases: options.aliases ?? new Set(),
        namespace: options.namespace,
        allowMacroItems: Boolean(options.allowMacroItems),
        expectModule: Boolean(options.expectModule || parts.length > 1),
    };
    const source = options.source ?? start;
    let current = start;
    let index = 0;
    let trace = [];
    let surfaceModule;
    const first = parts[0];
    if (!['crate', 'self', 'super'].includes(first) && root.externalCrates?.has(first)) return { kind: 'external' };
    if (first === 'crate') {
        current = root;
        index = 1;
        state.allowMacroItems = true;
    } else if (first === 'self') {
        index = 1;
        state.allowMacroItems = true;
    } else if (first === 'super') {
        while (parts[index] === 'super') {
            current = current.parent;
            index++;
        }
        if (!current) return unresolved(start, 'super', 'path walks above the crate root');
        state.allowMacroItems = true;
    } else {
        const firstState = {
            ...state,
            allowMacroItems: true,
            expectModule: parts.length > 1 || Boolean(options.expectModule),
        };
        let found;
        if (options.useLocal) {
            const localFound = lookupLocal(root, start, first, source, firstState);
            if (localFound?.kind === 'unresolved') return localFound;
            if (localFound) found = localFound;
        }
        if (!found) found = lookup(root, start, first, source, firstState);
        if (!found && root !== start)
            found = lookup(root, root, first, source, { ...firstState, allowMacroItems: false });
        if (!found) return { kind: 'external' };
        if (found.kind === 'external' || found.kind === 'unresolved') return found;
        trace = found.trace ?? [];
        index = 1;
        if (found.kind === 'item') return { ...found, trace, surfaceModule: found.surfaceModule ?? found.module };
        if (found.macroGenerated && !found.module?.children) return { ...found, trace };
        surfaceModule = found.surfaceModule;
        current = found.module;
    }

    while (index < parts.length) {
        const name = parts[index++];
        if (name === 'self') continue;
        if (name === 'super') {
            current = current.parent;
            if (!current) return unresolved(start, name, 'path walks above the crate root', trace);
            continue;
        }
        const stepState = {
            ...state,
            allowMacroItems: true,
            expectModule: index < parts.length || Boolean(options.expectModule),
        };
        const found = lookup(root, current, name, source, stepState);
        if (!found) return unresolved(current, name, 'local module path has no declaration here', trace);
        if (found.kind === 'external') return found;
        if (found.kind === 'unresolved') return { ...found, trace: [...trace, ...(found.trace ?? [])] };
        trace = [...trace, ...(found.trace ?? [])];
        if (found.kind === 'item') return { ...found, trace, surfaceModule: found.surfaceModule ?? found.module };
        if (found.macroGenerated && !found.module?.children) return { ...found, trace };
        if (found.macroGenerated && found.kind === 'module' && found.declaration?.macroGenerated)
            return { ...found, trace };
        surfaceModule ??= found.surfaceModule;
        current = found.module;
    }
    return { kind: 'module', module: current, ...(surfaceModule ? { surfaceModule } : {}), trace };
}

module.exports = { externalMacroFor, isDescendant, moduleId, resolvePath, unresolved, visibleFrom };
