// @feature rust-and-wgsl-analysis

import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { cachedRustParser, collectRustCrateTree, type RustParser } from 'arch-engine/rust';
import { rustEdgeKey, type RustEdge, type RustEdgeChange, type RustGraphData, type RustGraphSide } from './model';
import { diffModulesAndUses, getRustParser } from './modules';

const RUST_WORKER_TIMEOUT_MS = 30 * 60 * 1000;

type RustWorkerReply = { ok: true; result: RustGraphData | undefined } | { ok: false; error: Error };

// @topic rust-cargo-analysis
/** The captured text of one revision; this module reads nothing else. */
export interface CapturedRevision {
    revision?: string;
    files: Record<string, string>;
    /** Every tracked path, captured or not; without it only the captured texts are known. */
    inventory?: string[];
}

function hasCargoManifest(rev: CapturedRevision): boolean {
    return (rev.inventory ?? Object.keys(rev.files)).some(
        (file) => file === 'Cargo.toml' || file.endsWith('/Cargo.toml'),
    );
}

function sameCapturedRevision(a: CapturedRevision, b: CapturedRevision): boolean {
    if (a === b) return true;
    if ((a.revision ?? 'directory') !== (b.revision ?? 'directory')) return false;
    const aInv = a.inventory ?? Object.keys(a.files);
    const bInv = b.inventory ?? Object.keys(b.files);
    if (aInv.length !== bInv.length || aInv.some((file, index) => file !== bInv[index])) return false;
    const aKeys = Object.keys(a.files);
    const bKeys = Object.keys(b.files);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b.files, key) && a.files[key] === b.files[key]);
}

function toCapturedRevision(rev: CapturedRevision): CapturedRevision {
    return {
        ...(rev.revision === undefined ? {} : { revision: rev.revision }),
        files: rev.files,
        ...(rev.inventory === undefined ? {} : { inventory: rev.inventory }),
    };
}

// @topic rust-cargo-analysis
/** Crates, dependencies, modules and `use` edges for all captured Cargo workspaces and standalone crates. */
export async function buildRustSide(
    rev: CapturedRevision,
    suppliedParser?: RustParser,
): Promise<RustGraphSide | undefined> {
    const inventory = rev.inventory ?? Object.keys(rev.files);
    if (!hasCargoManifest(rev)) return undefined;

    const parser = suppliedParser ?? (await getRustParser());
    const tree = collectRustCrateTree(rev.files, inventory, parser);
    if (tree.workspaces.length === 0 && tree.crates.length === 0 && tree.limits.length === 0) return undefined;

    return {
        revision: rev.revision ?? 'directory',
        workspaces: tree.workspaces.map(({ manifest, members }) => ({ manifest, members: [...members] })),
        crates: tree.crates.map(({ id, manifest, line, external }) => ({ id, manifest, line, external })),
        edges: tree.dependencies.map((edge) => ({
            from: edge.from,
            to: edge.to,
            kind: 'crate-dependency',
            dependencyKind: edge.dependencyKind,
            ...(edge.platform === undefined ? {} : { platform: edge.platform }),
            ...(edge.optional === undefined ? {} : { optional: { features: [...edge.optional.features] } }),
            anchor: { file: edge.anchor.file, line: edge.anchor.line },
        })),
        modules: tree.modules.map((module) => ({
            id: module.id,
            crate: module.crate,
            target: module.target,
            path: [...module.path],
            kind: module.kind,
            ...(module.parent === undefined ? {} : { parent: module.parent }),
            file: module.file,
            ...(module.cfg === undefined ? {} : { cfg: module.cfg }),
            anchor: { file: module.anchor.file, line: module.anchor.line },
        })),
        uses: tree.uses.map((useEdge) => ({
            from: useEdge.from,
            fromCrate: useEdge.fromCrate,
            to: useEdge.to,
            toCrate: useEdge.toCrate,
            path: useEdge.path,
            ...(useEdge.pub === undefined ? {} : { pub: useEdge.pub }),
            ...(useEdge.cfg === undefined ? {} : { cfg: useEdge.cfg }),
            anchor: { file: useEdge.anchor.file, line: useEdge.anchor.line },
        })),
        limits: tree.limits.map(({ kind, file, line, detail }) => ({
            kind,
            file,
            ...(line === undefined ? {} : { line }),
            detail,
        })),
    };
}

const sameOptional = (a: RustEdge, b: RustEdge) =>
    JSON.stringify(a.optional ? [...a.optional.features].sort() : null) ===
    JSON.stringify(b.optional ? [...b.optional.features].sort() : null);

// @topic rust-cargo-analysis
/** Both sides and the crate, module and `use` changes between them; an edge whose optional/feature condition changes is `modified`. */
export async function buildRustGraph(
    base: CapturedRevision,
    head: CapturedRevision,
): Promise<RustGraphData | undefined> {
    if (!hasCargoManifest(base) && !hasCargoManifest(head)) return undefined;

    const parser = cachedRustParser(await getRustParser(), false);
    try {
        if (sameCapturedRevision(base, head)) {
            const side = await buildRustSide(base, parser);
            return side ? { base: side, head: side, changes: [], moduleChanges: [], useChanges: [] } : undefined;
        }
        const [b, h] = await Promise.all([buildRustSide(base, parser), buildRustSide(head, parser)]);
        if (!b && !h) return undefined;
        const before = new Map((b?.edges ?? []).map((e) => [rustEdgeKey(e), e]));
        const after = new Map((h?.edges ?? []).map((e) => [rustEdgeKey(e), e]));
        const changes: RustEdgeChange[] = [];
        for (const [key, e] of after) {
            const old = before.get(key);
            if (!old) changes.push({ change: 'added', key, head: e });
            else if (!sameOptional(old, e)) changes.push({ change: 'modified', key, base: old, head: e });
        }
        for (const [key, e] of before) if (!after.has(key)) changes.push({ change: 'removed', key, base: e });
        const { moduleChanges, useChanges } = diffModulesAndUses(
            b?.modules ?? [],
            h?.modules ?? [],
            b?.uses ?? [],
            h?.uses ?? [],
        );
        return { ...(b ? { base: b } : {}), ...(h ? { head: h } : {}), changes, moduleChanges, useChanges };
    } finally {
        parser.dispose();
    }
}

// @topic rust-cargo-analysis
/** Runs `buildRustGraph` in a short-lived worker thread so its V8 heap and WASM memory are freed on exit. */
export async function buildRustGraphInWorker(
    base: CapturedRevision,
    head: CapturedRevision,
): Promise<RustGraphData | undefined> {
    if (!hasCargoManifest(base) && !hasCargoManifest(head)) return undefined;
    const workerData = sameCapturedRevision(base, head)
        ? { base: toCapturedRevision(base) }
        : { base: toCapturedRevision(base), head: toCapturedRevision(head) };
    const worker = new Worker(path.join(__dirname, 'graph-worker.js'), { workerData });
    try {
        return await new Promise<RustGraphData | undefined>((resolve, reject) => {
            let settled = false;
            const finish = (fn: () => void) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                fn();
            };
            const timer = setTimeout(
                () => finish(() => reject(new Error('Rust graph worker timed out after 30 minutes.'))),
                RUST_WORKER_TIMEOUT_MS,
            );
            timer.unref();
            worker.once('message', (reply: RustWorkerReply) =>
                finish(() => (reply.ok ? resolve(reply.result) : reject(reply.error))),
            );
            worker.once('error', (error) => finish(() => reject(error)));
            worker.once('messageerror', (error) => finish(() => reject(error)));
            worker.once('exit', (code) =>
                finish(() => reject(new Error(`Rust graph worker exited ${code} before returning a result.`))),
            );
        });
    } finally {
        await worker.terminate();
    }
}
