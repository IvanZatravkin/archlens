// @feature checked-change-reports

import { PROOF_DISPLAY, type ArrowKind, type PortBundleSummary, type PortModel, type ProofLevel } from './model';

// @topic svg-diagram-drawing
export interface SvgPoint {
    x: number;
    y: number;
}

// @topic svg-diagram-drawing
export interface SvgRect extends SvgPoint {
    w: number;
    h: number;
}

export interface PortRowText {
    text: string;
    cls: 'port-name' | 'port-type' | 'port-tag' | 'badge';
    x: number;
    y: number;
    w: number;
    panelId?: string;
}

// @topic svg-diagram-drawing
export interface PortRowGeometry {
    port: PortModel;
    boxId: string;
    rowRect: SvgRect;
    pin: SvgPoint;
    twoLine?: boolean;
    sourceTagRects?: Array<SvgRect & { text: string }>;
    nameText: PortRowText;
    typeText?: PortRowText;
    toTagText?: PortRowText;
    /** Only on a port whose claim is not checked, authored or at fault. */
    proofPill?: SvgRect & { text: string; cls: string };
}

export interface BundleTextLine {
    text: string;
    cls: string;
    x: number;
    y: number;
    w: number;
    proofFor?: string;
}

// @topic svg-diagram-drawing
export interface BundleBracketGeometry {
    summary: PortBundleSummary;
    pictureId: string;
    arrowKind: ArrowKind;
    bracketPaths: string[];
    points: SvgPoint[];
    lines: BundleTextLine[];
}

// @topic xml-escaping
export const escSvg = (s: unknown): string =>
    String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

// @topic svg-diagram-drawing
/** Maps any proof level to its shared visual-grammar CSS class(es). */
export function proofWireClasses(proof: ProofLevel): string[] {
    return [PROOF_DISPLAY[proof].pillClass];
}

// @topic svg-diagram-drawing
/** Renders a rounded pill badge SVG pair (`pill-r` + `pill-t`) with optional semantic classes. */
export function renderBadgePillSvg(rect: SvgRect, text: string, cls = ''): string {
    const rx = Math.min(8, Math.floor(rect.h / 2));
    const clsPart = cls ? ` ${escSvg(cls)}` : '';
    const ty = rect.y + Math.round(rect.h * 0.72);
    return `<rect class="pill-r${clsPart}" x="${rect.x}" y="${rect.y}" width="${rect.w}" height="${rect.h}" rx="${rx}"/><text class="t-badge pill-t${clsPart}" x="${rect.x + rect.w / 2}" y="${ty}" text-anchor="middle">${escSvg(text)}</text>`;
}

// @topic svg-diagram-drawing
/** Renders one module contract port row inside a box, including pin, tags, name, type/typeRef link, and proof pill. */
export function renderPortRowSvg(port: PortRowGeometry): string {
    const p = port.port;
    const proofCls = proofWireClasses(p.proof).join(' ');
    const typePart = port.typeText
        ? port.typeText.panelId
            ? `<g class="port-type-link" data-open="${escSvg(port.typeText.panelId)}" tabindex="0" role="button" aria-label="${escSvg(`type ${port.typeText.text}`)}"><text class="t-port-type port-typeref" x="${port.typeText.x}" y="${port.typeText.y}">${escSvg(port.typeText.text)}</text></g>`
            : `<text class="t-port-type" x="${port.typeText.x}" y="${port.typeText.y}">${escSvg(port.typeText.text)}</text>`
        : '';
    const sourceTagPart = (port.sourceTagRects ?? [])
        .map((rect) => renderBadgePillSvg(rect, rect.text, 'port-tag'))
        .join('');
    const toTagPart = port.toTagText
        ? `<text class="t-port-tag" x="${port.toTagText.x}" y="${port.toTagText.y}">${escSvg(port.toTagText.text)}</text>`
        : '';
    const proofPart = port.proofPill ? renderBadgePillSvg(port.proofPill, port.proofPill.text, port.proofPill.cls) : '';
    const fullType = p.displayType ?? p.typeRef;
    const ariaParts = [p.direction, p.name, fullType, PROOF_DISPLAY[p.proof].label].filter(Boolean);
    const titleParts = [
        `${p.direction} ${p.name}${fullType ? `: ${fullType}` : ''}`,
        p.authoredType && p.derivedType && p.authoredType !== p.derivedType ? `authored: ${p.authoredType}` : undefined,
        `[${PROOF_DISPLAY[p.proof].label}]`,
    ].filter(Boolean);
    const wiringCls =
        p.wiring === 'unwired' ? ' port-row-unwired' : p.wiring === 'boundary' ? ' port-row-boundary' : '';
    return `<g class="port-row${port.twoLine ? ' port-row-2l' : ''}${wiringCls} ${proofCls}" data-open="${escSvg(p.panelId)}" tabindex="0" role="button" aria-label="${escSvg(ariaParts.join(' '))}"><title>${escSvg(titleParts.join(' — '))}</title><rect class="port-row-bg" x="${port.rowRect.x}" y="${port.rowRect.y}" width="${port.rowRect.w}" height="${port.rowRect.h}" rx="3"/><circle class="port-pin ${p.direction} ${proofCls}" cx="${port.pin.x}" cy="${port.pin.y}" r="3.5"/>${sourceTagPart}<text class="t-port-name" x="${port.nameText.x}" y="${port.nameText.y}">${escSvg(port.nameText.text)}</text>${typePart}${toTagPart}${proofPart}</g>`;
}

// @topic svg-diagram-drawing
/** Renders a bundled wire group with bracket rail paths, `stroke-width: 3.5` bundled wire, and `N ports: ...` label. */
export function renderBundleBracketSvg(bundle: BundleBracketGeometry): string {
    const s = bundle.summary;
    const proofCls = proofWireClasses(s.proof).join(' ');
    const d = 'M' + bundle.points.map((pt) => `${pt.x},${pt.y}`).join('L');
    const tipSuffix = s.proof === 'fault' ? '-fault' : s.proof === 'not-checked' ? '-unchecked' : '';
    const rails = bundle.bracketPaths.map((bp) => `<path class="bundle-rail" d="${bp}"/>`).join('');
    const labels = bundle.lines
        .map(
            (t) =>
                `<text class="t-${escSvg(t.cls)}" x="${t.x}" y="${t.y}"${t.proofFor ? ` data-proof-for="${escSvg(t.proofFor)}"` : ''}>${escSvg(t.text)}</text>`,
        )
        .join('');
    return `<g class="wire bundle ${bundle.arrowKind} ${proofCls}" data-open="${escSvg(s.panelId)}" tabindex="0" role="button" aria-label="${escSvg(`${s.label} (${PROOF_DISPLAY[s.proof].label})`)}" data-wire-id="${escSvg(s.id)}">${rails}<path class="bundle-wire w" d="${d}" stroke-width="3.5" marker-end="url(#${escSvg(bundle.pictureId)}-tip-${bundle.arrowKind}${tipSuffix})"/><path class="hit" d="${d}"/>${labels}</g>`;
}

// @topic svg-diagram-drawing
/** Shared CSS rules for contract ports, bundles, navigation links, and proof grammar using `--al-*` tokens only. */
export function contractCssRules(): string {
    return [
        '.pic-nav{margin:0 0 8px;font-size:13px}',
        '.pic-nav a,.zoom-link{color:var(--al-modified);text-decoration:none;font-size:12px}',
        '.pic-nav a:hover,.zoom-link:hover{text-decoration:underline}',
        '.pic .zoom-link-t{fill:var(--al-modified);font-size:12px;font-weight:600;cursor:pointer}',
        '.pic .port-row{cursor:pointer}',
        '.pic .port-row-bg{fill:transparent;stroke:none}',
        '.pic .port-row:hover .port-row-bg,.pic .port-row.sel .port-row-bg,.pic .port-row:focus-visible .port-row-bg{fill:var(--al-surface)}',
        '.pic .port-row:focus-visible .port-row-bg{stroke:var(--al-focus);stroke-width:1.5}',
        '.pic .port-pin{fill:var(--al-canvas);stroke:var(--al-line);stroke-width:1.8}',
        '.pic .port-pin.proof-verified{fill:var(--al-added);stroke:var(--al-added)}',
        '.pic .port-pin.proof-syntactic,.pic .port-pin.proof-authored{fill:var(--al-canvas);stroke:var(--al-line)}',
        '.pic .port-pin.proof-unchecked{fill:var(--al-surface);stroke:var(--al-caution)}',
        '.pic .port-pin.proof-fault{fill:var(--al-fault);stroke:var(--al-fault)}',
        // Rows with no wire keep the pin hollow and never take a fault colour of their own; a fault still shows red.
        '.pic .port-row-unwired:not(.proof-fault) .port-pin{fill:var(--al-canvas);stroke:var(--al-untouched)}',
        '.pic .port-row-unwired .t-port-name,.pic .port-row-unwired .t-port-type{fill:var(--al-ink-muted)}',
        '.pic .port-row-boundary:not(.proof-fault) .port-pin{fill:var(--al-canvas)}',
        '.pic .t-port-name{font-size:12px;font-weight:600;fill:var(--al-ink)}',
        '.pic .t-port-type{font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;fill:var(--al-ink-muted)}',
        '.pic .t-port-type.port-typeref{fill:var(--al-modified);text-decoration:underline;cursor:pointer}',
        '.pic .t-port-tag{font-size:11px;font-weight:600;fill:var(--al-ink-muted)}',
        '.pic .pill-r.port-tag{fill:var(--al-surface);stroke:var(--al-line);stroke-width:1}',
        '.pic .pill-t.port-tag{fill:var(--al-ink-muted);font-weight:600}',
        '.pic .bundle-rail{fill:none;stroke:var(--al-line);stroke-width:1.6}',
        '.pic .bundle-wire{fill:none;stroke-width:3.5}',
        '.pic .bundle:focus-visible .bundle-wire,.pic .bundle.sel .bundle-wire{stroke:var(--al-focus);stroke-width:4.5}',
        '.pic .proof-verified .w{stroke-dasharray:none}',
        '.pic .proof-syntactic .w,.pic .bundle.proof-syntactic .bundle-wire,.frame-pic .fedge.frame-call-shape .w{stroke-dasharray:var(--al-dash-inferred)}',
        '.pic .proof-authored .w,.pic .bundle.proof-authored .bundle-wire,.frame-pic .fedge.proof-authored .w{stroke-dasharray:var(--al-dash-authored)}',
        '.pic .proof-unchecked .w,.pic .bundle.proof-unchecked .bundle-wire,.frame-pic .fedge.proof-unchecked .w{stroke:var(--al-caution);stroke-dasharray:var(--al-dash-authored)}',
        '.pic marker.proof-unchecked .tip,.frame-pic marker.proof-unchecked .tip{fill:var(--al-caution);stroke:var(--al-caution)}',
        '.pic .proof-fault .w,.pic .bundle.proof-fault .bundle-wire,.frame-pic .fedge.proof-fault .w{stroke:var(--al-fault);stroke-width:2.8}',
        '.pic .bundle.proof-fault .bundle-wire{stroke-width:3.5}',
        '.pic marker.proof-fault .tip,.frame-pic marker.proof-fault .tip{fill:var(--al-fault);stroke:var(--al-fault)}',
        '.pic .t-badge.proof-fault,.pic .bundle.proof-fault .t-label{fill:var(--al-fault);font-weight:600}',
        '.pic .t-badge.proof-unchecked,.pic .bundle.proof-unchecked .t-label{fill:var(--al-caution);font-weight:600}',
        '.pic .t-badge.proof-syntactic,.pic .t-badge.proof-authored{fill:var(--al-ink-muted)}',
        '.pic .pill-r.proof-verified{fill:var(--al-surface);stroke:var(--al-added);stroke-width:1}',
        '.pic .pill-t.proof-verified{fill:var(--al-added)}',
        '.pic .pill-r.proof-syntactic{fill:var(--al-surface);stroke:var(--al-line);stroke-dasharray:var(--al-dash-inferred);stroke-width:1}',
        '.pic .pill-t.proof-syntactic{fill:var(--al-ink-muted)}',
        '.pic .pill-r.proof-authored{fill:var(--al-surface);stroke:var(--al-line);stroke-dasharray:var(--al-dash-authored);stroke-width:1}',
        '.pic .pill-t.proof-authored{fill:var(--al-ink-muted)}',
        '.pic .pill-r.proof-unchecked{fill:var(--al-surface);stroke:var(--al-caution);stroke-width:1}',
        '.pic .pill-t.proof-unchecked{fill:var(--al-caution)}',
        '.pic .pill-r.proof-fault{fill:var(--al-fault);stroke:var(--al-fault)}',
        '.pic .pill-t.proof-fault{fill:var(--al-on-badge)}',
        '.pill.proof-verified{background:var(--al-added)}',
        '.pill.proof-syntactic{background:var(--al-surface);color:var(--al-ink);border:1px dashed var(--al-line)}',
        '.pill.proof-authored{background:var(--al-surface);color:var(--al-ink);border:1px dotted var(--al-line)}',
        '.pill.proof-unchecked{background:var(--al-surface);color:var(--al-caution);border:1px solid var(--al-caution)}',
        '.pill.proof-fault{background:var(--al-fault)}',
        '.frame-pic .pill-r{fill:var(--al-surface);stroke:var(--al-line);stroke-width:1}',
        '.frame-pic .pill-t{font-size:11px;font-weight:700;fill:var(--al-ink)}',
        '.frame-pic .pill-r.frame-measured{stroke:var(--al-cat-2)}',
        '.frame-pic .pill-r.proof-fault{fill:var(--al-fault);stroke:var(--al-fault)}',
        '.frame-pic .pill-t.proof-fault{fill:var(--al-on-badge)}',
        '.frame-pic .fstep.proof-fault .frame,.frame-pic .fres.proof-fault .frame{stroke:var(--al-fault);stroke-width:2.5}',
        '.frame-pic .fedge.proof-fault .flabel{fill:var(--al-fault);font-weight:600}',
    ].join('\n');
}
