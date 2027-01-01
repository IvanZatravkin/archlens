// @feature checked-change-reports

import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import { escSvg, proofWireClasses, renderBadgePillSvg } from './contract-svg';
import {
    PROOF_DISPLAY,
    type FrameAccessModel,
    type FrameResourceVersionNode,
    type FrameStepModel,
    type ReportFrame,
} from './model';
import { advance, wrap } from './picture';

const PAD_X = 10;
const BADGE_H = 18;
const MAX_TEXT_W = 160;
/**
 * A row wider than this is split in half and each half is laid out again. The report column is 1148px at
 * most (html.ts: main 1180px less its 16px gutters), so a row drawn at this width is never scaled down and
 * frame text keeps its authored size, never below 11px (the smallest frame text: edge labels and badges).
 */
const MAX_ROW_W = 1100;
const ROW_GAP = 28;
const MAX_MULTI_ROW_ASPECT = 2.0;
const MAX_SINGLE_ROW_ASPECT = 4.5;
const MIN_FRAME_ASPECT = 0.45;

type ElkEdges = NonNullable<ElkNode['edges']>;

function badgeInfoFor(step: FrameStepModel): { text: string; cls: string } | undefined {
    const withCounts = step.measurements.filter((m) => m.recordedOps !== undefined || m.encodedPasses !== undefined);
    if (withCounts.length) {
        const first = withCounts[0]!;
        const rec = first.recordedOps !== undefined ? String(first.recordedOps) : 'unmeasured';
        const enc = first.encodedPasses !== undefined ? String(first.encodedPasses) : 'unmeasured';
        const passWord = first.encodedPasses === 1 ? 'pass' : 'passes';
        const extra = withCounts.length > 1 ? ` (+${withCounts.length - 1})` : '';
        return {
            text: `${rec} → ${enc} ${passWord}${extra} [measured]`,
            cls: step.hazard ? PROOF_DISPLAY.fault.pillClass : PROOF_DISPLAY.measured.pillClass,
        };
    }
    if (step.coalesces) {
        return {
            text: ['ir-wgsl', 'call-shape'].includes(step.coalesces.proof)
                ? 'coalesces'
                : `coalesces [${PROOF_DISPLAY[step.coalesces.proof].shortTag}]`,
            cls: step.hazard ? PROOF_DISPLAY.fault.pillClass : PROOF_DISPLAY[step.coalesces.proof].pillClass,
        };
    }
    if (step.measurements.length) {
        return {
            text: `pass count: unmeasured`,
            cls: step.hazard ? PROOF_DISPLAY.fault.pillClass : PROOF_DISPLAY.authored.pillClass,
        };
    }
    return undefined;
}

function accessEdgeKind(acc: FrameAccessModel): 'upload' | 'write' | 'read' {
    if (acc.mode === 'cpu-upload') return 'upload';
    return acc.direction === 'write' ? 'write' : 'read';
}

function accessEdgeLines(acc: FrameAccessModel): [string, string] {
    const slotPart = acc.slot ? ` ${acc.slot}` : '';
    const opPart = acc.loadOp ? ` (${acc.loadOp})` : '';
    const proofTag = acc.hazard ? PROOF_DISPLAY.fault.shortTag : PROOF_DISPLAY[acc.proof].shortTag;
    return [`${acc.mode}${opPart}${slotPart}`, `[${proofTag}]`];
}

interface NodeLayoutMeta {
    kind: 'step' | 'res';
    titleLines: string[];
    subLines: string[];
    badge?: string;
    badgeCls?: string;
    panelId: string;
    hazard?: boolean;
    seeded?: boolean;
    ariaLabel: string;
}
interface EdgeLayoutMeta {
    id: string;
    kind: 'write' | 'read' | 'upload';
    acc: FrameAccessModel;
    stepTitle: string;
}
/** The nodes and edges of one row of steps. A resource that several rows use is drawn in each of them. */
interface RowGeometry {
    nodes: Map<string, NodeLayoutMeta>;
    children: ElkNode[];
    elkEdges: ElkEdges;
    edges: EdgeLayoutMeta[];
}
interface LaidRow {
    out: ElkNode;
    geometry: RowGeometry;
    steps: FrameStepModel[];
}

function rowGeometry(frame: ReportFrame, steps: FrameStepModel[]): RowGeometry {
    const producerStep = new Map<string, number>();
    for (const step of frame.steps) {
        for (const w of step.writes) {
            const key = `${w.resource}@${w.version}`;
            if (!producerStep.has(key)) producerStep.set(key, step.order);
        }
    }
    const resourceByKey = new Map(frame.resources.map((rv) => [`${rv.resource}@${rv.version}`, rv]));
    const geometry: RowGeometry = { nodes: new Map(), children: [], elkEdges: [], edges: [] };

    const addResource = (key: string) => {
        const nodeId = `res:${key}`;
        if (geometry.nodes.has(nodeId)) return;
        const rv: FrameResourceVersionNode = resourceByKey.get(key)!;
        const prod = producerStep.get(key);
        const partition = prod !== undefined ? 2 * prod + 2 : 0;
        const titleLines = wrap(rv.title, 'title', MAX_TEXT_W);
        const subLines = rv.sub ? wrap(rv.sub, 'sub', MAX_TEXT_W) : [];
        const maxLineW = Math.max(
            ...titleLines.map((l) => advance('title', l)),
            ...subLines.map((l) => advance('sub', l)),
            84,
        );
        const w = maxLineW + 2 * PAD_X;
        const h = 14 + titleLines.length * 18 + subLines.length * 15;
        geometry.nodes.set(nodeId, {
            kind: 'res',
            titleLines,
            subLines,
            panelId: rv.panelId,
            ...(rv.hazard ? { hazard: true } : {}),
            ...(rv.seeded ? { seeded: true } : {}),
            ariaLabel: `resource ${rv.title}${rv.sub ? `, ${rv.sub}` : ''}`,
        });
        geometry.children.push({
            id: nodeId,
            width: w,
            height: h,
            layoutOptions: { 'elk.partitioning.partition': String(partition) },
        });
    };

    for (const step of steps) {
        const nodeId = `step:${step.id}`;
        const title = `${step.order + 1}. ${step.title}`;
        const sub = `${step.kind}${step.guard ? ` · ${step.guard} [authored]` : ''}`;
        const titleLines = wrap(title, 'title', MAX_TEXT_W);
        const subLines = wrap(sub, 'sub', MAX_TEXT_W);
        const badgeInfo = badgeInfoFor(step);
        const badge = badgeInfo?.text;
        const maxLineW = Math.max(
            ...titleLines.map((l) => advance('title', l)),
            ...subLines.map((l) => advance('sub', l)),
            badge ? advance('badge', badge) + 14 : 0,
            100,
        );
        const w = maxLineW + 2 * PAD_X;
        const h = 14 + titleLines.length * 18 + subLines.length * 15 + (badge ? BADGE_H + 8 : 0);
        geometry.nodes.set(nodeId, {
            kind: 'step',
            titleLines,
            subLines,
            ...(badgeInfo ? { badge: badgeInfo.text, badgeCls: badgeInfo.cls } : {}),
            panelId: step.panelId,
            ...(step.hazard ? { hazard: true } : {}),
            ariaLabel: `step ${title}, ${step.kind}${badge ? `, ${badge}` : ''}`,
        });
        geometry.children.push({
            id: nodeId,
            width: w,
            height: h,
            layoutOptions: { 'elk.partitioning.partition': String(2 * step.order + 1) },
        });

        for (const acc of [...step.reads, ...step.writes]) {
            const key = `${acc.resource}@${acc.version}`;
            addResource(key);
            const resNode = `res:${key}`;
            const stepNode = `step:${step.id}`;
            const isWrite = acc.direction === 'write';
            const lines = accessEdgeLines(acc);
            const labelW = Math.max(advance('label', lines[0]), advance('label', lines[1])) + 8;
            const edgeId = `edge:${acc.id}`;
            geometry.edges.push({ id: edgeId, kind: accessEdgeKind(acc), acc, stepTitle: step.title });
            geometry.elkEdges.push({
                id: edgeId,
                sources: [isWrite ? stepNode : resNode],
                targets: [isWrite ? resNode : stepNode],
                labels: [{ text: lines.join('\n'), width: labelW, height: 28 }],
            });
        }
    }
    return geometry;
}

function rowGraph(geometry: RowGeometry): ElkNode {
    return {
        id: 'root',
        layoutOptions: {
            'elk.algorithm': 'layered',
            'elk.direction': 'RIGHT',
            'elk.edgeRouting': 'ORTHOGONAL',
            'elk.randomSeed': '42',
            'elk.separateConnectedComponents': 'false',
            'elk.partitioning.activate': 'true',
            'elk.spacing.nodeNode': '20',
            'elk.layered.spacing.nodeNodeBetweenLayers': '26',
            'elk.spacing.edgeEdge': '8',
            'elk.spacing.edgeLabel': '4',
            'elk.edgeLabels.placement': 'CENTER',
            'elk.padding': '[top=14,left=14,bottom=14,right=14]',
        },
        children: geometry.children,
        edges: geometry.elkEdges,
    };
}

/**
 * Lays out steps left to right in one ELK pass; a row wider than MAX_ROW_W is split into two consecutive
 * rows, so each row keeps its steps in authored order and reads top to bottom.
 */
async function layoutRows(frame: ReportFrame, steps: FrameStepModel[]): Promise<LaidRow[]> {
    const geometry = rowGeometry(frame, steps);
    const out = await new ELK().layout(rowGraph(geometry));
    if ((out.width ?? 0) <= MAX_ROW_W || steps.length < 2) return [{ out, geometry, steps }];
    const half = Math.ceil(steps.length / 2);
    return [...(await layoutRows(frame, steps.slice(0, half))), ...(await layoutRows(frame, steps.slice(half)))];
}

function measureRows(rows: readonly LaidRow[]): { W: number; H: number } {
    const W = Math.ceil(Math.max(...rows.map((row) => row.out.width ?? 0), 300));
    const totalH = rows.reduce((sum, row) => sum + (row.out.height ?? 0) + ROW_GAP, 0) - ROW_GAP;
    const H = Math.ceil(Math.max(totalH, 160));
    return { W, H };
}

/**
 * Splits the widest multi-step row whenever a frame layout exceeds the visual audit's aspect ratio
 * ceiling (`4.5:1` for one row, `2.0:1` for multi-row) without letting it become narrower than `0.45:1`.
 */
async function wrapRowsWithinAspectLimit(frame: ReportFrame, initialRows: LaidRow[]): Promise<LaidRow[]> {
    const rows = [...initialRows];
    for (;;) {
        const { W, H } = measureRows(rows);
        const limit = rows.length <= 1 ? MAX_SINGLE_ROW_ASPECT : MAX_MULTI_ROW_ASPECT;
        if (W / H <= limit) break;
        let widestIdx = -1;
        let widestW = -1;
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!;
            if (row.steps.length < 2) continue;
            const w = row.out.width ?? 0;
            if (w > widestW) {
                widestW = w;
                widestIdx = i;
            }
        }
        if (widestIdx < 0) break;
        const target = rows[widestIdx]!;
        const half = Math.ceil(target.steps.length / 2);
        const split = [
            ...(await layoutRows(frame, target.steps.slice(0, half))),
            ...(await layoutRows(frame, target.steps.slice(half))),
        ];
        const candidate = [...rows.slice(0, widestIdx), ...split, ...rows.slice(widestIdx + 1)];
        const nextSize = measureRows(candidate);
        if (nextSize.W / nextSize.H < MIN_FRAME_ASPECT) break;
        rows.splice(widestIdx, 1, ...split);
    }
    return rows;
}

function renderRow(row: LaidRow, y: number): string {
    const { geometry, out } = row;
    const laidEdges = new Map((out.edges ?? []).map((e) => [e.id, e]));
    const edgeSvg: string[] = [];

    // Draw non-fault edges before fault edges so faults appear on top.
    const sortedEdges = [...geometry.edges].sort(
        (a, b) => Number(Boolean(a.acc.hazard)) - Number(Boolean(b.acc.hazard)),
    );
    for (const item of sortedEdges) {
        const le = laidEdges.get(item.id);
        if (!le) continue;
        const pts = (le.sections ?? []).flatMap((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]);
        if (!pts.length) continue;
        const d = 'M' + pts.map((p) => `${p.x},${p.y}`).join('L');
        const labels = (le.labels ?? [])
            .map((l) => {
                const lines = (l.text ?? '').split('\n');
                const cx = l.x! + l.width! / 2;
                const tspans = lines
                    .map((ln, idx) => `<tspan x="${cx}" y="${l.y! + 11 + idx * 13}">${escSvg(ln)}</tspan>`)
                    .join('');
                return `<rect class="flabel-bg" x="${l.x}" y="${l.y}" width="${l.width}" height="${l.height}" rx="3"/><text class="flabel">${tspans}</text>`;
            })
            .join('');
        const isFault = Boolean(item.acc.hazard || item.acc.proof === 'fault');
        const proofCls = proofWireClasses(isFault ? 'fault' : item.acc.proof);
        const cls = ['fedge', `f-${item.kind}`, ...proofCls, isFault ? 'fault' : ''].filter(Boolean).join(' ');
        const tipKind = isFault ? 'fault' : item.kind;
        edgeSvg.push(
            `<g class="${cls}" data-open="${escSvg(item.acc.panelId)}" tabindex="0" role="button" aria-label="${escSvg(`${item.kind} ${item.acc.resourceTitle}@${item.acc.version} (${item.acc.proof}) in ${item.stepTitle}`)}"><path class="hit" d="${d}"/><path class="w" d="${d}" marker-end="url(#frame-tip-${tipKind})"/>${labels}</g>`,
        );
    }

    const nodeSvg: string[] = [];
    for (const child of out.children ?? []) {
        const m = geometry.nodes.get(child.id);
        if (!m) continue;
        const x = child.x ?? 0;
        const yy = child.y ?? 0;
        const w = child.width ?? 120;
        const h = child.height ?? 44;
        const cx = x + w / 2;
        const titleSvg = m.titleLines
            .map(
                (ln, idx) =>
                    `<text class="t-title" x="${cx}" y="${yy + 20 + idx * 18}" text-anchor="middle">${escSvg(ln)}</text>`,
            )
            .join('');
        const subBaseY = yy + 20 + m.titleLines.length * 18;
        const subSvg = m.subLines
            .map(
                (ln, idx) =>
                    `<text class="t-sub" x="${cx}" y="${subBaseY + idx * 15}" text-anchor="middle">${escSvg(ln)}</text>`,
            )
            .join('');
        if (m.kind === 'res') {
            const cls = ['fres', m.seeded ? 'seeded' : '', m.hazard ? 'fault proof-fault' : '']
                .filter(Boolean)
                .join(' ');
            nodeSvg.push(
                `<g class="${cls}" data-open="${escSvg(m.panelId)}" tabindex="0" role="button" aria-label="${escSvg(m.ariaLabel)}"><rect class="frame" x="${x}" y="${yy}" width="${w}" height="${h}" rx="14"/>${titleSvg}${subSvg}</g>`,
            );
        } else {
            const cls = ['fstep', m.hazard ? 'fault proof-fault' : ''].filter(Boolean).join(' ');
            const badgeW = m.badge ? Math.min(w - 12, advance('badge', m.badge) + 14) : 0;
            const badgeX = cx - badgeW / 2;
            const badgeY = yy + h - BADGE_H - 7;
            const badge = m.badge
                ? renderBadgePillSvg({ x: badgeX, y: badgeY, w: badgeW, h: BADGE_H }, m.badge, m.badgeCls ?? '')
                : '';
            nodeSvg.push(
                `<g class="${cls}" data-open="${escSvg(m.panelId)}" tabindex="0" role="button" aria-label="${escSvg(m.ariaLabel)}"><rect class="frame" x="${x}" y="${yy}" width="${w}" height="${h}" rx="6"/>${titleSvg}${subSvg}${badge}</g>`,
            );
        }
    }
    return `<g class="frame-row" transform="translate(0,${y})">${edgeSvg.join('')}${nodeSvg.join('')}</g>`;
}

// @topic [svg-diagram-drawing, elk-graph-layout]
/** Lays an ordered `frame:` graph out as left-to-right rows of ELK layered steps; returns inline SVG. */
export async function frameSvg(frame: ReportFrame): Promise<string> {
    const rows = await wrapRowsWithinAspectLimit(frame, await layoutRows(frame, frame.steps));
    let y = 0;
    const body = rows.map((row) => {
        const svg = renderRow(row, y);
        y += (row.out.height ?? 0) + ROW_GAP;
        return svg;
    });
    const { W, H } = measureRows(rows);

    const defs = [
        `<marker id="frame-tip-write" class="f-write" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="tip" d="M0,0L10,5L0,10z"/></marker>`,
        `<marker id="frame-tip-read" class="f-read" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="tip-open" d="M1,1L9,5L1,9"/></marker>`,
        `<marker id="frame-tip-upload" class="f-upload" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="tip" d="M0,5L5,1L10,5L5,9z"/></marker>`,
        `<marker id="frame-tip-fault" class="f-fault proof-fault" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="tip" d="M0,0L10,5L0,10z"/></marker>`,
    ].join('');

    return `<svg class="frame-pic" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="group" aria-label="${escSvg(frame.title)}"><defs>${defs}</defs>${body.join('')}</svg>`;
}
