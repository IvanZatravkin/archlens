// @feature workspace-review-viewer

import { button, element as el } from '../atlas-viewer/dom';
import type {
    ChangeFlowsModel,
    FlowAnchor,
    FlowArrowMark,
    FlowBoxMark,
    FlowInspectTarget,
    FlowLaneModel,
    RejectedFlowsNotice,
} from '../review/model';
import type { Inspect } from '../review-viewer/inspection';
import {
    appendCodePreview,
    applySourceData,
    authoredCaption,
    badgeSpan,
    certaintyClass,
    codeEl,
    originClass,
    ORIGIN_LABEL,
    renderBoxMark,
} from './change-boxes';

const NS = 'http://www.w3.org/2000/svg';

// @topic viewer-dom-inspection
export function renderRejectedBanner(rejected: RejectedFlowsNotice): HTMLElement {
    const banner = el('section', 'ws-flow-rejected');
    banner.setAttribute('role', 'alert');
    const head = el('div', 'ws-flow-rejected-head');
    head.append(badgeSpan('rejected-flows', 'rejected'), el('strong', '', `Flows file rejected: ${rejected.path}`));
    banner.append(
        head,
        el('p', '', rejected.reason),
        el(
            'div',
            'ws-flow-rejected-meta',
            `Expected base=${rejected.expected.baseRevision} head=${rejected.expected.headRevision} fingerprint=${rejected.expected.fingerprint} · Got base=${rejected.actual.baseRevision ?? 'missing'} head=${rejected.actual.headRevision ?? 'missing'} fingerprint=${rejected.actual.fingerprint ?? 'missing'}`,
        ),
    );
    return banner;
}

function renderArrowSvg(dashed: boolean, bidirectional?: boolean): SVGSVGElement {
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 38');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '38');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('ws-flow-arrow-vec', dashed ? 'inferred' : 'resolved');
    const line = (x1: number, y1: number, x2: number, y2: number) => {
        const l = document.createElementNS(NS, 'line');
        l.setAttribute('x1', String(x1));
        l.setAttribute('y1', String(y1));
        l.setAttribute('x2', String(x2));
        l.setAttribute('y2', String(y2));
        l.setAttribute('stroke-width', '2');
        return l;
    };
    const poly = (pts: string) => {
        const p = document.createElementNS(NS, 'polygon');
        p.setAttribute('points', pts);
        return p;
    };
    if (bidirectional) {
        svg.append(line(8, 4, 8, 31), poly('4,28 8,35 12,28'), line(16, 34, 16, 7), poly('12,10 16,3 20,10'));
    } else {
        svg.append(line(12, 3, 12, 29), poly('7,26 12,35 17,26'));
    }
    return svg;
}

// @topic viewer-dom-inspection
export function renderAnchorChip(anchor: FlowAnchor, inspect: Inspect): HTMLElement {
    if (!anchor.resolved) {
        const chip = el('div', 'ws-flow-anchor-chip unresolved');
        chip.dataset.unresolvedAnchor = 'true';
        chip.dataset.side = anchor.side;
        chip.append(
            badgeSpan('unresolved anchor', 'unresolved'),
            el('code', '', anchor.target || anchor.label),
            ...(anchor.unresolvedReason ? [el('span', 'ws-flow-unresolved-reason', anchor.unresolvedReason)] : []),
        );
        return chip;
    }
    const target: FlowInspectTarget = anchor.inspect ?? { kind: 'file', path: anchor.location?.file ?? anchor.target };
    const chip = button(anchor.label, () => inspect(target), 'ws-flow-anchor-chip resolved');
    applySourceData(chip, anchor.location?.file, anchor.location?.line, anchor.side);
    return chip;
}

function renderUnavailFold(reason: string): HTMLElement {
    const fold = el('details', 'ws-flow-unavail-fold');
    fold.dataset.flowChrome = 'true';
    const sum = el('summary', 'ws-flow-binding-unavail', 'binding unavailable');
    sum.dataset.flowChrome = 'true';
    const detail = el('div', 'ws-flow-unavail-detail', reason);
    detail.dataset.flowChrome = 'true';
    fold.append(sum, detail);
    return fold;
}

function renderBindingArea(arrow: FlowArrowMark): HTMLElement | undefined {
    const hasBound = !!arrow.bindings?.some((b) => b.value !== undefined);
    if (hasBound && arrow.bindings) {
        const wrap = el('div', 'ws-flow-bindings');
        const table = el('table', 'ws-flow-binding-table');
        const thead = el('thead');
        thead.dataset.flowChrome = 'true';
        const hr = el('tr');
        hr.append(el('th', '', 'Param'), el('th', '', 'Argument'), el('th', '', 'Binding'));
        thead.append(hr);
        const tbody = el('tbody');
        for (const b of arrow.bindings) {
            const tr = el('tr');
            const tdParam = el('td');
            tdParam.append(codeEl('code', '', b.parameter, 'param'));
            const tdArg = el('td');
            if (b.argument === '(omitted)' || b.argument === '...spread') {
                const synth = el('span', 'muted', b.argument);
                synth.dataset.flowChrome = 'true';
                tdArg.append(synth);
            } else {
                tdArg.append(codeEl('code', '', b.argument, 'arg'));
            }
            const tdVal = el('td');
            tdVal.dataset.flowChrome = 'true';
            if (b.value !== undefined) {
                tdVal.append(el('code', 'ws-flow-bound-val', b.value));
            } else {
                tdVal.append(renderUnavailFold(b.unavailableReason ?? 'Binding unavailable.'));
            }
            tr.append(tdParam, tdArg, tdVal);
            tbody.append(tr);
        }
        table.append(thead, tbody);
        wrap.append(table);
        return wrap;
    }
    const reason = arrow.bindings?.length
        ? arrow.bindings.map((b) => `${b.parameter}: ${b.unavailableReason ?? 'unavailable'}`).join(' · ')
        : arrow.bindingUnavailableReason;
    return reason ? renderUnavailFold(reason) : undefined;
}

// @topic viewer-dom-inspection
export function renderArrowMark(
    arrow: FlowArrowMark,
    boxesById: ReadonlyMap<string, FlowBoxMark>,
    side: 'base' | 'head',
    executionEntryRequired: boolean,
    inspect: Inspect,
): HTMLElement {
    const backed = !!(arrow.origin && arrow.certainty && arrow.codeText);
    const certCls = arrow.certainty ? certaintyClass(arrow.certainty) : 'unbacked';
    const row = el('div', `ws-flow-arrow-row ${certCls}`);
    row.dataset.markId = arrow.id;
    row.dataset.fromMarkId = arrow.fromMarkId;
    row.dataset.toMarkId = arrow.toMarkId;
    if (arrow.origin) row.dataset.origin = arrow.origin;
    if (arrow.certainty) row.dataset.certainty = arrow.certainty;
    row.dataset.side = side;

    row.append(renderArrowSvg(!backed || arrow.certainty === 'inferred', arrow.bidirectional));

    const card = el('article', `ws-flow-arrow-card ${certCls}`);
    const fromLabel = boxesById.get(arrow.fromMarkId)?.title ?? arrow.fromMarkId;
    const toLabel = boxesById.get(arrow.toMarkId)?.title ?? arrow.toMarkId;
    const endpoints = el('div', 'ws-flow-endpoints', `${fromLabel} → ${toLabel}`);
    endpoints.dataset.flowChrome = 'true';
    card.append(endpoints);

    if (arrow.caption) card.append(authoredCaption(arrow.caption));

    if (!backed) {
        const meta = el('div', 'ws-flow-meta');
        meta.dataset.flowChrome = 'true';
        meta.append(badgeSpan('authored link, no code evidence', 'unbacked'));
        if (arrow.unresolvedReason) {
            const unres = badgeSpan('unresolved anchor', 'unresolved');
            unres.dataset.unresolvedAnchor = 'true';
            meta.append(unres, el('span', 'ws-flow-unresolved-reason', arrow.unresolvedReason));
        }
        if (arrow.callerLocation && arrow.inspect) {
            const loc = arrow.callerLocation;
            const locBtn = button(`${loc.file}:${loc.line}`, () => inspect(arrow.inspect!), 'ws-flow-loc-btn');
            applySourceData(locBtn, loc.file, loc.line, side);
            meta.append(locBtn);
        }
        card.append(meta);
        row.append(card);
        return row;
    }

    const main = button('', () => arrow.inspect && inspect(arrow.inspect), 'ws-flow-arrow-main');
    main.disabled = !arrow.inspect;
    if (arrow.callerLocation) applySourceData(main, arrow.callerLocation.file, arrow.callerLocation.line, side);
    const code = el('div', 'ws-flow-arrow-code');
    const fold = appendCodePreview(code, arrow.codeText!, 'code');
    main.append(code);
    card.append(main);
    if (fold) card.append(fold);

    const foot = el('div', 'ws-flow-meta');
    foot.dataset.flowChrome = 'true';
    foot.append(
        badgeSpan(ORIGIN_LABEL[arrow.origin!], originClass(arrow.origin!)),
        badgeSpan(arrow.certainty!, certCls),
    );
    if (executionEntryRequired && arrow.certainty !== 'resolved') {
        foot.append(badgeSpan('execution entries not configured', 'gap-badge'));
    }
    if (arrow.unresolvedReason) {
        const unres = badgeSpan('unresolved anchor', 'unresolved');
        unres.dataset.unresolvedAnchor = 'true';
        foot.append(unres, el('span', 'ws-flow-unresolved-reason', arrow.unresolvedReason));
    }
    if (arrow.callerLocation) {
        foot.append(
            codeEl('span', 'ws-flow-loc-text', `${arrow.callerLocation.file}:${arrow.callerLocation.line}`, 'loc'),
        );
    }
    card.append(foot);

    const bindingArea = renderBindingArea(arrow);
    if (bindingArea) card.append(bindingArea);

    row.append(card);
    return row;
}

// @topic viewer-dom-inspection
export function renderFlowLane(lane: FlowLaneModel, executionEntryRequired: boolean, inspect: Inspect): HTMLElement {
    const col = el('section', `ws-flow-lane ${lane.side === 'base' ? 'before' : 'after'}`);
    col.dataset.side = lane.side;
    const banner = el('div', `ws-flow-banner ${lane.side === 'base' ? 'before' : 'after'}`);
    banner.append(el('strong', '', lane.side === 'base' ? 'Before' : 'After'));
    if (lane.label) banner.append(el('span', 'ws-flow-lane-label', lane.label));
    col.append(banner);
    if (lane.narrative) {
        const nar = el('div', 'ws-flow-narrative');
        nar.dataset.authored = 'true';
        nar.append(badgeSpan('AUTHORED NARRATIVE', 'authored'), el('p', '', lane.narrative));
        col.append(nar);
    }
    const allAnchors = [...lane.witnessLinks, ...lane.anchors];
    if (allAnchors.length) {
        const anchors = el('div', 'ws-flow-anchors');
        for (const a of allAnchors) anchors.append(renderAnchorChip(a, inspect));
        col.append(anchors);
    }
    const board = el('div', 'ws-flow-board');
    const boardTag = badgeSpan('CODE-DERIVED MARKS', 'board-tag');
    boardTag.dataset.flowChrome = 'true';
    const boardHead = el('div', 'ws-flow-board-head');
    boardHead.append(boardTag);
    const steps = el('div', 'ws-flow-steps');
    const boxesById = new Map(lane.boxes.map((b) => [b.id, b]));
    const rendered = new Set<FlowArrowMark>();
    for (const box of lane.boxes) {
        steps.append(renderBoxMark(box, lane.side, inspect));
        for (const arrow of lane.arrows) {
            if (arrow.fromMarkId !== box.id || rendered.has(arrow)) continue;
            rendered.add(arrow);
            steps.append(renderArrowMark(arrow, boxesById, lane.side, executionEntryRequired, inspect));
        }
    }
    for (const arrow of lane.arrows) {
        if (!rendered.has(arrow))
            steps.append(renderArrowMark(arrow, boxesById, lane.side, executionEntryRequired, inspect));
    }
    board.append(boardHead, steps);
    col.append(board);
    return col;
}

// @topic viewer-dom-inspection
export function renderFlowsSection(flowsModel: ChangeFlowsModel, inspect: Inspect): HTMLElement {
    const host = el('section', 'ws-flows');
    const hero = el('header', 'ws-flows-hero');
    hero.dataset.authored = 'true';
    const meta = el('div', 'ws-flows-meta');
    meta.append(el('span', '', 'Paired Before / After Flows'));
    if (flowsModel.sourcePath) meta.append(el('code', '', flowsModel.sourcePath));
    meta.append(
        flowsModel.executionEntryRequired
            ? badgeSpan('execution entries not configured', 'gap-badge')
            : badgeSpan('execution entries configured', 'origin-exe'),
    );
    hero.append(meta, el('h2', '', flowsModel.title ?? 'Before / after change flows'));
    if (flowsModel.summary) hero.append(el('p', 'ws-flows-summary', flowsModel.summary));
    const legend = el('div', 'ws-flows-legend');
    for (const [text, cls] of [
        ['AUTHORED', 'authored'],
        ['DECISION IR', 'origin-dec'],
        ['EXECUTION IR', 'origin-exe'],
        ['SOURCE TEXT', 'origin-src'],
        ['resolved', 'cert-resolved'],
        ['possible', 'cert-possible'],
        ['inferred (dashed)', 'cert-inferred'],
        ['authored link, no code evidence', 'unbacked'],
    ] as const) {
        legend.append(badgeSpan(text, cls));
    }
    hero.append(legend);
    host.append(hero);
    flowsModel.flows.forEach((flow, idx) => {
        const card = el('section', 'ws-flow-card');
        card.dataset.flowId = flow.id;
        const head = el('header', 'ws-flow-head');
        head.dataset.authored = 'true';
        const row = el('div', 'ws-flow-title-row');
        row.append(el('span', 'ws-flow-num', String(idx + 1).padStart(2, '0')), el('h3', '', flow.title));
        if (flow.concern) row.append(badgeSpan(flow.concern, 'concern'));
        row.append(badgeSpan('AUTHORED FLOW', 'authored'));
        head.append(row);
        if (flow.question) head.append(el('p', 'ws-flow-question', flow.question));
        const grid = el('div', 'ws-flow-grid');
        grid.append(
            renderFlowLane(flow.before, flowsModel.executionEntryRequired, inspect),
            renderFlowLane(flow.after, flowsModel.executionEntryRequired, inspect),
        );
        card.append(head, grid);
        host.append(card);
    });
    return host;
}
