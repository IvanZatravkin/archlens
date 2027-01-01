'use strict';

const { checkDependencies } = require('../../scripts/rust-boundaries/dependencies.cjs');

module.exports = function registerCargoDependencyTests(test, fixture) {
    const { assert } = fixture;
    test('Cargo dependency direction, kind, and renamed crate references match policy', () => {
        const workspace = new Set([
            'archlens-types',
            'archlens-engine',
            'archlens-analysis',
            'archlens-inputs',
            'archlens-lang-rust',
            'archlens-cli',
            'archlens-build-id',
        ]);
        const errors = [];

        for (const [pkg, dependency, code] of [
            ['archlens-analysis', { name: 'archlens-inputs', kind: 'dev' }, 'archlens_inputs'],
            ['archlens-cli', { name: 'archlens-build-id', kind: 'build' }, 'archlens_build_id'],
            ['archlens-analysis', { name: 'archlens-lang-rust', rename: 'parser' }, 'parser::parse'],
        ]) {
            checkDependencies({ name: pkg, dependencies: [dependency] }, workspace, code, (error) =>
                errors.push(error),
            );
        }
        assert.deepEqual(errors, []);

        const rejected = [];
        for (const [pkg, dependency, code] of [
            ['archlens-types', { name: 'archlens-engine' }, 'archlens_engine'],
            ['archlens-analysis', { name: 'archlens-inputs' }, 'archlens_inputs'],
            ['archlens-cli', { name: 'archlens-build-id' }, 'archlens_build_id'],
            ['archlens-analysis', { name: 'archlens-lang-rust', rename: 'parser' }, 'archlens_lang_rust'],
        ]) {
            checkDependencies({ name: pkg, dependencies: [dependency] }, workspace, code, (error) =>
                rejected.push(error),
            );
        }
        assert.match(rejected[0], /archlens-types may not depend on archlens-engine/);
        assert.match(rejected[1], /normal dependency on archlens-inputs is forbidden, use \[dev-dependencies\] only/);
        assert.match(rejected[2], /archlens-cli may not depend on archlens-build-id/);
        assert.match(rejected[3], /has no reference to archlens-lang-rust in src or tests/);
    });
};
