// @feature runtime-profile-attribution

import type { EdgeKind } from '../core/model';
import type { ReviewViewsData } from '../review/model';
import type {
    RuntimeAnalyzeInput,
    RuntimeBundleSpec,
    RuntimeCapturedGraph,
    RuntimeFacts,
    RuntimeFilePairFact,
    RuntimeFolderFact,
    RuntimeRouteFact,
    SourceMapLookup,
} from './model';
import { validateRuntimeFacts } from './validate';

const DEFAULT_FOLDER_DEPTH = 2;
const TYPE_KINDS = new Set<EdgeKind>(['type-import', 'type-reference']);

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const cmpCi = (a: string, b: string): number => cmpStr(a.toLowerCase(), b.toLowerCase()) || cmpStr(a, b);
const roundMs = (v: number): number => Math.round(v * 1000) / 1000;
const roundShare = (num: number, den: number): number =>
    den > 0 ? Math.min(1, Math.max(0, Math.round((num / den) * 10_000) / 10_000)) : 0;

function normalizePosix(raw: string): string {
    const cleaned = raw
        .replace(/\\/g, '/')
        .replace(/^file:\/\/\//i, '/')
        .replace(/^file:\/\//i, '');
    const leadingSlash = cleaned.startsWith('/');
    const stack: string[] = [];
    for (const seg of cleaned.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
            if (stack.length > 0 && stack[stack.length - 1] !== '..') {
                stack.pop();
            } else if (!leadingSlash) {
                stack.push('..');
            }
        } else {
            stack.push(seg);
        }
    }
    return (leadingSlash ? '/' : '') + stack.join('/');
}

function stripLeadingDots(p: string): string {
    return p.replace(/^(?:\.\.?\/)+/, '').replace(/^\/+/, '');
}

function isBuiltinUrl(url: string): boolean {
    if (!url) return true;
    return url.startsWith('node:') || url.startsWith('v8/') || url.startsWith('native ');
}

function stripUrlQueryAndHash(url: string): string {
    return url.split(/[?#]/, 1)[0]!.replace(/\\/g, '/');
}

function basenameOf(p: string): string {
    const idx = p.lastIndexOf('/');
    return idx >= 0 ? p.slice(idx + 1) : p;
}

// @topic source-map-runtime
/**
 * Default folder grouping for standalone `src/runtime` calls: strips a leading `src/` segment
 * and retains up to `depth` directory segments (or `(root)` for top-level files).
 */
export function defaultRuntimeFolderOf(file: string, depth = DEFAULT_FOLDER_DEPTH): string {
    const norm = file.replace(/\\/g, '/').replace(/^\.\//, '');
    const rel = norm.startsWith('src/') ? norm.slice(4) : norm;
    const dirs = rel.split('/').slice(0, -1).slice(0, depth);
    return dirs.length > 0 ? dirs.join('/') : '(root)';
}

// @topic source-map-runtime
/**
 * Extracts captured production files, non-type links, file hashes, and source texts
 * for either the `'head'` (default) or `'base'` revision of a `ReviewViewsData` report
 * without touching the filesystem.
 */
export function buildRuntimeGraphContext(
    data: ReviewViewsData,
    folderDepth = DEFAULT_FOLDER_DEPTH,
    folderOf?: (file: string) => string,
    side: 'head' | 'base' = 'head',
    subfolderOf?: (file: string) => string,
): RuntimeCapturedGraph {
    const isBase = side === 'base';
    const catByPath = new Map(data.artifacts.map((a) => [isBase ? (a.previousPath ?? a.path) : a.path, a.category]));
    const renameOldToNew = new Map<string, string>();
    if (!isBase) {
        for (const f of data.review.files) {
            if (f.previousPath && f.previousPath !== f.path) {
                renameOldToNew.set(f.previousPath, f.path);
            }
        }
    }
    const canon = (p: string): string => (isBase ? p : (renameOldToNew.get(p) ?? p));

    const capturedFiles = new Set<string>();
    const fileHashes: Record<string, string> = {};
    for (const f of data.review.files) {
        const info = isBase ? f.before : f.after;
        if (!info) continue;
        const ok =
            data.artifacts.length > 0
                ? catByPath.get(info.path) === 'code' && !info.test && !info.generated
                : !info.test && !info.generated;
        if (!ok) continue;
        capturedFiles.add(info.path);
        if (info.hash) fileHashes[info.path] = info.hash;
    }

    const nodeById = new Map(data.review.nodes.map((n) => [n.id, n]));
    const fileImportLinks = new Set<string>();
    for (const e of data.review.edges) {
        const sideEdge = isBase ? e.before : e.after;
        if (!sideEdge || TYPE_KINDS.has(sideEdge.kind)) continue;
        const sn = nodeById.get(e.source);
        const tn = nodeById.get(e.target);
        if (!sn || !tn) continue;
        const sf = canon(isBase ? (sn.before?.file ?? sn.file) : (sn.after?.file ?? sn.file));
        const tf = canon(isBase ? (tn.before?.file ?? tn.file) : (tn.after?.file ?? tn.file));
        if (!capturedFiles.has(sf) || !capturedFiles.has(tf)) continue;
        fileImportLinks.add(`${sf}\0${tf}`);
        if (sideEdge.kind === 'import' || sideEdge.kind === 'reexport') {
            for (const occ of sideEdge.occurrences ?? []) {
                const impl = occ.route?.implementationFile ? canon(occ.route.implementationFile) : undefined;
                if (impl && capturedFiles.has(impl)) {
                    fileImportLinks.add(`${sf}\0${impl}`);
                }
            }
        }
    }

    return {
        capturedFiles,
        fileImportLinks,
        folderOf: folderOf ?? ((file) => defaultRuntimeFolderOf(file, folderDepth)),
        subfolderOf: subfolderOf ?? ((file) => defaultRuntimeFolderOf(file, folderDepth + 1)),
        headRevision: isBase ? data.review.base.revision : data.review.head.revision,
        sourcesHead: isBase ? data.review.sources?.base : data.review.sources?.head,
        fileHashes,
    };
}

// @topic source-map-runtime
export function matchScriptUrl<T extends RuntimeBundleSpec>(url: string, bundles: readonly T[]): T | undefined {
    const clean = stripUrlQueryAndHash(url);
    if (!clean || isBuiltinUrl(clean)) return undefined;

    for (const b of bundles) {
        if (stripUrlQueryAndHash(b.url) === clean) return b;
    }
    let bestSuffix: T | undefined;
    let bestLen = 0;
    for (const b of bundles) {
        const bNorm = stripUrlQueryAndHash(b.url).replace(/^\.\//, '');
        if (bNorm && (clean.endsWith(`/${bNorm}`) || bNorm.endsWith(`/${clean}`))) {
            if (bNorm.length > bestLen) {
                bestLen = bNorm.length;
                bestSuffix = b;
            }
        }
    }
    if (bestSuffix) return bestSuffix;

    // Node capture copies build artifacts under bundle/ while cpuprofile URLs point to dist/ (or build/).
    let bestStripped: T | undefined;
    let bestStrippedKey = '';
    let strippedTied = false;
    for (const b of bundles) {
        const bSub = stripUrlQueryAndHash(b.url)
            .replace(/^\.\//, '')
            .replace(/^bundle\//, '');
        if (bSub && clean.endsWith(`/${bSub}`)) {
            if (bSub.length > bestStrippedKey.length) {
                bestStrippedKey = bSub;
                bestStripped = b;
                strippedTied = false;
            } else if (bSub.length === bestStrippedKey.length && bSub !== bestStrippedKey) {
                strippedTied = true;
            }
        }
    }
    if (bestStripped && !strippedTied) return bestStripped;

    const base = basenameOf(clean);
    if (!base) return undefined;
    const baseMatches = bundles.filter((b) => basenameOf(stripUrlQueryAndHash(b.url)) === base);
    return baseMatches.length === 1 ? baseMatches[0] : undefined;
}

// @topic source-map-runtime
export type SourceResolution =
    | { kind: 'captured'; file: string }
    | { kind: 'ambiguous'; rawSource: string }
    | { kind: 'external' };

// @topic source-map-runtime
/**
 * Resolves a source-map `originalSource` path against `capturedFiles`, stripping `sourceRoot`
 * when present, filtering third-party/bundler paths, and dropping ambiguous suffix matches.
 */
export function resolveOriginalSource(
    rawSource: string,
    capturedFiles: ReadonlySet<string>,
    sourceRoot?: string,
): SourceResolution {
    if (!rawSource) return { kind: 'external' };
    const norm = normalizePosix(rawSource);
    if (
        !norm ||
        norm.startsWith('node:') ||
        norm.startsWith('webpack/') ||
        norm.includes('/webpack/runtime/') ||
        norm.startsWith('node_modules/') ||
        norm.includes('/node_modules/')
    ) {
        return { kind: 'external' };
    }

    let candidate = norm;
    if (sourceRoot) {
        const rootNorm = normalizePosix(sourceRoot).replace(/\/+$/, '');
        if (rootNorm) {
            if (candidate.startsWith(`${rootNorm}/`)) {
                candidate = candidate.slice(rootNorm.length + 1);
            } else {
                const marker = `/${rootNorm.replace(/^\/+/, '')}/`;
                const idx = candidate.indexOf(marker);
                if (idx >= 0) {
                    candidate = candidate.slice(idx + marker.length);
                }
            }
        }
    }

    const stripped = stripLeadingDots(candidate);
    if (capturedFiles.has(stripped)) {
        return { kind: 'captured', file: stripped };
    }

    // Build path contains an arbitrary prefix before a captured repo-relative path (e.g. .worktrees/<name>/src/...).
    let bestPrefixMatch: string | undefined;
    let bestLen = 0;
    let prefixTied = false;
    for (const cf of capturedFiles) {
        if (norm.endsWith(`/${cf}`) || stripped.endsWith(`/${cf}`)) {
            if (cf.length > bestLen) {
                bestLen = cf.length;
                bestPrefixMatch = cf;
                prefixTied = false;
            } else if (cf.length === bestLen && cf !== bestPrefixMatch) {
                prefixTied = true;
            }
        }
    }
    if (prefixTied) return { kind: 'ambiguous', rawSource };
    if (bestPrefixMatch) return { kind: 'captured', file: bestPrefixMatch };

    // Relative source path is a suffix of captured paths (e.g. "utils/index.ts" matching two packages).
    const suffixMatches: string[] = [];
    for (const cf of capturedFiles) {
        if (cf === stripped || cf.endsWith(`/${stripped}`)) {
            suffixMatches.push(cf);
        }
    }
    if (suffixMatches.length === 1) return { kind: 'captured', file: suffixMatches[0]! };
    if (suffixMatches.length > 1) return { kind: 'ambiguous', rawSource };
    return { kind: 'external' };
}

function buildLineStarts(text: string): number[] {
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) starts.push(i + 1);
    }
    return starts;
}

function offsetToLineCol(lineStarts: number[], offset: number): { line0: number; col0: number } {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid]! <= offset) lo = mid;
        else hi = mid - 1;
    }
    return { line0: lo, col0: Math.max(0, offset - lineStarts[lo]!) };
}

type FrameInfo = { kind: 'captured'; file: string; line?: number } | { kind: 'external' } | { kind: 'unmapped' };

function resolveFrame(
    url: string,
    line0: number,
    col0: number,
    bundles: readonly RuntimeBundleSpec[],
    sourceMapLookup: SourceMapLookup,
    capturedFiles: ReadonlySet<string>,
    sourceRoot: string | undefined,
    ambiguousSet: Set<string>,
    unmappedUrls: Set<string>,
): FrameInfo {
    if (!url || isBuiltinUrl(url) || line0 < 0 || col0 < 0) {
        return { kind: 'external' };
    }
    const bundle = matchScriptUrl(url, bundles);
    if (!bundle) {
        unmappedUrls.add(stripUrlQueryAndHash(url));
        return { kind: 'unmapped' };
    }
    if (!bundle.hasSourceMap) {
        return { kind: 'unmapped' };
    }
    const mapped = sourceMapLookup(url, line0, col0);
    if (!mapped?.originalSource) {
        return { kind: 'external' };
    }
    const res = resolveOriginalSource(mapped.originalSource, capturedFiles, sourceRoot);
    if (res.kind === 'ambiguous') {
        ambiguousSet.add(res.rawSource);
        return { kind: 'external' };
    }
    if (res.kind === 'external') {
        return { kind: 'external' };
    }
    const line = mapped.originalLine !== undefined && mapped.originalLine >= 0 ? mapped.originalLine + 1 : undefined;
    return { kind: 'captured', file: res.file, line };
}

// @topic source-map-runtime
export function analyzeRuntimeProfile(input: RuntimeAnalyzeInput): RuntimeFacts {
    const folderDepth = input.folderDepth ?? DEFAULT_FOLDER_DEPTH;
    const folderOf = input.graph.folderOf ?? ((file: string) => defaultRuntimeFolderOf(file, folderDepth));
    const subfolderOf = input.graph.subfolderOf ?? ((file: string) => defaultRuntimeFolderOf(file, folderDepth + 1));
    const { cpuProfile, coverage, bundles, sourceMapLookup, graph, sourceRoot } = input;

    const folderImportLinks = new Set<string>();
    for (const key of graph.fileImportLinks) {
        const sep = key.indexOf('\0');
        if (sep <= 0) continue;
        const sf = folderOf(key.slice(0, sep));
        const tf = folderOf(key.slice(sep + 1));
        folderImportLinks.add(`${sf}\0${tf}`);
    }

    const parentById = new Map<number, number>();
    for (const n of cpuProfile.nodes) {
        for (const childId of n.children ?? []) {
            parentById.set(childId, n.id);
        }
    }

    const ambiguousSet = new Set<string>();
    const unmappedUrls = new Set<string>();
    const frameById = new Map<number, FrameInfo>();
    for (const n of cpuProfile.nodes) {
        const cf = n.callFrame;
        frameById.set(
            n.id,
            resolveFrame(
                cf.url ?? '',
                cf.lineNumber,
                cf.columnNumber,
                bundles,
                sourceMapLookup,
                graph.capturedFiles,
                sourceRoot,
                ambiguousSet,
                unmappedUrls,
            ),
        );
    }

    const modulesWithSubfolders = new Set<string>();
    const checkSub = (file: string) => {
        const m = folderOf(file);
        if (subfolderOf(file) !== m) modulesWithSubfolders.add(m);
    };
    for (const file of graph.capturedFiles) checkSub(file);
    for (const fi of frameById.values()) {
        if (fi.kind === 'captured') checkSub(fi.file);
    }
    const unitOf = (file: string): string => {
        const m = folderOf(file);
        const s = subfolderOf(file);
        if (s !== m) return s;
        return modulesWithSubfolders.has(m) ? `${m}/(files)` : m;
    };

    // Sample duration: delta to the next sample, with the last sample keeping its own delta.
    const msByNode = new Map<number, number>();
    let totalMs = 0;
    for (let i = 0; i < cpuProfile.samples.length; i++) {
        const id = cpuProfile.samples[i]!;
        const rawDelta = cpuProfile.timeDeltas[i + 1] ?? cpuProfile.timeDeltas[i] ?? 0;
        const d = Math.max(0, rawDelta / 1000);
        msByNode.set(id, (msByNode.get(id) ?? 0) + d);
        totalMs += d;
    }

    let leafCapturedMs = 0;
    let leafExternalMs = 0;
    let leafUnmappedMs = 0;
    let srcStackMs = 0;

    const folderSelfMs = new Map<string, number>();
    const folderStackMs = new Map<string, number>();
    const unitSelfMs = new Map<string, number>();
    const unitStackMs = new Map<string, number>();
    const filePairData = new Map<
        string,
        { callerFile: string; calleeFile: string; unionMs: number; line?: number; lineMs: number }
    >();
    const routeData = new Map<
        string,
        {
            callerFolder: string;
            calleeFolder: string;
            unionMs: number;
            callees: Set<string>;
            pairs: Set<string>;
            landings: Map<string, number>;
        }
    >();

    for (const [nodeId, w] of msByNode.entries()) {
        const leaf = frameById.get(nodeId) ?? { kind: 'external' };
        if (leaf.kind === 'captured') {
            leafCapturedMs += w;
            const lf = folderOf(leaf.file);
            folderSelfMs.set(lf, (folderSelfMs.get(lf) ?? 0) + w);
            const lu = unitOf(leaf.file);
            unitSelfMs.set(lu, (unitSelfMs.get(lu) ?? 0) + w);
        } else if (leaf.kind === 'unmapped') {
            leafUnmappedMs += w;
        } else {
            leafExternalMs += w;
        }

        const frames: { file: string; line?: number }[] = [];
        const visited = new Set<number>();
        for (let cur: number | undefined = nodeId; cur !== undefined && !visited.has(cur); cur = parentById.get(cur)) {
            visited.add(cur);
            const info = frameById.get(cur);
            if (info?.kind === 'captured') {
                if (frames.length === 0 || frames[frames.length - 1]!.file !== info.file) {
                    frames.push({ file: info.file, line: info.line });
                }
            }
        }
        if (frames.length === 0) continue;

        srcStackMs += w;
        const stackFolders = new Set<string>();
        const stackUnits = new Set<string>();
        for (const fr of frames) {
            stackFolders.add(folderOf(fr.file));
            stackUnits.add(unitOf(fr.file));
        }
        for (const fl of stackFolders) {
            folderStackMs.set(fl, (folderStackMs.get(fl) ?? 0) + w);
        }
        for (const su of stackUnits) {
            unitStackMs.set(su, (unitStackMs.get(su) ?? 0) + w);
        }

        const seenPairs = new Set<string>();
        const seenRoutes = new Set<string>();
        const seenLandings = new Set<string>();
        for (let i = 0; i + 1 < frames.length; i++) {
            const callee = frames[i]!;
            const caller = frames[i + 1]!;
            if (callee.file === caller.file) continue;

            const pairKey = `${caller.file}\0${callee.file}`;
            if (!seenPairs.has(pairKey)) {
                seenPairs.add(pairKey);
                let rec = filePairData.get(pairKey);
                if (!rec) {
                    rec = {
                        callerFile: caller.file,
                        calleeFile: callee.file,
                        unionMs: 0,
                        line: caller.line,
                        lineMs: caller.line !== undefined ? w : -1,
                    };
                    filePairData.set(pairKey, rec);
                } else if (caller.line !== undefined && w > rec.lineMs) {
                    rec.line = caller.line;
                    rec.lineMs = w;
                }
                rec.unionMs += w;
            }

            const callerFolder = folderOf(caller.file);
            const calleeFolder = folderOf(callee.file);
            if (callerFolder !== calleeFolder) {
                const routeKey = `${callerFolder}\0${calleeFolder}`;
                let rt = routeData.get(routeKey);
                if (!rt) {
                    rt = {
                        callerFolder,
                        calleeFolder,
                        unionMs: 0,
                        callees: new Set(),
                        pairs: new Set(),
                        landings: new Map(),
                    };
                    routeData.set(routeKey, rt);
                }
                rt.callees.add(callee.file);
                rt.pairs.add(pairKey);
                if (!seenRoutes.has(routeKey)) {
                    seenRoutes.add(routeKey);
                    rt.unionMs += w;
                }
                const calleeUnit = unitOf(callee.file);
                const landingKey = `${routeKey}\0${calleeUnit}`;
                if (!seenLandings.has(landingKey)) {
                    seenLandings.add(landingKey);
                    rt.landings.set(calleeUnit, (rt.landings.get(calleeUnit) ?? 0) + w);
                }
            }
        }
    }

    const coverageMissing = !coverage;
    const callsByFile = new Map<string, number>();
    if (coverage) {
        const lineStartsCache = new Map<string, number[]>();
        for (const script of coverage.result) {
            if (!script.url || isBuiltinUrl(script.url)) continue;
            const bundle = matchScriptUrl(script.url, bundles);
            if (!bundle) {
                unmappedUrls.add(stripUrlQueryAndHash(script.url));
                continue;
            }
            if (!bundle.hasSourceMap || bundle.text === undefined) continue;
            let starts = lineStartsCache.get(bundle.url);
            if (!starts) {
                starts = buildLineStarts(bundle.text);
                lineStartsCache.set(bundle.url, starts);
            }
            for (const fn of script.functions) {
                const r0 = fn.ranges[0];
                if (!r0 || !(r0.count > 0)) continue;
                const { line0, col0 } = offsetToLineCol(starts, r0.startOffset);
                const mapped = sourceMapLookup(script.url, line0, col0);
                if (!mapped?.originalSource) continue;
                const res = resolveOriginalSource(mapped.originalSource, graph.capturedFiles, sourceRoot);
                if (res.kind === 'ambiguous') {
                    ambiguousSet.add(res.rawSource);
                    continue;
                }
                if (res.kind !== 'captured') continue;
                callsByFile.set(res.file, (callsByFile.get(res.file) ?? 0) + r0.count);
            }
        }
    }

    const unmappedScripts = bundles.filter((b) => !b.hasSourceMap).length + unmappedUrls.size;
    const ambiguousSources = ambiguousSet.size;

    const callsByFolder = new Map<string, number>();
    const callsByUnit = new Map<string, number>();
    if (!coverageMissing) {
        for (const file of graph.capturedFiles) {
            const fl = folderOf(file);
            const u = unitOf(file);
            const c = callsByFile.get(file) ?? 0;
            callsByFolder.set(fl, (callsByFolder.get(fl) ?? 0) + c);
            callsByUnit.set(u, (callsByUnit.get(u) ?? 0) + c);
        }
    }

    const routes: RuntimeRouteFact[] = [...routeData.values()]
        .map((rt) => {
            let calls: number | null = null;
            if (!coverageMissing) {
                let sum = 0;
                for (const callee of rt.callees) sum += callsByFile.get(callee) ?? 0;
                calls = sum;
            }
            return {
                callerFolder: rt.callerFolder,
                calleeFolder: rt.calleeFolder,
                unionMs: roundMs(rt.unionMs),
                share: roundShare(rt.unionMs, srcStackMs),
                calls,
                noImport: !folderImportLinks.has(`${rt.callerFolder}\0${rt.calleeFolder}`),
                filePairs: rt.pairs.size,
                landings: [...rt.landings.entries()]
                    .map(([folder, ms]) => ({
                        folder,
                        unionMs: roundMs(ms),
                        share: roundShare(ms, srcStackMs),
                    }))
                    .sort((a, b) => b.unionMs - a.unionMs || b.share - a.share || cmpCi(a.folder, b.folder)),
            };
        })
        .sort(
            (a, b) =>
                b.unionMs - a.unionMs ||
                b.share - a.share ||
                cmpCi(a.callerFolder, b.callerFolder) ||
                cmpCi(a.calleeFolder, b.calleeFolder),
        );

    const allFolders = new Set<string>();
    const allUnits = new Set<string>();
    for (const file of graph.capturedFiles) {
        allFolders.add(folderOf(file));
        allUnits.add(unitOf(file));
    }
    for (const fl of folderSelfMs.keys()) allFolders.add(fl);
    for (const fl of folderStackMs.keys()) allFolders.add(fl);
    for (const u of unitSelfMs.keys()) allUnits.add(u);
    for (const u of unitStackMs.keys()) allUnits.add(u);

    const buildFolderFacts = (
        keys: Iterable<string>,
        selfMap: Map<string, number>,
        stackMap: Map<string, number>,
        callsMap: Map<string, number>,
    ): RuntimeFolderFact[] =>
        [...keys]
            .map((folder) => {
                const selfMs = selfMap.get(folder) ?? 0;
                const stackMs = stackMap.get(folder) ?? 0;
                return {
                    folder,
                    selfMs: roundMs(selfMs),
                    selfShare: roundShare(selfMs, srcStackMs),
                    stackMs: roundMs(stackMs),
                    stackShare: roundShare(stackMs, srcStackMs),
                    calls: coverageMissing ? null : (callsMap.get(folder) ?? 0),
                };
            })
            .sort((a, b) => b.selfMs - a.selfMs || (b.stackMs ?? 0) - (a.stackMs ?? 0) || cmpCi(a.folder, b.folder));

    const folders = buildFolderFacts(allFolders, folderSelfMs, folderStackMs, callsByFolder);
    const subfolders = buildFolderFacts(allUnits, unitSelfMs, unitStackMs, callsByUnit);

    const filePairs: RuntimeFilePairFact[] = [...filePairData.values()]
        .map((fp) => {
            const fact: RuntimeFilePairFact = {
                callerFile: fp.callerFile,
                calleeFile: fp.calleeFile,
                callerFolder: folderOf(fp.callerFile),
                calleeFolder: folderOf(fp.calleeFile),
                unionMs: roundMs(fp.unionMs),
                share: roundShare(fp.unionMs, srcStackMs),
                calls: coverageMissing ? null : (callsByFile.get(fp.calleeFile) ?? 0),
                noImport: !graph.fileImportLinks.has(`${fp.callerFile}\0${fp.calleeFile}`),
            };
            if (fp.line !== undefined && fp.line >= 1) fact.line = fp.line;
            return fact;
        })
        .sort(
            (a, b) =>
                b.unionMs - a.unionMs ||
                b.share - a.share ||
                cmpCi(a.callerFile, b.callerFile) ||
                cmpCi(a.calleeFile, b.calleeFile),
        );

    const breakdown = {
        totalMs: roundMs(totalMs),
        capturedMs: roundMs(leafCapturedMs),
        externalMs: roundMs(leafExternalMs),
        unmappedMs: roundMs(leafUnmappedMs),
        capturedShare: roundShare(leafCapturedMs, totalMs),
        externalShare: roundShare(leafExternalMs, totalMs),
        unmappedShare: roundShare(leafUnmappedMs, totalMs),
    };

    const pct = (share: number) => `${(share * 100).toFixed(1)}%`;
    const stackCapturedShare = roundShare(srcStackMs, totalMs);
    const statusLines: string[] = [...(input.statusLines ?? [])];
    if (coverageMissing && !statusLines.some((l) => l.toLowerCase().includes('coverage'))) {
        statusLines.push('Missing input: coverage.json (calls missing; showing CPU time only).');
    }
    if (ambiguousSources > 0) {
        statusLines.push(
            `Ambiguous sources: ${ambiguousSources} source-map ${ambiguousSources === 1 ? 'entry' : 'entries'} matched multiple captured files and ${ambiguousSources === 1 ? 'was' : 'were'} dropped.`,
        );
    }
    statusLines.push(
        `Window: in this window, ${pct(breakdown.capturedShare)} captured leaf (${pct(stackCapturedShare)} captured on stack), ${pct(breakdown.externalShare)} external/libraries, ${pct(breakdown.unmappedShare)} unmapped (${unmappedScripts} unmapped ${unmappedScripts === 1 ? 'script' : 'scripts'}).`,
    );

    const facts: RuntimeFacts = {
        schemaVersion: 1,
        view: 'runtime-routes',
        folderDepth,
        coverageMissing,
        unmappedScripts,
        ambiguousSources,
        breakdown,
        routes,
        folders,
        subfolders,
        filePairs,
        statusLines,
    };
    if (graph.headRevision !== undefined) facts.headRevision = graph.headRevision;
    if (input.profileRevision !== undefined) facts.profileRevision = input.profileRevision;
    if (input.command !== undefined && input.command.trim()) facts.command = input.command.trim();
    if (input.chromeVersion !== undefined && input.chromeVersion.trim()) {
        facts.chromeVersion = input.chromeVersion.trim();
    }

    return validateRuntimeFacts(facts);
}
