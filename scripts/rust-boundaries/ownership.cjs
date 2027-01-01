'use strict';

const { repoPath } = require('./inventory.cjs');
const { isDescendant, moduleId, prepareReferences, resolvePath, resolveType } = require('./references.cjs');

const typeKinds = new Set(['struct_item', 'enum_item', 'union_item']);
const privateVisibility = new Set(['private', 'pub(self)']);

function familyRoots(modules, entries, fail) {
    const roots = [];
    for (const entry of entries) {
        const matches = modules.filter((mod) => mod.file === entry.file && mod.parent?.file !== entry.file);
        if (!matches.length) {
            fail(
                entry.file,
                'converted module entry is missing; restore its root module so ownership, access and cycle checks can reach every child',
            );
            continue;
        }
        roots.push(...matches.map((mod) => ({ ...entry, root: mod })));
    }
    return roots;
}

function checkPrivateMounts(roots, fail) {
    for (const entry of roots) {
        const declared = new Set(entry.publicChildren ?? []);
        for (const name of declared) {
            const child = entry.root.children.get(name);
            if (!child)
                fail(
                    entry.root.file,
                    'converted entry must retain its named public child ' + name + '; keep the API at the entry module',
                );
            else if (child.mountVisibility !== 'pub')
                fail(
                    entry.root.file,
                    (child.mountLine ?? entry.root.line) +
                        ': named public child ' +
                        name +
                        ' must stay explicitly public at the entry module',
                );
        }
        function visit(parent) {
            for (const child of parent.children.values()) {
                const allowed = parent === entry.root && declared.has(child.name);
                if (!allowed && !privateVisibility.has(child.mountVisibility))
                    fail(
                        parent.file,
                        (child.mountLine ?? parent.line) +
                            ': converted child ' +
                            child.qualified.join('::') +
                            ' is mounted ' +
                            child.mountVisibility +
                            '; keep production children private and expose named entry items',
                    );
                visit(child);
            }
        }
        visit(entry.root);
    }
}

function checkImplOwnership(modules, roots, fail) {
    const inFamilies = new Set();
    for (const entry of roots) for (const mod of modules) if (isDescendant(mod, entry.root)) inFamilies.add(mod);
    const owners = new Map();
    for (const mod of inFamilies) {
        for (const declaration of mod.declarations) {
            if (declaration.testOnly || declaration.kind !== 'impl_item' || declaration.trait) continue;
            const resolved = resolveType(mod.root, mod, declaration.type);
            if (resolved.kind === 'unresolved') {
                fail(
                    mod.file,
                    declaration.line +
                        ': cannot resolve local inherent impl target ' +
                        declaration.type +
                        ' (' +
                        resolved.reason +
                        '); use its complete declaration path',
                );
                continue;
            }
            if (resolved.kind !== 'type') continue;
            const impl = { mod, declaration, owner: resolved.identity };
            const list = owners.get(resolved.identity) ?? [];
            list.push(impl);
            owners.set(resolved.identity, list);
        }
    }
    for (const [owner, impls] of owners) {
        const byFile = new Map();
        for (const impl of impls) {
            const list = byFile.get(impl.mod.file) ?? [];
            list.push(impl);
            byFile.set(impl.mod.file, list);
        }
        if (byFile.size > 1) {
            const locations = [...byFile].map(
                ([file, items]) => file + ':' + items.map((item) => item.declaration.line).join(','),
            );
            const first = impls[0];
            fail(
                first.mod.file,
                first.declaration.line +
                    ': inherent impl owner ' +
                    owner +
                    ' is split across ' +
                    locations.join(', ') +
                    '; keep every inherent impl for this state owner in one file',
            );
        }
    }
    return owners;
}

function readPinnedOwners(inventory, fail) {
    if (!Array.isArray(inventory.privateStateOwners)) {
        fail(
            'scripts/rust-boundaries/inventory.json',
            'privateStateOwners must pin qualified state types to their owner files',
        );
        return [];
    }
    const seen = new Set();
    const owners = [];
    for (const entry of inventory.privateStateOwners) {
        const key = entry?.path + '::' + entry?.item;
        if (
            !/^crates\/archlens-[a-z0-9-]+\/src\/(?:[a-zA-Z0-9_./-]+)\.rs$/.test(entry?.path ?? '') ||
            typeof entry?.item !== 'string' ||
            !/^[a-zA-Z_][\w]*(?:::[a-zA-Z_][\w]*)+$/.test(entry.item)
        ) {
            fail(
                'scripts/rust-boundaries/inventory.json',
                'each privateStateOwners row needs a repository source path and qualified type',
            );
            continue;
        }
        if (seen.has(key)) fail(entry.path, 'remove duplicate pinned state owner ' + entry.item);
        seen.add(key);
        owners.push(entry);
    }
    return owners;
}

function ownerDeclarations(modules, inventory, fail) {
    const declarations = [];
    for (const owner of readPinnedOwners(inventory, fail)) {
        const modulePath = owner.item.split('::').slice(0, -1).join('::');
        const name = owner.item.split('::').at(-1);
        const matches = modules.flatMap((mod) =>
            repoPath(mod.file) === owner.path && mod.qualified.join('::') === modulePath
                ? mod.declarations
                      .filter(
                          (declaration) =>
                              !declaration.testOnly && declaration.name === name && typeKinds.has(declaration.kind),
                      )
                      .map((declaration) => ({ mod, declaration }))
                : [],
        );
        if (matches.length !== 1) {
            fail(owner.path, 'pinned state owner ' + owner.item + ' must be declared exactly once in its leaf file');
            continue;
        }
        const found = matches[0];
        if (found.mod.children.size)
            fail(owner.path, owner.item + ' must be declared in a leaf module; move child responsibilities below it');
        if (!found.declaration.fields.length)
            fail(owner.path, owner.item + ' must retain its state fields in the pinned leaf module');
        for (const field of found.declaration.fields) {
            if (!privateVisibility.has(field.visibility))
                fail(
                    owner.path,
                    field.line +
                        ': ' +
                        owner.item +
                        ' field ' +
                        field.name +
                        ' is ' +
                        field.visibility +
                        '; keep state private and expose operations or immutable output records',
                );
        }
        declarations.push({ ...found, owner: moduleId(found.mod) + '::' + name, name: owner.item });
    }
    return declarations;
}

function mutableType(value) {
    const match = /^\s*&\s*(?:'[A-Za-z_]\w*\s*)?mut\s+([\s\S]*)$/.exec(value ?? '');
    return match?.[1]?.trim();
}

function splitTypeArgs(text) {
    const args = [];
    let current = '';
    let angle = 0;
    let paren = 0;
    let bracket = 0;
    for (const ch of text) {
        if (ch === '<') angle++;
        else if (ch === '>' && angle > 0) angle--;
        else if (ch === '(') paren++;
        else if (ch === ')' && paren > 0) paren--;
        else if (ch === '[') bracket++;
        else if (ch === ']' && bracket > 0) bracket--;
        if (ch === ',' && angle === 0 && paren === 0 && bracket === 0) {
            if (current.trim()) args.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    if (current.trim()) args.push(current.trim());
    return args;
}

function mutableReturnTargets(mod, value, selfOwner, seen = new Set()) {
    const trimmed = (value ?? '').trim();
    if (!trimmed) return [];
    const direct = mutableType(trimmed);
    if (direct) return [direct];
    if (/^&\s*(?:'[A-Za-z_]\w*\s*)?(?!mut\b)/.test(trimmed)) return [];
    if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
        return splitTypeArgs(trimmed.slice(1, -1)).flatMap((part) => mutableReturnTargets(mod, part, selfOwner, seen));
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        const inner = trimmed.slice(1, -1).split(';')[0];
        return mutableReturnTargets(mod, inner, selfOwner, seen);
    }
    const genericMatch = /^([A-Za-z_][\w:]*)\s*<([\s\S]*)>$/.exec(trimmed);
    if (genericMatch) {
        const head = genericMatch[1];
        if (/\b(?:Fn|FnMut|FnOnce)$/.test(head)) return [];
        const fromArgs = splitTypeArgs(genericMatch[2]).flatMap((part) =>
            mutableReturnTargets(mod, part, selfOwner, seen),
        );
        if (fromArgs.length) return fromArgs;
    }
    if (/^[A-Za-z_][\w:]*(?:\s*<[\s\S]*>)?$/.test(trimmed)) {
        const resolved = resolvePath(mod.root, mod, trimmed.replace(/<[\s\S]*>$/, '').split('::'), {
            namespace: 'type',
        });
        if (resolved?.kind === 'item' && resolved.declaration?.kind === 'type_item' && resolved.declaration.type) {
            const aliasKey = moduleId(resolved.module) + '::' + resolved.declaration.name;
            if (!seen.has(aliasKey)) {
                seen.add(aliasKey);
                return mutableReturnTargets(resolved.module, resolved.declaration.type, selfOwner, seen);
            }
        }
    }
    return [];
}

function checkMutableAccessorsAndParameters(modules, owners, fail, inspect) {
    const ownerIds = new Set(owners.map((owner) => owner.owner));
    const ownerNames = new Map(owners.map((owner) => [owner.owner, owner.name]));
    const ownerFiles = new Map(owners.map((owner) => [owner.owner, owner.mod.file]));
    const functions = [];
    for (const mod of modules) {
        for (const declaration of mod.declarations) {
            if (declaration.testOnly) continue;
            if (declaration.kind === 'function_item') functions.push({ mod, declaration, owner: undefined });
            if (declaration.kind === 'impl_item') {
                const resolved = resolveType(mod.root, mod, declaration.type);
                const owner = resolved?.kind === 'type' ? resolved.identity : undefined;
                for (const method of declaration.methods ?? []) {
                    if (!method.testOnly) functions.push({ mod, declaration: method, owner });
                }
            }
        }
    }
    const externalMutUsers = new Map();
    for (const { mod, declaration, owner: selfOwner } of functions) {
        const takesMutSelf = (declaration.parameterTypes ?? []).some((p) =>
            /^\s*&\s*(?:'[A-Za-z_]\w*\s*)?mut\s+self\b/.test(p),
        );
        const takesSelf = (declaration.parameterTypes ?? []).some((p) =>
            /^\s*(?:&\s*(?:'[A-Za-z_]\w*\s*)?(?:mut\s+)?)?self\b/.test(p),
        );
        const targets = mutableReturnTargets(mod, declaration.returnType, selfOwner);
        if (targets.length) {
            let returnOwner;
            const isMutSelfChain =
                selfOwner &&
                ownerIds.has(selfOwner) &&
                takesMutSelf &&
                /^\s*&\s*(?:'[A-Za-z_]\w*\s*)?mut\s+Self\b/.test(declaration.returnType ?? '');
            if (!isMutSelfChain) {
                for (const target of targets) {
                    const resolved = resolveType(mod.root, mod, target, selfOwner);
                    if (resolved.kind === 'type' && ownerIds.has(resolved.identity)) {
                        returnOwner = resolved.identity;
                        break;
                    }
                }
                if (!returnOwner && selfOwner && ownerIds.has(selfOwner) && (takesMutSelf || !takesSelf))
                    returnOwner = selfOwner;
            }
            if (returnOwner && ownerIds.has(returnOwner)) {
                const kind = selfOwner ? 'method' : 'accessor';
                fail(
                    mod.file,
                    declaration.line +
                        ': ' +
                        ownerNames.get(returnOwner) +
                        ' ' +
                        kind +
                        ' ' +
                        declaration.name +
                        ' returns mutable state; return an immutable view or expose a focused operation',
                );
            }
        }

        const byOwner = new Map();
        for (const parameter of declaration.parameterTypes ?? []) {
            const target = mutableType(parameter);
            if (!target) continue;
            let identity;
            if (/^self\b/.test(target) || /^Self\b/.test(target)) identity = selfOwner;
            else {
                const result = resolveType(mod.root, mod, target, selfOwner);
                if (result.kind === 'type') identity = result.identity;
            }
            if (!identity || !ownerIds.has(identity)) continue;
            const list = byOwner.get(identity) ?? [];
            list.push(parameter.trim());
            byOwner.set(identity, list);
        }
        for (const [identity, parameters] of byOwner) {
            if (parameters.length > 1)
                inspect(
                    mod.file +
                        ':' +
                        declaration.line +
                        ': inspect ' +
                        declaration.name +
                        ' with ' +
                        parameters.length +
                        ' mutable parameters for ' +
                        ownerNames.get(identity) +
                        '; prefer one operation on the state owner',
                );
            if (mod.file !== ownerFiles.get(identity)) {
                const users = externalMutUsers.get(identity) ?? [];
                users.push(mod.file + ':' + declaration.line + ' ' + declaration.name);
                externalMutUsers.set(identity, users);
            }
        }
    }
    for (const [identity, users] of externalMutUsers) {
        if (users.length > 1)
            inspect(
                ownerFiles.get(identity) +
                    ': inspect ' +
                    users.length +
                    ' external functions taking &mut ' +
                    ownerNames.get(identity) +
                    ' (' +
                    users.join(', ') +
                    '); prefer operations on the state owner',
            );
    }
}

function checkOwnership(modules, entries, inventory, fail, inspect = () => {}) {
    prepareReferences(modules);
    const roots = familyRoots(modules, entries, fail);
    checkPrivateMounts(roots, fail);
    checkImplOwnership(modules, roots, fail);
    const owners = ownerDeclarations(modules, inventory, fail);
    checkMutableAccessorsAndParameters(modules, owners, fail, inspect);
    return roots;
}

module.exports = { checkOwnership, checkPrivateMounts, checkImplOwnership, readPinnedOwners };
