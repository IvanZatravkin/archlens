// @feature local-source-review

import { bindCall } from '../decision/evaluate';
import type { CallBinding as DecCallBinding, FlowFunction, Value } from '../decision/model';
import type { ExecutionBinding as ExecBinding } from '../execution/model';
import { sideNode, toFlowLoc, decInspect } from './anchors';
import type {
    ChangeObservationsModel,
    FlowLocation,
    FlowSide,
    ObservationArtifactItem,
    ObservationCallItem,
    ObservationPropertyItem,
    ObservationSignatureItem,
    ReviewViewsData,
} from './model';
import { CONFIG_MANIFEST, configurationPath } from './metadata';
import { foldedFiles } from './small-edit';

export const BOUNDARY_RE =
    /(?:\bpostMessage\b|\bautorun\b|\breaction\b|\baddEventListener\b|\bnew\s+(?:Shared)?Worker\b)/;
export const isConfigPath = (path: string) => CONFIG_MANIFEST.test(path) || configurationPath(path);
const MAX_PICKER_GROUP = 40;
export const sideEntryRequired = (data: ReviewViewsData, side: FlowSide) => {
    const snap = data.execution?.[side];
    return !snap || snap.contexts.length === 0;
};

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

export function bindFlowArrow(
    fn: FlowFunction | undefined,
    call: DecCallBinding | undefined,
    execBindings: ExecBinding[],
) {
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

function collectSideObservations(
    data: ReviewViewsData,
    callsAndOps: ObservationCallItem[],
    staticObservations: ObservationPropertyItem[],
) {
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
}

function projectCollaboratorSignatures(
    data: ReviewViewsData,
    routeNodeIds: ReadonlySet<string>,
): ObservationSignatureItem[] {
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
    return collaboratorSignatures;
}

function projectNonCodeArtifacts(data: ReviewViewsData): ObservationArtifactItem[] {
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
    return nonCodeArtifacts;
}

export function projectObservations(data: ReviewViewsData, routeNodeIds: ReadonlySet<string>): ChangeObservationsModel {
    const callsAndOps: ObservationCallItem[] = [];
    const staticObservations: ObservationPropertyItem[] = [];
    collectSideObservations(data, callsAndOps, staticObservations);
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
    const collaboratorSignatures = projectCollaboratorSignatures(data, routeNodeIds);
    const nonCodeArtifacts = projectNonCodeArtifacts(data);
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
