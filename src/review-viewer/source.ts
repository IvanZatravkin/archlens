// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import { ensureSource } from './lazy';
import { element, button } from '../atlas-viewer/dom';
import { diffLines, type DiffLine } from '../atlas/source-diff';
import type { Location, NodeDelta } from '../core/model';
// @topic viewer-dom-inspection
export function declarationText(data: ReviewViewsData, n: NodeDelta, side: 'base' | 'head'): string | undefined {
    const item = side === 'base' ? n.before : n.after;
    if (!item) return undefined;
    const text = data.review.sources[side][item.file];
    if (text === undefined) return undefined;
    const l = item.location;
    return l.start !== undefined && l.end !== undefined
        ? text.slice(l.start, l.end)
        : text
              .split('\n')
              .slice(l.line - 1, l.endLine)
              .join('\n');
}
// @topic [viewer-dom-inspection, line-diffing]
export function diffRow(r: DiffLine): HTMLElement {
    const row = element('div', 'diff-line ' + r.kind);
    row.dataset.beforeLine = String(r.before ?? '');
    row.dataset.afterLine = String(r.after ?? '');
    row.append(
        element('span', 'ln', r.before === undefined ? '' : String(r.before)),
        element('span', 'ln', r.after === undefined ? '' : String(r.after)),
        element('span', 'sign', r.kind === 'add' ? '+' : r.kind === 'remove' ? '−' : ' '),
        element('code', '', r.text || ' '),
    );
    return row;
}
// @topic [viewer-dom-inspection, line-diffing]
export function sourceDiff(
    before: string | undefined,
    after: string | undefined,
    startBefore = 1,
    startAfter = 1,
): HTMLElement {
    const host = element('div', 'diff-block');
    const result = diffLines(
        before === undefined ? [] : before.split('\n'),
        after === undefined ? [] : after.split('\n'),
        startBefore,
        startAfter,
    );
    if (result.coarse)
        host.append(
            element('p', 'warning', 'Large change: whole-block comparison, not a fine-grained line alignment.'),
        );
    let all = false,
        shown = 160;
    const content = element('div', 'code-scroll');
    content.tabIndex = 0;
    content.setAttribute('role', 'region');
    content.setAttribute('aria-label', 'Source comparison');
    const controls = element('div', 'source-controls');
    const draw = () => {
        content.replaceChildren();
        controls.replaceChildren();
        const changed = new Set<number>();
        result.rows.forEach((r, i) => {
            if (r.kind !== 'same')
                for (let j = Math.max(0, i - 3); j < Math.min(result.rows.length, i + 4); j++) changed.add(j);
        });
        const indices = all
            ? result.rows.map((_, i) => i)
            : changed.size
              ? [...changed].sort((a, b) => a - b)
              : result.rows.slice(0, 16).map((_, i) => i);
        let previous = -1;
        for (const i of indices.slice(0, shown)) {
            if (i > previous + 1) content.append(element('div', 'gap', `… ${i - previous - 1} unchanged lines …`));
            previous = i;
            content.append(diffRow(result.rows[i]!));
        }
        if (!indices.length) content.append(element('p', 'muted', 'No source lines.'));
        controls.append(
            button(
                all ? 'Show changed regions' : 'Show full source comparison',
                () => {
                    all = !all;
                    shown = 160;
                    draw();
                },
                'text-button',
            ),
        );
        if (indices.length > shown)
            controls.append(
                button(
                    `Show next ${Math.min(160, indices.length - shown)} lines (${shown}/${indices.length})`,
                    () => {
                        shown += 160;
                        draw();
                    },
                    'text-button',
                ),
            );
    };
    draw();
    host.append(content, controls);
    return host;
}
// @topic viewer-dom-inspection
export function snippet(text: string | undefined, loc: Location | undefined): HTMLElement {
    const box = element('div', 'code-scroll snippet');
    if (!loc) {
        box.append(element('p', 'muted', 'No occurrence in this revision.'));
        return box;
    }
    if (text === undefined) {
        box.append(
            element('p', 'warning', 'Source unavailable. The location is indexed, but the code is not embedded.'),
        );
        return box;
    }
    const lines = text.split('\n'),
        start = Math.max(1, loc.line - 3),
        end = Math.min(lines.length, loc.endLine + 4);
    for (let i = start; i <= end; i++) {
        const row = element('div', 'snippet-line' + (i >= loc.line && i <= loc.endLine ? ' occurrence' : ''));
        row.dataset.line = String(i);
        row.append(element('span', 'ln', String(i)), element('code', '', lines[i - 1] || ' '));
        box.append(row);
    }
    return box;
}

// @topic viewer-dom-inspection
export function evidenceSnippet(data: ReviewViewsData, side: 'base' | 'head', loc: Location | undefined): HTMLElement {
    const text = loc ? data.review.sources[side][loc.file] : undefined;
    if (text !== undefined || !loc || !data.workspace?.lazy) return snippet(text, loc);
    const holder = element('div', 'lazy-source');
    holder.append(element('span', 'small muted', 'Loading local source…'));
    void ensureSource(data, side, loc.file)
        .then(() => holder.replaceChildren(snippet(data.review.sources[side][loc.file], loc)))
        .catch((error) => holder.replaceChildren(element('p', 'warning', String(error))));
    return holder;
}
