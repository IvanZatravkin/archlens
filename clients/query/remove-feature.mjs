// @feature code-tags-and-map-linking

import { query } from './builder.mjs';
import { run } from './run.mjs';
import { CODE_FILE_GLOBS, DEFAULT_MAP_DIR, loadMapDir, resolveTagInput } from './tags.mjs';
import {
    buildImportGraph,
    classifyUnresolvedLinks,
    computeOnlyObservedUsers,
    computeSharedWithOthers,
    computeUncertainPartialDependencies,
    computeUnreadAreaFiles,
    computeUntaggedAreaCallers,
    computeUntaggedInArea,
    indexCode,
    pushSet,
    sortList,
} from './remove-feature-graph.mjs';
import { indexFeatureTags } from './remove-feature-tag-index.mjs';

const RUNTIME_CAVEAT =
    "Runtime registration, dynamic dispatch, string-keyed lookups, and build/config wiring are not visible to static imports. Package manifest entry points (for example package.json bin/main/exports) are not tracked by the engine. 'Only observed users' is a static observation, never a guarantee that code is safe to delete.";

// @topic query-engine-evaluation
export async function analyzeFeatureRemoval(capture, featureId, options = {}) {
    if (!capture || typeof capture !== 'object') throw new TypeError('capture must be an object.');
    if (typeof featureId !== 'string' || !featureId.trim())
        throw new TypeError('featureId must be a non-empty string.');
    const mapDir = options.mapDir ?? DEFAULT_MAP_DIR;
    const absMapDir = resolveTagInput(capture.repo || '.', options.mapDir, DEFAULT_MAP_DIR, 'mapDir');
    const {
        entries: mapEntries,
        limits: mapLimits,
        warnings: mapWarnings,
    } = loadMapDir(absMapDir, mapDir, { tolerant: true, limits: [] });
    const mapEntry = mapEntries.find((entry) => entry.id === featureId) ?? null;
    const runOptions = {
        ...(options.binary !== undefined ? { binary: options.binary } : {}),
        ...(options.build !== undefined ? { build: options.build } : {}),
    };
    const questions = [
        { id: 'tags', query: query().extensions({ kind: 'code-tag' }) },
        { id: 'files', query: query().files(CODE_FILE_GLOBS) },
        { id: 'links', query: query().files(CODE_FILE_GLOBS).links() },
        { id: 'decls', query: query().files(CODE_FILE_GLOBS).declarations() },
        { id: 'exports', query: query().extensions({ kind: 'export-index' }) },
    ];
    const reply = await run(capture, questions, runOptions);
    const [tagsAns, filesAns, linksAns, declsAns, exportsAns] = reply.results;
    const { exportIndex, exportJoinKeys, declsByFile } = indexCode(declsAns.items, exportsAns.items);
    const { outgoing, incoming } = buildImportGraph(linksAns.items);
    const allCodeFiles = new Set([
        ...filesAns.items.map((i) => i.location?.file).filter((f) => typeof f === 'string'),
        ...outgoing.keys(),
        ...incoming.keys(),
    ]);
    const tagged = indexFeatureTags(tagsAns.items, featureId, declsByFile, exportIndex, exportJoinKeys);
    const ownedSet = new Set(tagged.ownedFiles);
    const partialSet = new Set(tagged.partiallyTaggedFiles);
    const allKnownFiles = new Set([...allCodeFiles, ...tagged.taggedFileSet]);
    const { exclusiveSet, onlyObservedUsers, excludedEntryPoints } = computeOnlyObservedUsers(
        ownedSet,
        partialSet,
        allKnownFiles,
        outgoing,
        incoming,
        tagged.otherFeaturesOf,
    );
    const sharedWithOthers = computeSharedWithOthers(
        ownedSet,
        exclusiveSet,
        tagged.taggedFileSet,
        outgoing,
        incoming,
        tagged.otherFeaturesOf,
    );
    const uncertainPartialDependencies = computeUncertainPartialDependencies(
        ownedSet,
        exclusiveSet,
        partialSet,
        sharedWithOthers.dependencies,
        excludedEntryPoints,
        outgoing,
        incoming,
        tagged.otherFeaturesOf,
    );
    const untaggedInArea = computeUntaggedInArea(
        tagged.taggedFileSet,
        allCodeFiles,
        declsByFile,
        tagged.fileFeatures,
        tagged.allFeatures,
        tagged.taggedDeclIds,
    );
    const untaggedAreaCallers = computeUntaggedAreaCallers(untaggedInArea.files, ownedSet, exclusiveSet, incoming);
    const unreadFiles = computeUnreadAreaFiles(untaggedInArea.areas, [
        ...tagsAns.limits,
        ...filesAns.limits,
        ...linksAns.limits,
    ]);
    const unresolvedLinks = classifyUnresolvedLinks(
        linksAns.limits,
        tagged.taggedFileSet,
        exclusiveSet,
        untaggedInArea.areas,
    );
    return {
        featureId,
        mapEntry,
        tagged: {
            files: tagged.files,
            declarations: tagged.declarations,
            unattached: tagged.unattached,
            ownedFiles: tagged.ownedFiles,
            partiallyTaggedFiles: tagged.partiallyTaggedFiles,
        },
        onlyObservedUsers,
        excludedEntryPoints,
        uncertainPartialDependencies,
        sharedWithOthers: { ...sharedWithOthers, untaggedAreaCallers },
        untaggedInArea: { ...untaggedInArea, unreadFiles },
        unresolvedLinks,
        limits: [
            ...mapLimits,
            ...mapWarnings.map((detail) => ({ kind: 'map-warning', detail })),
            ...reply.results.flatMap((ans) => ans.limits),
        ],
        unmeasured: reply.results.flatMap((ans) => ans.unmeasured),
        caveat: RUNTIME_CAVEAT,
    };
}

function formatCallersSection(report, details) {
    const { externalCallers, untaggedAreaCallers = [] } = report.sharedWithOthers;
    const unreadFiles = report.untaggedInArea.unreadFiles ?? [];
    const lines = ['External callers:'];
    if (externalCallers.length) {
        lines.push(...externalCallers.map((c) => `- ${c.file} -> ${c.importsFeatureFiles.join(', ')}`));
    } else {
        const reasons = [];
        if (untaggedAreaCallers.length)
            reasons.push(`${untaggedAreaCallers.length} caller(s) of untagged files in area below`);
        if (unreadFiles.length) reasons.push(`${unreadFiles.length} file(s) in area not fully read below`);
        lines.push(
            reasons.length
                ? `- none for tagged files (${reasons.join('; ')})`
                : '- none observed (static imports only; see limits below)',
        );
    }
    if (untaggedAreaCallers.length) {
        lines.push('Callers of untagged files in area:');
        if (details || untaggedAreaCallers.length <= 8) {
            lines.push(...untaggedAreaCallers.map((c) => `- ${c.file} -> ${c.importsUntaggedFiles.join(', ')}`));
        } else {
            const byTarget = new Map();
            for (const c of untaggedAreaCallers) {
                for (const target of c.importsUntaggedFiles) pushSet(byTarget, target, c.file);
            }
            for (const [target, callers] of [...byTarget.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
                const list = sortList(callers);
                const shown =
                    list.length > 3 ? `${list.slice(0, 3).join(', ')} (+${list.length - 3} more)` : list.join(', ');
                lines.push(`- ${target} (imported by ${list.length}: ${shown})`);
            }
            lines.push('(Pass { details: true } for every caller of untagged files in area.)');
        }
    }
    if (unreadFiles.length) {
        lines.push('Unread files in area:');
        lines.push(...unreadFiles.map((u) => `- ${u.file} (${u.kinds.join(', ')})`));
    }
    return lines;
}

function formatUntaggedArea(untaggedInArea, details) {
    const lines = [`Areas: ${untaggedInArea.areas.join(', ') || 'none'}`];
    if (!untaggedInArea.files.length && !untaggedInArea.declarations.length) {
        lines.push('- none');
        return lines;
    }
    if (details) {
        lines.push(
            ...untaggedInArea.files.map((f) => `- file: ${f}`),
            ...untaggedInArea.declarations.map(
                (d) => `- decl: ${d.file}:${d.line} ${d.symbol || '<unnamed>'}${d.exported ? ' [exported]' : ''}`,
            ),
        );
        return lines;
    }
    const declCounts = new Map();
    for (const d of untaggedInArea.declarations) declCounts.set(d.file, (declCounts.get(d.file) ?? 0) + 1);
    const untaggedSet = new Set(untaggedInArea.files);
    for (const f of untaggedInArea.files) {
        const count = declCounts.get(f) ?? 0;
        lines.push(`- ${f} (${count} ${count === 1 ? 'decl' : 'decls'})`);
    }
    for (const f of sortList([...declCounts.keys()].filter((file) => !untaggedSet.has(file)))) {
        const count = declCounts.get(f);
        lines.push(`- ${f} (partial, ${count} untagged ${count === 1 ? 'decl' : 'decls'})`);
    }
    if (untaggedInArea.declarations.length) {
        lines.push(
            `(${untaggedInArea.declarations.length} declaration(s) grouped by file; pass { details: true } for individual declarations.)`,
        );
    }
    return lines;
}

function formatLimitsSection(report, details) {
    const { inFeatureArea, otherCount } = report.unresolvedLinks;
    const lines = [`Unresolved in feature area: ${inFeatureArea.length}; elsewhere: ${otherCount}`];
    if (details || inFeatureArea.length <= 5) {
        lines.push(
            ...inFeatureArea.map((l) => {
                const text = details
                    ? l.detail
                    : String(l.detail ?? '')
                          .replace(/\s+/g, ' ')
                          .trim();
                return `- ${l.location?.file ?? 'unknown'}${l.location?.line ? `:${l.location.line}` : ''}: [${l.kind}] ${text}`;
            }),
        );
    } else {
        const byFile = new Map();
        for (const l of inFeatureArea) {
            const file = l.location?.file ?? 'unknown';
            byFile.set(file, (byFile.get(file) ?? 0) + 1);
        }
        lines.push(...[...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([f, n]) => `- ${f} (${n})`));
    }
    lines.push(`Total limits: ${report.limits.length}; unmeasured steps: ${report.unmeasured.length}`);
    const printed = new Set(inFeatureArea);
    if (details || report.limits.length <= 5) {
        const extra = report.limits.filter((l) => !printed.has(l));
        lines.push(...extra.map((l) => `- [${l.kind}] ${l.detail}`));
    } else {
        const byKind = new Map();
        for (const l of report.limits) byKind.set(l.kind, (byKind.get(l.kind) ?? 0) + 1);
        const summary = [...byKind.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([kind, count]) => `${kind}: ${count}`)
            .join(', ');
        lines.push(`- By kind: ${summary} (pass { details: true } for individual limits)`);
    }
    return lines;
}

// @topic code-tag-registry
export function formatFeatureRemoval(report, options = {}) {
    const details = options.details === true;
    const bullets = (items, format) => (items.length ? items.map((item) => `- ${format(item)}`) : ['- none']);
    const meta = report.mapEntry
        ? [report.mapEntry.title, report.mapEntry.status].filter(Boolean).join(' — ') || report.mapEntry.id
        : 'none found';
    const unattached = report.tagged.unattached;
    const hasAttachedPlacement = report.tagged.files.length > 0 || report.tagged.declarations.length > 0;
    const taggedLines = [];
    if (unattached.length) {
        taggedLines.push(`Unattached matching @feature tags (${unattached.length}):`);
        taggedLines.push(...unattached.map((tag) => `- ${tag.file}:${tag.tagLine}`));
        if (unattached.some((tag) => tag.language === 'typescript'))
            taggedLines.push(
                'Check the relevant tsconfig if you expected these TypeScript tags to attach to declarations.',
            );
    }
    if (!hasAttachedPlacement) {
        taggedLines.push(
            unattached.length
                ? `No attached placement carrying @feature ${report.featureId} was observed in captured code. Review the gaps and limits below.`
                : `No placement carrying @feature ${report.featureId} was observed in captured code. Review the gaps and limits below.`,
        );
    } else {
        taggedLines.push(
            `Owned files (${report.tagged.ownedFiles.length}): ${report.tagged.ownedFiles.join(', ') || 'none'}`,
        );
        if (report.tagged.partiallyTaggedFiles.length)
            taggedLines.push(
                `Partially tagged files (${report.tagged.partiallyTaggedFiles.length}): ${report.tagged.partiallyTaggedFiles.join(', ')}`,
            );
        taggedLines.push(
            ...report.tagged.files.map(
                (f) =>
                    `- ${f.file} (${f.fileLevel ? (f.coversOnlyThisFile ? 'file-level, covers only this file — not sibling files' : 'file-level') : 'partial'}, ${f.taggedCount} tag(s))`,
            ),
            ...report.tagged.declarations.map(
                (d) =>
                    `- ${d.file}:${d.line} ${d.symbol || '<unnamed>'}${d.exported ? ' [exported]' : ''} (tag line ${d.tagLine})`,
            ),
        );
    }
    const formatOthers = (others) =>
        !details && others.length > 3
            ? `${others.slice(0, 3).join(', ')} (+${others.length - 3} more)`
            : others.join(', ') || 'none';
    return [
        `# Feature removal: ${report.featureId}`,
        `Map entry: ${meta}`,
        ...(report.mapEntry?.description ? [report.mapEntry.description] : []),
        '',
        '## 1. Tagged',
        ...taggedLines,
        '',
        '## 2. Only observed users',
        ...bullets(report.onlyObservedUsers, (u) => `${u.file} (${u.note}; imported by: ${u.importedBy.join(', ')})`),
        ...(report.excludedEntryPoints.length
            ? [
                  'Excluded entry points:',
                  ...bullets(
                      report.excludedEntryPoints,
                      (e) => `${e.file} (${e.reason}; imported by: ${e.importedBy.join(', ')})`,
                  ),
              ]
            : []),
        ...(report.uncertainPartialDependencies.length
            ? [
                  'Uncertain partial dependencies:',
                  ...bullets(
                      report.uncertainPartialDependencies,
                      (u) => `${u.file} (partial importers: ${u.importedByPartialFiles.join(', ')}; ${u.note})`,
                  ),
              ]
            : []),
        '',
        '## 3. Shared with others',
        'Dependencies:',
        ...bullets(
            report.sharedWithOthers.dependencies,
            (d) =>
                `${d.file} (feature: ${d.usedByFeature.join(', ')}; others: ${formatOthers(d.usedByOthers)}${d.otherFeatures.length ? `; other features: ${d.otherFeatures.join(', ')}` : ''})`,
        ),
        ...formatCallersSection(report, details),
        '',
        '## 4. Untagged in area',
        ...formatUntaggedArea(report.untaggedInArea, details),
        '',
        '## 5. Unresolved links & limits',
        ...formatLimitsSection(report, details),
        '',
        '## Caveat',
        report.caveat,
    ].join('\n');
}
