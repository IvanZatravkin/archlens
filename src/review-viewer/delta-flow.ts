// @feature workspace-review-viewer

import { deltaFlow, type DeltaFlowNode } from '../decision/delta-flow';
import type { FlowFunction } from '../decision/model';
import { element as el, button } from '../atlas-viewer/dom';
import type { Inspect } from './inspection';
const NS = 'http://www.w3.org/2000/svg';
function renderDeltaNodes(
    graph: ReturnType<typeof deltaFlow>,
    canvas: HTMLElement,
    nodes: Map<string, HTMLElement>,
    id: string,
    inspect: Inspect,
): void {
    const open = (n: DeltaFlowNode) =>
        inspect({
            kind: 'decision-evidence',
            id,
            label: n.kind === 'condition' ? 'Condition' : 'Operation',
            before: n.before,
            after: n.after,
        });
    for (const n of graph.nodes) {
        const div =
            n.kind === 'entry' || n.kind === 'exit' || n.kind === 'join'
                ? el('div', `delta-block ${n.kind} ${n.status}`)
                : button('', () => open(n), `delta-block ${n.kind} ${n.status}`);
        div.dataset.deltaNode = n.id;
        div.dataset.revisions = n.revisions;
        div.dataset.status = n.status;
        div.setAttribute('aria-label', `${n.status} ${n.kind}: ${n.label}`);
        if (n.status === 'modified' && n.beforeLabel !== n.afterLabel) {
            const prior = el('code', 'old-expression', '− ' + n.beforeLabel),
                after = el('code', 'new-expression', '+ ' + n.afterLabel);
            div.append(prior, after);
        } else {
            const code = el(
                'code',
                '',
                `${n.status === 'added' ? '+ ' : n.status === 'removed' ? '− ' : ''}${n.label}`,
            );
            div.append(code);
        }
        if (n.callback) {
            const c = el('small', 'callback-label', 'callback');
            c.title = 'Callback passed as an argument; not an immediate invocation.';
            div.append(c);
        }
        if (n.terminal) div.append(el('small', 'terminal-label', 'exits'));
        canvas.append(div);
        nodes.set(n.id, div);
    }
}
// @topic viewer-dom-inspection
/** One literal, readable column. Cross/skip edges use exterior rails, never travel through blocks. */
export function renderDeltaFlow(
    a: FlowFunction | undefined,
    b: FlowFunction | undefined,
    id: string,
    inspect: Inspect,
    choice?: string,
): HTMLElement {
    const graph = deltaFlow(a, b, choice),
        host = el('div', 'delta-flow');
    host.dataset.graph = JSON.stringify(graph);
    host.setAttribute('role', 'group');
    host.setAttribute('aria-label', 'Unified control-flow change');
    const legend = el('div', 'delta-legend');
    for (const [status, label] of [
        ['unchanged', '· retained'],
        ['removed', '− removed'],
        ['added', '+ added'],
    ])
        legend.append(el('span', status, label));
    host.append(legend);
    const canvas = el('div', 'delta-canvas'),
        nodes = new Map<string, HTMLElement>();
    const svg = document.createElementNS(NS, 'svg');
    svg.classList.add('delta-wires');
    svg.setAttribute('aria-label', 'Revision-aware flow connections');
    svg.setAttribute('role', 'img');
    canvas.append(svg);
    renderDeltaNodes(graph, canvas, nodes, id, inspect);
    host.append(canvas);
    const note = el('details', 'delta-path-help');
    note.append(
        el('summary', '', 'Path evidence'),
        el(
            'p',
            'small muted',
            'A path must use one revision: retained + removed, or retained + added. Red and green edges must not be combined into an execution. These are static local paths; exceptions and opaque regions are not expanded.',
        ),
    );
    host.append(note);
    let pending = false;
    const draw = () => {
        pending = false;
        if (!canvas.isConnected || !canvas.offsetWidth) return;
        const r = canvas.getBoundingClientRect();
        svg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
        svg.replaceChildren();
        const ids = graph.nodes.map((n) => n.id);
        for (const e of graph.edges) {
            const from = nodes.get(e.source),
                to = nodes.get(e.target);
            if (!from || !to) continue;
            const a = from.getBoundingClientRect(),
                b = to.getBoundingClientRect();
            const ax = a.left + a.width / 2 - r.left,
                ay = a.bottom - r.top,
                bx = b.left + b.width / 2 - r.left,
                by = b.top - r.top;
            const direct = ids.indexOf(e.target) === ids.indexOf(e.source) + 1 && by >= ay && e.arm !== 'false';
            const side = e.status === 'removed' ? 'left' : 'right';
            const x = side === 'left' ? 9 : r.width - 9;
            const sx = side === 'left' ? a.left - r.left : a.right - r.left,
                sy = a.top + a.height / 2 - r.top;
            const d = direct
                ? `M${ax},${ay} V${(ay + by) / 2} H${bx} V${by}`
                : `M${sx},${sy} H${x} V${by - 9} H${bx} V${by}`;
            const p = document.createElementNS(NS, 'path');
            p.setAttribute('d', d);
            p.setAttribute('class', `delta-wire ${e.status}`);
            p.dataset.source = e.source;
            p.dataset.target = e.target;
            p.dataset.revisions = e.revisions;
            p.dataset.edge = e.id;
            const title = document.createElementNS(NS, 'title');
            title.textContent = `${e.status} ${e.arm} path · ${e.revisions === 'both' ? 'both revisions' : e.revisions === 'base' ? 'original revision' : 'new revision'}`;
            p.append(title);
            svg.append(p);
            const arrow = document.createElementNS(NS, 'path');
            arrow.setAttribute('d', `M${bx - 3.5},${by - 6} L${bx},${by} L${bx + 3.5},${by - 6}`);
            arrow.setAttribute('class', `delta-wire ${e.status}`);
            svg.append(arrow);
            if (e.arm !== 'normal') {
                const text = document.createElementNS(NS, 'text');
                text.textContent = (e.status === 'added' ? '+ ' : e.status === 'removed' ? '− ' : '') + e.arm;
                text.setAttribute('class', `delta-edge-label ${e.status}`);
                text.setAttribute('x', String(direct ? ax + 7 : side === 'left' ? x + 4 : x - 4));
                text.setAttribute('y', String(ay + 15));
                text.setAttribute('text-anchor', direct || side === 'left' ? 'start' : 'end');
                svg.append(text);
            }
        }
        host.dataset.ready = 'true';
    };
    const schedule = () => {
        if (!pending) {
            pending = true;
            requestAnimationFrame(draw);
        }
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(canvas);
    requestAnimationFrame(draw);
    // Kept views intentionally preserve their elements/observer for Back and Close.
    host.addEventListener('archlens-dispose', () => ro.disconnect(), { once: true });
    return host;
}
