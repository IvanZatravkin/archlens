// @feature checked-change-reports

import {
    languageForPath,
    readLimits,
    relationKey,
    type Engine,
    type Entity,
    type LanguageEntry,
    type Limit,
    type Location,
    type Relation,
} from 'arch-engine/engine';
import { sourceTreeFactsKey, type SourceTreeFacts } from 'arch-engine/querying';
import type { FlowSide } from '../review/model';
import { matchesEntityQualifiedName, stripGoPackagePrefix } from './engine-symbol';
import { changedLines, type ReportFacts, type SideFacts } from './facts';
import type { TsReturnReceiptChecker } from './ts-assignability';
import {
    SYNTACTIC_LANGUAGE_LABELS,
    SYNTACTIC_LANGUAGES,
    PROOF_DISPLAY,
    syntacticProofFor,
    type SyntacticLanguage,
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
const TS_DECL_RE = /\.d\.[cm]?ts$/u;
const MAX_OMITTED_SAMPLES = 3;

// @topic report-claim-checking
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
    readonly renderRelationsByFile: ReadonlyMap<string, readonly Relation[]>;
    readonly referencesByFile: ReadonlyMap<string, readonly Relation[]>;
    readonly limits: readonly Limit[];
    readonly limitsByFile: ReadonlyMap<string, readonly Limit[]>;
    readonly limitsByProvider: ReadonlyMap<string, readonly Limit[]>;
    readonly globalLimits: readonly Limit[];
    readonly uncapturedFiles: ReadonlySet<string>;
}

// @topic report-claim-checking
export interface LineRange {
    readonly file: string;
    readonly line: number;
    readonly endLine: number;
}

// @topic report-claim-checking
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

// @topic report-claim-checking
export interface BoxOverlap {
    readonly boxes: readonly string[];
    readonly file: string;
    readonly detail: string;
}

// @topic report-claim-checking
export interface BoxScopeResult {
    readonly side: FlowSide;
    readonly boxes: ReadonlyMap<string, BoxScope>;
    readonly overlappingBoxes: ReadonlySet<string>;
    readonly overlaps: readonly BoxOverlap[];
    readonly findings: readonly ReportFinding[];
}

// @topic report-claim-checking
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

// @topic report-claim-checking
export function spanEndLine(loc: { readonly line: number; readonly endLine?: number }): number {
    return loc.endLine ?? loc.line;
}

// @topic report-claim-checking
export function spansOverlapLines(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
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

// @topic report-claim-checking
/**
 * Index entities, call/construct/JSX/contains/reference relations, and limits
 * in a single pass per `(engine, side)`.
 */
export function buildCallSideIndex(engine: Engine, side: FlowSide): CallSideIndex {
    const modules = engine.graph.entities('module');
    const declarations = engine.graph.entities('declaration');
    const members = engine.graph.entities('member');
    const sites = engine.graph.entities('site');
    const callRelations = engine.graph.relations(['calls', 'constructs']);
    const renderRelations = engine.graph.relations(['jsx']);
    const containsRelations = engine.graph.relations(['contains']);
    const referenceRelations = engine.graph.relations(['references']);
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

    const renderRelationsByFile = new Map<string, Relation[]>();
    for (const rel of renderRelations) {
        pushToMapList(renderRelationsByFile, rel.location.file, rel);
    }

    const referencesByFile = new Map<string, Relation[]>();
    for (const rel of referenceRelations) {
        pushToMapList(referencesByFile, rel.location.file, rel);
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
            const file = limit.targetFile ?? locFile;
            if (file) uncapturedFiles.add(file);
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
        renderRelationsByFile,
        referencesByFile,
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

function matchesAnchorSymbol(anchorSymbol: string, decl: Entity): boolean {
    const hash = anchorSymbol.indexOf('#');
    const rawName = hash > 0 && hash < anchorSymbol.length - 1 ? anchorSymbol.slice(hash + 1) : anchorSymbol;
    if (matchesEntityQualifiedName(decl, rawName)) return true;
    const kindColon = /^[a-z][a-z0-9_-]*:(?!:)(.+)$/u.exec(rawName);
    return kindColon !== null && matchesEntityQualifiedName(decl, kindColon[1]!);
}

// @topic report-claim-checking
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
            const symbolMatched = anchor.symbol ? enclosing.filter((d) => matchesAnchorSymbol(anchor.symbol!, d)) : [];
            const candidates = symbolMatched.length > 0 ? symbolMatched : enclosing;

            let narrowest: Entity | undefined;
            for (const candidate of candidates) {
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

// @topic report-claim-checking
export function locationOwnedByScope(file: string, line: number, endLine: number, scope: BoxScope): boolean {
    return (
        locationInRanges(file, line, endLine, scope.ranges) &&
        !locationInRanges(file, line, endLine, scope.subtractedRanges)
    );
}

/** Whether the call or call site is code of the box, outside any box drawn inside it. */
function lieInScope(entityId: string, location: Location, scope: BoxScope | undefined): boolean {
    return (
        scope !== undefined &&
        (entityOwnedByScope(entityId, scope) ||
            locationOwnedByScope(location.file, location.line, spanEndLine(location), scope))
    );
}

/** The calls are on the anchored lines, but none of them is code of the arrow's source box. */
function outsideFromResult(fromBoxId: string, sideAnchors: readonly ResolvedAnchor[]): ArrowCallCheckResult {
    const places = sideAnchors.map((a) => `${a.file}:${a.line}`).join(', ');
    const detail = `${PROOF_DISPLAY['not-checked'].label}: no anchored call is inside ${fromBoxId} (${places}); anchor the arrow at a call in the code of ${fromBoxId}, or widen the anchor of that box`;
    return {
        proof: { proof: 'not-checked', proofDetail: detail, reason: 'outside-from' },
        findingLevel: 'warn',
        findingMessage: detail,
    };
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
    if (symbolPath === entityQualified || symbolPath.startsWith(`${entityQualified}.`) || symbolPath === entity.name) {
        return true;
    }
    if (entity.provider !== 'go' || entity.qualifiedName === undefined) return false;
    const stripped = stripGoPackagePrefix(entity.location.file, entity.qualifiedName);
    return stripped !== undefined && (symbolPath === stripped || symbolPath.startsWith(`${stripped}.`));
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
    const matches = (index.declarationsByFile.get(targetFile) ?? []).filter((d) =>
        matchesEntityQualifiedName(d, symbolPath),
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
    siteRel: Relation,
    toBoxId: string,
    index: CallSideIndex,
    scopes: BoxScopeResult,
    ownTargetRelation?: Relation,
): boolean {
    const refs = index.referencesByFile.get(siteRel.location.file) ?? [];
    for (const ref of refs) {
        if (!positionInSpan(siteRel.location, ref.location)) continue;
        // JSX tags also appear as references; the render target itself is not an indirect callback.
        if (
            ownTargetRelation &&
            ((ref.to !== undefined && ref.to === ownTargetRelation.to) ||
                (ref.to === undefined && ownTargetRelation.to === undefined && ref.toText === ownTargetRelation.toText))
        ) {
            continue;
        }
        // Skip the callee identifier itself when it starts at the call expression start.
        if (ref.location.line === siteRel.location.line && ref.location.column === siteRel.location.column) {
            continue;
        }
        if (!ref.resolved) return true;
        if (targetMatchesBox(ref, toBoxId, index, scopes)) return true;
        const refEntity = ref.to !== undefined ? index.entitiesById.get(ref.to) : undefined;
        if (refEntity && CONCRETE_CALLABLE_SUBKINDS.has(refEntity.subkind)) return true;
    }
    return false;
}

interface AnchorLimitHit {
    readonly reason: 'uncaptured' | 'no-provider' | 'parse-error';
    readonly detail: string;
    readonly limitKind?: Limit['kind'];
}

function fileMatchesLanguage(file: string, lang: string): boolean {
    const entry = languageForPath(file);
    if (!entry || entry.id !== lang) return false;
    return lang === 'typescript' ? !TS_DECL_RE.test(file) : true;
}

function checkProviderLimits(
    relevantFiles: ReadonlySet<string>,
    anchorFiles: ReadonlySet<string>,
    lang: string,
    index: CallSideIndex,
): AnchorLimitHit | undefined {
    for (const file of relevantFiles) {
        if (index.uncapturedFiles.has(file)) {
            return { reason: 'uncaptured', detail: `${file} was uncaptured`, limitKind: 'uncaptured' };
        }
    }

    const provider = lang;
    const providerLimits = index.limitsByProvider.get(provider) ?? [];
    for (const limit of providerLimits) {
        if (limit.kind === 'not-collected' && !limit.location?.file) {
            return { reason: 'no-provider', detail: limit.detail, limitKind: limit.kind };
        }
    }

    for (const file of relevantFiles) {
        const fileLimits = index.limitsByFile.get(file) ?? [];
        for (const limit of fileLimits) {
            if (limit.kind === 'parse-error') {
                return { reason: 'parse-error', detail: limit.detail, limitKind: limit.kind };
            }
            if (limit.kind === 'not-collected' && limit.provider === provider) {
                return { reason: 'no-provider', detail: limit.detail, limitKind: limit.kind };
            }
        }
    }

    for (const limit of providerLimits) {
        if (limit.kind === 'parse-error' && !limit.location?.file) {
            return { reason: 'parse-error', detail: limit.detail, limitKind: limit.kind };
        }
    }

    for (const file of anchorFiles) {
        if (fileMatchesLanguage(file, lang) && !index.modulesByFile.has(file)) {
            return { reason: 'no-provider', detail: `no ${provider} provider module for ${file}` };
        }
    }

    return undefined;
}

function checkAnchorFileIntegrity(
    anchorFiles: ReadonlySet<string>,
    provider: string,
    index: CallSideIndex,
): AnchorLimitHit | undefined {
    for (const file of anchorFiles) {
        if (index.uncapturedFiles.has(file)) {
            return { reason: 'uncaptured', detail: `${file} was uncaptured`, limitKind: 'uncaptured' };
        }
    }

    for (const limit of index.limitsByProvider.get(provider) ?? []) {
        if (!limit.location?.file) {
            if (limit.kind === 'not-collected') {
                return { reason: 'no-provider', detail: limit.detail, limitKind: limit.kind };
            }
            if (limit.kind === 'parse-error') {
                return { reason: 'parse-error', detail: limit.detail, limitKind: limit.kind };
            }
        }
    }

    for (const limit of index.limits) {
        if (limit.kind === 'parse-error' && limit.location?.file && anchorFiles.has(limit.location.file)) {
            return { reason: 'parse-error', detail: limit.detail, limitKind: limit.kind };
        }
        if (
            limit.kind === 'not-collected' &&
            limit.provider === provider &&
            (anchorFiles.has(limit.location?.file ?? '') || anchorFiles.has(limit.targetFile ?? ''))
        ) {
            return { reason: 'no-provider', detail: limit.detail, limitKind: limit.kind };
        }
    }

    for (const file of anchorFiles) {
        if (!index.modulesByFile.has(file)) {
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

function checkSyntacticCallArrow(
    lang: SyntacticLanguage,
    fromBoxId: string,
    toBoxId: string,
    sideAnchors: readonly ResolvedAnchor[],
    index: CallSideIndex,
    scopes: BoxScopeResult,
): ArrowCallCheckResult {
    const anchorFiles = new Set(sideAnchors.map((anchor) => anchor.file));
    const limitHit = checkAnchorFileIntegrity(anchorFiles, lang, index);
    if (limitHit) return uncheckedLimitResult(limitHit);

    const callSitesById = new Map<string, Entity>();
    for (const anchor of sideAnchors) {
        for (const site of index.sitesByFile.get(anchor.file) ?? []) {
            if (
                site.provider === lang &&
                site.subkind === 'call' &&
                spansOverlapLines(site.location.line, spanEndLine(site.location), anchor.line, anchor.endLine)
            ) {
                callSitesById.set(site.id, site);
            }
        }
    }

    const anchoredSites = [...callSitesById.values()];
    const label = SYNTACTIC_LANGUAGE_LABELS[lang];
    if (anchoredSites.length === 0) {
        const places = sideAnchors.map((anchor) => `${anchor.file}:${anchor.line}`).join(', ');
        const detail = `no ${label} call sites at anchored lines (${places})`;
        return {
            proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
            findingLevel: 'fail',
            findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
        };
    }

    const fromScope = scopes.boxes.get(fromBoxId);
    const callSites = anchoredSites.filter((site) => lieInScope(site.id, site.location, fromScope));
    if (callSites.length === 0) return outsideFromResult(fromBoxId, sideAnchors);

    const toScope = scopes.boxes.get(toBoxId);
    const refusals: Array<{ reason: string; detail: string }> = [];
    let matched = 0;

    for (const site of callSites) {
        const calleeName = site.name?.trim() || site.text?.trim() || 'call';
        const relations = (index.callRelationsByFile.get(site.location.file) ?? []).filter(
            (relation) =>
                relation.kind === 'calls' &&
                relation.from === site.id &&
                relation.provider === lang &&
                relation.certainty === 'syntax',
        );
        if (relations.length === 0) {
            refusals.push({ reason: 'unresolved', detail: `${calleeName} has no syntax call relation` });
            continue;
        }

        for (const relation of relations) {
            const reason = typeof relation.attrs?.reason === 'string' ? relation.attrs.reason : undefined;
            const relationDetail = typeof relation.attrs?.detail === 'string' ? relation.attrs.detail : undefined;
            if (relation.resolved && !relation.external && relation.to) {
                const target = index.entitiesById.get(relation.to);
                if (
                    target &&
                    toScope &&
                    (entityOwnedByScope(target.id, toScope) ||
                        (target.kind === 'module' && toScope.files.has(target.location.file)))
                ) {
                    matched++;
                    continue;
                }

                const targetName =
                    target?.qualifiedName ??
                    target?.name ??
                    (typeof relation.attrs?.targetQualifiedName === 'string'
                        ? relation.attrs.targetQualifiedName
                        : relation.to);
                const targetFile =
                    target?.location.file ??
                    (typeof relation.attrs?.targetFile === 'string'
                        ? relation.attrs.targetFile
                        : 'an unavailable file');
                refusals.push({
                    reason: 'unresolved',
                    detail: `${calleeName} resolves to ${targetName} in ${targetFile}, outside ${toBoxId}`,
                });
            } else if (relation.external) {
                const externalReason = reason ?? 'external';
                refusals.push({
                    reason: externalReason,
                    detail: relationDetail ?? `${calleeName} is not code of this repository`,
                });
            } else {
                refusals.push({
                    reason: reason ?? 'unresolved',
                    detail: relationDetail ?? `${calleeName} could not be resolved`,
                });
            }
        }
    }

    if (matched > 0) {
        const detail = `${PROOF_DISPLAY[syntacticProofFor(lang)].label}: ${matched} syntactic call(s) matching ${toBoxId}`;
        return {
            proof: { proof: syntacticProofFor(lang), proofDetail: detail, matchedSites: matched },
            findingLevel: 'pass',
            findingMessage: detail,
        };
    }

    const reasonPrecedence = [
        'ambiguous',
        'reassigned',
        'conditional-import',
        'star-import',
        'unresolved',
        'dynamic',
        'external',
        'builtin',
        'dispatch',
    ];
    const bestReason =
        reasonPrecedence.find((reason) => refusals.some((refusal) => refusal.reason === reason)) ??
        refusals[0]?.reason ??
        'unresolved';
    const details = [
        ...new Set(refusals.filter((refusal) => refusal.reason === bestReason).map((refusal) => refusal.detail)),
    ];
    const detailSummary = details.slice(0, 3).join('; ');
    const more = details.length > 3 ? `; ${details.length - 3} more` : '';
    const summary =
        bestReason === 'dispatch'
            ? lang === 'rust'
                ? 'Rust method/closure dispatch cannot be statically resolved'
                : 'Python method dispatch cannot be statically resolved'
            : `${detailSummary}${more}`;
    const detail = `${PROOF_DISPLAY['not-checked'].label}: ${summary}`;
    return {
        proof: { proof: 'not-checked', proofDetail: detail, reason: bestReason },
        findingLevel: 'warn',
        findingMessage: detail,
    };
}

function formatLimitDetail(limitHit: AnchorLimitHit, treatNoProviderAsNotCollected = false): string {
    const isNotCollected =
        limitHit.limitKind === 'not-collected' || (treatNoProviderAsNotCollected && limitHit.reason === 'no-provider');
    if (isNotCollected && !/not[- ]collected/iu.test(limitHit.detail)) {
        return `not collected (${limitHit.detail})`;
    }
    return limitHit.detail;
}

function uncheckedLimitResult(limitHit: AnchorLimitHit, treatNoProviderAsNotCollected = false): ArrowCallCheckResult {
    const msg = `${PROOF_DISPLAY['not-checked'].label}: ${formatLimitDetail(limitHit, treatNoProviderAsNotCollected)}`;
    return {
        proof: { proof: 'not-checked', proofDetail: msg, reason: limitHit.reason },
        findingLevel: 'warn',
        findingMessage: msg,
    };
}

function matchesCalleeName(decl: Entity, callName: string): boolean {
    if (!callName) return false;
    if (decl.name === callName) return true;
    if (decl.qualifiedName === undefined) return false;
    return (
        decl.qualifiedName === callName ||
        decl.qualifiedName.endsWith(`.${callName}`) ||
        decl.qualifiedName.endsWith(`::${callName}`)
    );
}

function checkGenericTreeSitterCallArrow(
    entry: LanguageEntry,
    toBoxId: string,
    sideAnchors: readonly ResolvedAnchor[],
    index: CallSideIndex,
    scopes: BoxScopeResult,
): ArrowCallCheckResult {
    const anchorFiles = new Set(sideAnchors.map((a) => a.file));
    const limitHit = checkAnchorFileIntegrity(anchorFiles, entry.id, index);
    if (limitHit) {
        return uncheckedLimitResult(limitHit);
    }

    const callSites: Entity[] = [];
    for (const anchor of sideAnchors) {
        const sites = index.sitesByFile.get(anchor.file) ?? [];
        for (const s of sites) {
            if (
                s.provider === entry.id &&
                s.subkind === 'call' &&
                spansOverlapLines(s.location.line, spanEndLine(s.location), anchor.line, anchor.endLine)
            ) {
                callSites.push(s);
            }
        }
    }

    if (callSites.length === 0) {
        const places = sideAnchors.map((a) => `${a.file}:${a.line}`).join(', ');
        if (entry.bareCallsAmbiguous) {
            const detail = `${PROOF_DISPLAY['not-checked'].label}: ${entry.displayName} bare calls without arguments are syntactically indistinguishable from identifiers (${places})`;
            return {
                proof: { proof: 'not-checked', proofDetail: detail, reason: 'bare-call-ambiguous' },
                findingLevel: 'warn',
                findingMessage: detail,
            };
        }
        const detail = `no ${entry.displayName} call sites at anchored lines (${places})`;
        return {
            proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
            findingLevel: 'fail',
            findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
        };
    }

    const toScope = scopes.boxes.get(toBoxId);
    const matches: string[] = [];
    const seenMatches = new Set<string>();
    const observedNames: string[] = [];
    const seenNames = new Set<string>();
    const dynamicExpressions: string[] = [];
    const seenDynamic = new Set<string>();

    for (const site of callSites) {
        // Keep empty/whitespace site.name distinct from named calls so indexed/anonymous calls stay unresolved.
        const callName = (site.name !== undefined ? site.name : site.text)?.trim() ?? '';
        if (!callName) {
            const expr = site.text?.trim();
            if (expr && !seenDynamic.has(expr)) {
                seenDynamic.add(expr);
                dynamicExpressions.push(expr);
            }
            continue;
        }
        if (!seenNames.has(callName)) {
            seenNames.add(callName);
            observedNames.push(callName);
        }
        if (!toScope) continue;
        for (const file of toScope.files) {
            for (const decl of index.declarationsByFile.get(file) ?? []) {
                if (!entityOwnedByScope(decl.id, toScope)) continue;
                if (!matchesCalleeName(decl, callName)) continue;
                const dedupeKey = `${callName}\0${decl.id}`;
                if (seenMatches.has(dedupeKey)) continue;
                seenMatches.add(dedupeKey);
                const rawLabel = decl.qualifiedName ?? decl.name ?? callName;
                const symbolLabel =
                    decl.provider === 'go' && decl.qualifiedName !== undefined
                        ? (stripGoPackagePrefix(decl.location.file, decl.qualifiedName) ?? rawLabel)
                        : rawLabel;
                matches.push(`${callName} -> ${symbolLabel} at ${decl.location.file}:${decl.location.line}`);
            }
        }
    }

    // Generic tree-sitter matching stays name-only and never promotes to verified or syntactic proof.
    if (matches.length > 0) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: Name-only match (not verified): ${matches.join(', ')} (generic syntax cannot prove call target)`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'name-only' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const targetFiles = new Set([...(toScope?.files ?? [])].filter((file) => fileMatchesLanguage(file, entry.id)));
    const targetLimit = targetFiles.size > 0 ? checkProviderLimits(targetFiles, new Set(), entry.id, index) : undefined;
    const limitSuffix = targetLimit ? `; ${targetLimit.detail}` : '';
    if (observedNames.length === 0) {
        const exprSummary =
            dynamicExpressions.length > 0 ? dynamicExpressions.join(', ') : `${callSites.length} call site(s)`;
        const detail = `${PROOF_DISPLAY['not-checked'].label}: dynamic/indexed ${entry.displayName} call expression [${exprSummary}] cannot be statically matched to ${toBoxId}${limitSuffix}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'unresolved' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }
    const sitesSummary = [...observedNames, ...dynamicExpressions].join(', ');
    const detail = `${PROOF_DISPLAY['not-checked'].label}: observed ${entry.displayName} call(s) [${sitesSummary}], no matching declaration name in ${toBoxId} (generic syntax does not resolve imports/aliases)${limitSuffix}`;
    return {
        proof: { proof: 'not-checked', proofDetail: detail, reason: targetLimit?.reason ?? 'unresolved' },
        findingLevel: 'warn',
        findingMessage: detail,
    };
}

/**
 * Verify a picture arrow against call-graph facts and box scopes without calling `store.relations`.
 */
// @topic report-claim-checking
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
    const anchorLanguages = sideAnchors
        .map((a) => languageForPath(a.file))
        .filter((entry): entry is LanguageEntry => entry !== undefined);
    const isWgsl =
        anchorLanguages.some((entry) => entry.collector === 'wgsl') ||
        (sideAnchors.length === 0 &&
            ([...(fromScope?.files ?? [])].some((f) => languageForPath(f)?.collector === 'wgsl') ||
                [...(toScope?.files ?? [])].some((f) => languageForPath(f)?.collector === 'wgsl')));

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

    const syntacticLanguage = SYNTACTIC_LANGUAGES.find((language) =>
        anchorLanguages.some((entry) => entry.id === language),
    );
    if (syntacticLanguage) {
        return checkSyntacticCallArrow(syntacticLanguage, fromBoxId, toBoxId, sideAnchors, index, scopes);
    }

    const anchorFiles = new Set(sideAnchors.map((a) => a.file));
    const treeSitterEntry = anchorLanguages.find(
        (entry) => entry.collector === 'tree-sitter' && !SYNTACTIC_LANGUAGES.some((language) => language === entry.id),
    );
    if (treeSitterEntry) {
        return checkGenericTreeSitterCallArrow(treeSitterEntry, toBoxId, sideAnchors, index, scopes);
    }

    const noneEntry = anchorLanguages.find((entry) => entry.collector === 'none');
    if (noneEntry && !sideAnchors.some((a) => fileMatchesLanguage(a.file, 'typescript'))) {
        const limitHit = checkAnchorFileIntegrity(anchorFiles, noneEntry.id, index);
        if (limitHit) {
            return uncheckedLimitResult(limitHit, true);
        }
        const detail = `${PROOF_DISPLAY['not-checked'].label}: not collected (${noneEntry.displayName} files exist but no grammar is installed)`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'no-provider' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    if (!sideAnchors.some((a) => fileMatchesLanguage(a.file, 'typescript'))) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: no call-fact provider for ${[...anchorFiles].join(', ')}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'no-provider' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const anchorLimit = checkAnchorFileIntegrity(anchorFiles, 'typescript', index);
    if (anchorLimit) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: ${anchorLimit.detail}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: anchorLimit.reason },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const relevantFiles = new Set<string>([...anchorFiles, ...(fromScope?.files ?? []), ...(toScope?.files ?? [])]);

    const anchoredCalls: Relation[] = [];
    for (const anchor of sideAnchors) {
        anchoredCalls.push(
            ...(index.callRelationsByFile.get(anchor.file) ?? []).filter(
                (r) =>
                    r.provider === 'typescript' &&
                    spansOverlapLines(r.location.line, spanEndLine(r.location), anchor.line, anchor.endLine),
            ),
        );
    }
    const overlappingCalls = anchoredCalls.filter((r) => lieInScope(r.from, r.location, fromScope));
    if (anchoredCalls.length > 0 && overlappingCalls.length === 0) return outsideFromResult(fromBoxId, sideAnchors);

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

    if (overlappingCalls.length === 0) {
        const detail = `no call or construct sites at anchored lines (${sideAnchors.map((a) => `${a.file}:${a.line}`).join(', ')})`;
        return {
            proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
            findingLevel: 'fail',
            findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
        };
    }

    const unresolvedCall = overlappingCalls.some(
        (rel) => !rel.resolved || hasIndirectCallbackReference(rel, toBoxId, index, scopes),
    );
    if (!unresolvedCall && overlappingCalls.every((rel) => isConcreteCallableOutsideToBox(rel, index))) {
        const detail = `anchored call(s) resolve to concrete targets outside ${toBoxId}`;
        return {
            proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
            findingLevel: 'fail',
            findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
        };
    }

    const limitHit = checkProviderLimits(relevantFiles, anchorFiles, 'typescript', index);
    if (limitHit) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: ${limitHit.detail}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: limitHit.reason },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const unresolvedLimit = hasFileUnresolvedLimit(anchorFiles, index);
    if (unresolvedCall || unresolvedLimit) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: ${unresolvedCall ? 'unresolved call or indirect callback reference' : unresolvedLimit!.detail}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'unresolved' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const detail = `${PROOF_DISPLAY['not-checked'].label}: call targets non-concrete or dynamic dispatch outside ${toBoxId}`;
    return {
        proof: { proof: 'not-checked', proofDetail: detail, reason: 'dispatch' },
        findingLevel: 'warn',
        findingMessage: detail,
    };
}

/** Verify a render arrow against compiler-resolved JSX component relations. */
// @topic report-claim-checking
export function checkPictureArrowRender(
    arrow: ReportElementSpec,
    fromBoxId: string,
    toBoxId: string,
    arrowAnchors: readonly ResolvedAnchor[],
    index: CallSideIndex,
    scopes: BoxScopeResult,
): ArrowCallCheckResult {
    if (arrow.kind !== 'render') {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: unbacked ${arrow.kind ?? 'non-render'} arrow`;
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
        const detail = 'WGSL render arrow not checked: no JSX fact provider';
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

    const anchorFiles = new Set(sideAnchors.map((a) => a.file));
    if (sideAnchors.some((a) => !fileMatchesLanguage(a.file, 'typescript'))) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: no JSX fact provider for ${[...anchorFiles].join(', ')}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'no-provider' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const anchorLimit = checkAnchorFileIntegrity(anchorFiles, 'typescript', index);
    if (anchorLimit) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: ${anchorLimit.detail}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: anchorLimit.reason },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const relevantFiles = new Set<string>([...anchorFiles, ...(fromScope?.files ?? []), ...(toScope?.files ?? [])]);
    const overlappingRenders: Relation[] = [];
    for (const anchor of sideAnchors) {
        const fileRenders = (index.renderRelationsByFile.get(anchor.file) ?? []).filter(
            (rel) =>
                rel.provider === 'typescript' &&
                spansOverlapLines(rel.location.line, spanEndLine(rel.location), anchor.line, anchor.endLine),
        );
        overlappingRenders.push(
            ...(fromScope ? fileRenders.filter((rel) => entityOwnedByScope(rel.from, fromScope)) : fileRenders),
        );
    }

    const matchedRenders = overlappingRenders.filter(
        (rel) => rel.resolved && rel.certainty === 'compiler' && targetMatchesBox(rel, toBoxId, index, scopes),
    );
    if (matchedRenders.length > 0) {
        const renderCount = `${matchedRenders.length} ${matchedRenders.length === 1 ? 'render' : 'renders'}`;
        const detail = `${PROOF_DISPLAY['verified-ts'].label}: ${renderCount} of ${toBoxId}`;
        return {
            proof: { proof: 'verified-ts', proofDetail: detail, matchedSites: matchedRenders.length },
            findingLevel: 'pass',
            findingMessage: detail,
        };
    }

    if (overlappingRenders.length === 0) {
        const anchoredLines = sideAnchors.map((a) => `${a.file}:${a.line}`).join(', ');
        const detail = `no JSX component sites at anchored lines (${anchoredLines})`;
        return {
            proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
            findingLevel: 'fail',
            findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
        };
    }

    const unresolvedRender = overlappingRenders.some(
        (rel) => !rel.resolved || hasIndirectCallbackReference(rel, toBoxId, index, scopes, rel),
    );
    if (!unresolvedRender && overlappingRenders.every((rel) => isConcreteCallableOutsideToBox(rel, index))) {
        const detail = `anchored JSX render(s) resolve to concrete targets outside ${toBoxId}`;
        return {
            proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
            findingLevel: 'fail',
            findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
        };
    }

    const limitHit = checkProviderLimits(relevantFiles, anchorFiles, 'typescript', index);
    if (limitHit) {
        const detail = `${PROOF_DISPLAY['not-checked'].label}: ${limitHit.detail}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: limitHit.reason },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const unresolvedLimit = hasFileUnresolvedLimit(anchorFiles, index);
    if (unresolvedRender || unresolvedLimit) {
        const unresolvedDetail = unresolvedRender
            ? 'unresolved render or indirect callback reference'
            : unresolvedLimit!.detail;
        const detail = `${PROOF_DISPLAY['not-checked'].label}: ${unresolvedDetail}`;
        return {
            proof: { proof: 'not-checked', proofDetail: detail, reason: 'unresolved' },
            findingLevel: 'warn',
            findingMessage: detail,
        };
    }

    const detail = `${PROOF_DISPLAY['not-checked'].label}: render targets non-concrete or dynamic dispatch outside ${toBoxId}`;
    return {
        proof: { proof: 'not-checked', proofDetail: detail, reason: 'dispatch' },
        findingLevel: 'warn',
        findingMessage: detail,
    };
}

/**
 * Verify a data `return` arrow (`fromBoxId` callee -> `toBoxId` caller).
 * Never verifies a return as a forward call, and never verifies without independent TS receipt evidence:
 * Rust/WGSL/unanchored returns and shared call anchors whose return value is not received stay `not-checked`.
 */
// @topic report-claim-checking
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

    const anchorLimit = checkAnchorFileIntegrity(anchorFiles, 'typescript', index);
    if (anchorLimit)
        return unchecked(anchorLimit.reason, `${PROOF_DISPLAY['not-checked'].label}: ${anchorLimit.detail}`);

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

    const overlappingCalls: Relation[] = [];
    const seenRelationKeys = new Set<string>();
    for (const anchor of toSideAnchors) {
        const fileCalls = (index.callRelationsByFile.get(anchor.file) ?? []).filter(
            (r) =>
                r.provider === 'typescript' &&
                spansOverlapLines(r.location.line, spanEndLine(r.location), anchor.line, anchor.endLine),
        );
        const scoped = toScope ? fileCalls.filter((r) => lieInScope(r.from, r.location, toScope)) : fileCalls;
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

    const unresolvedCall = overlappingCalls.some(
        (rel) => !rel.resolved || hasIndirectCallbackReference(rel, fromBoxId, index, scopes),
    );
    if (matchedCalls.length === 0 && overlappingCalls.length > 0) {
        if (!unresolvedCall && overlappingCalls.every((rel) => isConcreteCallableOutsideToBox(rel, index))) {
            const detail = `anchored call(s) resolve to concrete targets outside ${fromBoxId}`;
            return {
                proof: { proof: 'fault', proofDetail: detail, matchedSites: 0 },
                findingLevel: 'fail',
                findingMessage: `${PROOF_DISPLAY.fault.label}: ${detail}`,
            };
        }
    }

    if (matchedCalls.length === 0) {
        if (overlappingCalls.length === 0) {
            return unchecked(
                'no-receipt-call',
                `${PROOF_DISPLAY['not-checked'].label}: no call to ${fromBoxId} at anchored ${toBoxId} lines`,
            );
        }
        if (unresolvedCall) {
            return unchecked(
                'unresolved',
                `${PROOF_DISPLAY['not-checked'].label}: unresolved call or indirect callback reference`,
            );
        }
        const relevantFiles = new Set<string>([
            ...toAnchorFiles,
            ...(fromScope?.files ?? []),
            ...(toScope?.files ?? []),
        ]);
        const limitHit = checkProviderLimits(relevantFiles, toAnchorFiles, 'typescript', index);
        if (limitHit) {
            return unchecked(limitHit.reason, `${PROOF_DISPLAY['not-checked'].label}: ${limitHit.detail}`);
        }
        const unresolvedLimit = hasFileUnresolvedLimit(toAnchorFiles, index);
        if (unresolvedLimit) {
            return unchecked('unresolved', `${PROOF_DISPLAY['not-checked'].label}: ${unresolvedLimit.detail}`);
        }
        return unchecked(
            'dispatch',
            `${PROOF_DISPLAY['not-checked'].label}: call targets non-concrete or dynamic dispatch outside ${fromBoxId}`,
        );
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
// @topic report-claim-checking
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
