#!/usr/bin/env node
// @feature workspace-review-viewer

import { parseArgs } from 'node:util';
import { serveReview } from '../server/review';
import { readReviewReport } from '../review/stored';
async function main() {
    const { values } = parseArgs({
        options: { report: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean' } },
    });
    if (values.help) {
        console.log(
            'node dist/cli/serve.js --report reviews/current [--port 0]\nThe report directory is the --out of archlens-review.\nRead-only 127.0.0.1 viewer; source and flow load only when requested. No target execution.',
        );
        return;
    }
    if (!values.report) throw new Error('--report is required');
    const { server, url } = await serveReview(readReviewReport(values.report), Number(values.port ?? 0));
    console.log(`Local workspace: ${url}\nRead-only. Keep this terminal open; Ctrl+C stops the service.`);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.close(() => process.exit(0)));
}
main().catch((error) => {
    console.error(String(error));
    process.exitCode = 1;
});
