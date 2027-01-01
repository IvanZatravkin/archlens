'use strict';

const test = require('node:test');
const { createBoundaryFixture, registerFixtureTests } = require('./support/boundary-fixture.cjs');
const registerBoundaryRegistriesTests = require('./support/boundary-registries.cjs');
const registerBoundaryResolutionTests = require('./support/boundary-resolution.cjs');
const registerBoundaryOwnersTests = require('./support/boundary-owners.cjs');

const fixture = createBoundaryFixture();
const cases = {
    fixture: registerFixtureTests(test, fixture),
    registries: registerBoundaryRegistriesTests(test, fixture),
    resolution: registerBoundaryResolutionTests(test, fixture),
    owners: registerBoundaryOwnersTests(test, fixture),
};

const registrationOrder = [
    ['resolution', 'useTrees'],
    ['fixture', 'devFixtureDependency'],
    ['fixture', 'productionFileRows'],
    ['fixture', 'inventorySummary'],
    ['fixture', 'nestedFunctions'],
    ['fixture', 'fullBlockingPipeline'],
    ['resolution', 'pathMounts'],
    ['owners', 'frozenInventory'],
    ['owners', 'exceptionalFiles'],
    ['owners', 'longFunctionExpectations'],
    ['resolution', 'moduleNames'],
    ['fixture', 'testOnlyEdges'],
    ['registries', 'registeredTestsProvider'],
    ['resolution', 'qualifiedBackEdge'],
    ['registries', 'sectionDispatchMount'],
    ['registries', 'renderBarExports'],
    ['registries', 'sectionReadIdentity'],
    ['registries', 'registrationDispatchVersion'],
    ['registries', 'movedInputOwners'],
    ['registries', 'commandShims'],
    ['owners', 'inherentImpls'],
    ['owners', 'pinnedState'],
    ['owners', 'familyEntryPaths'],
    ['owners', 'convertedSiblingCycles'],
    ['resolution', 'itemMacros'],
    ['registries', 'viewsMacroReexports'],
    ['registries', 'formatHookExports'],
    ['resolution', 'emptyInlineChildren'],
    ['resolution', 'topLevelCycleBaselines'],
    ['resolution', 'pictureCycleInventoryRetired'],
    ['resolution', 'namedModuleReexportCycle'],
    ['resolution', 'externalGlobImports'],
    ['resolution', 'externalReexports'],
    ['resolution', 'externalCratePaths'],
];

for (const [group, name] of registrationOrder) cases[group][name]();

require('./support/boundary-macros.cjs')(test, fixture);
require('./support/boundary-cargo.cjs')(test, fixture);
require('./support/boundary-cycles.cjs')(test, fixture);
require('./support/boundary-source.cjs')(test, fixture);
