// @feature rust-and-wgsl-analysis

export type DependencyKind = 'normal' | 'dev' | 'build';
export type RustModuleKind = 'root' | 'file' | 'inline';

// @topic rust-cargo-analysis
export interface RustAnchor {
    file: string;
    line: number;
}
// @topic rust-cargo-analysis
export interface RustCrate {
    /** The package name, or `<name>@<dir>` when names collide across workspaces or standalone crates. */
    id: string;
    manifest: string;
    line: number;
    /** Dependencies on packages outside the workspace: counted, never drawn. */
    external: number;
}
// @topic rust-cargo-analysis
export interface RustEdge {
    from: string;
    to: string;
    kind: 'crate-dependency';
    dependencyKind: DependencyKind;
    /** The `[target.'…']` key as written; never evaluated. */
    platform?: string;
    /** Present for an optional dependency: the features of `from` that name it directly, as written. */
    optional?: { features: string[] };
    anchor: RustAnchor;
}
// @topic rust-cargo-analysis
export interface RustModule {
    /** Canonical module id, e.g. `audio-render`, `audio-render::layers::dsp`, or `audio-render/example:capture_mix`. */
    id: string;
    crate: string;
    /** Cargo target kind/name (`lib`, `bin:main`, `test:foo`, `example:bar`, `bench:baz`). */
    target: string;
    /** Module segments relative to the target root (empty for the target root itself). */
    path: string[];
    kind: RustModuleKind;
    parent?: string;
    /** `.rs` file holding this module's items. */
    file: string;
    /** `#[cfg(...)]` condition text on the `mod` item (or an enclosing inline `mod`), when present. */
    cfg?: string;
    /** Where the module is declared (`mod name;`), or line 1 of the file for target roots. */
    anchor: RustAnchor;
}
// @topic rust-cargo-analysis
export interface RustUseEdge {
    /** Enclosing module id. */
    from: string;
    fromCrate: string;
    /** Resolved target module id (within the workspace). */
    to: string;
    toCrate: string;
    /** Expanded `use` path as written (without `as` alias), e.g. `crate::layers::dsp::MixLayer`. */
    path: string;
    pub?: boolean;
    cfg?: string;
    anchor: RustAnchor;
}
// @topic rust-cargo-analysis
export interface RustLimit {
    kind:
        | 'manifest-uncaptured'
        | 'manifest-unparsed'
        | 'member-missing'
        | 'unsupported-key'
        | 'rust-parse-error'
        | 'rust-uncaptured'
        | 'unsupported-module'
        | 'cfg-module'
        | 'macro-module'
        | 'module-missing'
        | 'use-unresolved'
        | 'use-unverified'
        | 'unreachable-file';
    file: string;
    line?: number;
    detail: string;
}
// @topic rust-cargo-analysis
export interface RustGraphSide {
    revision: string;
    workspaces: Array<{ manifest: string; members: string[] }>;
    crates: RustCrate[];
    edges: RustEdge[];
    modules: RustModule[];
    uses: RustUseEdge[];
    limits: RustLimit[];
}
// @topic rust-cargo-analysis
export interface RustEdgeChange {
    change: 'added' | 'removed' | 'modified';
    key: string;
    base?: RustEdge;
    head?: RustEdge;
}
// @topic rust-cargo-analysis
export interface RustModuleChange {
    change: 'added' | 'removed' | 'modified';
    id: string;
    base?: RustModule;
    head?: RustModule;
}
// @topic rust-cargo-analysis
export interface RustUseChange {
    change: 'added' | 'removed' | 'modified';
    key: string;
    base?: RustUseEdge;
    head?: RustUseEdge;
}
// @topic rust-cargo-analysis
/** A side is absent when its revision captured no Cargo manifest. */
export interface RustGraphData {
    base?: RustGraphSide;
    head?: RustGraphSide;
    changes: RustEdgeChange[];
    moduleChanges: RustModuleChange[];
    useChanges: RustUseChange[];
}

// @topic rust-cargo-analysis
/** Edge identity: a moved line or a changed optional/feature set keeps the same key. */
export const rustEdgeKey = (e: Pick<RustEdge, 'from' | 'to' | 'kind' | 'dependencyKind' | 'platform'>): string =>
    [e.from, e.to, e.kind, e.dependencyKind, e.platform ?? ''].join(' > ');

// @topic rust-cargo-analysis
/** Use-edge identity: a moved line keeps the same key. */
export const rustUseKey = (u: Pick<RustUseEdge, 'from' | 'to' | 'path'>): string => [u.from, u.to, u.path].join(' > ');
