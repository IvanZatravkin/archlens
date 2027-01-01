'use strict';

function registerPipelineFixtureCases(test, fixture) {
    const { assert, checkDependencies, emptyInventory, findings } = fixture;
    return {
        devFixtureDependency: () => {
            test('a dev fixture dependency cannot also be a normal or build dependency', () => {
                const errors = [];
                const workspace = new Set([
                    'archlens-inputs',
                    'archlens-engine',
                    'archlens-evidence',
                    'archlens-analysis',
                ]);
                for (const [name, target, kind] of [
                    ['archlens-evidence', 'archlens-inputs', null],
                    ['archlens-analysis', 'archlens-inputs', 'build'],
                ]) {
                    const dependencies = [
                        { name: target, kind: 'dev' },
                        { name: target, rename: 'parser', kind },
                    ];
                    checkDependencies(
                        { name, dependencies },
                        workspace,
                        'use ' + target.replaceAll('-', '_') + '; use parser;',
                        (error) => errors.push(error),
                    );
                }
                assert.equal(errors.length, 2);
                assert.match(
                    errors[0],
                    /archlens-evidence\/Cargo.toml: normal dependency on archlens-inputs.*\[dev-dependencies\]/,
                );
                assert.match(
                    errors[1],
                    /archlens-analysis\/Cargo.toml: build dependency on archlens-inputs.*\[dev-dependencies\]/,
                );
                const allowed = [];
                checkDependencies(
                    { name: 'archlens-analysis', dependencies: [{ name: 'archlens-inputs', kind: 'dev' }] },
                    workspace,
                    'use archlens_inputs;',
                    (error) => allowed.push(error),
                );
                assert.deepEqual(allowed, []);
            });
        },
        fullBlockingPipeline: () => {
            test('full blocking pipeline handles families, inventory, registry macros and external aliases', async (t) => {
                const owner = {
                    path: 'crates/archlens-engine/src/facts/values.rs',
                    item: 'facts::values::ValueState',
                };
                const errors = await findings(
                    t,
                    {
                        'engine/src/facts.rs':
                            'mod values; pub struct Entry; pub use external_dep as ext; fn read(_: ext::Parser) {} #[cfg(all(unix, test))] mod fixtures;',
                        'engine/src/facts/values.rs':
                            'pub(super) struct ValueState { value: usize } impl ValueState { fn bump(&mut self) { self.value += 1; } }',
                    },
                    {
                        families: [{ file: 'engine/src/facts.rs' }],
                        inventoryData: { ...emptyInventory, privateStateOwners: [owner] },
                    },
                );
                assert.equal(errors, '');
            });
        },
        testOnlyEdges: () => {
            test('test-only edges, fixture strings and labels leave the production DAG clean', async (t) => {
                assert.equal(await findings(t), '');
            });
        },
    };
}

module.exports = registerPipelineFixtureCases;
