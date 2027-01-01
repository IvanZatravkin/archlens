// @feature checked-change-reports

import type { ConnectorResult, RevisionCheck, TraceSpansFacts, TraceTrackId } from '../connectors/model';
import { asMeasuredList, type FlowSide, type ReviewViewsData } from '../review/model';
import {
    checkReport,
    type CheckState,
    sourcePathOf,
    suiteKeyOf,
    usesExplicitSuites,
    type OutcomeEntry,
    type PairedOutcomeEntry,
} from './check';
import { normalizePortId, selectArrowBundles, worstProof } from './contract-proof';
import type { ReportCheckOptions } from './engine-anchor';
import { resolveCrates } from './crates';
import { resolveFrame } from './frame';
import { changedLines, lineLimit, reportFacts, type ReportFacts } from './facts';
import {
    NOT_ANALYSED,
    syntacticLanguageOf,
    type ArrowProofModel,
    type CodeRow,
    type CodeSnippet,
    type ExploreItem,
    type OutcomeChangeKind,
    type OutcomeSideState,
    type OutcomeSource,
    type PortFeedback,
    type PortBundleSummary,
    type ReportDocument,
    type ReportElement,
    type ReportElementSpec,
    type ReportModel,
    type ReportOutcomeCell,
    type ReportOutcomeMissingInput,
    type ReportOutcomeRow,
    type ReportOutcomes,
    type ReportOutcomesSpec,
    type ReportPanel,
    type ReportResult,
    type ReportTimingBar,
    type ReportTimingInstant,
    type ReportTimingSide,
    type ReportTimings,
    type ReportTimingsSpec,
    type ReportTimingTrack,
    type ReportTimingTrackSpec,
    type ResolvedAnchor,
    type StrictArrowCounts,
    type SyntacticLanguage,
    type TimingUnit,
} from './model';

/** The page writes `not checked` beside each unchecked detail, so the detail does not say it again. */
function withoutRepeatedLabel(proof: ArrowProofModel): ArrowProofModel {
    const unlabelled = <T extends { proof: string }>(part: T, key: keyof T & string): T =>
        part.proof === 'not-checked'
            ? { ...part, [key]: String(part[key]).replace(/(^|[:;] )not checked: /g, '$1') }
            : part;
    const { typeCheck, flowCheck, endpointCheck } = proof;
    return {
        ...unlabelled(proof, 'proofDetail'),
        ...(typeCheck ? { typeCheck: unlabelled(typeCheck, 'detail') } : {}),
        ...(flowCheck ? { flowCheck: unlabelled(flowCheck, 'detail') } : {}),
        ...(endpointCheck ? { endpointCheck: unlabelled(endpointCheck, 'detail') } : {}),
    };
}

const EXPLORE_MAX_PROCEDURE = 60;
/** The phrase with its surrounding separators and optional brackets, in any case. */
const NOT_ANALYSED_TEXT = new RegExp(`[\\s,;·—-]*\\(?${NOT_ANALYSED}\\)?[\\s,;.·—-]*`, 'gi');
const EXPLORE_AROUND = 12;
const CALLER_AROUND = 4;
const MAX_CALLERS = 15;
/**
 * A gpu wire runs backwards when its consumer sits earlier in the lane order, or in its producer's lane above it,
 * so it cannot be drawn in call order and becomes a ↺ tag on its consumer port instead.
 */
function runsBackward(
    from: ReportElementSpec | undefined,
    to: ReportElementSpec | undefined,
    laneIndex: ReadonlyMap<string, number>,
): boolean {
    if (!from?.lane || !to?.lane) return false;
    const fromLane = laneIndex.get(from.lane);
    const toLane = laneIndex.get(to.lane);
    if (fromLane === undefined || toLane === undefined) return false;
    if (fromLane !== toLane) return toLane < fromLane;
    return from.row !== undefined && to.row !== undefined && to.row < from.row;
}

function countStrictArrows(state: CheckState): StrictArrowCounts {
    let verified = 0;
    const syntactic: Partial<Record<SyntacticLanguage, number>> = {};
    for (const picture of state.pictures.values()) {
        for (const { proof } of picture.arrowProofs.values()) {
            if (proof === 'verified-ts' || proof === 'verified-message' || proof === 'ir-wgsl') {
                verified++;
            } else {
                const lang = syntacticLanguageOf(proof);
                if (lang !== undefined) syntactic[lang] = (syntactic[lang] ?? 0) + 1;
            }
        }
    }
    return { verified, syntactic };
}

// @topic report-claim-checking
/** Checks a report against a review bundle and, when nothing fails (or `previewOnFault` previews faults), resolves it into the presenters' model. */
export function resolveReport(
    input: ReportDocument,
    data: ReviewViewsData,
    options?: ReportCheckOptions,
): ReportResult {
    const f = reportFacts(data);
    const state = checkReport(input, f, options);
    const failFindings = state.findings.filter((x) => x.level === 'fail');
    const ok =
        !state.findings.some((finding) => finding.level === 'fail') &&
        (!options?.strict || !state.findings.some((finding) => finding.level === 'unknown'));
    const counts = options?.strict ? { strictArrowCounts: countStrictArrows(state) } : {};
    const onlyFaultFailures =
        failFindings.length > 0 &&
        failFindings.every((finding) => state.faultFindings.has(finding)) &&
        (!options?.strict || !state.findings.some((finding) => finding.level === 'unknown'));
    if (!ok && !(options?.previewOnFault === true && onlyFaultFailures)) {
        return { findings: state.findings, ok, ...counts };
    }

    const doc = state.doc;
    const used: Record<FlowSide, Set<string>> = { base: new Set(), head: new Set() };
    const snippet = (
        side: FlowSide,
        file: string,
        line: number,
        endLine: number,
        focus?: [number, number],
        quote?: string,
    ) => {
        used[side].add(file);
        const s = codeSnippet(f, side, file, line, endLine, focus, quote);
        for (const r of s.rows) if (r.side !== side) used[r.side].add(f.byHead.get(file)?.previousPath ?? file);
        return s;
    };
    const explore = (rs: ResolvedAnchor[]) => exploreItems(f, rs, snippet);
    const uniqueAnchors = (lists: readonly (readonly ResolvedAnchor[])[]): ResolvedAnchor[] => {
        const out: ResolvedAnchor[] = [];
        const seen = new Set<string>();
        for (const list of lists) {
            for (const anc of list) {
                const key = `${anc.side}\0${anc.file}\0${anc.line}\0${anc.endLine}\0${anc.quote ?? ''}`;
                if (seen.has(key)) continue;
                seen.add(key);
                out.push(anc);
            }
        }
        return out;
    };
    const panels: ReportPanel[] = [];
    const laneLabel = new Map((doc.lanes ?? []).map((l) => [l.id, l.label ?? l.id]));
    const laneIndex = new Map((doc.lanes ?? []).map((l, i) => [l.id, i]));

    const lanes = (doc.lanes ?? []).map((l) => {
        const r = state.lanes.get(l.id);
        const panelId = r ? `lane-${l.id}` : undefined;
        if (r)
            panels.push({
                id: panelId!,
                kind: 'lane',
                title: l.label ?? l.id,
                ...(l.caption ? { authored: l.caption } : {}),
                ...(l.context ? { context: l.context } : {}),
                code: [snippet(r.side, r.file, r.line, r.endLine, undefined, r.quote)],
                explore: explore([r]),
            });
        // The page writes NOT_ANALYSED under a lane without a context; an authored copy would show it twice.
        const caption = l.context ? l.caption : l.caption?.replace(NOT_ANALYSED_TEXT, ' ').trim();
        return {
            id: l.id,
            label: l.label ?? l.id,
            ...(caption ? { caption } : {}),
            ...(l.context ? { context: l.context } : {}),
            ...(panelId ? { panelId } : {}),
        };
    });

    const types = state.types;
    for (const typeModel of types) {
        const spec = doc.types?.[typeModel.id];
        const tAnchors = spec ? (state.contractAnchors.get(spec) ?? []) : [];
        panels.push({
            id: typeModel.panelId,
            kind: 'type',
            title: typeModel.label,
            ...(typeModel.caption ? { authored: typeModel.caption } : {}),
            typeDef: typeModel,
            code: tAnchors.map((r) => snippet(r.side, r.file, r.line, r.endLine, undefined, r.quote)),
            explore: explore(tAnchors),
        });
    }

    const pictures = (doc.pictures ?? []).map((pic) => {
        const picInfo = state.pictures.get(pic);
        const boxSpecById = new Map((pic.boxes ?? []).map((b) => [b.id, b]));
        const arrowSpecById = new Map((pic.arrows ?? []).map((a) => [a.id, a]));
        const boxSpecOf = (id: string | undefined) => (id === undefined ? undefined : boxSpecById.get(id));
        const boxTitleOf = (b: ReportElementSpec) => b.title ?? b.id;
        const portSpecOf = (boxId: string | undefined, direction: 'input' | 'output', portId: string | undefined) => {
            const box = boxSpecOf(boxId);
            const specs = direction === 'input' ? box?.inputs : box?.outputs;
            return portId === undefined ? undefined : specs?.find((s) => normalizePortId(s) === portId);
        };
        const isBackward = (arrow: ReportElementSpec): boolean | undefined => {
            const target = boxSpecOf(arrow.to);
            if (!target || !state.boxPorts.get(target)?.inputs.some((p) => p.id === arrow.toPort)) return undefined;
            if (arrow.backward !== undefined) return arrow.backward;
            const automatic = arrow.kind === 'gpu' && runsBackward(boxSpecOf(arrow.from), target, laneIndex);
            return automatic ? true : undefined;
        };
        const feedback = new Map<string, PortFeedback[]>();
        for (const arrow of pic.arrows ?? []) {
            if (arrow.to === undefined || arrow.toPort === undefined || isBackward(arrow) !== true) continue;
            const source = boxSpecOf(arrow.from);
            const sourceTitle = source ? boxTitleOf(source) : (arrow.from ?? '');
            const authored = arrow.label === undefined ? undefined : [arrow.label].flat().join(' ');
            const label = `↺ ${sourceTitle}${authored ? `, ${authored}` : ''}`;
            const proof = picInfo?.arrowProofs.get(arrow)?.proof ?? 'authored';
            const key = `${arrow.to}\0${arrow.toPort}`;
            const entries = feedback.get(key) ?? [];
            entries.push({ arrowId: arrow.id, label, proof });
            feedback.set(key, entries);
        }
        const element = (
            kind: 'box' | 'arrow',
            el: ReportElementSpec,
            boxesById?: ReadonlyMap<string, ReportElement>,
        ): ReportElement => {
            const { anchors, message } = state.elements.get(el) ?? { anchors: [] };
            const panelId = `${pic.id}-${el.id}`;
            const title =
                kind === 'box'
                    ? (el.title ?? el.id)
                    : el.label
                      ? [el.label].flat().join(' ')
                      : `${el.kind}: ${el.from} → ${el.to}`;
            const statePorts = kind === 'box' ? state.boxPorts.get(el) : undefined;
            const ports = statePorts && {
                inputs: statePorts.inputs.map((port) => {
                    const fb = feedback.get(`${el.id}\0${port.id}`);
                    return fb ? { ...port, feedback: fb } : port;
                }),
                outputs: statePorts.outputs,
            };
            if (ports) {
                const portSpecsByDir = {
                    input: new Map((el.inputs ?? []).map((s) => [normalizePortId(s), s])),
                    output: new Map((el.outputs ?? []).map((s) => [normalizePortId(s), s])),
                };
                for (const portModel of [...ports.inputs, ...ports.outputs]) {
                    const portSpec = portSpecsByDir[portModel.direction].get(portModel.id);
                    const pAnchors = portSpec ? (state.contractAnchors.get(portSpec) ?? []) : [];
                    const feedbackEntries = portModel.feedback ?? [];
                    const feedbackItems = feedbackEntries.map((entry) => {
                        const fbProof = picInfo?.arrowProofs.get(arrowSpecById.get(entry.arrowId)!);
                        return {
                            ...entry,
                            panelId: `${pic.id}-${entry.arrowId}`,
                            ...(fbProof?.typeCheck ? { typeCheck: fbProof.typeCheck } : {}),
                            ...(fbProof?.flowCheck ? { flowCheck: fbProof.flowCheck } : {}),
                        };
                    });
                    const portCodeAnchors = uniqueAnchors([
                        pAnchors,
                        ...feedbackEntries.map(
                            (entry) => state.elements.get(arrowSpecById.get(entry.arrowId)!)?.anchors ?? [],
                        ),
                    ]);
                    panels.push({
                        id: portModel.panelId,
                        kind: 'port',
                        title: `${title} · ${portModel.direction === 'input' ? 'in' : 'out'} ${portModel.name}`,
                        ...(portSpec?.caption ? { authored: portSpec.caption } : {}),
                        port: portModel,
                        ...(feedbackItems.length ? { feedbackItems } : {}),
                        code: portCodeAnchors.map((r) =>
                            snippet(r.side, r.file, r.line, r.endLine, undefined, r.quote),
                        ),
                        explore: explore(portCodeAnchors),
                    });
                }
            }
            const fromBox = el.from === undefined ? undefined : boxesById?.get(el.from);
            const toBox = el.to === undefined ? undefined : boxesById?.get(el.to);
            const fromPort = fromBox?.outputs?.find((p) => p.id === el.fromPort);
            const toPort = toBox?.inputs?.find((p) => p.id === el.toPort);
            const channel = el.channel
                ? options?.channels?.find((candidate) => candidate.id === el.channel)
                : undefined;
            const fromEndpoint =
                fromBox && fromPort ? { boxId: fromBox.id, boxTitle: fromBox.title, port: fromPort } : undefined;
            const toEndpoint = toBox && toPort ? { boxId: toBox.id, boxTitle: toBox.title, port: toPort } : undefined;
            const stateProof = kind === 'arrow' ? picInfo?.arrowProofs.get(el) : undefined;
            const arrowProof = stateProof && {
                ...withoutRepeatedLabel(stateProof),
                ...(fromEndpoint ? { fromEndpoint } : {}),
                ...(toEndpoint ? { toEndpoint } : {}),
            };
            const portAnchors = [
                portSpecOf(el.from, 'output', el.fromPort),
                portSpecOf(el.to, 'input', el.toPort),
            ].flatMap((spec) => (spec ? (state.contractAnchors.get(spec) ?? []) : []));
            const codeAnchors = [...portAnchors, ...anchors];
            const backward = kind === 'arrow' ? isBackward(el) : undefined;
            panels.push({
                id: panelId,
                kind,
                title,
                ...(el.marker ? { marker: el.marker } : {}),
                ...(el.moved
                    ? { moved: { from: laneLabel.get(el.moved.from)!, to: laneLabel.get(el.moved.to)! } }
                    : {}),
                ...(el.panel ? { authored: el.panel } : {}),
                ...(message
                    ? {
                          message: {
                              id: message.alias,
                              from: message.from!,
                              to: message.to!,
                              movement: message.movement,
                          },
                      }
                    : {}),
                ...(arrowProof ? { arrowProof } : {}),
                code: codeAnchors.map((r) => snippet(r.side, r.file, r.line, r.endLine, undefined, r.quote)),
                explore: explore(codeAnchors),
            });
            return {
                id: el.id,
                kind,
                title,
                ...(el.sub ? { sub: el.sub } : {}),
                ...(el.lane ? { lane: el.lane } : {}),
                ...(el.row !== undefined ? { row: el.row } : {}),
                ...(ports?.inputs.length ? { inputs: ports.inputs } : {}),
                ...(ports?.outputs.length ? { outputs: ports.outputs } : {}),
                ...(el.zoom ? { zoom: el.zoom } : {}),
                ...(el.from ? { from: el.from, to: el.to! } : {}),
                ...(el.fromPort ? { fromPort: el.fromPort } : {}),
                ...(el.toPort ? { toPort: el.toPort } : {}),
                ...(el.group ? { group: el.group } : {}),
                ...(el.channel ? { channel: el.channel } : {}),
                ...(channel?.label !== undefined ? { channelLabel: channel.label } : {}),
                ...(backward !== undefined ? { backward } : {}),
                ...(el.convert ? { convert: el.convert } : {}),
                ...(el.kind ? { arrowKind: el.kind } : {}),
                ...(arrowProof ? { arrowProof } : {}),
                ...(el.marker ? { marker: el.marker } : {}),
                refs: refs(anchors.filter((r) => r.side === pic.side)),
                panelId,
            };
        };
        const boxElements = (pic.boxes ?? []).map((b) => element('box', b));
        const boxElementsById = new Map(boxElements.map((b) => [b.id, b]));
        const arrowElements = (pic.arrows ?? []).map((a) => element('arrow', a, boxElementsById));
        const bundles: PortBundleSummary[] = [];
        for (const selection of selectArrowBundles(pic, arrowElements, boxElements)) {
            const members = arrowElements.filter((a) => selection.arrowIds.includes(a.id));
            const fromBox = boxElementsById.get(selection.from);
            const toBox = boxElementsById.get(selection.to);
            const proof = worstProof(members.map((a) => a.arrowProof?.proof ?? 'authored'));
            const panelId = `${pic.id}-bundle-${selection.key}`;
            bundles.push({
                id: selection.key,
                from: selection.from,
                to: selection.to,
                arrowIds: selection.arrowIds,
                portNames: selection.portNames,
                label: selection.label,
                proof,
                panelId,
            });
            const bundleAnchors = uniqueAnchors(
                members.map((a) => {
                    const spec = arrowSpecById.get(a.id);
                    return (spec ? state.elements.get(spec)?.anchors : undefined) ?? [];
                }),
            );
            panels.push({
                id: panelId,
                kind: 'bundle',
                title: `${fromBox?.title ?? selection.from} → ${toBox?.title ?? selection.to} (${members.length} wires)`,
                arrowProof: {
                    proof,
                    proofDetail: `${members.length} bundled wires (worst proof: ${proof})`,
                },
                bundle: {
                    fromTitle: fromBox?.title ?? selection.from,
                    toTitle: toBox?.title ?? selection.to,
                    items: members.map((a) => {
                        const fp = fromBox?.outputs?.find((p) => p.id === a.fromPort);
                        const tp = toBox?.inputs?.find((p) => p.id === a.toPort);
                        return {
                            arrowTitle: a.title,
                            ...(fp ? { fromPort: fp } : {}),
                            ...(tp ? { toPort: tp } : {}),
                            proof: a.arrowProof?.proof ?? 'authored',
                            proofDetail: a.arrowProof?.proofDetail ?? 'authored wire',
                            ...(a.arrowProof?.typeCheck ? { typeCheck: a.arrowProof.typeCheck } : {}),
                            ...(a.arrowProof?.flowCheck ? { flowCheck: a.arrowProof.flowCheck } : {}),
                        };
                    }),
                },
                code: bundleAnchors.map((r) => snippet(r.side, r.file, r.line, r.endLine, undefined, r.quote)),
                explore: explore(bundleAnchors),
            });
        }
        return {
            id: pic.id,
            side: pic.side,
            title: pic.title ?? pic.id,
            ...(pic.level ? { level: pic.level } : {}),
            ...(pic.overview ? { overview: pic.overview } : {}),
            ...(pic.bundle !== undefined ? { bundle: pic.bundle } : {}),
            ...(pic.empty ? { empty: pic.empty } : {}),
            ...(pic.laneEmpty ? { laneEmpty: pic.laneEmpty } : {}),
            elements: [...boxElements, ...arrowElements],
            ...(bundles.length ? { bundles } : {}),
            ...(picInfo?.omittedLinks.length ? { omittedLinks: picInfo.omittedLinks } : {}),
            ...(picInfo?.omittedNotes.length ? { omittedNotes: picInfo.omittedNotes } : {}),
        };
    });

    const timings = doc.timings ? resolveTimings(doc.timings, f, panels, snippet, explore) : undefined;
    const outcomes = doc.outcomes ? resolveOutcomes(doc.outcomes, data, state.outcomes) : undefined;
    const crates = doc.crates ? resolveCrates(doc.crates, data, snippet, panels) : undefined;
    const frame =
        doc.frame && state.frame ? resolveFrame(doc.frame, state.frame, f, panels, snippet, explore) : undefined;

    for (const c of f.changed) {
        if (c.status !== 'added') used.base.add(c.previousPath ?? c.file);
        if (c.status !== 'removed') used.head.add(c.file);
    }
    const sources = { base: {}, head: {} } as ReportModel['sources'];
    for (const side of ['base', 'head'] as const)
        for (const file of used[side]) {
            const text = data.review.sources[side][file];
            if (text !== undefined) sources[side][file] = text;
        }
    const byFile = new Map(f.changed.map((c) => [c.file, c]));
    const model: ReportModel & { strict?: boolean } = {
        title: doc.title ?? 'Change report',
        ...(doc.lead ? { lead: doc.lead } : {}),
        ...(doc.note ? { note: doc.note } : {}),
        baseRevision: f.data.review.base.revision || 'directory',
        headRevision: f.data.review.head.revision || 'directory',
        ...(doc.fingerprint !== undefined ? { fingerprint: doc.fingerprint } : {}),
        ...(doc.revision !== undefined ? { revision: doc.revision } : {}),
        terms: doc.terms ?? [],
        ...(types.length ? { types } : {}),
        lanes,
        pictures,
        ...(timings ? { timings } : {}),
        ...(outcomes ? { outcomes } : {}),
        ...(crates ? { crates } : {}),
        ...(frame ? { frame } : {}),
        panels,
        also: state.uncovered.map((file) => ({
            file,
            stat: byFile.get(file)!.stat,
            ...(doc.also?.[file] ? { caption: doc.also[file] } : {}),
        })),
        changedFiles: f.changed,
        sources,
        ...(!ok ? { previewFaults: true } : {}),
        ...(options?.strict ? { strict: true } : {}),
    };
    return { findings: state.findings, ok, model, ...counts };
}

const UNIT_US: Record<TimingUnit, number> = { us: 1, ms: 1_000, s: 1_000_000 };
const UNIT_LABEL: Record<TimingUnit, string> = { us: 'µs', ms: 'ms', s: 's' };

function trackKey(pid: TraceTrackId, tid: TraceTrackId): string {
    return `${typeof pid}:${String(pid)}\0${typeof tid}:${String(tid)}`;
}

function revisionDetailOf(rev: RevisionCheck | undefined, missingLabel = 'no trace-spans input'): string {
    if (!rev) return missingLabel;
    if (rev.status === 'matched') return rev.actualRevision?.slice(0, 9) ?? 'matched';
    if (rev.status === 'mismatch') {
        return `${rev.actualRevision ?? 'unknown'} does not match capture ${rev.expectedSide ?? 'head'} ${rev.expectedRevision?.slice(0, 9) ?? 'unknown'}`;
    }
    if (rev.status === 'unchecked') return `${rev.actualRevision ?? 'input'} (capture revision unavailable)`;
    return `no revision recorded (expected ${rev.expectedRevision?.slice(0, 9) ?? 'unknown'})`;
}

function niceTicksUs(maxUs: number, unit: TimingUnit): number[] {
    const scale = UNIT_US[unit];
    const maxVal = maxUs / scale;
    if (maxVal <= 0) return [0, scale];
    const exp = Math.floor(Math.log10(maxVal));
    let chosenStep = Math.pow(10, exp);
    outer: for (let p = exp - 1; p <= exp + 1; p++) {
        const base = Math.pow(10, p);
        for (const mult of [1, 2, 5]) {
            const step = mult * base;
            if (Math.ceil(maxVal / step) <= 6) {
                chosenStep = step;
                break outer;
            }
        }
    }
    const count = Math.max(1, Math.ceil(maxVal / chosenStep));
    return Array.from({ length: count + 1 }, (_, i) => i * chosenStep * scale);
}

function matchesTrack(
    track: ReportTimingTrackSpec,
    facts: TraceSpansFacts,
): (item: { pid: TraceTrackId; tid: TraceTrackId }) => boolean {
    if (track.thread_name !== undefined) {
        const matched = new Set<string>();
        for (const th of facts.threads) {
            if (
                th.name === track.thread_name &&
                (track.pid === undefined || th.pid === track.pid) &&
                (track.tid === undefined || th.tid === track.tid)
            ) {
                matched.add(trackKey(th.pid, th.tid));
            }
        }
        return (item) => matched.has(trackKey(item.pid, item.tid));
    }
    return (item) => item.pid === track.pid && (track.tid === undefined || item.tid === track.tid);
}

function resolveTimings(
    spec: ReportTimingsSpec,
    f: ReportFacts,
    panels: ReportPanel[],
    snippet: (side: FlowSide, file: string, line: number, endLine: number, focus?: [number, number]) => CodeSnippet,
    explore: (rs: ResolvedAnchor[]) => ExploreItem[],
): ReportTimings {
    const unit: TimingUnit = spec.unit ?? 'us';
    const scale = UNIT_US[unit];

    const attachLocation = (side: FlowSide, file: string | undefined, line: number | undefined) => {
        if (!file) return { code: [] as CodeSnippet[], exploreItems: [] as ExploreItem[] };
        const norm = file.replace(/^\.\//, '');
        const lines = f.lines(side, file) ?? f.lines(side, norm);
        const resolvedFile = f.lines(side, file) ? file : f.lines(side, norm) ? norm : undefined;
        if (!lines || !resolvedFile) return { code: [] as CodeSnippet[], exploreItems: [] as ExploreItem[] };
        const ln = Math.min(lines.length, Math.max(1, line ?? 1));
        return {
            code: [snippet(side, resolvedFile, ln, ln)],
            exploreItems: explore([{ side, file: resolvedFile, line: ln, endLine: ln }]),
        };
    };

    const resolveSide = (side: FlowSide): ReportTimingSide => {
        const sideSpec = spec[side];
        const res: ConnectorResult<TraceSpansFacts> | undefined = f.data.spans?.[side];
        const facts = res?.facts ?? null;
        const label = sideSpec?.label ?? (side === 'base' ? 'Before' : 'After');
        const sourcePath = res?.checks.inputs[0]?.path ?? facts?.sourcePath ?? sideSpec?.source;
        const run = sideSpec?.run ?? facts?.command;
        const revisionStatus = res ? res.checks.revision.status : 'missing-input';
        const revisionDetail = revisionDetailOf(res?.checks.revision);
        const missingReason = !res
            ? 'no trace-spans input for this side'
            : !facts
              ? (res.statusLines.find((l) => l.startsWith('Missing input:')) ??
                res.checks.missingInputs[0]?.impact ??
                'trace-spans input unavailable')
              : undefined;
        const originTs = facts?.minTsUs ?? 0;
        let sideMaxResUs: number | undefined;
        const bumpRes = (r: number | undefined) => {
            if (r !== undefined) sideMaxResUs = sideMaxResUs === undefined ? r : Math.max(sideMaxResUs, r);
        };

        const tracks: ReportTimingTrack[] = spec.tracks.map((tr) => {
            const trackLabel = tr.label ?? tr.id;
            const trackPanelId = `timing-${side}-${tr.id}`;
            if (!facts) {
                panels.push({
                    id: trackPanelId,
                    kind: 'timing',
                    title: `${label} · ${trackLabel}`,
                    timing: {
                        side,
                        kind: 'track',
                        trackId: tr.id,
                        trackLabel,
                        status: 'not-measured',
                        unit,
                        ...(sourcePath ? { sourcePath } : {}),
                        ...(run ? { run } : {}),
                        revisionStatus,
                        revisionDetail,
                        missingReason,
                    },
                    code: [],
                    explore: [],
                });
                return {
                    id: tr.id,
                    label: trackLabel,
                    ...(tr.lane ? { lane: tr.lane } : {}),
                    missing: true,
                    bars: [],
                    instants: [],
                    panelId: trackPanelId,
                };
            }

            const match = matchesTrack(tr, facts);
            const rawSpans = facts.spans.filter(match).sort((a, b) => a.ts - b.ts || b.dur - a.dur);
            const rawInstants = facts.instants.filter(match).sort((a, b) => a.ts - b.ts);
            if (!rawSpans.length && !rawInstants.length) {
                const trackMissingReason = `no spans recorded for track "${trackLabel}"`;
                panels.push({
                    id: trackPanelId,
                    kind: 'timing',
                    title: `${label} · ${trackLabel}`,
                    timing: {
                        side,
                        kind: 'track',
                        trackId: tr.id,
                        trackLabel,
                        status: 'not-measured',
                        unit,
                        ...(sourcePath ? { sourcePath } : {}),
                        ...(run ? { run } : {}),
                        revisionStatus,
                        revisionDetail,
                        missingReason: trackMissingReason,
                    },
                    code: [],
                    explore: [],
                });
                return {
                    id: tr.id,
                    label: trackLabel,
                    ...(tr.lane ? { lane: tr.lane } : {}),
                    missing: true,
                    bars: [],
                    instants: [],
                    panelId: trackPanelId,
                };
            }

            const bars: ReportTimingBar[] = rawSpans.map((s, idx) => {
                bumpRes(s.resolutionUs);
                const panelId = `timing-${side}-${tr.id}-b${idx}`;
                const startUs = Math.max(0, s.ts - originTs);
                const loc = attachLocation(side, s.file, s.line);
                panels.push({
                    id: panelId,
                    kind: 'timing',
                    title: `${label} · ${trackLabel} — ${s.name}`,
                    timing: {
                        side,
                        kind: 'span',
                        trackId: tr.id,
                        trackLabel,
                        spanName: s.name,
                        status: s.unmeasured ? 'unmeasured' : 'measured',
                        startUs,
                        durUs: s.dur,
                        rawTsUs: s.ts,
                        unit,
                        ...(sourcePath ? { sourcePath } : {}),
                        ...(run ? { run } : {}),
                        revisionStatus,
                        revisionDetail,
                        ...(s.resolutionUs !== undefined ? { resolutionUs: s.resolutionUs } : {}),
                        ...(s.file ? { file: s.file } : {}),
                        ...(s.line !== undefined ? { line: s.line } : {}),
                    },
                    code: loc.code,
                    explore: loc.exploreItems,
                });
                return {
                    id: `${side}-${tr.id}-b${idx}`,
                    name: s.name,
                    ...(s.cat !== undefined ? { cat: s.cat } : {}),
                    startUs,
                    durUs: s.dur,
                    rawTsUs: s.ts,
                    unmeasured: Boolean(s.unmeasured),
                    ...(s.resolutionUs !== undefined ? { resolutionUs: s.resolutionUs } : {}),
                    ...(s.file !== undefined ? { file: s.file } : {}),
                    ...(s.line !== undefined ? { line: s.line } : {}),
                    panelId,
                };
            });

            const instants: ReportTimingInstant[] = rawInstants.map((inst, idx) => {
                bumpRes(inst.resolutionUs);
                const panelId = `timing-${side}-${tr.id}-i${idx}`;
                const atUs = Math.max(0, inst.ts - originTs);
                const loc = attachLocation(side, inst.file, inst.line);
                panels.push({
                    id: panelId,
                    kind: 'timing',
                    title: `${label} · ${trackLabel} — ${inst.name}`,
                    timing: {
                        side,
                        kind: 'instant',
                        trackId: tr.id,
                        trackLabel,
                        spanName: inst.name,
                        status: 'instant',
                        startUs: atUs,
                        rawTsUs: inst.ts,
                        unit,
                        ...(sourcePath ? { sourcePath } : {}),
                        ...(run ? { run } : {}),
                        revisionStatus,
                        revisionDetail,
                        ...(inst.resolutionUs !== undefined ? { resolutionUs: inst.resolutionUs } : {}),
                        ...(inst.file ? { file: inst.file } : {}),
                        ...(inst.line !== undefined ? { line: inst.line } : {}),
                    },
                    code: loc.code,
                    explore: loc.exploreItems,
                });
                return {
                    id: `${side}-${tr.id}-i${idx}`,
                    name: inst.name,
                    ...(inst.cat !== undefined ? { cat: inst.cat } : {}),
                    atUs,
                    rawTsUs: inst.ts,
                    scope: inst.scope,
                    ...(inst.resolutionUs !== undefined ? { resolutionUs: inst.resolutionUs } : {}),
                    ...(inst.file !== undefined ? { file: inst.file } : {}),
                    ...(inst.line !== undefined ? { line: inst.line } : {}),
                    panelId,
                };
            });

            return {
                id: tr.id,
                label: trackLabel,
                ...(tr.lane ? { lane: tr.lane } : {}),
                missing: false,
                bars,
                instants,
                panelId: trackPanelId,
            };
        });

        const sidePanelId = `timing-${side}`;
        panels.push({
            id: sidePanelId,
            kind: 'timing',
            title: `${label}${run ? ` · ${run}` : ''}`,
            timing: {
                side,
                kind: 'side',
                trackLabel: label,
                status: facts ? 'measured' : 'not-measured',
                unit,
                ...(sourcePath ? { sourcePath } : {}),
                ...(run ? { run } : {}),
                revisionStatus,
                revisionDetail,
                ...(sideMaxResUs !== undefined ? { resolutionUs: sideMaxResUs } : {}),
                ...(missingReason ? { missingReason } : {}),
            },
            code: [],
            explore: [],
        });

        return {
            side,
            label,
            ...(run ? { run } : {}),
            ...(sourcePath ? { sourcePath } : {}),
            revisionStatus,
            revisionDetail,
            ...(missingReason ? { missingReason } : {}),
            ...(sideMaxResUs !== undefined ? { resolutionUs: sideMaxResUs } : {}),
            panelId: sidePanelId,
            tracks,
        };
    };

    const base = resolveSide('base');
    const head = resolveSide('head');
    const allTracks = [...base.tracks, ...head.tracks];
    const measuredMaxUs = Math.max(
        0,
        ...allTracks.flatMap((t) => [...t.bars.map((b) => b.startUs + b.durUs), ...t.instants.map((i) => i.atUs)]),
    );
    const ticksUs = spec.ticks ? spec.ticks.map((v) => v * scale) : niceTicksUs(measuredMaxUs, unit);
    const axisMaxUs = Math.max(ticksUs[ticksUs.length - 1] ?? scale, measuredMaxUs);

    return {
        title: spec.title ?? 'Measured timings',
        ...(spec.caption ? { caption: spec.caption } : {}),
        axisLabel: spec.axisLabel ?? `Time (${UNIT_LABEL[unit]})`,
        unit,
        axisMaxUs,
        ticksUs,
        base,
        head,
    };
}

function missingReasonOf<F>(res: ConnectorResult<F> | undefined, kind: OutcomeSource): string {
    if (!res) return `no ${kind} input for this side`;
    if (res.facts) return `not listed in ${kind}`;
    return (
        res.statusLines.find((l) => l.startsWith('Missing input:')) ??
        res.checks.missingInputs[0]?.impact ??
        `${kind} input unavailable`
    );
}

const REV_SEVERITY = { mismatch: 3, missing: 2, unchecked: 1, matched: 0 } as const;

function missingOutcomeCellFromResults<F>(
    results: ConnectorResult<F>[],
    kind: OutcomeSource,
    checkFailures = true,
): ReportOutcomeCell {
    if (!results.length) {
        return {
            state: 'not-measured',
            revisionStatus: 'missing-input',
            revisionDetail: `no ${kind} input`,
            missingReason: `no ${kind} input for this side`,
        };
    }
    const paths = results.map(sourcePathOf).filter((p): p is string => Boolean(p));
    const worst = [...results].sort(
        (a, b) => REV_SEVERITY[b.checks.revision.status] - REV_SEVERITY[a.checks.revision.status],
    )[0]!;
    const failed = checkFailures ? results.filter((r) => !r.facts) : [];
    const missingReason = failed.length
        ? failed.map((r) => missingReasonOf(r, kind)).join('; ')
        : `not listed in ${kind}`;
    return {
        state: 'not-measured',
        ...(paths.length ? { sourcePath: [...new Set(paths)].join(', ') } : {}),
        revisionStatus: worst.checks.revision.status,
        revisionDetail: revisionDetailOf(worst.checks.revision, `no ${kind} input`),
        missingReason,
    };
}

function missingOutcomeCellForRow<F>(
    results: ConnectorResult<F>[],
    otherEntry: OutcomeEntry<F> | undefined,
    kind: OutcomeSource,
    attributed: Set<ConnectorResult<F>>,
    explicit: boolean,
): ReportOutcomeCell {
    const missingSuite = () => {
        const missing = `no input for suite ${otherEntry?.suiteKey}`;
        return {
            state: 'not-measured' as const,
            revisionStatus: 'missing-input' as const,
            revisionDetail: missing,
            missingReason: missing,
        };
    };
    if (!results.length) return missingOutcomeCellFromResults(results, kind);

    if (otherEntry?.suiteKey) {
        const matching = results.filter((r) => suiteKeyOf(r, explicit) === otherEntry.suiteKey);
        // A key shared by several sources on this side cannot say which one is missing, so none is attributed.
        if (matching.length === 1) {
            for (const r of matching) {
                if (!r.facts) attributed.add(r);
            }
            return missingOutcomeCellFromResults(matching, kind);
        }
        if (explicit) return missingSuite();
    }

    const loaded = results.filter((r) => Boolean(r.facts));
    if (loaded.length) return missingOutcomeCellFromResults(loaded, kind, false);

    const worst = [...results].sort(
        (a, b) => REV_SEVERITY[b.checks.revision.status] - REV_SEVERITY[a.checks.revision.status],
    )[0]!;
    return {
        state: 'not-measured',
        revisionStatus: worst.checks.revision.status,
        revisionDetail: revisionDetailOf(worst.checks.revision, `no ${kind} input`),
        missingReason: `no matching ${kind} input`,
    };
}

function outcomeCellFromEntry<F>(entry: OutcomeEntry<F>, kind: OutcomeSource): ReportOutcomeCell {
    const { item, res } = entry;
    const src = sourcePathOf(res);
    return {
        state: item.state,
        ...(item.detail ? { detail: item.detail } : {}),
        ...(src ? { sourcePath: src } : {}),
        revisionStatus: res.checks.revision.status,
        revisionDetail: revisionDetailOf(res.checks.revision, `no ${kind} input`),
        ...(item.state === 'not-measured' ? { missingReason: 'skipped' } : {}),
    };
}

function outcomeChangeOf(before: OutcomeSideState, after: OutcomeSideState): OutcomeChangeKind {
    if (before === 'not-measured' || after === 'not-measured') return 'not-measured';
    if (before === 'pass' && after === 'fail') return 'regressed';
    if (before === 'fail' && after === 'pass') return 'improved';
    return 'unchanged';
}

function resolveOutcomeSource<F>(
    kind: OutcomeSource,
    baseResults: ConnectorResult<F>[],
    headResults: ConnectorResult<F>[],
    pairs: PairedOutcomeEntry[],
): { rows: ReportOutcomeRow[]; missingInputs: ReportOutcomeMissingInput[] } {
    if (!pairs.length) {
        return {
            rows: [
                {
                    id: kind,
                    kind,
                    label: kind,
                    before: missingOutcomeCellFromResults(baseResults, kind),
                    after: missingOutcomeCellFromResults(headResults, kind),
                    change: 'not-measured',
                },
            ],
            missingInputs: [],
        };
    }

    const attributed = new Set<ConnectorResult<F>>();
    const explicit = usesExplicitSuites(baseResults, headResults);
    const rows = pairs.map((pair) => {
        const bEntry = pair.before as OutcomeEntry<F> | undefined;
        const hEntry = pair.after as OutcomeEntry<F> | undefined;
        const label = hEntry?.item.label ?? bEntry?.item.label ?? pair.id;
        const before = bEntry
            ? outcomeCellFromEntry(bEntry, kind)
            : missingOutcomeCellForRow(baseResults, hEntry, kind, attributed, explicit);
        const after = hEntry
            ? outcomeCellFromEntry(hEntry, kind)
            : missingOutcomeCellForRow(headResults, bEntry, kind, attributed, explicit);
        return {
            id: pair.id,
            kind,
            label,
            before,
            after,
            change: outcomeChangeOf(before.state, after.state),
        };
    });

    const missingInputs: ReportOutcomeMissingInput[] = [];
    for (const [side, results] of [
        ['base', baseResults],
        ['head', headResults],
    ] as const) {
        for (const r of results) {
            if (r.facts || attributed.has(r)) continue;
            const src = sourcePathOf(r);
            const revDetail = revisionDetailOf(r.checks.revision);
            missingInputs.push({
                side,
                kind,
                ...(src ? { sourcePath: src } : {}),
                revisionStatus: r.checks.revision.status,
                ...(revDetail ? { revisionDetail: revDetail } : {}),
                reason: missingReasonOf(r, kind),
            });
        }
    }

    return { rows, missingInputs };
}

function resolveOutcomes(
    spec: ReportOutcomesSpec,
    data: ReviewViewsData,
    paired: Map<OutcomeSource, PairedOutcomeEntry[]>,
): ReportOutcomes {
    const rows: ReportOutcomeRow[] = [];
    const missingInputs: ReportOutcomeMissingInput[] = [];
    for (const src of spec.sources) {
        const resolved =
            src === 'test-results'
                ? resolveOutcomeSource(
                      'test-results',
                      asMeasuredList(data.testResults?.base),
                      asMeasuredList(data.testResults?.head),
                      paired.get('test-results') ?? [],
                  )
                : resolveOutcomeSource(
                      'gates',
                      asMeasuredList(data.gates?.base),
                      asMeasuredList(data.gates?.head),
                      paired.get('gates') ?? [],
                  );
        rows.push(...resolved.rows);
        missingInputs.push(...resolved.missingInputs);
    }
    return {
        title: spec.title ?? 'Outcome check',
        ...(spec.caption ? { caption: spec.caption } : {}),
        rows,
        ...(missingInputs.length ? { missingInputs } : {}),
    };
}

/** `basename:lines` per anchored file, for an element's footer. */
function refs(rs: ResolvedAnchor[]): string[] {
    const by = new Map<string, string[]>();
    for (const r of rs) {
        const list = by.get(r.file) ?? [];
        by.set(r.file, list);
        list.push(r.line === r.endLine ? `${r.line}` : `${r.line}-${r.endLine}`);
    }
    return [...by].map(([file, ls]) => `${file.split('/').pop()}:${ls.join(',')}`);
}

/**
 * Rows for lines `line..endLine` of one side. At head, base lines deleted at a point inside the range are
 * shown where they were removed; at base, deleted lines are marked in place.
 */
function codeSnippet(
    f: ReportFacts,
    side: FlowSide,
    file: string,
    line: number,
    endLine: number,
    focus?: [number, number],
    quote?: string,
): CodeSnippet {
    const changed = changedLines(f, side, file);
    const has = (n: number) => changed === 'all' || (changed !== 'unknown' && changed.has(n));
    const isFocus = (n: number) => !!focus && n >= focus[0] && n <= focus[1];
    const rows: CodeRow[] = [];
    const c = side === 'head' ? f.byHead.get(file) : f.byBase.get(file);
    for (let n = line; n <= endLine; n++) {
        if (side === 'head')
            for (const h of c?.hunks ?? [])
                if (h.deleted.length && (h.new[1] === 0 ? h.new[0] + 1 : h.new[0]) === n)
                    for (const o of h.deleted) rows.push({ kind: 'del', side: 'base', line: o });
        rows.push({
            kind: has(n) ? (side === 'head' ? 'add' : 'del') : 'ctx',
            side,
            line: n,
            ...(isFocus(n) ? { focus: true } : {}),
        });
    }
    const limit = changed === 'unknown' ? lineLimit(c) : undefined;
    return {
        side,
        file,
        line,
        endLine,
        rows,
        ...(quote !== undefined ? { quote } : {}),
        ...(c ? { diffFile: c.file } : {}),
        ...(limit ? { limit } : {}),
    };
}

/** The enclosing procedure of each anchor and its callers, as recorded by execution reachability. */
function exploreItems(
    f: ReportFacts,
    rs: ResolvedAnchor[],
    snippet: (
        side: FlowSide,
        file: string,
        line: number,
        endLine: number,
        focus?: [number, number],
        quote?: string,
    ) => CodeSnippet,
): ExploreItem[] {
    const seen = new Set<string>();
    const out: ExploreItem[] = [];
    for (const r of rs) {
        const p = f.side[r.side].procedures
            .filter((x) => x.file === r.file && x.location.line <= r.line && x.location.endLine >= r.endLine)
            .sort(
                (a, b) =>
                    Number(a.kind === 'module') - Number(b.kind === 'module') ||
                    a.location.endLine - a.location.line - (b.location.endLine - b.location.line),
            )[0];
        const key = `${r.side}:${p?.id ?? `${r.file}:${r.line}`}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const n = f.lines(r.side, r.file)!.length;
        const whole = p && p.kind !== 'module' && p.location.endLine - p.location.line <= EXPLORE_MAX_PROCEDURE;
        const [a, b] = whole
            ? [p.location.line, p.location.endLine]
            : [Math.max(1, r.line - EXPLORE_AROUND), Math.min(n, r.endLine + EXPLORE_AROUND)];
        const callers = (p && f.side[r.side].callers.get(p.id)) || [];
        out.push({
            side: r.side,
            ...(p && p.kind !== 'module' ? { procedureId: p.id, procedureName: p.name } : {}),
            snippet: snippet(r.side, r.file, a, b, [r.line, r.endLine], r.quote),
            callersTotal: callers.length,
            callers: callers.slice(0, MAX_CALLERS).map((c) => {
                const m = f.lines(r.side, c.file)?.length ?? c.line;
                return {
                    from: c.from,
                    via: c.via,
                    contexts: c.contexts,
                    snippet: snippet(
                        r.side,
                        c.file,
                        Math.max(1, c.line - CALLER_AROUND),
                        Math.min(m, c.line + CALLER_AROUND),
                        [c.line, c.line],
                    ),
                };
            }),
        });
    }
    return out;
}
