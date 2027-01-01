#!/usr/bin/env node
// @feature review-picture-generation

import { createRequire } from 'node:module';
import { launchIfRust } from './launch';
import type { renderSvgToPng as renderSvg } from './pictures-ts';

export declare const renderSvgToPng: typeof renderSvg;

const load = createRequire(__filename);
if (require.main === module) {
    if (!launchIfRust('pictures')) {
        const ts = load('./pictures-ts') as typeof import('./pictures-ts');
        try {
            ts.main();
        } catch (error) {
            console.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        }
    }
} else {
    // oxlint-disable-next-line typescript/no-require-imports -- Node ESM lexer follows literal require re-exports.
    module.exports = require('./pictures-ts');
}
