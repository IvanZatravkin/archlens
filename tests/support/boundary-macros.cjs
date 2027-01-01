'use strict';

const registerBoundaryMacroDescendants = require('./boundary-macros-descendants.cjs');
const registerBoundaryMacroDispatch = require('./boundary-macros-dispatch.cjs');
const registerBoundaryMacroSections = require('./boundary-macros-sections.cjs');

function registerBoundaryMacroTests(test, fixture) {
    registerBoundaryMacroDescendants(test, fixture);
    registerBoundaryMacroSections(test, fixture);
    registerBoundaryMacroDispatch(test, fixture);
}

module.exports = registerBoundaryMacroTests;
