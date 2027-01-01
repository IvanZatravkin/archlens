// @feature decision-and-execution-analysis

import {
    engineExtension,
    type EngineExtension,
    type EngineExtensionOutput,
    type Entity,
    type Limit,
    type LimitScope,
    type Location as EngineLocation,
    type Relation,
} from 'arch-engine/engine';
import { defineFactKey, type FactQuery, type QueryContext } from 'arch-engine/querying';
import type { Location } from '../core/model';
import { extractDecisions } from './extract';
import type { CallBinding, FlowFunction, FlowSnapshot, Gate, Input, Operation } from './model';

const provider = 'typescript';
const kinds = ['function', 'input', 'gate', 'operation', 'call'] as const;
const families = [
    'extension',
    ...kinds.map((kind) => `extension:archlens.decision.${kind}`),
    'relation:extension-link',
];
const memberKinds = new Set(['method', 'constructor', 'property']);

type ExtensionKind = (typeof kinds)[number];
type Attrs = NonNullable<Entity['attrs']>;
type CollectorBase = Pick<EngineExtensionOutput, 'entities' | 'relations'>;
type ModelRow = FlowFunction | Input | Gate | Operation | CallBinding;

// @topic decision-gate-extraction
export interface DecisionFacts {
    readonly schemaVersion: 1;
    readonly snapshot: FlowSnapshot;
}

export const decisionFactsKey = defineFactKey<DecisionFacts>('archlens.decision.v2');

const decisionFacts: FactQuery<DecisionFacts> = {
    cacheKey: `${decisionFactsKey.id}:ts7`,
    key: decisionFactsKey,
    collect(context: QueryContext): readonly DecisionFacts[] {
        if (context.typescript === undefined || context.session === undefined) {
            throw new Error('Decision facts require the captured TypeScript collection.');
        }
        return [{ schemaVersion: 1, snapshot: extractDecisions(context) }];
    },
};

function locationOf(location: Pick<Location, 'file' | 'line' | 'column' | 'endLine' | 'endColumn'>): EngineLocation {
    return {
        file: location.file,
        line: location.line,
        column: location.column,
        ...(location.endLine === undefined ? {} : { endLine: location.endLine }),
        ...(location.endColumn === undefined ? {} : { endColumn: location.endColumn }),
    };
}

function extensionId(kind: ExtensionKind, modelId: string): string {
    return `${provider}:extension:archlens.decision.${kind}:${encodeURIComponent(modelId)}`;
}

function makeEntity(kind: ExtensionKind, modelId: string, name: string | undefined, row: ModelRow): Entity {
    return {
        attrs: { modelId },
        certainty: 'syntax',
        id: extensionId(kind, modelId),
        kind: 'extension',
        location: locationOf(row.location),
        name,
        provider,
        subkind: `archlens.decision.${kind}`,
        ...(kind === 'operation' && 'text' in row ? { text: row.text } : {}),
        ...(kind === 'call' && 'text' in row ? { text: row.text } : {}),
    };
}

function modelDeclarationRef(id: string): { file: string; kind: string; qualifiedName: string } | undefined {
    const hash = id.indexOf('#');
    if (hash < 0) return undefined;
    const colon = id.indexOf(':', hash + 1);
    if (colon < 0) return undefined;
    return { file: id.slice(0, hash), kind: id.slice(hash + 1, colon), qualifiedName: id.slice(colon + 1) };
}

interface EntityFileIndex {
    readonly entitiesByFile: ReadonlyMap<string, readonly Entity[]>;
    readonly moduleByFile: ReadonlyMap<string, Entity>;
    readonly parentOf: ReadonlyMap<string, Entity>;
}

function buildEntityFileIndex(base: CollectorBase): EntityFileIndex {
    const byId = new Map<string, Entity>();
    const moduleByFile = new Map<string, Entity>();
    const entitiesByFile = new Map<string, Entity[]>();
    for (const item of base.entities) {
        byId.set(item.id, item);
        if (item.kind === 'module' && !moduleByFile.has(item.location.file)) {
            moduleByFile.set(item.location.file, item);
        }
        const list = entitiesByFile.get(item.location.file);
        if (list) list.push(item);
        else entitiesByFile.set(item.location.file, [item]);
    }
    const parentOf = new Map<string, Entity>();
    for (const relation of base.relations) {
        if (relation.kind !== 'contains' || !relation.to || parentOf.has(relation.to)) continue;
        const parent = byId.get(relation.from);
        if (parent) parentOf.set(relation.to, parent);
    }
    return { entitiesByFile, moduleByFile, parentOf };
}

function matchesMemberOwner(
    candidate: Entity,
    file: string,
    ownerQualifiedName: string | undefined,
    parentOf: ReadonlyMap<string, Entity>,
): boolean {
    if (ownerQualifiedName === undefined) return true;
    const owner = parentOf.get(candidate.id);
    if (owner === undefined) {
        return (
            candidate.qualifiedName === `${ownerQualifiedName}.${candidate.name ?? ''}` ||
            (candidate.name === undefined && candidate.qualifiedName?.startsWith(`${ownerQualifiedName}.`) === true)
        );
    }
    if (owner.location.file !== file) return false;
    if (owner.kind === 'module') return ownerQualifiedName.startsWith('<class@');
    if (ownerQualifiedName.startsWith('<class@') && owner.name === 'default') return true;
    return (owner.qualifiedName ?? owner.name) === ownerQualifiedName;
}

function declarationFor(id: string, index: EntityFileIndex, loc?: Location): Entity | undefined {
    const ref = modelDeclarationRef(id);
    if (!ref) return undefined;

    const isMemberRef = memberKinds.has(ref.kind);
    const lastDot = ref.qualifiedName.lastIndexOf('.');
    const ownerQualifiedName = lastDot >= 0 ? ref.qualifiedName.slice(0, lastDot) : undefined;
    const memberName = lastDot >= 0 ? ref.qualifiedName.slice(lastDot + 1) : ref.qualifiedName;

    const candidates = index.entitiesByFile.get(ref.file) ?? [];
    const matches = candidates.filter((candidate) => {
        if (isMemberRef) {
            if (candidate.kind !== 'member') return false;
            if (candidate.subkind !== ref.kind && candidate.subkind !== 'member') return false;
            const identityMatches =
                (candidate.qualifiedName ?? candidate.name) === ref.qualifiedName ||
                (ownerQualifiedName !== undefined &&
                    candidate.qualifiedName === undefined &&
                    candidate.name === memberName);
            return identityMatches && matchesMemberOwner(candidate, ref.file, ownerQualifiedName, index.parentOf);
        }
        return (
            candidate.kind === 'declaration' &&
            candidate.subkind === ref.kind &&
            (candidate.qualifiedName ?? candidate.name) === ref.qualifiedName
        );
    });
    if (matches.length === 0) return undefined;
    if (matches.length === 1 || !loc) return matches[0];
    return matches.find((c) => c.location.line === loc.line && c.location.column === loc.column) ?? matches[0];
}

function relationIdentity(relation: Relation): string {
    const role = typeof relation.attrs?.role === 'string' ? `:${relation.attrs.role}` : '';
    return `${relation.kind}:${relation.from}>${relation.to ?? ''}@${relation.location.file}:${relation.location.line}:${relation.location.column}${role}`;
}

function normaliseDecision(facts: readonly DecisionFacts[], base: CollectorBase): EngineExtensionOutput {
    const entities: Entity[] = [];
    const relations: Relation[] = [];
    const limits: Limit[] = [];
    const limitScopes = new Map<Limit, LimitScope>();
    const seenEntities = new Set<string>();
    const seenRelations = new Set<string>();

    const entityIndex = buildEntityFileIndex(base);
    const { moduleByFile } = entityIndex;

    function registerEntity(item: Entity): Entity {
        if (!seenEntities.has(item.id)) {
            seenEntities.add(item.id);
            entities.push(item);
        }
        return item;
    }

    function pushRelation(relation: Relation): void {
        const key = relationIdentity(relation);
        if (seenRelations.has(key)) return;
        seenRelations.add(key);
        relations.push(relation);
    }

    function addLimit(
        detail: string,
        limitFamilies: readonly string[],
        location: Pick<Location, 'file' | 'line' | 'column'> | undefined,
        subjects: readonly string[],
        paths: readonly string[],
    ): void {
        const item: Limit = {
            detail,
            kind: 'not-collected',
            ...(location ? { location: { file: location.file, line: location.line, column: location.column } } : {}),
            provider,
        };
        const uniqueSubjects = [...new Set(subjects)];
        const uniquePaths = [...new Set(paths)];
        limits.push(item);
        limitScopes.set(item, {
            families: [...new Set(limitFamilies)],
            ...(uniquePaths.length > 0 ? { paths: uniquePaths } : {}),
            ...(uniqueSubjects.length > 0 ? { subjects: uniqueSubjects } : {}),
        });
    }

    function contains(from: Entity, to: Entity, location: Location, certainty: Relation['certainty'] = 'syntax'): void {
        pushRelation({
            certainty,
            from: from.id,
            kind: 'contains',
            location: locationOf(location),
            provider,
            resolved: true,
            to: to.id,
        });
    }

    function link(
        from: Entity,
        to: Entity | undefined,
        role: string,
        location: Location,
        certainty: Relation['certainty'] = 'syntax',
        attrs: Attrs = {},
        missingTargetId?: string,
    ): void {
        if (!to) {
            const targetDecl = missingTargetId ? declarationFor(missingTargetId, entityIndex) : undefined;
            const targetRef = missingTargetId ? modelDeclarationRef(missingTargetId) : undefined;
            const subjects = [from.id, ...(targetDecl ? [targetDecl.id] : [])];
            const paths = [
                location.file,
                ...(targetDecl ? [targetDecl.location.file] : targetRef ? [targetRef.file] : []),
            ];
            addLimit(
                `Decision ${role} target is not registered for this captured snapshot.`,
                [`extension:${from.subkind}`, 'relation:extension-link'],
                location,
                subjects,
                paths,
            );
            return;
        }
        pushRelation({
            attrs: { role, ...attrs },
            certainty,
            from: from.id,
            kind: 'extension-link',
            location: locationOf(location),
            provider,
            resolved: true,
            to: to.id,
        });
    }

    for (const { snapshot } of facts) {
        const functionEntities = new Map<string, Entity>();
        const inputs = new Map<string, Entity>();
        const gates = new Map<string, Entity>();

        for (const [id, fn] of Object.entries(snapshot.functions)) {
            const current = registerEntity(makeEntity('function', id, fn.name, fn));
            functionEntities.set(id, current);
            const declaration = declarationFor(id, entityIndex, fn.location);
            const mod = moduleByFile.get(fn.location.file);
            if (declaration) {
                contains(declaration, current, fn.location, 'compiler');
            } else {
                if (mod) contains(mod, current, fn.location);
                addLimit(
                    'Decision function has no matching canonical declaration.',
                    ['extension:archlens.decision.function', 'relation:extension-link'],
                    fn.location,
                    [current.id],
                    [fn.location.file],
                );
            }
            for (const input of fn.inputs) {
                const inputId = `${id}:input:${input.key}`;
                const item = registerEntity(makeEntity('input', inputId, input.name, input));
                inputs.set(inputId, item);
                inputs.set(`${id}:${input.key}`, item);
                contains(current, item, input.location);
            }
            for (const gate of fn.gates) {
                const item = registerEntity(makeEntity('gate', `${id}:gate:${gate.id}`, gate.kind, gate));
                gates.set(`${id}:${gate.id}`, item);
                contains(current, item, gate.location);
            }
        }

        for (const [id, fn] of Object.entries(snapshot.functions)) {
            const current = functionEntities.get(id)!;
            for (const gate of fn.gates) {
                const item = gates.get(`${id}:${gate.id}`)!;
                for (const ref of gate.condition.refs) {
                    const target = inputs.get(`${id}:${ref}`);
                    if (target) {
                        link(item, target, 'decision-input', gate.location);
                    } else {
                        addLimit(
                            'Decision guard input is not registered.',
                            ['extension:archlens.decision.gate', 'relation:extension-link'],
                            gate.location,
                            [item.id],
                            [gate.location.file],
                        );
                    }
                }
            }
            for (const operation of fn.operations) {
                const item = registerEntity(
                    makeEntity('operation', `${id}:operation:${operation.id}`, operation.label, operation),
                );
                contains(current, item, operation.location);
                for (const ref of operation.refs) {
                    const target = inputs.get(`${id}:${ref}`);
                    if (target) {
                        link(item, target, 'decision-input', operation.location);
                    } else {
                        addLimit(
                            'Decision operation input is not registered.',
                            ['extension:archlens.decision.operation', 'relation:extension-link'],
                            operation.location,
                            [item.id],
                            [operation.location.file],
                        );
                    }
                }
                for (const guard of operation.guards) {
                    const target = gates.get(`${id}:${guard.id}`);
                    if (target) {
                        link(item, target, 'decision-guard', operation.location, 'syntax', {
                            arm: guard.arm,
                            ...(guard.origin ? { origin: guard.origin } : {}),
                        });
                    } else {
                        addLimit(
                            'Decision operation guard is not registered.',
                            ['extension:archlens.decision.operation', 'relation:extension-link'],
                            operation.location,
                            [item.id],
                            [operation.location.file],
                        );
                    }
                }
                if (operation.writtenSymbolId) {
                    const target = declarationFor(operation.writtenSymbolId, entityIndex);
                    link(
                        item,
                        target,
                        'decision-write-target',
                        operation.location,
                        'compiler',
                        {},
                        operation.writtenSymbolId,
                    );
                }
                if (operation.targetId) {
                    link(
                        item,
                        functionEntities.get(operation.targetId),
                        'decision-call-target',
                        operation.location,
                        'compiler',
                        {},
                        operation.targetId,
                    );
                }
            }
        }

        for (const call of snapshot.calls) {
            const item = registerEntity(makeEntity('call', call.id, call.text, call));
            const owner =
                functionEntities.get(call.ownerId) ??
                declarationFor(call.ownerId, entityIndex) ??
                moduleByFile.get(call.location.file);
            if (owner) {
                contains(owner, item, call.location);
            } else {
                addLimit(
                    'Decision call has no canonical function or module owner.',
                    ['extension:archlens.decision.call', 'relation:extension-link'],
                    call.location,
                    [item.id],
                    [call.location.file],
                );
            }
            link(
                item,
                functionEntities.get(call.targetId),
                'decision-call-target',
                call.location,
                'compiler',
                {},
                call.targetId,
            );
        }
    }

    return { entities, families, limitScopes, limits, relations };
}

// @topic [decision-gate-extraction, query-engine-evaluation]
export const decisionExtension: EngineExtension = engineExtension(
    decisionFacts,
    normaliseDecision,
    'archlens.decision.normalizer.v2',
);
