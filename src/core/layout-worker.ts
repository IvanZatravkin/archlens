import { parentPort, workerData } from 'node:worker_threads';
(async () => {
    try {
        // oxlint-disable-next-line typescript/no-require-imports -- Worker loads the bundled ELK CommonJS entry directly so static import analysis stays complete.
        const ELK = require('elkjs/lib/elk.bundled.js');
        const elk = new ELK();
        const results = [];
        for (const graph of workerData.graphs) results.push(await elk.layout(graph));
        parentPort!.postMessage({ ok: true, results });
    } catch (error) {
        parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
})();
