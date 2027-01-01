// @feature local-source-review

import type { EdgeDelta, Location, NodeDelta } from '../core/model';
import type { CallBinding as DecCallBinding, Operation } from '../decision/model';
import type { ExecutionBinding as ExecBinding, ExecutionSnapshot, MessageLink, RuntimeEvent } from '../execution/model';
import { runtimeDeltas } from '../execution/queries';
import type {
    AuthoredArrowSpec,
    FlowArrowMark,
    FlowBoxMark,
    FlowCertainty,
    FlowInspectTarget,
    FlowLocation,
    FlowOrigin,
    FlowSide,
    ReviewViewsData,
} from './model';
import { toCoreLoc, toFlowLoc, decInspect, lineMatches, resolveLocation, buildInspectTarget } from './anchors';
import { BOUNDARY_RE, bindFlowArrow } from './flow-observations';
import { preferredSite } from './queries';

function prepareArrow(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    spec: AuthoredArrowSpec,
    boxesById: ReadonlyMap<string, FlowBoxMark>,
) {
    const rev: 'before' | 'after' = side === 'base' ? 'before' : 'after';
    const fromMark = boxesById.get(spec.fromMarkId);
    const toMark = boxesById.get(spec.toMarkId);
    const errors: string[] = [];
    if (!fromMark) errors.push(`Unknown fromMarkId "${spec.fromMarkId}"`);
    if (!toMark) errors.push(`Unknown toMarkId "${spec.toMarkId}"`);

    const hasExplicitSite = spec.file !== undefined;
    let callerLocation: FlowLocation | undefined;
    let callerSourceText: string | undefined;
    let anchorFailed = false;
    if (hasExplicitSite) {
        const checked = resolveLocation(data, side, spec.file!, spec.line, spec.endLine);
        if (checked.ok) {
            callerLocation = checked.location;
            callerSourceText = checked.text || undefined;
        } else {
            anchorFailed = true;
            errors.push(checked.reason);
        }
    } else if (fromMark?.location) {
        callerLocation = fromMark.location;
    }

    const toNodeId = toMark?.nodeId;
    const calleeName = spec.callee?.trim() || undefined;
    const calleeHead = (text: string) => {
        const paren = text.indexOf('(');
        const head = (paren >= 0 ? text.slice(0, paren) : text).trim();
        return head.replace(/<[^>]*>$/, '').trim();
    };
    const matchesTarget = (targetId: string | undefined, text?: string) => {
        if (toNodeId && targetId) {
            if (targetId === toNodeId) return true;
            const tn = nodesById.get(toNodeId);
            const ct = nodesById.get(targetId);
            if (tn && ct && (ct.ownerId === tn.id || tn.ownerId === ct.id)) return true;
        }
        return (
            !!calleeName &&
            ((targetId?.includes(calleeName) ?? false) || (text ? calleeHead(text).includes(calleeName) : false))
        );
    };

    const execSnap: ExecutionSnapshot | undefined = data.execution?.[side]?.contexts.length
        ? data.execution[side]
        : undefined;
    const decSnap = data.decisions?.[side];
    const searchLoc = anchorFailed ? undefined : callerLocation;
    const byInnermostAtAnchor = (a: Location, b: Location) =>
        !searchLoc
            ? 0
            : Number(a.line !== searchLoc.line) - Number(b.line !== searchLoc.line) ||
              a.endLine - a.line - (b.endLine - b.line) ||
              Math.abs(searchLoc.line - a.line) - Math.abs(searchLoc.line - b.line) ||
              b.column - a.column;
    const normalizeStmt = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/;$/, '').trim();
    const matchesUntargetedAnchor = (loc: Pick<Location, 'file' | 'line' | 'endLine'>, text: string | undefined) => {
        if (!hasExplicitSite || spec.line === undefined || !searchLoc || calleeName) return false;
        if (loc.file !== searchLoc.file || loc.line !== searchLoc.line) return false;
        const stmt = text?.trim();
        if (!stmt) return false;
        const end = Math.max(loc.line, loc.endLine, searchLoc.endLine ?? searchLoc.line);
        const span = resolveLocation(data, side, loc.file, loc.line, end);
        return span.ok && normalizeStmt(stmt) === normalizeStmt(span.text);
    };
    return {
        rev,
        fromMark,
        toMark,
        errors,
        hasExplicitSite,
        callerLocation,
        callerSourceText,
        anchorFailed,
        toNodeId,
        calleeName,
        calleeHead,
        execSnap,
        decSnap,
        searchLoc,
        byInnermostAtAnchor,
        matchesTarget,
        matchesUntargetedAnchor,
    };
}

type ArrowContext = ReturnType<typeof prepareArrow>;

function findExecutionEvidence(spec: AuthoredArrowSpec, anchor: ArrowContext) {
    const {
        execSnap,
        anchorFailed,
        hasExplicitSite,
        searchLoc,
        calleeName,
        calleeHead,
        toMark,
        toNodeId,
        matchesTarget,
        matchesUntargetedAnchor,
        byInnermostAtAnchor,
    } = anchor;
    let matchedMsg: MessageLink | undefined;
    let matchedEvent: RuntimeEvent | undefined;
    let matchedExecBindings: ExecBinding[] = [];
    if (execSnap && !anchorFailed) {
        const evById = new Map(execSnap.events.map((e) => [e.id, e]));
        if (spec.evidence) {
            matchedMsg = execSnap.messages.find((m) => m.id === spec.evidence);
            matchedEvent = evById.get(spec.evidence);
        }
        if (!matchedMsg && searchLoc) {
            const cands = execSnap.messages.filter((m) => {
                const s = evById.get(m.sendId);
                if (!s || !lineMatches(s.location, searchLoc)) return false;
                if (calleeName) return s.payload?.includes(calleeName) || calleeHead(s.text).includes(calleeName);
                if (toMark?.location?.file && evById.get(m.receiveId)?.location.file === toMark.location.file) {
                    return true;
                }
                return matchesUntargetedAnchor(s.location, s.text);
            });
            matchedMsg =
                cands.find((m) => evById.get(m.receiveId)?.location.file === toMark?.location?.file) ?? cands[0];
        }
        if (matchedMsg) matchedEvent = evById.get(matchedMsg.sendId);
        if (!matchedEvent && searchLoc) {
            const cands = execSnap.events
                .filter((e) => lineMatches(e.location, searchLoc))
                .sort((a, b) => byInnermostAtAnchor(a.location, b.location));
            matchedEvent =
                cands.find((e) =>
                    calleeName
                        ? calleeHead(e.text).includes(calleeName) || (e.payload?.includes(calleeName) ?? false)
                        : !!toNodeId &&
                          (execSnap.procedures.some((p) => p.id === e.procedureId && p.symbolId === toNodeId) ||
                              matchesTarget(e.endpoint, e.text)),
                ) ?? cands.find((e) => matchesUntargetedAnchor(e.location, e.text));
        }
        if (searchLoc) {
            const atLoc = execSnap.bindings.filter((b) => lineMatches(b.location, searchLoc));
            const targeted = atLoc.filter((b) => matchesTarget(b.targetId));
            matchedExecBindings = targeted.length
                ? targeted
                : !calleeName && !toNodeId && hasExplicitSite && spec.line !== undefined
                  ? atLoc.filter((b) => b.location.file === searchLoc.file && b.location.line === searchLoc.line)
                  : [];
        }
    }
    return { matchedMsg, matchedEvent, matchedExecBindings };
}

function findDecisionEvidence(spec: AuthoredArrowSpec, anchor: ArrowContext) {
    const { decSnap, anchorFailed, searchLoc, matchesTarget, matchesUntargetedAnchor, byInnermostAtAnchor } = anchor;
    let matchedCall: DecCallBinding | undefined;
    if (decSnap && !anchorFailed) {
        if (spec.evidence) matchedCall = decSnap.calls.find((c) => c.id === spec.evidence);
        if (!matchedCall && searchLoc) {
            const cands = decSnap.calls.filter((c) => lineMatches(c.location, searchLoc));
            const targeted = cands
                .filter((c) => matchesTarget(c.targetId, c.text))
                .sort((a, b) => byInnermostAtAnchor(a.location, b.location))[0];
            if (targeted) {
                matchedCall = targeted;
            } else {
                const untargeted = cands.filter((c) => matchesUntargetedAnchor(c.location, c.text));
                if (untargeted.length === 1) matchedCall = untargeted[0];
            }
        }
    }

    let matchedOp: Operation | undefined;
    let matchedOpOwnerId: string | undefined;
    if (!matchedCall && decSnap && !anchorFailed) {
        const ops: Array<{ fnId: string; op: Operation }> = [];
        for (const fn of Object.values(decSnap.functions)) {
            if (spec.evidence) {
                const hit = fn.operations.find((o) => o.id === spec.evidence);
                if (hit) ops.push({ fnId: fn.id, op: hit });
            } else if (searchLoc && fn.location.file === searchLoc.file) {
                for (const o of fn.operations) if (lineMatches(o.location, searchLoc)) ops.push({ fnId: fn.id, op: o });
            }
        }
        ops.sort((a, b) => byInnermostAtAnchor(a.op.location, b.op.location));
        const hit = spec.evidence
            ? ops[0]
            : (ops.find((x) => matchesTarget(x.op.targetId ?? x.op.writtenSymbolId, x.op.text)) ??
              ops.find((x) => matchesUntargetedAnchor(x.op.location, x.op.text)));
        matchedOp = hit?.op;
        matchedOpOwnerId = hit?.fnId;
    }
    return { matchedCall, matchedOp, matchedOpOwnerId };
}

function findEdgeEvidence(
    data: ReviewViewsData,
    side: FlowSide,
    spec: AuthoredArrowSpec,
    anchor: ArrowContext,
    hasEarlierMatch: boolean,
) {
    const { rev, searchLoc, anchorFailed, matchesTarget, matchesUntargetedAnchor } = anchor;
    let matchedEdge: EdgeDelta | undefined;
    let matchedEdgeLoc: Location | undefined;
    let matchedEdgeSiteIndex = 0;
    if (!hasEarlierMatch && !anchorFailed) {
        let untargetedEdge: { edge: EdgeDelta; loc: Location; idx: number } | undefined;
        for (const edge of data.review.edges) {
            const ev = edge[rev];
            if (!ev) continue;
            const pref = preferredSite(edge);
            const idx = pref.side === side && ev.evidence[pref.index] ? pref.index : 0;
            const occ = ev.occurrences?.[idx];
            const loc = occ?.location ?? ev.evidence[idx];
            if (
                spec.evidence === edge.id ||
                (loc && searchLoc && lineMatches(loc, searchLoc) && matchesTarget(edge.target))
            ) {
                matchedEdge = edge;
                matchedEdgeLoc = loc;
                matchedEdgeSiteIndex = idx;
                break;
            }
            if (!untargetedEdge && loc && searchLoc && matchesUntargetedAnchor(loc, occ?.text)) {
                untargetedEdge = { edge, loc, idx };
            }
        }
        if (!matchedEdge && untargetedEdge) {
            matchedEdge = untargetedEdge.edge;
            matchedEdgeLoc = untargetedEdge.loc;
            matchedEdgeSiteIndex = untargetedEdge.idx;
        }
    }
    return { matchedEdge, matchedEdgeLoc, matchedEdgeSiteIndex };
}

function findArrowEvidence(data: ReviewViewsData, side: FlowSide, spec: AuthoredArrowSpec, anchor: ArrowContext) {
    const execution = findExecutionEvidence(spec, anchor);
    const decision = findDecisionEvidence(spec, anchor);
    const hasEarlierMatch =
        !!execution.matchedMsg || !!execution.matchedEvent || !!decision.matchedCall || !!decision.matchedOp;
    const edge = findEdgeEvidence(data, side, spec, anchor, hasEarlierMatch);
    return { execution, decision, edge };
}

function projectArrowMark(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    spec: AuthoredArrowSpec,
    anchor: ArrowContext,
    arrowEvidence: ReturnType<typeof findArrowEvidence>,
): FlowArrowMark {
    const {
        rev,
        toMark,
        hasExplicitSite,
        callerLocation,
        callerSourceText,
        anchorFailed,
        toNodeId,
        searchLoc,
        errors,
        decSnap,
    } = anchor;
    const { execution, decision, edge } = arrowEvidence;
    const { matchedMsg, matchedEvent, matchedExecBindings } = execution;
    const { matchedCall, matchedOp, matchedOpOwnerId } = decision;
    const { matchedEdge, matchedEdgeLoc, matchedEdgeSiteIndex } = edge;
    const base = {
        kind: 'arrow' as const,
        id: spec.id,
        fromMarkId: spec.fromMarkId,
        toMarkId: spec.toMarkId,
        ...(spec.caption ? { caption: spec.caption } : {}),
        ...(spec.bidirectional ? { bidirectional: true } : {}),
        ...(callerLocation && !anchorFailed ? { callerLocation } : {}),
        ...(errors.length ? { unresolvedReason: errors.join('; ') } : {}),
    };

    if (!matchedMsg && !matchedEvent && !matchedCall && !matchedOp && !matchedEdge) {
        if (hasExplicitSite && !anchorFailed && spec.line !== undefined && callerSourceText) {
            return {
                ...base,
                codeText: callerSourceText,
                origin: 'source-text',
                certainty: 'inferred',
                bindings: [],
                ...(toMark?.location ? { calleeLocation: toMark.location } : {}),
                inspect: buildInspectTarget(data, nodesById, side, searchLoc, spec.caption),
            };
        }
        return { ...base, bindings: [], inspect: buildInspectTarget(data, nodesById, side, searchLoc, spec.caption) };
    }

    const matchedLoc =
        matchedCall?.location ??
        matchedOp?.location ??
        matchedEvent?.location ??
        matchedEdgeLoc ??
        (searchLoc ? toCoreLoc(searchLoc) : undefined);
    const matchedFlowLoc = matchedLoc ? toFlowLoc(side, matchedLoc) : undefined;
    const locSrc = matchedFlowLoc
        ? resolveLocation(data, side, matchedFlowLoc.file, matchedFlowLoc.line, matchedFlowLoc.endLine)
        : undefined;
    const codeText =
        matchedCall?.text?.trim() ||
        matchedOp?.text?.trim() ||
        matchedEvent?.text?.trim() ||
        (locSrc?.ok ? locSrc.text : undefined) ||
        undefined;

    const origin: FlowOrigin =
        matchedMsg || matchedEvent
            ? 'execution-ir'
            : matchedCall
              ? (spec.origin ?? (matchedExecBindings.length ? 'execution-ir' : 'decision-ir'))
              : (spec.origin ?? 'decision-ir');
    const certainty: FlowCertainty = matchedMsg
        ? 'possible'
        : matchedEvent
          ? (spec.certainty ?? (matchedCall ? 'resolved' : 'possible'))
          : matchedCall
            ? (spec.certainty ?? 'resolved')
            : matchedOp
              ? (spec.certainty ?? (BOUNDARY_RE.test(matchedOp.text) && !matchedOp.targetId ? 'inferred' : 'resolved'))
              : (spec.certainty ?? (matchedEdge!.certainty === 'syntax' ? 'inferred' : 'resolved'));

    const calleeId = matchedCall?.targetId || toNodeId;
    const calleeFn = calleeId ? decSnap?.functions[calleeId] : undefined;
    const bindResult =
        matchedCall || matchedExecBindings.length
            ? bindFlowArrow(calleeFn, matchedCall, matchedExecBindings)
            : { unavailableReason: 'No CallBinding captured at this hop (message/operation edge).' };

    const deltaId = data.execution
        ? runtimeDeltas(data.execution).find(
              (d) =>
                  (matchedMsg && d[`${rev}Link`]?.id === matchedMsg.id) ||
                  (matchedEvent && d[rev]?.id === matchedEvent.id),
          )?.id
        : undefined;
    const inspect: FlowInspectTarget | undefined = deltaId
        ? { kind: 'execution-route', id: deltaId }
        : matchedCall || matchedOp
          ? decInspect(
                side,
                matchedCall?.ownerId ?? matchedOpOwnerId ?? matchedCall?.id ?? matchedOp!.id,
                spec.caption ?? matchedCall?.text ?? matchedOp!.kind,
                matchedCall?.location ?? matchedOp!.location,
            )
          : matchedEdge
            ? { kind: 'edge', id: matchedEdge.id, revision: side, site: matchedEdgeSiteIndex }
            : buildInspectTarget(data, nodesById, side, matchedFlowLoc ?? searchLoc, spec.caption);

    const evidence = matchedCall?.id ?? matchedMsg?.id ?? matchedEvent?.id ?? matchedOp?.id ?? matchedEdge?.id;
    return {
        ...base,
        ...(codeText ? { codeText } : {}),
        ...(evidence ? { evidence } : {}),
        origin,
        certainty,
        bindings: 'bindings' in bindResult ? bindResult.bindings : [],
        ...('unavailableReason' in bindResult ? { bindingUnavailableReason: bindResult.unavailableReason } : {}),
        ...(matchedFlowLoc && !callerLocation ? { callerLocation: matchedFlowLoc } : {}),
        ...(toMark?.location ? { calleeLocation: toMark.location } : {}),
        ...(inspect ? { inspect } : {}),
    };
}

export function resolveArrow(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    spec: AuthoredArrowSpec,
    boxesById: ReadonlyMap<string, FlowBoxMark>,
): FlowArrowMark {
    const anchor = prepareArrow(data, nodesById, side, spec, boxesById);
    const evidence = findArrowEvidence(data, side, spec, anchor);
    return projectArrowMark(data, nodesById, side, spec, anchor, evidence);
}
