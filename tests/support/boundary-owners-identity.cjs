'use strict';

module.exports = function registerOwnerIdentityTests(test, fixture) {
    const { assert, familyFindings } = fixture;
    return {
        inherentImpls: () => {
            test('inherent impls resolve aliases to declaration identity and keep traits and distinct same-named types separate', async () => {
                const base = {
                    'analysis/src/lib.rs': 'mod execution;',
                    'analysis/src/execution.rs':
                        'mod values; mod delivery; mod grouped; mod glob; mod absolute; mod left; mod right; mod engine; mod convert; mod traits; mod generic; pub(super) use values::ValueState as ExportedState;',
                    'analysis/src/execution/values.rs':
                        'pub struct ValueState { value: usize } impl ValueState {} pub struct Generic<T>(T); impl<T> Generic<T> {}',
                    'analysis/src/execution/delivery.rs':
                        'use super::values::ValueState as State; impl State {} impl super::values::ValueState {} impl super::ExportedState {}',
                    'analysis/src/execution/grouped.rs': 'use super::values::{ValueState as Grouped}; impl Grouped {}',
                    'analysis/src/execution/glob.rs': 'use super::values::*; impl ValueState {}',
                    'analysis/src/execution/absolute.rs': 'impl crate::execution::values::ValueState {}',
                    'analysis/src/execution/left.rs': 'pub struct Resolver; impl Resolver {}',
                    'analysis/src/execution/right.rs': 'pub struct Resolver; impl Resolver {}',
                    'analysis/src/execution/generic.rs': 'impl<T> super::values::Generic<T> {}',
                    'analysis/src/execution/engine.rs': 'pub struct EngineSnapshot;',
                    'analysis/src/execution/convert.rs': 'use super::engine::EngineSnapshot; impl EngineSnapshot {}',
                    'analysis/src/execution/traits.rs': 'pub trait Marker {} impl Marker for super::left::Resolver {}',
                };
                const entry = [{ file: 'analysis/src/execution.rs' }];
                const split = await familyFindings(base, entry);
                assert.match(split.errors, /ValueState is split across .*values\.rs:1.*delivery\.rs:1/);
                assert.match(split.errors, /Generic is split across .*values\.rs:1.*generic\.rs:1/);

                const parenthesizedSplit = await familyFindings(
                    {
                        ...base,
                        'analysis/src/execution.rs': 'mod values; mod delivery;',
                        'analysis/src/execution/delivery.rs': 'impl (super::values::ValueState) {}',
                    },
                    entry,
                );
                assert.match(parenthesizedSplit.errors, /ValueState is split across .*values\.rs:1.*delivery\.rs:1/);

                const accepted = await familyFindings(
                    {
                        ...base,
                        'analysis/src/execution.rs':
                            'mod values; mod delivery; mod left; mod right; mod engine; mod convert; mod traits; mod generic;',
                        'analysis/src/execution/delivery.rs':
                            'use super::values::ValueState as State; fn read(_: State) {} #[cfg(test)] impl State {}',
                        'analysis/src/execution/grouped.rs': '',
                        'analysis/src/execution/glob.rs': '',
                        'analysis/src/execution/absolute.rs': '',
                        'analysis/src/execution/generic.rs': '',
                    },
                    entry,
                );
                assert.equal(accepted.errors, '');
            });
        },
        pinnedState: () => {
            test('pinned state fields and mutable getters block while output records stay independent', async () => {
                const entry = [{ file: 'analysis/src/execution.rs' }];
                const owner = {
                    path: 'crates/archlens-analysis/src/execution/values.rs',
                    item: 'execution::values::ValueState',
                };
                const base = {
                    'analysis/src/lib.rs': 'mod execution;',
                    'analysis/src/execution.rs': 'mod values; mod delivery;',
                    'analysis/src/execution/values.rs':
                        'pub(super) struct ValueState { pub(super) returns: Vec<u8>, value: u8 } impl ValueState { fn returns_mut(&mut self) -> &mut Vec<u8> { &mut self.returns } }',
                    'analysis/src/execution/delivery.rs': '',
                };
                const blocked = await familyFindings(base, entry, [owner]);
                assert.match(blocked.errors, /ValueState field returns is pub\(super\)/);
                assert.match(blocked.errors, /method returns_mut returns mutable state/);

                const wrappedMut = await familyFindings(
                    {
                        ...base,
                        'analysis/src/execution/values.rs':
                            'pub(super) struct ValueState { returns: Vec<u8> } impl ValueState { fn opt_mut(&mut self) -> Option<&mut Vec<u8>> { Some(&mut self.returns) } }',
                    },
                    entry,
                    [owner],
                );
                assert.match(wrappedMut.errors, /method opt_mut returns mutable state/);

                const privateState = {
                    ...base,
                    'analysis/src/execution/values.rs':
                        'pub(super) struct ValueState { returns: Vec<u8> } impl ValueState { fn record_return(&mut self, value: u8) { self.returns.push(value); } fn chain(&mut self) -> &mut Self { self } fn write_into(&self, out: &mut Vec<u8>) -> &mut Vec<u8> { out } #[cfg(test)] fn test_mut(&mut self) -> &mut Vec<u8> { &mut self.returns } } pub struct Output { pub returns: Vec<u8> }',
                    'analysis/src/execution/delivery.rs':
                        'fn merge(left: &mut super::values::ValueState, right: &mut super::values::ValueState) {}',
                };
                const inspected = await familyFindings(privateState, entry, [owner]);
                assert.equal(inspected.errors, '');
                assert.match(
                    inspected.inspections.join('\n'),
                    /inspect merge with 2 mutable parameters for execution::values::ValueState/,
                );
            });
            registerExtensionNormaliserIdentityTest(test, assert, familyFindings);
        },
    };
};

function registerExtensionNormaliserIdentityTest(test, assert, familyFindings) {
    test('ExtensionNormaliser identity catches every visible domain state field', async () => {
        const owner = {
            path: 'crates/archlens-analysis/src/extension_normaliser.rs',
            item: 'extension_normaliser::ExtensionNormaliser',
        };
        const fields = ['entities', 'relations', 'limits', 'limit_scopes', 'seen_entities', 'seen_relations', 'domain'];
        const declarations = fields.map((field) => 'pub(super) ' + field + ': usize').join(', ');
        const blocked = await familyFindings(
            {
                'analysis/src/lib.rs': 'mod extension_normaliser;',
                'analysis/src/extension_normaliser.rs':
                    'pub(crate) struct ExtensionNormaliser<D> { ' + declarations + ' }',
            },
            [{ file: 'analysis/src/lib.rs' }],
            [owner],
        );
        for (const field of fields)
            assert.ok(
                blocked.errors.includes(`extension_normaliser::ExtensionNormaliser field ${field} is pub(super)`),
                blocked.errors,
            );
    });
}
