'use strict';

const registerRegistryRegistrationTests = require('./boundary-registries-registration.cjs');
const registerRegistrySectionTests = require('./boundary-registries-sections.cjs');
const registerRegistryOwnerTests = require('./boundary-registries-owners.cjs');
const registerRegistryDispatchTests = require('./boundary-registries-dispatch.cjs');
const registerRegistryMacroTests = require('./boundary-registries-macros.cjs');

function registerRegistriesTests(test, fixture) {
    return {
        ...registerRegistryRegistrationTests(test, fixture),
        ...registerRegistrySectionTests(test, fixture),
        ...registerRegistryOwnerTests(test, fixture),
        ...registerRegistryDispatchTests(test, fixture),
        ...registerRegistryMacroTests(test, fixture),
    };
}

module.exports = registerRegistriesTests;
