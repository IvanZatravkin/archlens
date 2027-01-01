// @feature review-picture-generation

import { extractCoverageRevision, resolveCoverageEntries } from '../connectors/istanbul-coverage';
import type { ConnectorResult, CoverageInput, IstanbulFileCoverage } from '../connectors/model';
import type { EdgeKind, NodeDelta } from '../core/model';
import { defaultGenerated, defaultTests, matches } from '../core/util';
import { gateDeltas, inputDeltas, operationDeltas, sameDecisionShape } from '../decision/compare';
import type { ReviewViewsData } from '../review/model';
import { folderOf, orderedChainedHistory } from '../workspace/folders';
import type {
    CaptureAudit,
    ChangedEdgeFact,
    CoChangeCluster,
    CoChangeFacts,
    CoChangePairFact,
    CoverageFacts,
    CoverageFileFact,
    CoverageFolderFact,
    CoverageRevisionStatus,
    CoverageTrackSpec,
    KindDeltaCounts,
    LinkChangesFacts,
    LinkFolderFact,
    LinkPairFact,
    QuietChangesFacts,
    QuietFolderFact,
    QuietUnitFact,
    TrackSpec,
    UnitDetailFact,
} from './model';

export const EDGE_KINDS: EdgeKind[] = [
    'import',
    'reexport',
    'call',
    'construct',
    'reference',
    'heritage',
    'jsx',
    'type-import',
    'type-reference',
];
const TYPE_KINDS = new Set<EdgeKind>(['type-import', 'type-reference']);
const CALLER_KINDS = new Set<EdgeKind>(['call', 'construct', 'reference', 'jsx']);
const CALLABLE_KINDS = new Set(['function', 'method', 'constructor']);
const RV1_STEPS: { bucket: 'a' | 'b' | 'c' | 'd'; min: number }[] = [
    { bucket: 'a', min: 1 },
    { bucket: 'b', min: 4 },
    { bucket: 'c', min: 12 },
    { bucket: 'd', min: 30 },
];
const V1_STEPS: { bucket: 'a' | 'b' | 'c' | 'd'; min: number }[] = [
    { bucket: 'a', min: 1 },
    { bucket: 'b', min: 2 },
    { bucket: 'c', min: 4 },
    { bucket: 'd', min: 6 },
];
const FOLDER_DEPTH = 3;
export const RECENT_COMMITS_WINDOW = 15;
export const CORAL_MIN_COMMITS = 6;
export const CLUSTER_CUTOFF = 0.8;

export const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const cmpCi = (a: string, b: string): number => cmpStr(a.toLowerCase(), b.toLowerCase()) || cmpStr(a, b);
const clean = (s: unknown): string =>
    String(s ?? '')
        .replace(/[\t\r\n]+/g, ' ')
        .trim()
        .slice(0, 140);

export { folderOf };

type FolderMeta = {
    folder: string;
    baseFiles: number;
    headFiles: number;
    changedFiles: number;
    changedLines: number;
    modifiedDecls: number;
};

function buildContext(data: ReviewViewsData) {
    const { review, artifacts, decisions, execution, history } = data;
    const headCat = new Map(artifacts.map((a) => [a.path, a.category]));
    const baseCat = new Map(artifacts.map((a) => [a.previousPath ?? a.path, a.category]));
    const renameOldToNew = new Map<string, string>();
    for (const f of review.files) {
        if (f.previousPath && f.previousPath !== f.path) renameOldToNew.set(f.previousPath, f.path);
    }
    const canonPath = (p: string): string => renameOldToNew.get(p) ?? p;
    const folderMeta = new Map<string, FolderMeta>();
    const ensureFolder = (fl: string): FolderMeta => {
        let m = folderMeta.get(fl);
        if (!m) {
            m = { folder: fl, baseFiles: 0, headFiles: 0, changedFiles: 0, changedLines: 0, modifiedDecls: 0 };
            folderMeta.set(fl, m);
        }
        return m;
    };

    const prodCanonPaths = new Set<string>();
    const headProdFiles = new Map<string, number>();
    const knownPaths = new Set<string>();
    for (const f of review.files) {
        knownPaths.add(f.path);
        if (f.previousPath) knownPaths.add(f.previousPath);
        const bOk = Boolean(f.before && baseCat.get(f.before.path) === 'code' && !f.before.test && !f.before.generated);
        const aOk = Boolean(f.after && headCat.get(f.after.path) === 'code' && !f.after.test && !f.after.generated);
        if ((bOk && !aOk && f.after) || (!aOk && !(bOk && !f.after))) continue;
        prodCanonPaths.add(f.path);
        const m = ensureFolder(folderOf(f.path, data));
        if (bOk) m.baseFiles++;
        if (aOk && f.after) {
            m.headFiles++;
            headProdFiles.set(f.after.path, f.after.lines);
        }
        if (f.status !== 'unchanged' && !f.formattingOnly) {
            m.changedFiles++;
            m.changedLines += f.after ? f.after.lines : (f.before?.lines ?? 0);
        }
    }

    const isProdNode = (n: NodeDelta): boolean => prodCanonPaths.has(canonPath(n.file)) && !n.test && !n.generated;
    const isHistoryProdPath = (p: string): boolean =>
        prodCanonPaths.has(canonPath(p)) ||
        (!knownPaths.has(p) &&
            /\.(?:[cm]?tsx?|[cm]?jsx?)$/i.test(p) &&
            !matches(p, defaultTests) &&
            !matches(p, defaultGenerated));
    const nodeById = new Map(review.nodes.map((n) => [n.id, n]));
    const childrenByOwner = new Map<string, NodeDelta[]>();
    for (const n of review.nodes) {
        if (n.ownerId) {
            const list = childrenByOwner.get(n.ownerId) ?? [];
            list.push(n);
            childrenByOwner.set(n.ownerId, list);
        }
        if (isProdNode(n) && n.kind !== 'file' && n.status !== 'unchanged') {
            ensureFolder(folderOf(canonPath(n.file), data)).modifiedDecls++;
        }
    }

    const captureAudit: CaptureAudit = {
        schemaVersion: data.schemaVersion,
        title: data.title,
        baseRevision: review.base.revision,
        headRevision: review.head.revision,
        commitsCount: history?.events?.length ?? 0,
        filesTotal: review.files.length,
        nodesTotal: review.nodes.length,
        edgesTotal: review.edges.length,
        findingsTotal: review.findings.length,
        decisionsPresent: Boolean(decisions?.base && decisions?.head),
        decisionsBaseFunctions: Object.keys(decisions?.base?.functions ?? {}).length,
        decisionsBaseCalls: decisions?.base?.calls?.length ?? 0,
        decisionsHeadFunctions: Object.keys(decisions?.head?.functions ?? {}).length,
        decisionsHeadCalls: decisions?.head?.calls?.length ?? 0,
        executionPresent: Boolean(execution?.base && execution?.head),
        executionBaseProcedures: Object.keys(execution?.base?.procedures ?? {}).length,
        executionHeadProcedures: Object.keys(execution?.head?.procedures ?? {}).length,
    };

    return {
        captureAudit,
        canonPath,
        isProdNode,
        isHistoryProdPath,
        headProdFiles,
        folderMeta,
        ensureFolder,
        nodeById,
        childrenByOwner,
    };
}

function layering(nodes: string[], weights: Map<string, number>): { tier: Map<string, number> } {
    const succ = new Map<string, Set<string>>(nodes.map((n) => [n, new Set()]));
    const kept = new Set<string>();
    const reaches = (a: string, b: string): boolean => {
        const seen = new Set<string>([a]);
        const stack = [a];
        while (stack.length) {
            const u = stack.pop()!;
            if (u === b) return true;
            for (const v of succ.get(u) ?? []) {
                if (!seen.has(v)) {
                    seen.add(v);
                    stack.push(v);
                }
            }
        }
        return false;
    };

    const sortedWeights = [...weights.entries()].sort((a, b) => {
        if (b[1] !== a[1]) return b[1] - a[1];
        const [au, av] = a[0].split('\0');
        const [bu, bv] = b[0].split('\0');
        return cmpStr(au!, bu!) || cmpStr(av!, bv!);
    });
    for (const [key] of sortedWeights) {
        const [u, v] = key.split('\0') as [string, string];
        if (u !== v && !reaches(v, u)) {
            succ.get(u)!.add(v);
            kept.add(key);
        }
    }
    const preds = new Map<string, string[]>(nodes.map((n) => [n, []]));
    for (const key of kept) {
        const [u, v] = key.split('\0') as [string, string];
        preds.get(v)!.push(u);
    }
    const tier = new Map<string, number>();
    const todo = [...nodes].sort(cmpStr);
    while (todo.length) {
        const idx = todo.findIndex((n) => preds.get(n)!.every((p) => tier.has(p)));
        const n = todo.splice(idx, 1)[0]!;
        const ps = preds.get(n)!;
        tier.set(n, ps.length ? Math.max(...ps.map((p) => tier.get(p)! + 1)) : 0);
    }
    return { tier };
}

function runtimeGraph(edges: Map<string, number>): Map<string, string[]> {
    const graph = new Map<string, string[]>();
    for (const key of edges.keys()) {
        const [source, target] = key.split('\0');
        const next = graph.get(source!) ?? [];
        next.push(target!);
        graph.set(source!, next);
    }
    return graph;
}

function hasRuntimePath(graph: Map<string, string[]>, from: string, to: string): boolean {
    const seen = new Set([from]);
    const pending = [from];
    while (pending.length) {
        const current = pending.pop()!;
        if (current === to) return true;
        for (const target of graph.get(current) ?? []) {
            if (seen.has(target)) continue;
            seen.add(target);
            pending.push(target);
        }
    }
    return false;
}

/** By default only folders with link changes are listed and drawn, as `quiet-changes` does; `allFolders` keeps every production folder. */
export function buildLinkChangesFacts(data: ReviewViewsData, options: { allFolders?: boolean } = {}): LinkChangesFacts {
    const { captureAudit, canonPath, isProdNode, folderMeta, ensureFolder, nodeById } = buildContext(data);
    const baseTot = new Map<string, number>();
    const headTot = new Map<string, number>();
    const baseRt = new Map<string, number>();
    const headRt = new Map<string, number>();
    const changedEdges: ChangedEdgeFact[] = [];
    let retainedUnchanged = 0;

    for (const e of data.review.edges) {
        const sn = nodeById.get(e.source);
        const tn = nodeById.get(e.target);
        if (!sn || !tn || !isProdNode(sn) || !isProdNode(tn)) continue;
        const sf = folderOf(canonPath(sn.file), data);
        const tf = folderOf(canonPath(tn.file), data);
        if (sf === tf) continue;
        ensureFolder(sf);
        ensureFolder(tf);
        const pk = `${sf}\0${tf}`;
        if (e.before) {
            baseTot.set(pk, (baseTot.get(pk) ?? 0) + 1);
            if (!TYPE_KINDS.has(e.before.kind)) baseRt.set(pk, (baseRt.get(pk) ?? 0) + 1);
        }
        if (e.after) {
            headTot.set(pk, (headTot.get(pk) ?? 0) + 1);
            if (!TYPE_KINDS.has(e.after.kind)) headRt.set(pk, (headRt.get(pk) ?? 0) + 1);
        }
        if (e.status === 'unchanged') {
            retainedUnchanged++;
            continue;
        }
        const ev = e.after?.evidence?.[0] ?? e.before?.evidence?.[0] ?? (sn.after ?? sn.before ?? sn).location;
        const dstLoc = (tn.after ?? tn.before ?? tn).location;
        const flags: string[] = [];
        if (e.changes?.topology && e.changes.topology !== 'retained') flags.push(e.changes.topology);
        for (const flg of ['contract', 'route', 'usage', 'context'] as const) {
            if (e.changes?.[flg] === true) flags.push(flg);
        }
        changedEdges.push({
            srcFolder: sf,
            dstFolder: tf,
            status: e.status,
            kind: e.kind,
            runtime: !TYPE_KINDS.has(e.kind),
            flags,
            beforeSites: e.changes?.beforeSites ?? 0,
            afterSites: e.changes?.afterSites ?? 0,
            srcSym: sn.kind === 'file' ? '(file)' : sn.qualifiedName,
            dstSym: tn.kind === 'file' ? '(file)' : tn.qualifiedName,
            file: ev.file,
            line: ev.line,
            dstFile: dstLoc.file,
            dstLine: dstLoc.line,
        });
    }

    const baseRuntimeGraph = runtimeGraph(baseRt);
    const headRuntimeGraph = runtimeGraph(headRt);

    const foldersAlpha = [...folderMeta.keys()].sort(cmpCi);
    const combinedW = new Map<string, number>();
    for (const pk of new Set([...headTot.keys(), ...baseTot.keys()])) {
        combinedW.set(pk, (headTot.get(pk) ?? 0) * 1000 + (baseTot.get(pk) ?? 0));
    }
    const { tier } = layering(foldersAlpha, combinedW);
    const areas = [...new Set(foldersAlpha.map((fl) => fl.split('/')[0]!))].sort(cmpStr);
    const areaW = new Map<string, number>();
    for (const [pk, w] of combinedW.entries()) {
        const [u, v] = pk.split('\0') as [string, string];
        const [au, av] = [u.split('/')[0]!, v.split('/')[0]!];
        if (au !== av) areaW.set(`${au}\0${av}`, (areaW.get(`${au}\0${av}`) ?? 0) + w);
    }
    const { tier: areaTier } = layering(areas, areaW);
    const ordered = [...foldersAlpha].sort(
        (a, b) =>
            tier.get(a)! - tier.get(b)! ||
            areaTier.get(a.split('/')[0]!)! - areaTier.get(b.split('/')[0]!)! ||
            cmpStr(a.split('/')[0]!.toLowerCase(), b.split('/')[0]!.toLowerCase()) ||
            cmpStr(a.toLowerCase(), b.toLowerCase()),
    );
    const idxOf = new Map(ordered.map((fl, i) => [fl, i]));

    changedEdges.sort(
        (a, b) =>
            cmpCi(a.srcFolder, b.srcFolder) ||
            cmpCi(a.dstFolder, b.dstFolder) ||
            cmpStr(a.status, b.status) ||
            cmpStr(a.kind, b.kind) ||
            cmpStr(a.file.toLowerCase(), b.file.toLowerCase()) ||
            a.line - b.line ||
            cmpStr(a.srcSym, b.srcSym) ||
            cmpStr(a.dstSym, b.dstSym),
    );

    const byPair = new Map<string, ChangedEdgeFact[]>();
    for (const e of changedEdges) {
        const pk = `${e.srcFolder}\0${e.dstFolder}`;
        const list = byPair.get(pk) ?? [];
        list.push(e);
        byPair.set(pk, list);
    }

    const zeroAgg = () => ({
        outAdded: 0,
        outRemoved: 0,
        outModified: 0,
        inAdded: 0,
        inRemoved: 0,
        inModified: 0,
        added: 0,
        addedRuntime: 0,
        addedType: 0,
        addedCoralRuntime: 0,
        removed: 0,
        removedRuntime: 0,
        removedType: 0,
        modified: 0,
        totalChanged: 0,
        coralPairs: 0,
    });
    const fAgg = new Map(foldersAlpha.map((fl) => [fl, zeroAgg()]));
    const pairs: LinkPairFact[] = [];
    const sortedPairKeys = [...byPair.keys()].sort((a, b) => {
        const [au, av] = a.split('\0') as [string, string];
        const [bu, bv] = b.split('\0') as [string, string];
        return cmpCi(au, bu) || cmpCi(av, bv);
    });

    for (const pk of sortedPairKeys) {
        const [u, v] = pk.split('\0') as [string, string];
        const elist = byPair.get(pk)!;
        const count = (st: string, rt: boolean) => elist.filter((e) => e.status === st && e.runtime === rt).length;
        const [addedRuntime, addedType] = [count('added', true), count('added', false)];
        const [removedRuntime, removedType] = [count('removed', true), count('removed', false)];
        const [modifiedRuntime, modifiedType] = [count('modified', true), count('modified', false)];
        const [added, removed, modified] = [
            addedRuntime + addedType,
            removedRuntime + removedType,
            modifiedRuntime + modifiedType,
        ];
        const totalChanged = added + removed + modified;

        const byKind: Partial<Record<EdgeKind, KindDeltaCounts>> = {};
        for (const k of EDGE_KINDS) {
            const ka = elist.filter((e) => e.kind === k && e.status === 'added').length;
            const kr = elist.filter((e) => e.kind === k && e.status === 'removed').length;
            const km = elist.filter((e) => e.kind === k && e.status === 'modified').length;
            if (ka || kr || km) byKind[k] = { added: ka, removed: kr, modified: km };
        }

        const upward = tier.get(u)! >= tier.get(v)!;
        const baseRtUV = baseRt.get(pk) ?? 0;
        const headRtUV = headRt.get(pk) ?? 0;
        const wasCycle = hasRuntimePath(baseRuntimeGraph, u, v) && hasRuntimePath(baseRuntimeGraph, v, u);
        const newCycle = addedRuntime > 0 && hasRuntimePath(headRuntimeGraph, v, u) && !wasCycle;
        const coral = newCycle || (upward && addedRuntime > 0);
        const dominant =
            added === 0 && removed === 0
                ? 'modified'
                : added > removed
                  ? 'added'
                  : removed > added
                    ? 'removed'
                    : 'both';
        const bucket = RV1_STEPS.filter((s) => totalChanged >= s.min).pop()!.bucket;

        pairs.push({
            src: u,
            dst: v,
            added,
            removed,
            modified,
            totalChanged,
            addedRuntime,
            addedType,
            removedRuntime,
            removedType,
            modifiedRuntime,
            modifiedType,
            contractModified: elist.filter((e) => e.flags.includes('contract')).length,
            routeModified: elist.filter((e) => e.flags.includes('route')).length,
            usageModified: elist.filter((e) => e.flags.includes('usage')).length,
            baseRuntime: baseRtUV,
            headRuntime: headRtUV,
            upward,
            newCycle,
            coral,
            dominant,
            bucket,
            byKind,
        });

        for (const [end, isOut] of [
            [u, true],
            [v, false],
        ] as const) {
            const c = fAgg.get(end)!;
            if (isOut) {
                c.outAdded += added;
                c.outRemoved += removed;
                c.outModified += modified;
            } else {
                c.inAdded += added;
                c.inRemoved += removed;
                c.inModified += modified;
            }
            c.added += added;
            c.addedRuntime += addedRuntime;
            c.addedType += addedType;
            c.addedCoralRuntime += coral ? addedRuntime : 0;
            c.removed += removed;
            c.removedRuntime += removedRuntime;
            c.removedType += removedType;
            c.modified += modified;
            c.totalChanged += totalChanged;
            c.coralPairs += coral ? 1 : 0;
        }
    }

    const everyFolderRow: LinkFolderFact[] = ordered.map((fl) => {
        const m = folderMeta.get(fl)!;
        return {
            label: fl,
            area: fl.split('/')[0]!,
            tier: tier.get(fl)!,
            order: idxOf.get(fl)!,
            baseFiles: m.baseFiles,
            headFiles: m.headFiles,
            changedFiles: m.changedFiles,
            ...fAgg.get(fl)!,
        };
    });
    const folderRows = options.allFolders ? everyFolderRow : everyFolderRow.filter((r) => r.totalChanged > 0);

    const topEnd = (sumFn: (r: LinkFolderFact) => number, cycEnds: string[]) =>
        new Set([
            ...folderRows
                .slice()
                .sort((a, b) => sumFn(b) - sumFn(a) || a.order - b.order)
                .slice(0, 24)
                .filter((r) => sumFn(r) > 0)
                .map((r) => r.label),
            ...cycEnds,
        ]);
    const topCallers = topEnd(
        (r) => r.outAdded + r.outRemoved + r.outModified,
        pairs.filter((p) => p.newCycle).map((p) => p.src),
    );
    const topTargets = topEnd(
        (r) => r.inAdded + r.inRemoved + r.inModified,
        pairs.filter((p) => p.newCycle).map((p) => p.dst),
    );

    return {
        view: 'RV1',
        baseRevision: captureAudit.baseRevision,
        headRevision: captureAudit.headRevision,
        commitsCount: captureAudit.commitsCount,
        folderDepth: FOLDER_DEPTH,
        totalFolders: everyFolderRow.length,
        captureAudit,
        edgeKinds: EDGE_KINDS,
        steps: RV1_STEPS,
        notes: [
            `Population: ${folderRows.length}${folderRows.length === everyFolderRow.length ? '' : ` of ${everyFolderRow.length}`} depth-${FOLDER_DEPTH} production folders (code category, test=false, generated=false${options.allFolders ? '' : '; only folders with link changes'}).`,
            `Links: ${changedEdges.length} changed cross-folder edges across ${pairs.length} directed folder pairs (${retainedUnchanged} retained unchanged).`,
        ],
        folders: folderRows,
        pairs,
        bipartite: {
            minChangedEdges: 8,
            callers: folderRows.filter((r) => topCallers.has(r.label)).map((r) => r.label),
            targets: folderRows.filter((r) => topTargets.has(r.label)).map((r) => r.label),
            ribbonPairs: pairs
                .filter((p) => topCallers.has(p.src) && topTargets.has(p.dst) && (p.totalChanged >= 8 || p.newCycle))
                .map((p) => ({ src: p.src, dst: p.dst })),
        },
        edges: changedEdges,
    };
}

// @topic decision-gate-extraction
export function buildQuietChangesFacts(data: ReviewViewsData): QuietChangesFacts {
    if (!data.decisions?.base || !data.decisions?.head) {
        throw new Error(
            'The report has no decisions.base/decisions.head section; rerun archlens-review on a capture with decision extraction.',
        );
    }
    const { captureAudit, canonPath, isProdNode, folderMeta, nodeById, childrenByOwner } = buildContext(data);
    const contractEdgesByTarget = new Map<string, number>();
    const unchangedCallersByTarget = new Map<string, number>();
    const prodCallersByTarget = new Map<string, number>();
    const testCallersByTarget = new Map<string, number>();
    const callerSitesByTarget = new Map<string, { file: string; line: number; caller: string; kind: EdgeKind }[]>();

    for (const e of data.review.edges) {
        const sn = nodeById.get(e.source);
        if (!sn) continue;
        if (e.changes?.contract === true) {
            contractEdgesByTarget.set(e.target, (contractEdgesByTarget.get(e.target) ?? 0) + 1);
        }
        if (CALLER_KINDS.has(e.kind)) {
            if (sn.status === 'unchanged') {
                unchangedCallersByTarget.set(e.target, (unchangedCallersByTarget.get(e.target) ?? 0) + 1);
                const ev = e.after?.evidence?.[0] ?? e.before?.evidence?.[0] ?? sn.location;
                const arr = callerSitesByTarget.get(e.target) ?? [];
                if (arr.length < 8) {
                    arr.push({
                        file: ev.file,
                        line: ev.line,
                        caller: sn.kind === 'file' ? '(file)' : sn.qualifiedName,
                        kind: e.kind,
                    });
                    callerSitesByTarget.set(e.target, arr);
                }
            }
            if (e.after) {
                if (sn.test) testCallersByTarget.set(e.target, (testCallersByTarget.get(e.target) ?? 0) + 1);
                else if (isProdNode(sn))
                    prodCallersByTarget.set(e.target, (prodCallersByTarget.get(e.target) ?? 0) + 1);
            }
        }
    }

    const baseFns = data.decisions.base.functions;
    const headFns = data.decisions.head.functions;
    const isCallableNode = (n: NodeDelta): boolean =>
        Boolean(CALLABLE_KINDS.has(n.kind) || n.callable || (baseFns[n.id] && headFns[n.id]));

    const rawUnits: Omit<QuietUnitFact, 'changeClass'>[] = [];
    const includedCallableOwners = new Set<string>();

    for (const n of data.review.nodes) {
        if (!isProdNode(n) || (!isCallableNode(n) && n.kind !== 'class')) continue;
        const cp = canonPath(n.file);
        const bf = baseFns[n.id];
        const hf = headFns[n.id];
        let [gatesAdded, gatesRemoved, gatesModified] = [0, 0, 0];
        let [guardedOpsChanged, writesChanged, throwsChanged, defaultsChanged] = [0, 0, 0, 0];
        let decisionShapeChanged = false;
        const details: UnitDetailFact[] = [];

        if (bf && hf) {
            for (const gd of gateDeltas(bf, hf)) {
                if (gd.status === 'unchanged') continue;
                if (gd.status === 'added') gatesAdded++;
                else if (gd.status === 'removed') gatesRemoved++;
                else gatesModified++;
                const g = (gd.after ?? gd.before)!;
                details.push({
                    kind: `gate:${gd.status}`,
                    file: g.location.file,
                    line: g.location.line,
                    text: clean(`${g.kind} (${g.condition.text})`),
                });
            }
            for (const od of operationDeltas(bf, hf)) {
                if (od.status === 'unchanged') continue;
                const op = (od.after ?? od.before)!;
                const guarded = (od.after?.guards?.length ?? 0) > 0 || (od.before?.guards?.length ?? 0) > 0;
                const isWrite = op.kind === 'write';
                const isThrow = op.kind === 'throw' || op.terminal === 'throw';
                if (guarded) guardedOpsChanged++;
                if (isWrite) writesChanged++;
                if (isThrow) throwsChanged++;
                if (isWrite || isThrow || guarded) {
                    const tag = isThrow ? 'throw' : isWrite ? 'write' : 'guardedOp';
                    details.push({
                        kind: `${tag}:${od.status}`,
                        file: op.location.file,
                        line: op.location.line,
                        text: clean(op.displayText ?? op.text),
                    });
                }
            }
            for (const idelt of inputDeltas(bf, hf)) {
                const bDef = idelt.before?.defaultValue?.text ?? null;
                const aDef = idelt.after?.defaultValue?.text ?? null;
                if (bDef !== aDef) {
                    defaultsChanged++;
                    const inp = (idelt.after ?? idelt.before)!;
                    details.push({
                        kind: `default:${idelt.status}`,
                        file: inp.location.file,
                        line: inp.location.line,
                        text: clean(`${inp.name}: ${bDef ?? 'none'} -> ${aDef ?? 'none'}`),
                    });
                }
            }
            decisionShapeChanged = !sameDecisionShape(bf, hf);
        }

        const gatesChanged = gatesAdded + gatesRemoved + gatesModified;
        const decisionChanged =
            gatesChanged + guardedOpsChanged + writesChanged + throwsChanged + defaultsChanged > 0 ||
            decisionShapeChanged;
        const publicSurface = Boolean(n.exported || (n.ownerId && nodeById.get(n.ownerId)?.exported));
        const contractEdges = contractEdgesByTarget.get(n.id) ?? 0;
        const apiChanged = n.status === 'modified' && n.apiChanged === true;
        const removedExport = n.status === 'removed' && Boolean(n.exported);
        const contractChanged = (apiChanged && (publicSurface || contractEdges > 0)) || removedExport;

        if (!decisionChanged && !contractChanged) continue;
        if (isCallableNode(n) && n.ownerId) includedCallableOwners.add(n.ownerId);

        const locNode = n.after ?? n.before ?? n;
        if (apiChanged) {
            details.push({
                kind: 'contract:apiChanged',
                file: locNode.location.file,
                line: locNode.location.line,
                text: clean(`${n.before?.signature ?? ''} -> ${n.after?.signature ?? ''}`),
            });
        }
        if (removedExport) {
            details.push({
                kind: 'contract:removedExport',
                file: locNode.location.file,
                line: locNode.location.line,
                text: clean(`removed export ${n.qualifiedName}: ${n.before?.signature ?? ''}`),
            });
        }
        for (const cs of callerSitesByTarget.get(n.id) ?? []) {
            details.push({
                kind: `caller:${cs.kind}`,
                file: cs.file,
                line: cs.line,
                text: clean(`unchanged caller ${cs.caller}`),
            });
        }

        rawUnits.push({
            id: n.id,
            name: n.qualifiedName,
            unitKind: n.kind === 'class' ? 'class' : n.kind,
            status: n.status,
            exported: publicSurface,
            folder: folderOf(cp, data),
            file: locNode.location.file,
            startLine: locNode.location.line,
            endLine: locNode.location.endLine,
            gatesAdded,
            gatesRemoved,
            gatesModified,
            gatesChanged,
            guardedOpsChanged,
            writesChanged,
            throwsChanged,
            defaultsChanged,
            decisionShapeChanged,
            decisionChanged,
            apiChanged,
            removedExport,
            contractChanged,
            contractEdges,
            unchangedCallers: unchangedCallersByTarget.get(n.id) ?? 0,
            prodCallers: prodCallersByTarget.get(n.id) ?? 0,
            testCallers: testCallersByTarget.get(n.id) ?? 0,
            details,
        });
    }

    const filteredUnits = rawUnits.filter((u) => {
        if (u.unitKind !== 'class' || u.removedExport || !includedCallableOwners.has(u.id)) return true;
        return (childrenByOwner.get(u.id) ?? []).some(
            (k) =>
                k.status === 'added' ||
                k.status === 'removed' ||
                (k.kind === 'property' && !k.callable && k.apiChanged === true),
        );
    });

    const classRank: Record<'quiet' | 'both' | 'contract', number> = { quiet: 0, both: 1, contract: 2 };
    const opSum = (u: Omit<QuietUnitFact, 'changeClass'>) =>
        u.gatesChanged + u.writesChanged + u.throwsChanged + u.defaultsChanged + u.guardedOpsChanged;
    const units: QuietUnitFact[] = filteredUnits
        .map((u) => ({
            ...u,
            changeClass: (u.decisionChanged && !u.contractChanged
                ? 'quiet'
                : u.decisionChanged
                  ? 'both'
                  : 'contract') as QuietUnitFact['changeClass'],
        }))
        .sort(
            (a, b) =>
                cmpCi(a.folder, b.folder) ||
                classRank[a.changeClass] - classRank[b.changeClass] ||
                opSum(b) - opSum(a) ||
                b.unchangedCallers - a.unchangedCallers ||
                cmpStr(a.file.toLowerCase(), b.file.toLowerCase()) ||
                a.startLine - b.startLine ||
                cmpStr(a.name, b.name),
        );

    const byFolder = new Map<string, QuietUnitFact[]>();
    for (const u of units) {
        const list = byFolder.get(u.folder) ?? [];
        list.push(u);
        byFolder.set(u.folder, list);
    }

    const allFolders: QuietFolderFact[] = [...folderMeta.keys()].sort(cmpCi).map((fl) => {
        const m = folderMeta.get(fl)!;
        const ulist = byFolder.get(fl) ?? [];
        const quietUnits = ulist.filter((u) => u.changeClass === 'quiet').length;
        const bothUnits = ulist.filter((u) => u.changeClass === 'both').length;
        const contractOnlyUnits = ulist.filter((u) => u.changeClass === 'contract').length;
        return {
            label: fl,
            area: fl.split('/')[0]!,
            baseFiles: m.baseFiles,
            headFiles: m.headFiles,
            changedFiles: m.changedFiles,
            changedLines: m.changedLines,
            modifiedDecls: m.modifiedDecls,
            totalUnits: ulist.length,
            quietUnits,
            bothUnits,
            contractOnlyUnits,
            decisionUnits: quietUnits + bothUnits,
            contractUnits: bothUnits + contractOnlyUnits,
            gateThrowDefaultDeltas: ulist.reduce((s, u) => s + u.gatesChanged + u.throwsChanged + u.defaultsChanged, 0),
            writeDeltas: ulist.reduce((s, u) => s + u.writesChanged, 0),
            guardedOpDeltas: ulist.reduce((s, u) => s + u.guardedOpsChanged, 0),
            removedExports: ulist.filter((u) => u.removedExport).length,
            unchangedCallers: ulist.reduce((s, u) => s + u.unchangedCallers, 0),
            untestedDecisionUnits: ulist.filter((u) => u.decisionChanged && u.testCallers === 0).length,
        };
    });

    const activeFolders = allFolders
        .filter((r) => r.totalUnits > 0)
        .sort(
            (a, b) =>
                b.quietUnits - a.quietUnits ||
                b.decisionUnits - a.decisionUnits ||
                b.totalUnits - a.totalUnits ||
                b.gateThrowDefaultDeltas - a.gateThrowDefaultDeltas ||
                cmpStr(a.label.toLowerCase(), b.label.toLowerCase()),
        );
    const scatterFolders = allFolders
        .filter((r) => r.changedFiles > 0 || r.totalUnits > 0)
        .sort(
            (a, b) =>
                b.quietUnits - a.quietUnits ||
                b.totalUnits - a.totalUnits ||
                b.changedLines - a.changedLines ||
                cmpStr(a.label.toLowerCase(), b.label.toLowerCase()),
        );
    const riskScore = (r: QuietFolderFact) => r.quietUnits * 3 + r.bothUnits * 2 + r.contractOnlyUnits;
    const t2Labelled = scatterFolders
        .slice()
        .sort(
            (a, b) =>
                riskScore(b) - riskScore(a) ||
                b.changedLines - a.changedLines ||
                cmpStr(a.label.toLowerCase(), b.label.toLowerCase()),
        )
        .slice(0, 15)
        .map((r) => r.label);
    const t3Labelled = activeFolders
        .slice()
        .sort(
            (a, b) =>
                b.totalUnits - a.totalUnits ||
                b.quietUnits - a.quietUnits ||
                cmpStr(a.label.toLowerCase(), b.label.toLowerCase()),
        )
        .slice(0, 15)
        .map((r) => r.label);

    const tracks: TrackSpec[] = [
        { key: 'decisionUnits', subKey: 'quietUnits', label: 'decision shifts', scale: 'sqrt' },
        { key: 'gateThrowDefaultDeltas', label: 'gate and throw deltas', scale: 'sqrt' },
        { key: 'writeDeltas', label: 'write deltas', scale: 'sqrt' },
        { key: 'contractUnits', subKey: 'removedExports', label: 'contract breaks', scale: 'sqrt' },
    ];

    return {
        view: 'RV2',
        baseRevision: captureAudit.baseRevision,
        headRevision: captureAudit.headRevision,
        commitsCount: captureAudit.commitsCount,
        decisionsPresent: true,
        folderDepth: FOLDER_DEPTH,
        tracks,
        notes: [
            `Population: ${units.length} changed production callables and classes across ${activeFolders.length}/${allFolders.length} folders.`,
        ],
        folders: activeFolders,
        allFolders,
        scatterFolders: scatterFolders.map((r) => r.label),
        t2Labelled,
        t3Labelled,
        units,
    };
}

function isConnectorResult(
    value: CoverageInput | ConnectorResult<CoverageInput> | undefined,
): value is ConnectorResult<CoverageInput> {
    return Boolean(value && typeof value === 'object' && 'connectorId' in value && 'checks' in value);
}

// @topic external-input-connectors
export function buildCoverageFacts(
    data: ReviewViewsData,
    coverageInput?: CoverageInput | ConnectorResult<CoverageInput>,
    options: { allowRevisionMismatch?: boolean } = {},
): CoverageFacts {
    const coverage = isConnectorResult(coverageInput) ? (coverageInput.facts ?? undefined) : coverageInput;
    const { captureAudit, headProdFiles } = buildContext(data);
    const headRev = captureAudit.headRevision;
    const covRev = extractCoverageRevision(coverage);
    const coverageMissing = !coverage;

    let coverageRevisionStatus: CoverageRevisionStatus = 'missing';
    if (!coverageMissing) {
        if (covRev && headRev && /^[0-9a-f]{7,40}$/i.test(headRev)) {
            const h = headRev.toLowerCase();
            if (h.startsWith(covRev) || covRev.startsWith(h)) {
                coverageRevisionStatus = 'matched';
            } else if (options.allowRevisionMismatch) {
                coverageRevisionStatus = 'mismatch';
            } else {
                throw new Error(
                    `Coverage revision ${covRev} does not match capture head revision ${headRev.slice(0, 9)}.`,
                );
            }
        } else {
            coverageRevisionStatus = 'unchecked';
        }
    }

    const events = orderedChainedHistory(data);
    const recentEvents = events.slice(-RECENT_COMMITS_WINDOW);
    const churnByPath = new Map<string, number>();
    for (const e of recentEvents) {
        for (const f of e.files) {
            if (headProdFiles.has(f.path)) {
                churnByPath.set(f.path, (churnByPath.get(f.path) ?? 0) + 1);
            }
        }
    }

    const covByPath: Map<string, IstanbulFileCoverage> = coverage
        ? resolveCoverageEntries(coverage, headProdFiles.keys())
        : new Map();

    const sortedHeadPaths = [...headProdFiles.keys()].sort(cmpCi);
    const files: CoverageFileFact[] = [];
    const agg = new Map<string, CoverageFolderFact>();
    const ensureAgg = (label: string): CoverageFolderFact => {
        let r = agg.get(label);
        if (!r) {
            r = {
                label,
                files: 0,
                notLoadedFiles: 0,
                lines: 0,
                untestedLines: 0,
                notLoadedLines: 0,
                coldBranches: 0,
                churn: 0,
            };
            agg.set(label, r);
        }
        return r;
    };

    for (const p of sortedHeadPaths) {
        const lines = headProdFiles.get(p)!;
        const folder = folderOf(p, data);
        const churn = churnByPath.get(p) ?? 0;
        const r = ensureAgg(folder);
        r.files += 1;
        r.lines += lines;
        r.churn += churn;

        if (coverageMissing) {
            files.push({
                path: p,
                folder,
                lines,
                status: 'missing',
                hits: null,
                branchArms: null,
                unhitBranchArms: null,
                churn,
            });
            continue;
        }

        const c = covByPath.get(p);
        if (!c) {
            r.notLoadedFiles += 1;
            r.notLoadedLines += lines;
            r.untestedLines += lines;
            files.push({
                path: p,
                folder,
                lines,
                status: 'not-loaded',
                hits: 0,
                branchArms: 0,
                unhitBranchArms: 0,
                churn,
            });
            continue;
        }

        const fVals = Object.values(c.f ?? {});
        const sVals = Object.values(c.s ?? {});
        const bVals = Object.values(c.b ?? {});
        const hits = fVals.length > 0 ? fVals.reduce((a, b) => a + b, 0) : sVals.reduce((a, b) => a + b, 0);
        const branchArms = bVals.reduce((a, arr) => a + arr.length, 0);
        const unhitBranchArms = bVals.reduce((a, arr) => a + arr.filter((v) => v === 0).length, 0);
        r.untestedLines += hits === 0 ? lines : 0;
        r.coldBranches += hits > 0 ? unhitBranchArms : 0;
        files.push({
            path: p,
            folder,
            lines,
            status: 'loaded',
            hits,
            branchArms,
            unhitBranchArms,
            churn,
        });
    }

    const rows = [...agg.values()].sort(
        (a, b) => b.lines - a.lines || cmpStr(a.label.toLowerCase(), b.label.toLowerCase()) || cmpStr(a.label, b.label),
    );
    const tracks: CoverageTrackSpec[] = coverageMissing
        ? [
              { key: 'lines', label: 'production lines', scale: 'sqrt' },
              { key: 'churn', label: 'recent churn', scale: 'linear' },
          ]
        : [
              { key: 'lines', label: 'production lines', scale: 'sqrt' },
              { key: 'untestedLines', label: 'zero-hit file lines', scale: 'sqrt' },
              { key: 'coldBranches', label: 'cold tested branches', scale: 'sqrt' },
              { key: 'churn', label: 'recent churn', scale: 'linear' },
          ];

    const notLoadedTotal = rows.reduce((s, r) => s + r.notLoadedFiles, 0);
    const revNote = coverageMissing
        ? 'Coverage: coverage missing (no coverage input via --inputs; showing production lines and recent churn only).'
        : coverageRevisionStatus === 'matched'
          ? `Coverage revision: matched (${covRev} matches capture head ${(headRev ?? '').slice(0, 9)}; ${notLoadedTotal} captured production files not loaded).`
          : coverageRevisionStatus === 'mismatch'
            ? `Coverage revision: mismatch (${covRev} does not match capture head ${(headRev ?? '').slice(0, 9)}; ${notLoadedTotal} captured production files not loaded).`
            : `Coverage revision: could not be checked against capture head ${(headRev ?? 'head').slice(0, 9)} (${notLoadedTotal} captured production files not loaded).`;

    return {
        view: 'V2',
        headRevision: headRev,
        coverageRevision: covRev,
        coverageRevisionStatus,
        coverageMissing,
        sortKey: 'lines_desc_then_label',
        recentCommitsWindow: RECENT_COMMITS_WINDOW,
        commitsCount: events.length,
        folderDepth: FOLDER_DEPTH,
        tracks,
        notes: [
            `Population: ${files.length} head production files in ${rows.length} depth-${FOLDER_DEPTH} folders at ${(headRev ?? 'head').slice(0, 9)}.`,
            revNote,
        ],
        rows,
        files,
    };
}

// @topic cochange-statistics
/**
 * Average-linkage (UPGMA) hierarchical clustering with Bar-Joseph (2001) optimal leaf ordering.
 * The ml-hclust package builds linkage trees in merge order and provides no optimal leaf ordering,
 * so UPGMA and dynamic-programming leaf seriation are implemented directly in TypeScript.
 */
export function optimalLeafOrderCluster(
    items: string[],
    dist: number[][],
    cutoff = CLUSTER_CUTOFF,
): { ordered: string[]; clusters: CoChangeCluster[]; orderIndices: number[] } {
    const n = items.length;
    if (n === 0) return { ordered: [], clusters: [], orderIndices: [] };
    if (n === 1) return { ordered: [items[0]!], clusters: [], orderIndices: [0] };

    const totalNodes = 2 * n - 1;
    const active = new Set<number>(Array.from({ length: n }, (_, i) => i));
    const size = new Array<number>(totalNodes).fill(1);
    const cDist = Array.from({ length: totalNodes }, () => new Float64Array(totalNodes));
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
            cDist[i]![j] = dist[i]![j]!;
        }
    }

    const merges: { left: number; right: number; dist: number; size: number }[] = [];
    for (let step = 0; step < n - 1; step++) {
        let bestU = -1;
        let bestV = -1;
        let bestD = Infinity;
        const nodes = [...active].sort((a, b) => a - b);
        for (let i = 0; i < nodes.length; i++) {
            const u = nodes[i]!;
            for (let j = i + 1; j < nodes.length; j++) {
                const v = nodes[j]!;
                const d = cDist[u]![v]!;
                if (d < bestD - 1e-12) {
                    bestD = d;
                    bestU = u;
                    bestV = v;
                }
            }
        }
        const id = n + step;
        const su = size[bestU]!;
        const sv = size[bestV]!;
        size[id] = su + sv;
        active.delete(bestU);
        active.delete(bestV);
        for (const w of active) {
            const dw = (su * cDist[bestU]![w]! + sv * cDist[bestV]![w]!) / (su + sv);
            cDist[id]![w] = dw;
            cDist[w]![id] = dw;
        }
        active.add(id);
        merges.push({ left: bestU, right: bestV, dist: bestD, size: su + sv });
    }

    const leaves = Array.from({ length: totalNodes }, (_, i) => (i < n ? [i] : ([] as number[])));
    const dp = new Map<number, { cost: number; order: number[] }>();
    const dpKey = (v: number, u: number, w: number): number => (v * n + u) * n + w;
    for (let i = 0; i < n; i++) {
        dp.set(dpKey(i, i, i), { cost: 0, order: [i] });
    }

    for (let step = 0; step < n - 1; step++) {
        const v = n + step;
        const { left: vl, right: vr } = merges[step]!;
        const L = leaves[vl]!;
        const R = leaves[vr]!;
        leaves[v] = [...L, ...R];
        for (const u of L) {
            for (const w of R) {
                let best1 = Infinity;
                let ord1: number[] | null = null;
                let best2 = Infinity;
                let ord2: number[] | null = null;
                for (const m of L) {
                    const leftEntry = dp.get(dpKey(vl, u, m));
                    const leftEntryRev = dp.get(dpKey(vl, m, u));
                    if (!leftEntry || !leftEntryRev) continue;
                    for (const k of R) {
                        const rightEntry = dp.get(dpKey(vr, k, w));
                        const rightEntryRev = dp.get(dpKey(vr, w, k));
                        if (!rightEntry || !rightEntryRev) continue;
                        const dmk = dist[m]![k]!;
                        const c1 = leftEntry.cost + dmk + rightEntry.cost;
                        if (c1 < best1 - 1e-12) {
                            best1 = c1;
                            ord1 = [...leftEntry.order, ...rightEntry.order];
                        }
                        const c2 = rightEntryRev.cost + dmk + leftEntryRev.cost;
                        if (c2 < best2 - 1e-12) {
                            best2 = c2;
                            ord2 = [...rightEntryRev.order, ...leftEntryRev.order];
                        }
                    }
                }
                dp.set(dpKey(v, u, w), { cost: best1, order: ord1! });
                dp.set(dpKey(v, w, u), { cost: best2, order: ord2! });
            }
        }
    }

    const root = totalNodes - 1;
    let bestCost = Infinity;
    let orderIndices: number[] = [];
    for (let u = 0; u < n; u++) {
        for (let w = 0; w < n; w++) {
            const entry = dp.get(dpKey(root, u, w));
            if (entry && entry.cost < bestCost - 1e-12) {
                bestCost = entry.cost;
                orderIndices = entry.order;
            }
        }
    }

    const parent = new Array<number>(totalNodes).fill(-1);
    for (let step = 0; step < n - 1; step++) {
        const m = merges[step]!;
        parent[m.left] = n + step;
        parent[m.right] = n + step;
    }
    const leafClusterId = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i++) {
        let cur = i;
        while (parent[cur]! !== -1) {
            const p = parent[cur]!;
            if (merges[p - n]!.dist <= cutoff + 1e-12) {
                cur = p;
            } else {
                break;
            }
        }
        leafClusterId[i] = cur;
    }

    const ordered = orderIndices.map((idx) => items[idx]!);
    const orderedClIds = orderIndices.map((idx) => leafClusterId[idx]!);
    const clusters: CoChangeCluster[] = [];
    let start = 0;
    for (let k = 1; k <= ordered.length; k++) {
        if (k === ordered.length || orderedClIds[k] !== orderedClIds[start]) {
            if (k - start >= 2) {
                clusters.push({
                    start,
                    end: k - 1,
                    folders: ordered.slice(start, k),
                });
            }
            start = k;
        }
    }

    return { ordered, clusters, orderIndices };
}

// @topic cochange-statistics
export function buildCoChangeFacts(data: ReviewViewsData): CoChangeFacts {
    if (!data.history?.events?.length) {
        throw new Error('The report has no history section; rerun archlens-review with --history.');
    }
    const { captureAudit, canonPath, isProdNode, isHistoryProdPath, headProdFiles, nodeById } = buildContext(data);
    const events = orderedChainedHistory(data);
    const foldersAlpha = [...new Set([...headProdFiles.keys()].map((p) => folderOf(p, data)))].sort(cmpCi);
    const fset = new Set(foldersAlpha);
    const commitSets = new Map<string, Set<number>>(foldersAlpha.map((fl) => [fl, new Set()]));

    events.forEach((e, k) => {
        for (const f of e.files) {
            if (!isHistoryProdPath(f.path)) continue;
            const fl = folderOf(f.path, data);
            if (fset.has(fl)) {
                commitSets.get(fl)!.add(k);
            }
        }
    });

    const act = foldersAlpha.filter((fn) => commitSets.get(fn)!.size > 0);
    const inact = foldersAlpha.filter((fn) => commitSets.get(fn)!.size === 0);
    const dist = Array.from({ length: act.length }, () => new Array<number>(act.length).fill(0));
    for (let i = 0; i < act.length; i++) {
        const a = commitSets.get(act[i]!)!;
        for (let j = i + 1; j < act.length; j++) {
            const b = commitSets.get(act[j]!)!;
            let inter = 0;
            for (const x of a) if (b.has(x)) inter++;
            const union = a.size + b.size - inter;
            const d = union === 0 ? 0 : 1 - inter / union;
            dist[i]![j] = d;
            dist[j]![i] = d;
        }
    }

    const { ordered: orderedAct, clusters } = optimalLeafOrderCluster(act, dist, CLUSTER_CUTOFF);
    const ordered = [...orderedAct, ...inact];

    const rtEdges = new Map<string, number>();
    for (const e of data.review.edges) {
        if (!e.after || TYPE_KINDS.has(e.after.kind)) continue;
        const sn = nodeById.get(e.source);
        const tn = nodeById.get(e.target);
        if (!sn || !tn || !isProdNode(sn) || !isProdNode(tn)) continue;
        const sf = folderOf(canonPath(sn.file), data);
        const tf = folderOf(canonPath(tn.file), data);
        if (sf === tf || !fset.has(sf) || !fset.has(tf)) continue;
        const [a, b] = cmpCi(sf, tf) <= 0 ? [sf, tf] : [tf, sf];
        const key = `${a}\0${b}`;
        rtEdges.set(key, (rtEdges.get(key) ?? 0) + 1);
    }

    const pairs: CoChangePairFact[] = [];
    for (let i = 0; i < foldersAlpha.length; i++) {
        const a = foldersAlpha[i]!;
        const ca = commitSets.get(a)!;
        for (let j = i + 1; j < foldersAlpha.length; j++) {
            const b = foldersAlpha[j]!;
            const cb = commitSets.get(b)!;
            let cochange = 0;
            for (const x of ca) if (cb.has(x)) cochange++;
            if (cochange === 0) continue;
            const runtimeLink = (rtEdges.get(`${a}\0${b}`) ?? 0) > 0;
            pairs.push({
                a,
                b,
                cochange,
                runtimeLink,
                coral: cochange >= CORAL_MIN_COMMITS && !runtimeLink,
            });
        }
    }

    return {
        view: 'V1',
        baseRevision: captureAudit.baseRevision,
        headRevision: captureAudit.headRevision,
        commitsCount: events.length,
        coralMinCommits: CORAL_MIN_COMMITS,
        clusterCutoff: CLUSTER_CUTOFF,
        folderDepth: FOLDER_DEPTH,
        steps: V1_STEPS,
        notes: [
            `Population: ${ordered.length} depth-${FOLDER_DEPTH} head production folders at ${(captureAudit.headRevision ?? 'head').slice(0, 9)}.`,
            `Co-change: shared commits across ${events.length} commits after chaining renames to newest paths.`,
            `Seriation: active folders ordered by optimal-leaf-ordered average-linkage clustering on Jaccard distance (cluster cutoff <= ${CLUSTER_CUTOFF}); inactive folders follow in path order.`,
        ],
        clusters,
        folders: ordered.map((fn) => ({ label: fn, activeCommits: commitSets.get(fn)!.size })),
        pairs,
    };
}
