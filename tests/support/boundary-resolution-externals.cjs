'use strict';

module.exports = function registerResolutionExternalCases(test, fixture) {
    const { assert, familyFindings, pictureCycleFindings } = fixture;
    return {
        externalGlobImports: () => {
            test('external glob imports do not recurse while resolving local references', async () => {
                const result = await familyFindings(
                    {
                        'analysis/src/lib.rs': 'mod execution;',
                        'analysis/src/execution.rs': 'mod calls; mod imports;',
                        'analysis/src/execution/calls.rs': 'use super::imports::Output; fn call(_: Output) {}',
                        'analysis/src/execution/imports.rs': 'use external_dep::prelude::*; pub(super) struct Output;',
                    },
                    [{ file: 'analysis/src/execution.rs' }],
                );
                assert.equal(result.errors, '');
            });
        },
        externalReexports: () => {
            test('named external re-exports pass through local globs while external globs and duplicate glob names block', async () => {
                const namedExternal = await pictureCycleFindings(
                    {
                        'pictures/src/lib.rs': 'pub mod records; pub mod consumer;',
                        'pictures/src/records.rs':
                            'pub use archlens_core::FlowSide;\nuse crate::consumer::Back;\npub fn back(_: Back) {}',
                        'pictures/src/consumer.rs':
                            'use crate::records::*;\npub struct Back;\npub fn read(_: crate::consumer::FlowSide) {}',
                    },
                    [
                        {
                            crate: 'pictures',
                            from: 'consumer',
                            to: 'records',
                            exampleSite: 'pictures/src/consumer.rs:1',
                        },
                        {
                            crate: 'pictures',
                            from: 'records',
                            to: 'consumer',
                            exampleSite: 'pictures/src/records.rs:2',
                        },
                    ],
                    new Set(),
                    ['archlens_core'],
                );
                assert.equal(namedExternal, '');

                const externalGlob = await pictureCycleFindings(
                    {
                        'pictures/src/lib.rs': 'pub mod records; pub mod consumer;',
                        'pictures/src/records.rs': 'pub use archlens_core::*;',
                        'pictures/src/consumer.rs':
                            'use crate::records::*;\npub fn read(_: crate::consumer::FlowSide) {}',
                    },
                    [],
                    new Set(),
                    ['archlens_core'],
                );
                assert.match(externalGlob, /FlowSide.*no declaration here/);

                const duplicateGlob = await pictureCycleFindings(
                    {
                        'pictures/src/lib.rs': 'pub mod records; pub mod other; pub mod consumer;',
                        'pictures/src/records.rs': 'pub use archlens_core::FlowSide;',
                        'pictures/src/other.rs': 'pub use archlens_core::FlowSide;',
                        'pictures/src/consumer.rs':
                            'use crate::records::*; use crate::other::*;\npub fn read(_: crate::consumer::FlowSide) {}',
                    },
                    [],
                    new Set(),
                    ['archlens_core'],
                );
                assert.match(duplicateGlob, /FlowSide.*ambiguous glob imports/);
            });
        },
        externalCratePaths: () => {
            test('external crate paths take precedence over a same-named local module', async () => {
                const result = await familyFindings(
                    {
                        'analysis/src/lib.rs': 'mod execution; mod tree_sitter;',
                        'analysis/src/tree_sitter.rs': 'pub struct LocalNode;',
                        'analysis/src/execution.rs': 'mod imports;',
                        'analysis/src/execution/imports.rs':
                            'use tree_sitter::Node; use crate::tree_sitter::LocalNode; fn accept(_: (Node, LocalNode)) {}',
                    },
                    [{ file: 'analysis/src/execution.rs' }],
                    [],
                    ['tree_sitter'],
                );
                assert.equal(result.errors, '');
            });
        },
    };
};
