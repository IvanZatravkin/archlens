// @feature standalone-code-atlas

import type { AtlasIndex } from '../atlas';
import type { EdgeDelta, Location } from '../core/model';
// @topic viewer-dom-inspection
export function element<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className = '',
    text?: string,
): HTMLElementTagNameMap[K] {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
}
// @topic viewer-dom-inspection
export function button(text: string, action: () => void, className = ''): HTMLButtonElement {
    const b = element('button', className, text);
    b.type = 'button';
    b.addEventListener('click', action);
    return b;
}
// @topic viewer-dom-inspection
export function heading(text: string): HTMLElement {
    return element('h3', 'section-title', text);
}
// @topic viewer-dom-inspection
export const kindLabel = (kind: string): string =>
    ({
        'type-reference': 'type use',
        'type-import': 'type import',
        reference: 'value reference',
        construct: 'construction',
        jsx: 'JSX use',
        heritage: 'extends / implements',
    })[kind] ?? kind;
// @topic viewer-dom-inspection
export function badge(text: string, className = ''): HTMLElement {
    return element('span', 'badge ' + className, text);
}
// @topic viewer-dom-inspection
export function sourceView(
    index: AtlasIndex,
    edge: EdgeDelta,
    side: 'base' | 'head',
    occurrenceIndex = 0,
    fullOwner = false,
): HTMLElement {
    const holder = element('div', 'source-panel');
    const e = side === 'base' ? edge.before : edge.after;
    const loc = e?.occurrences?.[occurrenceIndex]?.location ?? e?.evidence[occurrenceIndex];
    if (!loc) {
        holder.append(element('p', 'empty', 'This relationship is not present in this snapshot.'));
        return holder;
    }
    const text = index.review.sources[side][loc.file];
    holder.append(element('div', 'source-path', loc.file + ':' + loc.line));
    if (text === undefined) {
        holder.append(
            element('p', 'empty', 'Source was omitted from this export. Rebuild without --no-source to inspect code.'),
        );
        return holder;
    }
    const lines = text.split('\n');
    const node = index.entities.get(edge.source)?.node;
    const owner = side === 'base' ? node?.before : node?.after;
    const from = Math.max(1, fullOwner ? (owner?.location.line ?? loc.line - 7) : loc.line - 7);
    const to = Math.min(
        lines.length,
        from + 179,
        fullOwner ? (owner?.location.endLine ?? loc.endLine + 8) : loc.endLine + 8,
    );
    const pre = element('div', 'source-lines');
    pre.setAttribute('role', 'region');
    pre.setAttribute('aria-label', side + ' source code');
    pre.tabIndex = 0;
    for (let line = from; line <= to; line++) {
        const row = element('div', 'source-line' + (line >= loc.line && line <= loc.endLine ? ' occurrence-line' : ''));
        row.dataset.line = String(line);
        row.append(element('span', 'line-number', String(line)));
        const code = element('code'),
            content = lines[line - 1] ?? '';
        if (line >= loc.line && line <= loc.endLine) {
            const start = line === loc.line ? loc.column - 1 : 0;
            const end =
                line === loc.endLine
                    ? loc.endColumn !== undefined
                        ? loc.endColumn - 1
                        : content.length
                    : content.length;
            code.append(
                document.createTextNode(content.slice(0, start)),
                element('mark', '', content.slice(start, end) || ' '),
                document.createTextNode(content.slice(end)),
            );
        } else code.textContent = content || ' ';
        row.append(code);
        pre.append(row);
    }
    holder.append(
        pre,
        element(
            'div',
            'source-caption',
            `Lines ${from}–${to} of ${lines.length} · highlighted span is the actual usage, not the target declaration.`,
        ),
    );
    return holder;
}
// @topic viewer-dom-inspection
export function declarationView(index: AtlasIndex, id: string, side: 'base' | 'head'): HTMLElement {
    const entity = index.entities.get(id),
        node = side === 'base' ? entity?.node?.before : entity?.node?.after;
    if (!node) return element('p', 'empty', 'No declaration exists in this snapshot.');
    const loc: Location = node.location;
    const edge: EdgeDelta = {
        id: 'declaration-preview',
        source: id,
        target: id,
        kind: 'reference',
        evidence: [loc],
        certainty: 'compiler',
        status: 'unchanged',
        [side === 'base' ? 'before' : 'after']: {
            id: '',
            source: id,
            target: id,
            kind: 'reference',
            evidence: [loc],
            certainty: 'compiler',
        },
    };
    const panel = sourceView(index, edge, side, 0, true);
    const caption = panel.querySelector('.source-caption');
    if (caption) caption.textContent = 'Declaration preview · select a usage to inspect consumer code.';
    return panel;
}
