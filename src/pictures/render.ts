// @feature review-picture-generation

import type { ConnectorResult, CoverageInput } from '../connectors/model';
import type { ReviewViewsData } from '../review/model';
import type { RuntimeDeltaFacts, RuntimeFacts } from '../runtime/model';
import {
    encodeCoChangeCards,
    encodeCoChangeText,
    encodeCoverageCards,
    encodeCoverageText,
    encodeLinkChangesCards,
    encodeLinkChangesText,
    encodeQuietChangesCards,
    encodeQuietChangesText,
    encodeRuntimeDeltaCards,
    encodeRuntimeDeltaText,
    encodeRuntimeRoutesCards,
    encodeRuntimeRoutesText,
} from './encode';
import { buildCoChangeFacts, buildCoverageFacts, buildLinkChangesFacts, buildQuietChangesFacts, cmpStr } from './facts';
import { light } from '../visual-language/tokens';
import { FONT_FAMILY, measureText } from './font';
import type {
    CardBundle,
    CoChangeFacts,
    CoverageFacts,
    LinkChangesFacts,
    PictureRenderResult,
    PictureSidecar,
    PictureViewId,
    QuietChangesFacts,
    SidecarTrack,
    ViewId,
    ViewRegistryDescriptor,
} from './model';

const M = 6;
/** Track and category fills; the boards keep one meaning per hue and the legend names each. */
export const COLORS = {
    REMOVED: light.removed,
    ADDED: light.added,
    MODIFIED: light.modified,
    NEUTRAL: light.line,
    CAT_A: light.cat1,
    CAT_B: light.cat3,
    CAT_C: light.cat4,
} as const;
export const GREY_STEPS: Record<'a' | 'b' | 'c' | 'd', string> = {
    a: light.untouched,
    b: light.line,
    c: light.inkMuted,
    d: light.ink,
};

const roundN = (v: number, digits: number): number => {
    const f = 10 ** digits;
    return Math.round(v * f) / f;
};

const escapeXml = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// @topic png-canvas-raster
export class Canvas {
    readonly defs: string[] = [];
    readonly body: string[] = [];
    readonly labels: string[] = [];
    readonly side: PictureSidecar = {
        width: 0,
        height: 0,
        texts: [],
        marks: [],
        submarks: [],
        ribbons: [],
        rows: [],
        tracks: [],
    };

    constructor(readonly size = 13) {}

    text(
        s: string,
        x: number,
        y: number,
        role: string,
        opts: { rotate?: boolean; halo?: boolean; size?: number } = {},
    ): number {
        const sz = opts.size ?? this.size;
        const rotate = Boolean(opts.rotate);
        const w = measureText(s, sz);
        const tr = rotate ? ` transform="rotate(-90 ${x.toFixed(1)} ${y.toFixed(1)})"` : '';
        const hl = opts.halo ? ` stroke="${light.canvas}" stroke-width="3.5" paint-order="stroke"` : '';
        this.labels.push(
            `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${sz}" fill="${light.ink}"${hl}${tr} data-role="${role}">${escapeXml(s)}</text>`,
        );
        const box: [number, number, number, number] = rotate
            ? [roundN(x - 0.78 * sz, 1), roundN(y - w, 1), roundN(x + 0.22 * sz, 1), roundN(y, 1)]
            : [roundN(x, 1), roundN(y - 0.78 * sz, 1), roundN(x + w, 1), roundN(y + 0.22 * sz, 1)];
        this.side.texts.push({
            text: s,
            role,
            x: roundN(x, 1),
            y: roundN(y, 1),
            size: sz,
            rotate,
            box,
        });
        return x + w;
    }

    rect(
        x: number,
        y: number,
        w: number,
        h: number,
        opts: {
            fill?: string;
            stroke?: string;
            sw?: number;
            xd?: number;
            rx?: number;
            mark?: { kind: string; track?: string; folder?: string; area?: string; totalUnits?: number };
            submark?: { kind: string; track?: string; folder?: string };
        } = {},
    ): void {
        const fill = opts.fill ?? 'none';
        const stroke = opts.stroke ?? 'none';
        const sw = opts.sw ?? 1;
        const xd = opts.xd ?? 1;
        const roundedHeight = roundN(h, 1);
        const rx = opts.rx ? ` rx="${opts.rx}"` : '';
        const tag = opts.mark
            ? ` data-mark="${opts.mark.kind}"`
            : opts.submark
              ? ` data-submark="${opts.submark.kind}"`
              : '';
        this.body.push(
            `<rect x="${x.toFixed(xd)}" y="${y.toFixed(1)}" width="${w.toFixed(xd)}" height="${roundedHeight.toFixed(1)}"${rx} fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${tag}/>`,
        );
        const box: [number, number, number, number] = [roundN(x, xd), roundN(y, 1), roundN(w, xd), roundedHeight];
        if (opts.mark) {
            this.side.marks.push({ ...opts.mark, box, fill, stroke });
        }
        if (opts.submark) {
            this.side.submarks.push({ ...opts.submark, box, fill, stroke });
        }
    }

    line(x1: number, y1: number, x2: number, y2: number, color: string, sw = 1, dash?: string): void {
        const ds = dash ? ` stroke-dasharray="${dash}"` : '';
        this.body.push(
            `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${color}" stroke-width="${sw}"${ds}/>`,
        );
    }

    legend(
        y: number,
        parts: readonly (readonly ['text' | 'swatch' | 'frame' | 'dash', string] | readonly ['flag', Flag])[],
    ): number {
        let x = M;
        for (const [kind, val] of parts) {
            if (kind === 'text') {
                x = this.text(val, x, y, 'legend') + 7;
            } else if (kind === 'swatch') {
                this.rect(x, y - 11, 12, 12, { fill: val, stroke: light.line });
                x += 16;
            } else if (kind === 'frame') {
                this.rect(x, y - 11, 12, 12, { fill: light.canvas, stroke: val, sw: 2.2 });
                x += 16;
            } else if (kind === 'flag') {
                x = drawFlag(this, val, x, y) + 7;
            } else if (kind === 'dash') {
                this.line(x, y - 5, x + 18, y - 5, val, 2.4, '5 3');
                x += 22;
            }
        }
        return x;
    }

    finish(w: number, h: number): PictureRenderResult {
        const width = Math.ceil(w);
        const height = Math.ceil(h);
        this.side.width = width;
        this.side.height = height;
        const svg =
            `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT_FAMILY}">` +
            `<defs>${this.defs.join('')}</defs>` +
            `<rect width="${width}" height="${height}" fill="${light.canvas}"/>` +
            [...this.body, ...this.labels].join('\n') +
            '</svg>';
        return { svg, sidecar: this.side };
    }
}

type Flag = 'cycle' | 'upward';
const FLAG_SIZE = 13;
const FLAG_WORDS: Record<Flag, string> = { cycle: 'cycle', upward: '\u2191 upward' };
// The bundled Liberation Sans has no U+21BB, so the cycle arrow is drawn as a path before the word.
const CYCLE_GLYPH_W = 12;

function flagWidth(flag: Flag, size: number): number {
    return (flag === 'cycle' ? CYCLE_GLYPH_W + 2 : 0) + measureText(FLAG_WORDS[flag], size);
}

/** Draws "↻ cycle" or "↑ upward" in ink with a canvas halo, baseline at y; returns the right edge. */
function drawFlag(c: Canvas, flag: Flag, x: number, y: number): number {
    let tx = x;
    if (flag === 'cycle') {
        const cx = x + 5;
        const cy = y - 4;
        c.body.push(
            `<path d="M ${(cx + 4).toFixed(1)} ${cy.toFixed(1)} A 4 4 0 1 1 ${cx.toFixed(1)} ${(cy - 4).toFixed(1)}" fill="none" stroke="${light.ink}" stroke-width="1.4" data-flag="cycle"/>` +
                `<path d="M ${(cx - 0.5).toFixed(1)} ${(cy - 6.5).toFixed(1)} L ${(cx + 2.5).toFixed(1)} ${(cy - 4).toFixed(1)} L ${(cx - 0.5).toFixed(1)} ${(cy - 1.5).toFixed(1)} Z" fill="${light.ink}"/>`,
        );
        tx += CYCLE_GLYPH_W + 2;
    }
    return c.text(FLAG_WORDS[flag], tx, y, 'flag', { halo: true, size: FLAG_SIZE });
}

// @topic png-canvas-raster
export function renderLinkChangesButterfly(facts: LinkChangesFacts): PictureRenderResult {
    const size = 13;
    const rh = 17;
    const c = new Canvas(size);
    const rows = facts.folders
        .slice()
        .sort(
            (a, b) =>
                b.totalChanged - a.totalChanged ||
                b.added - a.added ||
                cmpStr(a.label.toLowerCase(), b.label.toLowerCase()),
        );
    const n = rows.length;
    const labW = n ? Math.max(...rows.map((r) => measureText(r.label, size))) : 40;
    const x0 = roundN(M + labW + 10, 1);
    const y0 = M + size + 10;
    const bottom = y0 + n * rh;

    const cutW = 270.0;
    const spineGap = 6.0;
    const addW = 330.0;
    const modGap = 22.0;
    const modW = 175.0;
    const spineL = x0 + cutW;
    const spineR = spineL + spineGap;
    const modX0 = spineR + addW + modGap;
    const right = modX0 + modW;

    for (let k = 0; k < n; k += 5) {
        if (Math.floor(k / 5) % 2 === 1) {
            c.rect(M, y0 + k * rh, right - M, Math.min(5, n - k) * rh, { fill: light.surface });
        }
    }
    for (let k = 0; k <= n; k++) {
        c.line(k % 5 === 0 ? M : x0, y0 + k * rh, right, y0 + k * rh, k % 5 === 0 ? light.untouched : light.surface);
    }

    const mxCut = Math.max(0, ...rows.map((r) => r.removed));
    const mxAdd = Math.max(0, ...rows.map((r) => r.added));
    const mxMod = Math.max(0, ...rows.map((r) => r.modified));

    c.text('cut links', spineL - measureText('cut links', size), M + size, 'track-header');
    c.text('added links', spineR, M + size, 'track-header');
    c.text('modified links', modX0, M + size, 'track-header');

    c.line(x0, y0, x0, bottom, light.untouched);
    c.line(spineL, y0, spineL, bottom, light.inkMuted, 1.2);
    c.line(spineR, y0, spineR, bottom, light.inkMuted, 1.2);
    c.line(spineR + addW, y0, spineR + addW, bottom, light.untouched);
    c.line(modX0, y0, modX0, bottom, light.inkMuted, 1.2);
    c.line(modX0 + modW, y0, modX0 + modW, bottom, light.untouched);

    for (let k = 0; k < n; k++) {
        const r = rows[k]!;
        const yb = y0 + k * rh + 3.0;
        const bh = rh - 6.0;
        c.text(r.label, M, y0 + k * rh + rh - 4.0, 'row-label');
        c.side.rows.push({ label: r.label, y: [y0 + k * rh, rh] });

        if (r.removed) {
            const wTot = Math.sqrt(r.removed / mxCut) * cutW;
            c.rect(spineL - wTot, yb, wTot, bh, {
                fill: COLORS.REMOVED,
                mark: { kind: 'bar', track: 'removed', folder: r.label },
                xd: 3,
            });
            if (r.removedType) {
                const wt = wTot * (r.removedType / r.removed);
                c.rect(spineL - wTot, yb, wt, bh, {
                    fill: light.canvas,
                    stroke: COLORS.REMOVED,
                    submark: { kind: 'removedType', folder: r.label },
                    xd: 3,
                });
            }
        }
        if (r.added) {
            const wTot = Math.sqrt(r.added / mxAdd) * addW;
            c.rect(spineR, yb, wTot, bh, {
                fill: COLORS.ADDED,
                mark: { kind: 'bar', track: 'added', folder: r.label },
                xd: 3,
            });
            if (r.addedType) {
                const wt = wTot * (r.addedType / r.added);
                c.rect(spineR + wTot - wt, yb, wt, bh, {
                    fill: light.canvas,
                    stroke: COLORS.ADDED,
                    submark: { kind: 'addedType', folder: r.label },
                    xd: 3,
                });
            }
            const incident = facts.pairs.filter((p) => p.src === r.label || p.dst === r.label);
            const flags = [
                ...(incident.some((p) => p.newCycle) ? ['cycle' as const] : []),
                ...(incident.some((p) => p.upward && p.addedRuntime > 0) ? ['upward' as const] : []),
            ];
            let fx = spineR + addW - 3;
            for (const flag of flags.reverse()) {
                fx -= flagWidth(flag, FLAG_SIZE);
                drawFlag(c, flag, fx, y0 + k * rh + rh - 4.0);
                fx -= 6;
            }
        }
        if (r.modified) {
            const wTot = Math.sqrt(r.modified / mxMod) * modW;
            c.rect(modX0, yb, wTot, bh, {
                fill: COLORS.MODIFIED,
                mark: { kind: 'bar', track: 'modified', folder: r.label },
                xd: 3,
            });
        }
    }

    c.side.tracks = [
        { key: 'removed', label: 'cut links', spine: spineL, dir: 'left', width: cutW, max: mxCut, scale: 'sqrt' },
        { key: 'added', label: 'added links', spine: spineR, dir: 'right', width: addW, max: mxAdd, scale: 'sqrt' },
        {
            key: 'modified',
            label: 'modified links',
            spine: modX0,
            dir: 'right',
            width: modW,
            max: mxMod,
            scale: 'sqrt',
        },
    ];
    const y = bottom + 10 + size;
    const end = c.legend(y, [
        ['swatch', COLORS.REMOVED],
        ['text', 'cut runtime'],
        ['frame', COLORS.REMOVED],
        ['text', 'cut type'],
        ['swatch', COLORS.ADDED],
        ['text', 'added runtime'],
        ['frame', COLORS.ADDED],
        ['text', 'added type'],
        ['flag', 'cycle'],
        ['flag', 'upward'],
        ['text', 'added links close a cycle or point upward'],
        ['swatch', COLORS.MODIFIED],
        ['text', 'modified; sqrt tracks'],
    ]);
    return c.finish(Math.max(right, end) + M, y + 6);
}

// @topic png-canvas-raster
export function renderQuietChangesBoard(facts: QuietChangesFacts): PictureRenderResult {
    const size = 13;
    const rh = 20;
    const tw = 205.0;
    const gap = 20.0;
    const c = new Canvas(size);
    const rows = facts.folders;
    const n = rows.length;
    const labW = n ? Math.max(...rows.map((r) => measureText(r.label, size))) : 40;
    const x0 = roundN(M + labW + 10, 1);
    const y0 = M + size + 10;
    const bottom = y0 + n * rh;
    const right = x0 + facts.tracks.length * tw + (facts.tracks.length - 1) * gap;

    for (let k = 0; k < n; k += 5) {
        if (Math.floor(k / 5) % 2 === 1) {
            c.rect(M, y0 + k * rh, right - M, Math.min(5, n - k) * rh, { fill: light.surface });
        }
    }
    for (let k = 0; k <= n; k++) {
        c.line(k % 5 === 0 ? M : x0, y0 + k * rh, right, y0 + k * rh, k % 5 === 0 ? light.untouched : light.surface);
    }

    const baseColors: Record<string, string> = {
        decisionUnits: COLORS.CAT_C,
        gateThrowDefaultDeltas: COLORS.CAT_A,
        writeDeltas: COLORS.CAT_B,
        contractUnits: COLORS.NEUTRAL,
    };
    const subColors: Record<string, string> = {
        quietUnits: COLORS.CAT_A,
        removedExports: COLORS.CAT_C,
    };

    const tmeta: SidecarTrack[] = [];
    for (let ti = 0; ti < facts.tracks.length; ti++) {
        const tr = facts.tracks[ti]!;
        const tx = roundN(x0 + ti * (tw + gap), 1);
        const key = tr.key;
        const mx = Math.max(0, ...rows.map((r) => r[key]));
        c.text(tr.label, tx, M + size, 'track-header');
        c.line(tx, y0, tx, bottom, light.inkMuted);
        c.line(tx + tw, y0, tx + tw, bottom, light.untouched);
        tmeta.push({ key, label: tr.label, x0: tx, width: tw, max: mx, scale: tr.scale });

        for (let k = 0; k < n; k++) {
            const r = rows[k]!;
            const val = r[key];
            if (val) {
                const bw = Math.sqrt(val / mx) * tw;
                c.rect(tx, y0 + k * rh + 3.5, bw, rh - 7.0, {
                    fill: baseColors[key],
                    mark: { kind: 'bar', track: key, folder: r.label },
                    xd: 3,
                });
                const sub = tr.subKey;
                if (sub && r[sub]) {
                    const swPx = bw * (r[sub] / val);
                    c.rect(tx, y0 + k * rh + 3.5, swPx, rh - 7.0, {
                        fill: subColors[sub],
                        submark: { kind: sub, folder: r.label },
                        xd: 3,
                    });
                }
            }
        }
    }

    for (let k = 0; k < n; k++) {
        const r = rows[k]!;
        c.text(r.label, M, y0 + k * rh + rh - 5.0, 'row-label');
        c.side.rows.push({ label: r.label, y: [y0 + k * rh, rh] });
    }

    c.side.tracks = tmeta;
    const y = bottom + 10 + size;
    const end = c.legend(y, [
        ['swatch', COLORS.CAT_A],
        ['text', 'quiet decision shifts or gate/throw deltas'],
        ['swatch', COLORS.CAT_B],
        ['text', 'write deltas'],
        ['swatch', COLORS.CAT_C],
        ['text', 'signature-changed shifts or removed exports'],
        ['swatch', COLORS.NEUTRAL],
        ['text', 'modified public APIs; sqrt tracks'],
    ]);
    return c.finish(Math.max(right, end) + M, y + 6);
}

// @topic [png-canvas-raster, rect-geometry]
export function squarify(
    items: readonly (readonly [string, number])[],
    x: number,
    y: number,
    w: number,
    h: number,
): Map<string, [number, number, number, number]> {
    const out = new Map<string, [number, number, number, number]>();
    const total = items.reduce((s, [, wt]) => s + wt, 0);
    if (!items.length || total <= 0) return out;
    const norm: [string, number][] = items.map(([k, wt]) => [k, (wt / total) * w * h]);

    const worst = (row: [string, number][], side: number): number => {
        const s = row.reduce((acc, [, a]) => acc + a, 0);
        if (side <= 0 || s <= 0) return Infinity;
        let mx = 0;
        for (const [, a] of row) {
            if (a > 0) {
                const r = Math.max((side * side * a) / (s * s), (s * s) / (side * side * a));
                if (r > mx) mx = r;
            }
        }
        return mx;
    };

    let rem = norm.slice();
    let [rx, ry, rw, rh] = [x, y, w, h];
    while (rem.length > 0) {
        if (rem.length === 1) {
            out.set(rem[0]![0], [rx, ry, rw, rh]);
            break;
        }
        const short = Math.min(rw, rh);
        const row: [string, number][] = [rem[0]!];
        let idx = 1;
        while (idx < rem.length && worst([...row, rem[idx]!], short) <= worst(row, short)) {
            row.push(rem[idx]!);
            idx++;
        }
        const s = row.reduce((acc, [, a]) => acc + a, 0);
        if (rw >= rh) {
            const bandW = s / rh;
            let cy = ry;
            for (const [k, a] of row) {
                const bh = a / bandW;
                out.set(k, [rx, cy, bandW, bh]);
                cy += bh;
            }
            rx += bandW;
            rw -= bandW;
        } else {
            const bandH = s / rw;
            let cx = rx;
            for (const [k, a] of row) {
                const bw = a / bandH;
                out.set(k, [cx, ry, bw, bandH]);
                cx += bw;
            }
            ry += bandH;
            rh -= bandH;
        }
        rem = rem.slice(idx);
    }
    return out;
}

// @topic png-canvas-raster
export function renderQuietChangesTreemap(facts: QuietChangesFacts): PictureRenderResult {
    const size = 13;
    const c = new Canvas(size);
    const rows = facts.folders;
    const byArea = new Map<string, typeof rows>();
    for (const r of rows) {
        const list = byArea.get(r.area) ?? [];
        list.push(r);
        byArea.set(r.area, list);
    }

    const areaWeights = [...byArea.entries()]
        .map(([area, list]) => [area, list.reduce((s, r) => s + r.totalUnits, 0)] as const)
        .sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0]));

    const tx0 = M;
    const ty0 = M;
    const tw = 1160.0;
    const th = 700.0;
    const areaBoxes = squarify(areaWeights, tx0, ty0, tw, th);
    const tileBoxes = new Map<string, [number, number, number, number]>();

    for (const [area, areaWt] of areaWeights) {
        const [ax, ay, aw, ah] = areaBoxes.get(area)!;
        c.rect(ax, ay, aw, ah, {
            fill: light.surface,
            stroke: light.ink,
            sw: 2.2,
            mark: { kind: 'subsystem', area, totalUnits: areaWt },
            xd: 2,
        });
        const pad = 4.0;
        const areaRows = byArea.get(area)!;
        const subItems = areaRows
            .map((r) => [r.label, r.totalUnits] as const)
            .sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0]));
        const inner = squarify(
            subItems,
            ax + pad,
            ay + pad,
            Math.max(12.0, aw - 2 * pad),
            Math.max(12.0, ah - 2 * pad),
        );
        for (const r of areaRows) {
            const fl = r.label;
            const [bx, by, bw, bh] = inner.get(fl)!;
            const ix = bx + 1.5;
            const iy = by + 1.5;
            const iw = Math.max(6.0, bw - 3.0);
            const ih = Math.max(6.0, bh - 3.0);
            tileBoxes.set(fl, [ix, iy, iw, ih]);
            c.rect(ix, iy, iw, ih, {
                fill: COLORS.NEUTRAL,
                stroke: light.canvas,
                sw: 1.2,
                mark: { kind: 'tile', folder: fl, area, totalUnits: r.totalUnits },
                xd: 2,
            });
            const tot = r.totalUnits;
            let curX = ix;
            if (r.quietUnits) {
                const qw = iw * (r.quietUnits / tot);
                c.rect(curX, iy, qw, ih, {
                    fill: COLORS.CAT_A,
                    submark: { kind: 'quietShare', folder: fl },
                    xd: 2,
                });
                curX += qw;
            }
            if (r.bothUnits) {
                const bwBoth = iw * (r.bothUnits / tot);
                c.rect(curX, iy, bwBoth, ih, {
                    fill: COLORS.CAT_C,
                    submark: { kind: 'bothShare', folder: fl },
                    xd: 2,
                });
            }
        }
    }

    const candidates = rows
        .slice()
        .sort(
            (a, b) =>
                b.totalUnits - a.totalUnits ||
                b.quietUnits - a.quietUnits ||
                cmpStr(a.label.toLowerCase(), b.label.toLowerCase()),
        );
    const labelled: string[] = [];
    for (const r of candidates) {
        if (labelled.length >= 15) break;
        const fl = r.label;
        const [ix, iy, iw, ih] = tileBoxes.get(fl)!;
        const lw = measureText(fl, size);
        if (iw >= lw + 10 && ih >= size + 8) {
            c.text(fl, ix + 5.0, iy + 5.0 + 0.82 * size, 'tile-label', { halo: true });
            labelled.push(fl);
        } else if (ih >= lw + 10 && iw >= size + 8) {
            c.text(fl, ix + 5.0 + 0.78 * size, iy + 5.0 + lw, 'tile-label', { rotate: true, halo: true });
            labelled.push(fl);
        }
    }

    c.side.labelledTiles = labelled;
    const y = ty0 + th + 10 + size;
    const end = c.legend(y, [
        ['swatch', COLORS.CAT_A],
        ['text', 'quiet decision shift'],
        ['swatch', COLORS.CAT_C],
        ['text', 'decision and contract'],
        ['swatch', COLORS.NEUTRAL],
        ['text', 'contract only; linear tile area by changed units, subsystem frames'],
    ]);
    return c.finish(Math.max(tx0 + tw + M, end + M), y + 6);
}

// @topic png-canvas-raster
export function renderCoverageBoard(facts: CoverageFacts): PictureRenderResult {
    const size = 13;
    const rh = 17;
    const tw = 215.0;
    const gap = 22.0;
    const c = new Canvas(size);
    const rows = facts.rows;
    const n = rows.length;
    const labW = n ? Math.max(...rows.map((r) => measureText(r.label, size))) : 40;
    const x0 = roundN(M + labW + 10, 1);
    const y0 = M + size + 10;
    const bottom = y0 + n * rh;
    const right = x0 + facts.tracks.length * tw + Math.max(0, facts.tracks.length - 1) * gap;

    for (let k = 0; k < n; k += 5) {
        if (Math.floor(k / 5) % 2 === 1) {
            c.rect(M, y0 + k * rh, right - M, Math.min(5, n - k) * rh, { fill: light.surface });
        }
    }
    for (let k = 0; k <= n; k++) {
        c.line(k % 5 === 0 ? M : x0, y0 + k * rh, right, y0 + k * rh, k % 5 === 0 ? light.untouched : light.surface);
    }

    const trackColors: Record<CoverageFacts['tracks'][number]['key'], string> = {
        lines: COLORS.NEUTRAL,
        untestedLines: COLORS.CAT_A,
        coldBranches: COLORS.CAT_B,
        churn: COLORS.CAT_C,
    };

    const tracksMeta: SidecarTrack[] = [];
    for (let ti = 0; ti < facts.tracks.length; ti++) {
        const tr = facts.tracks[ti]!;
        const tx = roundN(x0 + ti * (tw + gap), 1);
        const key = tr.key;
        const scale = tr.scale;
        const mx = Math.max(0, ...rows.map((r) => r[key]));
        c.text(tr.label, tx, M + size, 'track-header');
        c.line(tx, y0, tx, bottom, light.inkMuted);
        c.line(tx + tw, y0, tx + tw, bottom, light.untouched);
        tracksMeta.push({ key, label: tr.label, scale, x0: tx, width: tw, max: mx });

        for (let k = 0; k < n; k++) {
            const r = rows[k]!;
            const val = r[key];
            if (val && mx > 0) {
                const frac = scale === 'sqrt' ? Math.sqrt(val / mx) : val / mx;
                c.rect(tx, y0 + k * rh + 3.0, frac * tw, rh - 6.0, {
                    fill: trackColors[key],
                    mark: { kind: 'bar', track: key, folder: r.label },
                    xd: 3,
                });
            }
        }
    }

    for (let k = 0; k < n; k++) {
        const r = rows[k]!;
        c.text(r.label, M, y0 + k * rh + rh - 4.0, 'row-label');
        c.side.rows.push({ label: r.label, y: [y0 + k * rh, rh] });
    }

    c.side.tracks = tracksMeta;
    const y = bottom + 10 + size;
    const end = facts.coverageMissing
        ? c.legend(y, [
              ['swatch', COLORS.NEUTRAL],
              ['text', 'production lines (sqrt)'],
              ['swatch', COLORS.CAT_C],
              ['text', 'recent churn (linear); coverage missing; rows sorted by lines'],
          ])
        : c.legend(y, [
              ['swatch', COLORS.NEUTRAL],
              ['text', 'production lines (sqrt)'],
              ['swatch', COLORS.CAT_A],
              ['text', 'zero-hit file lines (sqrt)'],
              ['swatch', COLORS.CAT_B],
              ['text', 'cold tested branches (sqrt)'],
              ['swatch', COLORS.CAT_C],
              [
                  'text',
                  facts.coverageRevisionStatus === 'unchecked'
                      ? 'recent churn (linear); rows sorted by lines; coverage revision unchecked'
                      : 'recent churn (linear); rows sorted by lines',
              ],
          ]);
    return c.finish(Math.max(right, end) + M, y + 6);
}

// @topic [png-canvas-raster, cochange-statistics]
export function renderCoChangeMatrix(facts: CoChangeFacts): PictureRenderResult {
    const size = 13;
    const cell = 16;
    const c = new Canvas(size);
    const rows = facts.folders;
    const n = rows.length;
    const at = new Map(rows.map((r, k) => [r.label, k]));
    const labW = n ? Math.max(...rows.map((r) => measureText(r.label, size))) : 40;
    const x0 = roundN(M + labW + 8, 1);
    const y0 = x0;
    const side = n * cell;
    const bx0 = roundN(x0 + side + 14, 1);
    const maxAct = Math.max(0, ...rows.map((r) => r.activeCommits));
    const bw = Math.max(162.0, maxAct * 6.0);

    c.defs.push(
        '<pattern id="hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
            `<line x1="0" y1="0" x2="0" y2="4" stroke="${light.untouched}" stroke-width="1.3"/></pattern>`,
    );

    for (let k = 0; k < n; k += 5) {
        if (Math.floor(k / 5) % 2 === 1) {
            c.rect(M, y0 + k * cell, bx0 + bw - M, Math.min(5, n - k) * cell, { fill: light.surface });
        }
    }
    for (let k = 0; k <= n; k++) {
        const col = k % 5 === 0 ? light.untouched : light.surface;
        c.line(x0 + k * cell, y0, x0 + k * cell, y0 + side, col);
        c.line(k % 5 === 0 ? M : x0, y0 + k * cell, k % 5 === 0 ? bx0 + bw : x0 + side, y0 + k * cell, col);
    }
    for (let k = 0; k < n; k++) {
        c.rect(x0 + k * cell + 1, y0 + k * cell + 1, cell - 2, cell - 2, { fill: 'url(#hatch)' });
    }

    const corals: [number, number][] = [];
    for (const p of facts.pairs) {
        const i = at.get(p.a)!;
        const j = at.get(p.b)!;
        const bucket = facts.steps.filter((s) => p.cochange >= s.min).pop()!.bucket;
        const pad = p.coral ? 3.5 : 1.5;
        for (const [r, col] of [
            [i, j],
            [j, i],
        ] as const) {
            c.rect(x0 + col * cell + pad, y0 + r * cell + pad, cell - 2 * pad, cell - 2 * pad, {
                fill: GREY_STEPS[bucket],
                mark: { kind: 'cell' },
                xd: 1,
            });
            if (p.coral) corals.push([r, col]);
        }
    }

    for (const cl of facts.clusters) {
        const s0 = cl.start;
        const span = (cl.end - cl.start + 1) * cell;
        c.rect(x0 + s0 * cell, y0 + s0 * cell, span, span, {
            stroke: light.ink,
            sw: 2,
            mark: { kind: 'cluster' },
            xd: 1,
        });
    }

    for (const [r, col] of corals) {
        c.rect(x0 + col * cell + 1.5, y0 + r * cell + 1.5, cell - 3, cell - 3, {
            stroke: COLORS.CAT_A,
            sw: 2.4,
            mark: { kind: 'coral' },
            xd: 1,
        });
    }

    c.rect(x0, y0, side, side, { stroke: light.inkMuted, sw: 1 });
    c.line(bx0, y0, bx0, y0 + side, light.inkMuted);
    c.line(bx0 + bw, y0, bx0 + bw, y0 + side, light.untouched);
    c.text('active commits', bx0, y0 - 8, 'bar-header');

    c.side.cols = [];
    for (let k = 0; k < n; k++) {
        const r = rows[k]!;
        c.text(r.label, M, y0 + k * cell + cell - 3.5, 'row-label');
        c.text(r.label, x0 + k * cell + cell / 2 + 0.28 * size, y0 - 6, 'col-label', { rotate: true });
        c.side.rows.push({ label: r.label, y: [y0 + k * cell, cell] });
        c.side.cols.push({ label: r.label, x: [x0 + k * cell, cell] });
        if (r.activeCommits && maxAct > 0) {
            c.rect(bx0, y0 + k * cell + 3, (r.activeCommits / maxAct) * bw, cell - 6, {
                fill: COLORS.NEUTRAL,
                mark: { kind: 'marginal', folder: r.label },
                xd: 3,
            });
        }
    }

    c.side.x0 = x0;
    c.side.y0 = y0;
    c.side.cell = cell;
    c.side.bx0 = bx0;
    c.side.bw = bw;
    c.side.maxActive = maxAct;

    const y = y0 + side + 10 + size;
    const end = c.legend(y, [
        ['swatch', GREY_STEPS.a],
        ['text', 'one'],
        ['swatch', GREY_STEPS.b],
        ['text', 'two or three'],
        ['swatch', GREY_STEPS.c],
        ['text', 'four or five'],
        ['swatch', GREY_STEPS.d],
        ['text', 'six or more shared commits;'],
        ['frame', COLORS.CAT_A],
        ['text', 'six or more, no runtime link;'],
        ['frame', light.ink],
        ['text', 'Jaccard cluster'],
    ]);
    return c.finish(Math.max(bx0 + bw, end) + M, y + 6);
}

export type TechniqueRenderer<F> = (facts: F) => PictureRenderResult;

export interface ViewBuildInput {
    report: ReviewViewsData;
    coverage?: CoverageInput | ConnectorResult<CoverageInput>;
    runtime?: RuntimeFacts | ConnectorResult<RuntimeFacts>;
    runtimeDelta?: RuntimeDeltaFacts;
    allowRevisionMismatch?: boolean;
    /** `link-changes`: also list production folders without link changes. */
    allFolders?: boolean;
}

function unwrapRuntimeDeltaFacts(input: ViewBuildInput): RuntimeDeltaFacts {
    const delta = input.runtimeDelta ?? input.report.runtimeDelta;
    if (!delta) {
        throw new Error(
            'No --inputs manifest with runtime data (or embedded runtimeDelta) provided for view runtime-delta.',
        );
    }
    return delta;
}

function unwrapRuntimeFacts(runtime?: RuntimeFacts | ConnectorResult<RuntimeFacts>): RuntimeFacts {
    if (!runtime) {
        throw new Error(
            'No runtime facts in the report and no --inputs manifest with runtime data for view runtime-routes.',
        );
    }
    if ('connectorId' in runtime) {
        if (!runtime.facts) {
            throw new Error(runtime.statusLines.join(' ') || 'Runtime connector returned no facts.');
        }
        return runtime.facts;
    }
    return runtime;
}

export interface ViewRegistryEntry<F = any, I = ViewBuildInput> {
    id: ViewId;
    description: string;
    defaultOutput?: 'text';
    hasText?: boolean;
    hasCards?: boolean;
    defaultTechnique?: string;
    techniques: Record<string, TechniqueRenderer<F>>;
    interactiveTab?: string;
    buildFacts?: (input: I) => F;
    encodeText?: (facts: F) => string;
    encodeCards?: (facts: F) => CardBundle;
}

export const PICTURE_REGISTRY: Record<PictureViewId | 'runtime-routes' | 'runtime-delta', ViewRegistryEntry> &
    Record<string, ViewRegistryEntry | undefined> = {
    'link-changes': {
        id: 'link-changes',
        description: 'Cross-folder link changes (runtime vs type-only, upward and new cycles)',
        defaultOutput: 'text',
        hasText: true,
        hasCards: true,
        defaultTechnique: 'butterfly',
        techniques: {
            butterfly: renderLinkChangesButterfly,
        },
        buildFacts: (input) => buildLinkChangesFacts(input.report, { allFolders: input.allFolders }),
        encodeText: encodeLinkChangesText,
        encodeCards: encodeLinkChangesCards,
    },
    'quiet-changes': {
        id: 'quiet-changes',
        description: 'Quiet behaviour and public-contract changes per folder and unit',
        defaultOutput: 'text',
        hasText: true,
        hasCards: true,
        defaultTechnique: 'board',
        techniques: {
            board: renderQuietChangesBoard,
            treemap: renderQuietChangesTreemap,
        },
        buildFacts: (input) => buildQuietChangesFacts(input.report),
        encodeText: encodeQuietChangesText,
        encodeCards: encodeQuietChangesCards,
    },
    coverage: {
        id: 'coverage',
        description: 'Folder production lines, untested file lines, cold branches, and recent churn',
        defaultOutput: 'text',
        hasText: true,
        hasCards: true,
        defaultTechnique: 'board',
        techniques: {
            board: renderCoverageBoard,
        },
        buildFacts: (input) =>
            buildCoverageFacts(input.report, input.coverage ?? input.report.coverage, {
                allowRevisionMismatch: input.allowRevisionMismatch,
            }),
        encodeText: encodeCoverageText,
        encodeCards: encodeCoverageCards,
    },
    'co-change': {
        id: 'co-change',
        description: 'Folders that change together (Jaccard UPGMA+OLO matrix with cluster and unlinked frames)',
        defaultOutput: 'text',
        hasText: true,
        hasCards: true,
        defaultTechnique: 'matrix',
        techniques: {
            matrix: renderCoChangeMatrix,
        },
        buildFacts: (input) => buildCoChangeFacts(input.report),
        encodeText: encodeCoChangeText,
        encodeCards: encodeCoChangeCards,
    },
    'runtime-routes': {
        id: 'runtime-routes',
        description: 'Hot caller-to-callee folder routes, folder self time, and no-import flags from runtime profile',
        defaultOutput: 'text',
        hasText: true,
        hasCards: true,
        techniques: {},
        interactiveTab: 'radial',
        buildFacts: (input) => unwrapRuntimeFacts(input.runtime),
        encodeText: encodeRuntimeRoutesText,
        encodeCards: encodeRuntimeRoutesCards,
    },
    'runtime-delta': {
        id: 'runtime-delta',
        description: 'Base-to-head runtime share delta with measured noise threshold, or single-profile snapshot',
        defaultOutput: 'text',
        hasText: true,
        hasCards: true,
        techniques: {},
        buildFacts: unwrapRuntimeDeltaFacts,
        encodeText: encodeRuntimeDeltaText,
        encodeCards: encodeRuntimeDeltaCards,
    },
};

// @topic png-canvas-raster
export function describeViewEntry(entry: ViewRegistryEntry): ViewRegistryDescriptor {
    const techniques = Object.keys(entry.techniques);
    const descriptor: ViewRegistryDescriptor = {
        schemaVersion: 1,
        id: entry.id,
        description: entry.description,
        defaultOutput: entry.defaultOutput ?? 'text',
        hasText: entry.hasText ?? true,
        hasCards: entry.hasCards ?? true,
        hasPicture: techniques.length > 0,
        techniques,
    };
    if (entry.defaultTechnique !== undefined) descriptor.defaultTechnique = entry.defaultTechnique;
    if (entry.interactiveTab !== undefined) descriptor.interactiveTab = entry.interactiveTab;
    return descriptor;
}

// @topic png-canvas-raster
export function registerTechnique<F>(viewId: ViewId, name: string, renderer: TechniqueRenderer<F>): void {
    const entry = PICTURE_REGISTRY[viewId];
    if (!entry) throw new Error(`Unknown view ${viewId}; available: ${Object.keys(PICTURE_REGISTRY).join(', ')}`);
    entry.techniques[name] = renderer;
}

// @topic png-canvas-raster
export function renderViewPicture<F>(viewId: ViewId, facts: F, technique?: string): PictureRenderResult {
    const entry = PICTURE_REGISTRY[viewId];
    if (!entry) throw new Error(`Unknown view ${viewId}; available: ${Object.keys(PICTURE_REGISTRY).join(', ')}`);
    const tech = technique ?? entry.defaultTechnique;
    if (!tech || Object.keys(entry.techniques).length === 0) {
        throw new Error(`View ${viewId} has no picture renderer (text and cards only)`);
    }
    const fn = entry.techniques[tech];
    if (!fn) {
        throw new Error(
            `Unknown technique ${tech} for ${viewId}; available: ${Object.keys(entry.techniques).join(', ')}`,
        );
    }
    return fn(facts);
}
