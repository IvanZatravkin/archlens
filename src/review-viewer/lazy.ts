// @feature workspace-review-viewer

/** Same-origin, read-only hydration. Standalone reports never call fetch. */
import type { ReviewViewsData } from '../review/model';
import { callable } from '../review/queries';
import { reviewComposer, type StoredRecord } from '../review/tree';
import type { DecisionData } from '../decision/model';
import type { InspectionTarget } from './inspection';
const pending = new WeakMap<ReviewViewsData, Map<string, Promise<void>>>();
const flows = new WeakMap<ReviewViewsData, Set<string>>();
let opened: ReviewViewsData | undefined;
async function request(data: ReviewViewsData, route: string, args: Record<string, string>): Promise<Response> {
    if (!data.workspace?.lazy || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname))
        throw new Error('Source hydration is available only from the local review server.');
    const model = JSON.parse(document.getElementById('report-identity')!.textContent!) as { model: string };
    const query = new URLSearchParams({ ...args, fingerprint: data.review.fingerprint });
    const response = await fetch(`/api/${route}?${query}`, {
        headers: { 'X-ArchLens-Review-Digest': model.model },
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
    });
    if (!response.ok)
        throw new Error(
            response.status === 409
                ? 'The local review changed; reload this page.'
                : `Local evidence request failed (${response.status}).`,
        );
    return response;
}
async function get(data: ReviewViewsData, route: string, args: Record<string, string>): Promise<unknown> {
    return (await request(data, route, args)).json();
}
/** A served page embeds only repository-level data; every other record arrives from the local server, one per line. */
async function compose(page: ReviewViewsData): Promise<ReviewViewsData> {
    const reader = (await request(page, 'records', {})).body?.pipeThrough(new TextDecoderStream()).getReader();
    if (!reader) throw new Error('Invalid local review response.');
    const composer = reviewComposer(page);
    let rest = '';
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        const lines = (rest + chunk.value).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) composer.add(JSON.parse(line) as StoredRecord);
    }
    if (rest) composer.add(JSON.parse(rest) as StoredRecord);
    return composer.finish();
}
// @topic review-tree-partitioning
/** Read the page's review, composing a served one from its records, before the viewer starts. */
export async function openReview(): Promise<void> {
    opened = undefined;
    const page = JSON.parse(document.getElementById('review-data')!.textContent!) as ReviewViewsData;
    if (!page.workspace?.lazy) {
        opened = page;
        return;
    }
    document.getElementById('workspace')!.textContent = 'Loading local review…';
    opened = await compose(page).catch((error: unknown) => {
        const reason = (error instanceof Error ? error.message : String(error)).replace(/\.$/, '');
        throw new Error(
            `The local review could not be read (${reason}). Check that archlens-serve is still running, then reload this page.`,
            { cause: error },
        );
    });
}
// @topic review-tree-partitioning
export function openedReview(): ReviewViewsData {
    if (!opened) throw new Error('The review viewer started before its review was read.');
    return opened;
}
function once(data: ReviewViewsData, key: string, run: () => Promise<void>): Promise<void> {
    if (!pending.has(data)) pending.set(data, new Map());
    const map = pending.get(data)!;
    const current = map.get(key);
    if (current) return current;
    const task = run().finally(() => map.delete(key));
    map.set(key, task);
    return task;
}
// @topic review-tree-partitioning
export async function ensureSource(data: ReviewViewsData, side: 'base' | 'head', file: string): Promise<void> {
    if (!data.workspace?.lazy || Object.hasOwn(data.review.sources[side], file)) return;
    await once(data, `${side}:${file}`, async () => {
        const result = (await get(data, 'source', { side, file })) as { text?: unknown };
        if (typeof result.text !== 'string') throw new Error('Invalid local source response.');
        Object.defineProperty(data.review.sources[side], file, {
            value: result.text,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    });
}
// @topic review-tree-partitioning
export async function ensureFlow(data: ReviewViewsData, id: string): Promise<void> {
    if (!data.workspace?.lazy) return;
    if (!flows.has(data)) flows.set(data, new Set());
    if (flows.get(data)!.has(id)) return;
    await once(data, 'flow:' + id, async () => {
        const result = (await get(data, 'flow', { id })) as DecisionData;
        if (
            result?.schemaVersion !== 1 ||
            !result.base?.functions ||
            !result.head?.functions ||
            !Array.isArray(result.base.calls) ||
            !Array.isArray(result.head.calls)
        )
            throw new Error('Invalid local flow response.');
        if (!data.decisions)
            data.decisions = {
                schemaVersion: 1,
                base: { functions: {}, calls: [] },
                head: { functions: {}, calls: [] },
            };
        for (const side of ['base', 'head'] as const) {
            // A later request can include a previously hydrated target as a caller stub.
            // Never replace its complete operations with the stub's empty arrays.
            for (const [key, fn] of Object.entries(result[side].functions)) {
                if (key === id || !flows.get(data)!.has(key)) data.decisions[side].functions[key] = fn;
            }
            const existing = new Set(data.decisions[side].calls.map((c) => c.id));
            for (const call of result[side].calls) if (!existing.has(call.id)) data.decisions[side].calls.push(call);
        }
        flows.get(data)!.add(id);
    });
}
// @topic review-tree-partitioning
export function hasFlow(data: ReviewViewsData, id: string): boolean {
    return !data.workspace?.lazy || !!flows.get(data)?.has(id);
}
// @topic review-tree-partitioning
export async function ensureInspection(data: ReviewViewsData, target: InspectionTarget): Promise<void> {
    if (!data.workspace?.lazy) return;
    const files = new Set<string>();
    let id: string | undefined;
    if (target.kind === 'file') files.add(target.path);
    if (target.kind === 'source-lines') {
        if (target.before) files.add(target.before.file);
        if (target.after) files.add(target.after.file);
    }
    if (target.kind === 'symbol' || target.kind === 'decision-evidence' || target.kind === 'change-node') {
        const n = data.review.nodes.find((n) => n.id === target.id);
        if (n && (target.kind !== 'change-node' || callable(n))) id = target.id;
        if (n?.before) files.add(n.before.file);
        if (n?.after) files.add(n.after.file);
        if (target.kind === 'decision-evidence') {
            if (target.before) files.add(target.before.file);
            if (target.after) files.add(target.after.file);
        }
    }
    const tasks: Promise<void>[] = [];
    for (const file of files) {
        const artifact = data.artifacts.find((a) => a.path === file || a.previousPath === file);
        for (const side of ['base', 'head'] as const) {
            const entry = artifact?.[side === 'base' ? 'before' : 'after'];
            if (entry?.availability === 'embedded') tasks.push(ensureSource(data, side, entry.path));
        }
    }
    if (id) tasks.push(ensureFlow(data, id));
    await Promise.all(tasks);
}
