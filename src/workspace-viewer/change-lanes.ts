// @feature workspace-review-viewer

import { button, element as el } from '../atlas-viewer/dom';
import type { ChangeViewModel } from '../review/change-view';
import { routeRectangles } from '../review/orthogonal';
import type { Inspect } from '../review-viewer/inspection';

const NS = 'http://www.w3.org/2000/svg';

// @topic viewer-dom-inspection
export function siteButton(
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

// @topic viewer-dom-inspection
export function routeLane(
    lane: ChangeViewModel['route']['lanes'][number],
    entry: string | undefined,
    inspect: Inspect,
    hasNotice: boolean,
) {
    const host = el('section', 'ws-change-lane');
    const track = el('div', 'ws-change-track');
    const boxes = new Map<string, HTMLButtonElement>();
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    track.append(svg);
    host.append(el('h3', '', lane.side === 'base' ? 'Before' : 'After'), track);
    if (!lane.nodes.length) {
        const msg = entry
            ? `No captured production entry in this revision${hasNotice ? ' among the files analyzed' : ''}.`
            : `No route in ${hasNotice ? 'the TypeScript and JavaScript files read' : 'this capture'}.`;
        track.append(el('p', 'muted', msg));
    }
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
