// @feature review-picture-generation

import type { RuntimeDeltaFacts, RuntimeFacts } from '../runtime/model';
import { RUNTIME_TOP_FOLDERS, RUNTIME_TOP_ROUTES, selectRuntimeDeltaRows } from './encode';
import { cmpCi, cmpStr } from './facts';
import type {
    CardBundle,
    CoChangeCluster,
    CoChangeFacts,
    CoverageFacts,
    CoverageTrackSpec,
    LinkChangesFacts,
    PictureRenderResult,
    PictureSidecar,
    QuietChangesFacts,
    TrackSpec,
} from './model';
import { GREY_STEPS } from './render';

export const MAX_PICTURE_SIDE_PX = 2000;
export const MIN_TEXT_SIZE_PX = 13;
export const MIN_MARK_SIZE_PX = 6;
export const MAX_CALLOUTS = 15;
const FOLDER_LABEL_ROLES = new Set(['row-label', 'col-label', 'callout-label', 'tile-label']);
const GREY_REV: Record<string, 'a' | 'b' | 'c' | 'd'> = {
    [GREY_STEPS.a]: 'a',
    [GREY_STEPS.b]: 'b',
    [GREY_STEPS.c]: 'c',
    [GREY_STEPS.d]: 'd',
};

function expect(cond: unknown, msg: string): asserts cond {
    if (!cond) throw new Error(`Picture verification failed: ${msg}`);
}

const unescapeXml = (s: string): string =>
    s
        .replace(/&quot;/g, '"')
        .replace(/&gt;/g, '>')
        .replace(/&lt;/g, '<')
        .replace(/&amp;/g, '&');

// @topic picture-verification
export function readPngDimensions(png: Uint8Array): { width: number; height: number } {
    expect(png.byteLength >= 24, 'PNG buffer too short');
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (let i = 0; i < sig.length; i++) expect(png[i] === sig[i], 'Invalid PNG signature');
    const ihdr = String.fromCharCode(png[12]!, png[13]!, png[14]!, png[15]!);
    expect(ihdr === 'IHDR', `Expected IHDR chunk, got ${ihdr}`);
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

// @topic picture-verification
export function verifyPictureSidecar(
    svg: string,
    sidecar: PictureSidecar,
    pngSize?: { width: number; height: number },
    allowedFolderLabels?: Iterable<string>,
): void {
    expect(
        sidecar.width > 0 &&
            sidecar.height > 0 &&
            sidecar.width <= MAX_PICTURE_SIDE_PX &&
            sidecar.height <= MAX_PICTURE_SIDE_PX,
        `Sidecar dimensions ${sidecar.width}x${sidecar.height} exceed ${MAX_PICTURE_SIDE_PX}px limit`,
    );
    if (pngSize) {
        expect(
            pngSize.width === sidecar.width && pngSize.height === sidecar.height,
            `PNG dimensions ${pngSize.width}x${pngSize.height} != sidecar ${sidecar.width}x${sidecar.height}`,
        );
    }

    const svgTexts: string[] = [];
    const textRe = /<text\s+x="([^"]+)"\s+y="([^"]+)"\s+font-size="(\d+)"[^>]*>([^<]*)<\/text>/g;
    let tm: RegExpExecArray | null;
    while ((tm = textRe.exec(svg)) !== null) {
        svgTexts.push(`${unescapeXml(tm[4]!)}\t${Number(tm[1])}\t${Number(tm[2])}\t${Number(tm[3])}`);
    }
    const sideTexts = sidecar.texts.map((t) => `${t.text}\t${t.x}\t${t.y}\t${t.size}`);
    expect(
        svgTexts.slice().sort().join('\n') === sideTexts.slice().sort().join('\n'),
        'SVG <text> elements do not match sidecar texts',
    );

    const svgMarks: string[] = [];
    const svgSubmarks: string[] = [];
    const rectRe =
        /<rect\s+x="([^"]+)"\s+y="([^"]+)"\s+width="([^"]+)"\s+height="([^"]+)"[^>]*fill="([^"]+)"\s+stroke="([^"]+)"\s+stroke-width="[^"]+"(?:\s+data-(mark|submark)="([^"]+)")?\/>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rectRe.exec(svg)) !== null) {
        if (rm[7] === 'mark') {
            svgMarks.push(
                `${rm[8]}\t${Number(rm[1])}\t${Number(rm[2])}\t${Number(rm[3])}\t${Number(rm[4])}\t${rm[5]}\t${rm[6]}`,
            );
        } else if (rm[7] === 'submark') {
            svgSubmarks.push(
                `${rm[8]}\t${Number(rm[1])}\t${Number(rm[2])}\t${Number(rm[3])}\t${Number(rm[4])}\t${rm[5]}`,
            );
        }
    }
    const sideMarks = sidecar.marks.map(
        (m) => `${m.kind}\t${m.box[0]}\t${m.box[1]}\t${m.box[2]}\t${m.box[3]}\t${m.fill}\t${m.stroke}`,
    );
    const sideSubmarks = sidecar.submarks.map(
        (m) => `${m.kind}\t${m.box[0]}\t${m.box[1]}\t${m.box[2]}\t${m.box[3]}\t${m.fill}`,
    );
    expect(
        svgMarks.slice().sort().join('\n') === sideMarks.slice().sort().join('\n'),
        'SVG data-mark rects do not match sidecar marks',
    );
    expect(
        svgSubmarks.slice().sort().join('\n') === sideSubmarks.slice().sort().join('\n'),
        'SVG data-submark rects do not match sidecar submarks',
    );

    const folderLabels = new Set(allowedFolderLabels ?? sidecar.rows.map((r) => r.label));
    for (const t of sidecar.texts) {
        const isUnmodifiedFolderLabel = FOLDER_LABEL_ROLES.has(t.role) && folderLabels.has(t.text);
        expect(isUnmodifiedFolderLabel || !/\d/.test(t.text), `Digits are forbidden on drawn labels: "${t.text}"`);
        expect(t.size >= MIN_TEXT_SIZE_PX, `Text "${t.text}" size ${t.size}px < ${MIN_TEXT_SIZE_PX}px`);
        const [x1, y1, x2, y2] = t.box;
        expect(
            x1 >= 0 && y1 >= 0 && x2 <= sidecar.width && y2 <= sidecar.height,
            `Text "${t.text}" box [${t.box.join(', ')}] out of bounds ${sidecar.width}x${sidecar.height}`,
        );
    }

    for (let i = 0; i < sidecar.texts.length; i++) {
        const p = sidecar.texts[i]!.box;
        for (let j = i + 1; j < sidecar.texts.length; j++) {
            const q = sidecar.texts[j]!.box;
            expect(
                p[2] <= q[0] || q[2] <= p[0] || p[3] <= q[1] || q[3] <= p[1],
                `Text overlap between "${sidecar.texts[i]!.text}" and "${sidecar.texts[j]!.text}"`,
            );
        }
    }

    const legendYs = new Set(sidecar.texts.filter((t) => t.role === 'legend').map((t) => t.y));
    expect(legendYs.size === 1, `Legend must sit on 1 line, got ${legendYs.size}`);

    const calloutCount = sidecar.texts.filter((t) => t.role === 'callout-label' || t.role === 'tile-label').length;
    expect(calloutCount <= MAX_CALLOUTS, `Callout count ${calloutCount} > ${MAX_CALLOUTS}`);

    for (const m of sidecar.marks) {
        expect(
            m.box[2] >= MIN_MARK_SIZE_PX && m.box[3] >= MIN_MARK_SIZE_PX,
            `Mark ${m.kind} (${m.folder ?? ''}/${m.track ?? ''}) size ${m.box[2]}x${m.box[3]} < ${MIN_MARK_SIZE_PX}px`,
        );
    }
}

function recoverBarValues(sc: PictureSidecar): Map<string, number> {
    const tmeta = new Map(sc.tracks.map((t) => [t.key, t]));
    const gotBars = new Map<string, number>();
    for (const m of sc.marks) {
        const [, by, mw, mh] = m.box;
        const cy = by + mh / 2;
        const row = sc.rows.find((r) => r.y[0] < cy && cy < r.y[0] + r.y[1]);
        expect(row && m.track, `Mark missing row or track: ${JSON.stringify(m)}`);
        const tm = tmeta.get(m.track)!;
        expect(tm, `Unknown track ${m.track}`);
        const frac = mw / tm.width;
        const ratio = tm.scale === 'sqrt' ? frac ** 2 : frac;
        gotBars.set(`${row.label}\t${m.track}`, Math.round(ratio * tm.max));
    }
    return gotBars;
}

// @topic picture-verification
export function verifyLinkChanges(
    facts: LinkChangesFacts,
    text: string,
    cards: CardBundle,
    render?: PictureRenderResult,
    pngSize?: { width: number; height: number },
): void {
    const wantFolders = facts.folders.slice().sort((a, b) => cmpCi(a.label, b.label));
    const wantPairs = facts.pairs.slice().sort((a, b) => cmpCi(a.src, b.src) || cmpCi(a.dst, b.dst));
    const lines = text.trimEnd().split('\n');
    expect(lines.length === 2 + wantFolders.length + wantPairs.length, 'RV1 text line count != facts');
    expect(lines[0]!.startsWith('# ') && lines[1]!.startsWith('# '), 'RV1 text header');

    const idxLines = cards.index.trimEnd().split('\n');
    expect(
        idxLines[0]!.startsWith('# ') &&
            JSON.stringify(idxLines.slice(1).map((l) => l.split('\t'))) ===
                JSON.stringify(wantFolders.map((r) => [`cards/${r.label}.txt`, r.label])),
        'RV1 cards INDEX mismatch',
    );
    expect(
        JSON.stringify(Object.keys(cards.cards).sort()) === JSON.stringify(wantFolders.map((r) => r.label).sort()),
        'RV1 cards folder set mismatch',
    );

    const hdrRe =
        /^folder=(\S+) tier=(\d+) order=(\d+) files=(\d+)->(\d+)\(~(\d+)\) pairs=(\d+)\(out=(\d+),in=(\d+),coral=(\d+)\) added=(\d+) removed=(\d+) modified=(\d+) out=\+(\d+)\/-(\d+)\/~(\d+) in=\+(\d+)\/-(\d+)\/~(\d+) rt=\+(\d+)\/-(\d+)\(coral=\+(\d+)\) ty=\+(\d+)\/-(\d+)$/;
    const cardTotals = new Map<string, { added: number; removed: number; modified: number }>();
    let totalPartnerRows = 0;

    for (const r of wantFolders) {
        const fn = r.label;
        const clines = cards.cards[fn]!.trimEnd().split('\n');
        const hm = hdrRe.exec(clines[0]!);
        expect(hm && hm[1] === fn, `RV1 card header ${fn}: ${clines[0]}`);
        const hv = hm.slice(2).map(Number);
        expect(
            hv[5] === clines.length - 1 &&
                hv[6]! + hv[7]! === hv[5] &&
                hv[9] === r.added &&
                hv[10] === r.removed &&
                hv[11] === r.modified &&
                hv[18] === r.addedRuntime &&
                hv[19] === r.removedRuntime &&
                hv[20] === r.addedCoralRuntime &&
                hv[21] === r.addedType &&
                hv[22] === r.removedType,
            `RV1 card folder != facts ${fn}`,
        );
        cardTotals.set(fn, { added: hv[9]!, removed: hv[10]!, modified: hv[11]! });
        totalPartnerRows += clines.length - 1;
    }
    expect(totalPartnerRows === wantPairs.length * 2, 'RV1 total card partner rows != 2 * pairs');

    if (render) {
        verifyPictureSidecar(
            render.svg,
            render.sidecar,
            pngSize,
            facts.folders.map((r) => r.label),
        );
        const sc = render.sidecar;
        const wantRows = facts.folders
            .slice()
            .sort(
                (a, b) =>
                    b.totalChanged - a.totalChanged ||
                    b.added - a.added ||
                    cmpStr(a.label.toLowerCase(), b.label.toLowerCase()),
            );
        const rowLabels = sc.texts
            .filter((t) => t.role === 'row-label')
            .slice()
            .sort((a, b) => a.y - b.y)
            .map((t) => t.text);
        expect(
            JSON.stringify(rowLabels) === JSON.stringify(wantRows.map((r) => r.label)),
            'RV1-T3 row labels != sorted folders',
        );
        const gotBars = recoverBarValues(sc);
        for (const r of wantRows) {
            const cardF = cardTotals.get(r.label)!;
            for (const k of ['removed', 'added', 'modified'] as const) {
                const barVal = gotBars.get(`${r.label}\t${k}`) ?? 0;
                expect(
                    barVal === r[k] && barVal === cardF[k],
                    `RV1-T3 card-to-picture parity mismatch on ${r.label}.${k}: bar=${barVal}, card=${cardF[k]}`,
                );
            }
        }
    }
}

// @topic picture-verification
export function verifyQuietChanges(
    facts: QuietChangesFacts,
    text: string,
    cards: CardBundle,
    render?: PictureRenderResult,
    pngSize?: { width: number; height: number },
): void {
    const wantFolders = facts.allFolders.slice().sort((a, b) => cmpCi(a.label, b.label));
    const lines = text.trimEnd().split('\n');
    expect(lines.length === 2 + wantFolders.length + facts.units.length, 'RV2 text line count != facts');
    expect(lines[0]!.startsWith('# ') && lines[1]!.startsWith('# '), 'RV2 text header');

    const idxLines = cards.index.trimEnd().split('\n');
    expect(
        idxLines[0]!.startsWith('# ') &&
            JSON.stringify(idxLines.slice(1).map((l) => l.split('\t'))) ===
                JSON.stringify(wantFolders.map((r) => [`cards/${r.label}.txt`, r.label])),
        'RV2 cards INDEX mismatch',
    );
    expect(
        JSON.stringify(Object.keys(cards.cards).sort()) === JSON.stringify(wantFolders.map((r) => r.label).sort()),
        'RV2 cards folder set mismatch',
    );

    const hdrRe =
        /^folder=(\S+) base_files=(\d+) head_files=(\d+) changed_files=(\d+) changed_lines=(\d+) modified_decls=(\d+) total_units=(\d+) quiet_units=(\d+) both_units=(\d+) contract_only_units=(\d+) gate_throw_deltas=(\d+) write_deltas=(\d+) guarded_op_deltas=(\d+) removed_exports=(\d+) unchanged_callers=(\d+) untested_decision_units=(\d+)$/;
    const cardTrackMap = new Map<string, Record<TrackSpec['key'], number>>();
    const cardUnitCounts = new Map<string, { totalUnits: number; quietUnits: number; bothUnits: number }>();
    let totalCardUnits = 0;

    for (const r of wantFolders) {
        const fn = r.label;
        const clines = cards.cards[fn]!.trimEnd().split('\n');
        const hm = hdrRe.exec(clines[0]!);
        expect(hm && hm[1] === fn, `RV2 card header ${fn}: ${clines[0]}`);
        const hv = hm.slice(2).map(Number);
        expect(
            clines.length - 1 === r.totalUnits &&
                hv[5] === r.totalUnits &&
                hv[6] === r.quietUnits &&
                hv[7] === r.bothUnits &&
                hv[8] === r.contractOnlyUnits &&
                hv[9] === r.gateThrowDefaultDeltas &&
                hv[10] === r.writeDeltas &&
                hv[11] === r.guardedOpDeltas &&
                hv[12] === r.removedExports,
            `RV2 card folder != facts ${fn}`,
        );
        cardTrackMap.set(fn, {
            decisionUnits: hv[6]! + hv[7]!,
            gateThrowDefaultDeltas: hv[9]!,
            writeDeltas: hv[10]!,
            contractUnits: hv[7]! + hv[8]!,
        });
        cardUnitCounts.set(fn, {
            totalUnits: hv[5]!,
            quietUnits: hv[6]!,
            bothUnits: hv[7]!,
        });
        totalCardUnits += clines.length - 1;
    }
    expect(totalCardUnits === facts.units.length, 'RV2 card unit total != facts');

    if (render) {
        verifyPictureSidecar(
            render.svg,
            render.sidecar,
            pngSize,
            facts.allFolders.map((r) => r.label),
        );
        const sc = render.sidecar;
        const rows = facts.folders;
        const isTreemap = sc.tracks.length === 0 && sc.marks.some((m) => m.kind === 'tile');
        if (isTreemap) {
            const tileLabels = sc.texts.filter((t) => t.role === 'tile-label');
            expect(
                tileLabels.length <= MAX_CALLOUTS &&
                    JSON.stringify(tileLabels.map((t) => t.text)) === JSON.stringify(sc.labelledTiles ?? []),
                'RV2-T3 tile labels mismatch',
            );
            const legTxt = sc.texts
                .filter((t) => t.role === 'legend')
                .map((t) => t.text)
                .join(' ');
            expect(!legTxt.includes('sqrt'), 'RV2-T3 legend must not say sqrt');

            const byFl = new Map(rows.map((r) => [r.label, r]));
            const totUnits = rows.reduce((s, r) => s + r.totalUnits, 0);
            const subs = new Map(sc.marks.filter((m) => m.kind === 'subsystem').map((m) => [m.area!, m]));
            const wantSubs = new Map<string, number>();
            for (const r of rows) {
                wantSubs.set(r.area, (wantSubs.get(r.area) ?? 0) + r.totalUnits);
            }
            expect(
                JSON.stringify([...subs.keys()].sort()) === JSON.stringify([...wantSubs.keys()].sort()),
                'RV2-T3 subsystem set != active areas',
            );
            const totSubArea = [...subs.values()].reduce((s, m) => s + m.box[2] * m.box[3], 0);
            for (const [area, m] of subs.entries()) {
                const wantAreaUnits = wantSubs.get(area)!;
                expect(m.totalUnits === wantAreaUnits, `RV2-T3 subsystem units ${area}`);
                const fracSub = (m.box[2] * m.box[3]) / totSubArea;
                expect(
                    Math.abs(fracSub - wantAreaUnits / totUnits) < 1e-4,
                    `RV2-T3 subsystem linear area ${area}: ${fracSub.toFixed(5)}`,
                );
            }

            const tiles = new Map(sc.marks.filter((m) => m.kind === 'tile').map((m) => [m.folder!, m]));
            expect(
                JSON.stringify([...tiles.keys()].sort()) === JSON.stringify([...byFl.keys()].sort()),
                'RV2-T3 tile set != active folders',
            );
            const totArea = [...tiles.values()].reduce((s, m) => s + m.box[2] * m.box[3], 0);
            const quietSm = new Map(sc.submarks.filter((m) => m.kind === 'quietShare').map((m) => [m.folder!, m]));
            const bothSm = new Map(sc.submarks.filter((m) => m.kind === 'bothShare').map((m) => [m.folder!, m]));

            for (const [fl, m] of tiles.entries()) {
                const r = byFl.get(fl)!;
                const cardU = cardUnitCounts.get(fl)!;
                const [, , bw, bh] = m.box;
                expect(
                    m.totalUnits === r.totalUnits && m.totalUnits === cardU.totalUnits && m.area === r.area,
                    `RV2-T3 tile meta/card parity ${fl}`,
                );
                const fracArea = (bw * bh) / totArea;
                const fracWt = r.totalUnits / totUnits;
                expect(
                    Math.abs(fracArea - fracWt) < 0.015,
                    `RV2-T3 tile linear area ratio ${fl}: ${fracArea.toFixed(4)} vs ${fracWt.toFixed(4)}`,
                );
                const qGot = quietSm.get(fl)?.box[2] ?? 0;
                const bGot = bothSm.get(fl)?.box[2] ?? 0;
                expect(Math.abs(qGot - bw * (cardU.quietUnits / cardU.totalUnits)) <= 0.02, `RV2-T3 quietShare ${fl}`);
                expect(Math.abs(bGot - bw * (cardU.bothUnits / cardU.totalUnits)) <= 0.02, `RV2-T3 bothShare ${fl}`);
            }

            for (const t of tileLabels) {
                const [bx, by, bw, bh] = tiles.get(t.text)!.box;
                const tb = t.box;
                expect(
                    bx <= tb[0] && tb[2] <= bx + bw && by <= tb[1] && tb[3] <= by + bh,
                    `RV2-T3 label outside tile: ${t.text}`,
                );
            }
            return;
        }

        const rowLabels = sc.texts
            .filter((t) => t.role === 'row-label')
            .slice()
            .sort((a, b) => a.y - b.y)
            .map((t) => t.text);
        const trackHeaders = sc.texts
            .filter((t) => t.role === 'track-header')
            .slice()
            .sort((a, b) => a.x - b.x)
            .map((t) => t.text);
        expect(
            JSON.stringify(rowLabels) === JSON.stringify(rows.map((r) => r.label)),
            'RV2-T1 row labels != active folders',
        );
        expect(
            JSON.stringify(trackHeaders) === JSON.stringify(facts.tracks.map((t) => t.label)),
            'RV2-T1 track headers != tracks',
        );
        const gotBars = recoverBarValues(sc);
        for (const r of rows) {
            const cardF = cardTrackMap.get(r.label)!;
            for (const tr of facts.tracks) {
                const k = tr.key;
                const barVal = gotBars.get(`${r.label}\t${k}`) ?? 0;
                expect(
                    barVal === r[k] && barVal === cardF[k],
                    `RV2-T1 card-to-picture parity mismatch on ${r.label}.${k}: bar=${barVal}, card=${cardF[k]}`,
                );
            }
        }
    }
}

// @topic picture-verification
export function verifyCoverage(
    facts: CoverageFacts,
    text: string,
    cards: CardBundle,
    render?: PictureRenderResult,
    pngSize?: { width: number; height: number },
): void {
    const lines = text.trimEnd().split('\n');
    expect(lines.length === 2 + facts.files.length, 'V2 text line count != facts');
    expect(lines[0]!.startsWith('# ') && lines[1]!.startsWith('# '), 'V2 text header');
    if (facts.coverageMissing) {
        expect(lines[0]!.includes('coverage missing'), 'V2 text header must state coverage missing');
    } else if (facts.coverageRevisionStatus === 'unchecked') {
        expect(lines[0]!.includes('could not be checked'), 'V2 text header must disclose unchecked coverage revision');
    }

    for (let i = 0; i < facts.files.length; i++) {
        const want = facts.files[i]!;
        const cols = lines[2 + i]!.split('\t');
        expect(cols.length === 8, `V2 text file row column count: ${lines[2 + i]}`);
        const wantSt = want.status === 'missing' ? 'coverage-missing' : want.status;
        expect(
            cols[0] === want.path &&
                cols[1] === want.folder &&
                Number(cols[2]) === want.lines &&
                cols[3] === (want.hits === null ? '-' : String(want.hits)) &&
                cols[4] === (want.branchArms === null ? '-' : String(want.branchArms)) &&
                cols[5] === (want.unhitBranchArms === null ? '-' : String(want.unhitBranchArms)) &&
                Number(cols[6]) === want.churn &&
                cols[7] === wantSt,
            `V2 text file row mismatch at ${want.path}`,
        );
    }

    const rowsAlpha = facts.rows.slice().sort((a, b) => cmpCi(a.label, b.label));
    const idxLines = cards.index.trimEnd().split('\n');
    expect(
        idxLines[0]!.startsWith('# ') &&
            JSON.stringify(idxLines.slice(1).map((l) => l.split('\t'))) ===
                JSON.stringify(rowsAlpha.map((r) => [`cards/${r.label}.txt`, r.label])),
        'V2 cards INDEX mismatch',
    );
    expect(
        JSON.stringify(Object.keys(cards.cards).sort()) === JSON.stringify(rowsAlpha.map((r) => r.label).sort()),
        'V2 cards folder set mismatch',
    );

    const hdrRe =
        /^folder=(\S+) files=(\d+) not_loaded_files=(\d+) lines=(\d+) untested_lines=(\d+) not_loaded_lines=(\d+) cold_branches=(\d+) churn=(\d+) coverage=(\S+)$/;
    const fileRe =
        /^file\t(\S+)\tlines=(\d+)\thits=(-|\d+)\tbranch_arms=(-|\d+)\tunhit_branch_arms=(-|\d+)\tchurn=(\d+)\tstatus=(loaded|not-loaded|coverage-missing)$/;
    const cardTracks = new Map<string, Record<CoverageTrackSpec['key'], number>>();
    let totalCardFiles = 0;

    for (const r of rowsAlpha) {
        const fn = r.label;
        const clines = cards.cards[fn]!.trimEnd().split('\n');
        const hm = hdrRe.exec(clines[0]!);
        expect(hm && hm[1] === fn, `V2 card header ${fn}: ${clines[0]}`);
        const hv = hm.slice(2, 9).map(Number);
        expect(
            hv[0] === clines.length - 1 &&
                hv[0] === r.files &&
                hv[1] === r.notLoadedFiles &&
                hv[2] === r.lines &&
                hv[3] === r.untestedLines &&
                hv[4] === r.notLoadedLines &&
                hv[5] === r.coldBranches &&
                hv[6] === r.churn,
            `V2 card folder != facts ${fn}`,
        );
        let sumLines = 0;
        let sumUntested = 0;
        let sumNotLoadedFiles = 0;
        let sumNotLoadedLines = 0;
        let sumCold = 0;
        let sumChurn = 0;
        for (const fl of clines.slice(1)) {
            const fm = fileRe.exec(fl);
            expect(fm, `V2 card file row ${fn}: ${fl}`);
            const fLines = Number(fm[2]);
            const fHits = fm[3] === '-' ? null : Number(fm[3]);
            const fUnhit = fm[5] === '-' ? null : Number(fm[5]);
            const fChurn = Number(fm[6]);
            const fSt = fm[7]!;
            sumLines += fLines;
            sumChurn += fChurn;
            if (!facts.coverageMissing) {
                if (fSt === 'not-loaded') {
                    sumNotLoadedFiles += 1;
                    sumNotLoadedLines += fLines;
                }
                if (fHits === 0) sumUntested += fLines;
                if ((fHits ?? 0) > 0) sumCold += fUnhit ?? 0;
            }
        }
        expect(
            sumLines === r.lines &&
                sumUntested === r.untestedLines &&
                sumNotLoadedFiles === r.notLoadedFiles &&
                sumNotLoadedLines === r.notLoadedLines &&
                sumCold === r.coldBranches &&
                sumChurn === r.churn,
            `V2 card file sums != header ${fn}`,
        );
        cardTracks.set(fn, {
            lines: hv[2]!,
            untestedLines: hv[3]!,
            coldBranches: hv[5]!,
            churn: hv[6]!,
        });
        totalCardFiles += clines.length - 1;
    }
    expect(totalCardFiles === facts.files.length, 'V2 card total files != facts');

    if (render) {
        verifyPictureSidecar(
            render.svg,
            render.sidecar,
            pngSize,
            facts.rows.map((r) => r.label),
        );
        const sc = render.sidecar;
        const rowLabels = sc.texts
            .filter((t) => t.role === 'row-label')
            .slice()
            .sort((a, b) => a.y - b.y)
            .map((t) => t.text);
        const trackHeaders = sc.texts
            .filter((t) => t.role === 'track-header')
            .slice()
            .sort((a, b) => a.x - b.x)
            .map((t) => t.text);
        expect(
            JSON.stringify(rowLabels) === JSON.stringify(facts.rows.map((r) => r.label)),
            'V2 row labels != sorted rows',
        );
        expect(
            JSON.stringify(trackHeaders) === JSON.stringify(facts.tracks.map((t) => t.label)),
            'V2 track headers != tracks',
        );
        const legTxt = sc.texts
            .filter((t) => t.role === 'legend')
            .map((t) => t.text)
            .join(' ');
        if (facts.coverageMissing) {
            expect(legTxt.includes('coverage missing'), 'V2 legend must state coverage missing');
        } else if (facts.coverageRevisionStatus === 'unchecked') {
            expect(legTxt.includes('coverage revision unchecked'), 'V2 legend must disclose unchecked revision');
        }

        const gotBars = recoverBarValues(sc);
        for (const r of facts.rows) {
            const cardF = cardTracks.get(r.label)!;
            for (const tr of facts.tracks) {
                const k = tr.key;
                const barVal = gotBars.get(`${r.label}\t${k}`) ?? 0;
                expect(
                    barVal === r[k] && barVal === cardF[k],
                    `V2 card-to-picture parity mismatch on ${r.label}.${k}: bar=${barVal}, card=${cardF[k]}`,
                );
            }
        }
    }
}

// @topic picture-verification
export function verifyCoChange(
    facts: CoChangeFacts,
    text: string,
    cards: CardBundle,
    render?: PictureRenderResult,
    pngSize?: { width: number; height: number },
): void {
    const clusterOf = new Map<string, string>();
    facts.clusters.forEach((c, idx) => {
        const cid = `K${String(idx + 1).padStart(2, '0')}`;
        for (const f of c.folders) clusterOf.set(f, cid);
    });

    const wantFolders = facts.folders.slice().sort((a, b) => cmpCi(a.label, b.label));
    const wantPairs = facts.pairs.slice().sort((a, b) => cmpCi(a.a, b.a) || cmpCi(a.b, b.b));
    const lines = text.trimEnd().split('\n');
    expect(lines.length === 2 + wantFolders.length + wantPairs.length, 'V1 text line count != facts');
    expect(lines[0]!.startsWith('# ') && lines[1]!.startsWith('# '), 'V1 text header');

    const gotFolders: { label: string; activeCommits: number }[] = [];
    const gotPairs: { a: string; b: string; cochange: number; runtimeLink: boolean; coral: boolean }[] = [];
    for (const l of lines.slice(2)) {
        const p = l.split('\t');
        if (p[0] === 'folder') {
            expect(p.length === 4 && p[3] === (clusterOf.get(p[1]!) ?? '-'), `V1 text folder row: ${l}`);
            gotFolders.push({ label: p[1]!, activeCommits: Number(p[2]) });
        } else {
            expect(p[0] === 'pair' && p.length === 5, `V1 text pair row: ${l}`);
            const cochange = Number(p[3]);
            const runtimeLink = p[4] === '1';
            gotPairs.push({
                a: p[1]!,
                b: p[2]!,
                cochange,
                runtimeLink,
                coral: cochange >= facts.coralMinCommits && !runtimeLink,
            });
        }
    }
    expect(
        JSON.stringify(gotFolders) === JSON.stringify(wantFolders) &&
            JSON.stringify(gotPairs) === JSON.stringify(wantPairs),
        'V1 text != facts',
    );

    const idxLines = cards.index.trimEnd().split('\n');
    expect(
        idxLines[0]!.startsWith('# ') &&
            JSON.stringify(idxLines.slice(1).map((l) => l.split('\t'))) ===
                JSON.stringify(wantFolders.map((r) => [`cards/${r.label}.txt`, r.label])),
        'V1 cards INDEX mismatch',
    );
    expect(
        JSON.stringify(Object.keys(cards.cards).sort()) === JSON.stringify(wantFolders.map((r) => r.label).sort()),
        'V1 cards folder set mismatch',
    );

    const hdrRe =
        /^folder=(\S+) active_commits=(\d+) commits_window=(\d+) coral_min_commits=(\d+) partners=(\d+) coral_partners=(\d+) cluster=(\S+) cluster_members=(\S*)$/;
    const partnerRe = /^partner\t(\S+)\tcochange=(\d+)\truntime_link=([01])\tcoral=([01])$/;
    const cardActiveCommits = new Map<string, number>();
    const cardPairs = new Map<
        string,
        { a: string; b: string; cochange: number; runtimeLink: boolean; coral: boolean }
    >();

    for (const r of wantFolders) {
        const fn = r.label;
        const clines = cards.cards[fn]!.trimEnd().split('\n');
        const hm = hdrRe.exec(clines[0]!);
        expect(
            hm &&
                hm[1] === fn &&
                Number(hm[2]) === r.activeCommits &&
                Number(hm[3]) === facts.commitsCount &&
                Number(hm[4]) === facts.coralMinCommits &&
                Number(hm[5]) === clines.length - 1,
            `V1 card header ${fn}: ${clines[0]}`,
        );
        const k = clusterOf.get(fn) ?? '-';
        const wantMem =
            k === '-'
                ? ''
                : [...clusterOf.entries()]
                      .filter(([, kk]) => kk === k)
                      .map(([f]) => f)
                      .sort(cmpCi)
                      .join(',');
        expect(hm[7] === k && hm[8] === wantMem, `V1 card cluster ${fn}`);
        cardActiveCommits.set(fn, Number(hm[2]));

        let coralCnt = 0;
        let prevPartner: { cochange: number; partner: string } | null = null;
        for (const pl of clines.slice(1)) {
            const pm = partnerRe.exec(pl);
            expect(pm, `V1 card partner row ${fn}: ${pl}`);
            const other = pm[1]!;
            const c = Number(pm[2]);
            const rt = pm[3] === '1';
            const cor = pm[4] === '1';
            expect(cor === (c >= facts.coralMinCommits && !rt), `V1 coral flag ${fn}->${other}`);
            if (prevPartner) {
                expect(
                    prevPartner.cochange > c || (prevPartner.cochange === c && cmpCi(prevPartner.partner, other) <= 0),
                    `V1 card partner sort order ${fn}`,
                );
            }
            prevPartner = { cochange: c, partner: other };
            if (cor) coralCnt++;
            const [a, b] = cmpCi(fn, other) <= 0 ? [fn, other] : [other, fn];
            const pk = `${a}\0${b}`;
            const rec = { a, b, cochange: c, runtimeLink: rt, coral: cor };
            const existing = cardPairs.get(pk);
            if (existing) {
                expect(JSON.stringify(existing) === JSON.stringify(rec), `V1 card pair mismatch ${a} ${b}`);
            } else {
                cardPairs.set(pk, rec);
            }
        }
        expect(coralCnt === Number(hm[6]), `V1 card coral partner count ${fn}`);
    }
    const sortedCardPairs = [...cardPairs.values()].sort((a, b) => cmpCi(a.a, b.a) || cmpCi(a.b, b.b));
    expect(JSON.stringify(sortedCardPairs) === JSON.stringify(wantPairs), 'V1 card pairs != facts');

    if (render) {
        const wantLabels = facts.folders.map((r) => r.label);
        verifyPictureSidecar(render.svg, render.sidecar, pngSize, wantLabels);
        const sc = render.sidecar;
        const rowLabels = sc.texts
            .filter((t) => t.role === 'row-label')
            .slice()
            .sort((a, b) => a.y - b.y)
            .map((t) => t.text);
        const colLabels = sc.texts
            .filter((t) => t.role === 'col-label')
            .slice()
            .sort((a, b) => a.x - b.x)
            .map((t) => t.text);
        expect(JSON.stringify(rowLabels) === JSON.stringify(wantLabels), 'V1 row labels != facts');
        expect(JSON.stringify(colLabels) === JSON.stringify(wantLabels), 'V1 col labels != facts');

        const x0 = sc.x0!;
        const y0 = sc.y0!;
        const cell = sc.cell!;
        const bw = sc.bw!;
        const maxAct = sc.maxActive!;
        const cells = new Map<string, string>();
        const corals = new Set<string>();
        const clusters: CoChangeCluster[] = [];
        const marginals = new Map<string, number>();

        for (const m of sc.marks) {
            const [bx, by, mw, mh] = m.box;
            const col = Math.floor((bx + mw / 2 - x0) / cell);
            const row = Math.floor((by + mh / 2 - y0) / cell);
            if (m.kind === 'cell') {
                const key = `${wantLabels[row]}\0${wantLabels[col]}`;
                expect(!cells.has(key) && row !== col, `V1 duplicate or diagonal cell: ${key}`);
                cells.set(key, GREY_REV[m.fill]!);
            } else if (m.kind === 'coral') {
                corals.add(`${wantLabels[row]}\0${wantLabels[col]}`);
            } else if (m.kind === 'cluster') {
                const s0 = Math.round((bx - x0) / cell);
                const e0 = s0 + Math.round(mw / cell) - 1;
                clusters.push({ start: s0, end: e0, folders: wantLabels.slice(s0, e0 + 1) });
            } else if (m.kind === 'marginal') {
                marginals.set(wantLabels[row]!, Math.round((mw / bw) * maxAct));
            }
        }

        const wantCells = new Map<string, string>();
        const wantCorals = new Set<string>();
        for (const p of facts.pairs) {
            const b = facts.steps.filter((s) => p.cochange >= s.min).pop()!.bucket;
            for (const [u, v] of [
                [p.a, p.b],
                [p.b, p.a],
            ] as const) {
                wantCells.set(`${u}\0${v}`, b);
                if (p.coral) wantCorals.add(`${u}\0${v}`);
            }
        }
        expect(
            cells.size === wantCells.size &&
                [...wantCells.entries()].every(([k, v]) => cells.get(k) === v) &&
                corals.size === wantCorals.size &&
                [...wantCorals].every((k) => corals.has(k)) &&
                JSON.stringify(clusters) === JSON.stringify(facts.clusters),
            'V1 cells/corals/clusters != facts',
        );
        for (const r of facts.folders) {
            const cardAct = cardActiveCommits.get(r.label)!;
            const barAct = marginals.get(r.label) ?? 0;
            expect(
                barAct === r.activeCommits && barAct === cardAct,
                `V1 card-to-picture marginal parity mismatch on ${r.label}: bar=${barAct}, card=${cardAct}`,
            );
        }
    }
}

// @topic picture-verification
export function verifyRuntimeRoutes(
    facts: RuntimeFacts,
    text: string,
    cards: CardBundle,
    render?: PictureRenderResult,
    topRoutes = RUNTIME_TOP_ROUTES,
    topFolders = RUNTIME_TOP_FOLDERS,
): void {
    expect(!render, 'runtime-routes is text and cards only and must not produce a picture render');
    const lines = text.trimEnd().split('\n');
    const headerLines = lines.filter((l) => l.startsWith('# '));
    const routeLines = lines.filter((l) => l.startsWith('route\t'));
    const folderLines = lines.filter((l) => l.startsWith('folder\t'));

    expect(headerLines.length >= 4, 'Runtime-routes text missing header/caveats');
    expect(
        headerLines.some((l) => l.includes('Caveat (window)')) &&
            headerLines.some((l) => l.includes('Caveat (libraries)')) &&
            headerLines.some((l) => l.includes('Caveat (overhead)')),
        'Runtime-routes text must include window, libraries, and overhead caveats',
    );
    expect(
        lines.length === headerLines.length + routeLines.length + folderLines.length,
        'Runtime-routes unexpected row kind',
    );

    const wantRoutes = facts.routes.slice(0, topRoutes);
    expect(routeLines.length === wantRoutes.length, 'Runtime-routes route row count != facts');
    for (let i = 0; i < wantRoutes.length; i++) {
        const want = wantRoutes[i]!;
        const cols = routeLines[i]!.split('\t');
        expect(cols.length === 8, `Runtime-routes route row column count: ${routeLines[i]}`);
        expect(
            cols[1] === want.callerFolder &&
                cols[2] === want.calleeFolder &&
                Number(cols[3]) === want.unionMs &&
                cols[5] === (want.calls === null ? '-' : String(want.calls)) &&
                cols[6] === String(Number(want.noImport)) &&
                Number(cols[7]) === (want.filePairs ?? 0),
            `Runtime-routes route row mismatch at ${want.callerFolder} -> ${want.calleeFolder}`,
        );
    }

    const wantFolders = facts.folders.filter((f) => f.selfMs > 0 || (f.stackMs ?? 0) > 0).slice(0, topFolders);
    expect(folderLines.length === wantFolders.length, 'Runtime-routes folder row count != facts');
    for (let i = 0; i < wantFolders.length; i++) {
        const want = wantFolders[i]!;
        const cols = folderLines[i]!.split('\t');
        expect(cols.length === 7, `Runtime-routes folder row column count: ${folderLines[i]}`);
        expect(
            cols[1] === want.folder &&
                Number(cols[2]) === want.selfMs &&
                Number(cols[4]) === (want.stackMs ?? 0) &&
                cols[6] === (want.calls === null || want.calls === undefined ? '-' : String(want.calls)),
            `Runtime-routes folder row mismatch at ${want.folder}`,
        );
    }

    const folderSet = new Set<string>(facts.folders.map((f) => f.folder));
    for (const r of facts.routes) {
        folderSet.add(r.callerFolder);
        folderSet.add(r.calleeFolder);
    }
    for (const fp of facts.filePairs ?? []) {
        folderSet.add(fp.callerFolder);
        folderSet.add(fp.calleeFolder);
    }
    const wantCardFolders = [...folderSet].sort(cmpCi);
    const idxLines = cards.index.trimEnd().split('\n');
    expect(
        idxLines[0]!.startsWith('# ') &&
            JSON.stringify(idxLines.slice(1).map((l) => l.split('\t'))) ===
                JSON.stringify(wantCardFolders.map((fn) => [`cards/${fn}.txt`, fn])),
        'Runtime-routes cards INDEX mismatch',
    );
    expect(
        JSON.stringify(Object.keys(cards.cards).sort()) === JSON.stringify(wantCardFolders.slice().sort()),
        'Runtime-routes cards folder set mismatch',
    );

    const hdrRe =
        /^folder=(\S+) self_ms=(\d+(?:\.\d+)?) self_share=(\d+\.\d+)% stack_ms=(\d+(?:\.\d+)?) stack_share=(\d+\.\d+)% calls=(-|\d+) routes_out=(\d+) routes_in=(\d+) no_import_routes=(\d+)$/;
    const folderByName = new Map(facts.folders.map((f) => [f.folder, f]));
    let totalCardRouteRows = 0;
    for (const fn of wantCardFolders) {
        const clines = cards.cards[fn]!.trimEnd().split('\n');
        const hm = hdrRe.exec(clines[0]!);
        expect(hm && hm[1] === fn, `Runtime-routes card header ${fn}: ${clines[0]}`);
        const f = folderByName.get(fn) ?? { selfMs: 0, stackMs: 0, calls: null };
        expect(
            Number(hm[2]) === f.selfMs &&
                Number(hm[4]) === (f.stackMs ?? 0) &&
                hm[6] === (f.calls === null || f.calls === undefined ? '-' : String(f.calls)),
            `Runtime-routes card folder != facts ${fn}`,
        );
        const routeRows = clines.slice(1).filter((l) => l.startsWith('route\t'));
        expect(Number(hm[7]) + Number(hm[8]) === routeRows.length, `Runtime-routes card route count ${fn}`);
        totalCardRouteRows += routeRows.length;
    }
    expect(totalCardRouteRows === facts.routes.length * 2, 'Runtime-routes total card route rows != 2 * routes');
}

// @topic picture-verification
export function verifyRuntimeDelta(
    facts: RuntimeDeltaFacts,
    text: string,
    cards: CardBundle,
    render?: PictureRenderResult,
    topRoutes = RUNTIME_TOP_ROUTES,
    topFolders = RUNTIME_TOP_FOLDERS,
): void {
    expect(!render, 'runtime-delta is text and cards only and must not produce a picture render');
    const lines = text.trimEnd().split('\n');
    const headerLines = lines.filter((l) => l.startsWith('# '));
    const routeLines = lines.filter((l) => l.startsWith('route\t'));
    const folderLines = lines.filter((l) => l.startsWith('folder\t'));

    expect(headerLines.length >= 4, 'Runtime-delta text missing header/caveats');
    expect(
        headerLines.some((l) => l.includes('Threshold:')) &&
            headerLines.some((l) => l.includes(facts.threshold.source)),
        'Runtime-delta text must print threshold and its source',
    );
    if (facts.mode === 'snapshot') {
        expect(
            headerLines.some((l) => l.includes('no base profile: no change claim')),
            'Runtime-delta snapshot must state no base profile: no change claim',
        );
    }
    if (facts.ancestry === 'not-ancestor') {
        expect(
            headerLines.some((l) => l.toLowerCase().includes('not an ancestor')),
            'Runtime-delta must report when base is not an ancestor of head',
        );
    }
    if (facts.scenario === 'mismatch') {
        expect(
            headerLines.some((l) => l.toLowerCase().includes('scenario differs')),
            'Runtime-delta must report when scenario differs',
        );
    }
    expect(
        lines.length === headerLines.length + routeLines.length + folderLines.length,
        'Runtime-delta unexpected row kind',
    );

    const want = selectRuntimeDeltaRows(facts, topRoutes, topFolders);
    expect(routeLines.length === want.routes.length, 'Runtime-delta route row count != facts');
    for (let i = 0; i < want.routes.length; i++) {
        const w = want.routes[i]!;
        const cols = routeLines[i]!.split('\t');
        expect(cols.length === 13, `Runtime-delta route row column count: ${routeLines[i]}`);
        expect(
            cols[1] === w.callerFolder &&
                cols[2] === w.calleeFolder &&
                cols[3] === w.presence &&
                cols[4] === w.verdict &&
                cols[12] === String(Number(w.noImport)),
            `Runtime-delta route row mismatch at ${w.callerFolder} -> ${w.calleeFolder}`,
        );
    }

    expect(folderLines.length === want.folders.length, 'Runtime-delta folder row count != facts');
    for (let i = 0; i < want.folders.length; i++) {
        const w = want.folders[i]!;
        const cols = folderLines[i]!.split('\t');
        expect(cols.length === 11, `Runtime-delta folder row column count: ${folderLines[i]}`);
        expect(
            cols[1] === w.folder && cols[2] === w.presence && cols[3] === w.verdict,
            `Runtime-delta folder row mismatch at ${w.folder}`,
        );
    }

    const folderSet = new Set<string>(facts.folders.map((f) => f.folder));
    for (const r of facts.routes) {
        folderSet.add(r.callerFolder);
        folderSet.add(r.calleeFolder);
    }
    const wantCardFolders = [...folderSet].sort(cmpCi);
    const idxLines = cards.index.trimEnd().split('\n');
    expect(
        idxLines[0]!.startsWith('# ') &&
            JSON.stringify(idxLines.slice(1).map((l) => l.split('\t'))) ===
                JSON.stringify(wantCardFolders.map((fn) => [`cards/${fn}.txt`, fn])),
        'Runtime-delta cards INDEX mismatch',
    );
    expect(
        JSON.stringify(Object.keys(cards.cards).sort()) === JSON.stringify(wantCardFolders.slice().sort()),
        'Runtime-delta cards folder set mismatch',
    );
}
