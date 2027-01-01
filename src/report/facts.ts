// @feature checked-change-reports

import { isSecretEnvFile } from '../core/env-file';
import type { ExecutionContext, ExecutionProcedure, MessageLink } from '../execution/model';
import { languageForPath, withTypeScriptScope } from 'arch-engine/engine';
import { SnapshotFileSystem, snapshotFromFiles } from 'arch-engine/snapshot';
import { discoverNestedTsconfigs, resolveSnapshotTsconfig } from '../core/engine-snapshot';
import { changedPlacements } from '../execution/queries';
import { asMeasuredList, type FlowSide, type ReviewViewsData } from '../review/model';
import { hunksBetween, sourceLines } from './hunks';
import type { ChangedFile, CodeRow, Hunk } from './model';

const DIFF_CONTEXT = 3;
const FACTS_LANGUAGE_SUPPORT = new Map([
    ['python', 'Python: call arrows are checked syntactically'],
    ['go', 'Go: symbol anchors are name-only; call arrows are not checked'],
    ['ruby', 'Ruby: symbol anchors are name-only; call arrows are not checked'],
    ['java', 'Java: symbol and call facts are not collected'],
    ['sql', 'SQL: symbol and call facts are not collected'],
]);

function factsLanguage(file: string): string | undefined {
    const language = languageForPath(file)?.id;
    return language && FACTS_LANGUAGE_SUPPORT.has(language) ? language : undefined;
}

function rootProjectFiles(sources: Readonly<Record<string, string>>, config: string): Set<string> | undefined {
    // Keep the config files and paths without parsing source bodies a second time.
    const captured = Object.fromEntries(
        Object.entries(sources).map(([file, text]) => [file, /\.[cm]?[jt]sx?$/i.test(file) ? '' : text]),
    );
    const files = new SnapshotFileSystem(snapshotFromFiles(captured));
    try {
        return withTypeScriptScope(
            files,
            { tsconfig: config },
            ({ query }) => new Set(query().configuredFiles.map((file) => file.toLowerCase())),
        );
    } catch {
        return undefined;
    }
}

function nestedProjectHint(f: ReportFacts): string | undefined {
    const files = f.data.review.sources.head;
    const paths = Object.keys(files);
    const nested = discoverNestedTsconfigs(paths);
    if (!nested.length) return undefined;
    const { tsconfig } = resolveSnapshotTsconfig({ files });
    const isTs = (file: string) => /\.[cm]?tsx?$/i.test(file);
    let relevant = nested;
    if (tsconfig) {
        const changed = [...f.byHead.keys()].filter((file) => isTs(file) && Object.hasOwn(files, file));
        const under = (config: string, file: string) => file.startsWith(config.slice(0, -'tsconfig.json'.length));
        if (!nested.some((config) => changed.some((file) => under(config, file)))) return undefined;
        const selected = rootProjectFiles(files, tsconfig);
        if (!selected) return undefined;
        const outside = changed.filter((file) => !selected.has(file.toLowerCase()));
        relevant = nested.filter((config) => outside.some((file) => under(config, file)));
        if (!relevant.length) return undefined;
    } else if (!paths.some(isTs)) return undefined;
    const shown = relevant.slice(0, 6).join(', ');
    const more = relevant.length > 6 ? `, … ${relevant.length - 6} more` : '';
    const reason = tsconfig
        ? `changed head TypeScript files are outside root ${tsconfig} project selection; relevant nested tsconfig(s)`
        : 'no root tsconfig.json at head; discovered nested tsconfig(s)';
    return `  ${reason}: ${shown}${more} (pass --project <path> or set "project" in --config)`;
}

// @topic report-claim-checking
/** `main` for a browser main thread, else the entry file's name without its script extension. */
export const contextAlias = (c: ExecutionContext) =>
    c.kind === 'browser-main'
        ? 'main'
        : c.entryFile
              .split('/')
              .pop()!
              .replace(/\.[cm]?[jt]sx?$/, '');

export interface Caller {
    from: string;
    file: string;
    line: number;
    via: string;
    contexts: string[];
}
// @topic report-claim-checking
export interface SideFacts {
    aliases: Set<string>;
    reach: Map<string, Set<string>>;
    reachableProcedures: Map<string, Set<string>>;
    procedures: ExecutionProcedure[];
    callers: Map<string, Caller[]>;
    messages: Array<
        MessageLink & {
            alias: string;
            from?: string;
            to?: string;
            send?: Loc;
            receive?: Loc;
            payload?: string;
            transfer?: string[];
        }
    >;
}
interface Loc {
    file: string;
    line: number;
}

// @topic report-claim-checking
/** What the checker and panels read from a review bundle, indexed once. */
export interface ReportFacts {
    data: ReviewViewsData;
    changed: ChangedFile[];
    byHead: Map<string, ChangedFile>;
    byBase: Map<string, ChangedFile>;
    side: Record<FlowSide, SideFacts>;
    lines(side: FlowSide, file: string): string[] | undefined;
}

function sideFacts(data: ReviewViewsData, side: FlowSide): SideFacts {
    const ex = data.execution?.[side];
    const alias = new Map((ex?.contexts ?? []).map((c) => [c.id, contextAlias(c)]));
    const fileOf = new Map((ex?.procedures ?? []).map((p) => [p.id, p.file]));
    const reach = new Map<string, Set<string>>();
    const reachableProcedures = new Map<string, Set<string>>();
    const callers = new Map<string, Caller[]>();
    for (const r of ex?.reachable ?? []) {
        const a = alias.get(r.contextId)!;
        const file = fileOf.get(r.procedureId) ?? r.procedureId.split('#')[0]!;
        if (!reach.has(a)) reach.set(a, new Set());
        reach.get(a)!.add(file);
        if (!reachableProcedures.has(a)) reachableProcedures.set(a, new Set());
        reachableProcedures.get(a)!.add(r.procedureId);
        if (!r.fromProcedure) continue;
        const list = callers.get(r.procedureId) ?? [];
        callers.set(r.procedureId, list);
        const hit = list.find(
            (c) => c.from === r.fromProcedure && c.file === r.location.file && c.line === r.location.line,
        );
        if (hit) {
            if (!hit.contexts.includes(a)) hit.contexts.push(a);
        } else
            list.push({
                from: r.fromProcedure,
                file: r.location.file,
                line: r.location.line,
                via: r.via,
                contexts: [a],
            });
    }
    const events = new Map((ex?.events ?? []).map((e) => [e.id, e]));
    const at = (id: string) => {
        const l = events.get(id)?.location;
        return l ? { file: l.file, line: l.line } : undefined;
    };
    return {
        aliases: new Set(alias.values()),
        reach,
        reachableProcedures,
        procedures: ex?.procedures ?? [],
        callers,
        messages: (ex?.messages ?? []).map((m, i) => {
            const sendEvent = events.get(m.sendId);
            return {
                ...m,
                alias: `m${i + 1}`,
                from: alias.get(m.sourceContext),
                to: alias.get(m.targetContext),
                send: sendEvent ? { file: sendEvent.location.file, line: sendEvent.location.line } : undefined,
                receive: at(m.receiveId),
                ...(sendEvent?.payload !== undefined ? { payload: sendEvent.payload } : {}),
                ...(sendEvent?.transfer !== undefined ? { transfer: sendEvent.transfer } : {}),
            };
        }),
    };
}

function sections(hunks: Hunk[], after: number): CodeRow[][] {
    const out: CodeRow[][] = [];
    let cur: CodeRow[] = [],
        nextNew = 1;
    const ctx = (fromNew: number, toNew: number) => {
        for (let n = fromNew; n <= toNew; n++) cur.push({ kind: 'ctx', side: 'head', line: n });
    };
    for (const h of hunks) {
        const firstNew = h.new[1] ? h.new[0] : h.new[0] + 1;
        const start = Math.max(1, firstNew - DIFF_CONTEXT);
        if (cur.length && start > nextNew + DIFF_CONTEXT) {
            ctx(nextNew, Math.min(after, nextNew + DIFF_CONTEXT - 1));
            out.push(cur);
            cur = [];
        }
        ctx(cur.length ? nextNew : start, firstNew - 1);
        for (const o of h.deleted) cur.push({ kind: 'del', side: 'base', line: o });
        for (const n of h.added) cur.push({ kind: 'add', side: 'head', line: n });
        nextNew = firstNew + h.new[1];
    }
    if (cur.length) {
        ctx(nextNew, Math.min(after, nextNew + DIFF_CONTEXT - 1));
        out.push(cur);
    }
    return out;
}

// @topic report-claim-checking
export function reportFacts(data: ReviewViewsData): ReportFacts {
    const src = data.review.sources;
    const cache = new Map<string, string[] | undefined>();
    const lines = (side: FlowSide, file: string) => {
        const key = `${side}\0${file}`;
        if (!cache.has(key)) cache.set(key, src[side][file] === undefined ? undefined : sourceLines(src[side][file]));
        return cache.get(key);
    };
    const changed: ChangedFile[] = data.artifacts.flatMap((a) => {
        if (a.status === 'unchanged' || a.status === 'unknown') return [];
        const basePath = a.previousPath ?? a.path;
        const before = a.status === 'added' ? '' : src.base[basePath];
        const after = a.status === 'removed' ? '' : src.head[a.path];
        const uncaptured = before === undefined || after === undefined;
        const binary =
            a.category === 'binary' || a.before?.availability === 'binary' || a.after?.availability === 'binary';
        const excluded = a.before?.availability === 'excluded' || a.after?.availability === 'excluded';
        const diff = uncaptured ? { hunks: [], coarse: false } : hunksBetween(before, after);
        // a coarse diff marks every line of both files; it is no evidence of which lines changed
        const { coarse } = diff;
        const hunks = coarse ? [] : diff.hunks;
        return [
            {
                file: a.path,
                ...(a.previousPath ? { previousPath: a.previousPath } : {}),
                status: a.status,
                hunks,
                stat: excluded
                    ? `changed, ${excludedReason(a.path)}`
                    : coarse
                      ? `changed, lines not computable (net ${netLines(before!, after!)} lines)`
                      : uncaptured
                        ? 'changed, lines not computable'
                        : `+${hunks.reduce((n, h) => n + h.added.length, 0)} −${hunks.reduce((n, h) => n + h.deleted.length, 0)}`,
                ...(uncaptured ? { uncaptured } : {}),
                ...(binary ? { binary } : {}),
                ...(excluded ? { excluded } : {}),
                ...(coarse ? { coarse } : {}),
                sections: sections(hunks, lines('head', a.path)?.length ?? 0),
            },
        ];
    });
    return {
        data,
        changed,
        byHead: new Map(changed.filter((f) => f.status !== 'removed').map((f) => [f.file, f])),
        byBase: new Map(changed.filter((f) => f.status !== 'added').map((f) => [f.previousPath ?? f.file, f])),
        side: { base: sideFacts(data, 'base'), head: sideFacts(data, 'head') },
        lines,
    };
}

const netLines = (before: string, after: string) => {
    const d = sourceLines(after).length - sourceLines(before).length;
    return d > 0 ? `+${d}` : d < 0 ? `−${-d}` : '±0';
};

const excludedReason = (file: string) =>
    isSecretEnvFile(file) ? 'contents of .env files are left out' : 'excluded by config';

// @topic line-diffing
/** Why a changed file has no line-level evidence, or undefined when its hunks are exact. */
export const lineLimit = (c: ChangedFile | undefined) =>
    c?.excluded
        ? `changed lines not computable for ${c.file} (${excludedReason(c.file)})`
        : c?.coarse
          ? `changed lines not computable for ${c.file} (change too large for the bounded diff)`
          : c?.uncaptured
            ? `changed lines not computable for ${c.file} (text not captured on one side)`
            : undefined;

// @topic line-diffing
/**
 * Changed line numbers of a file at one side; `all` when the file exists only on that side, and
 * `unknown` when the diff gives no line-level evidence.
 */
export function changedLines(f: ReportFacts, side: FlowSide, file: string): Set<number> | 'all' | 'unknown' {
    const c = side === 'head' ? f.byHead.get(file) : f.byBase.get(file);
    if (!c) return new Set();
    if ((side === 'head' && c.status === 'added') || (side === 'base' && c.status === 'removed')) return 'all';
    if (lineLimit(c)) return 'unknown';
    return new Set(c.hunks.flatMap((h) => (side === 'head' ? h.added : h.deleted)));
}

// @topic line-diffing
/** Head lines bordering a pure deletion: the removal sits between them. */
export const deletionPoints = (f: ReportFacts, file: string) =>
    new Set((f.byHead.get(file)?.hunks ?? []).filter((h) => h.new[1] === 0).flatMap((h) => [h.new[0], h.new[0] + 1]));

// @topic anchor-resolution
export function callableAt(f: ReportFacts, side: FlowSide, file: string, line: number, endLine: number) {
    const matches = f.side[side].procedures.filter(
        (p) => p.kind === 'callable' && p.file === file && p.location.line <= line && p.location.endLine >= endLine,
    );
    const smallest = Math.min(...matches.map((p) => p.location.endLine - p.location.line));
    const specific = matches.filter((p) => p.location.endLine - p.location.line === smallest);
    return specific.length === 1 ? specific[0] : undefined;
}

// @topic anchor-resolution
export function anchoredProcedure(
    f: ReportFacts,
    side: FlowSide,
    anchor: { file: string; line: number; endLine: number; symbol?: string; quote?: string },
) {
    const procedures = f.side[side].procedures.filter((p) => p.file === anchor.file);
    if (anchor.symbol) {
        const matches = procedures.filter((p) => p.symbolId === anchor.symbol || p.id === anchor.symbol);
        if (matches.length === 1)
            return ['module', 'initializer'].includes(matches[0]!.kind) ? undefined : matches[0]!.id;
        return undefined;
    }
    if (anchor.quote) {
        const source = f
            .lines(side, anchor.file)
            ?.slice(anchor.line - 1, anchor.endLine)
            .join('\n');
        const offset = source?.indexOf(anchor.quote) ?? -1;
        if (!source || offset < 0 || source.indexOf(anchor.quote, offset + 1) >= 0) return undefined;
        const locationAt = (position: number) => {
            const before = source.slice(0, position);
            const line = anchor.line + before.split('\n').length - 1;
            return { line, column: position - before.lastIndexOf('\n') };
        };
        const start = locationAt(offset);
        const end = locationAt(offset + anchor.quote.length);
        const matches = procedures.filter(
            ({ location: loc }) =>
                (loc.line < start.line || (loc.line === start.line && loc.column <= start.column)) &&
                (loc.endLine > end.line || (loc.endLine === end.line && (loc.endColumn ?? 0) >= end.column)),
        );
        if (!matches.length) return undefined;
        const span = (p: (typeof procedures)[number]): [number, number] => [
            p.location.endLine - p.location.line,
            (p.location.endColumn ?? Number.MAX_SAFE_INTEGER) - p.location.column,
        ];
        const compareSpan = (a: ReturnType<typeof span>, b: ReturnType<typeof span>) => a[0] - b[0] || a[1] - b[1];
        const smallest = matches.reduce((best, p) => (compareSpan(span(p), span(best)) < 0 ? p : best), matches[0]!);
        const specific = matches.filter((p) => compareSpan(span(p), span(smallest)) === 0);
        if (specific.length === 1)
            return ['module', 'initializer'].includes(specific[0]!.kind) ? undefined : specific[0]!.id;
        return undefined;
    }
    return callableAt(f, side, anchor.file, anchor.line, anchor.endLine)?.id;
}

// @topic points-to-execution
export const inContext = (f: ReportFacts, side: FlowSide, alias: string, file: string, procedureId?: string) =>
    procedureId
        ? (f.side[side].reachableProcedures.get(alias)?.has(procedureId) ?? false)
        : (f.side[side].reach.get(alias)?.has(file) ?? false);

const RANGES_SHOWN = 12;

/** `17-29, 41`: consecutive line numbers merged, capped so a large rewrite stays one line. */
function lineRanges(lines: number[]): string {
    const ranges: string[] = [];
    for (let i = 0; i < lines.length;) {
        let j = i;
        while (lines[j + 1] === lines[j]! + 1) j++;
        ranges.push(j > i ? `${lines[i]}-${lines[j]}` : `${lines[i]}`);
        i = j + 1;
    }
    const more = ranges.length - RANGES_SHOWN;
    return ranges.slice(0, RANGES_SHOWN).join(', ') + (more > 0 ? `, … ${more} more` : '');
}

const STATUS_LETTER = { added: 'A', modified: 'M', removed: 'D' } as const;
const NAMES_PER_FILE = 6;
const FILES_PER_GROUP = 12;
/** Gap codes after which the passed or constructed code is not entered at all. */
const UNENTERED = new Set([
    'callback-contract-unknown',
    'callback-unresolved',
    'worker-entry-unresolved',
    'worker-wrapper-unresolved',
]);

// @topic report-claim-checking
/**
 * Compact text an agent reads before writing a report: the binding header, contexts and the line
 * that creates each, messages `mN`, procedures whose context membership changed, changed files by
 * category, and analysis gaps.
 */
export function renderFactsText(f: ReportFacts, opts?: { project?: string }): string {
    const { data } = f;
    const review = data.review;
    const ex = data.execution;
    const at = (l: { file: string; line: number } | undefined) => (l ? `${l.file}:${l.line}` : 'unknown');
    const set = (xs: string[]) => `[${xs.join(',') || '-'}]`;
    const plus = f.changed.reduce((n, c) => n + c.hunks.reduce((m, h) => m + h.added.length, 0), 0);
    const minus = f.changed.reduce((n, c) => n + c.hunks.reduce((m, h) => m + h.deleted.length, 0), 0);
    // One revision on both sides (no --base): there is no change to count, so the header names the revision only.
    const single = review.base.revision !== undefined && review.base.revision === review.head.revision;
    const out = single
        ? [`revision: ${review.head.revision}`, `fingerprint: ${review.fingerprint}`]
        : [
              `baseRevision: ${review.base.revision || 'directory'}`,
              `headRevision: ${review.head.revision || 'directory'}`,
              `fingerprint: ${review.fingerprint}`,
              `${f.changed.length} files changed, +${plus} −${minus}`,
          ];
    for (const side of ['base', 'head'] as const) {
        const contexts = ex?.[side].contexts ?? [];
        out.push(
            `contexts at ${side}: ${
                contexts
                    .map((c) => `${contextAlias(c)} (${c.kind}, entry ${c.entryFile}, created at ${at(c.location)})`)
                    .join('; ') || 'none'
            }`,
        );
    }
    for (const side of ['base', 'head'] as const) {
        const ms = f.side[side].messages;
        out.push(`messages at ${side}: ${ms.length}`);
        for (const m of ms)
            out.push(`  ${m.alias} ${m.from} -> ${m.to} ${m.movement}  send ${at(m.send)}  receive ${at(m.receive)}`);
    }

    const placements = ex ? changedPlacements(ex) : [];
    const names = new Map(
        [...(ex?.base.procedures ?? []), ...(ex?.head.procedures ?? [])].map((p) => [p.symbolId ?? p.id, p]),
    );
    const groups = new Map<string, Map<string, string[]>>();
    for (const p of placements) {
        const proc = names.get(p.symbolId);
        const file = proc?.file ?? p.symbolId.split('#')[0]!;
        const side = (pick: 'before' | 'after') =>
            set(p.memberships.filter((m) => m[pick]).map((m) => contextAlias(m.context)));
        const key = `${side('before')} -> ${side('after')}`;
        const byFile = groups.get(key) ?? new Map<string, string[]>();
        groups.set(key, byFile);
        byFile.set(file, [...(byFile.get(file) ?? []), proc?.name ?? p.symbolId]);
    }
    out.push(`procedures whose context membership changed: ${placements.length} (contexts base -> head)`);
    for (const [key, byFile] of groups) {
        out.push(`  ${key}`);
        // Changed files first: they are the ones a report anchors.
        const files = [...byFile].sort(([a], [b]) => Number(!f.byHead.has(a)) - Number(!f.byHead.has(b)));
        for (const [file, ns] of files.slice(0, FILES_PER_GROUP)) {
            const more = ns.length > NAMES_PER_FILE ? `, … ${ns.length - NAMES_PER_FILE} more` : '';
            out.push(`    ${file}: ${ns.slice(0, NAMES_PER_FILE).join(', ')}${more}`);
        }
        if (files.length > FILES_PER_GROUP)
            out.push(
                `    … ${files.length - FILES_PER_GROUP} more files (the review report's execution lists them all)`,
            );
    }

    const category = new Map<string, string>(data.artifacts.map((a) => [a.path, a.category]));
    const languages = new Set<string>();
    for (const changed of f.changed) {
        if (changed.binary) continue;
        const language = factsLanguage(changed.file);
        if (language) {
            languages.add(language);
            category.set(changed.file, language);
        } else if (changed.file.endsWith('.rs')) category.set(changed.file, 'rust');
        const previous = changed.previousPath && factsLanguage(changed.previousPath);
        if (previous) languages.add(previous);
    }
    const reached = (side: FlowSide, file: string) =>
        [...f.side[side].reach].filter(([, files]) => files.has(file)).map(([a]) => a);
    out.push('changed files (status +added −deleted  contexts base -> head):');
    for (const cat of [...new Set(f.changed.map((c) => category.get(c.file)!))]) {
        const files = f.changed.filter((c) => category.get(c.file) === cat);
        out.push(`  ${cat} (${files.length})`);
        for (const c of files) {
            out.push(
                `    ${STATUS_LETTER[c.status]} ${c.file}${c.previousPath ? ` (from ${c.previousPath})` : ''} ${c.stat}  ${set(reached('base', c.previousPath ?? c.file))} -> ${set(reached('head', c.file))}`,
            );
            if (!lineLimit(c))
                for (const side of ['head', 'base'] as const) {
                    const lines = c.hunks.flatMap((h) => (side === 'head' ? h.added : h.deleted));
                    if (lines.length) out.push(`      ${side} lines ${lineRanges(lines)}`);
                }
        }
    }

    out.push('analysis gaps:');
    for (const language of languages) out.push(`  ${FACTS_LANGUAGE_SUPPORT.get(language)}`);
    if (!ex) out.push('  no execution analysis in this bundle: lanes and messages cannot be checked');
    for (const side of ['base', 'head'] as const) {
        if (!ex) break;
        if (!ex[side].contexts.length) {
            const codeFiles = data.artifacts.filter(
                (a) => a.category === 'code' && data.review.sources[side][a.path] !== undefined,
            );
            const message =
                codeFiles.length === 0
                    ? `  no TypeScript or JavaScript at ${side}: lanes are authored lanes; anchor them by file, lines and quote`
                    : codeFiles.every((a) => /\.(?:mjs|cjs)$/i.test(a.path))
                      ? `  only standalone .mjs/.cjs scripts at ${side} (no app TS/JS entry): lanes are authored lanes, or add execution.entries if a script is the entry`
                      : `  no entry point found at ${side}: add a trusted config with execution.entries naming the page or process entry`;
            out.push(message);
        }
        if (side === 'head' && !opts?.project) {
            const hint = nestedProjectHint(f);
            if (hint) out.push(hint);
        }
        const codes = new Map<string, number>();
        for (const g of ex[side].gaps) codes.set(g.code, (codes.get(g.code) ?? 0) + 1);
        out.push(
            `  ${side}: ${ex[side].gaps.length}${codes.size ? ` (${[...codes].map(([c, n]) => `${c} ${n}`).join(', ')})` : ''}`,
        );
        if (codes.has('callback-contract-unknown'))
            out.push(
                `    callback-contract-unknown: functions passed to unresolved APIs get no context; name such APIs in execution.callbacks of the trusted config`,
            );
        const changedFiles = side === 'head' ? f.byHead : f.byBase;
        const reached = new Set(ex[side].reachable.map((r) => r.procedureId));
        const unreached = new Map<string, string[]>();
        for (const p of ex[side].procedures)
            if (p.kind === 'callable' && changedFiles.has(p.file) && !reached.has(p.id))
                unreached.set(p.file, [...(unreached.get(p.file) ?? []), p.name]);
        if (unreached.size) {
            out.push(
                `    callables in changed files that no context reaches (their calls, and any worker they create, are not analysed):`,
            );
            for (const [file, ns] of [...unreached].slice(0, FILES_PER_GROUP)) {
                const more = ns.length > NAMES_PER_FILE ? `, … ${ns.length - NAMES_PER_FILE} more` : '';
                out.push(`      ${file}: ${ns.slice(0, NAMES_PER_FILE).join(', ')}${more}`);
            }
            if (unreached.size > FILES_PER_GROUP) out.push(`      … ${unreached.size - FILES_PER_GROUP} more files`);
        }
        const sites = [
            ...new Set(
                ex[side].gaps
                    .filter((g) => UNENTERED.has(g.code) && g.location && changedFiles.has(g.location.file))
                    .map((g) => `      ${at(g.location)} ${g.code}`),
            ),
        ];
        if (sites.length) {
            out.push(`    sites in changed files whose function gets no context:`);
            out.push(...sites);
        }
    }
    if (data.spans?.base || data.spans?.head) {
        for (const side of ['base', 'head'] as const) {
            const res = data.spans[side];
            if (!res) {
                out.push(`spans at ${side}: none`);
                continue;
            }
            const src = res.checks.inputs[0]?.path ?? res.facts?.sourcePath ?? 'unknown';
            if (!res.facts) {
                out.push(`spans at ${side}: unavailable (${src}; ${res.checks.revision.status})`);
                continue;
            }
            const threads = res.facts.threads
                .map((t) => `${String(t.pid)}:${String(t.tid)}${t.name ? ` "${t.name}"` : ''}`)
                .join(', ');
            out.push(
                `spans at ${side}: ${res.facts.spans.length} spans, ${res.facts.instants.length} instants from ${src} (${res.checks.revision.status}${res.facts.command ? `, command ${res.facts.command}` : ''}); threads: ${threads || 'none'}`,
            );
        }
    }
    if (data.testResults?.base || data.testResults?.head) {
        for (const side of ['base', 'head'] as const) {
            const list = asMeasuredList(data.testResults[side]);
            if (!list.length) {
                out.push(`testResults at ${side}: none`);
                continue;
            }
            for (const res of list) {
                const src = res.checks.inputs[0]?.path ?? 'unknown';
                if (!res.facts) {
                    out.push(`testResults at ${side}: unavailable (${src}; ${res.checks.revision.status})`);
                    continue;
                }
                const suiteNames = res.facts.suites.map((s) => s.file).join(', ');
                out.push(
                    `testResults at ${side}: ${res.facts.passedTests}/${res.facts.totalTests} passed (${res.facts.failedTests} failed, ${res.facts.skippedTests} skipped) across ${res.facts.suites.length} suites from ${src} (${res.checks.revision.status}); suites: ${suiteNames || 'none'}`,
                );
            }
        }
    }
    if (data.gates?.base || data.gates?.head) {
        for (const side of ['base', 'head'] as const) {
            const list = asMeasuredList(data.gates[side]);
            if (!list.length) {
                out.push(`gates at ${side}: none`);
                continue;
            }
            for (const res of list) {
                const src = res.checks.inputs[0]?.path ?? res.facts?.sourcePath ?? 'unknown';
                if (!res.facts) {
                    out.push(`gates at ${side}: unavailable (${src}; ${res.checks.revision.status})`);
                    continue;
                }
                const gateIds = res.facts.gates.map((g) => g.id).join(', ');
                out.push(
                    `gates at ${side}: ${res.facts.passedGates}/${res.facts.totalGates} passed (${res.facts.failedGates} failed) from ${src} (${res.checks.revision.status}); gates: ${gateIds || 'none'}`,
                );
            }
        }
    }
    if (data.gpuFrame?.base || data.gpuFrame?.head) {
        for (const side of ['base', 'head'] as const) {
            const list = asMeasuredList(data.gpuFrame[side]);
            if (!list.length) {
                out.push(`gpuFrame at ${side}: none`);
                continue;
            }
            for (const res of list) {
                const src = res.checks.inputs[0]?.path ?? res.facts?.sourcePath ?? 'unknown';
                if (!res.facts) {
                    out.push(`gpuFrame at ${side}: unavailable (${src}; ${res.checks.revision.status})`);
                    continue;
                }
                const passList = res.facts.passes
                    .map((p) => {
                        const ops = p.recordedOps !== undefined ? String(p.recordedOps) : 'unmeasured';
                        const enc = p.encodedPasses !== undefined ? String(p.encodedPasses) : 'unmeasured';
                        return `${p.id} (${ops}->${enc})`;
                    })
                    .join(', ');
                out.push(
                    `gpuFrame at ${side}: ${res.facts.passes.length} passes [${res.facts.backend}, scope=${res.facts.scope}] from ${src} (${res.checks.revision.status}); passes: ${passList || 'none'}`,
                );
            }
        }
    }
    if (data.rust) {
        for (const side of ['base', 'head'] as const) {
            const r = data.rust[side];
            if (!r) {
                out.push(`crates at ${side}: No Cargo workspace captured at ${review[side].revision || 'directory'}`);
                continue;
            }
            out.push(
                `crates at ${side}: ${r.crates.length} crates, ${r.edges.length} workspace edges, ${r.modules.length} modules, ${r.uses.length} local uses (${r.crates.map((c) => c.id).join(', ') || 'none'})`,
            );
            for (const l of r.limits) {
                out.push(`  limit ${l.kind} ${l.file}${l.line ? `:${l.line}` : ''}: ${l.detail}`);
            }
        }
        out.push(`crate edge changes: ${data.rust.changes.length}`);
        for (const c of data.rust.changes) {
            const b = c.base ? `${c.base.anchor.file}:${c.base.anchor.line}@base` : '';
            const h = c.head ? `${c.head.anchor.file}:${c.head.anchor.line}@head` : '';
            out.push(`  ${c.change} ${c.key} ${[b, h].filter(Boolean).join(' ')}`);
        }
        out.push(`module changes: ${data.rust.moduleChanges.length}`);
        for (const m of data.rust.moduleChanges) {
            const mod = (m.head ?? m.base)!;
            const b = m.base ? `${m.base.anchor.file}:${m.base.anchor.line}@base` : '';
            const h = m.head ? `${m.head.anchor.file}:${m.head.anchor.line}@head` : '';
            out.push(`  ${m.change} ${m.id} [${mod.kind}] ${[b, h].filter(Boolean).join(' ')}`);
        }
        out.push(`use edge changes: ${data.rust.useChanges.length}`);
        for (const u of data.rust.useChanges) {
            const ue = (u.head ?? u.base)!;
            const b = u.base ? `${u.base.anchor.file}:${u.base.anchor.line}@base` : '';
            const h = u.head ? `${u.head.anchor.file}:${u.head.anchor.line}@head` : '';
            out.push(`  ${u.change} ${ue.from} -> ${ue.to} (${ue.path}) ${[b, h].filter(Boolean).join(' ')}`);
        }
    }
    return out.join('\n') + '\n';
}
