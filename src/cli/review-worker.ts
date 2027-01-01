// @feature workspace-review-viewer

import { parentPort, workerData } from 'node:worker_threads';
import { analyzeReviewSide } from '../core/analyze';
import { createDeferredStoreCache } from './cache';
import type { ReviewWorkerInput, ReviewWorkerResult } from './review-workers';

const { snapshot, config, cache }: ReviewWorkerInput = workerData;
const stores = cache && createDeferredStoreCache(cache.directory, cache.excludeRoots, cache.cacheRoot);
const side = analyzeReviewSide(snapshot, config, stores?.cache ?? false);
parentPort!.postMessage({ side, cache: stores?.summary() } satisfies ReviewWorkerResult);

// The host grants write ownership after stdout completes and terminates us after the reply.
parentPort!.on('message', (keys: string[]) => {
    parentPort!.postMessage(stores?.flush(keys) ?? { writtenKeys: [], errors: [] });
});
