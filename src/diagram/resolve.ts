// @feature authored-module-diagrams

import type { Analysis, Edge, EdgeKind, Location, Snapshot, SourceNode } from '../core/model';
import { globSet, globSetIdentity, hash, isSource } from '../core/util';
import type { ExecutionSnapshot } from '../execution/model';
import { readLinks } from './links';
import { readMermaid } from './mermaid';
import type {
    ArrowCheck,
    DiagramConfig,
    DiagramsData,
    LinkCount,
    LinksSource,
    MermaidBlock,
    OmittedLink,
    ResolvedBox,
    ResolvedDiagram,
    WorkerCopyPremise,
    WorkerCopyResult,
} from './model';

/** Edge kinds that back each checkable claim; `extends` and `message` are checked separately. */
const backing: Record<'uses' | 'types' | 'creates', EdgeKind[]> = {
    uses: ['call', 'construct', 'reference', 'import', 'reexport', 'jsx'],
    types: ['type-import', 'type-reference'],
    creates: ['construct'],
};
const typeKinds: EdgeKind[] = ['type-import', 'type-reference'];
const sourceSuffix = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;
/** 2^11 decodings per copy at most; longer names stay unmapped instead of being guessed. */
const maxSegments = 12;
const unmappedGroup = 'generated, unmapped';
interface Link {
    edge: Edge;
    via: boolean;
}
const site = (l: Location) => ({ file: l.file, line: l.line });
const pairKey = (from: string, to: string) => from + '\0' + to;

function count(links: Link[]): LinkCount {
    const distinct = new Map(links.flatMap((l) => l.edge.evidence).map((e) => [`${e.file}:${e.line}`, site(e)]));
    return {
        edges: links.length,
        sites: links.reduce((n, l) => n + l.edge.evidence.length, 0),
        kinds: [...new Set(links.map((l) => l.edge.kind))].sort(),
        viaCopies: links.filter((l) => l.via).length,
        samples: [...distinct.values()].slice(0, 3),
    };
}

/** Decodes each copy's name against the captured file list; a copy with no or several sources stays unmapped. */
function workerCopies(premises: WorkerCopyPremise[], code: Set<string>, generated: Set<string>) {
    const sources = new Map<string, string>(),
        unmapped = new Set<string>();
    const sourceStems = new Map<string, string[]>();
    for (const file of code) {
        if (generated.has(file)) continue;
        const stem = file.replace(sourceSuffix, '');
        sourceStems.set(stem, [...(sourceStems.get(stem) ?? []), file]);
    }
    const results = premises.map((p): WorkerCopyResult => {
        const directory = p.directory.replace(/\/+$/, ''),
            root = p.sourceRoot.replace(/\/+$/, '').replace(/^\.$/, '');
        const result: WorkerCopyResult = { ...p, mapped: 0, unmapped: [] };
        for (const file of code) {
            if (file.slice(0, file.lastIndexOf('/')) !== directory) continue;
            let name = file.slice(directory.length + 1).replace(sourceSuffix, '');
            const suffix = p.suffixes?.find((s) => name.endsWith(s));
            if (suffix) name = name.slice(0, -suffix.length);
            const parts = name.split(p.separator);
            let decoded = parts.length > maxSegments ? [] : [parts[0]!];
            for (const part of parts.slice(1))
                decoded = decoded.flatMap((d) => [d + '/' + part, d + p.separator + part]);
            const candidates = decoded.flatMap((d) => sourceStems.get((root ? root + '/' : '') + d) ?? []);
            if (candidates.length === 1) {
                sources.set(file, candidates[0]!);
                result.mapped++;
            } else {
                unmapped.add(file);
                result.unmapped.push({ file, candidates });
            }
        }
        return result;
    });
    return { sources, unmapped, results };
}

interface Context {
    analysis: Analysis;
    snapshot: Snapshot;
    execution?: ExecutionSnapshot;
    nodes: Map<string, SourceNode>;
    byName: Map<string, SourceNode[]>;
    files: Analysis['files'];
    copies: ReturnType<typeof workerCopies>;
    helperPackages: string[];
    helperFiles: { pattern: string; match: (path: string) => boolean }[];
    production: Set<string>;
    unresolved: Analysis['unknowns'];
}

function chooseBlock(ctx: Context, path: string | undefined, block: number | undefined, problems: string[]) {
    if (!path) return;
    if (!Object.hasOwn(ctx.snapshot.files, path)) {
        problems.push(`Diagram document ${path} is not in the capture`);
        return;
    }
    const blocks = readMermaid(ctx.snapshot.files[path]!),
        flowcharts = blocks.filter((b) => b.direction);
    const index = block ?? blocks.indexOf(flowcharts[0]!) + 1;
    if (block === undefined && flowcharts.length > 1)
        problems.push(`${flowcharts.length} flowchart blocks in ${path}; read block ${index}; set block to choose`);
    const chosen: MermaidBlock | undefined = blocks[index - 1];
    if (chosen?.direction)
        return { chosen, doc: { path, block: index, line: chosen.line, direction: chosen.direction } };
    problems.push(block ? `Block ${block} of ${path} is not a graph/flowchart block` : `No flowchart block in ${path}`);
}

function resolveOne(ctx: Context, source: LinksSource, id: string): ResolvedDiagram {
    const links = readLinks(source.text),
        problems = [...links.problems];
    const picked = chooseBlock(ctx, links.diagram, links.block, problems);
    const mermaid = picked?.chosen ?? { line: 0, boxes: [], arrows: [], notRead: [] };
    const claims = new Map(links.boxes.map((b) => [b.id, b]));
    for (const b of links.boxes)
        if (!mermaid.boxes.some((m) => m.id === b.id)) problems.push(`boxes.${b.id} is not drawn in the diagram`);
    const boxes = mermaid.boxes.map((m): ResolvedBox => {
        const c = claims.get(m.id);
        const kind = !c
            ? 'unlinked'
            : c.files.length
              ? 'files'
              : c.packages.length
                ? 'package'
                : c.symbols.length
                  ? 'declarations'
                  : 'concept';
        return {
            id: m.id,
            label: m.label,
            kind,
            patterns: c?.files ?? [],
            packages: c?.packages ?? [],
            note: c?.note,
            files: [],
            tests: 0,
            generated: 0,
            symbols: [],
            top: [],
            unresolvedCalls: 0,
        };
    });
    const byId = new Map(boxes.map((b) => [b.id, b]));

    const fileBox = new Map<string, string>(),
        overlaps: ResolvedDiagram['overlaps'] = [];
    const matchers = boxes.filter((b) => b.patterns.length).map((b) => ({ id: b.id, match: globSet(b.patterns) }));
    for (const f of ctx.files) {
        const hits = matchers.filter((m) => m.match(f.path)).map((m) => m.id);
        if (hits.length === 1) fileBox.set(f.path, hits[0]!);
        else if (hits.length > 1) overlaps.push({ file: f.path, boxes: hits });
    }
    const packageClaimants = new Map<string, Set<string>>();
    for (const b of boxes)
        for (const name of b.packages) {
            if (!packageClaimants.has(name)) packageClaimants.set(name, new Set());
            packageClaimants.get(name)!.add(b.id);
        }
    const packageBox = new Map<string, string>();
    for (const [name, owners] of packageClaimants)
        if (owners.size === 1) packageBox.set(name, [...owners][0]!);
        else overlaps.push({ file: 'pkg:' + name, boxes: [...owners].sort() });
    const declared: {
        file: string;
        name: string;
        box: string;
        line: number;
        endLine: number;
        start?: number;
        end?: number;
    }[] = [];
    for (const b of boxes)
        b.symbols = (claims.get(b.id)?.symbols ?? []).map((symbol): ResolvedBox['symbols'][number] => {
            const [file, name] = symbol.includes('#') ? symbol.split('#', 2) : [undefined, symbol];
            const found = (ctx.byName.get(name!) ?? []).filter(
                (n) =>
                    !n.test &&
                    !n.generated &&
                    (!file || n.file === file) &&
                    (b.kind !== 'files' || fileBox.get(n.file) === b.id),
            );
            // Merged declarations (an interface and a class of one name) share a file and stay one symbol.
            if (new Set(found.map((n) => n.file)).size !== 1)
                return { name: symbol, status: found.length ? 'ambiguous' : 'missing' };
            if (b.kind === 'declarations')
                for (const { file: at, location } of found)
                    declared.push({
                        file: at,
                        name: name!,
                        box: b.id,
                        line: location.line,
                        endLine: location.endLine,
                        start: location.start,
                        end: location.end,
                    });
            const first = found.reduce((x, y) => (y.location.line < x.location.line ? y : x));
            return { name: symbol, status: 'found', site: site(first.location) };
        });

    const contains = (d: (typeof declared)[number], location: Location) =>
        d.file === location.file &&
        (d.start !== undefined && d.end !== undefined && location.start !== undefined
            ? location.start >= d.start &&
              location.start < d.end &&
              (location.end === undefined || location.end <= d.end)
            : location.line >= d.line && location.line <= d.endLine);
    const claimantsByDeclaration = new Map<string, Set<string>>();
    for (const d of declared)
        for (const [name, nodes] of ctx.byName) {
            if (name !== d.name && !name.startsWith(d.name + '.')) continue;
            if (!nodes.some((n) => contains(d, n.location))) continue;
            const key = `${d.file}\0${name}`;
            if (!claimantsByDeclaration.has(key)) claimantsByDeclaration.set(key, new Set());
            claimantsByDeclaration.get(key)!.add(d.box);
        }
    for (const [key, owners] of claimantsByDeclaration) {
        if (owners.size < 2) continue;
        const [file, name] = key.split('\0');
        overlaps.push({ file: `decl:${file}#${name}`, boxes: [...owners].sort() });
        for (const b of boxes)
            for (const symbol of b.symbols)
                if (
                    owners.has(b.id) &&
                    symbol.status === 'found' &&
                    symbol.site?.file === file &&
                    (symbol.name === name || symbol.name.endsWith('#' + name))
                )
                    symbol.status = 'ambiguous';
    }
    const declarationOwners = (location: Location, qualifiedName?: string) =>
        new Set(
            declared
                .filter(
                    (d) =>
                        contains(d, location) &&
                        (!qualifiedName || qualifiedName === d.name || qualifiedName.startsWith(d.name + '.')),
                )
                .map((d) => d.box),
        );
    const memo = new Map<string, { box?: string; via: boolean }>();
    const boxOf = (n: SourceNode) => {
        let hit = memo.get(n.id);
        if (hit) return hit;
        const copied = ctx.copies.sources.get(n.file);
        const owners = declarationOwners(n.location, n.qualifiedName),
            declaration = owners.size === 1 ? [...owners][0] : undefined;
        hit =
            n.kind === 'package'
                ? { box: packageBox.get(n.packageName!), via: false }
                : ctx.copies.unmapped.has(n.file)
                  ? { box: undefined, via: false }
                  : owners.size
                    ? { box: declaration, via: false }
                    : { box: fileBox.get(copied ?? n.file), via: !!copied };
        memo.set(n.id, hit);
        return hit;
    };
    const pairs = new Map<string, Link[]>(),
        helpers = new Map<string, number>(),
        incoming = new Map<string, number>();
    for (const edge of ctx.analysis.edges) {
        const s = ctx.nodes.get(edge.source),
            t = ctx.nodes.get(edge.target);
        if (!s || !t || s.test || s.generated) continue;
        const from = boxOf(s).box;
        if (!from) continue;
        const to = boxOf(t);
        if (!to.box) {
            const helper =
                t.kind === 'package' && ctx.helperPackages.includes(t.packageName!)
                    ? 'pkg:' + t.packageName
                    : ctx.copies.unmapped.has(t.file)
                      ? unmappedGroup
                      : ctx.helperFiles.find((h) => t.file && h.match(t.file))?.pattern;
            if (helper) helpers.set(helper, (helpers.get(helper) ?? 0) + 1);
            continue;
        }
        if (to.box === from) continue;
        const key = pairKey(from, to.box);
        if (!pairs.has(key)) pairs.set(key, []);
        pairs.get(key)!.push({ edge, via: to.via });
        if (!to.via && t.kind !== 'file' && t.kind !== 'package') incoming.set(t.id, (incoming.get(t.id) ?? 0) + 1);
    }
    const between = (from: string, to: string) => pairs.get(pairKey(from, to)) ?? [];

    const pictured = new Set<string>();
    const arrows = mermaid.arrows.map((a): ArrowCheck => {
        const claim = links.arrows.find((c) => c.from === a.from && c.to === a.to);
        const kind = claim?.kind ?? 'uses';
        pictured.add(pairKey(a.from, a.to));
        if (kind === 'extends') pictured.add(pairKey(a.to, a.from));
        const base = { ...a, kind, stated: !!claim, purpose: claim?.purpose, ...count([]) };
        const unchecked = (reason: string): ArrowCheck => ({ ...base, status: 'not-checkable', reason });
        const blocked = [byId.get(a.from)!, byId.get(a.to)!].find((b) => b.kind === 'concept' || b.kind === 'unlinked');
        if (blocked)
            return unchecked(`${blocked.id} ${blocked.kind === 'concept' ? 'is a concept box' : 'has no links'}`);
        if (kind === 'purpose') return unchecked('free-text purpose');
        if (kind === 'message') {
            if (!ctx.execution?.contexts.length) return unchecked('execution analysis found no contexts');
            const events = new Map(ctx.execution.events.map((e) => [e.id, e]));
            const at = (eventId: string, requireProduction: boolean) => {
                const location = events.get(eventId)?.location;
                if (!location) return;
                const resolvedFile = ctx.copies.sources.get(location.file) ?? location.file;
                if (!ctx.production.has(requireProduction ? location.file : resolvedFile)) return;
                const owners = declarationOwners(location);
                return owners.size ? (owners.size === 1 ? [...owners][0] : undefined) : fileBox.get(resolvedFile);
            };
            const routes = ctx.execution.messages.filter(
                (m) => at(m.sendId, true) === a.from && at(m.receiveId, false) === a.to,
            );
            if (!routes.length)
                return unchecked('no worker or port route found; custom channels are not reconstructed');
            const samples = routes.slice(0, 3).map((m) => site(events.get(m.sendId)!.location));
            return { ...base, status: 'backed', edges: routes.length, sites: routes.length, samples };
        }
        const forward = between(a.from, a.to),
            reverse = between(a.to, a.from);
        if (kind === 'extends') {
            const drawn = forward.filter((l) => l.edge.kind === 'heritage'),
                found = [...drawn, ...reverse.filter((l) => l.edge.kind === 'heritage')];
            if (found.length)
                return {
                    ...base,
                    ...count(found),
                    status: 'backed',
                    codeDirection: drawn.length ? 'drawn' : 'reverse',
                };
        } else {
            const matched = forward.filter((l) => backing[kind].includes(l.edge.kind));
            if (matched.length) return { ...base, ...count(matched), status: 'backed' };
        }
        const notes = [
            reverse.length && 'drawn against the dependency',
            forward.length && `${forward.length} edges of other kinds (${count(forward).kinds.join(', ')})`,
        ].filter(Boolean);
        return {
            ...base,
            status: 'no-edge',
            opposite: { edges: reverse.length, kinds: count(reverse).kinds },
            reason: notes.join('; ') || undefined,
        };
    });
    for (const c of links.arrows)
        if (!mermaid.arrows.some((a) => a.from === c.from && a.to === c.to))
            problems.push(`arrows.${c.from} -> ${c.to} is not drawn in the diagram`);

    const children = new Map<string, string[]>();
    for (const a of mermaid.arrows) children.set(a.from, [...(children.get(a.from) ?? []), a.to]);
    const reaches = (start: string, goal: string) => {
        const seen = new Set([start]),
            queue = [start];
        for (let i = 0; i < queue.length; i++)
            for (const next of children.get(queue[i]!) ?? []) {
                if (next === goal) return true;
                if (seen.has(next)) continue;
                seen.add(next);
                queue.push(next);
            }
        return false;
    };
    const omitted: OmittedLink[] = [];
    for (const [key, list] of pairs) {
        if (pictured.has(key)) continue;
        const [from, to] = key.split('\0') as [string, string];
        const typeOnly = list.every((l) => typeKinds.includes(l.edge.kind)),
            childToParent = reaches(to, from);
        omitted.push({ from, to, ...count(list), typeOnly, childToParent, folded: typeOnly && childToParent });
    }
    omitted.sort((a, b) => b.edges - a.edges || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

    const declaredFiles = new Set(declared.map((d) => d.file)),
        overlapped = new Set(overlaps.map((o) => o.file));
    for (const f of ctx.files) {
        const b = byId.get(fileBox.get(f.path) ?? '');
        if (!b) continue;
        if (f.test) b.tests++;
        else if (f.generated) b.generated++;
        else b.files.push(f.path);
    }
    for (const d of declared) if (!byId.get(d.box)!.files.includes(d.file)) byId.get(d.box)!.files.push(d.file);
    for (const u of ctx.unresolved) {
        if (!ctx.production.has(u.file)) continue;
        const owners = declarationOwners({ file: u.file, line: u.line, endLine: u.line, column: 1 }),
            b = byId.get((owners.size === 1 ? [...owners][0] : owners.size ? undefined : fileBox.get(u.file)) ?? '');
        if (b) b.unresolvedCalls++;
    }
    const nodeBox = (id: string) => {
        const n = ctx.nodes.get(id);
        return n && boxOf(n).box;
    };
    for (const b of boxes)
        b.top = [...incoming]
            .filter(([nodeId]) => nodeBox(nodeId) === b.id)
            .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
            .slice(0, 5)
            .map(([nodeId, n]) => ({
                name: ctx.nodes.get(nodeId)!.qualifiedName,
                file: ctx.nodes.get(nodeId)!.file,
                incoming: n,
            }));

    const inScope = globSet(links.scope);
    const scoped = ctx.files.filter((f) => !f.test && !f.generated && inScope(f.path));
    if (!links.scope.length) problems.push('moduleScope not set: files no box covers are not counted');
    return {
        id,
        links: { path: source.path, origin: source.origin, hash: 'sha256:' + hash(source.text) },
        doc: picked?.doc,
        scope: {
            patterns: links.scope,
            files: scoped.length,
            uncovered: scoped
                .filter((f) => !fileBox.has(f.path) && !overlapped.has(f.path) && !declaredFiles.has(f.path))
                .map((f) => f.path),
        },
        boxes,
        arrows,
        omitted,
        overlaps,
        helpers: [...helpers].map(([target, edges]) => ({ target, edges })).sort((a, b) => b.edges - a.edges),
        notRead: mermaid.notRead,
        problems,
    };
}

// @topic mermaid-diagram-checking
/** Checks each links file's boxes and arrows against one revision's capture and graph. Pure: no I/O. */
export function resolveDiagrams(
    analysis: Analysis,
    snapshot: Snapshot,
    execution: ExecutionSnapshot | undefined,
    config: DiagramConfig,
    local: LinksSource[] = [],
): DiagramsData {
    const files = analysis.files.filter((f) => isSource(f.path));
    const code = new Set(files.map((f) => f.path)),
        generated = new Set(files.filter((f) => f.generated).map((f) => f.path));
    const byName = new Map<string, SourceNode[]>();
    for (const n of analysis.nodes) {
        if (n.kind === 'file' || n.kind === 'package' || n.kind === 'unresolved') continue;
        if (!byName.has(n.qualifiedName)) byName.set(n.qualifiedName, []);
        byName.get(n.qualifiedName)!.push(n);
    }
    const helperFolds = { packages: config.helperFolds?.packages ?? [], files: config.helperFolds?.files ?? [] };
    const ctx: Context = {
        analysis,
        snapshot,
        execution,
        nodes: new Map(analysis.nodes.map((n) => [n.id, n])),
        byName,
        files,
        copies: workerCopies(config.workerCopies ?? [], code, generated),
        helperPackages: helperFolds.packages,
        helperFiles: helperFolds.files.map((pattern) => ({ pattern, match: globSet([pattern]) })),
        production: new Set(files.filter((f) => !f.test && !f.generated).map((f) => f.path)),
        unresolved: analysis.unknowns.filter((u) => u.kind === 'unresolved-call'),
    };
    const isLinks = globSet(config.links ?? []);
    const sources: LinksSource[] = [
        ...Object.keys(snapshot.files)
            .filter(isLinks)
            .sort()
            .map((path) => ({ path, text: snapshot.files[path]!, origin: 'capture' as const })),
        ...local,
    ];
    const used = new Set<string>();
    const diagrams = sources.map((source) => {
        const stem = source.path
            .split('/')
            .pop()!
            .replace(/(?:\.links)?\.ya?ml$/, '');
        let id = stem;
        for (let n = 2; used.has(id); n++) id = `${stem}-${n}`;
        used.add(id);
        return resolveOne(ctx, source, id);
    });
    return {
        schemaVersion: 1,
        label: snapshot.label,
        revision: snapshot.revision,
        matcher: globSetIdentity,
        premises: { workerCopies: ctx.copies.results, helperFolds },
        diagrams,
    };
}
