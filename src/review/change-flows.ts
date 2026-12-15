import type { EdgeDelta, Location, NodeDelta } from '../core/model';
import { bindCall } from '../decision/evaluate';
import type { CallBinding as DecCallBinding, FlowFunction, Operation, Value } from '../decision/model';
import type { ExecutionBinding as ExecBinding, ExecutionSnapshot, MessageLink, RuntimeEvent } from '../execution/model';
import { runtimeDeltas } from '../execution/queries';
import { configurationPath } from './metadata';
import type {
    AuthoredAnchorSpec,
    AuthoredArrowSpec,
    AuthoredBoxSpec,
    AuthoredFlowLaneSpec,
    AuthoredFlowsDocument,
    ChangeFlowsModel,
    ChangeObservationsModel,
    FlowAnchor,
    FlowArrowMark,
    FlowBoxMark,
    FlowCertainty,
    FlowInspectTarget,
    FlowLaneModel,
    FlowLocation,
    FlowModel,
    FlowOrigin,
    FlowSide,
    ObservationArtifactItem,
    ObservationCallItem,
    ObservationPropertyItem,
    ObservationSignatureItem,
    ReviewViewsData,
} from './model';
import {
    sideNode,
    toCoreLoc,
    toFlowLoc,
    decInspect,
    lineMatches,
    parseAnchorString,
    resolveLocation,
    buildInspectTarget,
    resolveAnchorTarget,
} from './anchors';
import { preferredSite } from './queries';
import { foldedFiles } from './small-edit';

const configName =
    /(?:^|[./_-])(?:config|manifest|tsconfig|jsconfig)(?:[./_-]|$)|(?:^|\/)(?:package\.json|pnpm-workspace\.ya?ml)$/i;
export const isConfigPath = (path: string) => configName.test(path) || configurationPath(path);
const MAX_PICKER_GROUP = 40;
const sideEntryRequired = (data: ReviewViewsData, side: FlowSide) => {
    const snap = data.execution?.[side];
    return !snap || snap.contexts.length === 0;
};
const BOUNDARY_RE = /(?:\bpostMessage\b|\bautorun\b|\breaction\b|\baddEventListener\b|\bnew\s+(?:Shared)?Worker\b)/;

function resolveAnchor(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    input: string | AuthoredAnchorSpec,
): FlowAnchor {
    const spec =
        typeof input === 'string' ? parseAnchorString(input, (p) => data.review.sources[side][p] !== undefined) : input;
    const targetText = spec.symbol ?? (spec.file ? `${spec.file}${spec.line ? `:${spec.line}` : ''}` : 'anchor');
    const label = spec.label ?? targetText;
    const t = resolveAnchorTarget(data, nodesById, side, { ...spec, label });
    return {
        label,
        target: targetText,
        side,
        resolved: !t.unresolvedReason,
        ...(t.loc && !t.unresolvedReason ? { location: t.loc } : {}),
        ...(t.node && !t.unresolvedReason ? { nodeId: t.node.id } : {}),
        ...(t.unresolvedReason ? { unresolvedReason: t.unresolvedReason } : {}),
        ...(t.inspect ? { inspect: t.inspect } : {}),
    };
}

function summarizeValue(v: Value | undefined): { value?: string; unavailableReason?: string } {
    if (!v) return { unavailableReason: 'Argument not passed at call site.' };
    if (v.kind === 'unknown') return { unavailableReason: v.reason };
    if (v.kind === 'scalar') return { value: JSON.stringify(v.value) };
    if (v.kind === 'undefined') return { value: 'undefined' };
    return { value: 'object' };
}

const execOnlyBindings = (execBindings: ExecBinding[], reason: string) => ({
    bindings: execBindings.map((b) => ({
        parameter: b.parameter,
        argument: b.argument || b.parameter,
        ...(b.valueKinds.length ? { value: b.valueKinds.join(' | ') } : { unavailableReason: reason }),
    })),
});

function bindFlowArrow(fn: FlowFunction | undefined, call: DecCallBinding | undefined, execBindings: ExecBinding[]) {
    if (!call) {
        return execBindings.length
            ? execOnlyBindings(execBindings, 'Execution binding recorded without concrete value kind.')
            : { unavailableReason: 'No CallBinding captured for this call site.' };
    }
    const roots = fn?.inputs.filter((p) => p.origin === 'parameter' && p.path.length <= 1) ?? [];
    if (!roots.length) {
        return execBindings.length
            ? execOnlyBindings(execBindings, 'Unbound in execution IR.')
            : {
                  unavailableReason: fn
                      ? 'Callee declares no modeled parameter inputs.'
                      : 'Callee parameters are not in captured Decision IR.',
              };
    }
    const byParam = new Map(execBindings.map((b) => [b.parameter, b]));
    const evaluated = bindCall(fn!, call);
    return {
        bindings: roots.map((p) => {
            const exec = byParam.get(p.name);
            const isSpread = p.rest || (call.spreadFrom !== undefined && p.position >= call.spreadFrom);
            const argument = call.args[p.position]?.text ?? exec?.argument ?? (isSpread ? '...spread' : '(omitted)');
            const sum = summarizeValue(evaluated[p.position]);
            return sum.unavailableReason && exec?.valueKinds.length
                ? { parameter: p.name, argument: exec.argument || argument, value: exec.valueKinds.join(' | ') }
                : { parameter: p.name, argument, ...sum };
        }),
    };
}

function resolveBox(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    spec: AuthoredBoxSpec,
): FlowBoxMark {
    const t = resolveAnchorTarget(data, nodesById, side, { ...spec, label: spec.title });
    const execSnap = data.execution?.[side];
    const hasExec =
        !!execSnap?.contexts.length &&
        !!t.node &&
        execSnap.procedures.some((p) => p.symbolId === t.node!.id || p.id === t.node!.id);
    const origin: FlowOrigin = t.isSymbol
        ? hasExec && (!spec.origin || spec.origin === 'execution-ir')
            ? 'execution-ir'
            : data.decisions?.[side] && (data.decisions[side]!.functions[t.node!.id] || t.node!.kind !== 'file')
              ? 'decision-ir'
              : 'source-text'
        : 'source-text';
    const certainty: FlowCertainty = t.isSymbol && origin !== 'source-text' ? 'resolved' : 'inferred';
    return {
        kind: 'box',
        id: spec.id,
        title: spec.title,
        ...(spec.subtitle ? { subtitle: spec.subtitle } : {}),
        ...(spec.variant ? { variant: spec.variant } : {}),
        ...(t.isSymbol && t.node && t.sNode
            ? {
                  nodeId: t.node.id,
                  symbol: {
                      name: t.sNode.qualifiedName,
                      kind: t.node.kind,
                      ...(t.sNode.signature ? { signature: t.sNode.signature } : {}),
                  },
              }
            : {}),
        ...(t.sourceLine ? { sourceLine: t.sourceLine } : {}),
        ...(t.loc && !t.unresolvedReason ? { location: t.loc } : {}),
        ...(t.unresolvedReason ? { unresolvedReason: t.unresolvedReason } : {}),
        origin,
        certainty,
        ...(t.inspect ? { inspect: t.inspect } : {}),
    };
}

function resolveArrow(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    spec: AuthoredArrowSpec,
    boxesById: ReadonlyMap<string, FlowBoxMark>,
): FlowArrowMark {
    const rev = side === 'base' ? 'before' : 'after';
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

    let matchedEdge: EdgeDelta | undefined;
    let matchedEdgeLoc: Location | undefined;
    let matchedEdgeSiteIndex = 0;
    if (!matchedMsg && !matchedEvent && !matchedCall && !matchedOp && !anchorFailed) {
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

    const unresolvedReason = errors.length ? errors.join('; ') : undefined;
    const base = {
        kind: 'arrow' as const,
        id: spec.id,
        fromMarkId: spec.fromMarkId,
        toMarkId: spec.toMarkId,
        ...(spec.caption ? { caption: spec.caption } : {}),
        ...(spec.bidirectional ? { bidirectional: true } : {}),
        ...(callerLocation && !anchorFailed ? { callerLocation } : {}),
        ...(unresolvedReason ? { unresolvedReason } : {}),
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

    const calleeFn = matchedCall?.targetId
        ? decSnap?.functions[matchedCall.targetId]
        : toNodeId
          ? decSnap?.functions[toNodeId]
          : undefined;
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

function projectLane(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    spec: AuthoredFlowLaneSpec,
): FlowLaneModel {
    const boxes = spec.boxes.map((b) => resolveBox(data, nodesById, side, b));
    const boxesById = new Map(boxes.map((b) => [b.id, b]));
    return {
        side,
        ...(spec.label ? { label: spec.label } : {}),
        ...(spec.narrative ? { narrative: spec.narrative } : {}),
        narrativeOrigin: 'authored',
        witnessLinks: (spec.witnessLinks ?? []).map((a) => resolveAnchor(data, nodesById, side, a)),
        anchors: (spec.anchors ?? []).map((a) => resolveAnchor(data, nodesById, side, a)),
        boxes,
        arrows: spec.arrows.map((a) => resolveArrow(data, nodesById, side, a, boxesById)),
    };
}

export function projectObservations(data: ReviewViewsData, routeNodeIds: ReadonlySet<string>): ChangeObservationsModel {
    const callsAndOps: ObservationCallItem[] = [];
    const staticObservations: ObservationPropertyItem[] = [];
    const byId = new Map(data.review.nodes.map((n) => [n.id, n]));

    for (const side of ['base', 'head'] as const) {
        const snap = data.decisions?.[side];
        if (!snap) continue;
        for (const call of snap.calls) {
            const owner = byId.get(call.ownerId);
            if (owner?.test || owner?.generated) continue;
            const fn = call.targetId ? snap.functions[call.targetId] : undefined;
            const bind = bindFlowArrow(fn, call, []);
            callsAndOps.push({
                id: `${side}:call:${call.id}`,
                side,
                ownerName: owner?.qualifiedName ?? call.ownerId,
                kind: 'call',
                text: call.text.trim(),
                location: toFlowLoc(side, call.location),
                origin: 'decision-ir',
                certainty: fn ? 'resolved' : 'possible',
                ...('bindings' in bind
                    ? { bindings: bind.bindings }
                    : { bindingUnavailableReason: bind.unavailableReason }),
                inspect: decInspect(side, call.ownerId, call.text, call.location),
            });
        }
        const callLocKeys = new Set(snap.calls.map((c) => `${c.location.file}:${c.location.line}:${c.text.trim()}`));
        for (const fn of Object.values(snap.functions)) {
            const owner = byId.get(fn.id);
            if (owner?.test || owner?.generated) continue;
            for (const op of fn.operations) {
                if (op.kind !== 'construct' && op.kind !== 'write' && op.kind !== 'throw' && op.kind !== 'call') {
                    continue;
                }
                if (
                    op.kind === 'call' &&
                    (op.targetId || callLocKeys.has(`${op.location.file}:${op.location.line}:${op.text.trim()}`))
                ) {
                    continue;
                }
                callsAndOps.push({
                    id: `${side}:op:${op.id}`,
                    side,
                    ownerName: fn.name,
                    kind: op.kind,
                    text: op.text.trim(),
                    location: toFlowLoc(side, op.location),
                    origin: 'decision-ir',
                    certainty:
                        BOUNDARY_RE.test(op.text) && !op.targetId
                            ? 'inferred'
                            : op.kind === 'call'
                              ? 'possible'
                              : 'resolved',
                    bindingUnavailableReason:
                        op.kind === 'call'
                            ? 'Unlinked dynamic/boundary call without CallBinding in Decision IR.'
                            : 'Non-call operation in Decision IR.',
                    inspect: decInspect(side, fn.id, op.text, op.location),
                });
            }
            for (const p of fn.inputs) {
                if (p.origin !== 'observed-property') continue;
                const prop = p.path.length ? p.path.join('.') : p.name;
                staticObservations.push({
                    id: `${side}:prop:${fn.id}:${p.key}`,
                    side,
                    ownerName: fn.name,
                    propertyPath: prop,
                    label: 'static observation',
                    location: toFlowLoc(side, p.location),
                    inspect: decInspect(side, fn.id, prop, p.location),
                });
            }
        }
    }

    const changedFiles = new Set(
        data.artifacts
            .filter((a) => a.status !== 'unchanged')
            .flatMap((a) => (a.previousPath ? [a.path, a.previousPath] : [a.path])),
    );
    const byLoc = (a: { side: FlowSide; location: FlowLocation }, b: { side: FlowSide; location: FlowLocation }) =>
        Number(!changedFiles.has(a.location.file)) - Number(!changedFiles.has(b.location.file)) ||
        (a.side === b.side ? 0 : a.side === 'head' ? -1 : 1) ||
        a.location.file.localeCompare(b.location.file) ||
        a.location.line - b.location.line;
    callsAndOps.sort(byLoc);
    staticObservations.sort(byLoc);

    const collaboratorSignatures: ObservationSignatureItem[] = data.review.nodes
        .filter(
            (n) =>
                !n.test &&
                !n.generated &&
                n.kind !== 'package' &&
                n.kind !== 'file' &&
                n.kind !== 'unresolved' &&
                !!n.file &&
                n.status !== 'unchanged' &&
                !routeNodeIds.has(n.id) &&
                (n.status === 'added' ||
                    n.status === 'removed' ||
                    n.apiChanged === true ||
                    n.apiChanged === null ||
                    n.before?.signature !== n.after?.signature),
        )
        .map((n): ObservationSignatureItem => {
            const side: FlowSide = n.after ? 'head' : 'base';
            const loc = sideNode(n, side)!.location;
            const signatureStatus: ObservationSignatureItem['signatureStatus'] =
                n.apiChanged === null
                    ? 'unavailable'
                    : n.status === 'added'
                      ? 'added'
                      : n.status === 'removed'
                        ? 'removed'
                        : 'changed';
            return {
                id: n.id,
                name: n.qualifiedName,
                file: n.file,
                status: n.status,
                signatureStatus,
                ...(n.before?.signature ? { beforeSignature: n.before.signature } : {}),
                ...(n.after?.signature ? { afterSignature: n.after.signature } : {}),
                location: toFlowLoc(side, loc),
                inspect: { kind: 'change-node', id: n.id },
            };
        })
        .sort(
            (a, b) =>
                Number(a.signatureStatus === 'unavailable') - Number(b.signatureStatus === 'unavailable') ||
                a.file.localeCompare(b.file) ||
                a.location.line - b.location.line,
        );

    const folded = new Map(foldedFiles(data).map((f) => [f.artifact.path, f.kind]));
    const nonCodeArtifacts: ObservationArtifactItem[] = data.artifacts
        .filter(
            (a) => a.status !== 'unchanged' && (a.category !== 'code' || folded.has(a.path) || isConfigPath(a.path)),
        )
        .map((a): ObservationArtifactItem => {
            const kind = folded.get(a.path);
            const kindLabel: ObservationArtifactItem['kindLabel'] =
                kind === 'docs'
                    ? 'doc'
                    : kind === 'tests'
                      ? 'test'
                      : kind === 'generated'
                        ? 'generated'
                        : /\.(?:sh|bash|py|cjs|mjs|ps1)$/i.test(a.path)
                          ? 'script'
                          : 'artifact';
            return {
                path: a.path,
                ...(a.previousPath ? { previousPath: a.previousPath } : {}),
                category: a.category,
                kindLabel,
                status: a.status,
                inspect: { kind: 'file', path: a.path },
            };
        })
        .sort((a, b) => a.path.localeCompare(b.path));

    return {
        executionEntryRequired: sideEntryRequired(data, 'base') && sideEntryRequired(data, 'head'),
        callsAndOps: { total: callsAndOps.length, items: callsAndOps.slice(0, MAX_PICKER_GROUP) },
        staticObservations: { total: staticObservations.length, items: staticObservations.slice(0, MAX_PICKER_GROUP) },
        collaboratorSignatures: {
            total: collaboratorSignatures.length,
            items: collaboratorSignatures.slice(0, MAX_PICKER_GROUP),
        },
        nonCodeArtifacts: { total: nonCodeArtifacts.length, items: nonCodeArtifacts.slice(0, MAX_PICKER_GROUP) },
    };
}

export const emptyChangeFlows = (
    data: ReviewViewsData,
    routeNodeIds: ReadonlySet<string> = new Set(),
): ChangeFlowsModel => ({
    schemaVersion: 1,
    usable: false,
    executionEntryRequired: sideEntryRequired(data, 'base') && sideEntryRequired(data, 'head'),
    flows: [],
    observations: projectObservations(data, routeNodeIds),
});

export function projectChangeFlows(
    data: ReviewViewsData,
    authored?: AuthoredFlowsDocument | { error: string; path: string },
    routeNodeIds: ReadonlySet<string> = new Set(),
): ChangeFlowsModel {
    const entryReq = sideEntryRequired(data, 'base') && sideEntryRequired(data, 'head');
    const observations = projectObservations(data, routeNodeIds);
    const nodesById = new Map(data.review.nodes.map((n) => [n.id, n]));
    const baseRev = data.review.base.revision || 'directory';
    const headRev = data.review.head.revision || 'directory';
    const fp = data.review.fingerprint;

    if (!authored)
        return { schemaVersion: 1, usable: false, executionEntryRequired: entryReq, flows: [], observations };
    if ('error' in authored) {
        return {
            schemaVersion: 1,
            usable: false,
            executionEntryRequired: entryReq,
            sourcePath: authored.path,
            rejected: {
                status: 'rejected-flows',
                path: authored.path,
                reason: authored.error,
                expected: { baseRevision: baseRev, headRevision: headRev, fingerprint: fp },
                actual: {},
            },
            flows: [],
            observations,
        };
    }

    const errs: string[] = [];
    if (authored.baseRevision !== baseRev)
        errs.push(`baseRevision mismatch: expected ${baseRev}, got ${authored.baseRevision}`);
    if (authored.headRevision !== headRev)
        errs.push(`headRevision mismatch: expected ${headRev}, got ${authored.headRevision}`);
    if (authored.fingerprint !== fp) errs.push(`fingerprint mismatch: expected ${fp}, got ${authored.fingerprint}`);
    if (errs.length) {
        return {
            schemaVersion: 1,
            usable: false,
            executionEntryRequired: entryReq,
            sourcePath: authored.sourcePath,
            rejected: {
                status: 'rejected-flows',
                path: authored.sourcePath ?? '--flows',
                reason: errs.join('; '),
                expected: { baseRevision: baseRev, headRevision: headRev, fingerprint: fp },
                actual: {
                    baseRevision: authored.baseRevision,
                    headRevision: authored.headRevision,
                    fingerprint: authored.fingerprint,
                },
            },
            flows: [],
            observations,
        };
    }

    const flows: FlowModel[] = authored.flows.map((spec) => ({
        id: spec.id,
        title: spec.title,
        ...(spec.question ? { question: spec.question } : {}),
        ...(spec.concern ? { concern: spec.concern } : {}),
        origin: 'authored',
        before: projectLane(data, nodesById, 'base', spec.before),
        after: projectLane(data, nodesById, 'head', spec.after),
    }));

    return {
        schemaVersion: 1,
        usable: flows.length > 0,
        executionEntryRequired: entryReq,
        ...(authored.sourcePath ? { sourcePath: authored.sourcePath } : {}),
        ...(authored.title ? { title: authored.title } : {}),
        ...(authored.summary ? { summary: authored.summary } : {}),
        flows,
        observations,
    };
}
