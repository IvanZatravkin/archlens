'use strict';

const { checkFormatDispatch, checkListDispatch } = require('./registry-list-dispatch.cjs');
const { resolvePath } = require('./lookup.cjs');
const { resolveType } = require('./references.cjs');
const { pathParts } = require('./use-tree.cjs');

function checkDispatch(file, code, lists, fail) {
    for (const name of ['languages', 'commands', 'sections', 'steps'])
        checkListDispatch(file, code, name, lists[name], fail);
    if (lists.formats) checkFormatDispatch(file, code, lists.formats, fail);
    if (file.startsWith('cli/') && /\b(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+cmd_\w+\s*(?:;|\{)/.test(code))
        fail(file, 'remove inline cmd_* modules; keep command implementations in cli/src/commands');
}

function isCliCommandPath(parts) {
    return parts?.[0] === 'archlens_cli' && parts[1] === 'commands' && parts[2] === 'Command';
}

function resolvesToCliCommand(modules, mod, list, typeParts, seen = new Set()) {
    const resolvedType = resolveType(mod.root, mod, typeParts.join('::'));
    if (
        resolvedType.kind === 'type' &&
        resolvedType.module?.file === list.file &&
        resolvedType.declaration?.name === 'Command'
    )
        return true;
    const resolved = resolvePath(mod.root, mod, typeParts, { namespace: 'type', useLocal: true });
    const cliAvailable = mod.crate === 'cli' || mod.root.externalCrates?.has('archlens_cli');
    if (resolved.kind === 'external')
        return (
            cliAvailable &&
            isCliCommandPath(resolved.surfaceBinding?.parts ?? typeParts) &&
            modules.some((candidate) => candidate.file === list.file)
        );
    if (resolved.kind !== 'item' || resolved.declaration?.kind !== 'type_item' || !resolved.declaration.type)
        return false;
    const identity = resolved.module.file + '::' + resolved.declaration.name;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return resolvesToCliCommand(modules, resolved.module, list, pathParts(resolved.declaration.type), seen);
}

function checkResolvedCommandDispatch(modules, list, fail) {
    if (!list?.entries?.length) return;
    const variants = new Set(list.entries.map((entry) => entry.variant));
    for (const mod of modules) {
        if (mod.file === list.file) continue;
        for (const ref of mod.refs ?? []) {
            const parts = ref.parts ?? [];
            if (parts.length < 2 || !variants.has(parts.at(-1))) continue;
            if (!resolvesToCliCommand(modules, mod, list, parts.slice(0, -1))) continue;
            fail(mod.file, ref.line + ': dispatch through commands::find and Command::run via ' + list.file);
        }
    }
}

module.exports = { checkDispatch, checkResolvedCommandDispatch };
