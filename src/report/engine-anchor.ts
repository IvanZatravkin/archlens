import {
    openEngine,
    QueryError,
    rust,
    typescript,
    unavailable,
    type Engine,
    type EngineProvider,
    type StoreCache,
} from 'arch-engine/engine';
import { isSourceFile } from 'arch-engine/core';
import type { RustParser } from 'arch-engine/rust';
import type { WgslParser } from 'arch-engine/wgsl';
import { resolveSnapshotTsconfig, storedReviewSnapshot } from '../core/engine-snapshot';
import type { WgslConfig } from '../core/model';
import type { FlowSide, ReviewViewsData } from '../review/model';
import type { ReportDocument } from './model';
import { createComposedWgslProvider } from './wgsl-compose';

export interface ReportCheckOptions {
    engines?: Partial<Record<FlowSide, Engine>>;
    rustParser?: RustParser;
    rustParserKey?: string;
    wgslParser?: WgslParser;
    wgslParserKey?: string;
    wgslConfig?: WgslConfig;
    tsconfig?: string;
    cacheDirectory?: string;
    cacheRepositoryRoot?: string;
    cache?: StoreCache | false;
    previewOnFault?: boolean;
}

/** Opens an `arch-engine` instance for one review side with TypeScript, Rust, and WGSL providers as needed. */
export function openReportEngine(
    data: ReviewViewsData,
    side: FlowSide,
    options?: ReportCheckOptions,
): Engine | undefined {
    const snapshot = storedReviewSnapshot(data, side, { label: side });
    const paths = [...Object.keys(snapshot.files), ...snapshot.uncaptured.map((entry) => entry.path)];
    const providers: EngineProvider[] = [];
    if (paths.some(isSourceFile)) {
        const { tsconfig = 'tsconfig.json', captured } = resolveSnapshotTsconfig(snapshot, options);
        providers.push(
            captured
                ? typescript({ tsconfig })
                : unavailable('typescript', `TypeScript files exist but ${tsconfig} was not captured`),
        );
    }
    if (paths.some((filePath) => filePath.endsWith('.rs'))) {
        providers.push(
            options?.rustParser !== undefined
                ? rust({
                      parser: options.rustParser,
                      ...(options.rustParserKey ? { parserKey: options.rustParserKey } : {}),
                  })
                : unavailable('rust', 'Rust files exist but tree-sitter-rust parser was not initialized'),
        );
    }
    if (paths.some((filePath) => filePath.endsWith('.wgsl'))) {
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
    }
    if (!providers.length) return undefined;

    // Omit cacheDirectory when a StoreCache adapter is supplied; otherwise arch-engine opens a
    // second diskStoreCache and re-writes the full store JSON payload on every cache hit.
    const hasCustomStoreCache = options?.cache !== undefined && options.cache !== false;
    return openEngine(snapshot, {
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

export function resolveQueryAnchor(
    engine: Engine,
    query: unknown,
): { ok: true; file: string; line: number; endLine: number } | { ok: false; message: string } {
    try {
        const entity = engine.fromJSON(query as Parameters<Engine['fromJSON']>[0]).one();
        return {
            ok: true,
            file: entity.location.file,
            line: entity.location.line,
            endLine: entity.location.endLine ?? entity.location.line,
        };
    } catch (error) {
        if (error instanceof QueryError) return { ok: false, message: error.message };
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
}

export function reportQueryAnchorSides(doc: ReportDocument): { base: boolean; head: boolean } {
    const single = doc.revision !== undefined;
    const sides = { base: false, head: false };
    const record = (value: unknown): Record<string, unknown> | undefined =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : undefined;
    const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
    const mark = (value: unknown) => {
        const anc = record(value);
        if (!anc || anc.query === undefined) return;
        const side = anc.at ?? (single ? 'head' : undefined);
        if (side === 'base') sides.base = true;
        else if (side === 'head') sides.head = true;
    };
    const anchors = (value: unknown) => list(value).forEach(mark);

    const types = record(doc.types);
    if (types) {
        for (const spec of Object.values(types)) {
            const typeSpec = record(spec);
            if (!typeSpec) continue;
            mark(typeSpec.anchor);
            anchors(typeSpec.anchors);
        }
    }

    for (const lane of list(doc.lanes)) mark(record(lane)?.anchor);
    for (const pic of list(doc.pictures)) {
        const picture = record(pic);
        if (!picture) continue;
        for (const boxValue of list(picture.boxes)) {
            const box = record(boxValue);
            if (!box) continue;
            anchors(box.anchors);
            for (const portValue of [...list(box.inputs), ...list(box.outputs)]) {
                const port = record(portValue);
                if (!port) continue;
                mark(port.anchor);
                anchors(port.anchors);
            }
        }
        for (const arrow of list(picture.arrows)) anchors(record(arrow)?.anchors);
    }
    const frame = record(doc.frame);
    if (frame) {
        for (const res of list(frame.resources)) {
            const resource = record(res);
            if (!resource) continue;
            mark(resource.anchor);
            anchors(resource.anchors);
        }
        for (const value of list(frame.steps)) {
            const step = record(value);
            if (!step) continue;
            mark(step.anchor);
            anchors(step.anchors);
            const coalesces = record(step.coalesces);
            if (coalesces) {
                mark(coalesces.anchor);
                anchors(coalesces.anchors);
            }
            for (const access of [...list(step.reads), ...list(step.writes)]) {
                const acc = record(access);
                if (!acc) continue;
                mark(acc.anchor);
                anchors(acc.anchors);
            }
        }
    }
    return sides;
}

export function sideHasRustSources(data: ReviewViewsData, side: FlowSide): boolean {
    return (
        Object.keys(data.review.sources[side]).some((filePath) => filePath.endsWith('.rs')) ||
        data.review[side].inventory.some((filePath) => filePath.endsWith('.rs'))
    );
}

export function sideHasWgslSources(data: ReviewViewsData, side: FlowSide): boolean {
    return (
        Object.keys(data.review.sources[side]).some((filePath) => filePath.endsWith('.wgsl')) ||
        data.review[side].inventory.some((filePath) => filePath.endsWith('.wgsl'))
    );
}
