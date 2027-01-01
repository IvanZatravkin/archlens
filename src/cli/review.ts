#!/usr/bin/env node
// @feature workspace-review-viewer

import { createRequire } from 'node:module';
import { launchIfRust } from './launch';

const load = createRequire(__filename);
if (!launchIfRust('review')) {
    load('./review-ts');
}
