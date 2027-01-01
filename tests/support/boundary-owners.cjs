'use strict';

const registerOwnerInventoryTests = require('./boundary-owners-inventory.cjs');
const registerOwnerIdentityTests = require('./boundary-owners-identity.cjs');
const registerOwnerModuleTests = require('./boundary-owners-modules.cjs');

module.exports = function registerOwnersTests(test, fixture) {
    return {
        ...registerOwnerInventoryTests(test, fixture),
        ...registerOwnerIdentityTests(test, fixture),
        ...registerOwnerModuleTests(test, fixture),
    };
};
