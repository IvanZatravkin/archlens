// @feature code-tags-and-map-linking

import path from 'node:path';

const ENTRY_RE = [
    /^(?:main|index)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/,
    /(?:^|\/)src\/(?:index|main)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/,
    /^packages\/[^/]+\/(?:index|main)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/,
    /^(?:lib|main)\.rs$/,
    /(?:^|\/)src\/(?:lib|main)\.rs$/,
    /(?:^|\/)bin\//,
    /(?:^|\/)cli\//,
];
const MODULE_INDEX_RE = /(?:^|\/)(?:mod|lib)\.rs$|(?:^|\/)index\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const UNREAD_LIMIT_KINDS = new Set(['not-collected', 'uncaptured', 'parse-error']);
const DETAIL_FILE_RE = /(?:Uncaptured source file|provider (?:parse-error|not-collected|uncaptured) for)\s+([^\s:(]+)/;

const areaOf = (file) => path.posix.dirname(file) || '.';
const isEntryPoint = (file) => ENTRY_RE.some((re) => re.test(file));
// @topic code-tag-registry
export const isModuleIndexFile = (file) => MODULE_INDEX_RE.test(file);
// @topic code-tag-registry
export const sortList = (values) => [...values].sort();

// @topic code-tag-registry
export function pushSet(map, key, value) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
}

// @topic code-tag-registry
export function buildImportGraph(linkItems) {
    const outgoing = new Map();
    const incoming = new Map();
    for (const item of linkItems) {
        const source = item.location?.file;
        const { external, target } = item.attrs ?? {};
        if (
            typeof source !== 'string' ||
            !source ||
            external === true ||
            typeof target !== 'string' ||
            !target ||
            target === source
        ) {
            continue;
        }
        pushSet(outgoing, source, target);
        pushSet(incoming, target, source);
    }
    return { outgoing, incoming };
}

// @topic code-tag-registry
export function indexCode(declItems, exportItems) {
    const exportIndex = new Set();
    const exportJoinKeys = new Set();
    for (const item of exportItems) {
        const file = item.location?.file;
        const name = item.attrs?.symbol ?? item.attrs?.name ?? item.name;
        const joinKey = item.attrs?.joinKey;
        if (typeof joinKey === 'string' && joinKey) exportJoinKeys.add(joinKey);
        if (typeof file === 'string' && typeof name === 'string' && name) exportIndex.add(`${file}\0${name}`);
    }
    const declsByFile = new Map();
    for (const item of declItems) {
        const file = item.location?.file;
        if (typeof file !== 'string' || !file) continue;
        const id = typeof item.id === 'string' ? item.id : '';
        const symbol = String(item.name ?? item.attrs?.name ?? item.attrs?.qualifiedName ?? '');
        const rawExported = item.attrs?.exported ?? item.exported;
        const exported =
            typeof rawExported === 'boolean'
                ? rawExported
                : (id && exportJoinKeys.has(id)) || exportIndex.has(`${file}\0${symbol}`);
        if (!declsByFile.has(file)) declsByFile.set(file, []);
        declsByFile.get(file).push({ id, file, line: item.location?.line ?? 0, symbol, exported });
    }
    return { exportIndex, exportJoinKeys, declsByFile };
}

// @topic code-tag-registry
export function computeOnlyObservedUsers(ownedSet, partialSet, allKnownFiles, outgoing, incoming, otherFeaturesOf) {
    const reachableFromOwned = new Set();
    const reachQueue = [...ownedSet];
    for (let i = 0; i < reachQueue.length; i += 1) {
        for (const target of outgoing.get(reachQueue[i]) ?? []) {
            if (ownedSet.has(target) || reachableFromOwned.has(target)) continue;
            reachableFromOwned.add(target);
            reachQueue.push(target);
        }
    }

    // Seed contamination from everything outside ownedFiles (including partially tagged files,
    // other-feature files, and entry points), then propagate forward without crossing ownedFiles.
    const contaminated = new Set();
    for (const file of allKnownFiles) {
        if (ownedSet.has(file)) continue;
        if (
            !reachableFromOwned.has(file) ||
            partialSet.has(file) ||
            otherFeaturesOf(file).length > 0 ||
            isEntryPoint(file)
        ) {
            contaminated.add(file);
        }
    }
    const contamQueue = [...contaminated];
    for (let i = 0; i < contamQueue.length; i += 1) {
        for (const target of outgoing.get(contamQueue[i]) ?? []) {
            if (ownedSet.has(target) || contaminated.has(target)) continue;
            contaminated.add(target);
            contamQueue.push(target);
        }
    }

    const exclusiveSet = new Set();
    const excludedEntryPoints = [];
    for (const file of sortList(reachableFromOwned)) {
        if (!contaminated.has(file)) {
            exclusiveSet.add(file);
        } else if (isEntryPoint(file)) {
            excludedEntryPoints.push({
                file,
                importedBy: sortList(incoming.get(file) ?? []),
                reason: 'entry point excluded from onlyObservedUsers',
            });
        }
    }
    const onlyObservedUsers = sortList(exclusiveSet).map((file) => ({
        file,
        importedBy: sortList(incoming.get(file) ?? []),
        note: 'only observed users',
    }));
    return { exclusiveSet, onlyObservedUsers, excludedEntryPoints };
}

// @topic code-tag-registry
export function computeSharedWithOthers(ownedSet, exclusiveSet, taggedFileSet, outgoing, incoming, otherFeaturesOf) {
    const featureUsers = new Set([...ownedSet, ...exclusiveSet, ...taggedFileSet]);
    const deps = new Map();
    for (const source of featureUsers) {
        for (const target of outgoing.get(source) ?? []) {
            if (ownedSet.has(target) || exclusiveSet.has(target)) continue;
            const otherFeatures = otherFeaturesOf(target);
            const usedByOthers = sortList([...(incoming.get(target) ?? [])].filter((imp) => !featureUsers.has(imp)));
            if (!usedByOthers.length && !otherFeatures.length) continue;
            if (!deps.has(target))
                deps.set(target, { file: target, usedByFeature: new Set(), usedByOthers, otherFeatures });
            deps.get(target).usedByFeature.add(source);
        }
    }
    const dependencies = [...deps.values()]
        .map((d) => ({
            file: d.file,
            usedByFeature: sortList(d.usedByFeature),
            usedByOthers: d.usedByOthers,
            otherFeatures: d.otherFeatures,
        }))
        .sort((a, b) => a.file.localeCompare(b.file));
    const callersMap = new Map();
    for (const target of taggedFileSet) {
        for (const caller of incoming.get(target) ?? []) {
            if (ownedSet.has(caller) || exclusiveSet.has(caller)) continue;
            if (taggedFileSet.has(caller) && !otherFeaturesOf(caller).length) continue;
            pushSet(callersMap, caller, target);
        }
    }
    const externalCallers = [...callersMap.entries()]
        .map(([file, set]) => ({ file, importsFeatureFiles: sortList(set) }))
        .sort((a, b) => a.file.localeCompare(b.file));
    return { dependencies, externalCallers };
}

// @topic code-tag-registry
export function computeUncertainPartialDependencies(
    ownedSet,
    exclusiveSet,
    partialSet,
    sharedDependencies,
    excludedEntryPoints,
    outgoing,
    incoming,
    otherFeaturesOf,
) {
    const sharedDepSet = new Set(sharedDependencies.map((d) => d.file));
    const excludedEntrySet = new Set(excludedEntryPoints.map((e) => e.file));
    const allowedImporters = new Set([...partialSet, ...ownedSet, ...exclusiveSet]);
    const candidates = new Set();
    let addedExcluded = false;
    for (const source of partialSet) {
        for (const target of outgoing.get(source) ?? []) {
            if (ownedSet.has(target) || exclusiveSet.has(target) || partialSet.has(target)) continue;
            if (sharedDepSet.has(target) || excludedEntrySet.has(target)) continue;
            if (isEntryPoint(target)) {
                excludedEntrySet.add(target);
                excludedEntryPoints.push({
                    file: target,
                    importedBy: sortList(incoming.get(target) ?? []),
                    reason: 'entry point excluded from uncertainPartialDependencies',
                });
                addedExcluded = true;
                continue;
            }
            if (otherFeaturesOf(target).length > 0) continue;
            candidates.add(target);
        }
    }
    if (addedExcluded) excludedEntryPoints.sort((a, b) => a.file.localeCompare(b.file));
    const result = [];
    for (const file of sortList(candidates)) {
        const importers = sortList(incoming.get(file) ?? []);
        if (!importers.length || !importers.every((imp) => allowedImporters.has(imp))) continue;
        const importedByPartialFiles = importers.filter((imp) => partialSet.has(imp));
        if (!importedByPartialFiles.length) continue;
        result.push({
            file,
            importedByPartialFiles,
            note: 'imported only by partially tagged and/or feature files; verify whether untagged code still uses it',
        });
    }
    return result;
}

// @topic code-tag-registry
export function computeUntaggedInArea(
    taggedFileSet,
    allCodeFiles,
    declsByFile,
    fileFeatures,
    allFeatures,
    taggedDeclIds,
) {
    const areas = sortList(new Set([...taggedFileSet].map(areaOf)));
    const areaSet = new Set(areas);
    const filesInArea = sortList(
        [...new Set([...taggedFileSet, ...allCodeFiles, ...declsByFile.keys()])].filter((f) => areaSet.has(areaOf(f))),
    );
    const files = filesInArea.filter((f) => !(allFeatures.get(f)?.size ?? 0));
    const declarations = [];
    for (const file of filesInArea) {
        if ((fileFeatures.get(file)?.size ?? 0) > 0) continue;
        for (const decl of declsByFile.get(file) ?? []) {
            if (!decl.id || !taggedDeclIds.has(decl.id)) {
                declarations.push({ file: decl.file, line: decl.line, symbol: decl.symbol, exported: decl.exported });
            }
        }
    }
    declarations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.symbol.localeCompare(b.symbol));
    return { areas, files, declarations };
}

// @topic code-tag-registry
export function classifyUnresolvedLinks(linkLimits, taggedFileSet, exclusiveSet, areas) {
    const areaSet = new Set(areas);
    const inFeatureArea = [];
    let otherCount = 0;
    for (const limit of linkLimits) {
        if (
            limit.kind !== 'unresolved-import' &&
            limit.kind !== 'uncaptured' &&
            !/unresolved|dynamic|import/i.test(limit.kind)
        )
            continue;
        const file = limit.location?.file;
        if (
            typeof file === 'string' &&
            (taggedFileSet.has(file) || exclusiveSet.has(file) || areaSet.has(areaOf(file)))
        )
            inFeatureArea.push(limit);
        else otherCount += 1;
    }
    return { inFeatureArea, otherCount };
}

// @topic code-tag-registry
export function computeUntaggedAreaCallers(untaggedFiles, ownedSet, exclusiveSet, incoming) {
    const callersMap = new Map();
    for (const target of untaggedFiles) {
        for (const caller of incoming.get(target) ?? []) {
            if (ownedSet.has(caller) || exclusiveSet.has(caller)) continue;
            pushSet(callersMap, caller, target);
        }
    }
    return [...callersMap.entries()]
        .map(([file, set]) => ({ file, importsUntaggedFiles: sortList(set) }))
        .sort((a, b) => a.file.localeCompare(b.file));
}

// @topic code-tag-registry
export function computeUnreadAreaFiles(areas, limits) {
    const areaSet = new Set(areas);
    const byFile = new Map();
    for (const limit of limits) {
        if (!UNREAD_LIMIT_KINDS.has(limit.kind)) continue;
        const file =
            typeof limit.location?.file === 'string' && limit.location.file
                ? limit.location.file
                : (DETAIL_FILE_RE.exec(limit.detail ?? '')?.[1] ?? '');
        if (!file || !areaSet.has(areaOf(file))) continue;
        pushSet(byFile, file, limit.kind);
    }
    return [...byFile.entries()]
        .map(([file, kinds]) => ({ file, kinds: sortList(kinds) }))
        .sort((a, b) => a.file.localeCompare(b.file));
}
