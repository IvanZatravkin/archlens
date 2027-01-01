'use strict';

function registerRegistryMacroTests(test, fixture) {
    const { assert, pictureCycleFindings, withRustSources, modules, prepareReferences, resolvePath, reportUnresolved } =
        fixture;
    return {
        viewsMacroReexports: () => {
            test('views macro re-exports resolve through the modules named by its definition', async () => {
                const result = await pictureCycleFindings({
                    'pictures/src/lib.rs': '#[macro_use] mod registry;\npub mod views;\npub mod render;',
                    'pictures/src/registry.rs': [
                        'macro_rules! replay { ($($part:ident::$func:ident() -> $out:ty;)+) => { macro_rules! export_replay { ($owner:ident) => { $(pub fn $func() -> $out { $owner::$part::$func() })+ }; } pub(super) use export_replay; }; }',
                        'macro_rules! views { ($($module:ident $variant:ident $id:literal,)+) => { pub mod types { $(pub use super::$module::types::*;)+ } $($module::export_replay!($module);)+ }; }',
                    ].join('\n'),
                    'pictures/src/views/mod.rs': 'mod component; views! { component Component "component", }',
                    'pictures/src/views/component/mod.rs':
                        'pub(super) mod engine; pub(super) mod types; replay! { engine::draw() -> (); }',
                    'pictures/src/views/component/engine.rs': 'pub fn draw() {}',
                    'pictures/src/views/component/types.rs':
                        'pub struct Payload; pub fn back(_: crate::render::Rendered) {}',
                    'pictures/src/render.rs':
                        'pub struct Rendered; use crate::views::types::Payload; use crate::views::draw; pub fn render(_: Payload) { draw(); }',
                });
                assert.match(result, /production module cycle views -> render -> views/);
                assert.doesNotMatch(result, /no declaration here/);
            });
        },
        formatHookExports: () => {
            test('format hook exports and delegated safe macros resolve from their definitions', async () => {
                const files = new Map([
                    ['core/src/lib.rs', 'mod format_list;'],
                    [
                        'core/src/format_list.rs',
                        '#[macro_export] macro_rules! with_input_formats { (registry $emit:ident) => { $emit! { test_results TestResults results "test-results" Bytes All Hard [] + Mappings, git_history GitHistory history "git-history" Bytes Last Hard [] + Warnings, } }; (packing $emit:ident) => { $emit! { } }; }',
                    ],
                    ['inputs/src/lib.rs', 'mod formats;'],
                    [
                        'inputs/src/formats/mod.rs',
                        'mod git_history; mod test_results; macro_rules! register_formats { ($($module:ident $variant:ident $field:ident $id:literal $source:ident $slot:ident $policy:ident $(+ $hook:ident)?,)+) => { $(register_formats!(@hook $hook $module);)? }; (@hook Mappings $module:ident) => { pub use $module::TestMappingPayload; }; (@hook Warnings $module:ident) => { pub use $module::accepted_history_warnings; }; } macro_rules! pack_inputs { ($head:ident) => { pub fn from_bundles() {} }; } archlens_core::with_input_formats!(registry register_formats); archlens_core::with_input_formats!(packing pack_inputs);',
                    ],
                    ['inputs/src/formats/test_results/mod.rs', 'mod mappings; pub use mappings::TestMappingPayload;'],
                    ['inputs/src/formats/test_results/mappings.rs', 'pub struct TestMappingPayload;'],
                    ['inputs/src/formats/git_history/mod.rs', 'pub fn accepted_history_warnings() {}'],
                ]);
                const errors = [];
                await withRustSources(files, (read) => {
                    const fail = (file, message) => errors.push(file + ': ' + message);
                    const core = modules('core', files, read, {}, fail, [{ file: 'core/src/lib.rs' }]);
                    const inputs = modules(
                        'inputs',
                        files,
                        read,
                        {
                            formats: {
                                entries: [
                                    { module: 'test_results', hook: 'Mappings' },
                                    { module: 'git_history', hook: 'Warnings' },
                                ],
                                modFile: 'inputs/src/formats/mod.rs',
                            },
                        },
                        fail,
                        [{ file: 'inputs/src/lib.rs' }],
                    );
                    inputs.rootModules[0].externalCrates = new Set(['archlens_core']);
                    const tree = [...core, ...inputs];
                    prepareReferences(tree);
                    const root = inputs.rootModules[0];
                    for (const name of ['TestMappingPayload', 'accepted_history_warnings', 'from_bundles'])
                        assert.equal(resolvePath(root, root, ['crate', 'formats', name]).kind, 'item', name);
                    reportUnresolved(tree, fail);
                });
                assert.equal(errors.join('\n'), '');
            });
        },
    };
}

module.exports = registerRegistryMacroTests;
