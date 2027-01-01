'use strict';

const { checkExternalOwnership } = require('../../scripts/rust-boundaries/cargo-policy.cjs');
const { PACKAGE_NAMES, checkDependencies } = require('../../scripts/rust-boundaries/dependencies.cjs');

module.exports = function registerCargoConsumerTests(test, fixture) {
    const { assert } = fixture;
    test('Cargo consumer edges and parser dependencies follow their actual production and test users', () => {
        const workspace = new Set(PACKAGE_NAMES);
        const allowed = [];
        for (const [pkg, dependency] of [
            ['archlens-core', { name: 'archlens-tsrs', kind: 'dev' }],
            ['archlens-lang-wgsl', { name: 'archlens-engine', kind: 'dev' }],
        ])
            checkDependencies(
                { name: pkg, dependencies: [dependency] },
                workspace,
                dependency.name.replaceAll('-', '_'),
                (error) => allowed.push(error),
            );
        assert.deepEqual(allowed, []);

        const wrongKinds = [];
        for (const [pkg, dependency] of [
            ['archlens-core', { name: 'archlens-tsrs' }],
            ['archlens-lang-wgsl', { name: 'archlens-engine' }],
        ])
            checkDependencies(
                { name: pkg, dependencies: [dependency] },
                workspace,
                dependency.name.replaceAll('-', '_'),
                (error) => wrongKinds.push(error),
            );
        assert.equal(wrongKinds.length, 2);
        assert.match(wrongKinds[0], /normal dependency on archlens-tsrs is forbidden, use \[dev-dependencies\] only/);
        assert.match(wrongKinds[1], /normal dependency on archlens-engine is forbidden, use \[dev-dependencies\] only/);

        const parserEdges = [];
        checkExternalOwnership(
            [
                { name: 'archlens-lang-rust', dependencies: [{ name: 'tree-sitter' }, { name: 'tree-sitter-rust' }] },
                {
                    name: 'archlens-lang-syntax',
                    dependencies: [{ name: 'tree-sitter' }, { name: 'tree-sitter-python' }],
                },
                { name: 'archlens-evidence', dependencies: [{ name: 'tree-sitter', kind: 'dev' }] },
            ],
            (error) => parserEdges.push(error),
        );
        assert.deepEqual(parserEdges, []);

        const leakedParserEdges = [];
        checkExternalOwnership(
            [
                { name: 'archlens-lang-syntax', dependencies: [{ name: 'tree-sitter-rust' }] },
                { name: 'archlens-evidence', dependencies: [{ name: 'tree-sitter' }] },
            ],
            (error) => leakedParserEdges.push(error),
        );
        assert.equal(leakedParserEdges.length, 2);
        assert.match(leakedParserEdges[0], /tree-sitter-rust belongs to archlens-lang-rust/);
        assert.match(leakedParserEdges[1], /tree-sitter belongs to archlens-lang-syntax/);
    });
};
