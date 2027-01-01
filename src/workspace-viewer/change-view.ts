// @feature workspace-review-viewer

import { button, element as el } from '../atlas-viewer/dom';
import { diffLines } from '../atlas/source-diff';
import { buildChangeView, type ChangeViewModel } from '../review/change-view';
import { CONFIG_MANIFEST, ENV_FILE, capturedText } from '../review/metadata';
import type { Artifact, Availability, Entry, ReviewViewsData } from '../review/model';
import type { Inspect } from '../review-viewer/inspection';
import { renderFlowsSection, renderRejectedBanner } from './change-arrows';
import { routeLane, siteButton } from './change-lanes';
import { renderEvidencePicker } from './evidence-picker';

const NODE_WIDTH = 142;
const HOP_WIDTH = 92;
const LABEL_SIZE = 12;
const MIN_LABEL_SIZE = 10;

// @topic viewer-dom-inspection
export interface UnreadKindCount {
    readonly label: string;
    readonly count: number;
    readonly reasons: readonly { readonly reason: string; readonly count: number }[];
}
// @topic viewer-dom-inspection
export interface UnreadSourceSummary {
    readonly notCovered: readonly UnreadKindCount[];
    readonly notRead: readonly UnreadKindCount[];
    readonly unknown: number;
    readonly total: number;
}
const TS_JS_FILE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;
const EXEMPT_NON_CONFIG =
    /\.(?:md|markdown|mdx|txt|rst|adoc|svg|png|jpe?g|gif|webp|avif|bmp|tiff?|heic|heif|ico|woff2?|ttf|otf|zip|gz|7z|pdf|wasm|mp[34]|ogg|wav|exe|dll|so|bin)$|(?:^|\/)(?:(?:LICENSE|LICENCE|COPYING|NOTICE|README|CHANGELOG|AUTHORS|CODEOWNERS)(?:-(?:MIT|Apache|BSD|ISC|GPL|LGPL|MPL|[0-9.]+))?|\.(?:git(?:ignore|attributes|modules)|(?:docker|npm|eslint|prettier)ignore|mailmap))$/i;
const REASON: Record<Exclude<Availability, 'embedded'>, string> = {
    excluded: 'excluded',
    oversize: 'too large',
    binary: 'not valid text',
    symlink: 'symlink',
    submodule: 'submodule',
    unavailable: 'unavailable',
};
type Bucket = Map<string, { count: number; reasons: Map<string, number> }>;
const fileLabel = (p: string) => {
    const name = p.slice(p.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    return dot > 0 && dot < name.length - 1 ? name.slice(dot).toLowerCase() : name;
};
const sortBucket = (b: Bucket): UnreadKindCount[] =>
    [...b.entries()]
        .map(([label, { count, reasons }]) => ({
            label,
            count,
            reasons: [...reasons].sort(([a], [c]) => a.localeCompare(c)).map(([reason, n]) => ({ reason, count: n })),
        }))
        .sort((a, c) => c.count - a.count || a.label.localeCompare(c.label));
const bump = (b: Bucket, label: string, reasons?: Set<string>) => {
    const entry = b.get(label) ?? { count: 0, reasons: new Map<string, number>() };
    entry.count++;
    reasons?.forEach((r) => entry.reasons.set(r, (entry.reasons.get(r) ?? 0) + 1));
    b.set(label, entry);
};
// @topic viewer-dom-inspection
export function unreadSourceSummary(artifacts: readonly Artifact[]): UnreadSourceSummary {
    const notCovered: Bucket = new Map(),
        notRead: Bucket = new Map();
    let unknown = 0,
        total = 0;
    for (const a of artifacts) {
        if (a.status === 'unchanged') continue;
        if (a.status === 'unknown') {
            unknown++;
            total++;
            continue;
        }
        const sides: { path: string; entry: Entry | undefined }[] = [];
        if (a.before) sides.push({ path: a.previousPath ?? a.path, entry: a.before });
        if (a.after) sides.push({ path: a.path, entry: a.after });
        if (!sides.length) sides.push({ path: a.path, entry: undefined });
        const covered = new Set<string>(),
            unread = new Map<string, Set<string>>();
        for (const { path: p, entry } of sides) {
            if (CONFIG_MANIFEST.test(p) || EXEMPT_NON_CONFIG.test(p)) continue;
            const reason =
                entry && entry.availability !== 'embedded'
                    ? REASON[entry.availability]
                    : a.presenceUncertain
                      ? 'unavailable'
                      : !entry && a.category === 'binary'
                        ? 'not valid text'
                        : undefined;
            if (!reason && TS_JS_FILE.test(p)) continue;
            const label = fileLabel(p);
            if (!reason) covered.add(label);
            else unread.set(label, (unread.get(label) ?? new Set<string>()).add(reason));
        }
        if (covered.size || unread.size) total++;
        covered.forEach((label) => bump(notCovered, label));
        unread.forEach((reasons, label) => bump(notRead, label, reasons));
    }
    return { notCovered: sortBucket(notCovered), notRead: sortBucket(notRead), unknown, total };
}
function formatGroups(groups: readonly UnreadKindCount[]): string {
    const shown = groups.slice(0, 5).map((g) => {
        if (!g.reasons.length) return `${g.count} ${g.label}`;
        const detail = g.reasons.map(({ reason, count }) => (count === g.count ? reason : `${count} ${reason}`));
        return `${g.count} ${g.label} (${detail.join(', ')})`;
    });
    const rest = groups.length - 5;
    return rest > 0 ? `${shown.join(', ')}, and ${rest} other ${rest === 1 ? 'type' : 'types'}` : shown.join(', ');
}
function renderUnreadNotice(summary: UnreadSourceSummary, onOpenFiles?: () => void): HTMLElement {
    const parts: string[] = [];
    if (summary.notCovered.length)
        parts.push(`Not covered by the boundary and route analysis below: ${formatGroups(summary.notCovered)}.`);
    if (summary.notRead.length) parts.push(`Not read in this capture: ${formatGroups(summary.notRead)}.`);
    if (summary.unknown)
        parts.push(`${summary.unknown} ${summary.unknown === 1 ? 'file' : 'files'} could not be compared.`);
    const notice = el('section', 'ws-change-unread');
    notice.setAttribute('role', 'note');
    notice.append(el('p', '', parts.join(' ')));
    if (onOpenFiles) notice.append(button('Open file list', onOpenFiles));
    return notice;
}

function renderConfigSection(
    data: ReviewViewsData,
    model: ChangeViewModel,
    hasUnread: boolean,
    inspect: Inspect,
): HTMLElement {
    const configs = el('section', 'ws-change-configs');
    configs.append(el('h3', '', 'Config and manifest text'));
    const seenConfigs = new Set(model.configs.map((cue) => cue.path));
    const extraManifests = data.artifacts
        .filter(
            (a) =>
                a.status !== 'unchanged' &&
                !seenConfigs.has(a.path) &&
                (CONFIG_MANIFEST.test(a.path) || (a.previousPath && CONFIG_MANIFEST.test(a.previousPath))),
        )
        .map((a) => {
            const { before, after, missing } = capturedText(data, a);
            const hideContent = ENV_FILE.test(a.path) || Boolean(a.previousPath && ENV_FILE.test(a.previousPath));
            return {
                path: a.path,
                status: a.status,
                missing,
                diff:
                    missing || hideContent ? undefined : diffLines(before?.split('\n') ?? [], after?.split('\n') ?? []),
                json: undefined,
            };
        });
    const configCues = [...model.configs, ...extraManifests].sort((a, b) => a.path.localeCompare(b.path));
    if (!configCues.length) {
        const msg = hasUnread
            ? 'No changed config or manifests among the files read.'
            : 'No changed config or manifests in this capture.';
        configs.append(el('p', 'muted', msg));
    }
    const artifacts = new Map(data.artifacts.map((artifact) => [artifact.path, artifact]));
    for (const cue of configCues) {
        const target = { kind: 'file', path: cue.path } as const;
        const card = button('', () => inspect(target), 'ws-change-config');
        card.append(el('strong', '', cue.path));
        const artifact = artifacts.get(cue.path)!;
        const onDemand =
            cue.missing &&
            data.workspace?.lazy &&
            !artifact.presenceUncertain &&
            [artifact.before, artifact.after].every((entry) => !entry || entry.availability === 'embedded');
        const hideContent =
            ENV_FILE.test(cue.path) || Boolean(artifact.previousPath && ENV_FILE.test(artifact.previousPath));
        card.dataset.missing = String(cue.missing && !onDemand && !hideContent);
        if (hideContent) card.append(el('span', 'muted', 'Contents not shown'));
        else if (onDemand) card.append(el('span', 'muted', 'Open captured text diff'));
        else if (cue.missing) card.append(el('span', 'warning', 'Captured source unavailable'));
        else {
            const sample = cue.diff?.rows.find((row) => row.kind !== 'same');
            if (sample)
                card.append(
                    el(
                        'code',
                        sample.kind,
                        `${sample.after ?? sample.before} ${sample.kind === 'add' ? '+' : '−'} ${sample.text}`,
                    ),
                );
            else card.append(el('span', 'muted', 'No captured line changes'));
            if (cue.json && !cue.json.error)
                card.append(el('span', 'muted', `${cue.json.changes.length} JSON value changes`));
        }
        configs.append(card);
    }
    return configs;
}

function renderBoundarySection(model: ChangeViewModel, hasNotice: boolean, inspect: Inspect): HTMLElement {
    const boundaries = el('section', 'ws-change-boundaries');
    boundaries.append(el('h3', '', 'New and cut static boundaries'));
    if (!model.boundaries.length) {
        const msg = hasNotice
            ? 'No new or cut boundary pairs in the TypeScript and JavaScript files read.'
            : 'No new or cut boundary pairs.';
        boundaries.append(el('p', 'muted', msg));
    } else if (hasNotice) boundaries.append(el('p', 'muted', 'TypeScript and JavaScript files read only.'));
    for (const pair of model.boundaries) {
        const card = el('article', 'ws-change-boundary');
        const status = pair.side === 'head' ? 'added' : 'removed';
        card.append(el('strong', status, `${pair.side === 'head' ? 'New' : 'Cut'} · ${pair.from} → ${pair.to}`));
        const kinds = el('div', 'ws-change-kinds');
        for (const { kind, relationships, sample } of pair.kinds) {
            const label = `${kind} · ${relationships}`;
            kinds.append(
                sample.location
                    ? siteButton(label, sample, inspect, 'text-button')
                    : el('span', 'muted', label + ' · site unavailable'),
            );
        }
        card.append(kinds);
        boundaries.append(card);
    }
    return boundaries;
}

// @topic viewer-dom-inspection
export function changeView(data: ReviewViewsData, inspect: Inspect, onOpenFiles?: () => void) {
    const model = buildChangeView(data);
    const unread = unreadSourceSummary(data.artifacts);
    const hasNotice = unread.total > 0;
    const hasUnread = unread.notRead.length > 0 || unread.unknown > 0;
    const host = el('section', 'ws-change');
    const route = el('section', 'ws-change-route');
    const cues = el('aside', 'ws-change-cues');
    route.append(el('h2', '', 'Before / after static route'));

    const hasUsableFlows = model.flows.usable && model.flows.flows.length > 0;
    host.dataset.flowsFirst = String(hasUsableFlows);

    if (hasNotice) {
        host.append(renderUnreadNotice(unread, onOpenFiles));
    }
    if (model.flows.rejected) {
        host.append(renderRejectedBanner(model.flows.rejected));
    }
    if (hasUsableFlows) {
        host.append(renderFlowsSection(model.flows, inspect));
    }
    host.append(route, cues);

    const tracks = model.route.lanes.map((lane) => routeLane(lane, model.route.entry, inspect, hasNotice));
    route.append(...tracks.map((track) => track.host));
    const needed = Math.max(
        ...model.route.lanes.map(
            (lane) => lane.nodes.length * NODE_WIDTH + (lane.hops.length + (lane.inline?.length ?? 0)) * HOP_WIDTH,
        ),
    );
    const draw = () => {
        if (!host.clientWidth) return;
        host.dataset.direction =
            route.clientWidth - 16 < (needed * MIN_LABEL_SIZE) / LABEL_SIZE ? 'vertical' : 'horizontal';
        for (const track of tracks) track.draw();
    };
    const observer = new ResizeObserver(draw);
    observer.observe(route);
    for (const track of tracks) observer.observe(track.track);

    cues.append(renderConfigSection(data, model, hasUnread, inspect), renderBoundarySection(model, hasNotice, inspect));

    if (!hasUsableFlows) {
        host.append(renderEvidencePicker(model.flows.observations, inspect));
    }

    return { host, dispose: () => observer.disconnect() };
}
