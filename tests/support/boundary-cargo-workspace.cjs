'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getStaticTOMLValue, parseTOML } = require('toml-eslint-parser');
const { PACKAGE_NAMES, checkWorkspaceEdges } = require('../../scripts/rust-boundaries/dependencies.cjs');

function registerReplayOptionalFeatureTest(test, assert) {
    test('Cargo replay optional CLI and pictures edges use their manifest features', () => {
        const manifestPath = path.resolve(__dirname, '../../crates/archlens-replay/Cargo.toml');
        const manifest = getStaticTOMLValue(parseTOML(fs.readFileSync(manifestPath, 'utf8')));
        const replay = {
            name: manifest.package.name,
            dependencies: Object.entries(manifest.dependencies).map(([name, options]) => ({
                name,
                optional: options.optional ?? false,
            })),
            features: manifest.features,
        };
        const workspace = (candidate) =>
            PACKAGE_NAMES.map((name) =>
                name === candidate.name ? candidate : { name, dependencies: [], features: {} },
            );
        const errorsFor = (candidate) => {
            const errors = [];
            checkWorkspaceEdges(workspace(candidate), (error) => errors.push(error));
            return errors;
        };

        assert.deepEqual(
            replay.dependencies
                .filter(({ name }) => ['archlens-cli', 'archlens-pictures'].includes(name))
                .map(({ name, optional }) => [name, optional])
                .sort(),
            [
                ['archlens-cli', true],
                ['archlens-pictures', true],
            ],
        );
        assert.deepEqual(errorsFor(replay), []);

        const missingLinks = {
            ...replay,
            features: {
                ...replay.features,
                'pictures-render': replay.features['pictures-render'].filter(
                    (value) => value !== 'dep:archlens-pictures',
                ),
                'summaries-facts': replay.features['summaries-facts'].filter((value) => value !== 'dep:archlens-cli'),
            },
        };
        assert.deepEqual(errorsFor(missingLinks), [
            'crates/archlens-replay/Cargo.toml: pictures-render must enable archlens-pictures; connect the feature with dep:archlens-pictures',
            'crates/archlens-replay/Cargo.toml: summaries-facts must enable archlens-cli; connect the feature with dep:archlens-cli',
        ]);

        const disabledOptionalEdge = {
            ...replay,
            dependencies: replay.dependencies.map((dependency) =>
                dependency.name === 'archlens-analysis' ? { ...dependency, optional: true } : dependency,
            ),
        };
        assert.deepEqual(errorsFor(disabledOptionalEdge), [
            'crates/archlens-replay/Cargo.toml: archlens-analysis must be unconditional; remove optional feature gating',
        ]);
    });
}

module.exports = function registerCargoWorkspaceTests(test, fixture) {
    const { assert } = fixture;
    test('Cargo workspace rules keep replay optional edges feature-linked and unrenamed', () => {
        const packages = PACKAGE_NAMES.map((name) => ({ name, dependencies: [], features: {} }));
        const replay = packages.find((pkg) => pkg.name === 'archlens-replay');
        replay.dependencies = [
            { name: 'archlens-cli', optional: true },
            { name: 'archlens-pictures', optional: true },
        ];
        replay.features = {
            'pictures-render': ['dep:archlens-pictures'],
            'summaries-facts': ['dep:archlens-cli'],
        };
        const allowed = [];
        checkWorkspaceEdges(packages, (error) => allowed.push(error));
        assert.deepEqual(allowed, []);

        replay.dependencies = [
            { name: 'archlens-cli', optional: true },
            { name: 'archlens-pictures', optional: false, rename: 'picture_alias' },
        ];
        const rejected = [];
        checkWorkspaceEdges(packages, (error) => rejected.push(error));
        assert.match(rejected.join('\n'), /archlens-pictures must remain optional behind pictures-\* features/);
        assert.match(rejected.join('\n'), /workspace dependency archlens-pictures must keep its crate name as alias/);
    });

    registerReplayOptionalFeatureTest(test, assert);
};
