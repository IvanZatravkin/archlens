// @feature local-source-review

import { analyze } from '../core/analyze';
import { compare } from '../core/diff';
import type { Analysis, Config } from '../core/model';
import { git, renamedPaths, resolveRevision } from '../core/snapshots';
import type { RepositorySnapshot } from '../review/model';
import { readReviewGit } from '../review/snapshot';
import type { ActivityFile, ChangeEvent, HistoryData, HistoricalEndpoint, StructuralEvent } from '../workspace/model';
import {
    buildConnectorResult,
    byteSizeOfRaw,
    compareRevisions,
    DEFAULT_MAX_INPUT_BYTES,
    enforceRevisionMatch,
    makeFailedConnectorResult,
    notAvailableContentCheck,
    type CaptureContext,
} from './checks';
import type { ConnectorChecks, ConnectorResult } from './model';

// @topic git-history-parsing
export interface HistoryOptions {
    limit?: number;
    broadThreshold?: number;
    structural?: boolean;
    /** Tool-owned full-snapshot analysis cache. Never loads target modules. */
    analyze?: (snapshot: RepositorySnapshot) => Analysis;
    progress?: (done: number, total: number, revision: string) => void;
}

// @topic git-history-parsing
export function parseNameStatus(text: string): Array<Pick<ActivityFile, 'path' | 'previousPath' | 'status'>> {
    const parts = text.split('\0');
    const out: Array<Pick<ActivityFile, 'path' | 'previousPath' | 'status'>> = [];
    for (let i = 0; i < parts.length - 1;) {
        const status = parts[i++]!,
            from = parts[i++];
        if (from === undefined) throw new Error('Truncated name-status record');
        if (status[0] === 'R' || status[0] === 'C') {
            const to = parts[i++];
            if (to === undefined) throw new Error('Truncated rename record');
            out.push({
                path: to,
                previousPath: status[0] === 'R' ? from : undefined,
                status: status[0] === 'R' ? 'renamed' : 'added',
            });
        } else out.push({ path: from, status: status === 'A' ? 'added' : status === 'D' ? 'removed' : 'modified' });
    }
    return out;
}

// @topic git-history-parsing
export function parseNumstat(text: string): Map<string, { added: number | null; removed: number | null }> {
    const tokens = text.split('\0'),
        out = new Map<string, { added: number | null; removed: number | null }>();
    for (let i = 0; i < tokens.length - 1;) {
        const item = tokens[i++]!,
            first = item.indexOf('\t'),
            second = item.indexOf('\t', first + 1);
        if (first < 0 || second < 0) throw new Error('Invalid Git numstat record');
        const a = item.slice(0, first),
            b = item.slice(first + 1, second);
        let path = item.slice(second + 1);
        if (!path) {
            i++;
            path = tokens[i++]!;
            if (path === undefined) throw new Error('Truncated numstat rename');
        }
        const count = (v: string) => {
            if (v === '-') return null;
            if (!/^\d+$/.test(v)) throw new Error('Invalid numstat count');
            return Number(v);
        };
        out.set(path, { added: count(a), removed: count(b) });
    }
    return out;
}

// @topic git-history-parsing
export function parseCommitMetadata(meta: string): [string, string] {
    const [date = '', subject = ''] = meta.split('\0');
    return [date.endsWith('Z') ? `${date.slice(0, -1)}+00:00` : date, subject];
}

// @topic [git-revision-capture, git-history-parsing]
export function readHistory(
    repo: string,
    baseRef: string,
    headRef: string,
    config: Config = {},
    options: HistoryOptions = {},
): HistoryData {
    const base = resolveRevision(repo, baseRef),
        head = resolveRevision(repo, headRef);
    const rows = git(repo, ['rev-list', '--first-parent', '--reverse', '--parents', `${base}..${head}`, '--'])
        .toString()
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((s) => s.split(' '));
    const limit = options.limit ?? 200,
        broadThreshold = options.broadThreshold ?? 80;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw new Error('history limit must be 1..10000');
    if (!Number.isInteger(broadThreshold) || broadThreshold < 1) throw new Error('broad threshold must be positive');
    if (rows.length > limit)
        throw new Error(
            `History has ${rows.length} first-parent commits, exceeding --history-limit ${limit}. Choose a smaller interval or explicitly raise the limit; history was not silently sampled.`,
        );
    let parent = base;
    for (const row of rows) {
        if (row[1] !== parent)
            throw new Error(
                'History base is not on the selected head first-parent chain. Choose a first-parent ancestor (or analyze endpoints without --history).',
            );
        parent = row[0]!;
    }
    if (parent !== head) throw new Error('No complete first-parent path from base to head');
    const events: ChangeEvent[] = [];
    let previousSnapshot: RepositorySnapshot | undefined, previousAnalysis: Analysis | undefined;
    const analyzeSnapshot = options.analyze ?? ((s: RepositorySnapshot) => analyze(s, config));
    if (options.structural && rows.length) {
        previousSnapshot = readReviewGit(repo, base, config);
        previousAnalysis = analyzeSnapshot(previousSnapshot);
    }
    for (let order = 0; order < rows.length; order++) {
        const [id, firstParent] = rows[order]! as [string, string];
        const [committedAt, subject] = parseCommitMetadata(
            git(repo, ['show', '-s', '--no-show-signature', '--format=%cI%x00%s%x00', id, '--']).toString(),
        );
        const args = ['diff', '--no-ext-diff', '--no-textconv', '-M', firstParent, id];
        const names = parseNameStatus(git(repo, [...args, '--name-status', '-z', '--']).toString());
        const nums = parseNumstat(git(repo, [...args, '--numstat', '-z', '--']).toString());
        const files: ActivityFile[] = names.map((n) => ({
            ...n,
            ...(nums.get(n.path) ?? { added: null, removed: null }),
        }));
        const event: ChangeEvent = {
            id,
            parent: firstParent,
            order,
            subject,
            committedAt,
            files,
            broad: files.length >= broadThreshold,
        };
        if (options.structural) {
            const nextSnapshot = readReviewGit(repo, id, config),
                nextAnalysis = analyzeSnapshot(nextSnapshot);
            const delta = compare(
                previousAnalysis!,
                nextAnalysis,
                previousSnapshot!,
                nextSnapshot,
                config,
                renamedPaths(repo, firstParent, id),
            );
            const nodes = new Map(delta.nodes.map((n) => [n.id, n]));
            const endpoint = (key: string): HistoricalEndpoint => {
                const n = nodes.get(key);
                return { id: key, file: n?.file ?? '', name: n?.qualifiedName ?? key, kind: n?.kind ?? 'unknown' };
            };
            event.structural = delta.edges
                .filter((e) => !e.before || !e.after || e.changes?.usage || e.changes?.route || e.changes?.contract)
                .map((e): StructuralEvent => ({
                    key: JSON.stringify([e.source, e.target, e.kind]),
                    kind: e.kind,
                    source: endpoint(e.source),
                    target: endpoint(e.target),
                    change: !e.before ? 'added' : !e.after ? 'removed' : 'modified',
                    beforeSites: e.before?.evidence.length ?? 0,
                    afterSites: e.after?.evidence.length ?? 0,
                    evidence: { before: e.before?.evidence, after: e.after?.evidence },
                }));
            previousSnapshot = nextSnapshot;
            previousAnalysis = nextAnalysis;
        }
        events.push(event);
        options.progress?.(order + 1, rows.length, id);
    }
    return {
        schemaVersion: 1,
        base,
        head,
        policy: 'first-parent',
        unit: 'commit',
        events,
        complete: true,
        structuralComplete: !!options.structural,
        broadThreshold,
        limitations: [
            'First-parent integration commits, not inferred PRs or independent feature changes.',
            'Broad commits are tagged by changed-path count, not claimed to be mechanical.',
            'File activity follows recorded paths and explicit renames; arbitrary semantic moves and path reuse are not inferred.',
            options.structural
                ? 'Structural events are bounded static comparisons at every selected commit; unresolved relationships remain unknown.'
                : 'File activity only. Intermediate dependency changes were not analyzed.',
        ],
    };
}

// @topic git-history-parsing
export interface GitHistoryRawInput {
    raw: string | Buffer;
    sourcePath?: string;
    revision?: string;
}

// @topic git-history-parsing
export function checkHistoryData(
    history: HistoryData,
    context?: CaptureContext,
    sourcePath?: string,
    bytes?: number,
    declaredRevision?: string,
): ConnectorResult<HistoryData> {
    const checks: ConnectorChecks = {
        revision: compareRevisions({
            expectedRevision: context?.headRevision,
            declaredRevision,
            embeddedRevision: history.head,
            expectedSide: context?.revisionSide,
        }),
        content: notAvailableContentCheck(),
        presence: 'present',
        schema: 'accepted',
        inputs: [
            {
                kind: 'git-history',
                ...(sourcePath ? { path: sourcePath } : {}),
                presence: 'present',
                schema: 'accepted',
                ...(bytes !== undefined ? { bytes } : {}),
            },
        ],
        missingInputs: [],
    };
    return buildConnectorResult('git-history', history, checks);
}

// @topic git-history-parsing
export function parseGitHistory(
    input: GitHistoryRawInput | string | Buffer,
    context?: CaptureContext,
): ConnectorResult<HistoryData> {
    const normalized: GitHistoryRawInput = typeof input === 'string' || Buffer.isBuffer(input) ? { raw: input } : input;
    const bytes = byteSizeOfRaw(normalized.raw);
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;
    if (bytes > cap) {
        return makeFailedConnectorResult({
            connectorId: 'git-history',
            kind: 'git-history',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'too-large',
            reason: 'too-large',
            impact: 'History and co-change views omit commit activity.',
            detail: `History file (${bytes} bytes) exceeds ${cap} byte cap.`,
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    let parsed: unknown;
    try {
        const text = typeof normalized.raw === 'string' ? normalized.raw : normalized.raw.toString('utf8');
        parsed = JSON.parse(text);
    } catch (error) {
        return makeFailedConnectorResult({
            connectorId: 'git-history',
            kind: 'git-history',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'History and co-change views omit commit activity.',
            detail: error instanceof Error ? error.message : String(error),
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    const obj = parsed as Record<string, unknown> | null;
    if (!obj || typeof obj !== 'object' || obj.schemaVersion !== 1 || !Array.isArray(obj.events)) {
        return makeFailedConnectorResult({
            connectorId: 'git-history',
            kind: 'git-history',
            path: normalized.sourcePath,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'History and co-change views omit commit activity.',
            detail: 'Git history JSON must have schemaVersion 1 and an events array.',
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    return checkHistoryData(obj as unknown as HistoryData, context, normalized.sourcePath, bytes, normalized.revision);
}

// @topic [git-revision-capture, git-history-parsing]
/** Reads first-parent Git history without checkout or hooks and returns a ConnectorResult with standard checks. */
export function readGitHistoryConnector(
    repo: string,
    baseRef: string,
    headRef: string,
    config: Config = {},
    options: HistoryOptions = {},
    context?: CaptureContext,
): ConnectorResult<HistoryData> {
    const history = readHistory(repo, baseRef, headRef, config, options);
    const result = checkHistoryData(history, {
        ...context,
        headRevision: context?.headRevision ?? history.head,
    });
    enforceRevisionMatch('git-history', result.checks.revision, context?.allowRevisionMismatch);
    return result;
}

export const gitHistoryConnector = {
    id: 'git-history',
    version: 1 as const,
    kinds: ['git-history'] as const,
    parse: parseGitHistory,
};
