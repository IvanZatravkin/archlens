// @feature workspace-review-viewer

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Config } from '../core/model';
import type { ReviewSideResult } from '../core/engine-contract';
import type { RepositorySnapshot } from '../review/model';
import type { ReviewAnalysisSides } from '../review/build';
import type { CacheLayout, DeferredStoreCacheFlush, DeferredStoreCacheSummary } from './cache';
import type { PhaseCallback } from './timings';

const WORKER_TIMEOUT_MS = 30 * 60 * 1000;
/** Require headroom for two large worker isolates (~12 GiB peak on next-commit cache hit) plus margin. */
export const PARALLEL_ANALYSIS_MIN_FREE_BYTES = 24 * 1024 ** 3;

export function availableMemoryBytes(
    deps: { freemem?: () => number; readFile?: (file: string) => string } = {},
): number {
    const freemem = (deps.freemem ?? os.freemem)();
    const readFile = deps.readFile ?? ((file: string) => fs.readFileSync(file, 'utf8'));
    try {
        const rawMax = readFile('/sys/fs/cgroup/memory.max').trim();
        if (/^\d+$/.test(rawMax)) {
            const rawCurrent = readFile('/sys/fs/cgroup/memory.current').trim();
            if (/^\d+$/.test(rawCurrent)) {
                return Math.min(freemem, Math.max(0, Number(rawMax) - Number(rawCurrent)));
            }
        }
    } catch {
        // Non-Linux or cgroup v2 files unavailable; fall back to host free memory.
    }
    return freemem;
}

export function canAnalyzeSidesInParallel(freeBytes: number = availableMemoryBytes()): boolean {
    return freeBytes >= PARALLEL_ANALYSIS_MIN_FREE_BYTES;
}

export interface ReviewWorkerInput {
    snapshot: RepositorySnapshot;
    config: Config;
    cache?: { directory: string; cacheRoot: string; excludeRoots: readonly string[] };
}

export interface ReviewWorkerResult {
    side: ReviewSideResult;
    cache?: DeferredStoreCacheSummary;
}

export interface ReviewWorkerFlush extends DeferredStoreCacheFlush {
    summaries: DeferredStoreCacheSummary[];
}

export interface ReviewWorkerSession {
    ready: Promise<ReviewAnalysisSides>;
    flush(): Promise<ReviewWorkerFlush>;
    cancel(): Promise<void>;
}

export interface ReviewWorkerOptions {
    parallel?: boolean;
}

/**
 * Analyzes review sides in worker threads, deferring store writes until flush.
 * With `parallel: false`, earlier sides flush and terminate before the next spawns to bound peak memory.
 */
export function startReviewAnalysisWorkers(
    base: RepositorySnapshot,
    head: RepositorySnapshot,
    config: Config,
    layout: CacheLayout,
    onPhase?: PhaseCallback,
    options: ReviewWorkerOptions = {},
): ReviewWorkerSession {
    const started = performance.now();
    onPhase?.('TS and execution analysis', 'start');
    const workers = new Set<Worker>();
    let fail!: (error: Error) => void;
    const failure = new Promise<never>((_, reject) => {
        fail = reject;
    });
    const timer = setTimeout(() => fail(new Error('Review worker timed out after 30 minutes.')), WORKER_TIMEOUT_MS);
    timer.unref();
    let stopping: Promise<void> | undefined;
    function stop(): Promise<void> {
        clearTimeout(timer);
        return (stopping ??= Promise.allSettled([...workers].map((worker) => worker.terminate())).then((results) => {
            for (const result of results) if (result.status === 'rejected') throw result.reason;
        }));
    }

    const cache =
        layout.enabled && layout.engineDir && layout.cacheRoot
            ? { directory: layout.engineDir, cacheRoot: layout.cacheRoot, excludeRoots: layout.excludeRoots }
            : undefined;
    function spawn(snapshot: RepositorySnapshot) {
        const worker = new Worker(path.join(__dirname, 'review-worker.js'), {
            workerData: { snapshot, config, cache } satisfies ReviewWorkerInput,
        });
        workers.add(worker);
        const onExit = (code: number) => fail(new Error(`Review worker exited ${code} before flush completed.`));
        worker.once('error', fail);
        worker.once('messageerror', fail);
        worker.once('exit', onExit);
        const detach = () => {
            worker.off('error', fail);
            worker.off('messageerror', fail);
            worker.off('exit', onExit);
        };
        const result = new Promise<ReviewWorkerResult>((resolve) => worker.once('message', resolve));
        return { worker, result, detach };
    }
    function flushWorker(worker: Worker, keys: string[]): Promise<DeferredStoreCacheFlush> {
        return new Promise((resolve) => {
            worker.once('message', resolve);
            worker.postMessage(keys);
        });
    }

    const owners = new Set<string>();
    const claimKeys = (keys: readonly string[]) =>
        keys.filter((key) => {
            if (owners.has(key)) return false;
            owners.add(key);
            return true;
        });

    const jobs = base === head ? [base] : [base, head];
    const parallel = options.parallel ?? true;
    const earlyFlushes: DeferredStoreCacheFlush[] = [];
    const activeEntries: Array<{ worker: Worker; result: ReviewWorkerResult }> = [];
    async function runJobs(): Promise<ReviewWorkerResult[]> {
        if (parallel || jobs.length === 1) {
            const spawned = jobs.map(spawn);
            const results = await Promise.all(spawned.map((entry) => entry.result));
            spawned.forEach((entry, index) => activeEntries.push({ worker: entry.worker, result: results[index]! }));
            return results;
        }
        const results: ReviewWorkerResult[] = [];
        for (let index = 0; index < jobs.length; index += 1) {
            const entry = spawn(jobs[index]!);
            const result = await entry.result;
            results.push(result);
            if (index < jobs.length - 1) {
                earlyFlushes.push(await flushWorker(entry.worker, claimKeys(result.cache?.pendingKeys ?? [])));
                entry.detach();
                workers.delete(entry.worker);
                await entry.worker.terminate();
            } else {
                activeEntries.push({ worker: entry.worker, result });
            }
        }
        return results;
    }

    const results = Promise.race([runJobs(), failure]);
    const ready = results
        .then(([first, second]) => ({
            base: first!.side,
            head: (second ?? first!).side,
        }))
        .catch(async (error: unknown) => {
            await stop();
            throw error;
        })
        .finally(() => onPhase?.('TS and execution analysis', 'end', performance.now() - started));

    async function flush(): Promise<ReviewWorkerFlush> {
        try {
            const sides = await results;
            const writes = activeEntries.map(({ worker, result }) =>
                flushWorker(worker, claimKeys(result.cache?.pendingKeys ?? [])),
            );
            const replies = [...earlyFlushes, ...(await Promise.race([Promise.all(writes), failure]))];
            return {
                summaries: sides.flatMap(({ cache }) => cache ?? []),
                writtenKeys: replies.flatMap(({ writtenKeys }) => writtenKeys),
                errors: replies.flatMap(({ errors }) => errors),
            };
        } finally {
            await stop();
        }
    }
    return { ready, flush, cancel: stop };
}
