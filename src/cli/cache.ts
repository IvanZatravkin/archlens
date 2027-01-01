import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CachedStorePayload, StoreCache } from 'arch-engine/engine';
import { assertCacheDirectoryOutsideRoots, diskStoreCache, storeCacheFileName } from 'arch-engine/snapshot';
import { cacheContentIdentity } from '../core/cache-identity';
import type { Config } from '../core/model';
import { READONLY_GIT_FLAGS, readonlyGitEnv } from '../core/snapshots';
import type { ReviewViewsData } from '../review/model';
import { readReviewReport, writeReviewReport } from '../review/stored';

const DEFAULT_MAX_ENGINE_BYTES = 2 * 1024 ** 3;
const DEFAULT_MAX_BUNDLE_ENTRIES = 8;
const MAX_FACTS_CACHE_BYTES = 32 * 1024 ** 2;
const ORPHAN_STORE_TMP_RE = /^\..+\.(\d+)\.\d+\.tmp$/;
const FACTS_TMP_PID_RE = /^\.facts-(\d+)-[0-9a-f-]+\.tmp$/i;
const BUNDLE_TMP_PID_RE = /^\.tmp-(?:old-)?(\d+)-/;
const REFERENCED_FILE_KEYS = new Set(['path', 'file', 'cpuProfilePath', 'coveragePath', 'bundlePath', 'sourceMapPath']);

// @topic disk-cache-envelope
export interface ResolveCacheLayoutOptions {
    cacheDir?: string;
    noCache?: boolean;
    repo?: string;
    review?: string;
    cwd?: string;
    contentIdentity?: string | undefined;
    warn?: (message: string) => void;
    env?: NodeJS.ProcessEnv;
}

// @topic disk-cache-envelope
export interface CacheLayout {
    readonly enabled: boolean;
    readonly disabledReason?: 'no-cache' | 'no-content-identity';
    readonly cacheRoot?: string;
    readonly contentId?: string;
    readonly engineDir?: string;
    readonly bundleDir?: string;
    readonly cacheRepositoryRoot: string;
    readonly excludeRoots: readonly string[];
    readonly fallbackUsed: boolean;
}

// @topic disk-cache-envelope
export interface PruneStats {
    prunedStores: number;
    prunedBundles: number;
    prunedTempEntries: number;
    engineCount: number;
    bundleCount: number;
    totalBytes: number;
}

// @topic disk-cache-envelope
export interface CacheRunStats {
    storeHits: number;
    storeMisses: number;
    storeWrites: number;
    bundleHits: number;
    bundleMisses: number;
    bundleWrites: number;
    activeStoreFiles: Set<string>;
    activeBundleDirs: Set<string>;
    pruned?: PruneStats;
}

// @topic disk-cache-envelope
export interface DeferredStoreCacheSummary {
    hits: number;
    misses: number;
    activeKeys: string[];
    pendingKeys: string[];
}

// @topic disk-cache-envelope
export interface DeferredStoreCacheFlush {
    writtenKeys: string[];
    errors: Array<{ key: string; message: string }>;
}

// @topic disk-cache-envelope
export interface DeferredStoreCache {
    cache: StoreCache;
    summary(): DeferredStoreCacheSummary;
    flush(keys: readonly string[]): DeferredStoreCacheFlush;
}

// @topic disk-cache-envelope
export interface BundleKeyInput {
    baseRevision: string;
    headRevision: string;
    config: Config;
    allowRevisionMismatch: boolean;
    repoTitle: string;
    inputsPath?: string;
    inputsBasePath?: string;
}

// @topic disk-cache-envelope
export interface PruneCacheOptions {
    maxEngineBytes?: number;
    maxBundleEntries?: number;
    stats?: CacheRunStats;
    env?: NodeJS.ProcessEnv;
}

// @topic disk-cache-envelope
export function createCacheRunStats(): CacheRunStats {
    return {
        storeHits: 0,
        storeMisses: 0,
        storeWrites: 0,
        bundleHits: 0,
        bundleMisses: 0,
        bundleWrites: 0,
        activeStoreFiles: new Set(),
        activeBundleDirs: new Set(),
    };
}

function sha256Hex(value: string | Buffer): string {
    return createHash('sha256').update(value).digest('hex');
}

// @topic git-revision-capture
export function gitTopLevel(target: string): string | undefined {
    try {
        const out = execFileSync('git', [...READONLY_GIT_FLAGS, '-C', target, 'rev-parse', '--show-toplevel'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 10_000,
            env: readonlyGitEnv(),
        }).trim();
        return out ? path.resolve(out) : undefined;
    } catch {
        return undefined;
    }
}

// @topic git-revision-capture
/** Collects resolved directories and enclosing Git roots for all analysed `--repo` / `--dir` targets. */
export function collectAnalysedTargetRoots(targets: readonly (string | undefined)[]): string[] {
    const roots = new Set<string>();
    for (const target of targets) {
        if (!target) continue;
        const abs = path.resolve(target);
        roots.add(abs);
        const top = gitTopLevel(abs);
        if (top) roots.add(top);
    }
    return [...roots];
}

function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === 'EPERM';
    }
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
    if (!raw || !/^\d+$/.test(raw.trim())) return undefined;
    const value = Number(raw.trim());
    return Number.isSafeInteger(value) ? value : undefined;
}

function defaultCacheRoot(env: NodeJS.ProcessEnv): string {
    const explicit = env.ARCHLENS_CACHE_DIR?.trim();
    if (explicit) return explicit;
    const xdg = env.XDG_CACHE_HOME?.trim();
    if (xdg) return path.join(xdg, 'arch-lens');
    return path.join(os.homedir(), '.cache', 'arch-lens');
}

function collectReferencedManifestPaths(value: unknown, out: Set<string>): void {
    if (Array.isArray(value)) {
        for (const item of value) collectReferencedManifestPaths(item, out);
        return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (REFERENCED_FILE_KEYS.has(key) && typeof entry === 'string' && entry.trim()) {
            out.add(entry);
        } else if (entry !== null && typeof entry === 'object') {
            collectReferencedManifestPaths(entry, out);
        }
    }
}

function hashManifestAndReferences(manifestPath: string | undefined): unknown {
    if (!manifestPath) return null;
    const absManifest = path.resolve(manifestPath);
    const visited = new Set<string>();

    const inspectFile = (filePath: string, includeNestedRefs: boolean): unknown => {
        const resolved = path.resolve(filePath);
        if (visited.has(resolved)) return { ref: resolved, cycle: true };
        visited.add(resolved);
        let bytes: Buffer;
        try {
            if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
                return { path: resolved, missing: true };
            }
            bytes = fs.readFileSync(resolved);
        } catch {
            return { path: resolved, unreadable: true };
        }
        const entryDigest = sha256Hex(bytes);
        if (!includeNestedRefs) return { sha256: entryDigest };

        let parsed: unknown;
        try {
            parsed = JSON.parse(bytes.toString('utf8'));
        } catch {
            return { sha256: entryDigest };
        }
        const refs = new Set<string>();
        collectReferencedManifestPaths(parsed, refs);
        const baseDir = path.dirname(resolved);
        const refHashes: Array<[string, unknown]> = [];
        for (const rel of [...refs].sort()) {
            const targetAbs = path.resolve(baseDir, rel);
            if (!fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isFile()) continue;
            refHashes.push([rel, inspectFile(targetAbs, targetAbs.endsWith('.json'))]);
        }
        return { sha256: entryDigest, refs: refHashes };
    };

    return inspectFile(absManifest, true);
}

function isEnoent(error: unknown): boolean {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function directoryByteSize(dirPath: string): number {
    let total = 0;
    const visit = (cur: string) => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(cur, { withFileTypes: true });
        } catch (error) {
            if (isEnoent(error)) return;
            throw error;
        }
        for (const entry of entries) {
            const full = path.join(cur, entry.name);
            try {
                if (entry.isDirectory()) visit(full);
                else if (entry.isFile()) total += fs.statSync(full).size;
            } catch (error) {
                if (isEnoent(error)) continue;
                throw error;
            }
        }
    };
    visit(dirPath);
    return total;
}

function removeIfEmptyDir(dirPath: string): void {
    try {
        if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
            fs.rmdirSync(dirPath);
        }
    } catch {
        // Ignore concurrent removal or non-empty race.
    }
}

function cleanOrphanTemps(directory: string, pattern: RegExp): number {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
        if (isEnoent(error)) return 0;
        throw error;
    }
    let removed = 0;
    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = pattern.exec(entry.name);
        if (!match) continue;
        const pid = Number(match[1]);
        // Only remove temp files whose owner PID is dead.
        if (!Number.isSafeInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
            try {
                fs.unlinkSync(path.join(directory, entry.name));
                removed += 1;
            } catch {
                // Best-effort cleanup of orphaned staging file.
            }
        }
    }
    return removed;
}

function touchCacheEntry(file: string): void {
    try {
        const now = new Date();
        fs.utimesSync(file, now, now);
    } catch {
        // Best-effort LRU touch.
    }
}

// @topic disk-cache-envelope
/**
 * Resolves cache directories outside all analysed roots and namespaces them by the first 24 hex
 * characters of the ArchLens/arch-engine content identity. Fails closed when identity is absent.
 */
export function resolveCacheLayout(opts: ResolveCacheLayoutOptions): CacheLayout {
    const cwd = path.resolve(opts.cwd ?? process.cwd());
    const primaryTarget = opts.repo ? path.resolve(opts.repo) : opts.review ? path.resolve(opts.review) : cwd;
    const cacheRepositoryRoot = gitTopLevel(primaryTarget) ?? primaryTarget;
    const cwdGitRoot = gitTopLevel(cwd);

    const excludeSet = new Set<string>([cacheRepositoryRoot]);
    if (opts.repo) excludeSet.add(path.resolve(opts.repo));
    if (opts.review) excludeSet.add(path.resolve(opts.review));
    if (cwdGitRoot) excludeSet.add(cwdGitRoot);
    const excludeRoots = [...excludeSet];

    const warn = opts.warn ?? ((message: string) => console.error(message));

    if (opts.noCache) {
        return {
            enabled: false,
            disabledReason: 'no-cache',
            cacheRepositoryRoot,
            excludeRoots,
            fallbackUsed: false,
        };
    }

    if (opts.cacheDir !== undefined && !opts.cacheDir.trim()) {
        throw new Error('--cache requires a non-empty directory path.');
    }

    const identity = 'contentIdentity' in opts ? opts.contentIdentity : cacheContentIdentity();
    if (!identity) {
        warn('Cache disabled: could not determine ArchLens/arch-engine content identity.');
        return {
            enabled: false,
            disabledReason: 'no-content-identity',
            cacheRepositoryRoot,
            excludeRoots,
            fallbackUsed: false,
        };
    }

    const candidateRoot = opts.cacheDir
        ? path.resolve(opts.cacheDir)
        : path.resolve(defaultCacheRoot(opts.env ?? process.env));
    let resolvedRoot: string;
    let fallbackUsed = false;
    try {
        resolvedRoot = assertCacheDirectoryOutsideRoots(candidateRoot, excludeRoots);
    } catch {
        const fallbackCandidate = path.join(
            os.tmpdir(),
            'arch-lens-cache',
            sha256Hex(cacheRepositoryRoot).slice(0, 16),
        );
        resolvedRoot = assertCacheDirectoryOutsideRoots(fallbackCandidate, excludeRoots);
        fallbackUsed = true;
        warn(`Cache directory ${candidateRoot} is inside analysed root; using ${resolvedRoot} instead.`);
    }

    const contentId = identity.slice(0, 24);
    return {
        enabled: true,
        cacheRoot: resolvedRoot,
        contentId,
        engineDir: path.join(resolvedRoot, 'engine-store', contentId),
        bundleDir: path.join(resolvedRoot, 'review-bundles', contentId),
        cacheRepositoryRoot,
        excludeRoots,
        fallbackUsed,
    };
}

/**
 * Checks that every existing directory strictly below `cacheRoot` through `dir` is a real
 * directory (never a symlink or non-directory), allowing `cacheRoot` itself to be linked and
 * allowing missing suffix directories that have not been created yet.
 */
function ensureRealDirsUnderCache(cacheRoot: string, dir: string, warn?: (message: string) => void): boolean {
    const rel = path.relative(cacheRoot, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        warn?.(`Warning: cache directory ${dir} is outside cache root ${cacheRoot}; skipping store cache`);
        return false;
    }
    let cur = cacheRoot;
    for (const part of rel.split(path.sep)) {
        if (!part || part === '.') continue;
        if (part === '..') {
            warn?.(`Warning: cache directory ${dir} escapes cache root ${cacheRoot}; skipping store cache`);
            return false;
        }
        cur = path.join(cur, part);
        let st: fs.Stats;
        try {
            st = fs.lstatSync(cur);
        } catch (error) {
            if (isEnoent(error)) return true;
            warn?.(`Warning: cannot inspect cache directory ${cur}; skipping store cache`);
            return false;
        }
        if (!st.isDirectory()) {
            const what = st.isSymbolicLink() ? 'a symlink' : 'not a directory';
            warn?.(`Warning: cache folder ${cur} is ${what}; skipping store cache`);
            return false;
        }
    }
    return true;
}

// @topic disk-cache-envelope
/**
 * Wraps `diskStoreCache` with LRU `mtime` touches on cache hits, active-file protection against
 * in-run pruning, orphan `.tmp` cleanup, and deterministic hit/miss/write counters.
 */
export function openWrappedStoreCache(
    layout: CacheLayout,
    excludeRoots: readonly string[],
    stats?: CacheRunStats,
): StoreCache | undefined {
    if (!layout.enabled || !layout.engineDir || !layout.cacheRoot) return undefined;
    const engineDir = layout.engineDir;
    if (!ensureRealDirsUnderCache(layout.cacheRoot, engineDir, console.error)) return undefined;
    const roots = excludeRoots.length ? [...excludeRoots] : [...layout.excludeRoots];
    const inner = diskStoreCache(engineDir, { excludeRoots: roots });
    cleanOrphanTemps(engineDir, ORPHAN_STORE_TMP_RE);

    return {
        get(key: string): CachedStorePayload | undefined {
            const payload = inner.get(key);
            const file = path.resolve(engineDir, storeCacheFileName(key));
            if (payload !== undefined) {
                if (stats) stats.storeHits += 1;
                stats?.activeStoreFiles.add(file);
                touchCacheEntry(file);
                return payload;
            }
            if (stats) stats.storeMisses += 1;
            return undefined;
        },
        set(key: string, payload: CachedStorePayload): void {
            inner.set(key, payload);
            const file = path.resolve(engineDir, storeCacheFileName(key));
            if (stats) stats.storeWrites += 1;
            stats?.activeStoreFiles.add(file);
        },
    };
}

// @topic disk-cache-envelope
/** Holds worker StoreCache writes until the CLI has delivered its output. */
export function createDeferredStoreCache(
    directory: string,
    excludeRoots: readonly string[],
    cacheRoot: string,
): DeferredStoreCache | undefined {
    if (!cacheRoot || !ensureRealDirsUnderCache(cacheRoot, directory, console.error)) return undefined;
    const inner = diskStoreCache(directory, { excludeRoots: [...excludeRoots] });
    cleanOrphanTemps(directory, ORPHAN_STORE_TMP_RE);
    const activeKeys = new Set<string>();
    const pending = new Map<string, CachedStorePayload>();
    let hits = 0;
    let misses = 0;

    return {
        cache: {
            get(key) {
                const payload = inner.get(key);
                if (payload === undefined) misses += 1;
                else {
                    hits += 1;
                    activeKeys.add(key);
                }
                return payload;
            },
            set(key, payload) {
                pending.set(key, payload);
            },
        },
        summary() {
            return { hits, misses, activeKeys: [...activeKeys], pendingKeys: [...pending.keys()] };
        },
        flush(keys) {
            const writtenKeys: string[] = [];
            const errors: DeferredStoreCacheFlush['errors'] = [];
            const selected = new Set(keys);
            for (const [key, payload] of pending) {
                if (!selected.has(key)) continue;
                try {
                    inner.set(key, payload);
                    pending.delete(key);
                    writtenKeys.push(key);
                } catch (error) {
                    errors.push({ key, message: error instanceof Error ? error.message : String(error) });
                }
            }
            return { writtenKeys, errors };
        },
    };
}

// @topic disk-cache-envelope
/** Adds deferred worker-cache results to run accounting and updates store LRU times. */
export function recordDeferredStoreCache(
    layout: CacheLayout,
    summaries: readonly DeferredStoreCacheSummary[],
    writtenKeys: readonly string[],
    stats?: CacheRunStats,
): void {
    if (!layout.engineDir) return;
    if (stats) {
        stats.storeHits += summaries.reduce((sum, summary) => sum + summary.hits, 0);
        stats.storeMisses += summaries.reduce((sum, summary) => sum + summary.misses, 0);
        stats.storeWrites += writtenKeys.length;
    }
    const activeKeys = new Set([...summaries.flatMap((summary) => summary.activeKeys), ...writtenKeys]);
    for (const key of activeKeys) {
        const file = path.resolve(layout.engineDir, storeCacheFileName(key));
        stats?.activeStoreFiles.add(file);
        touchCacheEntry(file);
    }
}

// @topic disk-cache-envelope
/** Computes the deterministic SHA-256 bundle cache key for an `archlens-report --repo` run. */
export function bundleCacheKey(layout: CacheLayout, input: BundleKeyInput): string {
    const payload = {
        v: 2,
        contentId: layout.contentId ?? '',
        baseRevision: input.baseRevision,
        headRevision: input.headRevision,
        config: input.config,
        allowRevisionMismatch: input.allowRevisionMismatch,
        repoTitle: input.repoTitle,
        inputs: hashManifestAndReferences(input.inputsPath),
        inputsBase: hashManifestAndReferences(input.inputsBasePath),
    };
    return sha256Hex(JSON.stringify(payload));
}

function cachedBundlePath(layout: CacheLayout, key: string): string | undefined {
    if (!layout.enabled || !layout.bundleDir || !/^[0-9a-f]{64}$/.test(key)) return undefined;
    const directory = path.resolve(layout.bundleDir, key);
    try {
        return assertCacheDirectoryOutsideRoots(directory, layout.excludeRoots) === directory ? directory : undefined;
    } catch {
        return undefined;
    }
}

// @topic disk-cache-envelope
/** Updates a cached bundle's LRU time and protects it from this run's prune. */
export function touchCachedBundle(layout: CacheLayout, key: string, stats?: CacheRunStats): void {
    const bundlePath = cachedBundlePath(layout, key);
    if (!bundlePath) return;
    stats?.activeBundleDirs.add(bundlePath);
    touchCacheEntry(bundlePath);
}

// @topic disk-cache-envelope
/** Reads a cached `ReviewViewsData` folder tree, updating LRU `mtime` and hit/miss counters. */
export function readCachedBundle(
    layout: CacheLayout,
    key: string,
    stats?: CacheRunStats,
    options: { touch?: boolean } = {},
): ReviewViewsData | undefined {
    const bundlePath = cachedBundlePath(layout, key);
    if (!bundlePath) return undefined;
    if (!fs.existsSync(path.join(bundlePath, 'report', 'folder.json'))) {
        if (stats) stats.bundleMisses += 1;
        return undefined;
    }
    try {
        const stored = readReviewReport(bundlePath);
        if (options.touch === false) stats?.activeBundleDirs.add(bundlePath);
        else touchCachedBundle(layout, key, stats);
        if (stats) stats.bundleHits += 1;
        return stored.data;
    } catch {
        if (stats) stats.bundleMisses += 1;
        return undefined;
    }
}

// @topic disk-cache-envelope
/** Reads a validated facts sidecar without loading its review bundle. */
export function readCachedFacts(layout: CacheLayout, key: string, stats?: CacheRunStats): string | undefined {
    const bundlePath = cachedBundlePath(layout, key);
    if (!bundlePath) return undefined;
    const factsPath = path.join(bundlePath, 'facts.json');
    try {
        const stat = fs.lstatSync(factsPath);
        if (!stat.isFile() || stat.size > MAX_FACTS_CACHE_BYTES) return undefined;
        const payload = JSON.parse(fs.readFileSync(factsPath, 'utf8')) as {
            version?: unknown;
            key?: unknown;
            text?: unknown;
            sha256?: unknown;
        };
        if (
            payload.version !== 1 ||
            payload.key !== key ||
            typeof payload.text !== 'string' ||
            typeof payload.sha256 !== 'string' ||
            sha256Hex(payload.text) !== payload.sha256
        )
            return undefined;
        if (stats) stats.bundleHits += 1;
        return payload.text;
    } catch {
        return undefined;
    }
}

// @topic disk-cache-envelope
/** Atomically writes a `ReviewViewsData` bundle into the cache via `.tmp-<pid>-<uuid>` staging and `renameSync`. */
export function writeCachedBundle(
    layout: CacheLayout,
    key: string,
    data: ReviewViewsData,
    stats?: CacheRunStats,
): void {
    const targetDir = cachedBundlePath(layout, key);
    if (!targetDir) return;
    const bundleDir = path.dirname(targetDir);
    fs.mkdirSync(bundleDir, { recursive: true });
    const tmpDir = path.join(bundleDir, `.tmp-${process.pid}-${randomUUID()}`);
    try {
        writeReviewReport(tmpDir, data, { skipHtml: true });
        if (fs.existsSync(targetDir)) {
            const oldDir = path.join(bundleDir, `.tmp-old-${process.pid}-${randomUUID()}`);
            fs.renameSync(targetDir, oldDir);
            fs.rmSync(oldDir, { recursive: true, force: true });
        }
        fs.renameSync(tmpDir, targetDir);
        if (stats) stats.bundleWrites += 1;
        stats?.activeBundleDirs.add(targetDir);
    } catch (error) {
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
            // Best-effort cleanup of failed staging directory.
        }
        throw error;
    }
}

// @topic disk-cache-envelope
/** Atomically writes versioned facts text beside its bundle; oversized output simply skips this cache. */
export function writeCachedFacts(layout: CacheLayout, key: string, text: string, stats?: CacheRunStats): boolean {
    const bundlePath = cachedBundlePath(layout, key);
    if (!bundlePath) return false;
    const factsPath = path.join(bundlePath, 'facts.json');
    const tempPath = path.join(bundlePath, `.facts-${process.pid}-${randomUUID()}.tmp`);
    const payload = JSON.stringify({ version: 1, key, text, sha256: sha256Hex(text) });
    if (Buffer.byteLength(payload, 'utf8') > MAX_FACTS_CACHE_BYTES) return false;
    const created = fs.mkdirSync(bundlePath, { recursive: true });
    cleanOrphanTemps(bundlePath, FACTS_TMP_PID_RE);
    try {
        fs.writeFileSync(tempPath, payload, { flag: 'wx' });
        fs.renameSync(tempPath, factsPath);
        if (created && stats) stats.bundleWrites += 1;
        stats?.activeBundleDirs.add(bundlePath);
        return true;
    } catch (error) {
        try {
            fs.rmSync(tempPath, { force: true });
        } catch {
            // Best-effort cleanup of failed staging file.
        }
        throw error;
    }
}

interface StoreEntryInfo {
    path: string;
    size: number;
    mtimeMs: number;
    parentDir: string;
}

interface BundleEntryInfo {
    path: string;
    size: number;
    mtimeMs: number;
    parentDir: string;
}

function readRealKindDir(kindRoot: string): fs.Dirent[] {
    try {
        const st = fs.lstatSync(kindRoot);
        if (!st.isDirectory()) {
            const what = st.isSymbolicLink() ? 'a symlink' : 'not a directory';
            console.error(`Warning: cache folder ${kindRoot} is ${what} and is no longer cleaned`);
            return [];
        }
        return fs.readdirSync(kindRoot, { withFileTypes: true });
    } catch (error) {
        if (isEnoent(error)) return [];
        throw error;
    }
}

function scanCacheInventory(cacheRoot: string): {
    stores: StoreEntryInfo[];
    legacyStores: string[];
    storeContentDirs: string[];
    bundles: BundleEntryInfo[];
    bundleTempDirs: string[];
    bundleContentDirs: string[];
} {
    const stores: StoreEntryInfo[] = [];
    const legacyStores: string[] = [];
    const storeContentDirs: string[] = [];
    const engineRoot = path.join(cacheRoot, 'engine-store');
    const engineContentEntries = readRealKindDir(engineRoot);
    for (const contentEntry of engineContentEntries) {
        if (!contentEntry.isDirectory()) continue;
        const contentDir = path.join(engineRoot, contentEntry.name);
        storeContentDirs.push(contentDir);
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(contentDir, { withFileTypes: true });
        } catch (error) {
            if (isEnoent(error)) continue;
            throw error;
        }
        for (const entry of entries) {
            if (!entry.isFile()) continue;
            const full = path.resolve(contentDir, entry.name);
            if (entry.name.endsWith('.json')) {
                legacyStores.push(full);
                continue;
            }
            if (!entry.name.endsWith('.json.gz') && !entry.name.endsWith('.v8.gz')) continue;
            try {
                const st = fs.statSync(full);
                stores.push({ path: full, size: st.size, mtimeMs: st.mtimeMs, parentDir: contentDir });
            } catch (error) {
                if (isEnoent(error)) continue;
                throw error;
            }
        }
    }

    const bundles: BundleEntryInfo[] = [];
    const bundleTempDirs: string[] = [];
    const bundleContentDirs: string[] = [];
    const bundleRoot = path.join(cacheRoot, 'review-bundles');
    const bundleContentEntries = readRealKindDir(bundleRoot);
    for (const contentEntry of bundleContentEntries) {
        if (!contentEntry.isDirectory()) continue;
        const contentDir = path.join(bundleRoot, contentEntry.name);
        bundleContentDirs.push(contentDir);
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(contentDir, { withFileTypes: true });
        } catch (error) {
            if (isEnoent(error)) continue;
            throw error;
        }
        for (const entry of entries) {
            const full = path.resolve(contentDir, entry.name);
            if (entry.name.startsWith('.tmp-')) {
                bundleTempDirs.push(full);
                continue;
            }
            if (!entry.isDirectory()) continue;
            try {
                const st = fs.statSync(full);
                bundles.push({
                    path: full,
                    size: directoryByteSize(full),
                    mtimeMs: st.mtimeMs,
                    parentDir: contentDir,
                });
            } catch (error) {
                if (isEnoent(error)) continue;
                throw error;
            }
        }
    }

    return { stores, legacyStores, storeContentDirs, bundles, bundleTempDirs, bundleContentDirs };
}

// @topic disk-cache-envelope
/**
 * Enforces bounded disk usage across all `<contentId>` subdirectories: 2 GiB for `engine-store/`
 * (`ARCHLENS_CACHE_MAX_BYTES`) and 8 entries for `review-bundles/` (`ARCHLENS_BUNDLE_MAX_ENTRIES`),
 * never evicting files or directories touched in-process.
 */
export function pruneCache(layout: CacheLayout, opts?: PruneCacheOptions): PruneStats {
    if (!layout.enabled || !layout.cacheRoot) {
        return {
            prunedStores: 0,
            prunedBundles: 0,
            prunedTempEntries: 0,
            engineCount: 0,
            bundleCount: 0,
            totalBytes: 0,
        };
    }
    const env = opts?.env ?? process.env;
    const maxEngineBytes =
        opts?.maxEngineBytes !== undefined
            ? opts.maxEngineBytes
            : (parseNonNegativeInt(env.ARCHLENS_CACHE_MAX_BYTES) ?? DEFAULT_MAX_ENGINE_BYTES);
    const maxBundleEntries =
        opts?.maxBundleEntries !== undefined
            ? opts.maxBundleEntries
            : (parseNonNegativeInt(env.ARCHLENS_BUNDLE_MAX_ENTRIES) ?? DEFAULT_MAX_BUNDLE_ENTRIES);

    const activeStoreFiles = opts?.stats?.activeStoreFiles ?? new Set<string>();
    const activeBundleDirs = opts?.stats?.activeBundleDirs ?? new Set<string>();

    const inv = scanCacheInventory(layout.cacheRoot);
    let prunedTempEntries = 0;
    for (const contentDir of inv.storeContentDirs) {
        prunedTempEntries += cleanOrphanTemps(contentDir, ORPHAN_STORE_TMP_RE);
    }
    for (const tempDir of inv.bundleTempDirs) {
        const match = BUNDLE_TMP_PID_RE.exec(path.basename(tempDir));
        if (!match) continue;
        const pid = Number(match[1]);
        if (!Number.isSafeInteger(pid) || pid <= 0 || isPidAlive(pid)) continue;
        try {
            fs.rmSync(tempDir, { recursive: true, force: true });
            prunedTempEntries += 1;
        } catch {
            // Best-effort cleanup of orphaned staging directory.
        }
    }

    let prunedStores = 0;
    for (const legacyStore of inv.legacyStores) {
        try {
            fs.unlinkSync(legacyStore);
            prunedStores += 1;
        } catch (error) {
            if (!isEnoent(error)) throw error;
        }
    }

    const byNewest = (a: { mtimeMs: number; path: string }, b: { mtimeMs: number; path: string }) =>
        b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

    inv.stores.sort(byNewest);
    let engineBytes = 0;
    let engineCount = 0;
    for (const store of inv.stores) {
        if (activeStoreFiles.has(store.path)) {
            engineBytes += store.size;
            engineCount += 1;
        }
    }
    for (const store of inv.stores) {
        if (activeStoreFiles.has(store.path)) continue;
        if (engineBytes + store.size <= maxEngineBytes) {
            engineBytes += store.size;
            engineCount += 1;
        } else {
            try {
                fs.unlinkSync(store.path);
                prunedStores += 1;
            } catch (error) {
                if (!isEnoent(error)) throw error;
            }
        }
    }
    for (const contentDir of inv.storeContentDirs) removeIfEmptyDir(contentDir);

    inv.bundles.sort(byNewest);
    let bundleBytes = 0;
    let bundleCount = 0;
    for (const bundle of inv.bundles) {
        if (activeBundleDirs.has(bundle.path)) {
            bundleBytes += bundle.size;
            bundleCount += 1;
        }
    }
    let prunedBundles = 0;
    for (const bundle of inv.bundles) {
        if (activeBundleDirs.has(bundle.path)) continue;
        if (bundleCount < maxBundleEntries) {
            bundleBytes += bundle.size;
            bundleCount += 1;
        } else {
            try {
                fs.rmSync(bundle.path, { recursive: true, force: true });
                prunedBundles += 1;
            } catch (error) {
                if (!isEnoent(error)) throw error;
            }
        }
    }
    for (const contentDir of inv.bundleContentDirs) removeIfEmptyDir(contentDir);

    const summary: PruneStats = {
        prunedStores,
        prunedBundles,
        prunedTempEntries,
        engineCount,
        bundleCount,
        totalBytes: engineBytes + bundleBytes,
    };
    if (opts?.stats) opts.stats.pruned = summary;
    return summary;
}

// @topic disk-cache-envelope
/** Formats the single-line stderr cache summary for active caching runs. */
export function formatCacheSummary(layout: CacheLayout, stats?: CacheRunStats): string {
    const root = layout.cacheRoot ?? 'disabled';
    let engineCount = stats?.pruned?.engineCount;
    let bundleCount = stats?.pruned?.bundleCount;
    let totalBytes = stats?.pruned?.totalBytes;
    if (engineCount === undefined || bundleCount === undefined || totalBytes === undefined) {
        if (layout.enabled && layout.cacheRoot) {
            const inv = scanCacheInventory(layout.cacheRoot);
            engineCount = inv.stores.length;
            bundleCount = inv.bundles.length;
            totalBytes =
                inv.stores.reduce((sum, s) => sum + s.size, 0) + inv.bundles.reduce((sum, b) => sum + b.size, 0);
        } else {
            engineCount = 0;
            bundleCount = 0;
            totalBytes = 0;
        }
    }
    const prunedCount = (stats?.pruned?.prunedStores ?? 0) + (stats?.pruned?.prunedBundles ?? 0);
    const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
    const prunedSuffix = prunedCount > 0 ? `, pruned ${prunedCount}` : '';
    return `Cache: ${root} (${engineCount} stores, ${bundleCount} bundles, ${totalMb} MB${prunedSuffix})`;
}
