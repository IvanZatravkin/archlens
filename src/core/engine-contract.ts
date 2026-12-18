import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Engine, EngineProvider, Limit, StoreCache, typescript } from 'arch-engine/engine';
import type { DeclRef, QueryContext, SourceTreeFacts } from 'arch-engine/querying';
import type { Snapshot as EngineSnapshot } from 'arch-engine/snapshot';

export type {
    CompilerNode,
    DeclarationEvidence,
    DeclarationKind,
    DeclRef,
    ModuleObservation,
    ModuleTarget,
    ReviewSourceTree,
    Source,
    Span,
    SymbolObservation,
    TypeScriptCollection,
    TypeScriptEvidence,
} from 'arch-engine/querying';

export type TypeScriptProject = NonNullable<QueryContext['project']>;
export type { SourceTreeFacts };

export type TypeScriptProviderOptions = Parameters<typeof typescript>[0];

export type ConfigureTypeScript = (options: TypeScriptProviderOptions) => EngineProvider;
export type ReadLimits = (engine: Engine, provider?: 'typescript') => readonly Limit[];
export type OpenTypeScript = (
    capture: EngineSnapshot,
    options?: TypeScriptProviderOptions & { readonly cache?: StoreCache | false },
) => Engine;

export type ExtensionLinkRole =
    | 'execution-context'
    | 'execution-procedure'
    | 'execution-caller'
    | 'execution-receiver'
    | 'execution-send'
    | 'execution-channel'
    | 'execution-binding'
    | 'decision-guard'
    | 'decision-input'
    | 'decision-call-target'
    | 'decision-write-target';

export type ExtensionFamily =
    | `archlens.execution.${'context' | 'procedure' | 'reach' | 'binding' | 'event' | 'endpoint' | 'message' | 'gap'}`
    | `archlens.decision.${'function' | 'input' | 'gate' | 'operation' | 'call'}`;

export interface ExtensionLinkArg {
    readonly kind: 'extension-link';
    readonly role?: string;
}

export interface ReviewSideResult {
    readonly analysis: import('./model').Analysis;
    readonly execution: import('../execution/model').ExecutionSnapshot;
    readonly decision: import('../decision/model').FlowSnapshot;
}

/** Build the canonical ArchLens declaration ID from an Engine declaration reference. */
export const idOf = (ref: DeclRef): string => `${ref.file}#${ref.kind}:${ref.qualifiedName}`;

const requireFromHere = createRequire(__filename);

/** Walk up from a resolved package entry file to its package.json directory. */
export function resolvePackageRoot(name: string, entry: string): string {
    for (let directory = dirname(entry); ; directory = dirname(directory)) {
        const manifest = join(directory, 'package.json');
        if (existsSync(manifest)) {
            const data = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string };
            if (data.name === name) return directory;
        }
        const parent = dirname(directory);
        if (parent === directory) break;
    }
    throw new Error(`Cannot resolve installed package root: ${name}`);
}

function packageVersion(name: string, entry: string): string {
    const root = resolvePackageRoot(name, entry);
    const data = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string };
    if (data.version) return data.version;
    throw new Error(`Cannot resolve installed package version: ${name}`);
}

/** Identifies every implementation and runtime dependency that can change cached analysis. */
export function compilerIdentity(packageName = 'arch-engine'): string {
    const engineEntry = realpathSync(requireFromHere.resolve(`${packageName}/engine`));
    const engineRequire = createRequire(engineEntry);
    const tsMorph = engineRequire('ts-morph') as { ts: { version: string } };
    return [
        `${packageName}/${packageVersion(packageName, engineEntry)}`,
        `ts-morph/${packageVersion('ts-morph', realpathSync(engineRequire.resolve('ts-morph')))}`,
        `typescript/${tsMorph.ts.version}`,
        `yaml/${packageVersion('yaml', realpathSync(requireFromHere.resolve('yaml')))}`,
        `minimatch/${packageVersion('minimatch', realpathSync(requireFromHere.resolve('minimatch')))}`,
        'projection/1',
    ].join(';');
}
