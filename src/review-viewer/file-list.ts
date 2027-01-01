// @feature workspace-review-viewer

import type { Artifact, FileCategory, ReviewViewsData } from '../review/model';
import { element as el, button, badge } from '../atlas-viewer/dom';
import { fileDetail } from './file-detail';
import type { Inspect } from './inspection';

type Append = (parent: HTMLElement, ...children: (HTMLElement | undefined)[]) => HTMLElement;
type Select = (
    values: [string, string][],
    value: string,
    onChange: (v: string) => void,
    id?: string,
) => HTMLSelectElement;

function section(title: string, description: string | undefined, append: Append) {
    return append(
        el('div', 'section-head'),
        append(el('div'), el('h2', '', title), description ? el('p', 'muted', description) : undefined),
    );
}

function fileButton(
    f: Artifact,
    selectedFile: string | undefined,
    small: boolean,
    inspect: Inspect,
    hasSource: (file: Artifact) => boolean,
    append: Append,
) {
    const b = button(
        '',
        () => inspect({ kind: 'file', path: f.path }),
        small ? 'text-button' : 'file-button' + (f.path === selectedFile ? ' active' : ''),
    );
    b.dataset.file = f.path;
    b.title = f.path;
    append(
        b,
        el('strong', '', f.path),
        append(
            el('div', 'badges'),
            badge(f.status, f.status),
            badge(f.category, 'file-category-label'),
            !hasSource(f) ? badge(f.patch ? 'diff only' : 'unavailable', 'unknown') : undefined,
        ),
    );
    return b;
}

function fileListRenderer(
    data: ReviewViewsData,
    list: HTMLElement,
    pager: HTMLElement,
    count: HTMLElement,
    fileCategory: string,
    fileQuery: string,
    filePage: number,
    onlyChanged: boolean,
    selectedFile: string | undefined,
    inspect: Inspect,
    hasSource: (file: Artifact) => boolean,
    append: Append,
    onQueryChange: (query: string) => void,
    onPageChange: (page: number) => void,
): (query?: string) => void {
    let query = fileQuery,
        page = filePage;
    const filtered = () =>
        data.artifacts.filter(
            (f) =>
                (!onlyChanged || f.status !== 'unchanged') &&
                (fileCategory === 'all' || f.category === fileCategory) &&
                f.path.toLowerCase().includes(query.toLowerCase()),
        );
    const drawList = (nextQuery?: string) => {
        if (nextQuery !== undefined) {
            query = nextQuery;
            onQueryChange(query);
            page = 0;
            onPageChange(page);
        }
        const items = filtered();
        list.replaceChildren();
        pager.replaceChildren();
        count.textContent = `${items.length} ${onlyChanged ? 'changed' : 'matching'} / ${data.artifacts.length} paths`;
        for (const f of items.slice(page * 40, page * 40 + 40)) {
            const b = fileButton(f, selectedFile, false, inspect, hasSource, append);
            b.onclick = null; // fileButton uses addEventListener; replace with a local selection preserving facets.
            const local = button(
                '',
                () => {
                    inspect({ kind: 'file', path: f.path });
                },
                b.className,
            );
            local.dataset.file = f.path;
            local.title = f.path;
            while (b.firstChild) local.append(b.firstChild);
            list.append(local);
        }
        if (!items.length)
            list.append(el('p', 'empty', 'No matching paths. Clear filters to recover the full inventory.'));
        if (items.length > 40) {
            const prev = button('Previous', () => {
                page = Math.max(0, page - 1);
                onPageChange(page);
                drawList();
            });
            const next = button('Next', () => {
                page++;
                onPageChange(page);
                drawList();
            });
            prev.disabled = page === 0;
            next.disabled = (page + 1) * 40 >= items.length;
            pager.append(prev, next);
        }
    };
    return drawList;
}

// @topic viewer-dom-inspection
export function renderFiles(
    data: ReviewViewsData,
    root: HTMLElement,
    fileCategory: string,
    fileQuery: string,
    filePage: number,
    onlyChanged: boolean,
    selectedFile: string | undefined,
    filePinned: boolean,
    select: Select,
    onCategoryChange: (category: string) => void,
    onOnlyChangedChange: () => void,
    onQueryChange: (query: string) => void,
    onPageChange: (page: number) => void,
    inspect: Inspect,
    hasSource: (file: Artifact) => boolean,
    append: Append,
): void {
    root.append(section('Files', undefined, append));
    const toolbar = el('div', 'toolbar file-toolbar');
    const input = el('input');
    input.type = 'search';
    input.placeholder = 'Search file paths';
    input.value = fileQuery;
    input.setAttribute('aria-label', 'Search file paths');
    const cats: FileCategory[] = ['code', 'markdown', 'json', 'text', 'binary'];
    toolbar.append(
        input,
        select(
            [
                ['all', 'All types'],
                ...cats.map(
                    (c) =>
                        [
                            c,
                            `${c === 'markdown' ? 'Markdown' : c === 'json' ? 'JSON' : c} (${data.artifacts.filter((f) => f.category === c).length})`,
                        ] as [string, string],
                ),
            ],
            fileCategory,
            onCategoryChange,
            'file-category',
        ),
        button(onlyChanged ? 'Changed only' : 'All paths', onOnlyChangedChange),
    );
    root.append(toolbar);
    const layout = el('div', 'files-layout'),
        left = el('aside'),
        list = el('div', 'file-list');
    list.id = 'file-list';
    const count = el('p', 'muted small'),
        pager = el('div', 'pagination');
    left.append(count, list, pager);
    layout.append(left);
    const drawList = fileListRenderer(
        data,
        list,
        pager,
        count,
        fileCategory,
        fileQuery,
        filePage,
        onlyChanged,
        selectedFile,
        inspect,
        hasSource,
        append,
        onQueryChange,
        onPageChange,
    );
    input.oninput = () => {
        drawList(input.value);
    };
    drawList();
    if (filePinned) {
        const detail = fileDetail(
            data,
            data.artifacts.find((f) => f.path === selectedFile),
            inspect,
        );
        detail.id = 'file-detail';
        layout.append(detail);
    } else {
        layout.classList.add('inventory-only');
        // Inspection/return help lives in Scope & help, not above every file row.
    }
    root.append(layout);
}
