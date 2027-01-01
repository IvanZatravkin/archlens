#!/usr/bin/env node
// @feature unified-query-engine-cross-source-queries

import { launch } from './launch';

if (require.main === module) {
    launch('query');
}
