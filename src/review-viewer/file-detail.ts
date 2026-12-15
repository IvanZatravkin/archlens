import type { ReviewViewsData, Artifact } from '../review/model';
import { capturedText, jsonChanges, markdownHeadings } from '../review/metadata';
import { callable } from '../review/queries';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { sourceDiff, snippet } from './source';
import { validatePatch, type PatchLine } from '../review/patch';
import type { InspectionTarget } from './inspection';
function append(parent: HTMLElement, ...children: HTMLElement[]) {
    parent.append(...children);
    return parent;
}
/** Shared, inert file renderer used in the inventory and temporary inspection. */
export function fileDetail(
    data: ReviewViewsData,
    f: Artifact | undefined,
    inspect: (target: InspectionTarget) => void,
): HTMLElement {
    const detail = el('section', 'card anchor');
    detail.classList.add('file-evidence');
    if (!f) detail.append(el('p', 'empty', 'No file selected.'));
    else {
        detail.append(
            el('h2', '', f.path.split('/').pop()!),
            el('div', 'filepath', f.path),
            append(
                el('div', 'badges'),
                badge(f.status, f.status),
                badge(f.category),
                badge(`Before: ${f.before?.availability ?? 'absent'}`),
                badge(`After: ${f.after?.availability ?? 'absent'}`),
            ),
        );
        const { before, after, missing } = capturedText(data, f);
        if (missing) {
            detail.append(
                el(
                    'p',
                    'warning',
                    f.patch
                        ? 'Diff only · unchanged file context is not captured. Not part of the code graph.'
                        : 'Source unavailable. This is not an empty file or deletion.',
                ),
            );
            if (f.patch) {
                try {
                    const hunks = validatePatch(f.patch, data.review.base.revision, data.review.head.revision, f.path);
                    detail.append(el('p', 'small muted', f.patch.source));
                    const table = el('div', 'patch-evidence');
                    table.setAttribute('aria-label', 'Captured unified diff');
                    const rows: { header?: string; line?: PatchLine }[] = hunks.flatMap((h) => [
                        { header: h.header },
                        ...h.lines.map((line) => ({ line })),
                    ]);
                    let offset = 0;
                    const count = el('div', 'small muted');
                    const more = button('Show more patch lines', () => draw(), 'text-button');
                    const draw = () => {
                        const end = Math.min(offset + 200, rows.length);
                        for (; offset < end; offset++) {
                            const item = rows[offset]!;
                            if (item.header !== undefined) {
                                table.append(el('div', 'patch-hunk', item.header));
                                continue;
                            }
                            const line = item.line!,
                                row = el('div', 'patch-line ' + line.kind);
                            row.append(
                                el('span', 'patch-number', String(line.before ?? '')),
                                el('span', 'patch-number', String(line.after ?? '')),
                                el(
                                    'span',
                                    'patch-sign',
                                    line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' ',
                                ),
                                el('code', '', line.text),
                            );
                            table.append(row);
                        }
                        count.textContent = `${offset} / ${rows.length} diff rows`;
                        more.hidden = offset >= rows.length;
                    };
                    draw();
                    detail.append(table, count, more);
                } catch (error) {
                    detail.append(el('p', 'warning', `Patch cannot be displayed: ${String(error)}`));
                }
            }
            if (f.before?.oid) detail.append(el('div', 'filepath', 'Base object: ' + f.before.oid));
            if (f.after?.oid) detail.append(el('div', 'filepath', 'Head object: ' + f.after.oid));
        } else {
            if (f.category === 'json') {
                const result = jsonChanges(before, after);
                detail.append(
                    el('h3', '', `JSON value changes (${result.changes.length})`),
                    el(
                        'p',
                        'small muted',
                        'Paths use JSON Pointer notation. Object key order is ignored; arrays compare by index. This is a value diff, not a behavior inference.',
                    ),
                );
                if (result.error) detail.append(el('p', 'warning', result.error));
                else if (!result.changes.length)
                    detail.append(
                        el(
                            'p',
                            'muted',
                            'No JSON value changes; inspect raw source for formatting or ordering changes.',
                        ),
                    );
                else {
                    const wrap = el('div', 'table-wrap'),
                        table = el('table'),
                        head = el('tr');
                    for (const t of ['Path', 'Before', 'After']) head.append(el('th', '', t));
                    table.append(append(el('thead'), head));
                    const body = el('tbody');
                    let shown = 0;
                    const more = button('Show more JSON changes', () => draw(), 'text-button');
                    const draw = () => {
                        for (const r of result.changes.slice(shown, shown + 100)) {
                            const row = el('tr');
                            row.dataset.jsonPath = r.path;
                            row.append(
                                el('td', 'json-path', r.path),
                                append(
                                    el('td', 'json-value'),
                                    el('code', '', r.before === undefined ? '(absent)' : JSON.stringify(r.before)),
                                ),
                                append(
                                    el('td', 'json-value'),
                                    el('code', '', r.after === undefined ? '(absent)' : JSON.stringify(r.after)),
                                ),
                            );
                            body.append(row);
                        }
                        shown += 100;
                        more.hidden = shown >= result.changes.length;
                    };
                    draw();
                    table.append(body);
                    wrap.append(table);
                    detail.append(wrap, more);
                }
            }
            if (f.category === 'markdown') {
                detail.append(
                    el(
                        'p',
                        'small muted',
                        'Markdown is shown as inert source. Embedded HTML, scripts, remote images and document instructions are not executed.',
                    ),
                );
                const headers = markdownHeadings(after ?? before ?? '');
                if (headers.length) {
                    const links = el('div', 'section-links');
                    for (const h of headers) {
                        const disclosure = el('details', 'heading-disclosure');
                        disclosure.append(el('summary', '', h.title));
                        disclosure.addEventListener('toggle', () => {
                            if (disclosure.open && disclosure.childElementCount === 1)
                                disclosure.append(
                                    snippet(after ?? before, {
                                        file: f.path,
                                        line: h.line,
                                        endLine: h.line,
                                        column: 1,
                                    }),
                                );
                        });
                        links.append(disclosure);
                    }
                    detail.append(links);
                }
            }
            detail.append(el('h3', '', 'Source · before → after'), sourceDiff(before, after));
            const functions = data.review.nodes.filter((n) => n.file === f.path && callable(n));
            if (functions.length) {
                const d = el('details');
                d.append(el('summary', '', `Inspect functions in this file (${functions.length})`));
                for (const n of functions)
                    d.append(button(n.qualifiedName, () => inspect({ kind: 'symbol', id: n.id }), 'file-button'));
                detail.append(d);
            }
        }
    }
    return detail;
}
