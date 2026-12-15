import {
    PROOF_DISPLAY,
    type ArrowProofLevel,
    type FrameProofLevel,
    type PortProofLevel,
    type ReportElement,
    type ReportModel,
    type ReportProofSummary,
} from './model';

const ARROW_LEVELS: readonly ArrowProofLevel[] = [
    'verified-ts',
    'verified-message',
    'ir-wgsl',
    'syntactic-rust',
    'authored',
    'not-checked',
    'fault',
];

const FRAME_LEVELS: readonly FrameProofLevel[] = [
    'call-shape',
    'consistency',
    'measured',
    'authored',
    'ir-wgsl',
    'fault',
];

const esc = (s: unknown): string =>
    String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const MAX_FOOTER_REASON_CHARS = 120;

function formatNotCheckedReason(raw: string): string {
    const lines = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    const boxIdx = lines.findIndex((l) => /^[┌│└]/.test(l));
    let condensed: string;
    if (boxIdx > 0) {
        const head = lines.slice(0, boxIdx).join(' ');
        const locMatch = lines[boxIdx]!.match(/^┌─\s*(\S+)/);
        condensed = locMatch ? `${head} (${locMatch[1]})` : head;
    } else {
        condensed = lines.join(' ');
    }
    condensed = condensed.replace(/\s+/g, ' ').trim();
    if (condensed.length <= MAX_FOOTER_REASON_CHARS) return condensed;
    return `${condensed.slice(0, MAX_FOOTER_REASON_CHARS - 1).trimEnd()}…`;
}

const TYPES_NOT_CHECKED = 'types not checked';

/**
 * Collects distinct not-checked reasons for the footer. Type-mapping reasons end in "; types not checked", so they
 * share one entry that names each cause, instead of repeating the phrase once per arrow.
 */
function createReasonCollector() {
    const reasons = new Set<string>();
    const typeCauses = new Set<string>();
    let typesUnchecked = false;
    return {
        add(raw: string): void {
            const text = raw.trim();
            const match = text.match(/^(.*?);\s*types not checked$/);
            if (match?.[1]?.trim()) typeCauses.add(formatNotCheckedReason(match[1]));
            else if (match || text === `port ${TYPES_NOT_CHECKED}`) typesUnchecked = true;
            else reasons.add(formatNotCheckedReason(text));
        },
        list(): string[] {
            const out = [...reasons];
            if (typeCauses.size) {
                out.push(formatNotCheckedReason(`${TYPES_NOT_CHECKED}: ${[...typeCauses].join(', ')}`));
            } else if (typesUnchecked) {
                out.push(TYPES_NOT_CHECKED);
            }
            return out;
        },
    };
}

function zeroPortCounts(): Record<PortProofLevel, number> {
    return {
        'verified-ts': 0,
        'verified-message': 0,
        'ir-wgsl': 0,
        'syntactic-rust': 0,
        authored: 0,
        'not-checked': 0,
        fault: 0,
    };
}

function isAuthoredArrowTitle(e: ReportElement): boolean {
    return e.title !== `${e.arrowKind}: ${e.from} → ${e.to}`;
}

/** Summarizes exact arrow, port, frame-access, fault, omitted-link, and authored-label counts from `ReportModel`. */
export function summarizeReportProofs(model: ReportModel): ReportProofSummary {
    const arrows = zeroPortCounts();
    const ports = zeroPortCounts();
    const frameAccesses: Partial<Record<FrameProofLevel, number>> = {};
    const notChecked = createReasonCollector();
    let faultCount = 0;
    let omittedLinkCount = 0;

    for (const pic of model.pictures) {
        omittedLinkCount += pic.omittedLinks?.length ?? 0;
        for (const el of pic.elements) {
            if (el.kind === 'arrow') {
                const proof: ArrowProofLevel = el.arrowProof?.proof ?? 'authored';
                arrows[proof] += 1;
                if (proof === 'fault') faultCount += 1;
                if (proof === 'not-checked') {
                    // Port-addressed wires report prose from their structured halves; raw reason codes stay in the
                    // click panel only. Both halves are collected so neither is masked when both are unchecked.
                    // Arrows with no structured halves (box-to-box calls) keep their reason code.
                    const ap = el.arrowProof;
                    const flowDetail = ap?.flowCheck?.proof === 'not-checked' ? ap.flowCheck.detail : undefined;
                    const typeDetail = ap?.typeCheck?.proof === 'not-checked' ? ap.typeCheck.detail : undefined;
                    if (flowDetail) notChecked.add(flowDetail);
                    if (typeDetail) notChecked.add(typeDetail);
                    if (!ap?.typeCheck && !ap?.flowCheck) {
                        const fallback = ap?.reason ?? ap?.proofDetail;
                        if (fallback) notChecked.add(fallback);
                    }
                }
            }
            for (const port of [...(el.inputs ?? []), ...(el.outputs ?? [])]) {
                ports[port.proof] += 1;
                if (port.proof === 'fault') faultCount += 1;
                if (port.proof === 'not-checked' && port.proofDetail) notChecked.add(port.proofDetail);
            }
        }
    }

    if (model.frame) {
        const frameHazardCount = model.frame.hazards.length;
        faultCount += frameHazardCount;
        for (const step of model.frame.steps) {
            for (const acc of [...step.reads, ...step.writes]) {
                frameAccesses[acc.proof] = (frameAccesses[acc.proof] ?? 0) + 1;
                if (acc.proof === 'fault' || (acc.hazard && frameHazardCount === 0)) {
                    faultCount += 1;
                }
            }
        }
    }

    const authoredLabelsPresent = Boolean(
        model.lead ||
        model.note ||
        model.terms.length > 0 ||
        model.lanes.some((l) => Boolean(l.caption)) ||
        model.also.some((a) => Boolean(a.caption)) ||
        model.panels.some((p) => Boolean(p.authored)) ||
        model.pictures.some(
            (pic) =>
                Boolean(pic.empty) ||
                Boolean(pic.laneEmpty && Object.keys(pic.laneEmpty).length > 0) ||
                pic.elements.some(
                    (e) =>
                        (e.kind === 'box' && Boolean(e.sub)) ||
                        (e.kind === 'arrow' && (isAuthoredArrowTitle(e) || Boolean(e.convert))),
                ),
        ),
    );

    return {
        arrows,
        ports,
        frameAccesses,
        notCheckedReasons: notChecked.list(),
        faultCount,
        omittedLinkCount,
        authoredLabelsPresent,
    };
}

function sumArrowOrPort(counts: Record<ArrowProofLevel, number>): number {
    return ARROW_LEVELS.reduce((sum, lvl) => sum + counts[lvl], 0);
}

function formatBreakdown(counts: Record<ArrowProofLevel, number>): string {
    const verifiedParts = (['verified-ts', 'verified-message', 'ir-wgsl'] as const)
        .filter((k) => counts[k] > 0)
        .map((k) => `${counts[k]} ${PROOF_DISPLAY[k].shortTag}`);
    const verifiedTotal = counts['verified-ts'] + counts['verified-message'] + counts['ir-wgsl'];
    const parts = [
        `${verifiedTotal} verified${verifiedParts.length ? ` (${verifiedParts.join(', ')})` : ''}`,
        `${counts['syntactic-rust']} ${PROOF_DISPLAY['syntactic-rust'].label}`,
        `${counts['not-checked']} ${PROOF_DISPLAY['not-checked'].label}`,
        `${counts.authored} ${PROOF_DISPLAY.authored.label}`,
        `${counts.fault} ${PROOF_DISPLAY.fault.label}`,
    ];
    return parts.join(', ');
}

function formatFrameBreakdown(frameAccesses: Partial<Record<FrameProofLevel, number>>): string {
    return FRAME_LEVELS.filter((k) => (frameAccesses[k] ?? 0) > 0)
        .map((k) => `${frameAccesses[k]} ${PROOF_DISPLAY[k].label}`)
        .join(', ');
}

/** Renders exact proof-count footer HTML using `PROOF_DISPLAY` labels (no blanket pass claim). */
export function renderFooterHtml(
    summary: ReportProofSummary,
    meta: { baseRevision: string; headRevision: string; revision?: string; previewFaults?: boolean },
): string {
    const revText = meta.revision
        ? meta.revision.slice(0, 9)
        : `${meta.baseRevision.slice(0, 9)}..${meta.headRevision.slice(0, 9)}`;
    const hasFaults = summary.faultCount > 0 || Boolean(meta.previewFaults);
    const statusText = hasFaults
        ? `archlens-report check found ${summary.faultCount} fault${summary.faultCount === 1 ? '' : 's'} for ${revText}:`
        : `archlens-report check passed for ${revText}:`;

    const arrowTotal = sumArrowOrPort(summary.arrows);
    const portTotal = sumArrowOrPort(summary.ports);
    const frameBreakdown = formatFrameBreakdown(summary.frameAccesses);

    const items: string[] = [
        '<li><b>count scope:</b> drawn picture elements and declared frame accesses in this report; not a source census</li>',
        `<li><b>arrows (${arrowTotal}):</b> drawn arrows across report pictures; ${esc(formatBreakdown(summary.arrows))}</li>`,
        `<li><b>ports (${portTotal}):</b> declared input/output ports on drawn boxes; ${esc(formatBreakdown(summary.ports))}</li>`,
    ];
    if (frameBreakdown) {
        const frameTotal = FRAME_LEVELS.reduce((sum, k) => sum + (summary.frameAccesses[k] ?? 0), 0);
        items.push(
            `<li><b>frame accesses (${frameTotal}):</b> declared read/write entries; ${esc(frameBreakdown)}</li>`,
        );
    }
    items.push(
        `<li><b>omitted links between drawn boxes:</b> ${summary.omittedLinkCount} (resolved link records only)</li>`,
    );
    items.push(
        `<li><b>faults:</b> <span${hasFaults ? ' class="fault"' : ''}>${summary.faultCount}</span> (in this report model)</li>`,
    );
    if (summary.notCheckedReasons.length) {
        items.push(`<li><b>not-checked reasons:</b> ${esc(summary.notCheckedReasons.join('; '))}</li>`);
    }
    if (summary.authoredLabelsPresent) {
        items.push(`<li><span class="au">authored</span>authored prose and labels are unverified text</li>`);
    }

    return `<footer class="report-footer"><p class="hint${hasFaults ? ' fault' : ''}">${esc(statusText)}</p><ul class="hint report-proof-counts">${items.join('')}</ul></footer>`;
}

/** Renders exact proof-count footer lines for `report.txt`. */
export function renderFooterText(
    summary: ReportProofSummary,
    meta: { baseRevision: string; headRevision: string; revision?: string; previewFaults?: boolean },
): string[] {
    const revText = meta.revision
        ? meta.revision.slice(0, 9)
        : `${meta.baseRevision.slice(0, 9)}..${meta.headRevision.slice(0, 9)}`;
    const hasFaults = summary.faultCount > 0 || Boolean(meta.previewFaults);
    const header = hasFaults
        ? `check found ${summary.faultCount} fault${summary.faultCount === 1 ? '' : 's'} for ${revText}`
        : `check passed for ${revText}`;

    const arrowTotal = sumArrowOrPort(summary.arrows);
    const portTotal = sumArrowOrPort(summary.ports);
    const frameBreakdown = formatFrameBreakdown(summary.frameAccesses);
    const out = [
        header,
        '  count scope: drawn picture elements and declared frame accesses in this report; not a source census',
        `  arrows (${arrowTotal}): drawn arrows across report pictures; ${formatBreakdown(summary.arrows)}`,
        `  ports (${portTotal}): declared input/output ports on drawn boxes; ${formatBreakdown(summary.ports)}`,
    ];
    if (frameBreakdown) {
        const frameTotal = FRAME_LEVELS.reduce((sum, k) => sum + (summary.frameAccesses[k] ?? 0), 0);
        out.push(`  frame accesses (${frameTotal}): declared read/write entries; ${frameBreakdown}`);
    }
    out.push(`  omitted links between drawn boxes: ${summary.omittedLinkCount} (resolved link records only)`);
    out.push(`  faults: ${summary.faultCount} (in this report model)`);
    if (summary.notCheckedReasons.length) {
        out.push(`  not-checked reasons: ${summary.notCheckedReasons.join('; ')}`);
    }
    if (summary.authoredLabelsPresent) {
        out.push('  authored prose/labels: present (unverified text)');
    }
    return out;
}
