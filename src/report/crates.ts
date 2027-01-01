// @feature checked-change-reports

import type { FlowSide, ReviewViewsData } from '../review/model';
import {
    rustEdgeKey,
    rustUseKey,
    type DependencyKind,
    type RustEdge,
    type RustGraphSide,
    type RustModule,
    type RustUseEdge,
} from '../rust/model';
import {
    CRATE_MARKERS,
    CRATE_NODE_MARKERS,
    type CodeSnippet,
    type CrateEdge,
    type CrateGraph,
    type CrateMarker,
    type CrateModuleNode,
    type CrateNodeMarker,
    type CrateUseEdge,
    type ReportCrateEdgeSpec,
    type ReportCrateModuleSpec,
    type ReportCrateUseSpec,
    type ReportCrates,
    type ReportCratesSpec,
    type ReportPanel,
} from './model';

type Report = (what: string, message: string) => void;
type CaptionCheck = (text: unknown, side: FlowSide, what: string) => void;
type Presence = { base: boolean; head: boolean };
const SIDES = ['base', 'head'] as const;
const DEP_KINDS: readonly DependencyKind[] = ['normal', 'dev', 'build'];
const WANT: Record<CrateMarker, Presence> = {
    added: { base: false, head: true },
    removed: { base: true, head: false },
    modified: { base: true, head: true },
    unchanged: { base: true, head: true },
};
const KEYS: Record<string, readonly string[]> = {
    crates: ['title', 'caption', 'testUses', 'bands', 'crates', 'edges', 'groups', 'modules', 'uses', 'paths'],
    band: ['label', 'members'],
    crate: ['id', 'focus', 'caption', 'marker'],
    edge: ['from', 'to', 'kind', 'platform', 'marker', 'caption', 'evidence'],
    evidence: ['at', 'file', 'line'],
    group: ['id', 'label', 'members'],
    module: ['id', 'focus', 'caption', 'marker'],
    use: ['from', 'to', 'path', 'file', 'line', 'marker', 'caption'],
    path: ['side', 'from', 'to', 'through', 'platform', 'features', 'caption'],
};

/** The Cargo and Rust module/use facts a crates block is checked and resolved against. */
function cargoFacts(data: ReviewViewsData) {
    const rust = data.rust;
    const side = (s: FlowSide): RustGraphSide =>
        rust?.[s] ?? {
            revision: data.review[s].revision || 'directory',
            workspaces: [],
            crates: [],
            edges: [],
            modules: [],
            uses: [],
            limits: [],
        };
    const sides = { base: side('base'), head: side('head') };
    const edges = { base: keyed(sides.base.edges), head: keyed(sides.head.edges) };
    const changes = new Map((rust?.changes ?? []).map((c) => [c.key, c]));
    const crates = {
        base: new Set(sides.base.crates.map((c) => c.id)),
        head: new Set(sides.head.crates.map((c) => c.id)),
    };
    const markerOf = (key: string): CrateMarker | undefined =>
        changes.get(key)?.change ?? (edges.base.has(key) && edges.head.has(key) ? 'unchanged' : undefined);

    const modules = {
        base: new Map(sides.base.modules.map((m) => [m.id, m])),
        head: new Map(sides.head.modules.map((m) => [m.id, m])),
    };
    const moduleChanges = new Map((rust?.moduleChanges ?? []).map((c) => [c.id, c]));
    const moduleMarkerOf = (id: string): CrateMarker | undefined =>
        moduleChanges.get(id)?.change ?? (modules.base.has(id) && modules.head.has(id) ? 'unchanged' : undefined);

    const uses = {
        base: new Map(sides.base.uses.map((u) => [rustUseKey(u), u])),
        head: new Map(sides.head.uses.map((u) => [rustUseKey(u), u])),
    };
    const useChanges = new Map((rust?.useChanges ?? []).map((c) => [c.key, c]));
    const useMarkerOf = (key: string): CrateMarker | undefined =>
        useChanges.get(key)?.change ?? (uses.base.has(key) && uses.head.has(key) ? 'unchanged' : undefined);

    /** Test-only code: a `#[cfg(test)]` module (own or inherited, as the engine joins conditions with ` && `) or a Cargo test target. */
    const isTestUse = (side: FlowSide, u: RustUseEdge): boolean => {
        const mod = modules[side].get(u.from);
        return (
            u.cfg?.split(' && ').includes('cfg(test)') === true ||
            mod?.cfg?.split(' && ').includes('cfg(test)') === true ||
            mod?.target.startsWith('test:') === true
        );
    };

    return {
        rust,
        sides,
        edges,
        changes,
        crates,
        markerOf,
        modules,
        moduleChanges,
        moduleMarkerOf,
        uses,
        useChanges,
        useMarkerOf,
        isTestUse,
    };
}
const keyed = (es: RustEdge[]) => new Map(es.map((e) => [rustEdgeKey(e), e]));
const specKey = (e: ReportCrateEdgeSpec, from: string, to: string) =>
    rustEdgeKey({ from, to, kind: 'crate-dependency', dependencyKind: e.kind ?? 'normal', platform: e.platform });
const presence = (p: Presence) =>
    p.base && p.head
        ? 'present at both sides'
        : p.base
          ? 'only at base'
          : p.head
            ? 'only at head'
            : 'absent at both sides';

/** Each drawn edge expanded to the parsed edge keys it stands for. */
function expand(spec: ReportCratesSpec) {
    const groups = new Map((spec.groups ?? []).map((g) => [g.id, g]));
    const ids = (id: string) => groups.get(id)?.members ?? [id];
    return {
        groups,
        ids,
        keysOf: (e: ReportCrateEdgeSpec) => ids(e.from).flatMap((from) => ids(e.to).map((to) => specKey(e, from, to))),
    };
}

function matchingUses(u: ReportCrateUseSpec, drawnModuleIds: Set<string>, sideUses: RustUseEdge[]): RustUseEdge[] {
    const matchEnd = (specEnd: string, modId: string, crateId: string) =>
        drawnModuleIds.has(specEnd) ? modId === specEnd : crateId === specEnd;
    return sideUses.filter(
        (x) =>
            matchEnd(u.from, x.from, x.fromCrate) &&
            matchEnd(u.to, x.to, x.toCrate) &&
            (u.path === undefined || x.path === u.path) &&
            (u.file === undefined || x.anchor.file === u.file) &&
            (u.line === undefined || x.anchor.line === u.line),
    );
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isCrateMarker = (m: unknown): m is CrateMarker =>
    typeof m === 'string' && (CRATE_MARKERS as readonly string[]).includes(m);
const isCrateNodeMarker = (m: unknown): m is CrateNodeMarker =>
    typeof m === 'string' && (CRATE_NODE_MARKERS as readonly string[]).includes(m);
const isDepKind = (k: unknown): k is DependencyKind =>
    typeof k === 'string' && (DEP_KINDS as readonly string[]).includes(k);

// @topic [report-claim-checking, rust-cargo-analysis]
export function checkCrates(
    spec: ReportCratesSpec,
    data: ReviewViewsData,
    fail: Report,
    pass: Report,
    warn: Report,
    captionRefs?: CaptionCheck,
): void {
    const unknown = (kind: string, o: object, what: string) => {
        for (const k of Object.keys(o)) if (!KEYS[kind]!.includes(k)) fail(what, `key "${k}" is not a ${kind} field`);
    };
    const checkCaption = (text: unknown, side: FlowSide, what: string) => {
        if (text !== undefined && captionRefs) captionRefs(text, side, what);
    };
    if (!isPlainObject(spec) || !Array.isArray(spec.crates))
        return void fail('crates', 'crates must be a mapping with a crates list');
    unknown('crates', spec, 'crates');
    if (spec.testUses !== undefined && typeof spec.testUses !== 'boolean')
        return void fail('crates', 'testUses must be true or false');
    checkCaption(spec.title, 'head', 'crates');
    checkCaption(spec.caption, 'head', 'crates');
    const f = cargoFacts(data);
    if (!f.rust) return void fail('crates', 'no Cargo workspace captured at either revision');
    let failures = 0;
    const bad: Report = (what, message) => {
        failures++;
        fail(what, message);
    };

    const placed = new Map<string, string>();
    const place = (id: string, where: string) => {
        if (placed.has(id)) bad(`crate ${id}`, `appears twice: ${placed.get(id)} and ${where}`);
        else placed.set(id, where);
    };
    const has = (set: { base: Set<string>; head: Set<string> }, id: string) => ({
        base: set.base.has(id),
        head: set.head.has(id),
    });

    for (const c of spec.crates) {
        if (!isPlainObject(c) || typeof c.id !== 'string' || !c.id.trim()) {
            bad('crates', 'each crate entry must be a mapping with a nonempty id');
            continue;
        }
        unknown('crate', c, `crate ${c.id}`);
        checkCaption(c.caption, c.marker === 'removed' ? 'base' : 'head', `crate ${c.id}`);
        place(c.id, 'drawn');
        const marker = c.marker ?? 'unchanged';
        if (!isCrateNodeMarker(marker)) {
            bad(`crate ${c.id}`, `marker must be ${CRATE_NODE_MARKERS.join('/')} or absent`);
            continue;
        }
        const got = has(f.crates, c.id);
        if (got.base !== WANT[marker].base || got.head !== WANT[marker].head)
            bad(`crate ${c.id}`, `marked ${marker}, but the crate is ${presence(got)}`);
    }

    const validGroups: ReportCratesSpec['groups'] = [];
    const seenGroupIds = new Set<string>();
    const rawGroups = spec.groups === undefined ? [] : Array.isArray(spec.groups) ? spec.groups : null;
    if (rawGroups === null) bad('crates', 'groups must be a list');
    for (const g of rawGroups ?? []) {
        if (!isPlainObject(g) || typeof g.id !== 'string' || !g.id.trim() || typeof g.label !== 'string') {
            bad('crates', 'each group must be a mapping with id, label and members');
            continue;
        }
        const what = `group ${g.id}`;
        unknown('group', g, what);
        if (seenGroupIds.has(g.id)) bad(what, `duplicate group id ${g.id}`);
        seenGroupIds.add(g.id);
        if (!Array.isArray(g.members) || !g.members.length || g.members.some((m) => typeof m !== 'string' || !m)) {
            bad(what, 'members must be a nonempty list of crate ids');
            continue;
        }
        validGroups.push(g);
        const n = /^(\d+)\b/.exec(g.label)?.[1];
        if (n !== undefined && Number(n) !== g.members.length)
            bad(what, `label "${g.label}" says ${n}, but the group has ${g.members.length} members`);
        for (const m of g.members) {
            place(m, what);
            const got = has(f.crates, m);
            if (!got.base || !got.head) bad(what, `member ${m} is ${presence(got)}, not a crate at both sides`);
        }
    }
    const { groups, ids, keysOf } = expand({ ...spec, groups: validGroups });
    for (const id of new Set([...f.crates.base, ...f.crates.head]))
        if (!placed.has(id)) bad(`crate ${id}`, 'is neither drawn nor in a group');
    const drawn = new Set(spec.crates.filter((c) => isPlainObject(c) && typeof c.id === 'string').map((c) => c.id));
    for (const id of groups.keys()) if (drawn.has(id)) bad(`group ${id}`, 'group id collides with a drawn crate id');
    const nodeIds = new Set([...drawn, ...groups.keys()]);
    const banded = new Set<string>();
    const rawBands = spec.bands === undefined ? [] : Array.isArray(spec.bands) ? spec.bands : null;
    if (rawBands === null) bad('crates', 'bands must be a list');
    for (const b of rawBands ?? []) {
        if (!isPlainObject(b) || typeof b.label !== 'string' || !Array.isArray(b.members)) {
            bad('crates', 'each band must be a mapping with label and members');
            continue;
        }
        unknown('band', b, `band ${b.label}`);
        for (const m of b.members) {
            if (!nodeIds.has(m)) bad(`band ${b.label}`, `${m} is not a drawn crate or group`);
            if (banded.has(m)) bad(`band ${b.label}`, `${m} is already in another band`);
            banded.add(m);
        }
    }

    const drawnKeys = new Set<string>();
    const coveredUseKeys = new Set<string>();
    const validEdges: ReportCrateEdgeSpec[] = [];
    const rawEdges = spec.edges === undefined ? [] : Array.isArray(spec.edges) ? spec.edges : null;
    if (rawEdges === null) bad('crates', 'edges must be a list');
    for (const e of rawEdges ?? []) {
        if (!isPlainObject(e) || typeof e.from !== 'string' || typeof e.to !== 'string') {
            bad('crates', 'each edge must be a mapping with from and to');
            continue;
        }
        const what = `edge ${e.from} → ${e.to}`;
        unknown('edge', e, what);
        const marker = e.marker ?? 'unchanged';
        if (!isCrateMarker(marker)) {
            bad(what, `marker must be ${CRATE_MARKERS.join('/')} or absent`);
            continue;
        }
        if (e.kind !== undefined && !isDepKind(e.kind)) {
            bad(what, `kind must be ${DEP_KINDS.join('/')} or absent`);
            continue;
        }
        if (e.platform !== undefined && typeof e.platform !== 'string') {
            bad(what, 'platform must be a string');
            continue;
        }
        checkCaption(e.caption, marker === 'removed' ? 'base' : 'head', what);
        let endsOk = true;
        for (const end of [e.from, e.to])
            if (!nodeIds.has(end)) {
                bad(what, `${end} is not a drawn crate or group`);
                endsOk = false;
            }
        if (endsOk) {
            validEdges.push(e);
            for (const key of keysOf(e)) {
                drawnKeys.add(key);
                const got = { base: f.edges.base.has(key), head: f.edges.head.has(key) };
                const actual = f.markerOf(key);
                if (!actual) bad(what, `${key} is marked ${marker}, but no such dependency exists at either side`);
                else if (actual !== marker)
                    bad(what, `${key} is marked ${marker}, but the diff says ${actual} (${presence(got)})`);
            }
        }
        if (e.evidence !== undefined) checkEvidence(e, marker, f, ids, coveredUseKeys, data, bad, unknown);
    }
    for (const c of f.changes.values()) {
        const edge = (c.head ?? c.base)!;
        const hidden = validGroups.filter((g) => g.members.includes(edge.from) || g.members.includes(edge.to));
        if (hidden.length)
            bad(
                'crates',
                `changed edge ${c.key} (${c.change}) is hidden inside group ${hidden.map((g) => g.id).join(', ')}`,
            );
        else if (!drawnKeys.has(c.key)) bad('crates', `changed edge ${c.key} (${c.change}) is not drawn`);
    }
    for (const id of new Set([...f.crates.base, ...f.crates.head])) {
        const got = has(f.crates, id);
        if (got.base !== got.head && !drawn.has(id))
            bad(`crate ${id}`, `${got.head ? 'added' : 'removed'} crate is not drawn`);
    }

    const rawModules = spec.modules === undefined ? [] : Array.isArray(spec.modules) ? spec.modules : null;
    if (rawModules === null) bad('crates', 'modules must be a list');
    const drawnModuleIds = new Set<string>();
    const validModules: ReportCrateModuleSpec[] = [];
    for (const m of rawModules ?? []) {
        if (!isPlainObject(m) || typeof m.id !== 'string' || !m.id.trim()) {
            bad('crates', 'each module entry must be a mapping with a nonempty id');
            continue;
        }
        const what = `module ${m.id}`;
        unknown('module', m, what);
        if (drawnModuleIds.has(m.id)) {
            bad(what, 'appears twice in modules');
            continue;
        }
        drawnModuleIds.add(m.id);
        const marker = m.marker ?? 'unchanged';
        if (!isCrateMarker(marker)) {
            bad(what, `marker must be ${CRATE_MARKERS.join('/')} or absent`);
            continue;
        }
        checkCaption(m.caption, marker === 'removed' ? 'base' : 'head', what);
        const mod = f.modules.head.get(m.id) ?? f.modules.base.get(m.id);
        const actual = f.moduleMarkerOf(m.id);
        if (!mod || !actual) {
            bad(what, 'no such module exists at either side');
            continue;
        }
        if (actual !== marker) {
            const got = { base: f.modules.base.has(m.id), head: f.modules.head.has(m.id) };
            bad(what, `marked ${marker}, but the diff says ${actual} (${presence(got)})`);
        }
        if (!drawn.has(mod.crate)) {
            bad(what, `owning crate ${mod.crate} must be drawn in crates (not collapsed in a group)`);
        }
        validModules.push(m);
    }

    const rawUses = spec.uses === undefined ? [] : Array.isArray(spec.uses) ? spec.uses : null;
    if (rawUses === null) bad('crates', 'uses must be a list');
    const useEndpoints = new Set([...drawn, ...drawnModuleIds]);
    const drawnUseEndpoints = new Set<string>();
    for (const u of rawUses ?? []) {
        if (!isPlainObject(u) || typeof u.from !== 'string' || typeof u.to !== 'string') {
            bad('crates', 'each use entry must be a mapping with from and to');
            continue;
        }
        const what = `use ${u.from} → ${u.to}`;
        unknown('use', u, what);
        const marker = u.marker ?? 'unchanged';
        if (!isCrateMarker(marker)) {
            bad(what, `marker must be ${CRATE_MARKERS.join('/')} or absent`);
            continue;
        }
        if (u.path !== undefined && typeof u.path !== 'string') {
            bad(what, 'path must be a string');
            continue;
        }
        if (u.file !== undefined && typeof u.file !== 'string') {
            bad(what, 'file must be a string');
            continue;
        }
        if (u.line !== undefined && (!Number.isInteger(u.line) || u.line < 1)) {
            bad(what, 'line must be a positive integer');
            continue;
        }
        if (u.line !== undefined && u.file === undefined) {
            bad(what, 'line requires file');
            continue;
        }
        checkCaption(u.caption, marker === 'removed' ? 'base' : 'head', what);
        let endsOk = true;
        for (const end of [u.from, u.to])
            if (!useEndpoints.has(end)) {
                bad(what, `${end} is not a drawn module or crate`);
                endsOk = false;
            }
        if (!endsOk) continue;
        drawnUseEndpoints.add(u.from);
        drawnUseEndpoints.add(u.to);

        const baseMatches = marker === 'added' ? [] : matchingUses(u, drawnModuleIds, f.sides.base.uses);
        const headMatches = marker === 'removed' ? [] : matchingUses(u, drawnModuleIds, f.sides.head.uses);
        const anyBase = matchingUses(u, drawnModuleIds, f.sides.base.uses);
        const anyHead = matchingUses(u, drawnModuleIds, f.sides.head.uses);
        const allMatches = [...anyBase, ...anyHead];
        if (!allMatches.length) {
            bad(what, 'no matching resolved use edge exists at either side');
            continue;
        }
        if ((u.file !== undefined || u.line !== undefined) && !baseMatches.length && !headMatches.length) {
            bad(what, `no matching resolved use edge at ${u.file}:${u.line ?? ''}`);
        }
        const keys = new Set(allMatches.map(rustUseKey));
        for (const k of keys) coveredUseKeys.add(k);
        const actuals = [...keys].map((k) => f.useMarkerOf(k)!);
        const actual: CrateMarker = actuals.every((a) => a === actuals[0]) ? actuals[0]! : 'modified';
        if (actual !== marker) {
            bad(what, `marked ${marker}, but the diff says ${actual}`);
        }
    }

    // Drawn modules may only appear where a change touches them or a drawn `use` edge connects them.
    const changedFiles = new Set(
        data.artifacts
            .filter((a) => a.status !== 'unchanged' && a.status !== 'unknown')
            .flatMap((a) => (a.previousPath ? [a.path, a.previousPath] : [a.path])),
    );
    const useChangeModules = new Set(
        [...f.useChanges.values()].flatMap((c) => {
            const ue = (c.head ?? c.base)!;
            return [ue.from, ue.to];
        }),
    );
    for (const m of validModules) {
        const mod = (f.modules.head.get(m.id) ?? f.modules.base.get(m.id))!;
        const touched =
            f.moduleChanges.has(m.id) ||
            changedFiles.has(mod.file) ||
            useChangeModules.has(m.id) ||
            drawnUseEndpoints.has(m.id);
        if (!touched) bad(`module ${m.id}`, 'is untouched by the change and has no drawn use edge');
    }

    // Every changed use edge behind a drawn crate edge must be surfaced via `uses` or `evidence`; test-only ones only on request.
    for (const e of validEdges) {
        const fromIds = ids(e.from);
        const toIds = ids(e.to);
        const skipped: string[] = [];
        for (const uc of f.useChanges.values()) {
            const ue = (uc.head ?? uc.base)!;
            if (!fromIds.includes(ue.fromCrate) || !toIds.includes(ue.toCrate) || coveredUseKeys.has(uc.key)) continue;
            const testOnlyOnEverySide = SIDES.every((side) => {
                const use = uc[side];
                return !use || f.isTestUse(side, use);
            });
            if (!spec.testUses && testOnlyOnEverySide) skipped.push(`${ue.anchor.file}:${ue.anchor.line}`);
            else
                bad(
                    `edge ${e.from} → ${e.to}`,
                    `changed use edge ${uc.key} (${uc.change} at ${ue.anchor.file}:${ue.anchor.line}) is hidden behind drawn crate edge`,
                );
        }
        if (skipped.length)
            warn(
                `edge ${e.from} → ${e.to}`,
                `${skipped.length} changed test-only use edge(s) not checked (set crates.testUses: true to require them): ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', …' : ''}`,
            );
    }

    const rawPaths = spec.paths === undefined ? [] : Array.isArray(spec.paths) ? spec.paths : null;
    if (rawPaths === null) bad('crates', 'paths must be a list');
    for (const p of rawPaths ?? []) {
        if (!isPlainObject(p) || typeof p.from !== 'string' || typeof p.to !== 'string') {
            bad('crates', 'each path claim must be a mapping with side, from, to, through and caption');
            continue;
        }
        const what = `path ${p.from} → ${p.to} at ${String(p.side)}`;
        unknown('path', p, what);
        if (p.side !== 'base' && p.side !== 'head') {
            bad(what, 'side must be base or head');
            continue;
        }
        const side = f.sides[p.side];
        if (typeof p.caption !== 'string' || !p.caption.trim()) bad(what, 'caption must be a nonempty string');
        else checkCaption(p.caption, p.side, what);
        if (p.platform !== undefined && typeof p.platform !== 'string') {
            bad(what, 'platform must be a string');
            continue;
        }
        if (p.features !== undefined && (!Array.isArray(p.features) || p.features.some((x) => typeof x !== 'string'))) {
            bad(what, 'features must be a list of strings');
            continue;
        }
        if (!Array.isArray(p.through) || !p.through.length || p.through.some((t) => typeof t !== 'string' || !t)) {
            bad(what, 'through must list at least one crate or group');
            continue;
        }
        for (const mid of p.through.flatMap(ids))
            for (const [a, b] of [
                [p.from, mid],
                [mid, p.to],
            ] as const)
                if (!side.edges.some((e) => hopHolds(e, a!, b!, p.platform, p.features)))
                    bad(what, `no ${hopWords(p.platform, p.features)} dependency ${a} → ${b} at ${p.side}`);
    }
    if (failures === 0)
        pass(
            'crates',
            `${spec.crates.length} crates drawn, ${(spec.edges ?? []).length} drawn edges standing for ${drawnKeys.size} parsed edges, ${f.changes.size} change(s) all drawn, ${(spec.modules ?? []).length} module(s) drawn, ${(spec.uses ?? []).length} use(s) drawn, ${(spec.paths ?? []).length} path claim(s) hold`,
        );
}

/** A hop counts when it is a normal dependency whose platform and optional conditions the claim names. */
function hopHolds(e: RustEdge, from: string, to: string, platform?: string, features: string[] = []): boolean {
    return (
        e.from === from &&
        e.to === to &&
        e.dependencyKind === 'normal' &&
        (!e.platform || e.platform === platform) &&
        (!e.optional || e.optional.features.some((x) => features.includes(`${from}/${x}`)))
    );
}
const hopWords = (platform?: string, features?: string[]) =>
    [
        'normal',
        platform ? `(any platform or ${platform})` : '(any platform)',
        features?.length ? `with features ${features.join(', ')}` : 'non-optional',
    ].join(' ');

function checkEvidence(
    e: ReportCrateEdgeSpec,
    marker: CrateMarker,
    f: ReturnType<typeof cargoFacts>,
    ids: (id: string) => string[],
    coveredUseKeys: Set<string>,
    data: ReviewViewsData,
    bad: Report,
    unknown: (kind: string, o: object, what: string) => void,
) {
    const ev = e.evidence!;
    const what = `edge ${e.from} → ${e.to}`;
    if (!isPlainObject(ev) || typeof ev.file !== 'string' || !Number.isInteger(ev.line) || ev.line < 1)
        return void bad(what, 'evidence must specify file and positive integer line');
    unknown('evidence', ev, what);
    if (ev.at !== undefined && ev.at !== 'base' && ev.at !== 'head')
        return void bad(what, `evidence.at must be base or head (got ${String(ev.at)})`);
    const side: FlowSide = ev.at ?? (marker === 'removed' ? 'base' : 'head');
    const text = data.review.sources[side]?.[ev.file]?.split(/\r?\n/)[ev.line - 1];
    if (text === undefined) return void bad(what, `evidence ${ev.file}:${ev.line} is not a captured line at ${side}`);
    const fromIds = new Set(ids(e.from));
    const toIds = new Set(ids(e.to));
    const hits = f.sides[side].uses.filter(
        (u) =>
            u.anchor.file === ev.file && u.anchor.line === ev.line && fromIds.has(u.fromCrate) && toIds.has(u.toCrate),
    );
    if (!hits.length) {
        bad(
            what,
            `evidence ${ev.file}:${ev.line} at ${side} does not resolve to a use edge from ${e.from} to ${e.to}: "${text.trim()}"`,
        );
        return;
    }
    for (const u of hits) coveredUseKeys.add(rustUseKey(u));
}

const shortPlatform = (p: string) =>
    p
        .replace(/^cfg\((.*)\)$/, '$1')
        .replace(/target_\w+\s*=\s*"([^"]+)"/g, '$1')
        .replace(/^not\((.*)\)$/, 'not $1');
// @topic rust-cargo-analysis
/** Platform and feature conditions as written, never evaluated. */
export function conditionLabel(e: RustEdge): string {
    return [
        e.platform ? shortPlatform(e.platform) : '',
        e.dependencyKind === 'normal' ? '' : e.dependencyKind,
        e.optional ? (e.optional.features.length ? `feature ${e.optional.features.join(', ')}` : 'optional') : '',
    ]
        .filter(Boolean)
        .join(' · ');
}

function shortModuleLabel(m: RustModule): string {
    if (m.path.length) return m.path.join('::');
    return m.target;
}

type Snippet = (side: FlowSide, file: string, line: number, endLine: number) => CodeSnippet;

// @topic [report-claim-checking, rust-cargo-analysis]
/** Resolves a checked crates block into the presenters' model, adding code panels per crate, module, dependency and use edge. */
export function resolveCrates(
    spec: ReportCratesSpec,
    data: ReviewViewsData,
    snippet: Snippet,
    panels: ReportPanel[],
): ReportCrates {
    const f = cargoFacts(data);
    const { groups, ids, keysOf } = expand(spec);
    const edgeAt = (key: string) => f.edges.head.get(key) ?? f.edges.base.get(key)!;
    const anchors = (key: string) =>
        SIDES.flatMap((s) => {
            const e = f.edges[s].get(key);
            return e ? [snippet(s, e.anchor.file, e.anchor.line, e.anchor.line)] : [];
        });
    const panelMarker = (m: CrateMarker) => (m === 'unchanged' ? {} : { marker: m });
    const crateNode = (id: string, extra: object) => {
        const c = f.sides.head.crates.find((x) => x.id === id) ?? f.sides.base.crates.find((x) => x.id === id)!;
        const side: FlowSide = f.crates.head.has(id) ? 'head' : 'base';
        const panelId = `crate-${id}`;
        if (!panels.some((p) => p.id === panelId))
            panels.push({
                id: panelId,
                kind: 'box',
                title: id,
                ...(c.external ? { authored: `${c.external} dependencies outside the workspace, not drawn` } : {}),
                code: [snippet(side, c.manifest, c.line, c.line)],
                explore: [],
            });
        return { id, label: id, panelId, ...extra };
    };

    const allKeys = [...new Set([...f.edges.base.keys(), ...f.edges.head.keys()])];
    const full: CrateGraph = {
        bands: [],
        nodes: [...new Set([...f.crates.base, ...f.crates.head])].sort().map((id) => crateNode(id, {})),
        edges: allKeys.map((key, i) => {
            const e = edgeAt(key);
            const marker = f.markerOf(key)!;
            const panelId = `crate-full-${i}`;
            panels.push({
                id: panelId,
                kind: 'arrow',
                title: key,
                ...panelMarker(marker),
                code: anchors(key),
                explore: [],
            });
            return crateEdge(`full-${i}`, e.from, e.to, marker, [e], conditionLabel(e), panelId);
        }),
    };

    const drawnKeys = new Set<string>();
    const edges = (spec.edges ?? []).map((e, i): CrateEdge => {
        const keys = keysOf(e);
        keys.forEach((k) => drawnKeys.add(k));
        const resolved = keys.map(edgeAt);
        const marker = e.marker ?? 'unchanged';
        const panelId = `crate-edge-${i}`;
        panels.push({
            id: panelId,
            kind: 'arrow',
            title: `${e.from} → ${e.to}${keys.length > 1 ? ` (${keys.length} parsed edges)` : ''}`,
            ...panelMarker(marker),
            ...(e.caption ? { authored: e.caption } : {}),
            code: keys.flatMap(anchors),
            explore: [],
        });
        const conds = [...new Set(resolved.map(conditionLabel))];
        const label = e.caption ?? (conds.length === 1 ? conds[0]! : 'mixed');
        return crateEdge(`e${i}`, e.from, e.to, marker, resolved, label, panelId);
    });

    const drawnModuleIds = new Set((spec.modules ?? []).map((m) => m.id));
    const modulesByCrate = new Map<string, CrateModuleNode[]>();
    (spec.modules ?? []).forEach((m, i) => {
        const mod = f.modules.head.get(m.id) ?? f.modules.base.get(m.id)!;
        const marker = m.marker ?? 'unchanged';
        const panelId = `crate-mod-${i}`;
        const code: CodeSnippet[] = [];
        for (const s of SIDES) {
            const sm = f.modules[s].get(m.id);
            if (!sm) continue;
            code.push(snippet(s, sm.anchor.file, sm.anchor.line, sm.anchor.line));
            if (sm.file !== sm.anchor.file) code.push(snippet(s, sm.file, 1, 1));
        }
        panels.push({
            id: panelId,
            kind: 'box',
            title: m.id,
            ...panelMarker(marker),
            ...(m.caption ? { authored: m.caption } : {}),
            code,
            explore: [],
        });
        const list = modulesByCrate.get(mod.crate) ?? [];
        list.push({
            id: `mod:${m.id}`,
            label: shortModuleLabel(mod),
            ...(m.caption ? { sub: m.caption } : {}),
            ...(m.focus ? { focus: true } : {}),
            ...(marker !== 'unchanged' ? { marker } : {}),
            panelId,
        });
        modulesByCrate.set(mod.crate, list);
    });

    const graphUses: CrateUseEdge[] = (spec.uses ?? []).map((u, i) => {
        const marker = u.marker ?? 'unchanged';
        const panelId = `crate-use-${i}`;
        const hits: Array<{ side: FlowSide; edge: RustUseEdge }> = [];
        for (const s of SIDES) {
            if (marker === 'added' && s === 'base') continue;
            if (marker === 'removed' && s === 'head') continue;
            for (const x of matchingUses(u, drawnModuleIds, f.sides[s].uses)) hits.push({ side: s, edge: x });
        }
        const seenSnippet = new Set<string>();
        const code = hits
            .filter(({ side, edge }) => {
                const k = `${side}\0${edge.anchor.file}\0${edge.anchor.line}`;
                if (seenSnippet.has(k)) return false;
                seenSnippet.add(k);
                return true;
            })
            .map(({ side, edge }) => snippet(side, edge.anchor.file, edge.anchor.line, edge.anchor.line));
        const paths = [...new Set(hits.map((h) => h.edge.path))];
        const defaultLabel = paths.length === 1 ? `use ${paths[0]!.split('::').pop()}` : `${paths.length} uses`;
        panels.push({
            id: panelId,
            kind: 'arrow',
            title: `use ${u.from} → ${u.to}`,
            ...panelMarker(marker),
            ...(u.caption ? { authored: u.caption } : {}),
            code,
            explore: [],
        });
        return {
            id: `u${i}`,
            from: drawnModuleIds.has(u.from) ? `mod:${u.from}` : u.from,
            to: drawnModuleIds.has(u.to) ? `mod:${u.to}` : u.to,
            marker,
            label: u.caption ?? defaultLabel,
            panelId,
        };
    });

    const linked = new Set((spec.edges ?? []).flatMap((e) => [e.from, e.to]));
    const nodes = [
        ...spec.crates.map((c) => {
            const mods = modulesByCrate.get(c.id);
            return crateNode(c.id, {
                ...(c.caption ? { sub: c.caption } : {}),
                ...(c.focus ? { focus: true } : {}),
                ...(c.marker && c.marker !== 'unchanged' ? { marker: c.marker } : {}),
                ...(mods?.length ? { modules: mods } : {}),
            });
        }),
        ...[...groups.values()]
            .filter((g) => linked.has(g.id))
            .map((g) => ({ id: g.id, label: g.label, sub: g.members.join(', '), collapsed: true })),
    ];
    const drawn = new Set(spec.crates.map((c) => c.id));
    const undrawnBetween = allKeys
        .filter((k) => !drawnKeys.has(k))
        .map(edgeAt)
        .filter((e) => drawn.has(e.from) && drawn.has(e.to))
        .map((e) => `${e.from} → ${e.to} (${conditionLabel(e) || 'normal, every platform'})`);
    const missing = SIDES.filter((s) => !f.rust?.[s]).map((s) => ({
        side: s,
        revision: data.review[s].revision || 'directory',
    }));
    const limitsByKey = new Map<string, ReportCrates['limits'][number]>();
    for (const s of SIDES) {
        for (const l of f.rust?.[s]?.limits ?? []) {
            const key = `${l.kind}\0${l.file}\0${l.line ?? ''}\0${l.detail}`;
            const existing = limitsByKey.get(key);
            if (existing) {
                if (!existing.sides.includes(s)) existing.sides.push(s);
            } else {
                limitsByKey.set(key, { ...l, sides: [s] });
            }
        }
    }
    const limits = [...limitsByKey.values()];
    const short = (s: FlowSide) => f.sides[s].revision.slice(0, 9);
    const at = (e: { anchor: { file: string; line: number } } | undefined, s: FlowSide) =>
        e ? `${e.anchor.file}:${e.anchor.line}@${s}` : '';
    const agentText = [
        `crates ${short('base')}..${short('head')}: ${f.edges.base.size} -> ${f.edges.head.size} workspace edges, ${f.crates.base.size} -> ${f.crates.head.size} crates, ${f.modules.base.size} -> ${f.modules.head.size} modules, ${f.uses.base.size} -> ${f.uses.head.size} local uses`,
        ...missing.map((m) => `  No Cargo workspace captured at ${m.revision}`),
        ...[...f.changes.values()].map(
            (c) =>
                `  ${c.change} ${c.key}${c.change === 'modified' ? ` optional ${JSON.stringify(c.base!.optional?.features ?? null)} -> ${JSON.stringify(c.head!.optional?.features ?? null)}` : ''} ${[at(c.base, 'base'), at(c.head, 'head')].filter(Boolean).join(' ')}`,
        ),
        ...[...f.moduleChanges.values()].map((m) => {
            const mod = (m.head ?? m.base)!;
            return `  module ${m.change} ${m.id} [${mod.kind}] ${[at(m.base, 'base'), at(m.head, 'head')].filter(Boolean).join(' ')}`;
        }),
        ...[...f.useChanges.values()].map((u) => {
            const ue = (u.head ?? u.base)!;
            return `  use ${u.change} ${ue.from} -> ${ue.to} (${ue.path}) ${[at(u.base, 'base'), at(u.head, 'head')].filter(Boolean).join(' ')}`;
        }),
        ...(spec.edges ?? []).map(
            (e) => `  drawn ${e.from} -> ${e.to} [${e.marker ?? 'unchanged'}] ${keysOf(e).length} parsed edge(s)`,
        ),
        ...(spec.modules ?? []).map((m) => `  drawn module ${m.id} [${m.marker ?? 'unchanged'}]`),
        ...(spec.uses ?? []).map((u) => `  drawn use ${u.from} -> ${u.to} [${u.marker ?? 'unchanged'}]`),
        ...limits.map(
            (l) => `  limit ${l.kind} ${l.file}${l.line ? `:${l.line}` : ''} at ${l.sides.join(' and ')}: ${l.detail}`,
        ),
    ];
    return {
        title: spec.title ?? 'Crate dependencies',
        ...(spec.caption ? { caption: spec.caption } : {}),
        missing,
        picture: {
            bands: spec.bands ?? [],
            nodes,
            edges,
            ...(graphUses.length ? { uses: graphUses } : {}),
        },
        aside: [...groups.values()]
            .filter((g) => !linked.has(g.id))
            .map((g) => ({ label: g.label, members: g.members })),
        paths: (spec.paths ?? []).map((p) => ({
            caption: p.caption,
            side: p.side,
            hops: p.through.flatMap(ids).map((m) => `${p.from} → ${m} → ${p.to}`),
        })),
        evidence: (spec.edges ?? [])
            .filter((e) => e.evidence)
            .map((e) => {
                const side = e.evidence!.at ?? (e.marker === 'removed' ? 'base' : 'head');
                const { file, line } = e.evidence!;
                snippet(side, file, line, line);
                const text = data.review.sources[side][file]!.split(/\r?\n/)[line - 1]!.trim();
                const fromIds = new Set(ids(e.from));
                const toIds = new Set(ids(e.to));
                const hit = f.sides[side].uses.find(
                    (u) =>
                        u.anchor.file === file &&
                        u.anchor.line === line &&
                        fromIds.has(u.fromCrate) &&
                        toIds.has(u.toCrate),
                );
                return { from: e.from, to: e.to, side, file, line, text, ...(hit ? { target: hit.to } : {}) };
            }),
        undrawnBetween,
        undrawnTotal: allKeys.length - drawnKeys.size,
        limits,
        full,
        agentText,
    };
}

function crateEdge(
    id: string,
    from: string,
    to: string,
    marker: CrateMarker,
    resolved: RustEdge[],
    label: string,
    panelId: string,
): CrateEdge {
    const kinds = new Set(resolved.map((e) => e.dependencyKind));
    const optCount = resolved.filter((e) => Boolean(e.optional)).length;
    return {
        id,
        from,
        to,
        marker,
        dependencyKind: kinds.size === 1 ? resolved[0]!.dependencyKind : 'mixed',
        optional: optCount === 0 ? false : optCount === resolved.length ? true : 'mixed',
        ...(label ? { label } : {}),
        panelId,
    };
}
