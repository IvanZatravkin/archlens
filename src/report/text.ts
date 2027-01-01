// @feature checked-change-reports

import { formatScenarioSummary } from './frame';
import { lineLimit as changedFileLineLimit } from './facts';
import {
    PROOF_DISPLAY,
    besideLabel,
    SYNTACTIC_LANGUAGES,
    SYNTACTIC_LANGUAGE_LABELS,
    feedbackLabel,
    syntacticProofFor,
    type ArrowProofModel,
    type CodeSnippet,
    type FrameAccessModel,
    type FrameGpuRun,
    type FrameResourceVersionNode,
    type FrameStepMeasurement,
    type FrameStepModel,
    type PortModel,
    type PortProofLevel,
    type ReportElement,
    type ReportFinding,
    type ReportModel,
    type ReportOutcomeCell,
    type ReportTypeModel,
    type ResolvedPortTypeDef,
    type StrictArrowCounts,
} from './model';
import { renderFooterText, summarizeReportProofs } from './report-footer';
import { formatDuration } from './time-picture';

const lines = (xs: number[]) => (xs.length ? xs.join(',') : '-');
const inline = (s: string) => s.replace(/\s+/g, ' ').trim();
const formatPortType = (s: string) => (s.includes('\n') || s.includes('\r') ? JSON.stringify(s) : s);
const tsvCell = (s: string) => s.replace(/[\t\r\n]+/g, ' ').trim();
const tag = (k: keyof typeof PROOF_DISPLAY) => `[${PROOF_DISPLAY[k].shortTag}]`;
const refTypeKey = (d: ResolvedPortTypeDef) => `${d.name}\0${d.kind}\0${d.source ?? ''}\0${inline(d.definition)}`;
const refTypeHead = (d: ResolvedPortTypeDef) => `${d.name} (${d.kind}${d.source ? `, ${d.source}` : ''})`;
const quoteKey = (s: CodeSnippet) => `${s.side}\0${s.file}\0${s.line}\0${s.endLine}\0${s.quote ?? ''}`;

function formatOutcomeTextCell(cell: ReportOutcomeCell): string {
    if (cell.state === 'pass') return `✓ pass${cell.detail ? ` (${cell.detail})` : ''}`;
    if (cell.state === 'fail') return `✕ fail${cell.detail ? ` (${cell.detail})` : ''}`;
    const note = cell.missingReason ?? cell.detail;
    return `! not measured${note ? ` (${note})` : ''}`;
}

function formatOutcomeTextSource(cell: ReportOutcomeCell): string {
    const rev = `${cell.revisionStatus}${cell.revisionStatus !== 'matched' ? ' !' : ''}`;
    return `${cell.sourcePath ?? 'none'} (${rev})`;
}

// @topic report-claim-checking
/** One line per finding, then a verdict line. */
export function renderFindingsText(findings: ReportFinding[]): string {
    const fails = findings.filter((f) => f.level === 'fail').length;
    const warns = findings.filter((f) => f.level === 'warn').length;
    const unknowns = findings.filter((f) => f.level === 'unknown');
    const ordinary = findings.filter((f) => f.level !== 'unknown');
    const checks = findings.filter((f) => f.level === 'pass' || f.level === 'fail').length;
    return [
        ...ordinary.map((f) => `${f.level.toUpperCase().padEnd(4)} ${f.what}: ${f.message}`),
        ...(unknowns.length ? ['', 'UNKNOWN', ...unknowns.map((f) => `UNKNOWN ${f.what}: ${f.message}`)] : []),
        '',
        fails || unknowns.length
            ? `FAIL: ${fails} failing, ${warns} warnings${unknowns.length ? `, ${unknowns.length} unknown` : ''}`
            : `PASS: ${checks} checks, ${warns} warnings`,
    ].join('\n');
}

// @topic report-claim-checking
/** The verified and per-language syntactic arrow counts, one per line, for `check --strict` console output. */
export function formatStrictArrowSummary(counts: StrictArrowCounts): string {
    const out = [`Arrows: ${counts.verified} verified`];
    for (const lang of SYNTACTIC_LANGUAGES) {
        const count = counts.syntactic[lang] ?? 0;
        out.push(`${count} syntactic (${SYNTACTIC_LANGUAGE_LABELS[lang]})`);
    }
    return out.join('\n');
}

function formatSnippetBase(s: CodeSnippet, single: boolean): string {
    const add = s.rows.filter((r) => r.kind === 'add').map((r) => r.line);
    const del = s.rows.filter((r) => r.kind === 'del').map((r) => r.line);
    const at = `${s.file}:${s.line}-${s.endLine}@${s.side}`;
    const detail = s.limit ? ` (${s.limit})` : single ? '' : ` +[${lines(add)}] -[${lines(del)}]`;
    return `${at}${detail}`;
}

function formatAlsoChangedLine(a: ReportModel['also'][number], limit?: string): string {
    return `  ${a.file} ${a.stat}${limit ? ` — line limit: ${limit}` : ''}${a.caption ? `  authored: ${a.caption}` : ''}`;
}

function formatAlsoChangedHeader(count: number): string {
    return `also changed (${count} changed ${count === 1 ? 'file' : 'files'} without an anchored element):`;
}

function formatFrameMeasurement(m: FrameStepMeasurement): string {
    const rec = m.recordedOps !== undefined ? `${m.recordedOps} records` : 'unmeasured records';
    const enc =
        m.encodedPasses !== undefined
            ? `${m.encodedPasses} GPU ${m.encodedPasses === 1 ? 'pass' : 'passes'}`
            : 'unmeasured GPU passes';
    const countProof = m.recordedOps !== undefined && m.encodedPasses !== undefined ? 'measured' : 'unmeasured';
    const ts = m.durationUs !== undefined ? `${m.durationUs}us [measured]` : 'unmeasured';
    const rev = `revision=${m.revisionStatus}${m.revisionStatus !== 'matched' ? ' !' : ''}${m.revisionDetail ? ` (${inline(m.revisionDetail)})` : ''}`;
    const executed = m.executed === undefined ? '' : ` executed=${m.executed ? 'yes' : 'no'}`;
    const ops = [m.loadOp && `loadOp=${m.loadOp}`, m.storeOp && `storeOp=${m.storeOp}`].filter(Boolean).join(' ');
    return `    ${m.scenarioLabel} (${m.scope}): ${rec} → ${enc} [${countProof}] timestamps=${ts} source=${m.sourcePath ?? 'none'} ${rev}${executed}${ops ? ` ${ops}` : ''}`;
}

function formatFrameGpuRun(run: FrameGpuRun): string {
    const rev = `${run.revisionStatus}${run.revisionStatus !== 'matched' ? ' !' : ''}${run.revisionDetail ? ` (${inline(run.revisionDetail)})` : ''}`;
    const measured = `passCounts=${run.measured.passCounts ? 'yes' : 'no'}, timestamps=${run.measured.timestamps ? 'yes' : 'no'}, resourceAccesses=${run.measured.resourceAccesses ? 'yes' : 'no'}`;
    return `  gpu-frame: source=${run.sourcePath ?? 'none'} backend=${run.backend} scope=${run.scope} revision=${rev} scenario=${formatScenarioSummary(run.scenario)} measured=[${measured}]${run.missingReason ? ` (${inline(run.missingReason)})` : ''}${run.command ? ` command=${inline(run.command)}` : ''}`;
}

type ReportPanelModel = ReportModel['panels'][number];
type ReportFeedbackItem = NonNullable<ReportPanelModel['feedbackItems']>[number];

function formatFeedbackItem(item: ReportFeedbackItem): string {
    const checks = [
        item.typeCheck &&
            `type ${tag(item.typeCheck.proof)}: ${inline(besideLabel(item.typeCheck.proof, item.typeCheck.detail))}`,
        item.flowCheck &&
            `flow ${tag(item.flowCheck.proof)}: ${inline(besideLabel(item.flowCheck.proof, item.flowCheck.detail))}`,
    ]
        .filter(Boolean)
        .join('; ');
    return `      feedback ${tag(item.proof)}: ${inline(item.label)}${checks ? ` (${checks})` : ''}`;
}

function formatFrameResource(resource: FrameResourceVersionNode, panel: ReportPanelModel | undefined): string {
    const proof = panel?.frame?.proof ?? 'authored';
    const detail = panel?.frame?.proofDetail ?? 'authored resource declaration';
    const meta = [
        panel?.frame?.format && `format=${panel.frame.format}`,
        panel?.frame?.size && `size=${panel.frame.size}`,
        resource.seeded ? 'seeded' : undefined,
    ]
        .filter(Boolean)
        .join(' ');
    return `    version ${resource.id} "${resource.title}" resource=${resource.resource} version=${resource.version}${resource.sub ? ` (${resource.sub})` : ''}${meta ? ` ${meta}` : ''} ${tag(proof)} (${inline(detail)})${resource.hazard ? ' HAZARD' : ''}`;
}

function formatFrameStep(
    step: FrameStepModel,
    panel: ReportPanelModel | undefined,
    single: boolean,
    codeList: string[],
): string {
    const loc = codeList.length ? ` at ${codeList.join('; ')}` : '';
    const marker = single ? '' : ` [${panel?.marker ?? 'unmarked'}]`;
    const proof = panel?.frame?.proof
        ? ` [${PROOF_DISPLAY[panel.frame.proof].shortTag}]${panel.frame.proofDetail ? ` (${inline(panel.frame.proofDetail)})` : ''}`
        : '';
    return `  pass ${step.order + 1}. ${step.id} "${step.title}" [${step.kind}]${marker}${proof}${step.hazard ? ' HAZARD' : ''}${loc}`;
}

function formatFrameAccess(access: FrameAccessModel, codeList: string[]): string[] {
    const loc = codeList.length ? ` at ${codeList.join('; ')}` : '';
    const ops = [
        access.loadOp ? `loadOp=${access.loadOp}` : '',
        access.storeOp ? `storeOp=${access.storeOp}` : '',
        access.slot ? `slot=${access.slot}` : '',
    ]
        .filter(Boolean)
        .join(' ');
    const title =
        access.resourceTitle && access.resourceTitle !== access.resource ? ` resource="${access.resourceTitle}"` : '';
    const line = `    ${access.direction} ${access.resource}@${access.version} mode=${access.mode}${ops ? ` ${ops}` : ''}${title} [${access.proof}] (${inline(access.proofDetail)})${access.hazard ? ' HAZARD' : ''}${loc}`;
    return access.caption ? [line, `      authored: ${access.caption}`] : [line];
}

function formatElementHeader(e: ReportElement, single: boolean): string {
    const where = e.kind === 'box' ? `in ${e.lane}` : `${e.from} -> ${e.to} ${e.arrowKind}`;
    const marker = single ? '' : ` [${e.marker ?? 'unmarked'}]`;
    const flags = e.kind === 'arrow' ? `${e.backward ? ' [backward]' : ''}${e.group ? ` [group=${e.group}]` : ''}` : '';
    return `  ${e.kind} ${e.id} ${where}${marker} "${e.title}"${flags}`;
}

function formatTypeHeader(type: ReportTypeModel): string {
    return `  type ${type.id} "${type.label}" (${type.kind}) [${PROOF_DISPLAY[type.proof].shortTag}] (${type.proofDetail}): ${type.definition}`;
}

function formatLane(lane: ReportModel['lanes'][number], codeList: string[]): string {
    const status = lane.context ? `context ${lane.context}` : 'authored (anchored, not analysed: no execution context)';
    return `lane ${lane.id} "${lane.label}" ${status}${lane.caption ? ` — ${lane.caption}` : ''}${codeList.length ? ` at ${codeList.join('; ')}` : ''}`;
}

function reportPortTypeText(port: PortModel | undefined): string | undefined {
    const raw = port?.derivedType ?? port?.authoredType ?? port?.displayType ?? port?.typeRef;
    return raw ? formatPortType(raw) : undefined;
}

function boxPort(
    box: ReportElement | undefined,
    direction: 'input' | 'output',
    id: string | undefined,
): PortModel | undefined {
    if (id === undefined || box?.kind !== 'box') return undefined;
    const ports = direction === 'input' ? box.inputs : box.outputs;
    return ports?.find((port) => port.id === id);
}

function resolveArrowEndpointInfo(
    e: ReportElement,
    boxes: ReadonlyMap<string, ReportElement>,
): {
    fromPortId?: string;
    toPortId?: string;
    fromPort?: PortModel;
    toPort?: PortModel;
    singleEndpoint?: { ref: string; proof: PortProofLevel; detail: string };
} {
    const ap: ArrowProofModel | undefined = e.arrowProof;
    const fromPortId = e.fromPort ?? ap?.fromEndpoint?.port.id;
    const toPortId = e.toPort ?? ap?.toEndpoint?.port.id;
    const fromPort = ap?.fromEndpoint?.port ?? boxPort(e.from ? boxes.get(e.from) : undefined, 'output', fromPortId);
    const toPort = ap?.toEndpoint?.port ?? boxPort(e.to ? boxes.get(e.to) : undefined, 'input', toPortId);

    let singleEndpoint: { ref: string; proof: PortProofLevel; detail: string } | undefined;
    const isHalfAddressed = (fromPortId !== undefined) !== (toPortId !== undefined);
    if (isHalfAddressed && !ap?.typeCheck && ap?.endpointCheck) {
        const epRef = fromPortId !== undefined ? `${e.from}.${fromPortId}` : `${e.to}.${toPortId}`;
        singleEndpoint = { ref: epRef, proof: ap.endpointCheck.proof, detail: ap.endpointCheck.detail };
    }

    return {
        ...(fromPortId !== undefined ? { fromPortId } : {}),
        ...(toPortId !== undefined ? { toPortId } : {}),
        ...(fromPort ? { fromPort } : {}),
        ...(toPort ? { toPort } : {}),
        ...(singleEndpoint ? { singleEndpoint } : {}),
    };
}

function formatArrowWire(
    e: ReportElement,
    boxes: ReadonlyMap<string, ReportElement>,
): { line: string; fromPortId?: string; toPortId?: string } | undefined {
    if (e.kind !== 'arrow') return undefined;
    const info = resolveArrowEndpointInfo(e, boxes);
    if (info.fromPortId === undefined && info.toPortId === undefined) return undefined;
    const fromRef = info.fromPortId !== undefined ? `${e.from}.${info.fromPortId}` : `${e.from}`;
    const toRef = info.toPortId !== undefined ? `${e.to}.${info.toPortId}` : `${e.to}`;
    const tc = e.arrowProof?.typeCheck;
    const outType = tc?.outType !== undefined ? formatPortType(tc.outType) : reportPortTypeText(info.fromPort);
    const inType = tc?.inType !== undefined ? formatPortType(tc.inType) : reportPortTypeText(info.toPort);
    // Half-addressed arrows carry no type mapping unless a typeCheck explicitly provides types.
    const hasTypeMapping =
        (info.fromPortId !== undefined &&
            info.toPortId !== undefined &&
            (outType !== undefined || inType !== undefined)) ||
        tc?.outType !== undefined ||
        tc?.inType !== undefined;
    const typePart = hasTypeMapping ? `: ${outType ?? '?'} → ${inType ?? '?'}` : '';
    const proofParts = [
        tc && `type ${PROOF_DISPLAY[tc.proof].shortTag}`,
        e.arrowProof?.flowCheck && `flow ${PROOF_DISPLAY[e.arrowProof.flowCheck.proof].shortTag}`,
    ].filter(Boolean);
    const proofTag = proofParts.length
        ? `[${proofParts.join('; ')}]`
        : e.arrowProof
          ? tag(e.arrowProof.proof)
          : '[authored]';
    const proofDetail = e.arrowProof?.proofDetail
        ? ` (${inline(besideLabel(e.arrowProof.proof, e.arrowProof.proofDetail))})`
        : '';
    return {
        line: `wire ${fromRef} → ${toRef}${typePart} ${proofTag}${proofDetail}`,
        ...(info.fromPortId !== undefined ? { fromPortId: info.fromPortId } : {}),
        ...(info.toPortId !== undefined ? { toPortId: info.toPortId } : {}),
    };
}

// @topic report-claim-checking
export interface ReportTextLedger {
    entries: Map<string, string[]>;
    snippets: Map<string, string[]>;
    quotes: Map<string, { id: string; rendered: string }>;
    emittedQuoteIds: Set<string>;
}

// @topic report-claim-checking
/** Verifies every checked fact and structural invariant in `model` was recorded in the emission ledger. */
export function verifyEmittedReportLedger(model: ReportModel, ledger: ReportTextLedger): string[] {
    const drops: string[] = [];
    const single = model.revision !== undefined;
    const panels = new Map(model.panels.map((p) => [p.id, p]));

    const requireLines = (key: string, label: string, needles: (string | false | undefined)[], norm = false) => {
        const emitted = ledger.entries.get(key);
        if (!emitted || !emitted.length) {
            drops.push(`missing ${label}`);
            return;
        }
        const hay = norm ? emitted.map(inline) : emitted;
        for (const needle of needles) {
            if (!needle) continue;
            const n = norm ? inline(needle) : needle;
            if (!hay.some((line) => line.includes(n))) {
                drops.push(`missing ${label}: ${n}`);
            }
        }
    };

    const requireSnippets = (ownerKey: string, label: string, expected: readonly CodeSnippet[]) => {
        if (!expected.length) return;
        const rendered = ledger.snippets.get(ownerKey);
        if (!rendered || rendered.length !== expected.length) {
            drops.push(`missing ${label} anchor snippets (expected ${expected.length}, got ${rendered?.length ?? 0})`);
            return;
        }
        expected.forEach((s, idx) => {
            const actual = rendered[idx]!;
            const base = formatSnippetBase(s, single);
            if (!actual.includes(base)) {
                drops.push(`missing ${label} anchor location: ${base}`);
            }
            if (s.quote !== undefined) {
                const full = `[checked quote=${JSON.stringify(s.quote)}]`;
                const q = ledger.quotes.get(quoteKey(s));
                if (!q) {
                    drops.push(`missing ${label} quote registration: ${JSON.stringify(s.quote)}`);
                } else if (actual.includes(full)) {
                    if (!ledger.emittedQuoteIds.has(q.id)) {
                        drops.push(`quote ${q.id} full occurrence not recorded as emitted for ${label}`);
                    }
                } else {
                    const ref = `[checked quote ref=${q.id}]`;
                    if (!actual.includes(ref) || !ledger.emittedQuoteIds.has(q.id)) {
                        drops.push(`missing ${label} quote or ref: ${full}`);
                    }
                }
            }
        });
    };

    const rev = model.revision
        ? `revision ${model.revision.slice(0, 9)}`
        : `${model.baseRevision.slice(0, 9)}..${model.headRevision.slice(0, 9)}`;
    requireLines('header', 'header', [model.title, rev, model.previewFaults && 'DIAGNOSTIC PREVIEW']);
    if (model.fingerprint !== undefined) {
        requireLines('fingerprint', 'fingerprint', [`fingerprint ${model.fingerprint} (matched)`]);
    }
    if (model.lead) requireLines('lead', 'lead', [model.lead], true);
    if (model.note) requireLines('note', 'note', [model.note], true);
    model.terms.forEach((t, idx) => requireLines(`term:${idx}`, `term ${t.term}`, [`term ${t.term}:`, t.text], true));

    for (const lane of model.lanes) {
        const lp = lane.panelId ? panels.get(lane.panelId) : undefined;
        const status = lane.context
            ? `context ${lane.context}`
            : 'authored (anchored, not analysed: no execution context)';
        requireLines(`lane:${lane.id}`, `lane ${lane.id}`, [`lane ${lane.id} "${lane.label}" ${status}`, lane.caption]);
        requireSnippets(`lane:${lane.id}`, `lane ${lane.id}`, lp?.code ?? []);
    }

    for (const t of model.types ?? []) {
        const tp = panels.get(t.panelId);
        requireLines(`type:${t.id}`, `type ${t.id}`, [formatTypeHeader(t)]);
        if (t.authoredDefinition !== undefined && t.authoredDefinition !== t.definition) {
            requireLines(`type:${t.id}`, `type ${t.id} authored definition`, [t.authoredDefinition], true);
        }
        if (t.caption) {
            requireLines(`type:${t.id}`, `type ${t.id} caption`, [`caption (authored): ${t.caption}`], true);
        }
        requireSnippets(`type:${t.id}`, `type ${t.id}`, tp?.code ?? []);
    }

    if (model.frame) {
        const fr = model.frame;
        requireLines('frame:header', 'frame header', [
            `frame "${fr.title}" (${fr.side})`,
            'pass order: authored order from the report; this is not a runtime trace',
            fr.caption,
        ]);
        if (!fr.gpuRuns.length) {
            requireLines('frame:gpus', 'gpu-frame none', ['gpu-frame: none (no gpu-frame input attached)']);
        } else {
            fr.gpuRuns.forEach((run, i) => {
                requireLines(`frame:gpu:${i}`, `gpu-frame run ${i + 1}`, [
                    formatFrameGpuRun(run),
                    run.unmatchedPasses.length
                        ? `unmatched gpu-frame passes: ${run.unmatchedPasses.join(', ')}`
                        : undefined,
                ]);
            });
        }
        if (fr.resources.length) {
            const distinctResources = new Set(fr.resources.map((r) => r.resource)).size;
            requireLines('frame:resources', 'frame resource versions header', [
                `resource versions (${fr.resources.length} across ${distinctResources} ${distinctResources === 1 ? 'resource' : 'resources'}):`,
            ]);
            for (const r of fr.resources) {
                const rp = panels.get(r.panelId);
                requireLines(`frame:res:${r.id}`, `frame resource ${r.id}`, [
                    `version ${r.id} "${r.title}" resource=${r.resource} version=${r.version}`,
                    rp?.authored && `authored: ${rp.authored}`,
                ]);
                requireSnippets(`frame:res:${r.id}`, `frame resource ${r.id}`, rp?.code ?? []);
            }
        }
        for (const step of fr.steps) {
            const sp = panels.get(step.panelId);
            const stepKey = `frame:step:${step.id}`;
            requireLines(stepKey, `frame step ${step.id}`, [
                `pass ${step.order + 1}. ${step.id} "${step.title}" [${step.kind}]${single ? '' : ` [${sp?.marker ?? 'unmarked'}]`}`,
                sp?.frame?.proof && tag(sp.frame.proof),
                step.hazard && 'HAZARD',
                step.guard && `guard: ${step.guard} [authored]`,
                step.caption && `authored: ${step.caption}`,
                step.coalesces && `coalesces: [${step.coalesces.proof}]`,
                step.coalesces?.caption && `authored: ${step.coalesces.caption}`,
                ...step.measurements.map(formatFrameMeasurement),
            ]);
            requireSnippets(stepKey, `frame step ${step.id}`, sp?.code ?? []);
            for (const acc of [...step.writes, ...step.reads]) {
                const ap = panels.get(acc.panelId);
                const accKey = `frame:access:${acc.id}`;
                requireLines(accKey, `frame access ${acc.id}`, [
                    `${acc.direction} ${acc.resource}@${acc.version} mode=${acc.mode}`,
                    `[${acc.proof}]`,
                    acc.caption && `authored: ${acc.caption}`,
                ]);
                requireSnippets(accKey, `frame access ${acc.id}`, ap?.code ?? []);
            }
        }
        requireLines(
            'frame:hazards',
            'frame hazards',
            fr.hazards.length
                ? fr.hazards.map((h) => `HAZARD [${h.proof}] ${h.kind}: ${h.message}`)
                : ['none [consistency]'],
        );
    }

    const expectedRefTypes = new Map<string, ResolvedPortTypeDef>();
    model.pictures.forEach((pic, picIdx) => {
        const picKey = `pic[${picIdx}]:header`;
        requireLines(picKey, `picture ${pic.id}`, [
            `picture ${pic.id} (${pic.side}) "${pic.title}"`,
            pic.empty && `empty-lane caption (authored): ${pic.empty}`,
            ...Object.entries(pic.laneEmpty ?? {}).map(([id, cap]) => `laneEmpty ${id} (authored): ${cap}`),
            ...(pic.bundles ?? []).map((b) => `bundle ${b.id}: ${b.from} -> ${b.to}`),
        ]);
        const boxesById = new Map(pic.elements.filter((el) => el.kind === 'box').map((el) => [el.id, el]));
        for (const e of pic.elements) {
            const p = panels.get(e.panelId);
            const elemKey = `pic[${picIdx}]:elem:${e.kind}:${e.id}`;
            const lbl = `${e.kind} ${pic.id}/${e.id}`;
            requireLines(elemKey, lbl, [
                formatElementHeader(e, single),
                p?.moved && `moved: ${p.moved.from} → ${p.moved.to}`,
                e.kind === 'box' && e.sub && `sub (authored): ${e.sub}`,
                e.kind === 'box' && e.zoom && `zoom -> ${e.zoom}`,
                p?.authored && `authored: ${p.authored}`,
                p?.message && `message ${p.message.id} ${p.message.from} -> ${p.message.to} ${p.message.movement}`,
            ]);
            requireSnippets(elemKey, lbl, p?.code ?? []);

            if (e.kind === 'arrow') {
                const epInfo = resolveArrowEndpointInfo(e, boxesById);
                if (!model.previewFaults && e.arrowProof?.proof !== 'fault') {
                    if (
                        e.fromPort !== undefined &&
                        !boxPort(e.from ? boxesById.get(e.from) : undefined, 'output', e.fromPort)
                    ) {
                        drops.push(`missing owned output port ${pic.id}/${e.from}.${e.fromPort} for arrow ${e.id}`);
                    }
                    if (e.toPort !== undefined && !boxPort(e.to ? boxesById.get(e.to) : undefined, 'input', e.toPort)) {
                        drops.push(`missing owned input port ${pic.id}/${e.to}.${e.toPort} for arrow ${e.id}`);
                    }
                }
                const wire = formatArrowWire(e, boxesById);
                if (wire) requireLines(elemKey, `${lbl} wire`, [wire.line]);
                if (epInfo.singleEndpoint) {
                    const se = epInfo.singleEndpoint;
                    requireLines(`pic[${picIdx}]:endpoint:${e.id}`, `${lbl} single-endpoint check`, [
                        `endpoint ${se.ref} ${tag(se.proof)}: ${inline(besideLabel(se.proof, se.detail))} (single-endpoint check only; no two-port type mapping)`,
                    ]);
                }
                const convertText = e.convert ?? e.arrowProof?.typeCheck?.convert;
                if (convertText) requireLines(elemKey, `${lbl} convert`, [`convert (authored): ${convertText}`]);
                const ap = e.arrowProof;
                requireLines(`pic[${picIdx}]:proof:${e.id}`, `${lbl} proof`, [
                    ap
                        ? `proof ${tag(ap.proof)} (${inline(besideLabel(ap.proof, ap.proofDetail))})`
                        : 'proof [authored]',
                    ap?.typeCheck &&
                        `type ${tag(ap.typeCheck.proof)}: ${inline(besideLabel(ap.typeCheck.proof, ap.typeCheck.detail))}`,
                    ap?.flowCheck &&
                        `flow ${tag(ap.flowCheck.proof)}: ${inline(besideLabel(ap.flowCheck.proof, ap.flowCheck.detail))}`,
                ]);
            } else {
                for (const pt of [...(e.inputs ?? []), ...(e.outputs ?? [])]) {
                    const pp = panels.get(pt.panelId);
                    const portKey = `pic[${picIdx}]:port:${e.id}:${pt.direction}:${pt.id}`;
                    const pLbl = `port ${pic.id}/${e.id}.${pt.id}`;
                    const mm =
                        pt.authoredType !== undefined &&
                        pt.derivedType !== undefined &&
                        pt.authoredType !== pt.derivedType;
                    requireLines(portKey, pLbl, [
                        `${pt.direction} ${pt.name}`,
                        tag(pt.proof),
                        pt.id !== pt.name && `(port id=${pt.id})`,
                        pt.wiring && `[${pt.wiring}]`,
                        pt.displayType && formatPortType(pt.displayType),
                        mm &&
                            `authoredType=${formatPortType(pt.authoredType!)} derivedType=${formatPortType(pt.derivedType!)}`,
                        pt.typeRef && `typeRef=${pt.typeRef}`,
                        pp?.authored && `authored: ${pp.authored}`,
                        ...(pp?.feedbackItems?.length
                            ? pp.feedbackItems.map(formatFeedbackItem)
                            : pt.feedback?.length
                              ? [`feedback: ${inline(feedbackLabel(pt.feedback))}`]
                              : []),
                        pt.resolvedDefinitions?.length
                            ? `uses types: ${pt.resolvedDefinitions.map(refTypeHead).join(', ')}`
                            : undefined,
                    ]);
                    requireSnippets(portKey, pLbl, pp?.code ?? []);
                    for (const def of pt.resolvedDefinitions ?? []) {
                        expectedRefTypes.set(refTypeKey(def), def);
                    }
                }
            }
        }
        if (pic.omittedLinks?.length || pic.omittedNotes?.length) {
            requireLines(`pic[${picIdx}]:omitted`, `picture ${pic.id} omitted links`, [
                `omitted links between drawn boxes (${pic.id}):`,
                ...(pic.omittedNotes ?? []).map((note) => `note: ${note}`),
                'completeness boundary:',
            ]);
        }
    });

    if (model.timings) {
        const tm = model.timings;
        requireLines('timings', 'timings', [
            `timings "${tm.title}"`,
            tm.caption && `authored: ${tm.caption}`,
            tm.base.missingReason,
            tm.head.missingReason,
        ]);
    }
    if (model.outcomes) {
        requireLines('outcomes', 'outcomes', [
            `outcomes "${model.outcomes.title}"`,
            model.outcomes.caption && `authored: ${model.outcomes.caption}`,
        ]);
    }
    if (model.crates) {
        const cr = model.crates;
        requireLines('crates', 'crates', [
            `crates "${cr.title}"`,
            cr.caption && `authored: ${cr.caption}`,
            ...cr.paths.map((p) => p.caption),
            ...cr.evidence.map((ev) => `${ev.from} -> ${ev.to}`),
        ]);
    }
    for (const [key, def] of expectedRefTypes) {
        requireLines(`refType:${key}`, `referenced type ${refTypeHead(def)}`, [
            `type ${refTypeHead(def)}: ${inline(def.definition)}`,
        ]);
    }
    if (!single) {
        requireLines('also:header', 'also changed header', [formatAlsoChangedHeader(model.also.length)]);
        for (const a of model.also) {
            const limit = changedFileLineLimit(
                model.changedFiles.find((c) => c.file === a.file || c.previousPath === a.file),
            );
            requireLines(`also:${a.file}`, `also ${a.file}`, [formatAlsoChangedLine(a, limit)]);
        }
    }

    const summary = summarizeReportProofs(model);
    const expectedFooter = renderFooterText(summary, {
        baseRevision: model.baseRevision,
        headRevision: model.headRevision,
        revision: model.revision,
        previewFaults: model.previewFaults,
    });
    requireLines('footer', 'footer', expectedFooter);
    requireLines('footer', 'footer count scope', [
        'count scope: drawn picture elements and declared frame accesses in this report; not a source census',
    ]);

    return drops;
}

// @topic report-claim-checking
/**
 * Renders `report.txt` in `dev` section order while tracking emitted checked evidence in a ledger, failing closed
 * before returning if any checked fact or structural invariant was dropped.
 */
export function renderReportTextWithLedger(model: ReportModel): { text: string; ledger: ReportTextLedger } {
    const single = model.revision !== undefined;
    const panels = new Map(model.panels.map((p) => [p.id, p]));
    const refTypes = new Map<string, ResolvedPortTypeDef>();
    const out: string[] = [];
    const ledger: ReportTextLedger = {
        entries: new Map(),
        snippets: new Map(),
        quotes: new Map(),
        emittedQuoteIds: new Set(),
    };

    const emit = (key: string, line: string): void => {
        out.push(line);
        const list = ledger.entries.get(key);
        if (list) list.push(line);
        else ledger.entries.set(key, [line]);
    };

    const emitRaw = (line: string): void => {
        out.push(line);
    };

    const formatCodeSnippet = (s: CodeSnippet): string => {
        const base = formatSnippetBase(s, single);
        if (s.quote === undefined) return base;
        const key = quoteKey(s);
        const existing = ledger.quotes.get(key);
        if (existing) return `${base} [checked quote ref=${existing.id}]`;
        const id = `q${ledger.quotes.size + 1}`;
        const rendered = `[checked quote=${JSON.stringify(s.quote)}] (${id})`;
        ledger.quotes.set(key, { id, rendered });
        ledger.emittedQuoteIds.add(id);
        return `${base} ${rendered}`;
    };

    const formatSnippets = (ownerKey: string, list: readonly CodeSnippet[] | undefined): string[] => {
        if (!list?.length) return [];
        const rendered = list.map(formatCodeSnippet);
        ledger.snippets.set(ownerKey, rendered);
        return rendered;
    };

    emit('header', model.title);
    emit(
        'header',
        model.revision
            ? `revision ${model.revision.slice(0, 9)}`
            : `${model.baseRevision.slice(0, 9)}..${model.headRevision.slice(0, 9)}`,
    );
    if (model.fingerprint !== undefined) emit('fingerprint', `fingerprint ${model.fingerprint} (matched)`);
    if (model.previewFaults) emit('header', 'DIAGNOSTIC PREVIEW: faults detected; report check failed.');
    if (model.lead) emit('lead', model.lead);
    if (model.note) emit('note', `note: ${model.note}`);
    model.terms.forEach((t, idx) => emit(`term:${idx}`, `term ${t.term}: ${t.text}`));
    for (const lane of model.lanes) {
        const lp = lane.panelId ? panels.get(lane.panelId) : undefined;
        const codeList = formatSnippets(`lane:${lane.id}`, lp?.code);
        emit(`lane:${lane.id}`, formatLane(lane, codeList));
    }

    if (model.types?.length) {
        emitRaw('');
        emitRaw('types:');
        for (const t of model.types) {
            const typeKey = `type:${t.id}`;
            emit(typeKey, formatTypeHeader(t));
            if (t.authoredDefinition !== undefined && t.authoredDefinition !== t.definition) {
                emit(typeKey, `    authored: ${t.authoredDefinition}`);
            }
            if (t.caption) emit(typeKey, `    caption (authored): ${t.caption}`);
            for (const s of formatSnippets(typeKey, panels.get(t.panelId)?.code)) emit(typeKey, `    ${s}`);
        }
    }

    if (model.frame) {
        const fr = model.frame;
        emitRaw('');
        emit('frame:header', `frame "${fr.title}" (${fr.side})`);
        emit('frame:header', '  pass order: authored order from the report; this is not a runtime trace');
        if (fr.caption) emit('frame:header', `  authored: ${fr.caption}`);
        if (!fr.gpuRuns.length) {
            emit('frame:gpus', '  gpu-frame: none (no gpu-frame input attached)');
        }
        fr.gpuRuns.forEach((run, i) => {
            const gpuKey = `frame:gpu:${i}`;
            emit(gpuKey, formatFrameGpuRun(run));
            if (run.unmatchedPasses.length) {
                emit(gpuKey, `    unmatched gpu-frame passes: ${run.unmatchedPasses.join(', ')}`);
            }
        });
        if (fr.resources.length) {
            const distinctResources = new Set(fr.resources.map((r) => r.resource)).size;
            emit(
                'frame:resources',
                `  resource versions (${fr.resources.length} across ${distinctResources} ${distinctResources === 1 ? 'resource' : 'resources'}):`,
            );
            for (const r of fr.resources) {
                const rp = panels.get(r.panelId);
                const resKey = `frame:res:${r.id}`;
                emit(resKey, formatFrameResource(r, rp));
                if (rp?.authored) emit(resKey, `      authored: ${rp.authored}`);
                for (const s of formatSnippets(resKey, rp?.code)) emit(resKey, `      ${s}`);
            }
        }
        for (const step of fr.steps) {
            const sp = panels.get(step.panelId);
            const stepKey = `frame:step:${step.id}`;
            const stepCode = formatSnippets(stepKey, sp?.code);
            emit(stepKey, formatFrameStep(step, sp, single, stepCode));
            for (const m of step.measurements) emit(stepKey, formatFrameMeasurement(m));
            if (step.caption) emit(stepKey, `    authored: ${step.caption}`);
            if (step.coalesces) {
                emit(stepKey, `    coalesces: [${step.coalesces.proof}] (${step.coalesces.proofDetail})`);
                if (step.coalesces.caption) emit(stepKey, `      authored: ${step.coalesces.caption}`);
            }
            if (step.guard) emit(stepKey, `    guard: ${step.guard} [authored]`);
            for (const w of step.writes) {
                const accKey = `frame:access:${w.id}`;
                const accCode = formatSnippets(accKey, panels.get(w.panelId)?.code);
                for (const line of formatFrameAccess(w, accCode)) emit(accKey, line);
            }
            for (const r of step.reads) {
                const accKey = `frame:access:${r.id}`;
                const accCode = formatSnippets(accKey, panels.get(r.panelId)?.code);
                for (const line of formatFrameAccess(r, accCode)) emit(accKey, line);
            }
        }
        emitRaw('  hazards (YAML consistency, not code proof):');
        if (!fr.hazards.length) emit('frame:hazards', '    none [consistency]');
        else for (const h of fr.hazards) emit('frame:hazards', `    HAZARD [${h.proof}] ${h.kind}: ${h.message}`);
    }

    const renderPort = (picIdx: number, boxId: string, port: PortModel): void => {
        const pp = panels.get(port.panelId);
        const portKey = `pic[${picIdx}]:port:${boxId}:${port.direction}:${port.id}`;
        const identity = port.id !== port.name ? ` (port id=${port.id})` : '';
        const typePart = port.displayType
            ? `: ${formatPortType(port.displayType)}`
            : port.typeRef
              ? `: ${port.typeRef}`
              : '';
        const meta = [port.sourceTag, port.toTag, port.mode, port.slot, port.version, port.messageId]
            .filter(Boolean)
            .join(' ');
        emit(
            portKey,
            `    ${port.direction} ${port.name}${typePart} ${tag(port.proof)}${meta ? ` (${meta})` : ''} — ${inline(port.proofDetail)}${identity}${port.wiring ? ` [${port.wiring}]` : ''}`,
        );
        if (
            port.authoredType !== undefined &&
            port.derivedType !== undefined &&
            port.authoredType !== port.derivedType
        ) {
            emit(
                portKey,
                `      authoredType=${formatPortType(port.authoredType)} derivedType=${formatPortType(port.derivedType)}`,
            );
        }
        if (port.typeRef) emit(portKey, `      typeRef=${port.typeRef}`);
        if (pp?.authored) emit(portKey, `      authored: ${pp.authored}`);
        for (const s of formatSnippets(portKey, pp?.code)) emit(portKey, `      ${s}`);
        if (pp?.feedbackItems?.length) {
            for (const fb of pp.feedbackItems) emit(portKey, formatFeedbackItem(fb));
        } else if (port.feedback?.length) {
            emit(portKey, `      feedback: ${inline(feedbackLabel(port.feedback))}`);
        }
        if (port.resolvedDefinitions?.length) {
            emit(portKey, `      uses types: ${port.resolvedDefinitions.map(refTypeHead).join(', ')}`);
            for (const def of port.resolvedDefinitions) {
                refTypes.set(refTypeKey(def), def);
                if (def.authoredDefinition && def.authoredDefinition !== def.definition) {
                    emit(portKey, `        authored ${def.name}: ${inline(def.authoredDefinition)}`);
                }
            }
        }
    };

    model.pictures.forEach((pic, picIdx) => {
        const picKey = `pic[${picIdx}]:header`;
        const picMeta = [pic.level, pic.overview ? `overview=${pic.overview}` : undefined].filter(Boolean).join(' ');
        emitRaw('');
        emit(picKey, `picture ${pic.id} (${pic.side}) "${pic.title}"${picMeta ? ` [${picMeta}]` : ''}`);
        if (pic.empty) emit(picKey, `  empty-lane caption (authored): ${pic.empty}`);
        for (const [id, cap] of Object.entries(pic.laneEmpty ?? {}))
            emit(picKey, `  laneEmpty ${id} (authored): ${cap}`);
        if (pic.bundles?.length) {
            emit(picKey, `  bundles (${pic.bundles.length}):`);
            for (const b of pic.bundles) {
                emit(picKey, `    bundle ${b.id}: ${b.from} -> ${b.to} (${b.portNames.join(', ')}) ${tag(b.proof)}`);
            }
        }
        const boxesById = new Map(pic.elements.filter((el) => el.kind === 'box').map((el) => [el.id, el]));
        for (const e of pic.elements) {
            const p = panels.get(e.panelId);
            const elemKey = `pic[${picIdx}]:elem:${e.kind}:${e.id}`;
            emit(elemKey, formatElementHeader(e, single));
            const wire = formatArrowWire(e, boxesById);
            if (wire) emit(elemKey, `    ${wire.line}`);
            if (e.kind === 'arrow') {
                const epInfo = resolveArrowEndpointInfo(e, boxesById);
                if (epInfo.singleEndpoint) {
                    const se = epInfo.singleEndpoint;
                    emit(
                        `pic[${picIdx}]:endpoint:${e.id}`,
                        `    endpoint ${se.ref} ${tag(se.proof)}: ${inline(besideLabel(se.proof, se.detail))} (single-endpoint check only; no two-port type mapping)`,
                    );
                }
            }
            const convertText = e.convert ?? e.arrowProof?.typeCheck?.convert;
            if (convertText) emit(elemKey, `    convert (authored): ${convertText}`);
            if (p?.message) {
                emit(elemKey, `    message ${p.message.id} ${p.message.from} -> ${p.message.to} ${p.message.movement}`);
            }
            if (e.kind === 'arrow') {
                const ap = e.arrowProof;
                const proofKey = `pic[${picIdx}]:proof:${e.id}`;
                if (ap) {
                    const sites = ap.matchedSites !== undefined ? ` matchedSites=${ap.matchedSites}` : '';
                    emit(
                        proofKey,
                        `    proof ${tag(ap.proof)} (${inline(besideLabel(ap.proof, ap.proofDetail))})${ap.reason ? ` reason=${ap.reason}` : ''}${sites}`,
                    );
                    if (ap.typeCheck)
                        emit(
                            proofKey,
                            `    type ${tag(ap.typeCheck.proof)}: ${inline(besideLabel(ap.typeCheck.proof, ap.typeCheck.detail))}`,
                        );
                    const fc = ap.flowCheck;
                    if (fc) {
                        emit(
                            proofKey,
                            `    flow ${tag(fc.proof)}: ${inline(besideLabel(fc.proof, fc.detail))}${fc.resource ? ` resource=${fc.resource}` : ''}${fc.hostSite ? ` hostSite=${fc.hostSite}` : ''}${fc.reason ? ` reason=${fc.reason}` : ''}`,
                        );
                    }
                } else {
                    emit(proofKey, '    proof [authored] (authored arrow; not statically checked)');
                }
            }
            for (const s of formatSnippets(elemKey, p?.code)) emit(elemKey, `    ${s}`);
            if (p?.moved) emit(elemKey, `    moved: ${p.moved.from} → ${p.moved.to}`);
            if (e.kind === 'box') {
                if (e.sub) emit(elemKey, `    sub (authored): ${e.sub}`);
                if (e.zoom) emit(elemKey, `    zoom -> ${e.zoom}`);
            }
            if (p?.authored) emit(elemKey, `    authored: ${p.authored}`);
            if (e.kind === 'box') {
                for (const port of [...(e.inputs ?? []), ...(e.outputs ?? [])]) renderPort(picIdx, e.id, port);
            }
        }
        if (pic.omittedLinks?.length || pic.omittedNotes?.length) {
            const omittedKey = `pic[${picIdx}]:omitted`;
            emit(omittedKey, `  omitted links between drawn boxes (${pic.id}):`);
            for (const l of pic.omittedLinks ?? []) {
                const samples = l.samples.map((s) => `${s.file}:${s.line}`).join(', ');
                const chg = l.changed ? ` changed=${l.changedSites}/${l.sites}` : '';
                emit(omittedKey, `    ${l.from} -> ${l.to} (${l.sites} sites${chg}${samples ? `; ${samples}` : ''})`);
            }
            for (const note of pic.omittedNotes ?? []) emit(omittedKey, `    note: ${note}`);
            emit(
                omittedKey,
                '    completeness boundary: only resolved internal calls/constructs between drawn boxes are listed; dynamic or unresolvable calls may be omitted.',
            );
        }
    });

    if (model.timings) {
        const tm = model.timings;
        emitRaw('');
        emit(
            'timings',
            `timings "${tm.title}" [${tm.unit}] axis "${tm.axisLabel}" 0..${formatDuration(tm.axisMaxUs, tm.unit)}`,
        );
        if (tm.caption) emit('timings', `  authored: ${tm.caption}`);
        for (const s of [tm.base, tm.head]) {
            const rev = `${s.revisionStatus}${s.revisionDetail ? ` (${s.revisionDetail})` : ''}`;
            const res = s.resolutionUs !== undefined ? ` resolutionUs=${s.resolutionUs} (!)` : ' resolutionUs=none';
            emit(
                'timings',
                `  ${s.side} "${s.label}" source=${s.sourcePath ?? 'none'} run=${s.run ?? 'none'} revision=${rev}${res}${s.missingReason ? ` (${s.missingReason})` : ''}`,
            );
            for (const tr of s.tracks) {
                const lp = tr.lane ? ` lane=${tr.lane}` : '';
                if (tr.missing) {
                    emit(
                        'timings',
                        `    track ${tr.id} "${tr.label}" [not-measured] source=${s.sourcePath ?? 'none'} run=${s.run ?? 'none'} revision=${rev} resolutionUs=${s.resolutionUs !== undefined ? `${s.resolutionUs} (!)` : 'none'} (${s.missingReason ?? 'no spans recorded'})${lp}`,
                    );
                    continue;
                }
                for (const bar of tr.bars) {
                    const barRes = bar.resolutionUs !== undefined ? `${bar.resolutionUs} (!)` : 'none';
                    const at = bar.file ? ` at ${bar.file}${bar.line ? `:${bar.line}` : ''}@${s.side}` : '';
                    emit(
                        'timings',
                        `    span ${tr.id} "${bar.name}" [${bar.unmeasured ? 'unmeasured' : 'measured'}] start=${formatDuration(bar.startUs, tm.unit)} dur=${formatDuration(bar.durUs, tm.unit)} source=${s.sourcePath ?? 'none'} run=${s.run ?? 'none'} revision=${rev} resolutionUs=${barRes}${at}`,
                    );
                }
                for (const inst of tr.instants) {
                    const instRes = inst.resolutionUs !== undefined ? `${inst.resolutionUs} (!)` : 'none';
                    const at = inst.file ? ` at ${inst.file}${inst.line ? `:${inst.line}` : ''}@${s.side}` : '';
                    emit(
                        'timings',
                        `    instant ${tr.id} "${inst.name}" at=${formatDuration(inst.atUs, tm.unit)} source=${s.sourcePath ?? 'none'} run=${s.run ?? 'none'} revision=${rev} resolutionUs=${instRes}${at}`,
                    );
                }
            }
        }
    }

    if (model.outcomes) {
        emitRaw('');
        emit('outcomes', `outcomes "${model.outcomes.title}"`);
        if (model.outcomes.caption) emit('outcomes', `  authored: ${model.outcomes.caption}`);
        for (const m of model.outcomes.missingInputs ?? []) {
            const sideLabel = m.side === 'base' ? 'before' : 'after';
            emit('outcomes', `  ! ${sideLabel} ${m.kind} source=${m.sourcePath ?? 'none'} (${m.reason})`);
        }
        emit('outcomes', 'Check\tBefore\tAfter\tChange\tSource');
        for (const row of model.outcomes.rows) {
            const change = row.change === 'not-measured' ? 'not measured' : row.change;
            const src = `before: ${formatOutcomeTextSource(row.before)}; after: ${formatOutcomeTextSource(row.after)}`;
            emit(
                'outcomes',
                [row.label, formatOutcomeTextCell(row.before), formatOutcomeTextCell(row.after), change, src]
                    .map(tsvCell)
                    .join('\t'),
            );
        }
    }

    if (model.crates) {
        const cr = model.crates;
        emitRaw('');
        emit('crates', `crates "${cr.title}"`);
        if (cr.caption) emit('crates', `  authored: ${cr.caption}`);
        for (const line of cr.agentText) emit('crates', line);
        for (const p of cr.paths) emit('crates', `  path (${p.side}): ${p.hops.join(', ')} — ${p.caption}`);
        for (const ev of cr.evidence) {
            emit(
                'crates',
                `  evidence (${ev.side}): ${ev.from} -> ${ev.to}${ev.target ? ` (${ev.target})` : ''} at ${ev.file}:${ev.line} (${ev.text})`,
            );
        }
        if (cr.undrawnBetween.length) emit('crates', `  undrawn between drawn crates: ${cr.undrawnBetween.join(', ')}`);
        if (cr.undrawnTotal > 0) emit('crates', `  undrawn parsed edges: ${cr.undrawnTotal} (checked unchanged)`);
        for (const g of cr.aside) emit('crates', `  aside group "${g.label}": ${g.members.join(', ')}`);
    }

    if (refTypes.size) {
        emitRaw('');
        emitRaw(`referenced types (${refTypes.size}):`);
        for (const [key, d] of refTypes) emit(`refType:${key}`, `  type ${refTypeHead(d)}: ${inline(d.definition)}`);
    }

    if (!single) {
        emitRaw('');
        emit('also:header', formatAlsoChangedHeader(model.also.length));
        for (const a of model.also) {
            const limit = changedFileLineLimit(
                model.changedFiles.find((c) => c.file === a.file || c.previousPath === a.file),
            );
            emit(`also:${a.file}`, formatAlsoChangedLine(a, limit));
        }
    }

    const summary = summarizeReportProofs(model);
    emitRaw('');
    const strict = 'strict' in model && model.strict === true;
    for (const line of renderFooterText(summary, {
        baseRevision: model.baseRevision,
        headRevision: model.headRevision,
        revision: model.revision,
        previewFaults: model.previewFaults,
    })) {
        emit('footer', line);
        if (strict && line.startsWith('  arrows (')) {
            for (const lang of SYNTACTIC_LANGUAGES) {
                const count = summary.arrows[syntacticProofFor(lang)];
                emit(`footer:syntactic-${lang}`, `  ${count} syntactic (${SYNTACTIC_LANGUAGE_LABELS[lang]})`);
            }
        }
    }

    const drops = verifyEmittedReportLedger(model, ledger);
    if (drops.length) {
        throw new Error(`Rendered report.txt omitted or contradicted checked evidence: ${drops.join('; ')}`);
    }
    return { text: out.join('\n') + '\n', ledger };
}

/** Compact agent-facing text: checked facts, quotes, counts and markers in report order; fails closed on drops. */
// @topic report-claim-checking
export function renderReportText(model: ReportModel): string {
    return renderReportTextWithLedger(model).text;
}
