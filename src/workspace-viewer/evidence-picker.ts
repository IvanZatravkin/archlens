// @feature workspace-review-viewer

import { button, element as el } from '../atlas-viewer/dom';
import type { ChangeObservationsModel, FlowInspectTarget, FlowSide } from '../review/model';
import type { Inspect } from '../review-viewer/inspection';
import { applySourceData, badgeSpan, certaintyClass } from './change-boxes';

type GroupKey = 'calls' | 'props' | 'sigs' | 'artifacts';
type TabKey = 'all' | GroupKey;
type FilterMatch = (...parts: Array<string | undefined>) => boolean;
type PickerItem = (
    badges: Array<[string, string]>,
    title: string,
    locText: string | undefined,
    codes: Array<[string, string]>,
    target: FlowInspectTarget,
    src?: { file: string; line: number; side: FlowSide },
    sub?: [string, string],
) => HTMLElement;
type PickerGroup = {
    key: GroupKey;
    title: string;
    total: number;
    rows: Array<{ hit: boolean; node: () => HTMLElement }>;
};

function callAndPropertyGroups(
    observations: ChangeObservationsModel,
    has: FilterMatch,
    pickerItem: PickerItem,
): PickerGroup[] {
    return [
        {
            key: 'calls',
            title: 'Calls and message/write operations',
            total: observations.callsAndOps.total,
            rows: observations.callsAndOps.items.map((x) => ({
                hit: has(x.ownerName, x.text, x.location.file, x.kind),
                node: () =>
                    pickerItem(
                        [
                            [x.side === 'base' ? 'Before' : 'After', x.side],
                            [x.kind, 'origin-dec'],
                            [x.certainty, certaintyClass(x.certainty)],
                        ],
                        x.ownerName,
                        `${x.location.file}:${x.location.line}`,
                        [['', x.text]],
                        x.inspect,
                        { file: x.location.file, line: x.location.line, side: x.side },
                        x.bindings?.length
                            ? [
                                  'ws-picker-item-sub',
                                  x.bindings
                                      .map((b) => `${b.parameter}=${b.value ?? 'binding unavailable'}`)
                                      .join(' · '),
                              ]
                            : x.bindingUnavailableReason
                              ? ['ws-flow-binding-unavail', `binding unavailable · ${x.bindingUnavailableReason}`]
                              : undefined,
                    ),
            })),
        },
        {
            key: 'props',
            title: 'Static property observations',
            total: observations.staticObservations.total,
            rows: observations.staticObservations.items.map((x) => ({
                hit: has(x.ownerName, x.propertyPath, x.location.file),
                node: () =>
                    pickerItem(
                        [
                            [x.side === 'base' ? 'Before' : 'After', x.side],
                            ['static observation', 'static-obs'],
                        ],
                        x.ownerName,
                        `${x.location.file}:${x.location.line}`,
                        [['', x.propertyPath]],
                        x.inspect,
                        { file: x.location.file, line: x.location.line, side: x.side },
                    ),
            })),
        },
    ];
}

function signatureAndArtifactGroups(
    observations: ChangeObservationsModel,
    has: FilterMatch,
    pickerItem: PickerItem,
): PickerGroup[] {
    return [
        {
            key: 'sigs',
            title: 'Off-route collaborator signature deltas',
            total: observations.collaboratorSignatures.total,
            rows: observations.collaboratorSignatures.items.map((x) => ({
                hit: has(x.name, x.file, x.beforeSignature, x.afterSignature),
                node: () => {
                    const codes: Array<[string, string]> = [];
                    if (x.beforeSignature) codes.push(['remove', `− ${x.beforeSignature}`]);
                    if (x.afterSignature) codes.push(['add', `+ ${x.afterSignature}`]);
                    return pickerItem(
                        [
                            [x.status, x.status],
                            [
                                x.signatureStatus === 'unavailable'
                                    ? 'signature unavailable'
                                    : `signature ${x.signatureStatus}`,
                                x.signatureStatus === 'unavailable' ? 'unresolved' : 'origin-dec',
                            ],
                        ],
                        x.name,
                        `${x.file}:${x.location.line}`,
                        codes,
                        x.inspect,
                        { file: x.location.file, line: x.location.line, side: x.location.side },
                    );
                },
            })),
        },
        {
            key: 'artifacts',
            title: 'Changed docs, tests, scripts & other artifacts',
            total: observations.nonCodeArtifacts.total,
            rows: observations.nonCodeArtifacts.items.map((x) => ({
                hit: has(x.path, x.previousPath, x.kindLabel, x.category),
                node: () =>
                    pickerItem(
                        [
                            [x.status, x.status],
                            [x.kindLabel, 'origin-src'],
                        ],
                        x.path,
                        undefined,
                        [],
                        x.inspect,
                        undefined,
                        x.previousPath ? ['ws-picker-item-sub', `Renamed from ${x.previousPath}`] : undefined,
                    ),
            })),
        },
    ];
}

function renderPickerGroups(
    body: HTMLElement,
    groups: PickerGroup[],
    group: TabKey,
    limits: Record<GroupKey, number>,
    draw: () => void,
) {
    for (const g of groups) {
        if (group !== 'all' && group !== g.key) continue;
        const filtered = g.rows.filter((r) => r.hit);
        const shown = filtered.slice(0, limits[g.key]);
        const sec = el('section', 'ws-picker-group');
        sec.dataset.pickerGroup = g.key;
        sec.append(
            el(
                'h3',
                '',
                `${g.title} (${shown.length} shown of ${filtered.length}${filtered.length !== g.total ? ` filtered / ${g.total} captured` : ''})`,
            ),
        );
        if (!filtered.length) {
            sec.append(el('p', 'muted', 'No matching items in this group.'));
        } else {
            const list = el('div', 'ws-picker-list');
            for (const r of shown) list.append(r.node());
            sec.append(list);
            if (filtered.length > shown.length) {
                sec.append(
                    button(
                        `Show more (${filtered.length - shown.length} remaining)`,
                        () => ((limits[g.key] += 12), draw()),
                        'text-button',
                    ),
                );
            }
        }
        body.append(sec);
    }
}

// @topic viewer-dom-inspection
export function renderEvidencePicker(observations: ChangeObservationsModel, inspect: Inspect): HTMLElement {
    const host = el('section', 'ws-evidence-picker');
    host.setAttribute('aria-label', 'Hidden IR observations');
    const head = el('div', 'ws-picker-head');
    head.append(el('h2', '', 'Hidden IR observations'));
    if (observations.executionEntryRequired) head.append(badgeSpan('execution entries not configured', 'gap-badge'));
    host.append(
        head,
        el(
            'p',
            'muted',
            'Bounded index of captured calls, static property observations, off-route collaborator signatures, and changed non-code artifacts. Click any item to inspect source.',
        ),
    );

    const query = el('input');
    query.type = 'search';
    query.placeholder = 'Filter file, symbol, property, or call syntax';
    query.setAttribute('aria-label', 'Filter hidden IR observations');

    let group: TabKey = 'all';
    const limits: Record<GroupKey, number> = { calls: 6, props: 6, sigs: 6, artifacts: 6 };
    const tabs = el('div', 'ws-picker-tabs');
    const body = el('div', 'ws-picker-body');
    const tabBtns = new Map<TabKey, HTMLButtonElement>();
    const totalAll =
        observations.callsAndOps.total +
        observations.staticObservations.total +
        observations.collaboratorSignatures.total +
        observations.nonCodeArtifacts.total;
    for (const [id, label, count] of [
        ['all', 'All', totalAll],
        ['calls', 'Calls & ops', observations.callsAndOps.total],
        ['props', 'Static observations', observations.staticObservations.total],
        ['sigs', 'Collaborator signatures', observations.collaboratorSignatures.total],
        ['artifacts', 'Docs, tests & scripts', observations.nonCodeArtifacts.total],
    ] as Array<[TabKey, string, number]>) {
        const b = button(`${label} (${count})`, () => ((group = id), draw()), 'ws-picker-tab');
        tabBtns.set(id, b);
        tabs.append(b);
    }
    const controls = el('div', 'ws-picker-controls');
    controls.append(tabs, query);
    host.append(controls, body);

    const pickerItem: PickerItem = (badges, title, locText, codes, target, src, sub) => {
        const btn = button('', () => inspect(target), 'ws-picker-item');
        if (src) applySourceData(btn, src.file, src.line, src.side);
        const top = el('div', 'ws-picker-item-top');
        for (const [t, cls] of badges) top.append(badgeSpan(t, cls));
        top.append(el('strong', '', title));
        if (locText) top.append(el('span', 'ws-flow-loc-text', locText));
        btn.append(top);
        for (const [cls, text] of codes) btn.append(el('code', cls, text));
        if (sub) btn.append(el('span', sub[0], sub[1]));
        return btn;
    };

    const draw = () => {
        for (const [id, b] of tabBtns) b.classList.toggle('active', id === group);
        const needle = query.value.trim().toLowerCase();
        const has: FilterMatch = (...parts) => !needle || parts.some((p) => p?.toLowerCase().includes(needle));
        body.replaceChildren();
        const groups = [
            ...callAndPropertyGroups(observations, has, pickerItem),
            ...signatureAndArtifactGroups(observations, has, pickerItem),
        ];
        renderPickerGroups(body, groups, group, limits, draw);
    };

    query.oninput = draw;
    draw();
    return host;
}
