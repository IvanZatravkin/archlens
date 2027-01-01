// @feature local-source-review

import type { StoreCache } from 'arch-engine/engine';
import { canonicalizeExecution } from '../execution/identity';
import type { Analysis, Config, Snapshot } from '../core/model';
import { analyzeReviewSide } from '../core/analyze';
import type { ReviewSideResult } from '../core/engine-contract';
import { compare } from '../core/diff';
import { resolveDiagrams } from '../diagram/resolve';
import type { LinksSource } from '../diagram/model';
import { hash, defaultGenerated, defaultTests, matches } from '../core/util';
import type {
    Artifact,
    AuthoredFlowsDocument,
    Entry,
    FileCategory,
    RepositorySnapshot,
    ReviewViewsData,
} from './model';
import { projectChangeFlows } from './change-flows';
import { routeNodeIds } from './change-view';
// @topic source-classification
export function category(file: string, a?: Entry, b?: Entry): FileCategory {
    if (a?.availability === 'binary' || b?.availability === 'binary') return 'binary';
    if (/\.(?:[cm]?tsx?|[cm]?jsx?)$/i.test(file)) return 'code';
    if (/\.(?:md|markdown|mdx)$/i.test(file)) return 'markdown';
    if (/\.(?:json|jsonc)$/i.test(file)) return 'json';
    return 'text';
}
export function snapshotFromText(
    files: Record<string, string>,
    label: string,
    scope: Snapshot['scope'] = 'fixture',
): RepositorySnapshot {
    return {
        files,
        label,
        scope,
        entries: Object.entries(files).map(([path, text]) => ({
            path,
            oid: hash(text),
            size: Buffer.byteLength(text),
            availability: 'embedded',
        })),
        inventory: Object.keys(files).sort(),
    };
}
/** Metadata files get file identities, never invented call/behavior relationships. */
function withArtifacts(a: Analysis, s: RepositorySnapshot): Analysis {
    const known = new Set(a.files.map((f) => f.path));
    for (const [file, text] of Object.entries(s.files)) {
        if (known.has(file)) continue;
        const h = hash(text),
            lines = text.split('\n').length;
        const test = matches(file, defaultTests),
            generated = matches(file, defaultGenerated);
        a.files.push({
            path: file,
            hash: h,
            semanticHash: h,
            lines,
            exports: {},
            test,
            generated,
        });
        a.nodes.push({
            id: `${file}#file`,
            file,
            name: file.split('/').pop()!,
            qualifiedName: file,
            kind: 'file',
            location: {
                file,
                line: 1,
                endLine: lines,
                column: 1,
                start: 0,
                end: text.length,
            },
            fingerprint: h,
            signature: '',
            exported: false,
            test,
            generated,
        });
    }
    a.files.sort((a, b) => a.path.localeCompare(b.path));
    a.nodes.sort((a, b) => a.id.localeCompare(b.id));
    a.metrics.files = a.files.length;
    a.metrics.nodes = a.nodes.length;
    return a;
}
export interface ReviewAnalysisSides {
    base: ReviewSideResult;
    head: ReviewSideResult;
}

export function buildViews(
    base: RepositorySnapshot,
    head: RepositorySnapshot,
    config: Config = {},
    renames: Record<string, string> = {},
    links: LinksSource[] = [],
    flows?: AuthoredFlowsDocument | { error: string; path: string },
    onPhase?: (phase: string, stage: 'start' | 'end', ms?: number) => void,
    storeCache?: StoreCache | false,
    sides?: ReviewAnalysisSides,
): ReviewViewsData {
    if (!sides) {
        const analysisStarted = performance.now();
        onPhase?.('TS and execution analysis', 'start');
        try {
            const baseSide = analyzeReviewSide(base, config, storeCache);
            const headSide = base === head ? baseSide : analyzeReviewSide(head, config, storeCache);
            sides = { base: baseSide, head: headSide };
        } finally {
            onPhase?.('TS and execution analysis', 'end', performance.now() - analysisStarted);
        }
    }
    const assemblyStarted = performance.now();
    onPhase?.('Execution/views assembly', 'start');
    const a = withArtifacts(sides.base.analysis, base);
    const b = base === head ? a : withArtifacts(sides.head.analysis, head);
    const beforeFlow = sides.base.decision;
    let afterFlow = sides.head.decision;
    const beforeExecution = sides.base.execution;
    let afterExecution = sides.head.execution;
    const diagrams =
        config.diagrams || links.length
            ? resolveDiagrams(b, head, afterExecution, config.diagrams ?? {}, links)
            : undefined;
    if (Object.keys(renames).length) {
        const paths = Object.keys(renames).sort((a, b) => b.length - a.length);
        const canonical = (id: string) => {
            const p = paths.find((p) => id.startsWith(p + '#'));
            return p ? renames[p]! + id.slice(p.length) : id;
        };
        afterFlow = {
            functions: Object.fromEntries(
                Object.values(afterFlow.functions).map((f) => {
                    const id = canonical(f.id);
                    return [
                        id,
                        {
                            ...f,
                            id,
                            operations: f.operations.map((o) => ({
                                ...o,
                                targetId: o.targetId ? canonical(o.targetId) : undefined,
                                writtenSymbolId: o.writtenSymbolId ? canonical(o.writtenSymbolId) : undefined,
                            })),
                        },
                    ];
                }),
            ),
            calls: afterFlow.calls.map((c) => ({
                ...c,
                targetId: canonical(c.targetId),
                ownerId: canonical(c.ownerId),
            })),
        };
    }
    if (Object.keys(renames).length) afterExecution = canonicalizeExecution(afterExecution, renames);
    const review = compare(a, b, base, head, config, renames);
    review.toolVersion = '0.8.0';
    const before = new Map(base.entries.map((e) => [e.path, e])),
        after = new Map(head.entries.map((e) => [e.path, e]));
    const renamedOld = new Set(Object.values(renames));
    const paths = [...new Set([...before.keys(), ...after.keys()])]
        .filter((p) => !renamedOld.has(p) || after.has(p))
        .sort();
    const artifacts: Artifact[] = paths.map((p) => {
        const old = renames[p] ?? p,
            x = before.get(old),
            y = after.get(p);
        const status = !x
            ? 'added'
            : !y
              ? 'removed'
              : old !== p
                ? 'modified'
                : x.oid && y.oid
                  ? x.oid === y.oid && x.mode === y.mode
                      ? 'unchanged'
                      : 'modified'
                  : 'unknown';
        return {
            path: p,
            previousPath: old === p ? undefined : old,
            category: category(p, x, y),
            status,
            before: x,
            after: y,
        };
    });
    const data: ReviewViewsData = {
        schemaVersion: 3,
        moduleRoots: [
            ...new Set(
                [...Object.keys(base.files), ...Object.keys(head.files)]
                    .filter((p) => p.endsWith('/package.json') && !p.includes('node_modules/'))
                    .map((p) => p.slice(0, -'/package.json'.length)),
            ),
        ].sort(),
        execution: { schemaVersion: 1, base: beforeExecution, head: afterExecution },
        decisions: { schemaVersion: 1, base: beforeFlow, head: afterFlow },
        ...(diagrams && { diagrams }),
        ...(config.frame && { frameConfig: config.frame }),
        ...(config.wgsl && { wgslConfig: config.wgsl }),
        title: review.title,
        review,
        artifacts,
        inventoryComplete: base.scope === 'repository' && head.scope === 'repository',
        note:
            head.scopeNote ??
            (head.scope === 'fixture'
                ? 'Synthetic fixture. Not a production repository.'
                : 'Partial source capture; not a full project.'),
    };
    data.changeFlows = projectChangeFlows(data, flows, routeNodeIds(data));
    onPhase?.('Execution/views assembly', 'end', performance.now() - assemblyStarted);
    return data;
}
