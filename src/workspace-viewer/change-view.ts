import { button, element as el } from '../atlas-viewer/dom';
import { buildChangeView, type ChangeViewModel } from '../review/change-view';
import type {
    ChangeFlowsModel,
    ChangeObservationsModel,
    FlowAnchor,
    FlowArrowMark,
    FlowBoxMark,
    FlowCertainty,
    FlowInspectTarget,
    FlowLaneModel,
    FlowOrigin,
    FlowSide,
    RejectedFlowsNotice,
    ReviewViewsData,
} from '../review/model';
import { routeRectangles } from '../review/orthogonal';
import type { Inspect } from '../review-viewer/inspection';

const NS = 'http://www.w3.org/2000/svg';
const NODE_WIDTH = 142;
const HOP_WIDTH = 92;
const LABEL_SIZE = 12;
const MIN_LABEL_SIZE = 10;

const ORIGIN_LABEL: Record<FlowOrigin, string> = {
    'decision-ir': 'DECISION IR',
    'execution-ir': 'EXECUTION IR',
    'source-text': 'SOURCE TEXT',
};

const badgeSpan = (text: string, cls: string) => el('span', `ws-flow-badge ${cls}`, text);
const originClass = (origin: FlowOrigin) =>
    origin === 'decision-ir' ? 'origin-dec' : origin === 'execution-ir' ? 'origin-exe' : 'origin-src';
const certaintyClass = (certainty: FlowCertainty) => `cert-${certainty}`;

function codeEl<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    cls: string,
    text: string,
    codeKind: string,
): HTMLElementTagNameMap[K] {
    const node = el(tag, cls, text);
    node.dataset.codeDerived = 'true';
    node.dataset.codeKind = codeKind;
    return node;
}

function authoredCaption(title: string, subtitle?: string): HTMLElement {
    const cap = el('div', 'ws-flow-authored-caption');
    cap.dataset.authored = 'true';
    cap.append(badgeSpan('AUTHORED', 'authored'), el('span', 'ws-flow-caption-title', title));
    if (subtitle) cap.append(el('span', 'ws-flow-caption-sub', subtitle));
    return cap;
}

function applySourceData(btn: HTMLElement, file?: string, line?: number, side?: 'base' | 'head') {
    if (!file || line === undefined) return;
    btn.dataset.sourceFile = file;
    btn.dataset.sourceLine = String(line);
    if (side) btn.dataset.side = side;
    btn.title = `${file}:${line}`;
}

function appendCodePreview(container: HTMLElement, text: string, codeKind: string): HTMLElement | undefined {
    const lines = text.split('\n');
    const long = lines.length > 2 || text.length > 140;
    const preview = long ? (lines[0]!.length > 120 ? lines[0]!.slice(0, 120) : lines[0]!) : text;
    container.append(codeEl('code', 'ws-flow-code-preview', preview, codeKind));
    if (!long) return undefined;
    const fold = el('details', 'ws-flow-code-fold');
    const extra = lines.length > 1 ? `+${lines.length - 1} lines` : `+${text.length - 120} chars`;
    const sum = el('summary', '', `Expand code (${extra})`);
    sum.dataset.flowChrome = 'true';
    fold.append(sum, codeEl('code', 'ws-flow-code-full', text, codeKind));
    return fold;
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

function renderRejectedBanner(rejected: RejectedFlowsNotice): HTMLElement {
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

function renderAnchorChip(anchor: FlowAnchor, inspect: Inspect): HTMLElement {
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

function renderBoxMark(box: FlowBoxMark, side: 'base' | 'head', inspect: Inspect): HTMLElement {
    const card = el('article', `ws-flow-box ${box.variant ?? 'default'} ${certaintyClass(box.certainty)}`);
    card.dataset.markId = box.id;
    card.dataset.origin = box.origin;
    card.dataset.certainty = box.certainty;
    card.dataset.side = side;

    card.append(authoredCaption(box.title, box.subtitle));

    const head = el('div', 'ws-flow-box-head');
    const main = button('', () => box.inspect && inspect(box.inspect), 'ws-flow-box-main');
    main.disabled = !box.inspect;

    let extraFold: HTMLElement | undefined;
    if (box.symbol) {
        const titleLine = el('div', 'ws-flow-code-row');
        titleLine.append(
            codeEl('span', 'ws-flow-code-kind', box.symbol.kind, 'kind'),
            codeEl('strong', 'ws-flow-code-name', box.symbol.name, 'symbol'),
        );
        main.append(titleLine);
        if (box.symbol.signature) {
            if (!box.symbol.signature.includes('\n') && box.symbol.signature.length <= 90) {
                main.append(codeEl('code', 'ws-flow-code-sig', box.symbol.signature, 'sig'));
            } else {
                const fold = el('details', 'ws-flow-code-fold');
                const sum = el('summary', '', `Signature (${box.symbol.signature.length} chars)`);
                sum.dataset.flowChrome = 'true';
                fold.append(sum, codeEl('code', 'ws-flow-code-full', box.symbol.signature, 'sig'));
                extraFold = fold;
            }
        }
    } else if (box.sourceLine) {
        const lineWrap = el('div', 'ws-flow-arrow-code');
        extraFold = appendCodePreview(lineWrap, box.sourceLine, 'source');
        main.append(lineWrap);
    }

    head.append(main);
    if (box.location) {
        const loc = box.location;
        const locTarget: FlowInspectTarget = box.nodeId
            ? {
                  kind: 'decision-evidence',
                  id: box.nodeId,
                  label: box.symbol?.name ?? box.title,
                  [side === 'base' ? 'before' : 'after']: {
                      file: loc.file,
                      line: loc.line,
                      endLine: loc.endLine ?? loc.line,
                      column: 1,
                  },
              }
            : (box.inspect ?? { kind: 'file', path: loc.file });
        const locBtn = codeEl('button', 'ws-flow-loc-btn', `${loc.file}:${loc.line}`, 'loc');
        locBtn.type = 'button';
        locBtn.addEventListener('click', () => inspect(locTarget));
        applySourceData(locBtn, loc.file, loc.line, side);
        head.append(locBtn);
    }
    card.append(head);
    if (extraFold) card.append(extraFold);

    const meta = el('div', 'ws-flow-meta');
    meta.dataset.flowChrome = 'true';
    if (!box.symbol && box.sourceLine) meta.append(badgeSpan('source line', 'origin-src'));
    if (box.unresolvedReason) {
        const unres = badgeSpan('unresolved anchor', 'unresolved');
        unres.dataset.unresolvedAnchor = 'true';
        meta.append(unres, el('span', 'ws-flow-unresolved-reason', box.unresolvedReason));
    } else {
        meta.append(
            badgeSpan(ORIGIN_LABEL[box.origin], originClass(box.origin)),
            badgeSpan(box.certainty, certaintyClass(box.certainty)),
        );
    }
    card.append(meta);
    return card;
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

function renderArrowMark(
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

function renderFlowLane(lane: FlowLaneModel, executionEntryRequired: boolean, inspect: Inspect): HTMLElement {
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

function renderFlowsSection(flowsModel: ChangeFlowsModel, inspect: Inspect): HTMLElement {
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

function renderEvidencePicker(observations: ChangeObservationsModel, inspect: Inspect): HTMLElement {
    const host = el('section', 'ws-evidence-picker');
    host.setAttribute('aria-label', 'Hidden IR observations');
    const head = el('div', 'ws-picker-head');
    head.append(el('h2', '', 'Hidden IR observations'));
    if (observations.executionEntryRequired) head.append(badgeSpan('execution entries not configured', 'gap-badge'));
    host.append(
        head,
        el(
            'p',
            'muted',
            'Bounded index of captured calls, static property observations, off-route collaborator signatures, and changed non-code artifacts. Click any item to inspect source.',
        ),
    );

    const query = el('input');
    query.type = 'search';
    query.placeholder = 'Filter file, symbol, property, or call syntax';
    query.setAttribute('aria-label', 'Filter hidden IR observations');

    type GroupKey = 'calls' | 'props' | 'sigs' | 'artifacts';
    type TabKey = 'all' | GroupKey;
    let group: TabKey = 'all';
    const limits: Record<GroupKey, number> = { calls: 6, props: 6, sigs: 6, artifacts: 6 };
    const tabs = el('div', 'ws-picker-tabs');
    const body = el('div', 'ws-picker-body');
    const tabBtns = new Map<TabKey, HTMLButtonElement>();
    const totalAll =
        observations.callsAndOps.total +
        observations.staticObservations.total +
        observations.collaboratorSignatures.total +
        observations.nonCodeArtifacts.total;
    for (const [id, label, count] of [
        ['all', 'All', totalAll],
        ['calls', 'Calls & ops', observations.callsAndOps.total],
        ['props', 'Static observations', observations.staticObservations.total],
        ['sigs', 'Collaborator signatures', observations.collaboratorSignatures.total],
        ['artifacts', 'Docs, tests & scripts', observations.nonCodeArtifacts.total],
    ] as Array<[TabKey, string, number]>) {
        const b = button(`${label} (${count})`, () => ((group = id), draw()), 'ws-picker-tab');
        tabBtns.set(id, b);
        tabs.append(b);
    }
    const controls = el('div', 'ws-picker-controls');
    controls.append(tabs, query);
    host.append(controls, body);

    const pickerItem = (
        badges: Array<[string, string]>,
        title: string,
        locText: string | undefined,
        codes: Array<[string, string]>,
        target: FlowInspectTarget,
        src?: { file: string; line: number; side: FlowSide },
        sub?: [string, string],
    ) => {
        const btn = button('', () => inspect(target), 'ws-picker-item');
        if (src) applySourceData(btn, src.file, src.line, src.side);
        const top = el('div', 'ws-picker-item-top');
        for (const [t, cls] of badges) top.append(badgeSpan(t, cls));
        top.append(el('strong', '', title));
        if (locText) top.append(el('span', 'ws-flow-loc-text', locText));
        btn.append(top);
        for (const [cls, text] of codes) btn.append(el('code', cls, text));
        if (sub) btn.append(el('span', sub[0], sub[1]));
        return btn;
    };

    const draw = () => {
        for (const [id, b] of tabBtns) b.classList.toggle('active', id === group);
        const needle = query.value.trim().toLowerCase();
        const has = (...parts: Array<string | undefined>) =>
            !needle || parts.some((p) => p?.toLowerCase().includes(needle));
        body.replaceChildren();
        const groups: Array<{
            key: GroupKey;
            title: string;
            total: number;
            rows: Array<{ hit: boolean; node: () => HTMLElement }>;
        }> = [
            {
                key: 'calls',
                title: 'Calls and message/write operations',
                total: observations.callsAndOps.total,
                rows: observations.callsAndOps.items.map((x) => ({
                    hit: has(x.ownerName, x.text, x.location.file, x.kind),
                    node: () =>
                        pickerItem(
                            [
                                [x.side === 'base' ? 'Before' : 'After', x.side],
                                [x.kind, 'origin-dec'],
                                [x.certainty, certaintyClass(x.certainty)],
                            ],
                            x.ownerName,
                            `${x.location.file}:${x.location.line}`,
                            [['', x.text]],
                            x.inspect,
                            { file: x.location.file, line: x.location.line, side: x.side },
                            x.bindings?.length
                                ? [
                                      'ws-picker-item-sub',
                                      x.bindings
                                          .map((b) => `${b.parameter}=${b.value ?? 'binding unavailable'}`)
                                          .join(' · '),
                                  ]
                                : x.bindingUnavailableReason
                                  ? ['ws-flow-binding-unavail', `binding unavailable · ${x.bindingUnavailableReason}`]
                                  : undefined,
                        ),
                })),
            },
            {
                key: 'props',
                title: 'Static property observations',
                total: observations.staticObservations.total,
                rows: observations.staticObservations.items.map((x) => ({
                    hit: has(x.ownerName, x.propertyPath, x.location.file),
                    node: () =>
                        pickerItem(
                            [
                                [x.side === 'base' ? 'Before' : 'After', x.side],
                                ['static observation', 'static-obs'],
                            ],
                            x.ownerName,
                            `${x.location.file}:${x.location.line}`,
                            [['', x.propertyPath]],
                            x.inspect,
                            { file: x.location.file, line: x.location.line, side: x.side },
                        ),
                })),
            },
            {
                key: 'sigs',
                title: 'Off-route collaborator signature deltas',
                total: observations.collaboratorSignatures.total,
                rows: observations.collaboratorSignatures.items.map((x) => ({
                    hit: has(x.name, x.file, x.beforeSignature, x.afterSignature),
                    node: () => {
                        const codes: Array<[string, string]> = [];
                        if (x.beforeSignature) codes.push(['remove', `− ${x.beforeSignature}`]);
                        if (x.afterSignature) codes.push(['add', `+ ${x.afterSignature}`]);
                        return pickerItem(
                            [
                                [x.status, x.status],
                                [
                                    x.signatureStatus === 'unavailable'
                                        ? 'signature unavailable'
                                        : `signature ${x.signatureStatus}`,
                                    x.signatureStatus === 'unavailable' ? 'unresolved' : 'origin-dec',
                                ],
                            ],
                            x.name,
                            `${x.file}:${x.location.line}`,
                            codes,
                            x.inspect,
                            { file: x.location.file, line: x.location.line, side: x.location.side },
                        );
                    },
                })),
            },
            {
                key: 'artifacts',
                title: 'Changed docs, tests, scripts & other artifacts',
                total: observations.nonCodeArtifacts.total,
                rows: observations.nonCodeArtifacts.items.map((x) => ({
                    hit: has(x.path, x.previousPath, x.kindLabel, x.category),
                    node: () =>
                        pickerItem(
                            [
                                [x.status, x.status],
                                [x.kindLabel, 'origin-src'],
                            ],
                            x.path,
                            undefined,
                            [],
                            x.inspect,
                            undefined,
                            x.previousPath ? ['ws-picker-item-sub', `Renamed from ${x.previousPath}`] : undefined,
                        ),
                })),
            },
        ];

        for (const g of groups) {
            if (group !== 'all' && group !== g.key) continue;
            const filtered = g.rows.filter((r) => r.hit);
            const shown = filtered.slice(0, limits[g.key]);
            const sec = el('section', 'ws-picker-group');
            sec.dataset.pickerGroup = g.key;
            sec.append(
                el(
                    'h3',
                    '',
                    `${g.title} (${shown.length} shown of ${filtered.length}${filtered.length !== g.total ? ` filtered / ${g.total} captured` : ''})`,
                ),
            );
            if (!filtered.length) {
                sec.append(el('p', 'muted', 'No matching items in this group.'));
            } else {
                const list = el('div', 'ws-picker-list');
                for (const r of shown) list.append(r.node());
                sec.append(list);
                if (filtered.length > shown.length) {
                    sec.append(
                        button(
                            `Show more (${filtered.length - shown.length} remaining)`,
                            () => ((limits[g.key] += 12), draw()),
                            'text-button',
                        ),
                    );
                }
            }
            body.append(sec);
        }
    };

    query.oninput = draw;
    draw();
    return host;
}

export function changeView(data: ReviewViewsData, inspect: Inspect) {
    const model = buildChangeView(data);
    const host = el('section', 'ws-change');
    const route = el('section', 'ws-change-route');
    const cues = el('aside', 'ws-change-cues');
    route.append(el('h2', '', 'Before / after static route'));

    const hasUsableFlows = model.flows.usable && model.flows.flows.length > 0;
    host.dataset.flowsFirst = String(hasUsableFlows);

    if (model.flows.rejected) {
        host.append(renderRejectedBanner(model.flows.rejected));
    }
    if (hasUsableFlows) {
        host.append(renderFlowsSection(model.flows, inspect));
    }
    host.append(route, cues);

    const tracks = model.route.lanes.map((lane) => routeLane(lane, model.route.entry, inspect));
    route.append(...tracks.map((track) => track.host));
    const needed = Math.max(
        ...model.route.lanes.map(
            (lane) => lane.nodes.length * NODE_WIDTH + (lane.hops.length + (lane.inline?.length ?? 0)) * HOP_WIDTH,
        ),
    );
    const draw = () => {
        if (!host.clientWidth) return;
        host.dataset.direction =
            route.clientWidth - 16 < (needed * MIN_LABEL_SIZE) / LABEL_SIZE ? 'vertical' : 'horizontal';
        for (const track of tracks) track.draw();
    };
    const observer = new ResizeObserver(draw);
    observer.observe(route);
    for (const track of tracks) observer.observe(track.track);

    const configs = el('section', 'ws-change-configs');
    configs.append(el('h3', '', 'Config and manifest text'));
    if (!model.configs.length) configs.append(el('p', 'muted', 'No changed config or manifests in this capture.'));
    const artifacts = new Map(data.artifacts.map((artifact) => [artifact.path, artifact]));
    for (const cue of model.configs) {
        const target = { kind: 'file', path: cue.path } as const;
        const card = button('', () => inspect(target), 'ws-change-config');
        card.append(el('strong', '', cue.path));
        const artifact = artifacts.get(cue.path)!;
        const onDemand =
            cue.missing &&
            data.workspace?.lazy &&
            !artifact.presenceUncertain &&
            [artifact.before, artifact.after].every((entry) => !entry || entry.availability === 'embedded');
        card.dataset.missing = String(cue.missing && !onDemand);
        if (onDemand) card.append(el('span', 'muted', 'Open captured text diff'));
        else if (cue.missing) card.append(el('span', 'warning', 'Captured source unavailable'));
        else {
            const sample = cue.diff?.rows.find((row) => row.kind !== 'same');
            if (sample)
                card.append(
                    el(
                        'code',
                        sample.kind,
                        `${sample.after ?? sample.before} ${sample.kind === 'add' ? '+' : '−'} ${sample.text}`,
                    ),
                );
            else card.append(el('span', 'muted', 'No captured line changes'));
            if (cue.json && !cue.json.error)
                card.append(el('span', 'muted', `${cue.json.changes.length} JSON value changes`));
        }
        configs.append(card);
    }

    const boundaries = el('section', 'ws-change-boundaries');
    boundaries.append(el('h3', '', 'New and cut static boundaries'));
    if (!model.boundaries.length) boundaries.append(el('p', 'muted', 'No new or cut boundary pairs.'));
    for (const pair of model.boundaries) {
        const card = el('article', 'ws-change-boundary');
        const status = pair.side === 'head' ? 'added' : 'removed';
        card.append(el('strong', status, `${pair.side === 'head' ? 'New' : 'Cut'} · ${pair.from} → ${pair.to}`));
        const kinds = el('div', 'ws-change-kinds');
        for (const { kind, relationships, sample } of pair.kinds) {
            const label = `${kind} · ${relationships}`;
            kinds.append(
                sample.location
                    ? siteButton(label, sample, inspect, 'text-button')
                    : el('span', 'muted', label + ' · site unavailable'),
            );
        }
        card.append(kinds);
        boundaries.append(card);
    }
    cues.append(configs, boundaries);

    if (!hasUsableFlows) {
        host.append(renderEvidencePicker(model.flows.observations, inspect));
    }

    return { host, dispose: () => observer.disconnect() };
}

function siteButton(
    label: string,
    site:
        | ChangeViewModel['route']['lanes'][number]['hops'][number]
        | ChangeViewModel['boundaries'][number]['kinds'][number]['sample'],
    inspect: Inspect,
    style: string,
) {
    const b = button(label, () => inspect({ kind: 'edge', id: site.id, revision: site.side, site: site.site }), style);
    if (site.location) {
        b.dataset.sourceFile = site.location.file;
        b.dataset.sourceLine = String(site.location.line);
        b.title = `${site.location.file}:${site.location.line}`;
    }
    return b;
}

type Lane = ChangeViewModel['route']['lanes'][number];

function gapButton(gap: Lane['gaps'][number], side: Lane['side'], label: string, inspect: Inspect) {
    const loc = { file: gap.file, line: gap.line, endLine: gap.line, column: 1 };
    const pick = button(
        label,
        () =>
            inspect({
                kind: 'decision-evidence',
                id: gap.node,
                label: gap.kind,
                [side === 'base' ? 'before' : 'after']: loc,
            }),
        'ws-change-gap',
    );
    pick.dataset.sourceFile = gap.file;
    pick.dataset.sourceLine = String(gap.line);
    pick.title = gap.detail;
    return pick;
}

function nodeButton(node: Lane['nodes'][number], inspect: Inspect, style: string) {
    const pick = button('', () => inspect({ kind: 'change-node', id: node.id }), style);
    pick.dataset.sourceFile = node.location.file;
    pick.dataset.sourceLine = String(node.location.line);
    return pick;
}

function routeLane(lane: ChangeViewModel['route']['lanes'][number], entry: string | undefined, inspect: Inspect) {
    const host = el('section', 'ws-change-lane');
    const track = el('div', 'ws-change-track');
    const boxes = new Map<string, HTMLButtonElement>();
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    track.append(svg);
    host.append(el('h3', '', lane.side === 'base' ? 'Before' : 'After'), track);
    if (!lane.nodes.length)
        track.append(
            el('p', 'muted', entry ? 'No captured production entry in this revision.' : 'No route in this capture.'),
        );
    for (const [i, node] of lane.nodes.entries()) {
        const hop = lane.hops[i - 1];
        if (hop)
            track.append(siteButton(`${hop.kind} · ${hop.presence}`, hop, inspect, 'ws-change-hop ' + hop.presence));
        const box = nodeButton(node, inspect, 'ws-change-box ' + node.status);
        box.append(el('strong', '', node.label), el('span', 'muted', node.area));
        boxes.set(node.id, box);
        track.append(box);
        for (const gap of lane.inline?.filter((g) => g.node === node.id) ?? []) {
            const name = gap.detail.split(' — ')[0];
            const pick = gapButton(gap, lane.side, `Gap · ${name}`, inspect);
            pick.classList.add('ws-change-inline-gap', 'warning');
            track.append(pick);
        }
    }
    if (lane.continuation) {
        const { entry, constructions, verifiedBinding } = lane.continuation;
        const section = el('section', 'ws-change-segment');
        const title = nodeButton(entry, inspect, 'text-button');
        title.textContent = entry.label;
        section.append(
            el(
                'strong',
                '',
                verifiedBinding ? 'Entry named by captured Worker URL' : 'Possible worker entry · bindings unverified',
            ),
            title,
        );
        if (constructions.length) {
            section.append(el('span', 'muted', 'Static construction sites in this file'));
            for (const site of constructions) section.append(siteButton(site.label, site, inspect, 'text-button'));
        }
        host.append(section);
    }
    if (lane.retained?.length) {
        const retained = el('section', 'ws-change-retained muted');
        retained.append(el('strong', '', 'Retained from Before'));
        for (const site of lane.retained)
            retained.append(siteButton(`${site.kind} · ${site.label}`, site, inspect, 'text-button'));
        host.append(retained);
    }
    if (lane.gaps.length) {
        const gaps = el('div', 'ws-change-gaps');
        gaps.setAttribute('aria-label', 'Unresolved sites in route files');
        const groups = new Map<string, typeof lane.gaps>();
        for (const gap of lane.gaps) {
            const sites = groups.get(gap.kind) ?? [];
            sites.push(gap);
            groups.set(gap.kind, sites);
        }
        for (const [kind, sites] of groups) {
            const group = el('details', 'ws-change-gap-group');
            group.append(el('summary', 'warning', `${kind} · ${sites.length}`));
            const list = el('div', 'ws-change-gap-list');
            for (const gap of sites)
                list.append(gapButton(gap, lane.side, `${gap.file}:${gap.line} · ${gap.detail}`, inspect));
            group.append(list);
            gaps.append(group);
        }
        host.append(gaps);
    }
    const draw = () => {
        const frame = track.getBoundingClientRect();
        if (!frame.width || !lane.hops.length) return;
        svg.setAttribute('viewBox', `0 0 ${frame.width} ${frame.height}`);
        const links = lane.hops.flatMap((hop) =>
            routeRectangles(
                [hop.source, hop.target].map((id) => {
                    const r = boxes.get(id)!.getBoundingClientRect();
                    return { id, x: r.x - frame.x, y: r.y - frame.y, width: r.width, height: r.height };
                }),
                [hop],
                frame.width,
                frame.height,
            ),
        );
        svg.replaceChildren(
            ...links.map(({ points }) => {
                const line = document.createElementNS(NS, 'polyline');
                line.setAttribute('points', points.map(({ x, y }) => `${x},${y}`).join(' '));
                return line;
            }),
        );
    };
    return { host, track, draw };
}
