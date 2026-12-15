import {
    readLimits,
    relationKey,
    type Engine,
    type Entity,
    type Limit,
    type Location,
    type Relation,
} from 'arch-engine/engine';
import { sourceTreeFactsKey, type SourceTreeFacts } from 'arch-engine/querying';
import type { FlowSide } from '../review/model';
import { changedLines, type ReportFacts, type SideFacts } from './facts';
import type { TsReturnReceiptChecker } from './ts-assignability';
import {
    PROOF_DISPLAY,
    type ArrowProofModel,
    type ReportElementSpec,
    type ReportFinding,
    type ReportOmittedLink,
    type ReportPictureSpec,
    type ResolvedAnchor,
} from './model';

const CONTAINER_SUBKINDS = new Set(['class', 'interface', 'namespace', 'enum']);
const CONCRETE_CALLABLE_SUBKINDS = new Set(['function', 'constructor', 'method']);
const NON_CONCRETE_PARENT_SUBKINDS = new Set(['interface', 'type']);
const TS_SOURCE_RE = /\.[cm]?[jt]sx?$/u;
const TS_DECL_RE = /\.d\.[cm]?ts$/u;
const MAX_OMITTED_SAMPLES = 3;

export interface CallSideIndex {
    readonly side: FlowSide;
    readonly entitiesById: ReadonlyMap<string, Entity>;
    readonly modulesByFile: ReadonlyMap<string, Entity>;
    readonly declarationsByFile: ReadonlyMap<string, readonly Entity[]>;
    readonly sitesByFile: ReadonlyMap<string, readonly Entity[]>;
    readonly containsParent: ReadonlyMap<string, string>;
    readonly containsChildren: ReadonlyMap<string, readonly string[]>;
    readonly enclosingCallableByEntity: ReadonlyMap<string, string>;
    readonly abstractClassIds: ReadonlySet<string>;
    readonly allCallRelations: readonly Relation[];
    readonly callRelationsByFile: ReadonlyMap<string, readonly Relation[]>;
    readonly referencesByFile: ReadonlyMap<string, readonly Relation[]>;
    readonly importsByFile: ReadonlyMap<string, readonly Relation[]>;
    readonly limits: readonly Limit[];
    readonly limitsByFile: ReadonlyMap<string, readonly Limit[]>;
    readonly limitsByProvider: ReadonlyMap<string, readonly Limit[]>;
    readonly globalLimits: readonly Limit[];
    readonly uncapturedFiles: ReadonlySet<string>;
}

export interface LineRange {
    readonly file: string;
    readonly line: number;
    readonly endLine: number;
}

export interface BoxScope {
    readonly boxId: string;
    readonly entityIds: ReadonlySet<string>;
    readonly ranges: readonly LineRange[];
    readonly subtractedEntityIds: ReadonlySet<string>;
    readonly subtractedRanges: readonly LineRange[];
    readonly files: ReadonlySet<string>;
    readonly isModuleLevel: boolean;
    readonly overlapping: boolean;
}

export interface BoxOverlap {
    readonly boxes: readonly string[];
    readonly file: string;
    readonly detail: string;
}

export interface BoxScopeResult {
    readonly side: FlowSide;
    readonly boxes: ReadonlyMap<string, BoxScope>;
    readonly overlappingBoxes: ReadonlySet<string>;
    readonly overlaps: readonly BoxOverlap[];
    readonly findings: readonly ReportFinding[];
}

export interface ArrowCallCheckResult {
    readonly proof: ArrowProofModel;
    readonly findingLevel: 'pass' | 'warn' | 'fail';
    readonly findingMessage: string;
}

function pushToMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
    const existing = map.get(key);
    if (existing) existing.push(value);
    else map.set(key, [value]);
}

function spanEndLine(loc: { readonly line: number; readonly endLine?: number }): number {
    return loc.endLine ?? loc.line;
}

function spansOverlapLines(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
    return aStart <= bEnd && bStart <= aEnd;
}

function spanSize(loc: Location): [number, number] {
    const lines = spanEndLine(loc) - loc.line;
    const cols = (loc.endColumn ?? Number.MAX_SAFE_INTEGER) - loc.column;
    return [lines, cols];
}

function compareSpans(a: Location, b: Location): number {
    const [al, ac] = spanSize(a);
    const [bl, bc] = spanSize(b);
    return al - bl || ac - bc;
}

function positionInSpan(outer: Location, inner: Location): boolean {
    const outerEndLine = spanEndLine(outer);
    const innerEndLine = spanEndLine(inner);
    if (inner.line < outer.line || innerEndLine > outerEndLine) return false;
    if (inner.line === outer.line && inner.column < outer.column) return false;
    if (
        innerEndLine === outerEndLine &&
        outer.endColumn !== undefined &&
        inner.endColumn !== undefined &&
        inner.endColumn > outer.endColumn
    ) {
        return false;
    }
    return true;
}

function collectDescendants(rootId: string, containsChildren: ReadonlyMap<string, readonly string[]>): Set<string> {
    const result = new Set<string>([rootId]);
    const queue = [rootId];
    for (let i = 0; i < queue.length; i++) {
        const children = containsChildren.get(queue[i]!) ?? [];
        for (const childId of children) {
            if (result.has(childId)) continue;
            result.add(childId);
            queue.push(childId);
        }
    }
    return result;
}

/**
 * Index entities, call/construct/contains/reference/import relations, and limits
 * in a single pass per `(engine, side)`.
 */
export function buildCallSideIndex(engine: Engine, side: FlowSide): CallSideIndex {
    const modules = engine.graph.entities('module');
    const declarations = engine.graph.entities('declaration');
    const members = engine.graph.entities('member');
    const sites = engine.graph.entities('site');
    const callRelations = engine.graph.relations(['calls', 'constructs']);
    const containsRelations = engine.graph.relations(['contains']);
    const contextRelations = engine.graph.relations(['references', 'imports', 're-exports']);
    const limits = readLimits(engine);
    const sourceTreeFacts: readonly SourceTreeFacts[] =
        typeof engine.facts === 'function' ? engine.facts(sourceTreeFactsKey) : [];

    const entitiesById = new Map<string, Entity>();
    const modulesByFile = new Map<string, Entity>();
    const declarationsByFile = new Map<string, Entity[]>();
    const sitesByFile = new Map<string, Entity[]>();

    for (const mod of modules) {
        entitiesById.set(mod.id, mod);
        if (!modulesByFile.has(mod.location.file)) {
            modulesByFile.set(mod.location.file, mod);
        }
    }
    for (const entity of declarations) {
        entitiesById.set(entity.id, entity);
        pushToMapList(declarationsByFile, entity.location.file, entity);
    }
    for (const entity of members) {
        entitiesById.set(entity.id, entity);
        pushToMapList(declarationsByFile, entity.location.file, entity);
    }
    for (const site of sites) {
        entitiesById.set(site.id, site);
        pushToMapList(sitesByFile, site.location.file, site);
    }

    const containsParent = new Map<string, string>();
    const containsChildren = new Map<string, string[]>();
    for (const rel of containsRelations) {
        if (rel.to === undefined) continue;
        containsParent.set(rel.to, rel.from);
        pushToMapList(containsChildren, rel.from, rel.to);
    }

    const enclosingCallableByEntity = new Map<string, string>();
    for (const entity of entitiesById.values()) {
        let cur: string | undefined = entity.id;
        const visited = new Set<string>();
        while (cur !== undefined && !visited.has(cur)) {
            visited.add(cur);
            const currentEntity = entitiesById.get(cur);
            if (
                currentEntity &&
                (currentEntity.kind === 'module' ||
                    ((currentEntity.kind === 'declaration' || currentEntity.kind === 'member') &&
                        CONCRETE_CALLABLE_SUBKINDS.has(currentEntity.subkind)))
            ) {
                enclosingCallableByEntity.set(entity.id, currentEntity.id);
                break;
            }
            cur = containsParent.get(cur);
        }
    }

    const abstractClassIds = new Set<string>();
    for (const tree of sourceTreeFacts) {
        for (const cls of tree.classes ?? []) {
            if (!cls.abstract) continue;
            const fileDecls = declarationsByFile.get(cls.filePath) ?? [];
            for (const decl of fileDecls) {
                if (
                    decl.subkind === 'class' &&
                    decl.location.line === cls.line &&
                    decl.location.column === cls.column
                ) {
                    abstractClassIds.add(decl.id);
                }
            }
        }
    }

    const callRelationsByFile = new Map<string, Relation[]>();
    for (const rel of callRelations) {
        pushToMapList(callRelationsByFile, rel.location.file, rel);
    }

    const referencesByFile = new Map<string, Relation[]>();
    const importsByFile = new Map<string, Relation[]>();
    for (const rel of contextRelations) {
        if (rel.kind === 'references') {
            pushToMapList(referencesByFile, rel.location.file, rel);
        } else if (rel.kind === 'imports' || rel.kind === 're-exports') {
            pushToMapList(importsByFile, rel.location.file, rel);
        }
    }

    const limitsByFile = new Map<string, Limit[]>();
    const limitsByProvider = new Map<string, Limit[]>();
    const globalLimits: Limit[] = [];
    const uncapturedFiles = new Set<string>();

    for (const limit of limits) {
        if (limit.provider) {
            pushToMapList(limitsByProvider, limit.provider, limit);
        }
        const locFile = limit.location?.file;
        if (locFile) {
            pushToMapList(limitsByFile, locFile, limit);
        } else {
            globalLimits.push(limit);
        }
        if (limit.targetFile && limit.targetFile !== locFile) {
            pushToMapList(limitsByFile, limit.targetFile, limit);
        }
        if (limit.kind === 'uncaptured') {
            if (locFile) uncapturedFiles.add(locFile);
            if (limit.targetFile) uncapturedFiles.add(limit.targetFile);
        }
    }

    return {
        side,
        entitiesById,
        modulesByFile,
        declarationsByFile,
        sitesByFile,
        containsParent,
        containsChildren,
        enclosingCallableByEntity,
        abstractClassIds,
        allCallRelations: callRelations,
        callRelationsByFile,
        referencesByFile,
        importsByFile,
        limits,
        limitsByFile,
        limitsByProvider,
        globalLimits,
        uncapturedFiles,
    };
}

interface RawBoxClaim {
    readonly boxId: string;
    readonly file: string;
    readonly line: number;
    readonly endLine: number;
    readonly rootEntityId?: string;
    readonly isContainer: boolean;
    readonly isModuleLevel: boolean;
    readonly claimedEntityIds: Set<string>;
}

/**
 * Map each box's resolved anchors on `pic.side` to its owned code scope
 * and flag overlapping claims between distinct boxes.
 */
export function buildBoxScopes(
    pic: ReportPictureSpec,
    anchorsByBox: Map<string, ResolvedAnchor[]>,
    index: CallSideIndex,
): BoxScopeResult {
    const claimsByFile = new Map<string, RawBoxClaim[]>();
    const boxEntityIds = new Map<string, Set<string>>();
    const boxRanges = new Map<string, LineRange[]>();
    const boxSubtractedEntities = new Map<string, Set<string>>();
    const boxSubtractedRanges = new Map<string, LineRange[]>();
    const boxFiles = new Map<string, Set<string>>();
    const boxModuleLevel = new Map<string, boolean>();

    for (const box of pic.boxes ?? []) {
        const entities = new Set<string>();
        const ranges: LineRange[] = [];
        const subtractedEntities = new Set<string>();
        const subtractedRanges: LineRange[] = [];
        const files = new Set<string>();
        let hasModuleClaim = false;

        boxEntityIds.set(box.id, entities);
        boxRanges.set(box.id, ranges);
        boxSubtractedEntities.set(box.id, subtractedEntities);
        boxSubtractedRanges.set(box.id, subtractedRanges);
        boxFiles.set(box.id, files);

        const anchors = (anchorsByBox.get(box.id) ?? []).filter((a) => a.side === pic.side);
        for (const anchor of anchors) {
            files.add(anchor.file);
            const decls = index.declarationsByFile.get(anchor.file) ?? [];
            const enclosing = decls.filter(
                (d) => d.location.line <= anchor.line && spanEndLine(d.location) >= anchor.endLine,
            );

            let narrowest: Entity | undefined;
            for (const candidate of enclosing) {
                if (!narrowest || compareSpans(candidate.location, narrowest.location) < 0) {
                    narrowest = candidate;
                }
            }

            const claimed = new Set<string>();
            let claimLine = anchor.line;
            let claimEndLine = anchor.endLine;
            let isContainer = false;
            let isModuleLevel = false;

            if (narrowest) {
                isContainer = CONTAINER_SUBKINDS.has(narrowest.subkind);
                claimLine = narrowest.location.line;
                claimEndLine = spanEndLine(narrowest.location);
                for (const id of collectDescendants(narrowest.id, index.containsChildren)) {
                    claimed.add(id);
                }
            } else {
                isModuleLevel = true;
                hasModuleClaim = true;
                for (const d of decls) {
                    if (spansOverlapLines(d.location.line, spanEndLine(d.location), anchor.line, anchor.endLine)) {
                        for (const id of collectDescendants(d.id, index.containsChildren)) {
                            claimed.add(id);
                        }
                    }
                }
                for (const s of index.sitesByFile.get(anchor.file) ?? []) {
                    if (spansOverlapLines(s.location.line, spanEndLine(s.location), anchor.line, anchor.endLine)) {
                        claimed.add(s.id);
                    }
                }
            }

            for (const id of claimed) entities.add(id);
            ranges.push({ file: anchor.file, line: claimLine, endLine: claimEndLine });

            const claim: RawBoxClaim = {
                boxId: box.id,
                file: anchor.file,
                line: claimLine,
                endLine: claimEndLine,
                ...(narrowest ? { rootEntityId: narrowest.id } : {}),
                isContainer,
                isModuleLevel,
                claimedEntityIds: claimed,
            };
            pushToMapList(claimsByFile, anchor.file, claim);
        }
        boxModuleLevel.set(box.id, hasModuleClaim);
    }

    const overlaps: BoxOverlap[] = [];
    const findings: ReportFinding[] = [];
    const overlappingBoxes = new Set<string>();
    const seenOverlapKeys = new Set<string>();

    const recordOverlap = (boxA: string, boxB: string, file: string, line: number, endLine: number) => {
        const sorted = [boxA, boxB].sort();
        const key = `${sorted[0]}\0${sorted[1]}\0${file}`;
        if (seenOverlapKeys.has(key)) return;
        seenOverlapKeys.add(key);
        overlappingBoxes.add(boxA);
        overlappingBoxes.add(boxB);
        const spanText = line === endLine ? `${line}` : `${line}-${endLine}`;
        const detail = `overlapping box claim (${sorted.join(', ')}) at ${file}:${spanText}`;
        overlaps.push({ boxes: sorted, file, detail });
        findings.push({
            level: 'warn',
            what: `picture ${pic.id}`,
            message: detail,
        });
    };

    const canSubtract = (outer: RawBoxClaim, inner: RawBoxClaim): boolean => {
        const strictlyInside =
            outer.line <= inner.line &&
            inner.endLine <= outer.endLine &&
            (outer.line < inner.line || inner.endLine < outer.endLine);
        if (!strictlyInside) return false;
        if (outer.isModuleLevel || outer.isContainer) {
            return inner.rootEntityId === undefined || inner.rootEntityId !== outer.rootEntityId;
        }
        return inner.rootEntityId !== undefined && inner.rootEntityId !== outer.rootEntityId;
    };

    for (const [file, fileClaims] of claimsByFile) {
        for (let i = 0; i < fileClaims.length; i++) {
            const c1 = fileClaims[i]!;
            for (let j = i + 1; j < fileClaims.length; j++) {
                const c2 = fileClaims[j]!;
                if (c1.boxId === c2.boxId) continue;

                if (c1.rootEntityId !== undefined && c1.rootEntityId === c2.rootEntityId) {
                    recordOverlap(c1.boxId, c2.boxId, file, c1.line, c1.endLine);
                    continue;
                }

                if (!spansOverlapLines(c1.line, c1.endLine, c2.line, c2.endLine)) continue;

                if (canSubtract(c1, c2)) {
                    const subEntities = boxSubtractedEntities.get(c1.boxId)!;
                    for (const id of c2.claimedEntityIds) subEntities.add(id);
                    boxSubtractedRanges.get(c1.boxId)!.push({ file, line: c2.line, endLine: c2.endLine });
                } else if (canSubtract(c2, c1)) {
                    const subEntities = boxSubtractedEntities.get(c2.boxId)!;
                    for (const id of c1.claimedEntityIds) subEntities.add(id);
                    boxSubtractedRanges.get(c2.boxId)!.push({ file, line: c1.line, endLine: c1.endLine });
                } else {
                    recordOverlap(
                        c1.boxId,
                        c2.boxId,
                        file,
                        Math.max(c1.line, c2.line),
                        Math.min(c1.endLine, c2.endLine),
                    );
                }
            }
        }
    }

    const boxes = new Map<string, BoxScope>();
    for (const box of pic.boxes ?? []) {
        boxes.set(box.id, {
            boxId: box.id,
            entityIds: boxEntityIds.get(box.id)!,
            ranges: boxRanges.get(box.id)!,
            subtractedEntityIds: boxSubtractedEntities.get(box.id)!,
            subtractedRanges: boxSubtractedRanges.get(box.id)!,
            files: boxFiles.get(box.id)!,
            isModuleLevel: boxModuleLevel.get(box.id) ?? false,
            overlapping: overlappingBoxes.has(box.id),
        });
    }

    return {
        side: pic.side,
        boxes,
        overlappingBoxes,
        overlaps,
        findings,
    };
}

function locationInRanges(file: string, line: number, endLine: number, ranges: readonly LineRange[]): boolean {
    return ranges.some((r) => r.file === file && r.line <= line && endLine <= r.endLine);
}

function entityOwnedByScope(entityId: string, scope: BoxScope): boolean {
    return scope.entityIds.has(entityId) && !scope.subtractedEntityIds.has(entityId);
}

function locationOwnedByScope(file: string, line: number, endLine: number, scope: BoxScope): boolean {
    return (
        locationInRanges(file, line, endLine, scope.ranges) &&
        !locationInRanges(file, line, endLine, scope.subtractedRanges)
    );
}

function parseToTextParts(toText: string | undefined): { file?: string; symbol?: string } {
    if (!toText) return {};
    const hashIdx = toText.indexOf('#');
    if (hashIdx < 0) return { symbol: toText };
    return {
        file: toText.slice(0, hashIdx),
        symbol: toText.slice(hashIdx + 1),
    };
}

function symbolMatchesEntity(symbolPath: string, entity: Entity): boolean {
    const entityQualified = entity.qualifiedName ?? entity.name;
    if (!entityQualified) return false;
    return symbolPath === entityQualified || symbolPath.startsWith(`${entityQualified}.`) || symbolPath === entity.name;
}

function targetMatchesBox(rel: Relation, boxId: string, index: CallSideIndex, scopes: BoxScopeResult): boolean {
    const scope = scopes.boxes.get(boxId);
    if (!scope) return false;

    if (rel.to !== undefined) {
        if (entityOwnedByScope(rel.to, scope)) return true;
        const targetEntity = index.entitiesById.get(rel.to);
        if (!targetEntity) return false;
        return locationOwnedByScope(
            targetEntity.location.file,
            targetEntity.location.line,
            spanEndLine(targetEntity.location),
            scope,
        );
    }

    if (rel.external) return false;

    const toTextParts = parseToTextParts(rel.toText);
    const targetFile = typeof rel.attrs?.targetFile === 'string' ? rel.attrs.targetFile : toTextParts.file;
    if (!targetFile || !scope.files.has(targetFile)) return false;

    const symbolPath =
        toTextParts.symbol ?? (typeof rel.attrs?.targetName === 'string' ? rel.attrs.targetName : undefined);
    if (symbolPath) {
        const fileDecls = index.declarationsByFile.get(targetFile) ?? [];
        const matchedDecl = fileDecls.find((d) => symbolMatchesEntity(symbolPath, d));
        if (matchedDecl) {
            return entityOwnedByScope(matchedDecl.id, scope);
        }
        // Check if another sibling box owns a narrower entity matching this symbol.
        for (const [otherId, otherScope] of scopes.boxes) {
            if (otherId === boxId || !otherScope.files.has(targetFile)) continue;
            for (const id of otherScope.entityIds) {
                if (otherScope.subtractedEntityIds.has(id)) continue;
                const e = index.entitiesById.get(id);
                if (e && e.location.file === targetFile && symbolMatchesEntity(symbolPath, e)) {
                    return false;
                }
            }
        }
    }

    return scope.isModuleLevel || scope.ranges.some((r) => r.file === targetFile);
}

function findConcreteEntityByTarget(rel: Relation, index: CallSideIndex): Entity | undefined {
    if (rel.to !== undefined) return index.entitiesById.get(rel.to);
    if (rel.external) return undefined;
    const toTextParts = parseToTextParts(rel.toText);
    const targetFile = typeof rel.attrs?.targetFile === 'string' ? rel.attrs.targetFile : toTextParts.file;
    const symbolPath = toTextParts.symbol;
    if (!targetFile || !symbolPath) return undefined;
    const matches = (index.declarationsByFile.get(targetFile) ?? []).filter(
        (d) => (d.qualifiedName ?? d.name) === symbolPath,
    );
    return matches.length === 1 ? matches[0] : undefined;
}

function isConcreteCallableOutsideToBox(rel: Relation, index: CallSideIndex): boolean {
    if (!rel.resolved || rel.certainty !== 'compiler' || rel.external) return false;
    const target = findConcreteEntityByTarget(rel, index);
    if (!target) return false;
    if (TS_DECL_RE.test(target.location.file)) return false;

    if (rel.kind === 'constructs' && target.subkind === 'class') {
        return !index.abstractClassIds.has(target.id);
    }
    if (!CONCRETE_CALLABLE_SUBKINDS.has(target.subkind)) return false;

    let ancestorId = index.containsParent.get(target.id);
    while (ancestorId !== undefined) {
        const ancestor = index.entitiesById.get(ancestorId);
        if (!ancestor) break;
        if (NON_CONCRETE_PARENT_SUBKINDS.has(ancestor.subkind)) return false;
        if (target.subkind === 'method' && index.abstractClassIds.has(ancestor.id)) return false;
        ancestorId = index.containsParent.get(ancestorId);
    }
    return true;
}

function hasIndirectCallbackReference(
    callRel: Relation,
    toBoxId: string,
    index: CallSideIndex,
    scopes: BoxScopeResult,
): boolean {
    const refs = index.referencesByFile.get(callRel.location.file) ?? [];
    for (const ref of refs) {
        if (!positionInSpan(callRel.location, ref.location)) continue;
        // Skip the callee identifier itself when it starts at the call expression start.
        if (ref.location.line === callRel.location.line && ref.location.column === callRel.location.column) {
            continue;
        }
        if (!ref.resolved) return true;
        if (targetMatchesBox(ref, toBoxId, index, scopes)) return true;
        const refEntity = ref.to !== undefined ? index.entitiesById.get(ref.to) : undefined;
        if (refEntity && CONCRETE_CALLABLE_SUBKINDS.has(refEntity.subkind)) return true;
    }
    return false;
}

function fileMatchesLanguage(file: string, lang: 'typescript' | 'rust'): boolean {
    return lang === 'rust' ? file.endsWith('.rs') : TS_SOURCE_RE.test(file) && !TS_DECL_RE.test(file);
}

function checkProviderLimits(
    relevantFiles: ReadonlySet<string>,
    anchorFiles: ReadonlySet<string>,
    lang: 'typescript' | 'rust',
    index: CallSideIndex,
): { reason: 'uncaptured' | 'no-provider' | 'parse-error'; detail: string } | undefined {
    for (const file of relevantFiles) {
        if (index.uncapturedFiles.has(file)) {
            return { reason: 'uncaptured', detail: `${file} was uncaptured` };
        }
    }

    const provider = lang;
    const providerLimits = index.limitsByProvider.get(provider) ?? [];
    for (const limit of providerLimits) {
        if (limit.kind === 'not-collected' && !limit.location?.file) {
            return { reason: 'no-provider', detail: limit.detail };
        }
    }

    for (const file of relevantFiles) {
        const fileLimits = index.limitsByFile.get(file) ?? [];
        for (const limit of fileLimits) {
            if (limit.kind === 'parse-error') {
                return { reason: 'parse-error', detail: limit.detail };
            }
            if (limit.kind === 'not-collected' && limit.provider === provider) {
                return { reason: 'no-provider', detail: limit.detail };
            }
        }
    }

    for (const limit of providerLimits) {
        if (limit.kind === 'parse-error' && !limit.location?.file) {
            return { reason: 'parse-error', detail: limit.detail };
        }
    }

    for (const file of anchorFiles) {
        if (fileMatchesLanguage(file, lang) && !index.modulesByFile.has(file)) {
            return { reason: 'no-provider', detail: `no ${provider} provider module for ${file}` };
        }
    }

    return undefined;
}

function hasFileUnresolvedLimit(files: ReadonlySet<string>, index: CallSideIndex): Limit | undefined {
    for (const file of files) {
        for (const limit of index.limitsByFile.get(file) ?? []) {
            if (
                limit.kind === 'unresolved-import' ||
                limit.kind === 'unresolved-use' ||
                limit.kind === 'uncaptured' ||
                limit.kind === 'parse-error' ||
                limit.kind === 'not-collected'
            ) {
                return limit;
            }
        }
    }
    return index.globalLimits.find((l) => l.kind === 'dependency-types-off');
}

function parseRustUseSpecifier(specifier: string): { pathSegments: string[]; localName: string; isGlob: boolean } {
    const asMatch = /^(.*?)\s+as\s+([A-Za-z_]\w*)$/u.exec(specifier.trim());
    const rawPath = (asMatch ? asMatch[1]! : specifier).trim();
    const alias = asMatch?.[2];
    const pathSegments = rawPath.split('::').filter(Boolean);
    const last = pathSegments.at(-1) ?? '';
    const isGlob = last === '*';
    const localName = alias ?? last;
    return { pathSegments, localName, isGlob };
}

function moduleMatchesPrefix(moduleFile: string, prefixSegments: readonly string[]): boolean {
    if (!prefixSegments.length) return false;
    const clean = prefixSegments.filter((s) => s !== 'crate' && s !== 'self' && s !== 'super');
    if (!clean.length) return true;
    const suffixPath = `${clean.join('/')}.rs`;
    const modPath = `${clean.join('/')}/mod.rs`;
    return (
        moduleFile === suffixPath ||
        moduleFile.endsWith(`/${suffixPath}`) ||
        moduleFile === modPath ||
        moduleFile.endsWith(`/${modPath}`)
    );
}

function resolveRustCallToBox(
    site: Entity,
    toBoxId: string,
    index: CallSideIndex,
    scopes: BoxScopeResult,
): 'matched' | 'unresolved' | 'ambiguous' {
    const scope = scopes.boxes.get(toBoxId);
    if (!scope || !site.text) return 'unresolved';

    const rawText = site.attrs?.callKind === 'macro' ? site.text.replace(/!$/u, '') : site.text;
    const segments = rawText.split('::').filter(Boolean);
    const itemName = segments.at(-1);
    if (!itemName) return 'unresolved';
    const prefix = segments.slice(0, -1);

    const declMatchesInFile = (file: string, name: string): Entity[] =>
        (index.declarationsByFile.get(file) ?? []).filter((d) => d.name === name);

    const isDeclInToBox = (decl: Entity): boolean =>
        entityOwnedByScope(decl.id, scope) ||
        locationOwnedByScope(decl.location.file, decl.location.line, spanEndLine(decl.location), scope);

    if (prefix.length === 0) {
        const sameFileMatches = declMatchesInFile(site.location.file, itemName);
        if (sameFileMatches.length === 1) {
            return isDeclInToBox(sameFileMatches[0]!) ? 'matched' : 'unresolved';
        }
        if (sameFileMatches.length > 1) return 'ambiguous';

        const fileImports = (index.importsByFile.get(site.location.file) ?? []).filter((r) => r.provider === 'rust');
        const resolvedTargets: Entity[] = [];
        for (const imp of fileImports) {
            if (!imp.to) continue;
            const targetMod = index.entitiesById.get(imp.to);
            if (!targetMod) continue;
            const spec = typeof imp.attrs?.specifier === 'string' ? imp.attrs.specifier : '';
            const parsed = parseRustUseSpecifier(spec);
            if (parsed.localName === itemName) {
                const realName = parsed.pathSegments.at(-1) ?? itemName;
                const hits = declMatchesInFile(targetMod.location.file, realName);
                resolvedTargets.push(...hits);
                if (hits.length === 0 && scope.files.has(targetMod.location.file)) {
                    resolvedTargets.push(targetMod);
                }
            } else if (parsed.isGlob) {
                resolvedTargets.push(...declMatchesInFile(targetMod.location.file, itemName));
            }
        }
        if (resolvedTargets.length === 1) {
            const target = resolvedTargets[0]!;
            return target.kind === 'module'
                ? scope.files.has(target.location.file)
                    ? 'matched'
                    : 'unresolved'
                : isDeclInToBox(target)
                  ? 'matched'
                  : 'unresolved';
        }
        if (resolvedTargets.length > 1) return 'ambiguous';
        return 'unresolved';
    }

    // Qualified call like `audio::encode_spectrum` or `crate::audio::encode_spectrum`
    const fileImports = (index.importsByFile.get(site.location.file) ?? []).filter((r) => r.provider === 'rust');
    const headSeg = prefix[0]!;
    const candidates: Entity[] = [];

    for (const imp of fileImports) {
        if (!imp.to) continue;
        const targetMod = index.entitiesById.get(imp.to);
        if (!targetMod) continue;
        const spec = typeof imp.attrs?.specifier === 'string' ? imp.attrs.specifier : '';
        const parsed = parseRustUseSpecifier(spec);
        if (parsed.localName === headSeg) {
            candidates.push(...declMatchesInFile(targetMod.location.file, itemName));
        }
    }

    if (candidates.length === 0) {
        for (const file of scope.files) {
            if (!file.endsWith('.rs')) continue;
            if (moduleMatchesPrefix(file, prefix)) {
                candidates.push(...declMatchesInFile(file, itemName));
            }
        }
    }

    const unique = [...new Map(candidates.map((c) => [c.id, c])).values()];
    if (unique.length === 1 && isDeclInToBox(unique[0]!)) {
        return 'matched';
    }
    return unique.length > 1 ? 'ambiguous' : 'unresolved';
}

function checkRustCallArrow(
    fromBoxId: string,
    toBoxId: string,
    sideAnchors: readonly ResolvedAnchor[],
    index: CallSideIndex,
    scopes: BoxScopeResult,
): ArrowCallCheckResult {
    const anchorFiles = new Set(sideAnchors.map((a) => a.file));
    const fromScope = scopes.boxes.get(fromBoxId);
    const toScope = scopes.boxes.get(toBoxId);
    const relevantFiles = new Set<string>([...anchorFiles, ...(fromScope?.files ?? []), ...(toScope?.files ?? [])]);

    const limitHit = checkProviderLimits(relevantFiles, anchorFiles, 'rust', index);
    if (limitHit) {
        const msg = `${PROOF_DISPLAY['not-checked'].label}: ${limitHit.detail}`;
        return {
            proof: { proof: 'not-checked', proofDetail: msg, reason: limitHit.reason },
            findingLevel: 'warn',
            findingMessage: msg,
        };
    }

    const callSites: Entity[] = [];
    for (const anchor of sideAnchors) {
        const sites = index.sitesByFile.get(anchor.file) ?? [];
        for (const s of sites) {
            if (
                s.provider === 'rust' &&
                s.subkind === 'call' &&
                spansOverlapLines(s.location.line, spanEndLine(s.location), anchor.line, anchor.endLine)
            ) {
                callSites.push(s);
            }
        }
    }

    if (callSites.length === 0) {
        const detail = `no Rust call sites at anchored lines (${sideAnchors.map((a) => `${a.file}:${a.line}`).join(', ')})`;
        return {
            proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
            findingLevel: 'fail',
            findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
        };
    }

    let matched = 0;
    let sawDispatch = false;
    let sawUnresolved = false;

    for (const site of callSites) {
        const callKind = site.attrs?.callKind;
        if ((callKind === 'function' || callKind === 'macro') && site.text && site.text !== '<expr>') {
            const res = resolveRustCallToBox(site, toBoxId, index, scopes);
            if (res === 'matched') {
                matched++;
            } else {
                sawUnresolved = true;
            }
        } else if (callKind === 'method' || site.text === '<expr>') {
            sawDispatch = true;
        } else {
            sawUnresolved = true;
        }
    }

    if (matched > 0) {
        const detail = `${PROOF_DISPLAY['syntactic-rust'].label}: ${matched} syntactic call${matched === 1 ? '' : 's'} matching ${toBoxId}`;
        return {
            proof: { proof: 'syntactic-rust', proofDetail: detail, matchedSites: matched },
            findingLevel: 'pass',
            findingMessage: detail,
        };
    }

    const hasUnresolvedUse = [...anchorFiles].some((file) =>
        (index.limitsByFile.get(file) ?? []).some((l) => l.kind === 'unresolved-use'),
    );
    const reason = sawDispatch && !sawUnresolved && !hasUnresolvedUse ? 'dispatch' : 'unresolved';
    const detail =
        reason === 'dispatch'
            ? `${PROOF_DISPLAY['not-checked'].label}: Rust method/closure dispatch cannot be statically resolved`
            : `${PROOF_DISPLAY['not-checked'].label}: Rust call target could not be uniquely resolved to ${toBoxId}`;
    return {
        proof: { proof: 'not-checked', proofDetail: detail, reason },
        findingLevel: 'warn',
        findingMessage: detail,
    };
}

/**
 * Verify a picture arrow against call-graph facts and box scopes without calling `store.relations`.
 */
export function checkPictureArrowCall(
    arrow: ReportElementSpec,
    fromBoxId: string,
    toBoxId: string,
    arrowAnchors: ResolvedAnchor[],
    index: CallSideIndex,
    scopes: BoxScopeResult,
    sideFacts?: SideFacts,
): ArrowCallCheckResult {
    if (arrow.kind !== 'call') {
        if ((arrow.kind === 'message' || arrow.kind === 'transfer') && arrow.message) {
            const msg = sideFacts?.messages.find((m) => m.alias === arrow.message);
            if (msg && msg.movement.includes('transfer') === (arrow.kind === 'transfer')) {
                const detail = `${PROOF_DISPLAY['verified-message'].label}: ${msg.alias} (${msg.movement})`;
                return {
                    proof: { proof: 'verified-message', proofDetail: detail, matchedSites: 1 },
                    findingLevel: 'pass',
                    findingMessage: detail,
                };
            }
        }
        const detail = `${PROOF_DISPLAY['not-checked'].label}: unbacked ${arrow.kind ?? 'non-call'} arrow`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'unbacked' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const fromScope = scopes.boxes.get(fromBoxId);
    const toScope = scopes.boxes.get(toBoxId);
    if (
        scopes.overlappingBoxes.has(fromBoxId) ||
        scopes.overlappingBoxes.has(toBoxId) ||
        fromScope?.overlapping ||
        toScope?.overlapping
    ) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: ambiguous overlapping box scope on ${fromBoxId} -> ${toBoxId}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'ambiguous-scope' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const sideAnchors = arrowAnchors.filter((a) => a.side === index.side);
    const isWgsl =
        sideAnchors.some((a) => a.file.endsWith('.wgsl')) ||
        (sideAnchors.length === 0 &&
            ([...(fromScope?.files ?? [])].some((f) => f.endsWith('.wgsl')) ||
                [...(toScope?.files ?? [])].some((f) => f.endsWith('.wgsl'))));

    if (isWgsl) {
        const detail = 'WGSL call arrow not checked: no call-fact provider';
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'no call-fact provider' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    if (sideAnchors.length === 0) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: no anchor at ${index.side}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'unanchored' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    if (sideAnchors.some((a) => a.file.endsWith('.rs'))) {
        return checkRustCallArrow(fromBoxId, toBoxId, sideAnchors, index, scopes);
    }

    const anchorFiles = new Set(sideAnchors.map((a) => a.file));
    if (!sideAnchors.some((a) => fileMatchesLanguage(a.file, 'typescript'))) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: no call-fact provider for ${[...anchorFiles].join(', ')}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'no-provider' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const relevantFiles = new Set<string>([...anchorFiles, ...(fromScope?.files ?? []), ...(toScope?.files ?? [])]);

    const limitHit = checkProviderLimits(relevantFiles, anchorFiles, 'typescript', index);
    if (limitHit) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: ${limitHit.detail}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: limitHit.reason },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const overlappingCalls: Relation[] = [];
    for (const anchor of sideAnchors) {
        const fileCalls = (index.callRelationsByFile.get(anchor.file) ?? []).filter(
            (r) =>
                r.provider === 'typescript' &&
                spansOverlapLines(r.location.line, spanEndLine(r.location), anchor.line, anchor.endLine),
        );
        if (fromScope) {
            const scoped = fileCalls.filter((r) => entityOwnedByScope(r.from, fromScope));
            overlappingCalls.push(...(scoped.length > 0 ? scoped : fileCalls));
        } else {
            overlappingCalls.push(...fileCalls);
        }
    }

    const matchedCalls = overlappingCalls.filter(
        (rel) => rel.resolved && rel.certainty === 'compiler' && targetMatchesBox(rel, toBoxId, index, scopes),
    );
    if (matchedCalls.length > 0) {
        const detail = `${PROOF_DISPLAY['verified-ts'].label}: ${matchedCalls.length} call${matchedCalls.length === 1 ? '' : 's'} targeting ${toBoxId}`;
        return {
            proof: { proof: 'verified-ts', proofDetail: detail, matchedSites: matchedCalls.length },
            findingLevel: 'pass',
            findingMessage: detail,
        };
    }

    if (overlappingCalls.some((rel) => !rel.resolved || hasIndirectCallbackReference(rel, toBoxId, index, scopes))) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: unresolved call or indirect callback reference`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'unresolved' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const unresolvedLimit = hasFileUnresolvedLimit(anchorFiles, index);

    if (overlappingCalls.length === 0) {
        if (unresolvedLimit) {
            const detail = `${PROOF_DISPLAY['not-checked'].label}: ${unresolvedLimit.detail}`;
            return {
                proof: { proof: 'not-checked', proofDetail: detail, reason: 'unresolved' },
                findingLevel: 'warn',
                findingMessage: detail,
            };
        }
        const detail = `no call or construct sites at anchored lines (${sideAnchors.map((a) => `${a.file}:${a.line}`).join(', ')})`;
        return {
            proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
            findingLevel: 'fail',
            findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
        };
    }

    const allConcreteOutside = overlappingCalls.every((rel) => isConcreteCallableOutsideToBox(rel, index));
    if (!allConcreteOutside) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: call targets non-concrete or dynamic dispatch outside ${toBoxId}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'dispatch' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    if (unresolvedLimit) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: ${unresolvedLimit.detail}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'unresolved' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const detail = `anchored call(s) resolve to concrete targets outside ${toBoxId}`;
    return {
        proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
        findingLevel: 'fail',
        findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
    };
}

/**
 * Verify a data `return` arrow (`fromBoxId` callee -> `toBoxId` caller).
 * Never verifies a return as a forward call, and never verifies without independent TS receipt evidence:
 * Rust/WGSL/unanchored returns and shared call anchors whose return value is not received stay `not-checked`.
 */
export function checkPictureArrowReturn(
    arrow: ReportElementSpec,
    fromBoxId: string,
    toBoxId: string,
    arrowAnchors: readonly ResolvedAnchor[],
    index: CallSideIndex,
    scopes: BoxScopeResult,
    checkTsReturnReceipt?: TsReturnReceiptChecker,
): ArrowCallCheckResult {
    const unchecked = (reason: string, detail: string): ArrowCallCheckResult => ({
        proof: { proof: 'not-checked', proofDetail: detail, reason },
        findingLevel: 'warn',
        findingMessage: detail,
    });

    if (arrow.kind !== 'return') {
        return unchecked(
            'unbacked',
            `${PROOF_DISPLAY['not-checked'].label}: unbacked ${arrow.kind ?? 'non-return'} arrow`,
        );
    }

    const fromScope = scopes.boxes.get(fromBoxId);
    const toScope = scopes.boxes.get(toBoxId);
    if (
        scopes.overlappingBoxes.has(fromBoxId) ||
        scopes.overlappingBoxes.has(toBoxId) ||
        fromScope?.overlapping ||
        toScope?.overlapping
    ) {
        return unchecked(
            'ambiguous-scope',
            `${PROOF_DISPLAY['not-checked'].label}: ambiguous overlapping box scope on ${fromBoxId} -> ${toBoxId}`,
        );
    }

    const sideAnchors = arrowAnchors.filter((a) => a.side === index.side);
    if (sideAnchors.length === 0) {
        return unchecked('unanchored', `${PROOF_DISPLAY['not-checked'].label}: no receipt anchor at ${index.side}`);
    }

    const isWgsl =
        sideAnchors.some((a) => a.file.endsWith('.wgsl')) ||
        [...(fromScope?.files ?? []), ...(toScope?.files ?? [])].some((f) => f.endsWith('.wgsl'));
    if (isWgsl) {
        return unchecked('no call-fact provider', 'WGSL data return not checked: no call-fact provider');
    }

    if (sideAnchors.some((a) => a.file.endsWith('.rs'))) {
        return unchecked(
            'unbacked',
            `${PROOF_DISPLAY['not-checked'].label}: Rust data return receipt cannot be statically verified`,
        );
    }

    const anchorFiles = new Set(sideAnchors.map((a) => a.file));
    if (!sideAnchors.some((a) => fileMatchesLanguage(a.file, 'typescript'))) {
        return unchecked(
            'no-provider',
            `${PROOF_DISPLAY['not-checked'].label}: no return-receipt provider for ${[...anchorFiles].join(', ')}`,
        );
    }

    const toSideAnchors = toScope
        ? sideAnchors.filter(
              (a) =>
                  fileMatchesLanguage(a.file, 'typescript') && locationOwnedByScope(a.file, a.line, a.endLine, toScope),
          )
        : [];
    if (toSideAnchors.length === 0) {
        return unchecked('no-receipt-anchor', `${PROOF_DISPLAY['not-checked'].label}: no receipt anchor in ${toBoxId}`);
    }

    const toAnchorFiles = new Set(toSideAnchors.map((a) => a.file));
    const relevantFiles = new Set<string>([...toAnchorFiles, ...(fromScope?.files ?? []), ...(toScope?.files ?? [])]);
    const limitHit = checkProviderLimits(relevantFiles, toAnchorFiles, 'typescript', index);
    if (limitHit) {
        return unchecked(limitHit.reason, `${PROOF_DISPLAY['not-checked'].label}: ${limitHit.detail}`);
    }

    const overlappingCalls: Relation[] = [];
    const seenRelationKeys = new Set<string>();
    for (const anchor of toSideAnchors) {
        const fileCalls = (index.callRelationsByFile.get(anchor.file) ?? []).filter(
            (r) =>
                r.provider === 'typescript' &&
                spansOverlapLines(r.location.line, spanEndLine(r.location), anchor.line, anchor.endLine),
        );
        const scoped = toScope
            ? fileCalls.filter(
                  (r) =>
                      entityOwnedByScope(r.from, toScope) ||
                      locationOwnedByScope(r.location.file, r.location.line, spanEndLine(r.location), toScope),
              )
            : fileCalls;
        for (const rel of scoped) {
            const key = relationKey(rel);
            if (seenRelationKeys.has(key)) continue;
            seenRelationKeys.add(key);
            overlappingCalls.push(rel);
        }
    }

    const matchedCalls = overlappingCalls.filter(
        (rel) => rel.resolved && rel.certainty === 'compiler' && targetMatchesBox(rel, fromBoxId, index, scopes),
    );
    if (matchedCalls.length === 0) {
        if (
            overlappingCalls.some((rel) => !rel.resolved || hasIndirectCallbackReference(rel, fromBoxId, index, scopes))
        ) {
            return unchecked(
                'unresolved',
                `${PROOF_DISPLAY['not-checked'].label}: unresolved call or indirect callback reference`,
            );
        }
        const unresolvedLimit = hasFileUnresolvedLimit(toAnchorFiles, index);
        if (unresolvedLimit) {
            return unchecked('unresolved', `${PROOF_DISPLAY['not-checked'].label}: ${unresolvedLimit.detail}`);
        }
        if (overlappingCalls.length === 0) {
            return unchecked(
                'no-receipt-call',
                `${PROOF_DISPLAY['not-checked'].label}: no call to ${fromBoxId} at anchored ${toBoxId} lines`,
            );
        }
        const allConcreteOutside = overlappingCalls.every((rel) => isConcreteCallableOutsideToBox(rel, index));
        if (!allConcreteOutside) {
            return unchecked(
                'dispatch',
                `${PROOF_DISPLAY['not-checked'].label}: call targets non-concrete or dynamic dispatch outside ${fromBoxId}`,
            );
        }
        const detail = `anchored call(s) resolve to concrete targets outside ${fromBoxId}`;
        return {
            proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
            findingLevel: 'fail',
            findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
        };
    }

    if (!checkTsReturnReceipt) {
        return unchecked(
            'no-provider',
            `${PROOF_DISPLAY['not-checked'].label}: TypeScript return receipt checker unavailable`,
        );
    }

    const outcomes = checkTsReturnReceipt(
        matchedCalls.map((rel) => ({
            file: rel.location.file,
            line: rel.location.line,
            column: rel.location.column,
            ...(rel.location.endLine !== undefined ? { endLine: rel.location.endLine } : {}),
            ...(rel.location.endColumn !== undefined ? { endColumn: rel.location.endColumn } : {}),
            kind: rel.kind === 'constructs' ? 'constructs' : 'calls',
        })),
    );
    const receivedCount = outcomes.filter((o) => o.status === 'received').length;
    if (receivedCount > 0) {
        const detail = `${PROOF_DISPLAY['verified-ts'].label}: ${receivedCount} received return${receivedCount === 1 ? '' : 's'} from ${fromBoxId}`;
        return {
            proof: { proof: 'verified-ts', proofDetail: detail, matchedSites: receivedCount },
            findingLevel: 'pass',
            findingMessage: detail,
        };
    }
    const voidOutcome = outcomes.find((o) => o.status === 'void-return');
    if (voidOutcome && outcomes.every((o) => o.status === 'void-return')) {
        const detail = `anchored call to ${fromBoxId} returns ${'returnType' in voidOutcome && voidOutcome.returnType ? voidOutcome.returnType : 'void'}, not a data value`;
        return {
            proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
            findingLevel: 'fail',
            findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
        };
    }
    const notReceived = outcomes.find((o) => o.status === 'not-received');
    if (notReceived) {
        return unchecked(
            'not-received',
            `${PROOF_DISPLAY['not-checked'].label}: anchored call return value is not received in ${toBoxId}`,
        );
    }
    const firstUnchecked = outcomes.find((o) => o.status === 'not-checked');
    if (firstUnchecked && firstUnchecked.status === 'not-checked') {
        return unchecked(firstUnchecked.reason, `${PROOF_DISPLAY['not-checked'].label}: ${firstUnchecked.detail}`);
    }
    return unchecked('unbacked', `${PROOF_DISPLAY['not-checked'].label}: unbacked return arrow`);
}

function isReportFacts(value: ReadonlySet<string> | ReportFacts): value is ReportFacts {
    return typeof (value as ReportFacts).lines === 'function';
}

function isSiteChanged(
    file: string,
    line: number,
    side: FlowSide,
    changedSource: ReadonlySet<string> | ReportFacts | undefined,
): boolean {
    if (!changedSource) return false;
    if (!isReportFacts(changedSource)) return changedSource.has(file);
    const ch = changedLines(changedSource, side, file);
    if (ch === 'all') return true;
    if (ch === 'unknown') {
        return side === 'head' ? changedSource.byHead.has(file) : changedSource.byBase.has(file);
    }
    return ch.has(line);
}

function uniqueOwningBoxForSite(rel: Relation, index: CallSideIndex, scopes: BoxScopeResult): string | undefined {
    const matches: string[] = [];
    for (const [boxId, scope] of scopes.boxes) {
        if (scope.overlapping) continue;
        if (
            entityOwnedByScope(rel.from, scope) ||
            locationOwnedByScope(rel.location.file, rel.location.line, spanEndLine(rel.location), scope)
        ) {
            matches.push(boxId);
        }
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return undefined;

    const enclosingId = index.enclosingCallableByEntity.get(rel.from);
    if (!enclosingId) return undefined;
    for (const [boxId, scope] of scopes.boxes) {
        if (!scope.overlapping && entityOwnedByScope(enclosingId, scope)) {
            matches.push(boxId);
        }
    }
    return matches.length === 1 ? matches[0] : undefined;
}

function uniqueTargetBoxForRelation(rel: Relation, index: CallSideIndex, scopes: BoxScopeResult): string | undefined {
    const matches: string[] = [];
    for (const [boxId, scope] of scopes.boxes) {
        if (scope.overlapping) continue;
        if (targetMatchesBox(rel, boxId, index, scopes)) {
            matches.push(boxId);
        }
    }
    return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Collect resolved internal TypeScript `calls`/`constructs` links between distinct drawn boxes
 * that have no drawn arrow in `pic`. WGSL links are omitted (no call-fact provider).
 */
export function collectOmittedCallLinks(
    pic: ReportPictureSpec,
    drawnArrowPairs: ReadonlySet<string>,
    index: CallSideIndex,
    scopes: BoxScopeResult,
    changedFiles?: ReadonlySet<string> | ReportFacts,
): ReportOmittedLink[] {
    const grouped = new Map<string, Relation[]>();

    for (const rel of index.allCallRelations) {
        if (rel.provider !== 'typescript') continue;
        if (rel.location.file.endsWith('.wgsl')) continue;
        if (!rel.resolved || rel.external) continue;
        if (typeof rel.attrs?.targetFile === 'string' && TS_DECL_RE.test(rel.attrs.targetFile)) continue;

        const fromBox = uniqueOwningBoxForSite(rel, index, scopes);
        if (!fromBox) continue;
        const toBox = uniqueTargetBoxForRelation(rel, index, scopes);
        if (!toBox || toBox === fromBox) continue;

        const key = `${fromBox}\0${toBox}`;
        if (drawnArrowPairs.has(key)) continue;
        pushToMapList(grouped, key, rel);
    }

    const omitted: ReportOmittedLink[] = [];
    for (const [key, rels] of grouped) {
        const sep = key.indexOf('\0');
        const from = key.slice(0, sep);
        const to = key.slice(sep + 1);
        const sortedRels = [...rels].sort(
            (a, b) => a.location.file.localeCompare(b.location.file) || a.location.line - b.location.line,
        );
        const distinctSites = new Map<string, { file: string; line: number }>();
        let changedSites = 0;
        for (const rel of sortedRels) {
            const siteKey = `${rel.location.file}:${rel.location.line}`;
            if (!distinctSites.has(siteKey)) {
                distinctSites.set(siteKey, { file: rel.location.file, line: rel.location.line });
            }
            if (isSiteChanged(rel.location.file, rel.location.line, pic.side, changedFiles)) {
                changedSites++;
            }
        }
        omitted.push({
            from,
            to,
            sites: sortedRels.length,
            samples: [...distinctSites.values()].slice(0, MAX_OMITTED_SAMPLES),
            changedSites,
            changed: changedSites > 0,
        });
    }

    omitted.sort((a, b) => b.sites - a.sites || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
    return omitted;
}
