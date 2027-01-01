'use strict';

const { checkExternalOwnership, checkTsrsDependencies } = require('../../scripts/rust-boundaries/cargo-policy.cjs');

module.exports = function registerCargoTsrsTests(test, fixture) {
    const { assert } = fixture;
    test('TS compiler implementation dependencies stay isolated in archlens-tsrs', () => {
        const meta = { packages: [{ name: 'tsrs_ast', version: '7.1.0' }] };
        const owner = { name: 'archlens-tsrs', dependencies: [{ name: 'tsrs_ast', req: '=7.1.0' }] };
        const allowed = [];
        assert.equal(
            checkTsrsDependencies(meta, [owner], (error) => allowed.push(error)),
            1,
        );
        checkExternalOwnership([owner], (error) => allowed.push(error));
        assert.deepEqual(allowed, []);

        const leaking = { name: 'archlens-engine', dependencies: [{ name: 'tsrs_ast', req: '=7.1.0' }] };
        const rejected = [];
        checkTsrsDependencies(meta, [owner, leaking], (error) => rejected.push(error));
        checkExternalOwnership([owner, leaking], (error) => rejected.push(error));
        assert.match(rejected.join('\n'), /only archlens-tsrs may depend on tsrs_\*/);
        assert.match(rejected.join('\n'), /tsrs_ast belongs to archlens-tsrs/);
    });
};
