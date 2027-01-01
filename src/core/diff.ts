// @feature local-source-review

import {
    Analysis,
    Config,
    Edge,
    EdgeDelta,
    FileDelta,
    Finding,
    NodeDelta,
    Review,
    Snapshot,
    Status,
    SourceNode,
} from './model';
import { hash, matches } from './util';
import { cycles } from './cycles';
const statusOf = (before: unknown, after: unknown, equal: boolean): Status =>
    !before ? 'added' : !after ? 'removed' : equal ? 'unchanged' : 'modified';
function signatureChanged(before: SourceNode | undefined, after: SourceNode | undefined): boolean | null {
    if (!before || !after) return false;
    if ([before, after].some((n) => n.signatureEvidence?.some((e) => e.status === 'unavailable'))) return null;
    return before.signature !== after.signature;
}
// @feature impact-depth-review
export function compare(
    base: Analysis,
    head: Analysis,
    baseSource: Snapshot,
    headSource: Snapshot,
    config: Config = {},
    renames: Record<string, string> = {},
): Review {
    // Canonicalize head paths to the old identity. Display locations retain real paths.
    const headById = new Map(head.nodes.map((n) => [n.id, n]));
    const canonical = (id: string): string => {
        const file = headById.get(id)?.file;
        return file && renames[file] ? renames[file] + id.slice(file.length) : id;
    };
    const canonicalEdge = (e: Edge): Edge => {
        const source = canonical(e.source),
            target = canonical(e.target);
        return { ...e, source, target, id: `${source}\0${e.kind}\0${target}` };
    };
    const oldNodes = new Map(base.nodes.map((n) => [n.id, n]));
    const newNodes = new Map(
        head.nodes.map((n) => [
            canonical(n.id),
            { ...n, id: canonical(n.id), ownerId: n.ownerId ? canonical(n.ownerId) : undefined },
        ]),
    );
    const nodes: NodeDelta[] = [...new Set([...oldNodes.keys(), ...newNodes.keys()])].sort().map((id) => {
        const before = oldNodes.get(id),
            after = newNodes.get(id),
            n = (after ?? before)!;
        return {
            ...n,
            before,
            after,
            status: statusOf(before, after, before?.fingerprint === after?.fingerprint),
            apiChanged: signatureChanged(before, after),
            impact: false,
        };
    });
    const oldEdges = new Map(base.edges.map((e) => [e.id, e])),
        newEdges = new Map(
            head.edges.map((e) => {
                const c = canonicalEdge(e);
                return [c.id, c];
            }),
        );
    const edges: EdgeDelta[] = [...new Set([...oldEdges.keys(), ...newEdges.keys()])].sort().map((id) => {
        const before = oldEdges.get(id),
            after = newEdges.get(id);
        const beforeSites = before?.evidence.length ?? 0,
            afterSites = after?.evidence.length ?? 0;
        const siteKeys = (e: Edge | undefined) =>
            (e?.occurrences?.map((o) => o.fingerprint) ?? e?.evidence.map(() => '?') ?? []).sort();
        const routeKeys = (e: Edge | undefined) =>
            [...new Set(e?.occurrences?.map((o) => JSON.stringify(o.route ?? null)) ?? [])].sort();
        const usage = !!before && !!after && JSON.stringify(siteKeys(before)) !== JSON.stringify(siteKeys(after));
        const route = !!before && !!after && JSON.stringify(routeKeys(before)) !== JSON.stringify(routeKeys(after));
        const source = (after ?? before)!.source,
            target = (after ?? before)!.target;
        const contract = before && after ? signatureChanged(oldNodes.get(target), newNodes.get(target)) : false;
        const context = !!before && !!after && oldNodes.get(source)?.fingerprint !== newNodes.get(source)?.fingerprint;
        return {
            ...(after ?? before)!,
            before,
            after,
            status: statusOf(before, after, !usage && !route && !contract),
            changes: {
                topology: !before ? 'added' : !after ? 'removed' : 'retained',
                usage,
                route,
                contract,
                context,
                beforeSites,
                afterSites,
            },
        };
    });
    const oldFiles = new Map(base.files.map((f) => [f.path, f])),
        newFiles = new Map(head.files.map((f) => [renames[f.path] ?? f.path, f]));
    const files: FileDelta[] = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort().map((id) => {
        const before = oldFiles.get(id),
            after = newFiles.get(id),
            path = (after ?? before)!.path;
        const changedExports = [
            ...new Set([...Object.keys(before?.exports ?? {}), ...Object.keys(after?.exports ?? {})]),
        ]
            .filter((k) => {
                const a = before?.exports[k],
                    b = after?.exports[k];
                return a !== b && (a === undefined || b === undefined || (a !== null && b !== null));
            })
            .sort();
        return {
            path,
            previousPath: before && after && before.path !== after.path ? before.path : undefined,
            before,
            after,
            status: statusOf(before, after, before?.hash === after?.hash && before?.path === after?.path),
            formattingOnly:
                !!before && !!after && before.hash !== after.hash && before.semanticHash === after.semanticHash,
            changedExports,
        };
    });
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const incoming = new Map<string, EdgeDelta[]>();
    for (const e of edges) {
        const list = incoming.get(e.target) ?? [];
        list.push(e);
        incoming.set(e.target, list);
    }
    const queue = nodes.filter((n) => n.status !== 'unchanged').map((n) => ({ id: n.id, depth: 0 }));
    const seen = new Set(queue.map((x) => x.id));
    for (let i = 0; i < queue.length; i++) {
        const item = queue[i]!;
        if (item.depth >= 5) continue;
        for (const e of incoming.get(item.id) ?? []) {
            const n = nodeMap.get(e.source);
            if (!n || seen.has(n.id)) continue;
            seen.add(n.id);
            n.distance = item.depth + 1;
            if (n.status === 'unchanged') n.impact = true;
            queue.push({ id: n.id, depth: item.depth + 1 });
        }
    }
    const findings: Finding[] = [];
    const finding = (f: Omit<Finding, 'id'>) =>
        findings.push({ ...f, id: hash(JSON.stringify([f.kind, f.title, f.nodeIds, f.edgeIds])).slice(0, 18) });
    for (const file of files.filter((f) => f.changedExports.length)) {
        const removed = file.changedExports.filter(
            (k) => k in (file.before?.exports ?? {}) && !(k in (file.after?.exports ?? {})),
        );
        const changed = file.changedExports.filter(
            (k) => k in (file.before?.exports ?? {}) && k in (file.after?.exports ?? {}),
        );
        const id = `${file.previousPath ?? file.path}#file`;
        if (removed.length)
            finding({
                kind: 'removed-export',
                severity: 'warning',
                title: `Exports removed: ${removed.join(', ')}`,
                detail: `${file.path}. Verify downstream consumers. This is an observed surface change, not a proof of incompatibility.`,
                nodeIds: [id],
                edgeIds: [],
                evidence: [{ file: file.path, line: 1, endLine: 1, column: 1 }],
            });
        if (changed.length)
            finding({
                kind: 'public-contract',
                severity: 'warning',
                title: `Public shape changed: ${changed.join(', ')}`,
                detail: `${file.path}. Compare signatures and unchanged consumers before approval. Inferred types are limited by available dependencies.`,
                nodeIds: [id],
                edgeIds: [],
                evidence: [{ file: file.path, line: 1, endLine: 1, column: 1 }],
            });
    }
    for (const n of nodes.filter((n) => n.kind !== 'file' && (n.apiChanged || n.status === 'removed'))) {
        const callers = (incoming.get(n.id) ?? []).filter(
            (e) =>
                ['call', 'construct', 'reference', 'type-reference', 'jsx'].includes(e.kind) &&
                nodeMap.get(e.source)?.status === 'unchanged',
        );
        if (callers.length)
            finding({
                kind: 'caller',
                severity: 'warning',
                title: `Unchanged consumers of ${n.qualifiedName}`,
                detail: `${callers.length} observed relationship(s) reach a changed contract or removed declaration. Inspect these callers; static reachability does not establish a bug.`,
                nodeIds: [n.id, ...callers.map((e) => e.source)],
                edgeIds: callers.map((e) => e.id),
                evidence: callers.flatMap((e) => e.evidence),
            });
    }
    for (const rule of config.rules ?? [])
        for (const e of edges.filter(
            (e) => e.status === 'added' && (rule.kinds ?? ['import', 'reexport']).includes(e.kind),
        )) {
            const source = nodeMap.get(e.source),
                target = nodeMap.get(e.target);
            if (source && target && matches(source.file, [rule.from]) && matches(target.file, [rule.to]))
                finding({
                    kind: 'boundary',
                    severity: rule.severity ?? 'error',
                    title: rule.name,
                    detail: `New ${e.kind} relationship violates configured rule: ${source.file} → ${target.file}.`,
                    nodeIds: [source.id, target.id],
                    edgeIds: [e.id],
                    evidence: e.evidence,
                });
        }
    const baseCycles = cycles(base.nodes, base.edges),
        headCycles = cycles([...newNodes.values()], [...newEdges.values()]);
    for (const cycle of headCycles)
        if (!baseCycles.some((c) => c.join('\0') === cycle.join('\0'))) {
            const ids = new Set(cycle);
            const involved = edges.filter(
                (e) => e.after && ['import', 'reexport'].includes(e.kind) && ids.has(e.source) && ids.has(e.target),
            );
            finding({
                kind: 'cycle',
                severity: 'warning',
                title: `New runtime import cycle (${cycle.length} files)`,
                detail:
                    cycle.map((id) => id.replace(/#file$/, '')).join(' ↔ ') +
                    '. Type-only imports are excluded. Members shown are an SCC, not necessarily one simple path.',
                nodeIds: cycle,
                edgeIds: involved.map((e) => e.id),
                evidence: involved.flatMap((e) => e.evidence),
            });
        }
    const oldUnknowns = new Set(
        base.unknowns.filter((u) => u.kind === 'unresolved-import').map((u) => `${u.file}\0${u.detail}`),
    );
    for (const u of head.unknowns.filter(
        (u) => u.kind === 'unresolved-import' && !oldUnknowns.has(`${renames[u.file] ?? u.file}\0${u.detail}`),
    ))
        finding({
            kind: 'unresolved',
            severity: 'warning',
            title: `Unresolved import: ${u.detail}`,
            detail: `${u.file}. Target missing or unsupported resolution; do not interpret an absent graph edge as absence of a dependency.`,
            nodeIds: [`${renames[u.file] ?? u.file}#file`],
            edgeIds: [],
            evidence: [{ file: u.file, line: u.line, endLine: u.line, column: 1 }],
        });
    for (const file of files.filter((f) => f.status !== 'unchanged' && !f.formattingOnly)) {
        const dynamic = head.unknowns.filter((u) => u.file === file.path && u.kind === 'dynamic-boundary');
        if (dynamic.length)
            finding({
                kind: 'dynamic',
                severity: 'info',
                title: `Dynamic routing needs review: ${file.path.split('/').pop()}`,
                detail: `${dynamic.length} event/reactivity/message call site(s) in a changed file. These are explicitly not reconstructed as runtime flows.`,
                nodeIds: [`${file.previousPath ?? file.path}#file`],
                edgeIds: [],
                evidence: dynamic.map((u) => ({ file: u.file, line: u.line, endLine: u.line, column: 1 })),
            });
    }
    const omit = (a: Analysis) => {
        const { nodes: _, edges: __, files: ___, unknowns: ____, ...meta } = a;
        return meta;
    };
    const rank = { error: 0, warning: 1, info: 2 };
    findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.title.localeCompare(b.title));
    return {
        schemaVersion: 1,
        toolVersion: '0.2.1',
        policy: { rules: structuredClone(config.rules ?? []) },
        title: `${head.label} ← ${base.label}`,
        fingerprint: hash(
            JSON.stringify([
                Object.entries(baseSource.files)
                    .sort()
                    .map(([p, s]) => [p, hash(s)]),
                Object.entries(headSource.files)
                    .sort()
                    .map(([p, s]) => [p, hash(s)]),
                baseSource.inventory?.includes('pnpm-workspace.yaml') ?? false,
                headSource.inventory?.includes('pnpm-workspace.yaml') ?? false,
                config,
                renames,
            ]),
        ).slice(0, 24),
        base: omit(base),
        head: omit(head),
        nodes,
        edges,
        files,
        findings,
        unknowns: {
            base: base.unknowns,
            head: head.unknowns.map((gap) =>
                gap.workerEntry
                    ? { ...gap, workerEntry: { ...gap.workerEntry, owner: canonical(gap.workerEntry.owner) } }
                    : gap,
            ),
        },
        sources: { base: baseSource.files, head: headSource.files },
        summary: {
            changedFiles: files.filter((f) => f.status !== 'unchanged').length,
            formattingOnly: files.filter((f) => f.formattingOnly).length,
            changedSymbols: nodes.filter((n) => n.kind !== 'file' && n.status !== 'unchanged').length,
            addedEdges: edges.filter((e) => e.status === 'added').length,
            removedEdges: edges.filter((e) => e.status === 'removed').length,
            impactedUnchanged: nodes.filter((n) => n.kind !== 'file' && n.impact).length,
        },
        limitations: [
            'Static, observed relationships — not complete runtime control or data flow.',
            ...(base.unknowns.some((u) => u.kind === 'signature-unavailable') ||
            head.unknowns.some((u) => u.kind === 'signature-unavailable')
                ? [
                      'Some signatures could not be rendered by the native compiler. Declared source is retained; inferred contracts and signature comparisons at those sites are unavailable. See signature-unavailable observations.',
                  ]
                : []),
            ...(base.baseUrlCompatibility || head.baseUrlCompatibility
                ? [
                      'Captured baseUrl uses TypeScript 5.9 lookup compatibility through the pinned native compiler; this does not establish target compiler or runtime behavior.',
                  ]
                : []),
            'Virtual/interface dispatch resolves declared targets; callbacks, MobX reactions, worker message routing, reflection and WASM internals are not reconstructed.',
            'Impact traversal uses the union of base/head relationships, bounded to five hops; it is a review aid, not a proof of runtime effects.',
            'Export/signature changes are review prompts, not a TypeScript assignability or semantic-compatibility verdict.',
            'The analyzer includes tracked JS/TS independently of tsconfig include/exclude; compilerOptions are used for resolution. Project references are not built.',
            'External dependencies are not executed or installed. Unavailable declarations can weaken inferred signatures and call resolution.',
            'Only Git-detected file renames are canonicalized; symbol moves/renames are shown as removal plus addition.',
            'JSON/resource semantics, shader behavior, tests passing, visual acceptance, and feature completeness require separate validation.',
        ],
    };
}
