// @feature workspace-review-viewer

import { element as el, button } from '../atlas-viewer/dom';
import type { WorkspaceIndex } from '../workspace/index';
import type { StructureArea } from '../workspace/guide';
import type { Inspect } from '../review-viewer/inspection';

// @topic viewer-dom-inspection
export function appendComparisonRows(
    host: HTMLElement,
    index: WorkspaceIndex,
    area: StructureArea,
    selectEntity: (id: string) => void,
    inspect: Inspect,
): void {
    const changes = el('details', 'ws-area-changes');
    changes.append(el('summary', '', `${area.changedIds.length} changed files / declarations · all in this area`));
    appendPaged(changes, area.changedIds, (id) => {
        const n = index.nodes.get(id)!;
        return button(
            `${n.status} · ${n.node?.qualifiedName ?? n.name} · ${n.path}`,
            () => selectEntity(id),
            'ws-changed-file',
        );
    });
    host.append(changes);
    const gaps = el('details', 'ws-area-gaps');
    gaps.append(
        el(
            'summary',
            '',
            `Evidence gaps · ${area.unknowns.base.length} → ${area.unknowns.head.length} observations · ${area.unavailable.length} unavailable files`,
        ),
    );
    gaps.append(
        el(
            'p',
            'small muted',
            'Entire area, independent of relationship filters. Observations can overlap; counts are not distinct missing dependencies. Analyzer test tags are incomplete; other paths are not certified product code. tools/scripts paths identify tooling by convention.',
        ),
    );
    appendPaged(gaps, area.unavailable, ({ artifact: f, before, after }) => {
        return button(
            `${f.path} · Before: ${before} · After: ${after}`,
            () => inspect({ kind: 'file', path: f.path }),
            'ws-changed-file',
        );
    });
    for (const side of ['base', 'head'] as const) {
        const counts = new Map<string, number>();
        for (const u of area.unknowns[side]) counts.set(u.kind, (counts.get(u.kind) ?? 0) + 1);
        const population = el('details', 'ws-observation-population');
        population.dataset.observationSide = side;
        population.append(
            el(
                'summary',
                '',
                `${side === 'base' ? 'Before' : 'After'} · ${[...counts].map(([kind, n]) => `${kind}: ${n}`).join(' · ') || 'No recorded observations'}`,
            ),
        );
        appendPaged(population, area.unknowns[side], (u) => {
            const row = el('div', 'ws-gap-observation');
            row.append(
                button(
                    `${u.file}:${u.line}`,
                    () =>
                        inspect({
                            kind: 'decision-evidence',
                            id: index.byPath.get(u.file) ?? '',
                            label: u.kind,
                            [side === 'base' ? 'before' : 'after']: {
                                file: u.file,
                                line: u.line,
                                column: 1,
                                endLine: u.line,
                            },
                        }),
                    'text-button',
                ),
                el('span', 'small', `${u.kind} · ${u.detail}`),
            );
            return row;
        });
        gaps.append(population);
    }
    host.append(gaps);
}

function appendPaged<T>(host: HTMLElement, items: T[], row: (item: T) => HTMLElement): void {
    const rows = el('div'),
        more = button(
            'More evidence',
            () => {
                limit += 30;
                draw();
            },
            'text-button',
        );
    let limit = 30;
    function draw() {
        rows.replaceChildren(...items.slice(0, limit).map(row));
        more.hidden = limit >= items.length;
        more.textContent = `More evidence (${Math.min(limit, items.length)} / ${items.length})`;
    }
    host.append(rows, more);
    draw();
}
