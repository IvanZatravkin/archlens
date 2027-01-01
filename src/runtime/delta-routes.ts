// @feature runtime-profile-attribution

import type {
    RuntimeDeltaFolderFact,
    RuntimeDeltaRouteFact,
    RuntimeDeltaThreshold,
    RuntimeDeltaVerdict,
    RuntimeFacts,
} from './model';

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const cmpCi = (a: string, b: string): number => cmpStr(a.toLowerCase(), b.toLowerCase()) || cmpStr(a, b);
const roundShare4 = (v: number): number => Math.round(v * 10_000) / 10_000;

function classifyShareDelta(
    baseShare: number,
    headShare: number,
    threshold: RuntimeDeltaThreshold,
): RuntimeDeltaVerdict {
    const peak = Math.max(baseShare, headShare);
    if (peak < threshold.minShareFloor) return 'within-noise';
    const gate = Math.max(threshold.absFloor, threshold.relativeFactor * peak);
    const delta = headShare - baseShare;
    if (delta > gate) return 'hotter';
    if (delta < -gate) return 'cooler';
    return 'within-noise';
}

function verdictRank(verdict: RuntimeDeltaVerdict): number {
    return verdict === 'hotter' || verdict === 'cooler' ? 0 : 1;
}

// @topic source-map-runtime
export function snapshotRuntimeRoutes(head: RuntimeFacts): RuntimeDeltaRouteFact[] {
    return head.routes
        .map((r) => ({
            callerFolder: r.callerFolder,
            calleeFolder: r.calleeFolder,
            presence: 'snapshot' as const,
            verdict: 'snapshot' as const,
            baseShare: null,
            headShare: r.share,
            shareDelta: null,
            baseUnionMs: null,
            headUnionMs: r.unionMs,
            baseCalls: null,
            headCalls: r.calls,
            noImport: r.noImport,
        }))
        .sort(
            (a, b) =>
                b.headShare - a.headShare ||
                b.headUnionMs - a.headUnionMs ||
                cmpCi(a.callerFolder, b.callerFolder) ||
                cmpCi(a.calleeFolder, b.calleeFolder),
        );
}

// @topic source-map-runtime
export function snapshotRuntimeFolders(head: RuntimeFacts): RuntimeDeltaFolderFact[] {
    return head.folders
        .filter((f) => f.selfMs > 0 || (f.stackMs ?? 0) > 0)
        .map((f) => ({
            folder: f.folder,
            presence: 'snapshot' as const,
            verdict: 'snapshot' as const,
            baseSelfShare: null,
            headSelfShare: f.selfShare,
            selfShareDelta: null,
            baseSelfMs: null,
            headSelfMs: f.selfMs,
            ...(f.stackShare !== undefined
                ? { baseStackShare: null, headStackShare: f.stackShare, stackShareDelta: null }
                : {}),
            baseCalls: null,
            headCalls: f.calls ?? null,
        }))
        .sort((a, b) => b.headSelfShare - a.headSelfShare || b.headSelfMs - a.headSelfMs || cmpCi(a.folder, b.folder));
}

// @topic source-map-runtime
export function compareRuntimeRoutes(
    base: RuntimeFacts,
    head: RuntimeFacts,
    threshold: RuntimeDeltaThreshold,
): RuntimeDeltaRouteFact[] {
    const baseRoutes = new Map(base.routes.map((r) => [`${r.callerFolder}\0${r.calleeFolder}`, r]));
    const headRoutes = new Map(head.routes.map((r) => [`${r.callerFolder}\0${r.calleeFolder}`, r]));
    const routeKeys = new Set([...baseRoutes.keys(), ...headRoutes.keys()]);

    return [...routeKeys]
        .map((key) => {
            const b = baseRoutes.get(key);
            const h = headRoutes.get(key);
            const ref = (h ?? b)!;
            const baseShare = b?.share ?? 0;
            const headShare = h?.share ?? 0;
            const shareDelta = roundShare4(headShare - baseShare);
            return {
                callerFolder: ref.callerFolder,
                calleeFolder: ref.calleeFolder,
                presence: b && h ? ('both' as const) : h ? ('new' as const) : ('gone' as const),
                verdict: classifyShareDelta(baseShare, headShare, threshold),
                baseShare,
                headShare,
                shareDelta,
                baseUnionMs: b?.unionMs ?? 0,
                headUnionMs: h?.unionMs ?? 0,
                baseCalls: b?.calls ?? null,
                headCalls: h?.calls ?? null,
                noImport: ref.noImport,
            };
        })
        .sort(
            (a, b) =>
                verdictRank(a.verdict) - verdictRank(b.verdict) ||
                Math.abs(b.shareDelta!) - Math.abs(a.shareDelta!) ||
                Math.max(b.baseShare!, b.headShare) - Math.max(a.baseShare!, a.headShare) ||
                cmpCi(a.callerFolder, b.callerFolder) ||
                cmpCi(a.calleeFolder, b.calleeFolder),
        );
}

// @topic source-map-runtime
export function compareRuntimeFolders(
    base: RuntimeFacts,
    head: RuntimeFacts,
    threshold: RuntimeDeltaThreshold,
): RuntimeDeltaFolderFact[] {
    const baseFolders = new Map(base.folders.map((f) => [f.folder, f]));
    const headFolders = new Map(head.folders.map((f) => [f.folder, f]));
    const activeFolderKeys = new Set<string>();
    for (const f of [...base.folders, ...head.folders]) {
        if (f.selfMs > 0 || (f.stackMs ?? 0) > 0) activeFolderKeys.add(f.folder);
    }

    return [...activeFolderKeys]
        .map((folder) => {
            const b = baseFolders.get(folder);
            const h = headFolders.get(folder);
            const baseSelfShare = b?.selfShare ?? 0;
            const headSelfShare = h?.selfShare ?? 0;
            const selfShareDelta = roundShare4(headSelfShare - baseSelfShare);
            const hasStack = b?.stackShare !== undefined || h?.stackShare !== undefined;
            const baseStackShare = b?.stackShare ?? 0;
            const headStackShare = h?.stackShare ?? 0;
            return {
                folder,
                presence: b && h ? ('both' as const) : h ? ('new' as const) : ('gone' as const),
                verdict: classifyShareDelta(baseSelfShare, headSelfShare, threshold),
                baseSelfShare,
                headSelfShare,
                selfShareDelta,
                baseSelfMs: b?.selfMs ?? 0,
                headSelfMs: h?.selfMs ?? 0,
                ...(hasStack
                    ? {
                          baseStackShare,
                          headStackShare,
                          stackShareDelta: roundShare4(headStackShare - baseStackShare),
                      }
                    : {}),
                baseCalls: b?.calls ?? null,
                headCalls: h?.calls ?? null,
            };
        })
        .sort(
            (a, b) =>
                verdictRank(a.verdict) - verdictRank(b.verdict) ||
                Math.abs(b.selfShareDelta!) - Math.abs(a.selfShareDelta!) ||
                Math.max(b.baseSelfShare!, b.headSelfShare) - Math.max(a.baseSelfShare!, a.headSelfShare) ||
                cmpCi(a.folder, b.folder),
        );
}
