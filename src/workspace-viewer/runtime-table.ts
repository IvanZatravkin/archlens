// @feature workspace-review-viewer

import { button, element as el } from '../atlas-viewer/dom';
import type { ReviewViewsData } from '../review/model';
import type { RuntimeLandingFact, RuntimeRouteFact } from '../runtime/model';
import { folderOf } from '../workspace/folders';
import { fillForSelfMs, fmtMs, fmtShare, heatColor, landingDisplayLabel, type HeatThresholds } from './runtime-marks';
import { moduleLandings } from './runtime-landings';
import type { RuntimeTip } from './runtime-tips';

// @topic source-map-runtime
export function buildModuleImports(data: ReviewViewsData, folderDepth: number): Set<string> {
    const fileByNodeId = new Map<string, string>();
    for (const n of data.review.nodes) {
        const f = n.after?.file ?? n.file;
        if (f) fileByNodeId.set(n.id, f);
    }
    const links = new Set<string>();
    for (const e of data.review.edges) {
        if (!e.after || e.after.kind === 'type-import' || e.after.kind === 'type-reference') continue;
        const sf = fileByNodeId.get(e.source);
        const tf = fileByNodeId.get(e.target);
        if (!sf || !tf) continue;
        const sm = folderOf(sf, data, folderDepth);
        const tm = folderOf(tf, data, folderDepth);
        if (sm !== tm) links.add(`${sm}\0${tm}`);
    }
    return links;
}
function renderRuntimeTableHalf(
    heading: string,
    sub: string,
    rows: readonly RuntimeRouteFact[],
    dir: 'out' | 'in',
    emptyMsg: string,
    unused: readonly string[],
    origin: string,
    omittedRoutes: readonly RuntimeRouteFact[],
    showHeat: boolean,
    folderSelfMap: ReadonlyMap<string, number>,
    maxModuleSelfMs: number,
    th: HeatThresholds,
    onOriginChange: (origin: string) => void,
    showTip: RuntimeTip,
    routeTip: (route: RuntimeRouteFact, landing?: RuntimeLandingFact) => string,
): HTMLDivElement {
    const col = el('div', 'ws-rf-tbl-col');
    const h3 = el('h3', 'ws-rf-tbl-h');
    h3.append(document.createTextNode(heading), el('span', 'ws-rf-muted ws-rf-sub', ` ${sub} — ${origin}`));
    col.append(h3);

    const table = el('table', 'ws-rf-tbl');
    const thead = el('thead');
    const htr = el('tr');
    for (const h of ['Module', 'Time', 'ms', 'Import?', 'Top places']) {
        htr.append(el('th', h === 'ms' ? 'num' : '', h));
    }
    thead.append(htr);
    const tbody = el('tbody');

    const omitted = omittedRoutes.filter((r) =>
        dir === 'out' ? r.callerFolder === origin : r.calleeFolder === origin,
    );
    if (omitted.length) {
        const tr = el('tr');
        const td = el('td', 'ws-rf-muted', `Measured routes below 0.5 ms are omitted (${omitted.length}).`);
        td.colSpan = 5;
        tr.append(td);
        tbody.append(tr);
    }

    if (rows.length === 0 && unused.length === 0 && omitted.length === 0) {
        const tr = el('tr');
        const td = el('td', 'ws-rf-muted', emptyMsg);
        td.colSpan = 5;
        tr.append(td);
        tbody.append(tr);
    } else {
        const maxMs = Math.max(1, ...rows.map((r) => r.unionMs));
        for (const r of rows) {
            const targetMod = dir === 'out' ? r.calleeFolder : r.callerFolder;
            const tr = el('tr');
            tr.dataset.rfTableRow = `${dir}:${targetMod}`;

            const modTd = el('td');
            if (showHeat) {
                const dot = el('span', 'ws-rf-heat-dot');
                const sm = folderSelfMap.get(targetMod) ?? 0;
                dot.style.background = fillForSelfMs(sm, maxModuleSelfMs);
                dot.title = `Self time inside ${targetMod}: ${fmtMs(sm)}`;
                modTd.append(dot);
            }
            modTd.append(button(targetMod, () => onOriginChange(targetMod), 'ws-rf-mod-btn'));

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

            tr.append(modTd, barTd, msTd, impTd, placesTd);
            showTip(tr, () => routeTip(r));
            tbody.append(tr);
        }

        for (const m of unused.slice(0, 10)) {
            const tr = el('tr', 'ws-rf-unused-row');
            const modTd = el('td');
            modTd.append(button(m, () => onOriginChange(m), 'ws-rf-mod-btn ws-rf-muted'));
            const barTd = el('td');
            const msTd = el('td', 'num ws-rf-muted', '0');
            const impTd = el('td', 'ws-rf-muted', 'yes');
            const placesTd = el('td', 'ws-rf-muted', 'imported, no time seen');
            tr.append(modTd, barTd, msTd, impTd, placesTd);
            tbody.append(tr);
        }
    }

    table.append(thead, tbody);
    col.append(table);
    return col;
}

// @topic viewer-dom-inspection
export function renderSortedTable(
    origin: string,
    outRoutes: readonly RuntimeRouteFact[],
    inRoutes: readonly RuntimeRouteFact[],
    measuredRoutes: readonly RuntimeRouteFact[],
    omittedRoutes: readonly RuntimeRouteFact[],
    moduleImports: ReadonlySet<string>,
    showHeat: boolean,
    showUnusedImports: boolean,
    folderSelfMap: ReadonlyMap<string, number>,
    folderShareMap: ReadonlyMap<string, number>,
    maxModuleSelfMs: number,
    th: HeatThresholds,
    onOriginChange: (origin: string) => void,
    showTip: RuntimeTip,
    routeTip: (route: RuntimeRouteFact, landing?: RuntimeLandingFact) => string,
    leftHost: HTMLElement,
): void {
    const container = el('div', 'ws-rf-tbl-wrap');
    const grid = el('div', 'ws-rf-tbl-grid');

    const outSet = new Set(measuredRoutes.filter((r) => r.callerFolder === origin).map((r) => r.calleeFolder));
    const inSet = new Set(measuredRoutes.filter((r) => r.calleeFolder === origin).map((r) => r.callerFolder));
    const unusedOut: string[] = [];
    const unusedIn: string[] = [];
    if (showUnusedImports) {
        for (const pair of moduleImports) {
            const sep = pair.indexOf('\0');
            const a = pair.slice(0, sep);
            const b = pair.slice(sep + 1);
            if (a === origin && !outSet.has(b)) unusedOut.push(b);
            if (b === origin && !inSet.has(a)) unusedIn.push(a);
        }
        unusedOut.sort();
        unusedIn.sort();
    }

    grid.append(
        renderRuntimeTableHalf(
            'Sends time to',
            '(calls it makes)',
            outRoutes,
            'out',
            'No runtime callees seen',
            unusedOut,
            origin,
            omittedRoutes,
            showHeat,
            folderSelfMap,
            maxModuleSelfMs,
            th,
            onOriginChange,
            showTip,
            routeTip,
        ),
        renderRuntimeTableHalf(
            'Receives time from',
            '(calls it gets)',
            inRoutes,
            'in',
            'No runtime callers seen',
            unusedIn,
            origin,
            omittedRoutes,
            showHeat,
            folderSelfMap,
            maxModuleSelfMs,
            th,
            onOriginChange,
            showTip,
            routeTip,
        ),
    );

    const selfMs = folderSelfMap.get(origin) ?? 0;
    const selfShare = folderShareMap.get(origin) ?? 0;
    const foot = el(
        'p',
        'ws-rf-tbl-foot',
        `Time spent inside ${origin} itself (own code on top of the stack): ${fmtMs(selfMs)} (${fmtShare(selfShare)} of captured stack time). Times overlap between rows and do not add up.`,
    );

    container.append(grid, foot);
    leftHost.replaceChildren(container);
}
