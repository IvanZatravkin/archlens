// @feature workspace-review-viewer

import type { ReviewViewsData } from '../review/model';
import type { NodeDelta, Location } from '../core/model';
import { modules, boundaries, usages, callable } from '../review/queries';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { fileDetail } from './file-detail';
import { symbolOverview } from './symbol';
import { flowReview } from './flow-comparison';
import { smallEditCard } from './small-edit';
import { signatureDelta } from './signature';
import { executionStrip } from './execution';
import { declarationEvidence } from './inspection-declarations';
// @topic viewer-dom-inspection
export interface OccurrencePosition {
    revision?: 'base' | 'head';
    site?: number;
}
// @topic viewer-dom-inspection
export type InspectionTarget =
    | { kind: 'change-node'; id: string }
    | { kind: 'execution'; id: string }
    | { kind: 'execution-route'; id: string }
    | {
          kind: 'decision-evidence';
          id: string;
          label: string;
          before?: Location;
          after?: Location;
          fullDeclaration?: boolean;
      }
    | { kind: 'source-lines'; label: string; before?: Location; after?: Location }
    | {
          kind: 'symbol';
          id: string;
      }
    | {
          kind: 'file';
          path: string;
      }
    | {
          kind: 'folder';
          path: string;
      }
    | {
          kind: 'module';
          id: string;
      }
    | {
          kind: 'boundary';
          id: string;
      }
    | {
          kind: 'edge';
          id: string;
          revision?: 'base' | 'head';
          site?: number;
      }
    | {
          kind: 'uses';
          id: string;
          module?: string;
          direction?: 'in' | 'out';
          mode?: 'calls' | 'all';
          query?: string;
          page?: number;
          all?: boolean;
          positions?: Record<string, OccurrencePosition>;
      };
// @topic viewer-dom-inspection
export type Inspect = (target: InspectionTarget) => void;
// @topic viewer-dom-inspection
/** Folder disclosure retains each parent. The complete filtered membership remains paged and searchable. */
export function folderPanel(data: ReviewViewsData, path: string, inspect: Inspect): HTMLElement {
    const box = el('section', 'folder-panel');
    const files =
        path === 'Repository root'
            ? data.artifacts.filter((f) => !f.path.includes('/'))
            : path === '.'
              ? data.artifacts
              : data.artifacts.filter((f) => f.path === path || f.path.startsWith(path + '/'));
    const search = el('input');
    search.type = 'search';
    search.placeholder = 'Filter this folder';
    search.setAttribute('aria-label', 'Filter folder membership');
    const count = el('p', 'muted'),
        tree = el('div', 'membership-tree'),
        more = button(
            'Show more members',
            () => {
                shown += 80;
                draw();
            },
            'text-button',
        );
    let shown = 80;
    function draw() {
        tree.replaceChildren();
        const matches = files.filter((f) => f.path.toLowerCase().includes(search.value.toLowerCase()));
        count.textContent = `${matches.length} members; ${files.filter((f) => f.status !== 'unchanged').length} changed. Folders stay visible when expanded.`;
        const roots = new Map<string, HTMLElement>();
        for (const f of matches.slice(0, shown)) {
            const relative = path === '.' || path === 'Repository root' ? f.path : f.path.slice(path.length + 1);
            const parts = relative.split('/');
            let parent: HTMLElement = tree;
            let prefix = '';
            for (const segment of parts.slice(0, -1)) {
                prefix += (prefix ? '/' : '') + segment;
                if (!roots.has(prefix)) {
                    const folder = el('details', 'folder');
                    folder.open = true;
                    folder.append(el('summary', '', segment + '/'));
                    parent.append(folder);
                    roots.set(prefix, folder);
                }
                parent = roots.get(prefix)!;
            }
            const b = button('', () => inspect({ kind: 'file', path: f.path }), 'file-button');
            b.dataset.file = f.path;
            b.append(el('strong', '', parts.at(-1) ?? f.path), badge(f.status, f.status), badge(f.category));
            parent.append(b);
        }
        more.hidden = matches.length <= shown;
    }
    search.oninput = () => {
        shown = 80;
        draw();
    };
    box.append(search, count, tree, more);
    draw();
    return box;
}

// @topic viewer-dom-inspection
export function symbolSummary(
    data: ReviewViewsData,
    t: Extract<InspectionTarget, { kind: 'symbol' }>,
    inspect: Inspect,
    box: HTMLElement,
    nodes: Map<string, NodeDelta>,
): HTMLElement {
    const n = nodes.get(t.id);
    if (!n) {
        box.append(el('p', 'warning', 'Entity not present in this index.'));
        return box;
    }
    if (n.kind === 'file')
        return fileDetail(
            data,
            data.artifacts.find((f) => f.path === n.file),
            inspect,
        );
    if (n.kind === 'package') {
        box.append(
            el('h3', '', n.packageName ?? n.name),
            el(
                'p',
                'muted',
                'Observed external package. Package version and remote API behavior are not resolved by this index.',
            ),
            button('Inspect all observed references', () => inspect({ kind: 'uses', id: n.id, mode: 'all' })),
        );
        return box;
    }
    if (n.kind === 'unresolved') {
        const current = n.after ?? n.before;
        box.append(
            el('h3', '', n.name),
            el(
                'p',
                'warning',
                current?.importResolution === 'local-missing'
                    ? 'Project import target not captured or resolved.'
                    : 'Import origin is not established.',
            ),
            el('p', 'muted', current?.signature ?? ''),
        );
        for (const candidate of current?.importCandidates ?? []) box.append(el('div', 'filepath', candidate));
        box.append(button('Inspect importing sources', () => inspect({ kind: 'uses', id: n.id, mode: 'all' })));
        return box;
    }
    if (!callable(n)) {
        box.append(symbolOverview(data, n, inspect));
        return box;
    }
    // The inspector header already contains the declaration name and source breadcrumbs.
    // Put the change ahead of secondary navigation controls.
    const actions = el('div', 'section-links');
    actions.append(
        button(
            `Consumers (${usages(data, n.id, 'all').length})`,
            () => inspect({ kind: 'uses', id: n.id, mode: 'all' }),
            'text-button',
        ),
        button(
            `Dependencies (${data.review.edges.filter((e) => e.source === n.id).length})`,
            () => inspect({ kind: 'uses', id: n.id, direction: 'out' }),
            'text-button',
        ),
        button('Containing file', () => inspect({ kind: 'file', path: n.file }), 'text-button'),
    );
    const card = smallEditCard(data, n, inspect);
    if (!card) box.append(signatureDelta(data, n, inspect));
    const execution = executionStrip(data, n.id, inspect);
    if (execution) box.append(execution);
    const decisions = card ?? flowReview(data, n.id, inspect);
    if (decisions) box.append(decisions);
    box.append(actions);
    const raw = el('details');
    raw.append(el('summary', '', 'Full declaration diff'), declarationEvidence(data, n));
    box.append(raw);
    return box;
}
// @topic viewer-dom-inspection
export function moduleSummary(
    data: ReviewViewsData,
    t: Extract<InspectionTarget, { kind: 'module' }>,
    inspect: Inspect,
    box: HTMLElement,
): HTMLElement {
    const m = modules(data).find((m) => m.id === t.id);
    if (!m) return folderPanel(data, t.id, inspect);
    box.append(
        el(
            'p',
            '',
            `${m.changed.length} changed / ${m.files.length} member files · declarations +${m.added} −${m.removed} ~${m.modified}`,
        ),
    );
    const functions = el('details', 'disclosure');
    functions.open = true;
    functions.append(el('summary', '', `Changed declarations (${m.declarations.length})`));
    for (const n of m.declarations) {
        const b = button(n.qualifiedName, () => inspect({ kind: 'symbol', id: n.id }), 'file-button');
        b.dataset.symbol = n.id;
        functions.append(b);
    }
    box.append(functions);
    const member = el('details', 'disclosure');
    member.open = true;
    member.append(el('summary', '', `Files and folders (${m.files.length})`), folderPanel(data, m.id, inspect));
    box.append(member);
    const edges = boundaries(data).filter((b) => b.from === m.id || b.to === m.id),
        boundary = el('details', 'disclosure');
    boundary.append(el('summary', '', `Cross-module connections (${edges.length})`));
    for (const b of edges)
        boundary.append(
            button(`${b.id} · ${b.before} → ${b.after}`, () => inspect({ kind: 'boundary', id: b.id }), 'file-button'),
        );
    box.append(boundary);
    return box;
}
// @topic viewer-dom-inspection
export function boundarySummary(
    data: ReviewViewsData,
    t: Extract<InspectionTarget, { kind: 'boundary' }>,
    inspect: Inspect,
    box: HTMLElement,
    nodes: Map<string, NodeDelta>,
): HTMLElement {
    const b = boundaries(data).find((b) => b.id === t.id);
    if (!b) return box;
    box.append(
        el('p', '', `${b.before} relationships before → ${b.after} after; ${b.changed} changed.`),
        el(
            'p',
            'muted small',
            'Select a relationship for its actual source occurrences and change dimensions. All relationships in this boundary are searchable.',
        ),
    );
    const input = el('input');
    input.type = 'search';
    input.placeholder = 'Filter relationships';
    input.setAttribute('aria-label', 'Filter boundary relationships');
    const rows = el('div');
    let shown = 60;
    const more = button(
        'Show more relationships',
        () => {
            shown += 60;
            draw();
        },
        'text-button',
    );
    function draw() {
        rows.replaceChildren();
        const matches = b!.edges.filter((e) =>
            `${nodes.get(e.source)?.qualifiedName} ${nodes.get(e.target)?.qualifiedName} ${e.kind}`
                .toLowerCase()
                .includes(input.value.toLowerCase()),
        );
        for (const e of matches.slice(0, shown)) {
            const btn = button(
                `${nodes.get(e.source)?.qualifiedName} → ${nodes.get(e.target)?.qualifiedName} · ${e.kind} · ${e.status}`,
                () => inspect({ kind: 'edge', id: e.id }),
                'file-button',
            );
            btn.dataset.relationship = e.id;
            rows.append(btn);
        }
        more.hidden = matches.length <= shown;
    }
    input.oninput = () => {
        shown = 60;
        draw();
    };
    box.append(input, rows, more);
    draw();
    return box;
}
