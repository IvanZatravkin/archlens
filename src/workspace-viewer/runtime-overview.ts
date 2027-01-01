// @feature workspace-review-viewer

import { button, element as el } from '../atlas-viewer/dom';
import type { RuntimeFacts, RuntimeLandingFact, RuntimeRouteFact } from '../runtime/model';
import {
    drawStraightArrow,
    fmtCalls,
    fmtMs,
    fmtShare,
    heatColor,
    heatStroke,
    INK,
    landingDisplayLabel,
    lastSegment,
    placeCollisionFreeLabel,
    svgEl,
    type HeatThresholds,
} from './runtime-marks';
import { moduleLandings } from './runtime-landings';
import { labelSingleLevelModules, outlineMinimapModule, prepareMinimapOverlay, regionCenter } from './runtime-minimap';
import type { RuntimeTip } from './runtime-tips';
import type { MinimapTree } from './treemap';

// @topic viewer-dom-inspection
export type RuntimeViewMode = 'table' | 'flow' | 'flow-minimap';

// @topic viewer-dom-inspection
export interface RuntimeHeaderElements {
    header: HTMLDivElement;
    titleEl: HTMLHeadingElement;
    modeButtons: Map<RuntimeViewMode, HTMLButtonElement>;
    originSelect: HTMLSelectElement;
    overviewBtn: HTMLButtonElement;
    heatChk: HTMLInputElement;
    heatLabel: HTMLLabelElement;
    impChk: HTMLInputElement;
    impLabel: HTMLLabelElement;
    legendEl: HTMLDivElement;
}

function headerButton(text: string, className: string): HTMLButtonElement {
    const b = el('button', className, text);
    b.type = 'button';
    return b;
}

// @topic viewer-dom-inspection
export function createRuntimeHeader(
    runtime: RuntimeFacts,
    omittedRoutes: readonly RuntimeRouteFact[],
    omittedTime: string,
    moduleSet: ReadonlySet<string>,
    folderSelfMap: ReadonlyMap<string, number>,
): RuntimeHeaderElements {
    const header = el('div', 'ws-rf-head');
    const titleRow = el('div', 'ws-rf-title-row');
    const titleEl = el('h2', 'ws-rf-title');
    const modeGroup = el('div', 'ws-rf-modes');
    modeGroup.setAttribute('role', 'group');
    modeGroup.setAttribute('aria-label', 'Runtime view representation');
    const modeButtons = new Map<RuntimeViewMode, HTMLButtonElement>();
    for (const [m, label] of [
        ['table', 'Table'],
        ['flow', 'Flow'],
        ['flow-minimap', 'Flow + minimap'],
    ] as const) {
        const b = headerButton(label, 'ws-rf-mode-btn');
        b.dataset.runtimeMode = m;
        modeButtons.set(m, b);
        modeGroup.append(b);
    }
    titleRow.append(titleEl, modeGroup);

    const controlsRow = el('div', 'ws-rf-controls');
    const pickLabel = el('label', 'ws-rf-pick-label', 'Origin ');
    const originSelect = el('select', 'ws-rf-select');
    originSelect.setAttribute('aria-label', 'Runtime origin module');
    const ovOpt = el('option', '', 'Overview (all top routes)');
    ovOpt.value = '@overview';
    originSelect.append(ovOpt);
    const sortedMods = [...moduleSet].sort(
        (a, b) => (folderSelfMap.get(b) ?? 0) - (folderSelfMap.get(a) ?? 0) || a.localeCompare(b),
    );
    for (const m of sortedMods) {
        const opt = el('option', '', m);
        opt.value = m;
        originSelect.append(opt);
    }
    pickLabel.append(originSelect);

    const overviewBtn = headerButton('Overview', 'ws-rf-overview-btn');

    const heatChk = el('input');
    heatChk.type = 'checkbox';
    heatChk.setAttribute('aria-label', 'Show self-time heat');
    const heatLabel = el('label', 'ws-rf-toggle');
    heatLabel.append(heatChk, document.createTextNode('Self-time heat'));

    const impChk = el('input');
    impChk.type = 'checkbox';
    impChk.setAttribute('aria-label', 'Show imports with no measured runtime time');
    const impLabel = el('label', 'ws-rf-toggle');
    impLabel.append(impChk, document.createTextNode('Imports with 0 ms'));

    controlsRow.append(pickLabel, overviewBtn, heatLabel, impLabel);
    const legendEl = el('div', 'ws-rf-legend');
    const qualifications = el('div', 'ws-rf-qualifications');
    for (const line of runtime.statusLines) qualifications.append(el('p', 'ws-rf-muted', line));
    if (omittedRoutes.length) {
        qualifications.append(
            el(
                'p',
                'ws-rf-muted',
                `${omittedRoutes.length} measured route${omittedRoutes.length === 1 ? '' : 's'} (${omittedTime} across routes below 0.5 ms).`,
            ),
        );
    }
    qualifications.hidden = qualifications.childElementCount === 0;
    header.append(titleRow, controlsRow, legendEl, qualifications);
    return { header, titleEl, modeButtons, originSelect, overviewBtn, heatChk, heatLabel, impChk, impLabel, legendEl };
}

// @topic viewer-dom-inspection
export function renderLegend(
    legendEl: HTMLElement,
    th: HeatThresholds,
    isOrigin: boolean,
    mode: RuntimeViewMode,
): void {
    legendEl.replaceChildren();
    const mkItem = (swatchClass: string, text: string) => {
        const span = el('span', 'ws-rf-lg-item');
        span.append(el('span', swatchClass), document.createTextNode(text));
        return span;
    };
    const row1 = el('div', 'ws-rf-lg-row');
    row1.append(
        mkItem('ws-rf-sw ws-rf-sw-high', `Over ${fmtMs(th.high)}`),
        mkItem('ws-rf-sw ws-rf-sw-mid', `${fmtMs(th.mid)}–${fmtMs(th.high)}`),
        mkItem('ws-rf-sw ws-rf-sw-low', `Under ${fmtMs(th.mid)}`),
        mkItem('ws-rf-sw ws-rf-sw-ni', 'Dotted / no import: runs without an import'),
        mkItem('ws-rf-sw ws-rf-sw-width', mode === 'table' ? 'Bar length = time' : 'Width = time (one scale)'),
    );
    legendEl.append(row1);
    if (mode === 'flow-minimap' || (isOrigin && mode === 'flow')) {
        const row2 = el('div', 'ws-rf-lg-row');
        if (mode === 'flow-minimap') {
            row2.append(mkItem('ws-rf-sw ws-rf-sw-fill', 'Folder fill: self time in three grey steps'));
        }
        if (isOrigin) {
            row2.append(
                mkItem('ws-rf-sw ws-rf-sw-start', 'Bold outline + START: chosen origin'),
                mkItem('ws-rf-sw ws-rf-sw-caller', 'Dashed / muted left: callers into origin'),
            );
        } else if (mode === 'flow-minimap') {
            row2.append(mkItem('ws-rf-sw ws-rf-sw-start', 'Straight arrow: selected/hovered (or hottest) route'));
        }
        legendEl.append(row2);
    }
}

// @topic svg-diagram-drawing
export function renderOverviewMinimapOverlay(
    minimapOverlay: SVGGElement,
    minimap: MinimapTree,
    topRoutes: readonly RuntimeRouteFact[],
    hoveredRoute: RuntimeRouteFact | null,
    th: HeatThresholds,
): void {
    const { taken, mmBounds } = prepareMinimapOverlay(minimapOverlay, minimap);
    // Overview mode: keep routes as clean folder outlines; draw ONLY the selected/hovered (or hottest) route with a straight arrow.
    const activeMods = new Set<string>();
    for (const r of topRoutes) {
        activeMods.add(r.callerFolder);
        activeMods.add(r.calleeFolder);
    }
    for (const m of activeMods) {
        outlineMinimapModule(minimapOverlay, minimap, m, 'var(--al-line)', 1.4, '', false);
    }

    const focus = hoveredRoute ?? topRoutes[0] ?? null;
    if (focus) {
        outlineMinimapModule(minimapOverlay, minimap, focus.callerFolder, INK, 3.2, '', false);
        outlineMinimapModule(
            minimapOverlay,
            minimap,
            focus.calleeFolder,
            heatColor(focus.unionMs, th),
            heatStroke(focus.unionMs, th, 3.4),
            '',
            focus.noImport,
        );
        const pa = regionCenter(minimap, focus.callerFolder);
        const pb = regionCenter(minimap, focus.calleeFolder);
        if (pa && pb) {
            const arrowG = svgEl('g', { class: 'ws-rf-mm-focus-arrow' }, minimapOverlay);
            drawStraightArrow(
                arrowG,
                pa,
                pb,
                heatStroke(focus.unionMs, th, 4.5),
                heatColor(focus.unionMs, th),
                focus.noImport,
            );
            placeCollisionFreeLabel(
                minimapOverlay,
                taken,
                `FROM: ${lastSegment(focus.callerFolder)}`,
                pa[0],
                pa[1],
                mmBounds,
                {
                    fs: 11.5,
                    bold: true,
                },
            );
            placeCollisionFreeLabel(
                minimapOverlay,
                taken,
                `TO: ${lastSegment(focus.calleeFolder)}`,
                pb[0],
                pb[1],
                mmBounds,
                {
                    fs: 11.5,
                    bold: true,
                },
            );
        }
    }
    labelSingleLevelModules(minimapOverlay, minimap, taken);
    return;
}

// @topic viewer-dom-inspection
export function renderOverviewList(
    topRoutes: readonly RuntimeRouteFact[],
    omittedRoutes: readonly RuntimeRouteFact[],
    leftHost: HTMLElement,
    onOriginChange: (origin: string | null) => void,
    showTip: RuntimeTip,
    th: HeatThresholds,
    routeTip: (route: RuntimeRouteFact, landing?: RuntimeLandingFact) => string,
    onPreview: (route: RuntimeRouteFact, topRoutes: readonly RuntimeRouteFact[]) => void,
    onClearPreview: (topRoutes: readonly RuntimeRouteFact[]) => void,
): void {
    const wrap = el('div', 'ws-rf-overview-list');
    if (topRoutes.length === 0) {
        wrap.append(
            el(
                'p',
                'ws-rf-muted',
                omittedRoutes.length
                    ? 'No routes meet the 0.5 ms display floor; see the measured-route summary above.'
                    : 'No cross-folder runtime routes measured in this profile window.',
            ),
        );
        leftHost.replaceChildren(wrap);
        return;
    }

    const hottest = topRoutes[0]!;
    const callout = el('div', 'ws-rf-hottest-banner');
    const hotBadge = el('span', 'ws-rf-hot-badge', 'HOTTEST PATH');
    const hotLink = button(
        `${hottest.callerFolder} → ${hottest.calleeFolder}`,
        () => onOriginChange(hottest.callerFolder),
        'ws-rf-mod-btn',
    );
    const hotMeta = el(
        'span',
        'ws-rf-hot-meta',
        `${fmtMs(hottest.unionMs)} (${fmtShare(hottest.share)})${hottest.calls !== null ? ` · ${fmtCalls(hottest.calls)}` : ''}${hottest.noImport ? ' · no import' : ''}`,
    );
    callout.append(hotBadge, hotLink, hotMeta);
    callout.addEventListener('mouseenter', () => {
        onPreview(hottest, topRoutes);
    });
    callout.addEventListener('mouseleave', () => {
        onClearPreview(topRoutes);
    });
    wrap.append(callout);

    const table = el('table', 'ws-rf-tbl ws-rf-ov-tbl');
    const thead = el('thead');
    const htr = el('tr');
    for (const h of ['Route (click to centre)', 'Time', 'ms', 'Import?', 'Top places']) {
        const thEl = el('th', h === 'ms' ? 'num' : '', h);
        htr.append(thEl);
    }
    thead.append(htr);
    const tbody = el('tbody');
    const maxMs = Math.max(1, hottest.unionMs);

    topRoutes.forEach((r, idx) => {
        const tr = el('tr', idx === 0 ? 'ws-rf-hottest-row' : '');
        tr.dataset.rfRoute = `${r.callerFolder}->${r.calleeFolder}`;

        const routeTd = el('td');
        const btn = button(
            `${r.callerFolder} → ${r.calleeFolder}`,
            () => onOriginChange(r.callerFolder),
            'ws-rf-mod-btn',
        );
        routeTd.append(btn);
        if (idx === 0) routeTd.append(el('span', 'ws-rf-inline-hot', 'hottest'));

        const barTd = el('td');
        const bar = el('span', 'ws-rf-bar');
        bar.style.width = `${Math.max(4, Math.round((130 * r.unionMs) / maxMs))}px`;
        bar.style.background = heatColor(r.unionMs, th);
        barTd.append(bar);

        const msTd = el('td', 'num', String(Math.round(r.unionMs)));
        const impTd = el('td');
        impTd.append(r.noImport ? el('span', 'ws-rf-ni-tag', 'no import') : el('span', 'ws-rf-muted', 'yes'));
        const places = moduleLandings(r)
            .slice(0, 2)
            .map((l) => `${landingDisplayLabel(l.folder, r.calleeFolder)} ${fmtMs(l.unionMs)}`)
            .join(', ');
        const placesTd = el('td', 'ws-rf-muted', places);

        tr.append(routeTd, barTd, msTd, impTd, placesTd);
        showTip(tr, () => routeTip(r));
        const preview = () => {
            onPreview(r, topRoutes);
        };
        const clearPreview = () => {
            onClearPreview(topRoutes);
        };
        tr.addEventListener('mouseenter', preview);
        tr.addEventListener('focusin', preview);
        tr.addEventListener('mouseleave', clearPreview);
        tr.addEventListener('focusout', clearPreview);
        tbody.append(tr);
    });

    table.append(thead, tbody);
    wrap.append(table);
    leftHost.replaceChildren(wrap);
}
