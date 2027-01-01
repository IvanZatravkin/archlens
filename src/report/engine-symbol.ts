// @feature checked-change-reports

import { languageForPath, readLimits, type Engine, type Entity, type Limit } from 'arch-engine/engine';

// @topic anchor-resolution
export type SymbolPresence =
    | { readonly state: 'found'; readonly entity: Entity }
    | { readonly state: 'absent' }
    | { readonly state: 'unknown'; readonly reason: string };

const BLOCKING_LIMIT_KINDS = new Set<Limit['kind']>(['not-collected', 'parse-error', 'uncaptured']);

function isBlockingLimit(limit: Limit): boolean {
    return BLOCKING_LIMIT_KINDS.has(limit.kind);
}

function isLimitRelevantToFile(limit: Limit, file: string, providers: ReadonlySet<string> | undefined): boolean {
    if (limit.location?.file === file || limit.targetFile === file) return true;
    if (limit.pathKind === 'directory' && limit.location?.file !== undefined) {
        return limit.location.file === '.' || file.startsWith(`${limit.location.file}/`);
    }
    if (limit.location === undefined && limit.targetFile === undefined) {
        return providers === undefined || limit.provider === undefined || providers.has(limit.provider);
    }
    return false;
}

// @topic anchor-resolution
/**
 * Strips the Go package prefix that `arch-engine` prepends to qualified names
 * (the repo-relative directory, or the declared package name at the repo root).
 */
export function stripGoPackagePrefix(file: string, qualifiedName: string): string | undefined {
    const slash = file.lastIndexOf('/');
    if (slash > 0) {
        const prefix = `${file.slice(0, slash)}.`;
        return qualifiedName.startsWith(prefix) && qualifiedName.length > prefix.length
            ? qualifiedName.slice(prefix.length)
            : undefined;
    }
    const dot = qualifiedName.indexOf('.');
    return dot > 0 && dot + 1 < qualifiedName.length ? qualifiedName.slice(dot + 1) : undefined;
}

// @topic anchor-resolution
/** Matches an entity's qualified name exactly or, for Go, without its package prefix. */
export function matchesEntityQualifiedName(entity: Entity, qualifiedName: string): boolean {
    const attrQname = typeof entity.attrs?.qualifiedName === 'string' ? entity.attrs.qualifiedName : undefined;
    if (entity.qualifiedName === qualifiedName || attrQname === qualifiedName) return true;
    if (entity.qualifiedName === undefined && attrQname === undefined) return entity.name === qualifiedName;
    if (entity.provider !== 'go') return false;
    return (
        (entity.qualifiedName !== undefined &&
            stripGoPackagePrefix(entity.location.file, entity.qualifiedName) === qualifiedName) ||
        (attrQname !== undefined && stripGoPackagePrefix(entity.location.file, attrQname) === qualifiedName)
    );
}

function dedupeLimits(limits: readonly Limit[]): Limit[] {
    const seen = new Set<string>();
    const out: Limit[] = [];
    for (const limit of limits) {
        const key = `${limit.kind}\0${limit.provider ?? ''}\0${limit.location?.file ?? ''}\0${limit.targetFile ?? ''}\0${limit.detail}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(limit);
    }
    return out;
}

// @topic anchor-resolution
/** Splits a `file#QualifiedName` symbol reference into its file path and qualified symbol name. */
export function splitSymbolRef(rawSymbol: string): { file: string; qualifiedName: string } | undefined {
    const hash = rawSymbol.indexOf('#');
    if (hash <= 0 || hash === rawSymbol.length - 1) return undefined;
    return {
        file: rawSymbol.slice(0, hash),
        qualifiedName: rawSymbol.slice(hash + 1),
    };
}

// @topic anchor-resolution
/** Probes an `arch-engine` instance for an exact qualified declaration or member within `file`. */
export function presence(engine: Engine | undefined, file: string, qualifiedName: string): SymbolPresence {
    if (!engine) return { state: 'unknown', reason: `No syntax engine available for ${file}` };
    if (!file || !qualifiedName) {
        return { state: 'unknown', reason: 'Symbol lookup requires both file and qualifiedName' };
    }

    const moduleResult = engine.query().files(file).all();
    const declResult = engine.query().files(file).declarations().all();
    // YAML is declaration-only; querying members() on it emits a spurious not-collected limit.
    const memberResult =
        languageForPath(file)?.collector === 'yaml' ? undefined : engine.query().files(file).members().all();
    const memberItems = memberResult?.items ?? [];
    const memberLimits = memberResult?.limits ?? [];

    const fileModules = moduleResult.items.filter((entity) => entity.location.file === file);
    const queryProviders = new Set<string>();
    for (const entity of [...fileModules, ...declResult.items, ...memberItems]) {
        if (entity.location.file === file) queryProviders.add(entity.provider);
    }

    const queryLimits = [...moduleResult.limits, ...declResult.limits, ...memberLimits];
    for (const limit of queryLimits) {
        if (limit.provider !== undefined && isLimitRelevantToFile(limit, file, undefined)) {
            queryProviders.add(limit.provider);
        }
    }

    const blocking = dedupeLimits([
        ...queryLimits.filter((limit) => isBlockingLimit(limit) && isLimitRelevantToFile(limit, file, undefined)),
        ...readLimits(engine).filter(
            (limit) => isBlockingLimit(limit) && isLimitRelevantToFile(limit, file, queryProviders),
        ),
    ]);
    if (blocking.length > 0) {
        return { state: 'unknown', reason: blocking.map((limit) => limit.detail).join('; ') };
    }

    const byId = new Map<string, Entity>();
    for (const entity of [...declResult.items, ...memberItems]) {
        if (entity.location.file === file && matchesEntityQualifiedName(entity, qualifiedName)) {
            byId.set(entity.id, entity);
        }
    }
    const matches = [...byId.values()];
    if (matches.length === 1) return { state: 'found', entity: matches[0]! };
    if (matches.length > 1) {
        const lines = matches.map((entity) => `line ${entity.location.line}`).join(', ');
        return {
            state: 'unknown',
            reason: `Ambiguous symbol "${qualifiedName}" in ${file} (${matches.length} definitions: ${lines})`,
        };
    }

    if (fileModules.length === 0) {
        return { state: 'unknown', reason: `File ${file} was not parsed by any syntax provider` };
    }
    return { state: 'absent' };
}

// @topic anchor-resolution
/** Resolves a `file#QualifiedName` symbol string against an `arch-engine` instance. */
export function resolveEngineSymbol(engine: Engine | undefined, rawSymbol: string): SymbolPresence {
    const parsed = splitSymbolRef(rawSymbol);
    if (!parsed) {
        return {
            state: 'unknown',
            reason: `Symbol "${rawSymbol}" must be qualified as file#QualifiedName`,
        };
    }
    return presence(engine, parsed.file, parsed.qualifiedName);
}
