// @feature local-source-review

import path from 'node:path';
import {
    createSnapshot,
    VIRTUAL_ROOT,
    type Snapshot as EngineSnapshot,
    type SnapshotInput,
    type UncapturedEntry,
} from 'arch-engine/snapshot';
import type { Config, Snapshot } from './model';
import { assertPath, pathExcluded, pathSelected, slash } from './util';

export type { EngineSnapshot, SnapshotInput, UncapturedEntry };

export type CapturedAvailability =
    | 'embedded'
    | 'binary'
    | 'oversize'
    | 'excluded'
    | 'symlink'
    | 'submodule'
    | 'unavailable';

export interface CapturedEntry {
    readonly path: string;
    readonly oid?: string;
    readonly size?: number;
    readonly mode?: string;
    readonly availability: CapturedAvailability;
}

export interface ArchLensSnapshotInput extends Omit<Snapshot, 'inventory'> {
    readonly inventory?: readonly string[];
    readonly entries?: readonly CapturedEntry[];
    readonly directories?: readonly string[];
    readonly links?: Readonly<Record<string, string>>;
    readonly root?: string;
}

export interface EngineSnapshotConfig extends Pick<Config, 'exclude' | 'include' | 'project'> {
    readonly tsconfig?: string;
    readonly root?: string;
    readonly label?: string;
    readonly side?: 'base' | 'head';
}

export interface StoredReviewSide {
    readonly label: string;
    readonly revision?: string;
    readonly scope: Snapshot['scope'];
    readonly scopeNote?: string;
    readonly inventory: readonly string[];
}

export interface StoredReviewArtifact {
    readonly before?: CapturedEntry;
    readonly after?: CapturedEntry;
}

export interface StoredReviewData {
    readonly review: {
        readonly base: StoredReviewSide;
        readonly head: StoredReviewSide;
        readonly sources: Record<'base' | 'head', Readonly<Record<string, string>>>;
    };
    readonly artifacts?: readonly StoredReviewArtifact[];
}

const DEPENDENCY_OR_VCS = /(?:^|\/)(?:\.git|node_modules)(?:\/|$)/u;

function normalizeRoot(root: string | undefined): string | undefined {
    if (root === undefined) return undefined;
    const normalized = slash(root);
    if (!normalized.startsWith('/') || normalized.includes('\0')) {
        throw new Error(`Invalid snapshot root path: ${JSON.stringify(root)}`);
    }
    const clean = path.posix.normalize(normalized);
    return clean.length > 1 ? clean.replace(/\/+$/u, '') : clean;
}

function uncapturedForExcluded(filePath: string, size?: number): UncapturedEntry {
    const depOrVcs = DEPENDENCY_OR_VCS.test(filePath);
    return {
        path: filePath,
        kind: depOrVcs ? 'directory' : 'file',
        reason: depOrVcs ? 'dependency-or-vcs-directory' : 'not-selected',
        ...(size !== undefined ? { size } : {}),
    };
}

function uncapturedFromEntry(entry: CapturedEntry): UncapturedEntry {
    if (entry.availability === 'submodule' || entry.mode === '160000') {
        return {
            path: entry.path,
            kind: 'directory',
            reason: 'nested-repository',
            ...(entry.size !== undefined ? { size: entry.size } : {}),
        };
    }
    if (entry.availability === 'symlink' || entry.mode === '120000') {
        return {
            path: entry.path,
            kind: 'symlink',
            reason: 'symlink-not-followed',
            ...(entry.size !== undefined ? { size: entry.size } : {}),
        };
    }
    if (entry.availability === 'oversize') {
        return {
            path: entry.path,
            kind: 'file',
            reason: 'too-large',
            ...(entry.size !== undefined ? { size: entry.size } : {}),
        };
    }
    if (entry.availability === 'excluded') return uncapturedForExcluded(entry.path, entry.size);
    return {
        path: entry.path,
        kind: 'file',
        reason: 'not-selected',
        ...(entry.size !== undefined ? { size: entry.size } : {}),
    };
}

function snapshotSource(scope: Snapshot['scope']): EngineSnapshot['source'] {
    if (scope === 'repository') return 'git';
    if (scope === 'subset') return 'directory';
    return 'memory';
}

function setOwnProperty(target: Record<string, string>, key: string, value: string): void {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
    });
}

// @topic ts-compiler-adapter
/** Convert ArchLens captured text, omitted inventory, excludes and scope into an Engine snapshot once per side. */
export function toEngineSnapshot(snapshot: ArchLensSnapshotInput, config: EngineSnapshotConfig = {}): EngineSnapshot {
    const explicitConfig = config.tsconfig ?? config.project;
    if (explicitConfig !== undefined) assertPath(explicitConfig);

    const entriesByPath = new Map<string, CapturedEntry>();
    for (const entry of snapshot.entries ?? []) {
        assertPath(entry.path);
        entriesByPath.set(entry.path, entry);
    }

    const files: Record<string, string> = {};
    const uncaptured: UncapturedEntry[] = [];
    const seen = new Set<string>();

    for (const filePath of Object.keys(snapshot.files).sort()) {
        assertPath(filePath);
        const text = snapshot.files[filePath]!;
        seen.add(filePath);
        if (!pathSelected(filePath, config)) {
            const entry = entriesByPath.get(filePath);
            if (entry && entry.availability !== 'embedded') {
                uncaptured.push(uncapturedFromEntry(entry));
            } else {
                uncaptured.push(uncapturedForExcluded(filePath, entry?.size ?? Buffer.byteLength(text, 'utf8')));
            }
            continue;
        }
        setOwnProperty(files, filePath, text);
    }

    for (const entry of snapshot.entries ?? []) {
        if (seen.has(entry.path)) continue;
        seen.add(entry.path);
        uncaptured.push(uncapturedFromEntry(entry));
    }

    for (const entryPath of snapshot.inventory ?? []) {
        assertPath(entryPath);
        if (seen.has(entryPath)) continue;
        seen.add(entryPath);
        uncaptured.push(uncapturedForExcluded(entryPath));
    }

    const links: Record<string, string> = {};
    if (snapshot.links) {
        for (const linkPath of Object.keys(snapshot.links).sort()) {
            assertPath(linkPath);
            const target = snapshot.links[linkPath]!;
            assertPath(target);
            if (!pathExcluded(linkPath, config)) setOwnProperty(links, linkPath, target);
        }
    }

    const directories: string[] = [];
    for (const directory of snapshot.directories ?? []) {
        assertPath(directory);
        if (!pathExcluded(directory, config) && !pathExcluded(`${directory}/`, config)) {
            directories.push(directory);
        }
    }

    uncaptured.sort((left, right) => left.path.localeCompare(right.path) || left.kind.localeCompare(right.kind));
    const root = normalizeRoot(config.root ?? snapshot.root) ?? VIRTUAL_ROOT;

    return createSnapshot({
        files,
        label: config.label ?? (snapshot.label || config.side || 'snapshot'),
        ...(snapshot.revision !== undefined ? { revision: snapshot.revision } : {}),
        source: snapshotSource(snapshot.scope),
        root,
        ...(directories.length ? { directories } : {}),
        ...(Object.keys(links).length ? { links } : {}),
        uncaptured,
    });
}

// @topic ts-compiler-adapter
/** Reconstruct one side of a stored or saved review bundle into an Engine snapshot. */
export function storedReviewSnapshot(
    data: StoredReviewData,
    side: 'base' | 'head',
    config: EngineSnapshotConfig = {},
): EngineSnapshot {
    const sideMeta = data.review[side];
    const entries: CapturedEntry[] = [];
    for (const artifact of data.artifacts ?? []) {
        const entry = side === 'head' ? artifact.after : artifact.before;
        if (entry) entries.push(entry);
    }
    return toEngineSnapshot(
        {
            label: sideMeta.label || side,
            ...(sideMeta.revision !== undefined ? { revision: sideMeta.revision } : {}),
            files: data.review.sources[side],
            entries,
            inventory: sideMeta.inventory,
            scope: sideMeta.scope,
            ...(sideMeta.scopeNote !== undefined ? { scopeNote: sideMeta.scopeNote } : {}),
        },
        { side, ...config },
    );
}

// @topic ts-compiler-adapter
/** Resolve the effective tsconfig path and verify whether its bytes were captured. */
export function resolveSnapshotTsconfig(
    snapshot: Pick<EngineSnapshot, 'files'>,
    config?: Pick<EngineSnapshotConfig, 'tsconfig' | 'project'>,
): { readonly tsconfig?: string; readonly captured: boolean } {
    const explicit = config?.tsconfig ?? config?.project;
    if (explicit !== undefined) {
        assertPath(explicit);
        return { tsconfig: explicit, captured: Object.hasOwn(snapshot.files, explicit) };
    }
    if (Object.hasOwn(snapshot.files, 'tsconfig.json')) return { tsconfig: 'tsconfig.json', captured: true };
    if (Object.hasOwn(snapshot.files, 'jsconfig.json')) return { tsconfig: 'jsconfig.json', captured: true };
    return { tsconfig: undefined, captured: false };
}

// @topic ts-compiler-adapter
/** Lists captured nested tsconfig.json paths (excluding root and node_modules) in deterministic order. */
export function discoverNestedTsconfigs(paths: Iterable<string>): string[] {
    const found: string[] = [];
    for (const filePath of paths) {
        if (
            filePath.endsWith('/tsconfig.json') &&
            !filePath.startsWith('node_modules/') &&
            !filePath.includes('/node_modules/')
        ) {
            found.push(filePath);
        }
    }
    return found.sort();
}
