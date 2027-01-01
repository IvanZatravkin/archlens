import { toCodeTagRow } from './tags.mjs';
import { isModuleIndexFile, pushSet, sortList } from './remove-feature-graph.mjs';

// @topic code-tag-registry
export function indexFeatureTags(tagItems, featureId, declsByFile, exportIndex, exportJoinKeys) {
    const fileFeatures = new Map();
    const allFeatures = new Map();
    const taggedDeclIds = new Set();
    const featureDeclIds = new Set();
    const featureFileLevel = new Set();
    const featureTagCounts = new Map();
    const featureFileLang = new Map();
    const featureDecls = [];
    const taggedFileSet = new Set();
    const unattached = [];

    for (const item of tagItems) {
        const row = toCodeTagRow(item);
        if (row.dimension !== 'feature' || typeof item.attrs?.value !== 'string' || !row.file) continue;
        const { file, value, targetKind, tagLine } = row;
        if (targetKind === 'unattached') {
            if (value === featureId) unattached.push({ file, tagLine, language: row.language });
            continue;
        }
        const line = row.location?.line ?? 0;
        const language = typeof item.attrs?.language === 'string' ? item.attrs.language : '';
        const symbol = row.symbol ?? item.name ?? '';
        const joinKey = row.joinKey || '';
        const isEntityTarget = targetKind === 'declaration' || targetKind === 'member';

        pushSet(allFeatures, file, value);
        if (targetKind === 'file') {
            pushSet(fileFeatures, file, value);
        } else if (isEntityTarget && joinKey) {
            taggedDeclIds.add(joinKey);
        }
        if (value !== featureId) continue;

        taggedFileSet.add(file);
        featureTagCounts.set(file, (featureTagCounts.get(file) ?? 0) + 1);
        if (language && !featureFileLang.has(file)) featureFileLang.set(file, language);
        if (targetKind === 'file') {
            featureFileLevel.add(file);
        } else if (isEntityTarget) {
            if (joinKey) featureDeclIds.add(joinKey);
            const exported =
                row.exported ?? ((joinKey && exportJoinKeys.has(joinKey)) || exportIndex.has(`${file}\0${symbol}`));
            featureDecls.push({ file, line, tagLine, symbol, language, exported, ...(joinKey ? { joinKey } : {}) });
        }
    }

    const otherFeaturesOf = (file) => sortList([...(allFeatures.get(file) ?? [])].filter((id) => id !== featureId));
    const files = sortList(taggedFileSet).map((file) => {
        const fileLevel = featureFileLevel.has(file);
        return {
            file,
            fileLevel,
            ...(fileLevel && isModuleIndexFile(file) ? { coversOnlyThisFile: true } : {}),
            taggedCount: featureTagCounts.get(file) ?? 0,
            language: featureFileLang.get(file) ?? '',
        };
    });
    const ownedFiles = sortList(
        [...taggedFileSet].filter((file) => {
            if (otherFeaturesOf(file).length) return false;
            if (featureFileLevel.has(file)) return true;
            const decls = declsByFile.get(file) ?? [];
            return decls.length > 0 && decls.every((decl) => decl.id && featureDeclIds.has(decl.id));
        }),
    );
    const ownedSet = new Set(ownedFiles);
    const partiallyTaggedFiles = sortList([...taggedFileSet].filter((file) => !ownedSet.has(file)));
    featureDecls.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.tagLine - b.tagLine);
    unattached.sort((a, b) => a.file.localeCompare(b.file) || a.tagLine - b.tagLine);
    return {
        files,
        declarations: featureDecls,
        unattached,
        ownedFiles,
        partiallyTaggedFiles,
        taggedFileSet,
        fileFeatures,
        allFeatures,
        taggedDeclIds,
        otherFeaturesOf,
    };
}
