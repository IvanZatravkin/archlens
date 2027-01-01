// @feature rust-and-wgsl-analysis

/** Cargo crate dependencies as workspace relationships between manifest file boxes. */
import type { Edge, EdgeDelta, Location } from '../core/model';
import { rustEdgeKey, type DependencyKind, type RustAnchor, type RustEdge, type RustGraphData } from '../rust/model';

// @topic rust-cargo-analysis
export interface RustEdgeMeta {
    from: string;
    to: string;
    dependencyKind: DependencyKind;
    platform?: string;
    /** Features of `from` that enable an optional dependency, from the newest side. */
    features?: string[];
    base?: RustAnchor;
    head?: RustAnchor;
}

export const rustEdgeId = (key: string) => 'rust-crate:' + key;

// @topic rust-cargo-analysis
export function rustWorkspaceEdges(
    rust: RustGraphData,
    fileId: (path: string) => string | undefined,
): { edges: EdgeDelta[]; meta: Map<string, RustEdgeMeta>; unplaced: string[] } {
    const sides = { base: rust.base, head: rust.head } as const;
    const byKey = new Map<string, { base?: RustEdge; head?: RustEdge }>();
    for (const side of ['base', 'head'] as const)
        for (const e of sides[side]?.edges ?? []) {
            const key = rustEdgeKey(e);
            byKey.set(key, { ...byKey.get(key), [side]: e });
        }
    const status = new Map(rust.changes.map((c) => [c.key, c.change]));
    const edges: EdgeDelta[] = [],
        meta = new Map<string, RustEdgeMeta>(),
        unplaced: string[] = [];
    for (const [key, pair] of [...byKey].sort(([a], [b]) => a.localeCompare(b))) {
        const id = rustEdgeId(key);
        const placed = (side: 'base' | 'head'): Edge | undefined => {
            const e = pair[side];
            if (!e) return undefined;
            const manifest = (crate: string) => sides[side]?.crates.find((c) => c.id === crate)?.manifest;
            const from = manifest(e.from),
                to = manifest(e.to);
            const source = from && fileId(from),
                target = to && fileId(to);
            if (!source || !target) return undefined;
            const loc: Location = {
                file: e.anchor.file,
                line: e.anchor.line,
                endLine: e.anchor.line,
                column: 1,
            };
            return {
                id,
                source,
                target,
                kind: 'crate-dependency',
                certainty: 'syntax',
                evidence: [loc],
            };
        };
        const before = placed('base'),
            after = placed('head');
        const e = pair.head ?? pair.base!;
        if ((pair.base && !before) || (pair.head && !after)) {
            unplaced.push(id);
            continue;
        }
        const canonical = after ?? before!;
        edges.push({
            ...canonical,
            status: status.get(key) ?? 'unchanged',
            before,
            after,
        });
        meta.set(id, {
            from: e.from,
            to: e.to,
            dependencyKind: e.dependencyKind,
            platform: e.platform,
            features: e.optional?.features,
            base: pair.base?.anchor,
            head: pair.head?.anchor,
        });
    }
    return { edges, meta, unplaced };
}
