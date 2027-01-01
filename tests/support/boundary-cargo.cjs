'use strict';

const registerDependencyTests = require('./boundary-cargo-dependencies.cjs');
const registerWorkspaceTests = require('./boundary-cargo-workspace.cjs');
const registerTsrsTests = require('./boundary-cargo-tsrs.cjs');
const registerConsumerTests = require('./boundary-cargo-consumers.cjs');

module.exports = function registerBoundaryCargoTests(test, fixture) {
    registerDependencyTests(test, fixture);
    registerWorkspaceTests(test, fixture);
    registerTsrsTests(test, fixture);
    registerConsumerTests(test, fixture);
};
