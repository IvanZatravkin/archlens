#!/usr/bin/env node
// @feature checked-change-reports

import { createRequire } from 'node:module';
import { launchIfRust } from './launch';
import type {
    ExecuteReportOptions,
    executeReportCheckAndRender as checkAndRender,
    writeFactsAndPersist as writeFacts,
} from './report-ts';

export type { ExecuteReportOptions };
export declare const executeReportCheckAndRender: typeof checkAndRender;
export declare const writeFactsAndPersist: typeof writeFacts;

const load = createRequire(__filename);
if (require.main === module) {
    if (!launchIfRust('report')) {
        const ts = load('./report-ts') as typeof import('./report-ts');
        ts.main().catch((error: unknown) => {
            console.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        });
    }
} else {
    // oxlint-disable-next-line typescript/no-require-imports -- Node ESM lexer follows literal require re-exports.
    module.exports = require('./report-ts');
}
