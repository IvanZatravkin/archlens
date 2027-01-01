'use strict';

const { loadFrozen, validateFrozenPaths } = require('../../scripts/source-size/frozen.cjs');
const { selectSourceFiles } = require('../../scripts/source-size/population.cjs');

function frozenPaths(root) {
    return loadFrozen(root);
}

function select(paths, options) {
    return selectSourceFiles(paths, options);
}

module.exports = { frozenPaths, select, validateFrozenPaths };
