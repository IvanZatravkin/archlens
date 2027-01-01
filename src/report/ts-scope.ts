// @feature checked-change-reports

import { unavailable, withTypeScriptScope, type EngineProvider } from 'arch-engine/engine';
import { SnapshotFileSystem, type Snapshot } from 'arch-engine/snapshot';
import type { QuerySession } from '../core/engine-contract';
import { resolveSnapshotTsconfig } from '../core/engine-snapshot';
import type { FlowSide } from '../review/model';

// @topic ts-compiler-adapter
export type ReportQuery = () =>
    | { session: QuerySession }
    | { status: 'not-checked'; reason: 'no-tsconfig' | 'compiler-unavailable'; detail: string };

// @topic ts-compiler-adapter
export interface ReportCompiler {
    readonly files: SnapshotFileSystem;
    readonly provider?: EngineProvider;
    readonly query: ReportQuery;
}

// @topic ts-compiler-adapter
export function withReportCompiler<T>(
    snapshot: Snapshot,
    side: FlowSide,
    options: { readonly tsconfig?: string; readonly includeTypeScript?: boolean } | undefined,
    run: (compiler: ReportCompiler) => T,
): T {
    const files = new SnapshotFileSystem(snapshot);
    if (options?.includeTypeScript === false) {
        return run({
            files,
            query: () => ({ status: 'not-checked', reason: 'compiler-unavailable', detail: 'TypeScript disabled' }),
        });
    }
    const { tsconfig = 'tsconfig.json', captured } = resolveSnapshotTsconfig(snapshot, options);
    if (!captured) {
        return run({
            files,
            provider: unavailable('typescript', `TypeScript files exist but ${tsconfig} was not captured`),
            query: () => ({
                status: 'not-checked',
                reason: 'no-tsconfig',
                detail: `${tsconfig} was not captured at ${side}`,
            }),
        });
    }
    return withTypeScriptScope(files, { tsconfig }, (scope) =>
        run({
            files,
            provider: scope.provider,
            query() {
                try {
                    return { session: scope.query() };
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    return {
                        status: 'not-checked',
                        reason: 'compiler-unavailable',
                        detail: `TypeScript compiler unavailable: ${message}`,
                    };
                }
            },
        }),
    );
}
