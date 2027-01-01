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
import type { Location, Snapshot } from '../core/model';
import { extractExecution } from './extract';
import type { ExecutionConfig, ExecutionContext, ExecutionGap, ExecutionProcedure, ExecutionSnapshot } from './model';

const provider = 'typescript';
const kinds = ['context', 'procedure', 'reach', 'binding', 'event', 'endpoint', 'message', 'gap'] as const;
const families = [
    'extension',
    ...kinds.map((kind) => `extension:archlens.execution.${kind}`),
    'relation:extension-link',
];

const memberKinds = new Set(['method', 'constructor', 'property']);
const missingEvidenceGapCodes = new Set([
    'analysis-limit',
    'context-limit',
    'entry-required',
    'missing-entry',
    'missing-entry-symbol',
    'worker-entry-unresolved',
    'message-endpoint-unresolved',
    'receiver-unresolved',
    'callback-contract-unknown',
    'noncloneable-payload',
    'invalid-transfer',
]);

type ExtensionKind = (typeof kinds)[number];
type Attrs = NonNullable<Entity['attrs']>;
type CollectorBase = Pick<EngineExtensionOutput, 'entities' | 'relations'>;

// @topic points-to-execution
export interface ExecutionFacts {
    readonly schemaVersion: 1;
    readonly snapshot: ExecutionSnapshot;
}

export type ExecutionCollector = (context: QueryContext, snapshot: Pick<Snapshot, 'files'>) => ExecutionSnapshot;

export const executionFactsKey = defineFactKey<ExecutionFacts>('archlens.execution.v2');

function locationOf(location: EngineLocation): EngineLocation {
    return {
        file: location.file,
        line: location.line,
        column: location.column,
        ...(location.endLine === undefined ? {} : { endLine: location.endLine }),
        ...(location.endColumn === undefined ? {} : { endColumn: location.endColumn }),
    };
}

function extensionId(kind: ExtensionKind, modelId: string): string {
    return `${provider}:extension:archlens.execution.${kind}:${encodeURIComponent(modelId)}`;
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
    if (owner === undefined) return candidate.qualifiedName === `${ownerQualifiedName}.${candidate.name ?? ''}`;
    if (owner.location.file !== file) return false;
    if (owner.kind === 'module') return ownerQualifiedName.startsWith('<class@');
    if (ownerQualifiedName.startsWith('<class@') && owner.name === 'default') return true;
    return (owner.qualifiedName ?? owner.name) === ownerQualifiedName;
}

function declarationFor(id: string, index: EntityFileIndex, loc?: Location): Entity | undefined {
    if (id.endsWith('#file')) {
        return index.moduleByFile.get(id.slice(0, -'#file'.length));
    }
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

function makeEntity(
    kind: ExtensionKind,
    modelId: string,
    name: string | undefined,
    location: EngineLocation,
    certainty: Entity['certainty'],
    attrs: Attrs,
    text?: string,
): Entity {
    return {
        attrs: { modelId, ...attrs },
        certainty,
        id: extensionId(kind, modelId),
        kind: 'extension',
        location: locationOf(location),
        name,
        provider,
        subkind: `archlens.execution.${kind}`,
        ...(text !== undefined ? { text } : {}),
    };
}

function relationIdentity(relation: Relation): string {
    const role = typeof relation.attrs?.role === 'string' ? `:${relation.attrs.role}` : '';
    return `${relation.kind}:${relation.from}>${relation.to ?? ''}@${relation.location.file}:${relation.location.line}:${relation.location.column}${role}`;
}

function normaliseExecution(facts: readonly ExecutionFacts[], base: CollectorBase): EngineExtensionOutput {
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

    function contains(
        from: Entity,
        to: Entity,
        location: EngineLocation,
        certainty: Relation['certainty'] = 'syntax',
    ): void {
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
        location: EngineLocation,
        certainty: Relation['certainty'] = 'syntax',
        extraAttrs: Attrs = {},
    ): void {
        if (!to) {
            addLimit(
                `Execution ${role} target is not registered for this captured snapshot.`,
                [`extension:${from.subkind}`, 'relation:extension-link'],
                location,
                [from.id],
                [location.file],
            );
            return;
        }
        pushRelation({
            attrs: { role, ...extraAttrs },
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
        const contextEntities = new Map<string, Entity>();
        const contextModels = new Map<string, ExecutionContext>();
        const procedureEntities = new Map<string, Entity>();
        const procedureModels = new Map<string, ExecutionProcedure>();
        const procedureOwners = new Map<string, Entity>();
        const endpointEntities = new Map<string, Entity>();
        const eventEntities = new Map<string, Entity>();
        const eventModels = new Map<string, ExecutionSnapshot['events'][number]>();

        for (const ctx of snapshot.contexts) {
            contextModels.set(ctx.id, ctx);
            const moduleOwner = moduleByFile.get(ctx.entryFile);
            const loc = ctx.location ?? moduleOwner?.location;
            if (!loc) {
                addLimit(
                    `Execution context ${ctx.label} has no captured location.`,
                    ['extension', 'extension:archlens.execution.context', 'relation:extension-link'],
                    undefined,
                    [],
                    [ctx.entryFile],
                );
                continue;
            }
            const item = registerEntity(
                makeEntity(
                    'context',
                    ctx.id,
                    ctx.label,
                    loc,
                    ctx.entrySource === 'worker-construction' ? 'compiler' : 'syntax',
                    {
                        runtimeKind: ctx.kind,
                        entryFile: ctx.entryFile,
                        entrySource: ctx.entrySource,
                        mode: ctx.mode,
                        family: ctx.family,
                        ...(ctx.parentId ? { parentId: ctx.parentId } : {}),
                    },
                ),
            );
            contextEntities.set(ctx.id, item);
            const owner = moduleByFile.get(loc.file) ?? moduleOwner;
            if (owner) {
                contains(owner, item, loc);
            } else {
                addLimit(
                    `Execution context ${ctx.label} has no canonical module owner.`,
                    ['extension:archlens.execution.context', 'relation:extension-link'],
                    loc,
                    [item.id],
                    [loc.file],
                );
            }
        }
        for (const ctx of snapshot.contexts) {
            if (!ctx.parentId) continue;
            const child = contextEntities.get(ctx.id);
            if (!child) continue;
            link(child, contextEntities.get(ctx.parentId), 'execution-parent-context', child.location);
        }

        for (const proc of snapshot.procedures) {
            procedureModels.set(proc.id, proc);
            const item = registerEntity(
                makeEntity('procedure', proc.id, proc.name, proc.location, proc.symbolId ? 'compiler' : 'syntax', {
                    procedureKind: proc.kind,
                    file: proc.file,
                    ...(proc.symbolId ? { symbolId: proc.symbolId } : {}),
                }),
            );
            procedureEntities.set(proc.id, item);
        }
        for (const proc of snapshot.procedures) {
            const item = procedureEntities.get(proc.id)!;
            const mod = moduleByFile.get(proc.file);
            if (proc.kind === 'module') {
                if (mod) {
                    contains(mod, item, proc.location);
                    procedureOwners.set(proc.id, mod);
                } else {
                    addLimit(
                        'Execution module procedure has no canonical module owner.',
                        ['extension:archlens.execution.procedure', 'relation:extension-link'],
                        proc.location,
                        [item.id],
                        [proc.location.file],
                    );
                }
                continue;
            }
            if (proc.symbolId) {
                const declaration = declarationFor(proc.symbolId, entityIndex, proc.location);
                if (declaration) {
                    contains(declaration, item, proc.location, 'compiler');
                    procedureOwners.set(proc.id, declaration);
                    continue;
                }
                const ref = modelDeclarationRef(proc.symbolId);
                const isNestedLocalVariable = ref?.kind === 'variable' && ref.qualifiedName.includes('.');
                if (isNestedLocalVariable && mod) {
                    contains(mod, item, proc.location);
                    procedureOwners.set(proc.id, mod);
                    continue;
                }
                if (mod) contains(mod, item, proc.location);
                addLimit(
                    'Execution procedure has no matching canonical declaration.',
                    ['extension:archlens.execution.procedure', 'relation:extension-link'],
                    proc.location,
                    [item.id],
                    [proc.location.file],
                );
                continue;
            }
            let owner: Entity | undefined;
            if (proc.kind === 'initializer') {
                const marker = proc.id.lastIndexOf('::initializer');
                const classId = marker > 0 ? proc.id.slice(0, marker) : undefined;
                owner = (classId ? declarationFor(classId, entityIndex, proc.location) : undefined) ?? mod;
            } else if (proc.kind === 'callback') {
                const marker = proc.id.lastIndexOf('::callback');
                const parentId = marker > 0 ? proc.id.slice(0, marker) : undefined;
                owner = (parentId ? procedureEntities.get(parentId) : undefined) ?? mod;
            } else {
                owner = mod;
            }
            if (owner) {
                contains(owner, item, proc.location);
                procedureOwners.set(proc.id, owner);
            } else {
                addLimit(
                    'Execution procedure has no canonical owner.',
                    ['extension:archlens.execution.procedure', 'relation:extension-link'],
                    proc.location,
                    [item.id],
                    [proc.location.file],
                );
            }
        }

        for (const reach of snapshot.reachable) {
            const item = registerEntity(
                makeEntity('reach', reach.id, reach.trigger || reach.via, reach.location, 'compiler', {
                    contextId: reach.contextId,
                    procedureId: reach.procedureId,
                    via: reach.via,
                    trigger: reach.trigger,
                    ...(reach.fromProcedure ? { fromProcedure: reach.fromProcedure } : {}),
                    ...(reach.policy !== undefined ? { policy: reach.policy } : {}),
                }),
            );
            const owner =
                (reach.fromProcedure ? procedureEntities.get(reach.fromProcedure) : undefined) ??
                procedureEntities.get(reach.procedureId) ??
                moduleByFile.get(reach.location.file);
            if (owner) contains(owner, item, reach.location, 'compiler');
            else
                addLimit(
                    'Execution reachability fact has no canonical owner.',
                    ['extension:archlens.execution.reach', 'relation:extension-link'],
                    reach.location,
                    [item.id],
                    [reach.location.file],
                );
            link(item, contextEntities.get(reach.contextId), 'execution-context', reach.location, 'compiler');
            link(item, procedureEntities.get(reach.procedureId), 'execution-procedure', reach.location, 'compiler');
            if (reach.fromProcedure) {
                link(item, procedureEntities.get(reach.fromProcedure), 'execution-caller', reach.location, 'compiler');
            }
        }

        for (const binding of snapshot.bindings) {
            const item = registerEntity(
                makeEntity(
                    'binding',
                    binding.id,
                    `${binding.parameter}=${binding.argument}`,
                    binding.location,
                    'compiler',
                    {
                        contextId: binding.contextId,
                        targetId: binding.targetId,
                        callerId: binding.callerId,
                        parameter: binding.parameter,
                        argument: binding.argument,
                        ...(binding.valueKinds.length > 0 ? { valueKinds: binding.valueKinds.join(',') } : {}),
                    },
                ),
            );
            const owner = procedureEntities.get(binding.callerId) ?? moduleByFile.get(binding.location.file);
            if (owner) contains(owner, item, binding.location, 'compiler');
            else
                addLimit(
                    'Execution binding has no canonical owner.',
                    ['extension:archlens.execution.binding', 'relation:extension-link'],
                    binding.location,
                    [item.id],
                    [binding.location.file],
                );
            link(item, contextEntities.get(binding.contextId), 'execution-context', binding.location, 'compiler');
            link(item, procedureEntities.get(binding.targetId), 'execution-procedure', binding.location, 'compiler');
            link(item, procedureEntities.get(binding.callerId), 'execution-caller', binding.location, 'compiler');
        }

        for (const event of snapshot.events) {
            eventModels.set(event.id, event);
            const endpointKey = event.endpoint ?? event.channelId;
            if (endpointKey) {
                let ep = endpointEntities.get(endpointKey);
                if (!ep) {
                    ep = registerEntity(
                        makeEntity(
                            'endpoint',
                            endpointKey,
                            event.channelId ?? endpointKey,
                            event.location,
                            'compiler',
                            {
                                contextId: event.contextId,
                                ...(event.channelId ? { channelId: event.channelId } : {}),
                            },
                        ),
                    );
                    endpointEntities.set(endpointKey, ep);
                    const epOwner = procedureEntities.get(event.procedureId) ?? moduleByFile.get(event.location.file);
                    if (epOwner) contains(epOwner, ep, event.location, 'compiler');
                }
                link(ep, contextEntities.get(event.contextId), 'execution-context', event.location, 'compiler');
            }

            const item = registerEntity(
                makeEntity(
                    'event',
                    event.id,
                    event.kind,
                    event.location,
                    'compiler',
                    {
                        eventKind: event.kind,
                        contextId: event.contextId,
                        procedureId: event.procedureId,
                        ...(event.targetContextId ? { targetContextId: event.targetContextId } : {}),
                        ...(event.endpoint ? { endpoint: event.endpoint } : {}),
                        ...(event.channelId ? { channelId: event.channelId } : {}),
                        ...(event.movement ? { movement: event.movement } : {}),
                        ...(event.callbackId ? { callbackId: event.callbackId } : {}),
                        ...(event.trigger ? { trigger: event.trigger } : {}),
                    },
                    event.text,
                ),
            );
            eventEntities.set(event.id, item);
            const owner = procedureEntities.get(event.procedureId) ?? moduleByFile.get(event.location.file);
            if (owner) contains(owner, item, event.location, 'compiler');
            else
                addLimit(
                    'Execution event has no canonical owner.',
                    ['extension:archlens.execution.event', 'relation:extension-link'],
                    event.location,
                    [item.id],
                    [event.location.file],
                );
            link(item, contextEntities.get(event.contextId), 'execution-context', event.location, 'compiler');
            link(item, procedureEntities.get(event.procedureId), 'execution-procedure', event.location, 'compiler');
            if (event.targetContextId) {
                link(
                    item,
                    contextEntities.get(event.targetContextId),
                    'execution-target-context',
                    event.location,
                    'compiler',
                );
            }
            if (event.callbackId) {
                link(item, procedureEntities.get(event.callbackId), 'execution-receiver', event.location, 'compiler');
            }
            if (endpointKey) {
                link(item, endpointEntities.get(endpointKey), 'execution-channel', event.location, 'compiler');
            }
        }

        for (const msg of snapshot.messages) {
            const sendEvent = eventModels.get(msg.sendId);
            const receiveEvent = eventModels.get(msg.receiveId);
            const loc = sendEvent?.location ?? receiveEvent?.location;
            if (!loc) {
                const subjects = [
                    contextEntities.get(msg.sourceContext)?.id,
                    contextEntities.get(msg.targetContext)?.id,
                ].filter((id): id is string => id !== undefined);
                const paths = [
                    contextModels.get(msg.sourceContext)?.entryFile,
                    contextModels.get(msg.targetContext)?.entryFile,
                ].filter((file): file is string => file !== undefined);
                addLimit(
                    `Execution message ${msg.channelId} has no captured send or receive event location.`,
                    ['extension:archlens.execution.message', 'relation:extension-link'],
                    undefined,
                    subjects,
                    paths,
                );
                continue;
            }
            const sendEndpointKey = sendEvent?.endpoint ?? sendEvent?.channelId ?? msg.channelId;
            if (!endpointEntities.has(sendEndpointKey)) {
                const ep = registerEntity(
                    makeEntity('endpoint', sendEndpointKey, msg.channelId, loc, 'compiler', {
                        channelId: msg.channelId,
                        contextId: msg.sourceContext,
                    }),
                );
                endpointEntities.set(sendEndpointKey, ep);
                const epOwner =
                    (sendEvent ? procedureEntities.get(sendEvent.procedureId) : undefined) ??
                    moduleByFile.get(loc.file);
                if (epOwner) contains(epOwner, ep, loc, 'compiler');
                link(ep, contextEntities.get(msg.sourceContext), 'execution-context', loc, 'compiler');
            }

            const item = registerEntity(
                makeEntity('message', msg.id, `${msg.channelId}:${msg.movement}`, loc, 'compiler', {
                    sendId: msg.sendId,
                    receiveId: msg.receiveId,
                    sourceContext: msg.sourceContext,
                    targetContext: msg.targetContext,
                    channelId: msg.channelId,
                    movement: msg.movement,
                    evidence: msg.evidence,
                }),
            );
            const owner =
                (sendEvent ? procedureEntities.get(sendEvent.procedureId) : undefined) ??
                (receiveEvent ? procedureEntities.get(receiveEvent.procedureId) : undefined) ??
                moduleByFile.get(loc.file);
            if (owner) contains(owner, item, loc, 'compiler');
            else
                addLimit(
                    'Execution message link has no canonical owner.',
                    ['extension:archlens.execution.message', 'relation:extension-link'],
                    loc,
                    [item.id],
                    [loc.file],
                );
            link(item, eventEntities.get(msg.sendId), 'execution-send', loc, 'compiler');
            link(item, eventEntities.get(msg.receiveId), 'execution-receiver', loc, 'compiler');
            link(item, contextEntities.get(msg.sourceContext), 'execution-context', loc, 'compiler');
            link(item, contextEntities.get(msg.targetContext), 'execution-target-context', loc, 'compiler');
            link(item, endpointEntities.get(sendEndpointKey), 'execution-channel', loc, 'compiler');
            const receiveEndpointKey = receiveEvent?.endpoint ?? receiveEvent?.channelId;
            if (receiveEndpointKey && receiveEndpointKey !== sendEndpointKey) {
                link(item, endpointEntities.get(receiveEndpointKey), 'execution-peer-channel', loc, 'compiler');
            }
        }

        const snapshotSubjects = [
            ...[...contextEntities.values()].map((item) => item.id),
            ...[...procedureEntities.values()].map((item) => item.id),
            ...[...procedureOwners.values()].map((item) => item.id),
        ];
        const snapshotPaths = [
            ...snapshot.contexts.map((ctx) => ctx.entryFile),
            ...snapshot.procedures.map((proc) => proc.file),
        ];

        let hasAnalysisLimitGap = false;
        for (const gap of snapshot.gaps) {
            if (gap.code === 'analysis-limit') hasAnalysisLimitGap = true;
            const ctxEntity = gap.contextId ? contextEntities.get(gap.contextId) : undefined;
            const procEntity = gap.procedureId ? procedureEntities.get(gap.procedureId) : undefined;
            const declOwner = gap.procedureId ? procedureOwners.get(gap.procedureId) : undefined;
            const loc = gap.location ?? procEntity?.location ?? ctxEntity?.location;

            let gapEntity: Entity | undefined;
            if (loc) {
                gapEntity = registerEntity(
                    makeEntity(
                        'gap',
                        gap.id,
                        gap.code,
                        loc,
                        'syntax',
                        {
                            code: gap.code,
                            ...(gap.contextId ? { contextId: gap.contextId } : {}),
                            ...(gap.procedureId ? { procedureId: gap.procedureId } : {}),
                        },
                        gap.detail,
                    ),
                );
                const owner = procEntity ?? moduleByFile.get(loc.file);
                if (owner) contains(owner, gapEntity, loc);
                if (gap.contextId) link(gapEntity, ctxEntity, 'execution-context', loc);
                if (gap.procedureId) link(gapEntity, procEntity, 'execution-procedure', loc);
            }

            if (missingEvidenceGapCodes.has(gap.code)) {
                addLimit(
                    gap.detail,
                    gapFamiliesFor(gap),
                    loc,
                    gapSubjects(gap, gapEntity, ctxEntity, procEntity, declOwner, snapshotSubjects),
                    gapPaths(gap, loc, contextModels, procedureModels, snapshotPaths),
                );
            }
        }

        if (!snapshot.converged && !hasAnalysisLimitGap) {
            addLimit(
                `Execution propagation did not converge within ${snapshot.passes} passes.`,
                families,
                undefined,
                snapshotSubjects,
                snapshotPaths,
            );
        }
    }

    return { entities, families, limitScopes, limits, relations };
}

function gapFamiliesFor(gap: ExecutionGap): readonly string[] {
    switch (gap.code) {
        case 'analysis-limit':
        case 'context-limit':
            return families;
        case 'entry-required':
        case 'missing-entry':
        case 'missing-entry-symbol':
            return [
                'extension:archlens.execution.context',
                'extension:archlens.execution.reach',
                'extension:archlens.execution.event',
                'extension:archlens.execution.message',
                'relation:extension-link',
            ];
        case 'worker-entry-unresolved':
            return [
                'extension:archlens.execution.context',
                'extension:archlens.execution.event',
                'extension:archlens.execution.gap',
                'relation:extension-link',
            ];
        case 'callback-contract-unknown':
            return [
                'extension:archlens.execution.reach',
                'extension:archlens.execution.gap',
                'relation:extension-link',
            ];
        default:
            return [
                'extension:archlens.execution.endpoint',
                'extension:archlens.execution.event',
                'extension:archlens.execution.message',
                'extension:archlens.execution.gap',
                'relation:extension-link',
            ];
    }
}

function gapSubjects(
    gap: ExecutionGap,
    gapEntity: Entity | undefined,
    ctxEntity: Entity | undefined,
    procEntity: Entity | undefined,
    declOwner: Entity | undefined,
    snapshotSubjects: readonly string[],
): readonly string[] {
    const direct = [gapEntity?.id, ctxEntity?.id, procEntity?.id, declOwner?.id].filter(
        (id): id is string => id !== undefined,
    );
    if (direct.length > 0) return direct;
    if (gap.code === 'analysis-limit' || gap.code === 'context-limit' || gap.code === 'entry-required') {
        return snapshotSubjects;
    }
    return [];
}

function gapPaths(
    gap: ExecutionGap,
    loc: Pick<Location, 'file'> | undefined,
    contextModels: ReadonlyMap<string, ExecutionContext>,
    procedureModels: ReadonlyMap<string, ExecutionProcedure>,
    snapshotPaths: readonly string[],
): readonly string[] {
    const direct = [
        loc?.file,
        gap.contextId ? contextModels.get(gap.contextId)?.entryFile : undefined,
        gap.procedureId ? procedureModels.get(gap.procedureId)?.file : undefined,
    ].filter((file): file is string => file !== undefined);
    if (direct.length > 0) return direct;
    if (gap.code === 'analysis-limit' || gap.code === 'context-limit' || gap.code === 'entry-required') {
        return snapshotPaths;
    }
    return [];
}

function isSnapshot(value: unknown): value is Pick<Snapshot, 'files'> {
    return (
        typeof value === 'object' &&
        value !== null &&
        'files' in value &&
        typeof (value as Pick<Snapshot, 'files'>).files === 'object' &&
        (value as Pick<Snapshot, 'files'>).files !== null
    );
}

function snapshotFilesFromContext(context: QueryContext): Pick<Snapshot, 'files'> {
    const files: Record<string, string> = Object.create(null);
    for (const filePath of context.files.listFiles()) {
        const text = context.files.text(filePath);
        if (text !== undefined) files[filePath] = text;
    }
    return { files };
}

function canonicalExecutionValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalExecutionValue);
    if (value === null || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
        if (record[key] !== undefined) sorted[key] = canonicalExecutionValue(record[key]);
    }
    return sorted;
}

// @topic [points-to-execution, query-engine-evaluation]
/** Register raw execution facts and navigable execution extension entities and links. */
export function executionEngineExtension(
    snapshot?: Pick<Snapshot, 'files'> | ExecutionConfig,
    collect?: ExecutionCollector | ExecutionConfig,
): EngineExtension {
    const explicitSnapshot = isSnapshot(snapshot) ? snapshot : undefined;
    const config = !isSnapshot(snapshot) ? snapshot : typeof collect === 'function' ? undefined : collect;
    const collector = typeof collect === 'function' ? collect : undefined;
    const queryCacheKey = collector
        ? undefined
        : `${executionFactsKey.id}:ts7:${JSON.stringify(canonicalExecutionValue(config ?? {}))}`;

    const query: FactQuery<ExecutionFacts> = {
        ...(queryCacheKey !== undefined ? { cacheKey: queryCacheKey } : {}),
        key: executionFactsKey,
        collect(context: QueryContext): readonly ExecutionFacts[] {
            if (context.typescript === undefined || context.session === undefined) {
                throw new Error('Execution facts require the captured TypeScript collection.');
            }
            const resolvedSnapshot = explicitSnapshot ?? snapshotFilesFromContext(context);
            const result = collector
                ? collector(context, resolvedSnapshot)
                : extractExecution(context, resolvedSnapshot, undefined, config);
            return [{ schemaVersion: 1, snapshot: result }];
        },
    };
    return engineExtension(query, normaliseExecution, collector ? undefined : 'archlens.execution.normalizer.v2');
}
