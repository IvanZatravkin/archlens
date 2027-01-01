// @feature workspace-review-viewer

import { button, element as el } from '../atlas-viewer/dom';
import type { FlowBoxMark, FlowCertainty, FlowInspectTarget, FlowOrigin } from '../review/model';
import type { Inspect } from '../review-viewer/inspection';

export const ORIGIN_LABEL: Record<FlowOrigin, string> = {
    'decision-ir': 'DECISION IR',
    'execution-ir': 'EXECUTION IR',
    'source-text': 'SOURCE TEXT',
};

// @topic viewer-dom-inspection
export const badgeSpan = (text: string, cls: string) => el('span', `ws-flow-badge ${cls}`, text);
// @topic viewer-dom-inspection
export const originClass = (origin: FlowOrigin) =>
    origin === 'decision-ir' ? 'origin-dec' : origin === 'execution-ir' ? 'origin-exe' : 'origin-src';
// @topic viewer-dom-inspection
export const certaintyClass = (certainty: FlowCertainty) => `cert-${certainty}`;

// @topic viewer-dom-inspection
export function codeEl<K extends keyof HTMLElementTagNameMap>(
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

// @topic viewer-dom-inspection
export function authoredCaption(title: string, subtitle?: string): HTMLElement {
    const cap = el('div', 'ws-flow-authored-caption');
    cap.dataset.authored = 'true';
    cap.append(badgeSpan('AUTHORED', 'authored'), el('span', 'ws-flow-caption-title', title));
    if (subtitle) cap.append(el('span', 'ws-flow-caption-sub', subtitle));
    return cap;
}

// @topic viewer-dom-inspection
export function applySourceData(btn: HTMLElement, file?: string, line?: number, side?: 'base' | 'head') {
    if (!file || line === undefined) return;
    btn.dataset.sourceFile = file;
    btn.dataset.sourceLine = String(line);
    if (side) btn.dataset.side = side;
    btn.title = `${file}:${line}`;
}

// @topic viewer-dom-inspection
export function appendCodePreview(container: HTMLElement, text: string, codeKind: string): HTMLElement | undefined {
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

// @topic viewer-dom-inspection
export function renderBoxMark(box: FlowBoxMark, side: 'base' | 'head', inspect: Inspect): HTMLElement {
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
