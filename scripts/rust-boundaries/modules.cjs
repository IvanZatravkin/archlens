'use strict';

const path = require('node:path').posix;
const { blank } = require('./syntax.cjs');
const { cleanName } = require('./use-tree.cjs');
const {
    finishRegistryExpansions,
    generatedFor,
    macroDefinitionFor,
    macroVisibility,
} = require('./registry-macros.cjs');
const { checkRegistryMounts } = require('./scope-paths.cjs');

const forbiddenNames = /^(?:part_?\d+|helpers|utils|misc)$/;

function checkModuleName(file, name, fail) {
    const simple = name?.replace(/^r#/, '');
    if (simple && forbiddenNames.test(simple))
        fail(
            file,
            'use a purpose-specific module name instead of ' +
                simple +
                ' (for example, name its domain or responsibility)',
        );
}

function recordFunctions(state, file, qualified, declarations, testOnly = false) {
    for (const declaration of declarations) {
        const modulePath = [
            ...qualified,
            ...(declaration.kind === 'impl_item'
                ? [
                      declaration.trait
                          ? '<' + (declaration.type ?? '<unresolved-impl>') + ' as ' + declaration.trait + '>'
                          : (declaration.type ?? '<unresolved-impl>'),
                  ]
                : declaration.kind === 'trait_item'
                  ? [declaration.name ?? '<unnamed-trait>']
                  : []),
        ];
        const isTestOnly = testOnly || declaration.testOnly;
        if (declaration.kind === 'function_item' && declaration.name) {
            state.functions.push({
                path: file,
                item: [...qualified, declaration.name].join('::'),
                name: declaration.name,
                lines: declaration.bodyLines,
                attributes: declaration.attributes,
                testOnly: isTestOnly,
            });
        }
        for (const method of declaration.methods ?? []) {
            if (method.name) {
                state.functions.push({
                    path: file,
                    item: [...modulePath, method.name].join('::'),
                    name: method.name,
                    lines: method.bodyLines,
                    attributes: method.attributes,
                    testOnly: isTestOnly || method.testOnly,
                });
            }
            recordFunctions(state, file, modulePath, method.nestedFunctions ?? [], isTestOnly || method.testOnly);
        }
        if (declaration.kind === 'function_item')
            recordFunctions(state, file, qualified, declaration.nestedFunctions ?? [], isTestOnly);
    }
}

function registerMacroDefinitions(state, mod, source, file) {
    for (const macro of source.macros) {
        const body = source.code.slice(macro.start, macro.end);
        const name = cleanName(macro.name);
        const declarations = mod.declarations.filter(
            (item) =>
                item.kind === 'macro_definition' &&
                cleanName(item.name) === name &&
                item.start === macro.start &&
                item.end === macro.end,
        );
        if (declarations.length === 1) {
            const declaration = declarations[0];
            const definition = {
                file,
                body,
                line: declaration.line,
                name,
                module: mod,
                identity: file + ':' + declaration.start + ':' + declaration.end,
                start: declaration.start,
                end: declaration.end,
                visibility: declaration.visibility,
                attributes: declaration.attributes,
                macroExport: declaration.attributes.some((attribute) => /^#\s*\[\s*macro_export\s*\]$/.test(attribute)),
                declaration,
            };
            const direct = mod.macroDefinitionMap.get(name) ?? [];
            direct.push(definition);
            mod.macroDefinitionMap.set(name, direct);
            const definitions = state.macroDefinitions.get(name) ?? [];
            definitions.push(definition);
            state.macroDefinitions.set(name, definitions);
        }
    }
}

function registerSourceMacros(state, mod, source, file) {
    mod.invokedMacros = [];
    for (const macro of source.macros) {
        const body = source.code.slice(macro.start, macro.end);
        const line = source.code.slice(0, macro.start).split('\n').length;
        if (/\bmod\s+\$/.test(body)) {
            state.macros.set(macro.name, { file, body, line });
            mod.code = mod.code.slice(0, macro.start) + blank(body) + mod.code.slice(macro.end);
            continue;
        }
        const remaining = mod.code.slice(0, macro.start) + mod.code.slice(macro.end);
        if (new RegExp('\\b' + macro.name + '!\\s*[({\\[]').test(remaining))
            mod.invokedMacros.push({ name: macro.name, body });
    }
}

function mountDeclaration(parent, name, mount) {
    const matches = (parent?.declarations ?? []).filter(
        (item) =>
            item.kind === 'mod_item' &&
            cleanName(item.name) === cleanName(name) &&
            (mount?.line === undefined || item.line === mount.line),
    );
    return matches.length === 1 ? matches[0] : undefined;
}

function moduleRecord(state, file, name, parent, scope, source, mount) {
    const declaration = mountDeclaration(parent, name, mount);
    const mod = {
        file,
        crate: state.crate,
        name,
        parent,
        root: parent?.root,
        top: parent?.top ?? name,
        qualified: [...(parent?.qualified ?? []), ...(name ? [name] : [])],
        mountVisibility: mount?.visibility ?? 'private',
        mountLine: mount?.line,
        mountAttributes: declaration?.attributes ?? [],
        children: new Map(),
        code: scope.code,
        line: scope.line,
        scopeStart: scope.start ?? 0,
        scopeEnd: scope.end ?? scope.code.length,
        visibility: scope.visibility ?? 'private',
        declarations: scope.declarations ?? [],
        uses: scope.uses ?? [],
        paths: scope.paths ?? [],
        itemMacroCalls: scope.itemMacroCalls ?? [],
        macroDefinitionMap: new Map(),
        macroBodies: new Map(source.macros.map((macro) => [macro.name, source.code.slice(macro.start, macro.end)])),
    };
    if (!parent) mod.root = mod;
    parent?.children.set(name, mod);
    state.result.push(mod);
    return mod;
}

function generatedVisibility(state, mod) {
    if (!mod.generated) return 'private';
    const definition = macroDefinitionFor(state, mod, mod.generated.macro);
    return macroVisibility(definition?.body);
}

function generatedMounts(state, mod) {
    const visibility = generatedVisibility(state, mod);
    return (mod.generated?.children ?? []).map((child) => ({
        ...child,
        visibility: child.generated ? visibility : child.visibility,
        generatedMount: Boolean(child.generated),
    }));
}

function visitChildren(state, mod, file, dir, scope, inline) {
    const children = [...scope.children];
    children.push(...generatedMounts(state, mod));
    for (const child of children) {
        checkModuleName(file, child.name, state.fail);
        if (child.path)
            state.fail(file, 'avoid #[path = ...] module bypasses; place the module under its parent directory');
        const base = path.join(dir, child.name);
        if (child.body) {
            visitModule(
                state,
                file,
                child.name,
                mod,
                child.path ? path.join(dir, child.path) : base,
                child.body,
                child,
            );
            continue;
        }
        const single = base + '.rs';
        const nested = base + '/mod.rs';
        if (!child.path && state.files.has(single) && state.files.has(nested)) {
            state.fail(file, 'choose one unambiguous mount for mod ' + child.name + ': ' + single + ' or ' + nested);
            continue;
        }
        if (child.generated && mod.generated?.registry === 'sections' && child.generatedFile === undefined) {
            state.fail(file, 'cannot mount mod ' + child.name + ', register its crate-specific section file');
            continue;
        }
        const target =
            child.generatedFile ??
            (child.path
                ? path.join(inline ? dir : path.dirname(file), child.path)
                : state.files.has(single)
                  ? single
                  : nested);
        if (typeof state.files.get(target) !== 'string') {
            state.fail(file, 'cannot mount mod ' + child.name + ', supply ' + target + ' or correct the declaration');
            continue;
        }
        const targetDir = child.generatedDir
            ? path.join(child.generatedDir, child.name)
            : child.path
              ? path.dirname(target)
              : base;
        visitModule(state, target, child.name, mod, targetDir, undefined, child);
    }
}

function visitModule(state, file, name, parent, dir, inline, mount) {
    if (!inline && state.active.has(file)) {
        state.fail(file, 'recursive module mount, remove the repeated #[path]');
        return undefined;
    }
    const source = state.read(file);
    const scope = inline ?? source.scope;
    const mod = moduleRecord(state, file, name, parent, scope, source, mount);
    registerMacroDefinitions(state, mod, source, file);
    if (!inline) {
        state.productionFiles.add(file);
        state.active.add(file);
        registerSourceMacros(state, mod, source, file);
    }
    recordFunctions(state, file, mod.qualified, mod.declarations);
    Object.assign(mod, generatedFor(state, mod));
    visitChildren(state, mod, file, dir, scope, Boolean(inline));
    for (const child of scope.testOnlyChildren ?? []) includeTestOnly(state, file, dir, child, Boolean(inline), mod);
    if (!inline) state.active.delete(file);
    return mod;
}

function includeTestOnly(state, parentFile, dir, child, inline, parent) {
    if (child.path)
        state.fail(parentFile, 'avoid #[path = ...] module bypasses; place the module under its parent directory');
    const base = path.join(dir, child.name);
    const qualified = [...(parent?.qualified ?? []), child.name];
    if (child.body) {
        includeTestScope(state, parentFile, child.path ? path.join(dir, child.path) : base, child.body, qualified);
        return;
    }
    const single = base + '.rs';
    const nested = base + '/mod.rs';
    const target = child.path
        ? path.join(inline ? dir : path.dirname(parentFile), child.path)
        : state.files.has(single)
          ? single
          : nested;
    if (typeof state.files.get(target) === 'string')
        includeTestScope(state, target, child.path ? path.dirname(target) : base, undefined, qualified);
}

function includeTestScope(state, file, dir, inline, qualified) {
    if (!inline) state.testOnlyFiles.add(file);
    const scope = inline ?? state.read(file).scope;
    state.testOnlyScopes.push({
        file,
        qualified,
        scopeStart: scope.start ?? 0,
        scopeEnd: scope.end ?? scope.code.length,
    });
    recordFunctions(state, file, qualified, scope.declarations ?? [], true);
    for (const child of [...scope.children, ...(scope.testOnlyChildren ?? [])])
        includeTestOnly(state, file, dir, child, Boolean(inline), { qualified });
}

function actualRoots(crate, roots) {
    const defaultRoots = crate === 'cli' ? ['lib.rs', 'main.rs'] : ['lib.rs'];
    return (roots ?? defaultRoots.map((name) => ({ file: crate + '/src/' + name }))).map((root) =>
        typeof root === 'string' ? { file: root } : root,
    );
}

function createState(crate, files, read, lists, fail) {
    return {
        crate,
        files,
        read,
        lists,
        fail,
        result: [],
        macros: new Map(),
        macroDefinitions: new Map(),
        active: new Set(),
        productionFiles: new Set(),
        testOnlyFiles: new Set(),
        testOnlyScopes: [],
        rootModules: [],
        functions: [],
    };
}

function modules(crate, files, read, lists, fail, roots) {
    const state = createState(crate, files, read, lists, fail);
    for (const root of actualRoots(crate, roots)) {
        const file = root.file;
        if (files.has(file)) state.rootModules.push(visitModule(state, file, undefined, undefined, path.dirname(file)));
        else fail(file, 'restore the Cargo target root for the Rust module check');
    }
    finishRegistryExpansions(state);
    checkRegistryMounts(state);
    Object.assign(state.result, {
        productionFiles: state.productionFiles,
        testOnlyFiles: state.testOnlyFiles,
        testOnlyScopes: state.testOnlyScopes,
        rootModules: state.rootModules,
        functions: state.functions,
        macroDefinitions: state.macroDefinitions,
    });
    return state.result;
}

module.exports = { modules };
