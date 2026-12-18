import { collectRustCrateTree } from 'arch-engine/rust';
import { rustEdgeKey, type RustEdge, type RustEdgeChange, type RustGraphData, type RustGraphSide } from './model';
import { diffModulesAndUses, getRustParser } from './modules';

/** The captured text of one revision; this module reads nothing else. */
export interface CapturedRevision {
    revision?: string;
    files: Record<string, string>;
    /** Every tracked path, captured or not; without it only the captured texts are known. */
    inventory?: string[];
}

/** Crates, dependencies, modules and `use` edges for all captured Cargo workspaces and standalone crates. */
export async function buildRustSide(rev: CapturedRevision): Promise<RustGraphSide | undefined> {
    const inventory = rev.inventory ?? Object.keys(rev.files);
    if (!inventory.some((file) => file === 'Cargo.toml' || file.endsWith('/Cargo.toml'))) return undefined;

    const parser = await getRustParser();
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

/** Both sides and the crate, module and `use` changes between them; an edge whose optional/feature condition changes is `modified`. */
export async function buildRustGraph(
    base: CapturedRevision,
    head: CapturedRevision,
): Promise<RustGraphData | undefined> {
    const [b, h] = await Promise.all([buildRustSide(base), buildRustSide(head)]);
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
}
