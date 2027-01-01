// @feature code-tags-and-map-linking

import { query } from './builder.mjs';
import { run } from './run.mjs';
import { CODE_FILE_GLOBS, loadTagRegistry, suggestNearestTags, toCodeTagRow } from './tags.mjs';
import {
    buildTagIndex,
    defaultExcludePaths,
    entityKey,
    isBaseSkipped,
    isCallableOrComponent,
    isNonEmptySubset,
    languageForFile,
    readAddedFeatureIds,
    resolveGitCommit,
    valuesForDim,
} from './tag-rules-helpers.mjs';

// WGSL has no member facts: asking for them reports a gap that no repository with a shader could close.
const MEMBER_FILE_GLOBS = CODE_FILE_GLOBS.filter((glob) => glob !== '**/*.wgsl');

const UNCAPTURED_SOURCE_RE = /Uncaptured source file .* \((?!not-selected\))/;

function isIncompleteHeadTagLimit(lim) {
    const detail = typeof lim.detail === 'string' ? lim.detail : '';
    if (UNCAPTURED_SOURCE_RE.test(detail)) return true;
    if (lim.kind === 'uncaptured') return !detail.includes('(not-selected)');
    if (lim.kind !== 'not-collected') return false;
    if (detail.includes('declarations were not collected')) return true;
    if (/provider not-collected:/.test(detail) && !/provider not-collected for /.test(detail)) return true;
    return (
        !lim.location?.file &&
        !lim.targetFile &&
        !detail.includes('has no collected module entity') &&
        !detail.includes('Unattached ') &&
        !detail.includes('Malformed ') &&
        !detail.includes('Ignored reserved ') &&
        !detail.includes('(not-selected)') &&
        !detail.includes('provider not-collected for ') &&
        !detail.includes('provider parse-error for ')
    );
}

function makeUnknownError(registry, tag) {
    const isFeature = tag.dimension === 'feature';
    const suggestions = suggestNearestTags(registry, tag.dimension, tag.value, { limit: 3 });
    const names = suggestions.map((s) => s.id).join(', ');
    const code = isFeature ? 'dangling-feature' : 'unknown-tag';
    const message = isFeature
        ? `Dangling @feature "${tag.value}" at ${tag.file}:${tag.tagLine}; no matching node exists in the project map.${names ? ` Nearest: ${names}.` : ''}`
        : `Unknown @${tag.dimension} "${tag.value}" at ${tag.file}:${tag.tagLine}.${names ? ` Nearest: ${names}.` : ''}`;
    return {
        code,
        file: tag.file,
        line: tag.line,
        tagLine: tag.tagLine,
        dimension: tag.dimension,
        value: tag.value,
        suggestions,
        message,
        ...(tag.symbol !== undefined ? { symbol: tag.symbol } : {}),
    };
}

function reportTagValues(registry, entrySets, headTags, errors, reportedDangling, featuresOnly) {
    for (const tag of headTags) {
        if (featuresOnly && tag.dimension !== 'feature') continue;
        const known = entrySets[tag.dimension];
        if (!known || known.has(tag.value)) continue;
        const key = `${tag.file}\0${tag.tagLine}\0${tag.value}`;
        if (tag.dimension === 'feature') {
            if (reportedDangling.has(key)) continue;
            reportedDangling.add(key);
        }
        errors.push(makeUnknownError(registry, tag));
    }
}

function analyzeBaseGaps(baseAnswers, limits) {
    let allIncomplete = false;
    const files = new Set();
    let sawGap = false;
    for (const answer of baseAnswers) {
        if (answer.unmeasured.length > 0) {
            sawGap = true;
            allIncomplete = true;
        }
        for (const lim of answer.limits) {
            sawGap = true;
            const file = lim.targetFile ?? lim.location?.file;
            if (file) files.add(file);
            else allIncomplete = true;
        }
    }
    if (sawGap) {
        const scope = allIncomplete ? '' : ` for ${files.size} file(s)`;
        limits.push({
            provider: 'code-tags',
            kind: 'incomplete-base',
            detail: `Base declarations/members query is incomplete${scope}; skipped new-export @topic checks.`,
        });
    }
    return { allIncomplete, files };
}

function checkRequiredTags(ctx) {
    const {
        registry,
        entrySets,
        headTags,
        headTagsIncomplete,
        headDecls,
        exportByJoinKey,
        tagIndex,
        baseKeys,
        baseGaps,
        addedFeatureIds,
    } = ctx;
    const { hasDiff, ignoreMapTypes, excludePaths, errors, reportedDangling, stats, sourceCtx } = ctx;
    reportTagValues(registry, entrySets, headTags, errors, reportedDangling, true);
    if (!headTagsIncomplete) {
        for (const entry of registry.dimensions.feature.entries) {
            if (entry.type && ignoreMapTypes.includes(entry.type)) continue;
            if (entry.status !== 'done' && !addedFeatureIds?.has(entry.id)) continue;
            stats.checkedFeatures++;
            if (tagIndex.taggedFeatures.has(entry.id)) continue;
            const status = entry.status ?? 'unknown';
            errors.push({
                code: 'untagged-feature',
                featureId: entry.id,
                status,
                title: entry.title ?? entry.description,
                message: `Feature "${entry.id}" (${status}) has no @feature ${entry.id} tag in code.`,
            });
        }
    }
    if (!hasDiff) return;
    for (const decl of headDecls) {
        const file = decl.location?.file ?? '';
        const exportInfo = exportByJoinKey.get(decl.id);
        if (excludePaths(file) || languageForFile(file) === 'unknown' || isBaseSkipped(file, baseGaps)) continue;
        if (
            baseKeys.has(entityKey(decl, exportInfo, sourceCtx)) ||
            decl.exported !== true ||
            !isCallableOrComponent(decl, exportInfo, true, sourceCtx)
        )
            continue;
        stats.newExportedDeclarations++;
        if (
            valuesForDim([...(tagIndex.byJoinKey.get(decl.id) ?? []), ...(tagIndex.byFile.get(file) ?? [])], 'topic')
                .size
        )
            continue;
        const symbol = decl.qualifiedName || decl.name || '';
        const kind = String(decl.subkind ?? 'declaration');
        const line = decl.location?.line ?? 0;
        errors.push({
            code: 'missing-topic',
            file,
            line,
            symbol,
            kind,
            message: `New exported ${kind} "${symbol}" at ${file}:${line} is missing a @topic tag.`,
        });
    }
}

function buildHint(rec, matches, maxMatches, showAll) {
    matches.sort(
        (a, b) =>
            b.match.sharedTopics.length - a.match.sharedTopics.length ||
            (b.match.usingFiles ?? -1) - (a.match.usingFiles ?? -1) ||
            a.match.file.localeCompare(b.match.file) ||
            a.match.line - b.match.line,
    );
    const displayed = matches.slice(0, showAll ? matches.length : Math.max(1, maxMatches)).map((e) => e.match);
    const topicList = [...rec.topics].sort();
    const shown = displayed
        .map((m) => `${m.symbol} (${m.file}:${m.line}${m.usingFiles != null ? `, used by ${m.usingFiles} files` : ''})`)
        .join(', ');
    const more = matches.length - displayed.length;
    return {
        file: rec.file,
        line: rec.line,
        symbol: rec.symbol,
        topics: topicList,
        matches: displayed,
        totalMatches: matches.length,
        message: `You added ${rec.symbol} [${topicList.join(', ')}]. Already there: ${shown}. Use it, extend it, or say in one sentence why it doesn't fit.${more > 0 ? ` (+${more} more; pass --all to view)` : ''}`,
    };
}

function collectDuplicateHints(ctx) {
    const {
        headEntities,
        exportByJoinKey,
        tagIndex,
        baseKeys,
        baseGaps,
        excludePaths,
        maxMatches,
        showAll,
        hints,
        stats,
        sourceCtx,
    } = ctx;
    const records = [];
    for (const entity of headEntities) {
        const file = entity.location?.file ?? '';
        if (excludePaths(file) || languageForFile(file) === 'unknown') continue;
        const direct = tagIndex.byJoinKey.get(entity.id) ?? [];
        const fileTags = tagIndex.byFile.get(file) ?? [];
        const directTopics = valuesForDim(direct, 'topic');
        const exportInfo = exportByJoinKey.get(entity.id);
        records.push({
            decl: entity,
            file,
            line: entity.location?.line ?? 0,
            symbol: entity.qualifiedName || entity.name || '',
            language: direct[0]?.language ?? languageForFile(file),
            topics: directTopics.size ? directTopics : valuesForDim(fileTags, 'topic'),
            features: valuesForDim([...direct, ...fileTags], 'feature'),
            usingFiles: typeof exportInfo?.attrs?.usingFiles === 'number' ? exportInfo.attrs.usingFiles : undefined,
            isNew: !isBaseSkipped(file, baseGaps) && !baseKeys.has(entityKey(entity, exportInfo, sourceCtx)),
            exportInfo,
        });
    }
    const existing = records.filter(
        (rec) => !rec.isNew && rec.topics.size > 0 && isCallableOrComponent(rec.decl, rec.exportInfo, false, sourceCtx),
    );
    for (const rec of records) {
        if (!rec.isNew || !rec.topics.size || !isCallableOrComponent(rec.decl, rec.exportInfo, false, sourceCtx))
            continue;
        stats.duplicateCandidates++;
        const matches = [];
        for (const cand of existing) {
            if (cand.language !== rec.language || cand.decl.id === rec.decl.id) continue;
            const sharedTopics = [...rec.topics].filter((t) => cand.topics.has(t)).sort();
            if (!sharedTopics.length) continue;
            const match = {
                file: cand.file,
                line: cand.line,
                symbol: cand.symbol,
                language: cand.language,
                sharedTopics,
            };
            if (cand.usingFiles !== undefined) match.usingFiles = cand.usingFiles;
            matches.push({ match, features: cand.features });
        }
        if (!matches.length) continue;
        if (rec.features.size > 0 && matches.every((e) => isNonEmptySubset(e.features, rec.features))) continue;
        hints.push(buildHint(rec, matches, maxMatches, showAll));
    }
}

async function loadBaseState(repo, base, captureOptions, runOpts, limits, unmeasured) {
    const baseReply = await run(
        { repo, head: base, ...captureOptions },
        [
            { id: 'baseDecls', query: query().files(CODE_FILE_GLOBS).declarations() },
            { id: 'baseMembers', query: query().files(MEMBER_FILE_GLOBS).members() },
        ],
        runOpts,
    );
    const [baseDeclsAnswer, baseMembersAnswer] = baseReply.results;
    const baseSha = baseReply.snapshot;
    const baseSourceCtx = { repo, sha: baseSha, sourceCache: new Map() };
    const baseKeys = new Set();
    for (const entity of [...baseDeclsAnswer.items, ...baseMembersAnswer.items]) {
        baseKeys.add(entityKey(entity, undefined, baseSourceCtx));
    }
    limits.push(...baseDeclsAnswer.limits, ...baseMembersAnswer.limits);
    unmeasured.push(...baseDeclsAnswer.unmeasured, ...baseMembersAnswer.unmeasured);
    return { baseSha, baseKeys, baseGaps: analyzeBaseGaps([baseDeclsAnswer, baseMembersAnswer], limits) };
}

function loadHeadState(repo, head, captureOptions, runOpts) {
    return run(
        { repo, head, ...captureOptions },
        [
            { id: 'tags', query: query().extensions({ kind: 'code-tag' }) },
            { id: 'decls', query: query().files(CODE_FILE_GLOBS).declarations() },
            { id: 'members', query: query().files(MEMBER_FILE_GLOBS).members() },
            { id: 'exports', query: query().extensions({ kind: 'export-index' }) },
        ],
        runOpts,
    );
}

// @topic query-engine-evaluation
export async function checkTagRules(options) {
    const { repo, head, base, project, tagsFile, mapDir, binary, build } = options;
    const {
        rules = {},
        maxMatches = 3,
        showAll = false,
        ignoreMapTypes = ['process'],
        excludePaths = defaultExcludePaths,
    } = options;
    const enabled = {
        unknownValues: rules.unknownValues ?? true,
        requireTags: rules.requireTags ?? true,
        duplicateHint: rules.duplicateHint ?? false,
    };
    const registry = loadTagRegistry({ repo, tagsFile, mapDir });
    const runOpts = { ...(binary !== undefined ? { binary } : {}), ...(build !== undefined ? { build } : {}) };
    const extraCap = registry.extraDimensions.length ? { tagDimensions: registry.extraDimensions } : {};
    const captureOptions = { ...(project !== undefined ? { project } : {}), ...extraCap };
    const hasDiff = Boolean(base && base !== head) && (enabled.requireTags || enabled.duplicateHint);
    // The base is pinned before the engine runs; the head is whatever the engine then read.
    const pinnedBase = hasDiff ? (resolveGitCommit(repo, base) ?? base) : undefined;
    const headReply = await loadHeadState(repo, head, captureOptions, runOpts);
    const [tagsAnswer, declsAnswer, membersAnswer, exportsAnswer] = headReply.results;
    const headTags = tagsAnswer.items.map((item) => {
        const row = toCodeTagRow(item);
        return {
            ...row,
            language: item.attrs?.language ?? languageForFile(row.file),
            line: row.location?.line ?? 0,
        };
    });
    const headTagsIncomplete = tagsAnswer.unmeasured.length > 0 || tagsAnswer.limits.some(isIncompleteHeadTagLimit);
    const exportByJoinKey = new Map(
        exportsAnswer.items.filter((i) => typeof i.attrs?.joinKey === 'string').map((i) => [i.attrs.joinKey, i]),
    );
    const limits = [
        ...registry.warnings.map((detail) => ({ provider: 'code-tags', kind: 'map-warning', detail })),
        ...tagsAnswer.limits,
        ...declsAnswer.limits,
        ...membersAnswer.limits,
        ...exportsAnswer.limits,
    ];
    const unmeasured = [
        ...tagsAnswer.unmeasured,
        ...declsAnswer.unmeasured,
        ...membersAnswer.unmeasured,
        ...exportsAnswer.unmeasured,
    ];
    const { baseSha, baseKeys, baseGaps } = hasDiff
        ? await loadBaseState(repo, pinnedBase, captureOptions, runOpts, limits, unmeasured)
        : { baseSha: undefined, baseKeys: new Set(), baseGaps: { allIncomplete: false, files: new Set() } };
    const entrySets = Object.fromEntries(
        Object.entries(registry.dimensions).map(([dim, def]) => [dim, new Set(def.entries.map((e) => e.id))]),
    );
    const tagIndex = buildTagIndex(headTags);
    const sourceCtx = { repo, sha: headReply.snapshot, sourceCache: new Map() };
    const errors = [];
    const hints = [];
    const reportedDangling = new Set();
    const stats = {
        totalTags: headTags.length,
        newExportedDeclarations: 0,
        checkedFeatures: 0,
        duplicateCandidates: 0,
    };
    if (enabled.unknownValues) reportTagValues(registry, entrySets, headTags, errors, reportedDangling, false);
    if (enabled.requireTags) {
        const addedFeatureIds = hasDiff
            ? readAddedFeatureIds(repo, baseSha, headReply.snapshot, registry.mapDir, registry, limits)
            : new Set();
        checkRequiredTags({
            registry,
            entrySets,
            headTags,
            headTagsIncomplete,
            headDecls: declsAnswer.items,
            exportByJoinKey,
            tagIndex,
            baseKeys,
            baseGaps,
            addedFeatureIds,
            hasDiff,
            ignoreMapTypes,
            excludePaths,
            errors,
            reportedDangling,
            stats,
            sourceCtx,
        });
    }
    if (enabled.duplicateHint && hasDiff) {
        collectDuplicateHints({
            headEntities: [...declsAnswer.items, ...membersAnswer.items],
            exportByJoinKey,
            tagIndex,
            baseKeys,
            baseGaps,
            excludePaths,
            maxMatches,
            showAll,
            hints,
            stats,
            sourceCtx,
        });
    }
    const status = errors.length > 0 ? 'violation' : limits.length > 0 || unmeasured.length > 0 ? 'unknown' : 'clean';
    return { status, errors, hints, limits, unmeasured, stats };
}
