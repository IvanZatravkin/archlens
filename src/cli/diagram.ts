#!/usr/bin/env node
// @feature authored-module-diagrams

import { createRequire } from 'node:module';
import { launchIfRust } from './launch';

const load = createRequire(__filename);
if (!launchIfRust('diagram')) {
    load('./diagram-ts');
}
