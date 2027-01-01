// @feature checked-change-reports

import {
    createTreeSitterProvider,
    getTreeSitterTable,
    LANGUAGE_REGISTRY,
    languageForPath,
    openEngine,
    QueryError,
    rust,
    unavailable,
    yaml,
    type Engine,
    type EngineProvider,
    type StoreCache,
    type TreeSitterLanguageRuntime,
} from 'arch-engine/engine';
import { isSourceFile } from 'arch-engine/core';
import type { RustParser } from 'arch-engine/rust';
import type { WgslParser } from 'arch-engine/wgsl';
import { resolveSnapshotTsconfig, storedReviewSnapshot } from '../core/engine-snapshot';
import type { ChannelConfig, WgslConfig } from '../core/model';
import type { FlowSide, ReviewViewsData } from '../review/model';
import type { ReportDocument } from './model';
import { withReportCompiler, type ReportCompiler, type ReportQuery } from './ts-scope';
import { createComposedWgslProvider } from './wgsl-compose';

// @topic report-claim-checking
export interface ReportCheckOptions {
    engines?: Partial<Record<FlowSide, Engine>>;
    rustParser?: RustParser;
    rustParserKey?: string;
    wgslParser?: WgslParser;
    wgslParserKey?: string;
    wgslConfig?: WgslConfig;
    channels?: readonly ChannelConfig[];
    strict?: boolean;
    tsconfig?: string;
    cacheDirectory?: string;
    cacheRepositoryRoot?: string;
    cache?: StoreCache | false;
    previewOnFault?: boolean;
    readonly treeSitter?: Partial<Record<string, TreeSitterLanguageRuntime>>;
    readonly unavailableLanguages?: Partial<Record<string, string>>;
    includeTypeScript?: boolean;
}

// @topic report-claim-checking
/** Opens an `arch-engine` instance for one review side with TypeScript, Rust, WGSL, YAML, and tree-sitter providers as needed. */
export function openReportEngine(
    data: ReviewViewsData,
    side: FlowSide,
    options?: ReportCheckOptions,
): Engine | undefined {
    const snapshot = storedReviewSnapshot(data, side, { label: side });
    return withReportCompiler(snapshot, side, options, (compiler) => reportGraph(data, compiler, options));
}

// @topic report-claim-checking
export interface ReportEngines {
    engineFor: (side: FlowSide) => Engine | undefined;
    queryFor: (side: FlowSide) => ReportQuery;
}

// @topic report-claim-checking
export function withReportEngines<T>(
    doc: ReportDocument,
    data: ReviewViewsData,
    options: ReportCheckOptions | undefined,
    run: (engines: ReportEngines) => T,
): T {
    const { review } = data;
    const needs = (side: FlowSide) => options?.includeTypeScript ?? reportNeedsTypeScript(doc, data, side);
    const sharedSources = review.sources.base === review.sources.head && review.base.revision === review.head.revision;
    const base = needs('base');
    const head = needs('head');
    const capture = (side: FlowSide) => storedReviewSnapshot(data, side, { label: side });
    const before = base || (sharedSources && head) ? capture('base') : undefined;
    const after = head || (sharedSources && base) ? capture('head') : undefined;
    const check = (left?: ReportCompiler, right?: ReportCompiler): T => {
        const cache = new Map<FlowSide, Engine | undefined>();
        const compiler = (side: FlowSide) => (side === 'base' ? left : right);
        return run({
            engineFor(side) {
                const provided = options?.engines?.[side];
                if (provided) return provided;
                const active = compiler(side);
                const key = active && left === right ? 'head' : side;
                if (!cache.has(key)) {
                    cache.set(
                        key,
                        active
                            ? reportGraph(data, active, options)
                            : openReportEngine(data, side, { ...options, includeTypeScript: false }),
                    );
                }
                return cache.get(key);
            },
            queryFor: (side) =>
                compiler(side)?.query ??
                (() => ({
                    status: 'not-checked',
                    reason: 'compiler-unavailable',
                    detail: 'TypeScript disabled',
                })),
        });
    };
    // An injected graph has no live checker. Only identical captures may share one lease.
    if (
        before &&
        after &&
        before.revision === after.revision &&
        before.root === after.root &&
        before.source === after.source &&
        before.fingerprint === after.fingerprint &&
        resolveSnapshotTsconfig(after, options).captured
    ) {
        return withReportCompiler(after, 'head', options, (compiler) => check(compiler, compiler));
    }
    const withHead = (left?: ReportCompiler) =>
        head && after ? withReportCompiler(after, 'head', options, (right) => check(left, right)) : check(left);
    return base && before ? withReportCompiler(before, 'base', options, withHead) : withHead();
}

function reportGraph(
    data: ReviewViewsData,
    compiler: ReportCompiler,
    options?: ReportCheckOptions,
): Engine | undefined {
    const snapshot = compiler.files.snapshot;
    const paths = [...Object.keys(snapshot.files), ...snapshot.uncaptured.map((entry) => entry.path)];
    const presentLanguages = new Set<string>();
    for (const filePath of paths) {
        const entry = languageForPath(filePath);
        if (entry) presentLanguages.add(entry.id);
    }
    const providers: EngineProvider[] = [];
    for (const entry of LANGUAGE_REGISTRY) {
        if (!presentLanguages.has(entry.id)) continue;
        switch (entry.collector) {
            case 'typescript': {
                if (compiler.provider && paths.some(isSourceFile)) providers.push(compiler.provider);
                break;
            }
            case 'rust':
                providers.push(
                    options?.rustParser !== undefined
                        ? rust({
                              parser: options.rustParser,
                              ...(options.rustParserKey ? { parserKey: options.rustParserKey } : {}),
                          })
                        : unavailable('rust', 'Rust files exist but tree-sitter-rust parser was not initialized'),
                );
                break;
            case 'wgsl': {
                const wgslConfig = options?.wgslConfig ?? data.wgslConfig;
                providers.push(
                    options?.wgslParser !== undefined
                        ? createComposedWgslProvider({
                              parser: options.wgslParser,
                              ...(options.wgslParserKey ? { parserKey: options.wgslParserKey } : {}),
                              ...(wgslConfig ? { wgslConfig } : {}),
                          })
                        : unavailable('wgsl', 'WGSL files exist but Naga IR parser was not initialized'),
                );
                break;
            }
            case 'yaml':
                providers.push(yaml());
                break;
            case 'tree-sitter': {
                const unavailableReason = options?.unavailableLanguages?.[entry.id];
                const runtime = options?.treeSitter?.[entry.id];
                const table = getTreeSitterTable(entry.id);
                if (unavailableReason !== undefined) {
                    providers.push(
                        unavailable(
                            entry.id,
                            unavailableReason ||
                                `${entry.displayName} files exist but the ${entry.displayName} grammar was not loaded`,
                        ),
                    );
                } else if (runtime !== undefined && table !== undefined) {
                    providers.push(createTreeSitterProvider(table, { runtime }));
                } else {
                    providers.push(
                        unavailable(
                            entry.id,
                            `${entry.displayName} files exist but the ${entry.displayName} grammar was not loaded`,
                        ),
                    );
                }
                break;
            }
            case 'none':
                providers.push(unavailable(entry.id, `${entry.displayName} files exist but no grammar is installed`));
                break;
        }
    }
    if (!providers.length) return undefined;

    // Omit cacheDirectory when a StoreCache adapter is supplied; otherwise arch-engine opens a
    // second diskStoreCache and re-writes the full store JSON payload on every cache hit.
    const hasCustomStoreCache = options?.cache !== undefined && options.cache !== false;
    return openEngine(compiler.files, {
        providers,
        ...(options?.cache !== undefined ? { cache: options.cache } : {}),
        ...(!hasCustomStoreCache && options?.cacheDirectory !== undefined
            ? { cacheDirectory: options.cacheDirectory }
            : {}),
        ...(!hasCustomStoreCache && options?.cacheRepositoryRoot !== undefined
            ? { cacheRepositoryRoot: options.cacheRepositoryRoot }
            : {}),
    });
}

// @topic anchor-resolution
export interface ResolvedQueryEntity {
    readonly kind: string;
    readonly subkind: string;
    readonly provider?: string;
    readonly name?: string;
    readonly qualifiedName?: string;
}

// @topic anchor-resolution
export function resolveQueryAnchor(
    engine: Engine,
    query: unknown,
):
    | { ok: true; file: string; line: number; endLine: number; entity: ResolvedQueryEntity }
    | { ok: false; message: string } {
    try {
        const entity = engine.fromJSON(query as Parameters<Engine['fromJSON']>[0]).one();
        const attrQualifiedName =
            typeof entity.attrs?.qualifiedName === 'string' ? entity.attrs.qualifiedName : undefined;
        const qualifiedName = attrQualifiedName ?? entity.qualifiedName ?? entity.name;
        return {
            ok: true,
            file: entity.location.file,
            line: entity.location.line,
            endLine: entity.location.endLine ?? entity.location.line,
            entity: {
                kind: entity.kind,
                subkind: entity.subkind,
                provider: entity.provider,
                ...(entity.name !== undefined ? { name: entity.name } : {}),
                ...(qualifiedName !== undefined ? { qualifiedName } : {}),
            },
        };
    } catch (error) {
        if (error instanceof QueryError) return { ok: false, message: error.message };
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
}

function visitReportAnchors(
    doc: ReportDocument,
    onAnchor: (anc: Record<string, unknown>, side: FlowSide | undefined) => void,
    onDocMeta?: (meta: { typeKind?: unknown; arrowKind?: unknown; side?: FlowSide }) => void,
): void {
    const single = doc.revision !== undefined;
    const record = (value: unknown): Record<string, unknown> | undefined =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : undefined;
    const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
    const visit = (value: unknown, fallbackSide?: FlowSide) => {
        const anc = record(value);
        if (!anc) return;
        const rawAt = anc.at ?? fallbackSide ?? (single ? 'head' : undefined);
        const side = rawAt === 'base' || rawAt === 'head' ? rawAt : undefined;
        onAnchor(anc, side);
    };
    const anchors = (value: unknown, fallbackSide?: FlowSide) => list(value).forEach((v) => visit(v, fallbackSide));

    const types = record(doc.types);
    if (types) {
        for (const spec of Object.values(types)) {
            const typeSpec = record(spec);
            if (!typeSpec) continue;
            onDocMeta?.({ typeKind: typeSpec.kind });
            visit(typeSpec.anchor);
            anchors(typeSpec.anchors);
        }
    }

    for (const lane of list(doc.lanes)) visit(record(lane)?.anchor);
    for (const pic of list(doc.pictures)) {
        const picture = record(pic);
        if (!picture) continue;
        const picSide = picture.side === 'base' || picture.side === 'head' ? picture.side : single ? 'head' : undefined;
        for (const boxValue of list(picture.boxes)) {
            const box = record(boxValue);
            if (!box) continue;
            anchors(box.anchors, picSide);
            for (const portValue of [...list(box.inputs), ...list(box.outputs)]) {
                const port = record(portValue);
                if (!port) continue;
                visit(port.anchor, picSide);
                anchors(port.anchors, picSide);
            }
        }
        for (const arrowValue of list(picture.arrows)) {
            const arrow = record(arrowValue);
            if (!arrow) continue;
            onDocMeta?.({ arrowKind: arrow.kind, side: picSide });
            anchors(arrow.anchors, picSide);
        }
    }
    const frame = record(doc.frame);
    if (frame) {
        const frameSide = frame.side === 'base' ? 'base' : 'head';
        for (const res of list(frame.resources)) {
            const resource = record(res);
            if (!resource) continue;
            visit(resource.anchor, frameSide);
            anchors(resource.anchors, frameSide);
        }
        for (const value of list(frame.steps)) {
            const step = record(value);
            if (!step) continue;
            visit(step.anchor, frameSide);
            anchors(step.anchors, frameSide);
            const coalesces = record(step.coalesces);
            if (coalesces) {
                visit(coalesces.anchor, frameSide);
                anchors(coalesces.anchors, frameSide);
            }
            for (const access of [...list(step.reads), ...list(step.writes)]) {
                const acc = record(access);
                if (!acc) continue;
                visit(acc.anchor, frameSide);
                anchors(acc.anchors, frameSide);
            }
        }
    }
}

// @topic anchor-resolution
export function reportQueryAnchorSides(doc: ReportDocument): { base: boolean; head: boolean } {
    const sides = { base: false, head: false };
    visitReportAnchors(doc, (anc, side) => {
        if (anc.query === undefined || !side) return;
        sides[side] = true;
    });
    return sides;
}

function sidePaths(data: ReviewViewsData, side: FlowSide): string[] {
    return [...Object.keys(data.review.sources[side]), ...data.review[side].inventory];
}

function queryTargetsOnlyNonTs(query: unknown): boolean {
    if (!Array.isArray(query) || query.length === 0) return false;
    const first = query[0];
    if (!Array.isArray(first) || first[0] !== 'files') return false;
    const arg = first[1];
    const patterns = typeof arg === 'string' ? [arg] : Array.isArray(arg) ? arg : [];
    return patterns.length > 0 && patterns.every((p) => typeof p === 'string' && /\.(?:rs|wgsl)$/i.test(p));
}

// @topic report-claim-checking
/**
 * True when checking `doc` on `side` touches any TypeScript/JavaScript source, symbol, query, or arrow kind
 * that requires the TypeScript compiler provider.
 */
export function reportNeedsTypeScript(doc: ReportDocument, data: ReviewViewsData, side: FlowSide): boolean {
    const nodeFiles = new Map<string, string>();
    for (const node of data.review.nodes) {
        const s =
            side === 'head'
                ? (node.after ?? (node.status !== 'removed' ? node : undefined))
                : (node.before ?? (node.status !== 'added' ? node : undefined));
        if (s) nodeFiles.set(node.id, s.file);
    }
    let needed = false;
    visitReportAnchors(
        doc,
        (anc, ancSide) => {
            if (needed || ancSide !== side) return;
            if (typeof anc.file === 'string' && isSourceFile(anc.file)) {
                needed = true;
                return;
            }
            if (typeof anc.symbol === 'string') {
                const file = nodeFiles.get(anc.symbol) ?? anc.symbol.split('#')[0] ?? '';
                if (!file.endsWith('.rs') && !file.endsWith('.wgsl')) {
                    needed = true;
                    return;
                }
            }
            if (anc.query !== undefined && !queryTargetsOnlyNonTs(anc.query)) {
                needed = true;
            }
        },
        (meta) => {
            if (needed) return;
            if (meta.typeKind === 'ts') needed = true;
            if ((meta.arrowKind === 'render' || meta.arrowKind === 'channel') && meta.side === side) needed = true;
        },
    );
    return needed;
}

// @topic source-classification
export function sideHasRustSources(data: ReviewViewsData, side: FlowSide): boolean {
    return sidePaths(data, side).some((filePath) => languageForPath(filePath)?.id === 'rust');
}

// @topic source-classification
export function sideHasWgslSources(data: ReviewViewsData, side: FlowSide): boolean {
    return sidePaths(data, side).some((filePath) => languageForPath(filePath)?.id === 'wgsl');
}

// @topic source-classification
/** Returns sorted unique tree-sitter language ids present in `side` sources or inventory. */
export function sideTreeSitterLanguages(data: ReviewViewsData, side: FlowSide): readonly string[] {
    const ids = new Set<string>();
    for (const filePath of sidePaths(data, side)) {
        const lang = languageForPath(filePath);
        if (lang?.collector === 'tree-sitter') ids.add(lang.id);
    }
    return [...ids].sort();
}
