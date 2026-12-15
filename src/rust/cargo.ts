import { posix } from 'node:path';
import { Minimatch } from 'minimatch';
import { getStaticTOMLValue, parseTOML, type AST } from 'toml-eslint-parser';
import { buildCrateModules, diffModulesAndUses, type CrateModuleInput } from './modules';
import {
    rustEdgeKey,
    type DependencyKind,
    type OtherRustWorkspace,
    type RustCrate,
    type RustEdge,
    type RustEdgeChange,
    type RustGraphData,
    type RustGraphSide,
    type RustLimit,
} from './model';

/** The captured text of one revision; this module reads nothing else. */
export interface CapturedRevision {
    revision?: string;
    files: Record<string, string>;
    /** Every tracked path, captured or not; without it only the captured texts are known. */
    inventory?: string[];
}

type Table = Record<string, unknown>;
interface Manifest {
    file: string;
    doc: Table;
    lineOf: (path: string[]) => number | undefined;
}

const KINDS: Record<string, DependencyKind> = {
    dependencies: 'normal',
    'dev-dependencies': 'dev',
    dev_dependencies: 'dev',
    'build-dependencies': 'build',
    build_dependencies: 'build',
};
/** Workspace-root tables that can redirect a dependency elsewhere; their effect is not modelled. */
const REDIRECTS = ['patch', 'replace'];

const isTable = (v: unknown): v is Table => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const dirOf = (file: string) => posix.dirname(file).replace(/^\.$/, '');
const join = (dir: string, rel: string) => {
    const p = posix.normalize(dir ? `${dir}/${rel}` : rel).replace(/\/$/, '');
    return p === '.' ? '' : p;
};

/** First line of every key path, whether written as a table header, a dotted key or inside an inline table. */
function keyLines(ast: AST.TOMLProgram): Manifest['lineOf'] {
    const lines = new Map<string, number>();
    const note = (path: Array<string | number>, line: number) => {
        for (let i = 1; i <= path.length; i++) {
            const k = JSON.stringify(path.slice(0, i).map(String));
            if (!lines.has(k) || lines.get(k)! > line) lines.set(k, line);
        }
    };
    const name = (k: AST.TOMLKey['keys'][number]) => (k.type === 'TOMLBare' ? k.name : k.value);
    const walk = (prefix: Array<string | number>, kv: AST.TOMLKeyValue) => {
        const path = [...prefix, ...kv.key.keys.map(name)];
        note(path, kv.loc.start.line);
        if (kv.value.type === 'TOMLInlineTable') for (const inner of kv.value.body) walk(path, inner);
    };
    for (const node of ast.body[0]!.body) {
        if (node.type === 'TOMLKeyValue') walk([], node);
        else {
            note(node.resolvedKey, node.loc.start.line);
            for (const kv of node.body) walk(node.resolvedKey, kv);
        }
    }
    return (path) => lines.get(JSON.stringify(path));
}

function parseManifest(file: string, text: string, limits: RustLimit[]): Manifest | undefined {
    try {
        const ast = parseTOML(text);
        return { file, doc: getStaticTOMLValue(ast) as Table, lineOf: keyLines(ast) };
    } catch (error) {
        const line = (error as { lineNumber?: number }).lineNumber;
        limits.push({
            kind: 'manifest-unparsed',
            file,
            ...(line ? { line } : {}),
            detail: error instanceof Error ? error.message : String(error),
        });
        return undefined;
    }
}

interface BuiltWorkspace {
    root: Manifest;
    patterns: string[];
    crates: RustCrate[];
    edges: RustEdge[];
    moduleInputs: CrateModuleInput[];
    memberByDir: Map<string, RustCrate>;
    externalPathDirs: string[];
}

/** Crates, dependencies, modules and `use` edges for the primary Cargo workspace in one revision; undefined when there is none. */
export async function buildRustSide(rev: CapturedRevision): Promise<RustGraphSide | undefined> {
    const limits: RustLimit[] = [];
    const manifests = (rev.inventory ?? Object.keys(rev.files)).filter(
        (p) => p === 'Cargo.toml' || p.endsWith('/Cargo.toml'),
    );
    const parsed = new Map<string, Manifest>();
    for (const file of manifests) {
        const text = rev.files[file];
        const m = text === undefined ? undefined : parseManifest(file, text, limits);
        if (m) parsed.set(file, m);
    }
    const roots = [...parsed.values()].filter((m) => isTable(m.doc.workspace));
    if (!roots.length) {
        for (const file of manifests) {
            if (rev.files[file] === undefined)
                limits.push({ kind: 'manifest-uncaptured', file, detail: 'manifest text not captured' });
        }
        return limits.length
            ? {
                  revision: rev.revision ?? 'directory',
                  workspaces: [],
                  crates: [],
                  edges: [],
                  modules: [],
                  uses: [],
                  limits,
              }
            : undefined;
    }

    const workspaceDirs = new Set(roots.map((r) => dirOf(r.file)));
    const workspaces: RustGraphSide['workspaces'] = [];
    const built: BuiltWorkspace[] = [];

    for (const root of roots) {
        const ws = root.doc.workspace as Table;
        const dir = dirOf(root.file);
        const patterns = (Array.isArray(ws.members) ? ws.members : []).map(String);
        const excluded = (Array.isArray(ws.exclude) ? ws.exclude : []).map((p) => {
            const pattern = join(dir, String(p));
            return { pattern, glob: new Minimatch(pattern, { platform: 'linux' }) };
        });
        const isExcluded = (fileDir: string) =>
            excluded.some(
                ({ pattern, glob }) =>
                    glob.match(fileDir) ||
                    (pattern !== '' && (fileDir === pattern || fileDir.startsWith(`${pattern}/`))),
            );
        workspaces.push({ manifest: root.file, members: patterns });
        for (const r of REDIRECTS)
            if (root.doc[r] !== undefined)
                limits.push({
                    kind: 'unsupported-key',
                    file: root.file,
                    ...lineField(root, [r]),
                    detail: `[${r}] can redirect dependencies; its effect is not applied`,
                });

        const memberManifests: Manifest[] = [];
        const seenMember = new Set<string>();
        const addMember = (m: Manifest) => {
            if (!seenMember.has(m.file)) {
                seenMember.add(m.file);
                memberManifests.push(m);
            }
        };
        const rootHasPackage = isTable(root.doc.package);
        if (rootHasPackage) addMember(root);
        for (const pattern of patterns) {
            const glob = new Minimatch(join(dir, pattern), { platform: 'linux' });
            const hits = manifests.filter((f) => {
                if (f === root.file && !rootHasPackage) return false;
                // A Cargo.toml with its own [workspace] belongs to that workspace, never an enclosing one.
                if (f !== root.file && workspaceDirs.has(dirOf(f))) return false;
                const d = dirOf(f);
                return glob.match(d) && !isExcluded(d);
            });
            if (!hits.length)
                limits.push({
                    kind: 'member-missing',
                    file: root.file,
                    ...lineField(root, ['workspace', 'members']),
                    detail: `member "${pattern}" matches no captured Cargo.toml`,
                });
            for (const f of hits) {
                const m = parsed.get(f);
                if (m) addMember(m);
                else if (rev.files[f] === undefined)
                    limits.push({ kind: 'manifest-uncaptured', file: f, detail: 'member manifest text not captured' });
            }
        }

        const crates: RustCrate[] = [];
        const memberByDir = new Map<string, RustCrate>();
        const crateManifests: Array<{ m: Manifest; crate: RustCrate }> = [];
        for (const m of memberManifests) {
            const name = (m.doc.package as Table | undefined)?.name;
            if (typeof name === 'string') {
                const crate: RustCrate = {
                    id: name,
                    manifest: m.file,
                    line: m.lineOf(['package', 'name']) ?? 1,
                    external: 0,
                };
                crates.push(crate);
                memberByDir.set(dirOf(m.file), crate);
                crateManifests.push({ m, crate });
            } else {
                limits.push({ kind: 'member-missing', file: m.file, detail: 'member manifest has no [package] name' });
            }
        }

        const edges: RustEdge[] = [];
        const externalPathDirs: string[] = [];
        const moduleInputs: CrateModuleInput[] = [];
        for (const { m, crate } of crateManifests) {
            const depIdents = new Map<string, string | null>();
            edges.push(...crateEdges(m, root, crate, memberByDir, externalPathDirs, depIdents, limits));
            moduleInputs.push({ id: crate.id, dir: dirOf(m.file), doc: m.doc, depIdents });
        }
        built.push({ root, patterns, crates, edges, moduleInputs, memberByDir, externalPathDirs });
    }

    const sorted = [...built].sort(
        (a, b) =>
            b.crates.length - a.crates.length ||
            a.root.file.split('/').length - b.root.file.split('/').length ||
            a.root.file.localeCompare(b.root.file),
    );
    const primary = sorted[0]!;
    const otherWorkspaces: OtherRustWorkspace[] = sorted.slice(1).map((w) => ({
        manifest: w.root.file,
        crates: w.crates.map((c) => c.id),
        pathDepsIn: w.externalPathDirs.filter((d) => primary.memberByDir.has(d)).length,
    }));
    const { modules, uses } = await buildCrateModules(primary.moduleInputs, rev.files, rev.inventory, limits);

    return {
        revision: rev.revision ?? 'directory',
        workspaces,
        ...(otherWorkspaces.length ? { otherWorkspaces } : {}),
        crates: primary.crates,
        edges: primary.edges,
        modules,
        uses,
        limits,
    };
}

function lineField(m: Manifest, path: string[]): { line?: number } {
    const line = m.lineOf(path);
    return line ? { line } : {};
}

function crateEdges(
    m: Manifest,
    root: Manifest,
    crate: RustCrate,
    memberByDir: Map<string, RustCrate>,
    externalPathDirs: string[],
    depIdents: Map<string, string | null>,
    limits: RustLimit[],
) {
    const rawInherited = (root.doc.workspace as Table).dependencies;
    const inherited = isTable(rawInherited) ? rawInherited : {};
    const features = (isTable(m.doc.features) ? m.doc.features : {}) as Record<string, unknown>;
    const tables: Array<{ path: string[]; kind: DependencyKind; platform?: string; deps: Table }> = [];
    for (const [t, kind] of Object.entries(KINDS))
        if (isTable(m.doc[t])) tables.push({ path: [t], kind, deps: m.doc[t] });
    for (const [platform, tt] of Object.entries(isTable(m.doc.target) ? m.doc.target : {}))
        for (const [t, kind] of Object.entries(KINDS))
            if (isTable(tt) && isTable(tt[t]))
                tables.push({ path: ['target', platform, t], kind, platform, deps: tt[t] });

    const memberDir = dirOf(m.file);
    const rootDir = dirOf(root.file);
    const edges: RustEdge[] = [];
    for (const t of tables)
        for (const [key, raw] of Object.entries(t.deps)) {
            const spec: Table = isTable(raw) ? raw : {};
            const line = m.lineOf([...t.path, key]) ?? 1;
            let source: Table = spec;
            if (spec.workspace === true) {
                const ws = inherited[key];
                if (ws === undefined) {
                    limits.push({
                        kind: 'unsupported-key',
                        file: m.file,
                        line,
                        detail: `${key} inherits from [workspace.dependencies] in ${root.file}, which has no such entry`,
                    });
                    continue;
                }
                source = isTable(ws) ? ws : {};
            }
            const ident = key.replace(/-/g, '_');
            const rawPath =
                typeof spec.path === 'string'
                    ? { path: spec.path, baseDir: memberDir }
                    : spec.workspace === true && typeof source.path === 'string'
                      ? { path: source.path, baseDir: rootDir }
                      : undefined;
            if (!rawPath) {
                depIdents.set(ident, null);
                crate.external++;
                continue;
            }
            const targetDir = join(rawPath.baseDir, rawPath.path);
            const targetCrate = memberByDir.get(targetDir);
            if (!targetCrate) {
                depIdents.set(ident, null);
                crate.external++;
                externalPathDirs.push(targetDir);
                continue;
            }
            const pkg = String(spec.package ?? source.package ?? key);
            if (targetCrate.id !== pkg) {
                limits.push({
                    kind: 'unsupported-key',
                    file: m.file,
                    line,
                    detail: `${key} path "${rawPath.path}" resolves to crate "${targetCrate.id}", not "${pkg}"`,
                });
                continue;
            }
            depIdents.set(ident, targetCrate.id);
            const optional = spec.optional === true;
            const enabling = Object.entries(features)
                .filter(
                    ([, v]) =>
                        Array.isArray(v) &&
                        v.some((x) => x === key || x === `dep:${key}` || String(x).startsWith(`${key}/`)),
                )
                .map(([f]) => f);
            edges.push({
                from: crate.id,
                to: targetCrate.id,
                kind: 'crate-dependency',
                dependencyKind: t.kind,
                ...(t.platform ? { platform: t.platform } : {}),
                ...(optional ? { optional: { features: enabling } } : {}),
                anchor: { file: m.file, line },
            });
        }
    return edges;
}

const sameOptional = (a: RustEdge, b: RustEdge) =>
    JSON.stringify(a.optional ? [...a.optional.features].sort() : null) ===
    JSON.stringify(b.optional ? [...b.optional.features].sort() : null);

/** Both sides and the crate, module and `use` changes between them; an edge whose optional/feature condition changes is `modified`. */
export async function buildRustGraph(
    base: CapturedRevision,
    head: CapturedRevision,
): Promise<RustGraphData | undefined> {
    const [b, h] = await Promise.all([buildRustSide(base), buildRustSide(head)]);
    if (!b && !h) return undefined;
    const before = new Map((b?.edges ?? []).map((e) => [rustEdgeKey(e), e]));
    const after = new Map((h?.edges ?? []).map((e) => [rustEdgeKey(e), e]));
    const changes: RustEdgeChange[] = [];
    for (const [key, e] of after) {
        const old = before.get(key);
        if (!old) changes.push({ change: 'added', key, head: e });
        else if (!sameOptional(old, e)) changes.push({ change: 'modified', key, base: old, head: e });
    }
    for (const [key, e] of before) if (!after.has(key)) changes.push({ change: 'removed', key, base: e });
    const { moduleChanges, useChanges } = diffModulesAndUses(
        b?.modules ?? [],
        h?.modules ?? [],
        b?.uses ?? [],
        h?.uses ?? [],
    );
    return { ...(b ? { base: b } : {}), ...(h ? { head: h } : {}), changes, moduleChanges, useChanges };
}
