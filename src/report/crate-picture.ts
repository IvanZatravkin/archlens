// @feature checked-change-reports

import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { CrateGraph, CrateMarker } from './model';
import { advance } from './picture';

const esc = (s: unknown) =>
    String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const PAD_X = 12;
const BAND_TOP = 32;
const BAND_PAD = 14;

// @topic [svg-diagram-drawing, elk-graph-layout]
/** Lays a crate graph (with optional inner module nodes and `use` edges) out with ELK layered; returns inline SVG. */
export async function crateSvg(g: CrateGraph, label: string, prefix = 'c'): Promise<string> {
    const band = new Map(g.bands.flatMap((b, i) => b.members.map((m) => [m, i] as const)));
    const hasModules = g.nodes.some((n) => Boolean(n.modules?.length));
    const graph: ElkNode = {
        id: 'root',
        layoutOptions: {
            'elk.algorithm': 'layered',
            'elk.direction': 'DOWN',
            'elk.edgeRouting': 'ORTHOGONAL',
            'elk.randomSeed': '42',
            'elk.spacing.nodeNode': '28',
            'elk.layered.spacing.nodeNodeBetweenLayers': g.bands.length ? '64' : '48',
            'elk.spacing.edgeEdge': '8',
            'elk.spacing.edgeLabel': '4',
            'elk.edgeLabels.placement': 'TAIL',
            'elk.padding': `[top=${g.bands.length ? BAND_TOP + 8 : 12},left=${BAND_PAD + 8},bottom=${BAND_PAD + 8},right=${BAND_PAD + 8}]`,
            ...(g.bands.length ? { 'elk.partitioning.activate': 'true' } : {}),
            ...(hasModules ? { 'elk.hierarchyHandling': 'INCLUDE_CHILDREN' } : {}),
        },
        children: g.nodes.map((n): ElkNode => {
            const part: Record<string, string> = band.has(n.id)
                ? { 'elk.partitioning.partition': String(band.get(n.id)) }
                : {};
            if (n.modules?.length) {
                const topPad = n.sub ? 48 : 34;
                const modNodes = n.modules.map((m) => ({
                    id: m.id,
                    width: Math.max(advance('title', m.label), m.sub ? advance('sub', m.sub) : 0) + 20,
                    height: m.sub ? 40 : 28,
                }));
                const maxChildW = Math.max(...modNodes.map((m) => m.width));
                const minW = Math.max(advance('title', n.label), n.sub ? advance('sub', n.sub) : 0) + 2 * PAD_X;
                // elkjs ignores/rotates `elk.nodeSize.minimum` on compound nodes under INCLUDE_CHILDREN + DOWN + partitioning;
                // symmetric horizontal padding keeps the crate title inside its frame and centers narrow child modules.
                const sidePad = Math.max(14, Math.ceil((minW - maxChildW) / 2));
                return {
                    id: n.id,
                    layoutOptions: {
                        ...part,
                        'elk.padding': `[top=${topPad},left=${sidePad},bottom=14,right=${sidePad}]`,
                    },
                    children: modNodes,
                };
            }
            return {
                id: n.id,
                width: Math.max(advance('title', n.label), n.sub ? advance('sub', n.sub) : 0) + 2 * PAD_X,
                height: n.sub ? 46 : 32,
                ...(Object.keys(part).length ? { layoutOptions: part } : {}),
            };
        }),
        edges: [
            ...g.edges.map((e) => ({
                id: e.id,
                sources: [e.from],
                targets: [e.to],
                labels: e.label ? [{ text: e.label, width: advance('label', e.label) + 6, height: 16 }] : [],
            })),
            ...(g.uses ?? []).map((u) => ({
                id: u.id,
                sources: [u.from],
                targets: [u.to],
                labels: u.label ? [{ text: u.label, width: advance('label', u.label) + 6, height: 16 }] : [],
            })),
        ],
    };
    const out = await new ELK().layout(graph);
    const box = new Map((out.children ?? []).map((c) => [c.id, c]));
    const containerOrigin = new Map<string, { x: number; y: number }>([['root', { x: 0, y: 0 }]]);
    const modBox = new Map<string, { x: number; y: number; width: number; height: number }>();
    for (const c of out.children ?? []) {
        containerOrigin.set(c.id, { x: c.x!, y: c.y! });
        for (const mc of c.children ?? []) {
            modBox.set(mc.id, { x: c.x! + mc.x!, y: c.y! + mc.y!, width: mc.width!, height: mc.height! });
        }
    }

    const svg: string[] = [];
    const bandBoxes: Array<{ x0: number; y0: number; label: string }> = [];
    for (const b of g.bands) {
        const bs = b.members.map((id) => box.get(id)).filter((x) => x !== undefined);
        if (!bs.length) continue;
        const x0 = Math.min(...bs.map((n) => n.x!)) - BAND_PAD;
        const y0 = Math.min(...bs.map((n) => n.y!)) - BAND_TOP;
        const x1 = Math.max(...bs.map((n) => n.x! + n.width!)) + BAND_PAD;
        const y1 = Math.max(...bs.map((n) => n.y! + n.height!)) + BAND_PAD;
        svg.push(`<g class="cband"><rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}" rx="8"/></g>`);
        bandBoxes.push({ x0, y0, label: b.label });
    }

    const compoundHeads: string[] = [];
    const renderCrate = (n: CrateGraph['nodes'][number], compound: boolean) => {
        const b = box.get(n.id)!;
        const cls = [
            'crate',
            compound ? 'compound' : '',
            n.focus ? 'focus' : '',
            n.collapsed ? 'collapsed' : '',
            n.marker ?? '',
        ]
            .filter(Boolean)
            .join(' ');
        const cx = b.x! + b.width! / 2;
        const labels = `<text x="${cx}" y="${b.y! + (compound ? 20 : n.sub ? 19 : 21)}">${esc(n.label)}</text>${n.sub ? `<text class="csub" x="${cx}" y="${b.y! + (compound ? 36 : 37)}">${esc(n.sub)}</text>` : ''}`;
        if (compound) {
            const labelW = Math.max(advance('title', n.label), n.sub ? advance('sub', n.sub) : 0) + 12;
            const labelH = n.sub ? 34 : 18;
            compoundHeads.push(
                `<g class="crate-head" aria-hidden="true"><rect class="crate-head-bg" x="${cx - labelW / 2}" y="${b.y! + 6}" width="${labelW}" height="${labelH}" rx="3"/>${labels}</g>`,
            );
        }
        const inner = `<rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" rx="6"/>${compound ? '' : labels}`;
        return n.panelId
            ? `<g class="${cls}" data-open="${esc(n.panelId)}" tabindex="0" role="button" aria-label="${esc(`${n.label}: open its Cargo.toml`)}">${inner}</g>`
            : `<g class="${cls}">${inner}</g>`;
    };

    // Compound crate frames render behind edges and inner module nodes.
    for (const n of g.nodes) if (n.modules?.length) svg.push(renderCrate(n, true));

    const laid = new Map((out.edges ?? []).map((e) => [e.id, e]));
    type AnyEdge =
        | { kind: 'dep'; e: CrateGraph['edges'][number]; marker: CrateMarker }
        | { kind: 'use'; u: NonNullable<CrateGraph['uses']>[number]; marker: CrateMarker };
    const allEdges: AnyEdge[] = [
        ...g.edges.map((e): AnyEdge => ({ kind: 'dep', e, marker: e.marker })),
        ...(g.uses ?? []).map((u): AnyEdge => ({ kind: 'use', u, marker: u.marker })),
    ];
    // Faint edges first, so changed ones draw on top.
    allEdges.sort((a, b) => Number(a.marker !== 'unchanged') - Number(b.marker !== 'unchanged'));
    for (const item of allEdges) {
        const edgeId = item.kind === 'dep' ? item.e.id : item.u.id;
        const le = laid.get(edgeId)!;
        const orig = containerOrigin.get((le as { container?: string }).container ?? 'root') ?? { x: 0, y: 0 };
        const pts = (le.sections ?? []).flatMap((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]);
        const d = 'M' + pts.map((p) => `${p.x + orig.x},${p.y + orig.y}`).join('L');
        const labels = (le.labels ?? [])
            .map((l) => {
                const lx = l.x! + orig.x;
                const ly = l.y! + orig.y;
                return `<rect class="clabel-bg" x="${lx}" y="${ly}" width="${l.width}" height="${l.height}" rx="3"/><text class="clabel" x="${lx + l.width! / 2}" y="${ly + 12}">${esc(l.text)}</text>`;
            })
            .join('');
        if (item.kind === 'dep') {
            const e = item.e;
            const cls = [
                'cedge',
                e.marker,
                e.dependencyKind !== 'normal' ? e.dependencyKind : '',
                e.optional === true ? 'optional' : e.optional === 'mixed' ? 'mixed' : '',
            ]
                .filter(Boolean)
                .join(' ');
            svg.push(
                `<g class="${cls}" data-open="${esc(e.panelId)}" tabindex="0" role="button" aria-label="${esc(`${e.marker}: ${e.from} → ${e.to}${e.label ? `, ${e.label}` : ''}: open its Cargo.toml line`)}"><path class="hit" d="${d}"/><path class="w" d="${d}" marker-end="url(#${prefix}-tip-${e.marker})"/>${labels}</g>`,
            );
        } else {
            const u = item.u;
            const cls = ['cuse', u.marker].filter(Boolean).join(' ');
            svg.push(
                `<g class="${cls}" data-open="${esc(u.panelId)}" tabindex="0" role="button" aria-label="${esc(`${u.marker} use: ${u.from} → ${u.to}${u.label ? `, ${u.label}` : ''}: open its Rust source line`)}"><path class="hit" d="${d}"/><path class="w" d="${d}" marker-end="url(#${prefix}-utip-${u.marker})"/>${labels}</g>`,
            );
        }
    }

    for (const b of bandBoxes) {
        const lw = advance('title', b.label) + 8;
        svg.push(
            `<g class="cband-head"><rect class="cband-bg" x="${b.x0 + 8}" y="${b.y0 + 7}" width="${lw}" height="18" rx="3"/><text class="cband-lbl" x="${b.x0 + 12}" y="${b.y0 + 20}">${esc(b.label)}</text></g>`,
        );
    }

    for (const h of compoundHeads) svg.push(h);

    for (const n of g.nodes) {
        if (!n.modules?.length) {
            svg.push(renderCrate(n, false));
            continue;
        }
        for (const m of n.modules) {
            const b = modBox.get(m.id)!;
            const cls = ['cmod', m.focus ? 'focus' : '', m.marker ?? ''].filter(Boolean).join(' ');
            const cx = b.x + b.width / 2;
            const inner = `<rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" rx="4"/><text x="${cx}" y="${b.y + (m.sub ? 16 : 18)}">${esc(m.label)}</text>${m.sub ? `<text class="csub" x="${cx}" y="${b.y + 32}">${esc(m.sub)}</text>` : ''}`;
            svg.push(
                `<g class="${cls}" data-open="${esc(m.panelId)}" tabindex="0" role="button" aria-label="${esc(`module ${m.label}: open its Rust declaration`)}">${inner}</g>`,
            );
        }
    }

    const tip = (m: string) =>
        `<marker id="${prefix}-tip-${m}" class="${m}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="tip" d="M0,0L10,5L0,10z"/></marker>`;
    const utip = (m: string) =>
        `<marker id="${prefix}-utip-${m}" class="use-tip ${m}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="tip" d="M0,1L9,5L0,9L2.5,5z"/></marker>`;
    const W = Math.ceil(out.width!);
    const H = Math.ceil(out.height!);
    return `<svg class="pic crates-pic" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="group" aria-label="${esc(label)}"><defs>${['unchanged', 'added', 'removed', 'modified'].map(tip).join('')}${['unchanged', 'added', 'removed', 'modified'].map(utip).join('')}</defs>${svg.join('')}</svg>`;
}
