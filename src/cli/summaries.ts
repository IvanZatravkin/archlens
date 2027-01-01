#!/usr/bin/env node
// @feature folder-summary-trees

import { createRequire } from 'node:module';
import { launchIfRust } from './launch';

const load = createRequire(__filename);
if (require.main === module) {
    if (!launchIfRust('summaries')) {
        const ts = load('./summaries-ts') as typeof import('./summaries-ts');
        try {
            ts.main();
        } catch (error) {
            console.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        }
    }
} else {
    module.exports = load('./summaries-ts');
}
