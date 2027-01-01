'use strict';

function registerBoundaryMacroDescendantTests(test, fixture) {
    const { assert, findings } = fixture;

    test('command and validation descendants pass when mounted and reject orphan children', async (t) => {
        assert.equal(await findings(t), '');
        const commandOrphan = await findings(t, { 'cli/src/commands/report/orphan.rs': 'pub fn orphan() {}' });
        assert.match(
            commandOrphan,
            /crates\/archlens-cli\/src\/commands\/report\/orphan\.rs: orphan production source file; mount it from a Cargo root or through a registered module/,
        );
        const formatOrphan = await findings(t, { 'inputs/src/formats/validate/orphan.rs': 'pub fn orphan() {}' });
        assert.match(
            formatOrphan,
            /crates\/archlens-inputs\/src\/formats\/validate\/orphan\.rs: orphan production source file; mount it from a Cargo root or through a registered module/,
        );
    });
}

module.exports = registerBoundaryMacroDescendantTests;
