'use strict';

const { checkSourceIndirection } = require('../../scripts/rust-boundaries/source-shape.cjs');
const { checkSourcePolicy } = require('../../scripts/rust-boundaries/source.cjs');
const { withRustSources } = require('../../scripts/rust-boundaries/syntax.cjs');

module.exports = function registerSourceIndirectionTests(test, fixture) {
    const { assert } = fixture;

    async function sourceErrors(entries, check) {
        const files = new Map(Object.entries(entries));
        const errors = [];
        await withRustSources(files, (read) =>
            check(files, read, (file, message) => errors.push(file + ': ' + message)),
        );
        return errors.join('\n');
    }

    test('source indirection allows generated assets and rejects path and include bypasses', async () => {
        const allowed = await sourceErrors(
            {
                'cli/src/lib.rs': 'include!(concat!(env!("OUT_DIR"), "/viewer_assets.rs"));',
                'engine/src/lib.rs': 'const DATA: &str = include_str!("schema.json");',
            },
            (files, read, fail) => checkSourceIndirection(files, read, fail),
        );
        assert.equal(allowed, '');

        const rejected = await sourceErrors(
            {
                'engine/src/lib.rs': 'include!("handwritten.rs");',
                'engine/tests/fixtures.rs': '#[path = "../shared.rs"] mod shared;',
            },
            (files, read, fail) => checkSourceIndirection(files, read, fail),
        );
        assert.match(rejected, /include only generated OUT_DIR assets/);
        assert.match(rejected, /avoid #\[path = \.\.\.\] module bypasses/);
    });

    test('source ownership checks resolve Rust crate paths and retain thiserror data errors', async () => {
        const typePackage = {
            name: 'archlens-types',
            dependencies: [{ name: 'serde' }, { name: 'serde_json' }, { name: 'thiserror' }],
        };
        const storePackage = { name: 'archlens-store', dependencies: [{ name: 'tsrs-ast' }] };
        const allowed = await sourceErrors(
            {
                'store/src/layout.rs':
                    'fn identity(tsrs_id: &str) -> &str { tsrs_id } const NOTE: &str = "tsrs_ast::Node";',
                'store/src/local.rs': 'mod tsrs_local { pub struct Node; } use crate::tsrs_local::Node;',
                'types/src/languages/mod.rs':
                    'pub struct Language { pub tree_sitter: Option<TreeSitterLanguage> } const NOTE: &str = "naga::Module";',
                'types/src/provider.rs': '#[derive(thiserror::Error)] pub struct ProviderError;',
            },
            (files, read, fail) => checkSourcePolicy(files, new Map(), [typePackage, storePackage], read, fail),
        );
        assert.equal(allowed, '');

        const rejected = await sourceErrors(
            {
                'store/src/layout.rs': 'use tsrs_ast::Node;',
                'types/src/provider.rs': 'use tree_sitter::Parser; use naga::Module; use std::fs;',
            },
            (files, read, fail) =>
                checkSourcePolicy(
                    files,
                    new Map(),
                    [
                        {
                            ...typePackage,
                            dependencies: [...typePackage.dependencies, { name: 'naga' }, { name: 'tree-sitter' }],
                        },
                        storePackage,
                    ],
                    read,
                    fail,
                ),
        );
        assert.match(rejected, /store\/src\/layout\.rs: references a tsrs_\* crate directly outside archlens-tsrs/);
        assert.match(rejected, /types\/src\/provider\.rs: types may contain data and serialization only/);
        assert.match(rejected, /types\/Cargo\.toml: remove implementation dependency naga/);
        assert.doesNotMatch(rejected, /crates\/archlens-crates\/|undefined/);
    });

    test('source indirection rejects the retired report root and permits report-render', async () => {
        const errors = await sourceErrors(
            {
                'report/src/lib.rs': 'include!(concat!(env!("OUT_DIR"), "/elkjs_bundle.rs"));',
                'report-render/src/lib.rs': 'include!(concat!(env!("OUT_DIR"), "/elkjs_bundle.rs"));',
            },
            (files, read, fail) => checkSourceIndirection(files, read, fail),
        );
        assert.match(errors, /report\/src\/lib\.rs: 1: include only generated OUT_DIR assets/);
        assert.doesNotMatch(errors, /report-render\/src\/lib\.rs/);
    });

    test('source ownership rejects retired report build I/O and permits report-render', async () => {
        const errors = await sourceErrors(
            {
                'report/build.rs': 'use std::fs;',
                'report-render/build.rs': 'use std::fs;',
            },
            (files, read, fail) => checkSourcePolicy(files, new Map(), [], read, fail),
        );
        assert.match(errors, /report\/build\.rs: host I\/O is owned by CLI, store, replay, or build code/);
        assert.doesNotMatch(errors, /report-render\/build\.rs/);
    });
};
