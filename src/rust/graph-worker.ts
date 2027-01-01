// @feature rust-and-wgsl-analysis

import { parentPort, workerData } from 'node:worker_threads';
import { buildRustGraph, type CapturedRevision } from './cargo';

function restoreNullPrototype(rev: CapturedRevision): CapturedRevision {
    Object.setPrototypeOf(rev.files, null);
    return rev;
}

const { base, head } = workerData as { base: CapturedRevision; head?: CapturedRevision };
const restoredBase = restoreNullPrototype(base);
const restoredHead = head ? restoreNullPrototype(head) : restoredBase;

buildRustGraph(restoredBase, restoredHead).then(
    (result) => parentPort!.postMessage({ ok: true, result }),
    (error: unknown) =>
        parentPort!.postMessage({
            ok: false,
            error: error instanceof Error ? error : new Error(String(error)),
        }),
);
