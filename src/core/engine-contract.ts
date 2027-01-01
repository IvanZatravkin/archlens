// @feature local-source-review

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { compilerIdentity as engineCompilerIdentity } from 'arch-engine/engine';
import type { Engine, EngineProvider, Limit, StoreCache, typescript } from 'arch-engine/engine';
import type { DeclRef } from 'arch-engine/querying';
import type { Snapshot as EngineSnapshot } from 'arch-engine/snapshot';

export type {
    CompilerDiagnostic,
    CompilerNode,
    CompilerNode as NativeCompilerNode,
    CompilerSignature,
    CompilerSymbol,
    CompilerType,
    DeclarationEvidence,
    DeclarationKind,
    DeclRef,
    ModuleObservation,
    ModuleTarget,
    QueryContext,
    QuerySession,
    ReviewSourceTree,
    SignatureParts,
    Source,
    Source as NativeSource,
    SourceTreeFacts,
    Span,
    SymbolLocation,
    SymbolObservation,
    TypeGroup,
    TypeLocation,
    TypeMembers,
    TypeScriptCollection,
    TypeScriptCollection as NativeTypeScriptCollection,
    TypeScriptEvidence,
} from 'arch-engine/querying';
export type { TypeScriptScope, TypeScriptScopeOptions } from 'arch-engine/engine';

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

function manifestName(name: string, ownerManifest: string): string {
    if (name !== 'arch-engine') return name;
    const owner = JSON.parse(readFileSync(ownerManifest, 'utf8')) as { dependencies?: Record<string, string> };
    const spec = owner.dependencies?.[name];
    if (!spec?.startsWith('npm:')) return name;
    const alias = /^npm:(@[^/@\s]+\/arch-engine)(?:@[^\s]+)?$/.exec(spec);
    if (!alias?.[1]) throw new Error(`Invalid arch-engine dependency: ${spec}`);
    return alias[1];
}

// @topic ts-compiler-adapter
/** Walk up from a resolved package entry file to its package.json directory. */
export function resolvePackageRoot(
    name: string,
    entry: string,
    ownerManifest = join(__dirname, '../../package.json'),
): string {
    const expected = manifestName(name, ownerManifest);
    for (let directory = dirname(entry); ; directory = dirname(directory)) {
        const manifest = join(directory, 'package.json');
        if (existsSync(manifest)) {
            const data = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string };
            if (data.name === expected) return directory;
            if (data.name) break;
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

// @topic ts-compiler-adapter
/** ArchLens projects engine evidence using its own config parser and path matcher. */
export function compilerIdentity(packageName = 'arch-engine'): string | undefined {
    try {
        const compiler = engineCompilerIdentity();
        if (!compiler) return undefined;
        const engineEntry = realpathSync(requireFromHere.resolve(`${packageName}/engine`));
        return [
            `${packageName}/${packageVersion(packageName, engineEntry)}`,
            compiler,
            `yaml/${packageVersion('yaml', realpathSync(requireFromHere.resolve('yaml')))}`,
            `minimatch/${packageVersion('minimatch', realpathSync(requireFromHere.resolve('minimatch')))}`,
            'projection/3',
        ].join(';');
    } catch {
        return undefined;
    }
}
