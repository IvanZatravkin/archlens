// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import { chainRenames } from './history';

const DEFAULT_FOLDER_DEPTH = 3;
const DEFAULT_NON_PROD_RE =
    /(?:^|\/)(?:tests?|__tests__|generated|__generated__)\/|\.(?:test|spec|e2e|pw|generated)\.[^/]*$/i;

type FolderBucket = {
    key: string;
    candidates: string[];
    idx: number;
};

function bucketForPath(file: string, roots: string[], depth: number): FolderBucket {
    const norm = file.replace(/\\/g, '/').replace(/^\.\//, '');
    const pkgRoot = roots.find((r) => norm === r || norm.startsWith(r + '/')) ?? '';
    const inner = pkgRoot ? norm.slice(pkgRoot.length + 1) : norm;
    const hasSrc = inner.startsWith('src/');
    const rel = hasSrc ? inner.slice(4) : inner;
    const sub = rel.split('/').slice(0, -1).slice(0, depth).join('/');
    const key = `${pkgRoot}\0${hasSrc ? '1' : '0'}\0${sub}`;

    let candidates: string[];
    if (!pkgRoot) {
        if (!sub) {
            candidates = hasSrc ? ['(root)', 'src'] : ['(root)'];
        } else {
            candidates = hasSrc ? [sub, `src/${sub}`] : [sub];
        }
    } else {
        const segs = pkgRoot.split('/');
        const suffixes = Array.from({ length: segs.length }, (_, k) => segs.slice(segs.length - 1 - k).join('/'));
        if (!sub) {
            candidates = ['(root)', ...suffixes, ...(hasSrc ? [`${pkgRoot}/src`] : [])];
        } else {
            candidates = [sub, ...suffixes.map((s) => `${s}/${sub}`), ...(hasSrc ? [`${pkgRoot}/src/${sub}`] : [])];
        }
    }
    return { key, candidates, idx: 0 };
}

function resolveBuckets(buckets: Map<string, FolderBucket>): Map<string, string> {
    while (true) {
        const byLabel = new Map<string, FolderBucket[]>();
        for (const b of buckets.values()) {
            const label = b.candidates[b.idx]!;
            const list = byLabel.get(label) ?? [];
            list.push(b);
            byLabel.set(label, list);
        }
        let advanced = false;
        for (const group of byLabel.values()) {
            if (group.length < 2) continue;
            for (const b of group) {
                if (b.idx + 1 < b.candidates.length) {
                    b.idx++;
                    advanced = true;
                }
            }
        }
        if (!advanced) break;
    }
    const resolved = new Map<string, string>();
    for (const [k, b] of buckets.entries()) {
        resolved.set(k, b.candidates[b.idx]!);
    }
    return resolved;
}

const folderCache = new WeakMap<object, Map<number, { resolved: Map<string, string>; usedLabels: Set<string> }>>();

// @topic cochange-statistics
export function orderedChainedHistory(data: Partial<ReviewViewsData>) {
    if (!data.history?.events?.length) return [];
    const sorted = data.history.events.slice().sort((a, b) => a.order - b.order);
    return chainRenames({ ...data.history, events: sorted }).events;
}

function collectReportPaths(data: Partial<ReviewViewsData>): string[] {
    const reviewFiles = data.review?.files ?? [];
    const artifacts = data.artifacts ?? [];
    const headCat = new Map(artifacts.map((a) => [a.path, a.category]));
    const baseCat = new Map(artifacts.map((a) => [a.previousPath ?? a.path, a.category]));
    const renameOldToNew = new Map<string, string>();
    const knownPaths = new Set<string>();
    const prodCanonPaths = new Set<string>();
    const out: string[] = [];

    for (const f of reviewFiles) {
        knownPaths.add(f.path);
        if (f.previousPath) {
            knownPaths.add(f.previousPath);
            if (f.previousPath !== f.path) renameOldToNew.set(f.previousPath, f.path);
        }
        if (artifacts.length > 0) {
            const bOk = Boolean(
                f.before && baseCat.get(f.before.path) === 'code' && !f.before.test && !f.before.generated,
            );
            const aOk = Boolean(f.after && headCat.get(f.after.path) === 'code' && !f.after.test && !f.after.generated);
            if ((bOk && !aOk && f.after) || (!aOk && !(bOk && !f.after))) continue;
        } else if ((f.after ?? f.before)?.test || (f.after ?? f.before)?.generated) {
            continue;
        }
        prodCanonPaths.add(f.path);
        out.push(f.path);
        if (f.previousPath && f.previousPath !== f.path) {
            out.push(f.previousPath);
        }
    }

    if (data.history?.events?.length) {
        const canonPath = (p: string): string => renameOldToNew.get(p) ?? p;
        const isHistoryProdPath = (p: string): boolean =>
            prodCanonPaths.has(canonPath(p)) ||
            (!knownPaths.has(p) && /\.(?:[cm]?tsx?|[cm]?jsx?)$/i.test(p) && !DEFAULT_NON_PROD_RE.test(p));
        for (const e of orderedChainedHistory(data)) {
            for (const f of e.files) {
                if (isHistoryProdPath(f.path)) out.push(f.path);
                if (f.previousPath && isHistoryProdPath(f.previousPath)) out.push(f.previousPath);
            }
        }
        for (const e of data.history.events) {
            for (const f of e.files) {
                if (isHistoryProdPath(f.path)) out.push(f.path);
                if (f.previousPath && isHistoryProdPath(f.previousPath)) out.push(f.previousPath);
            }
        }
    }

    return out;
}

/**
 * Resolves a file path to a depth-bounded folder label that is unique across module roots
 * (`data.moduleRoots`, `src/`, and the repository root), choosing the shortest unique form first.
 */
export function folderOf(file: string, data: Partial<ReviewViewsData>, depth = DEFAULT_FOLDER_DEPTH): string {
    const roots = (data.moduleRoots ?? []).filter(Boolean).sort((a, b) => b.length - a.length);
    const b = bucketForPath(file, roots, depth);
    if (!data || typeof data !== 'object' || (!data.review?.files?.length && !data.history?.events?.length)) {
        return b.candidates[0]!;
    }
    let byDepth = folderCache.get(data);
    if (!byDepth) {
        byDepth = new Map();
        folderCache.set(data, byDepth);
    }
    let entry = byDepth.get(depth);
    if (!entry) {
        const buckets = new Map<string, FolderBucket>();
        for (const p of collectReportPaths(data)) {
            const pb = bucketForPath(p, roots, depth);
            if (!buckets.has(pb.key)) buckets.set(pb.key, pb);
        }
        const resolved = resolveBuckets(buckets);
        entry = { resolved, usedLabels: new Set(resolved.values()) };
        byDepth.set(depth, entry);
    }
    const existing = entry.resolved.get(b.key);
    if (existing !== undefined) return existing;
    const chosen = b.candidates.find((c) => !entry.usedLabels.has(c)) ?? b.candidates[b.candidates.length - 1]!;
    entry.resolved.set(b.key, chosen);
    entry.usedLabels.add(chosen);
    return chosen;
}
