'use strict';

module.exports = function registerResolutionMountCases(test, fixture) {
    const { assert, parseUseTree, sources, findings, familyFindings } = fixture;
    return {
        useTrees: () => {
            test('use trees retain ordinary identifiers and raw identifier names', () => {
                assert.deepEqual(parseUseTree('pub use crate::render::{ReportText, ReviewStoreError};'), [
                    { parts: ['crate', 'render', 'ReportText'], name: 'ReportText', glob: false },
                    { parts: ['crate', 'render', 'ReviewStoreError'], name: 'ReviewStoreError', glob: false },
                ]);
                assert.deepEqual(parseUseTree('pub use crate::r#type::Item as r#Named;'), [
                    { parts: ['crate', 'type', 'Item'], name: 'Named', glob: false },
                ]);
            });
        },
        pathMounts: () => {
            test('path mounts fail while ordinary private module declarations and doc strings remain valid', async (t) => {
                const errors = await findings(t, {
                    'engine/src/lib.rs': sources['engine/src/lib.rs'] + '\n#[path = "relocated.rs"] mod relocated;',
                    'engine/src/relocated.rs': '',
                });
                assert.match(errors, /lib\.rs: avoid #\[path = \.\.\.\] module bypasses/);
                assert.equal(
                    await findings(t, {
                        'engine/src/lib.rs':
                            sources['engine/src/lib.rs'] + '\n#[doc = "See path = \\"foo\\""] mod documented;',
                        'engine/src/documented.rs': '',
                    }),
                    '',
                );
                assert.equal(await findings(t), '');
            });
        },
        moduleNames: () => {
            test('numbered and catch-all module names fail while domain names, cfg(test) modules and string text pass', async (t) => {
                const errors = await findings(t, {
                    'engine/src/lib.rs':
                        sources['engine/src/lib.rs'] + '\nmod helpers; mod r#utils; mod misc; mod part1; mod part_2;',
                    'engine/src/helpers.rs': '',
                    'engine/src/utils.rs': '',
                    'engine/src/misc.rs': '',
                    'engine/src/part1.rs': '',
                    'engine/src/part_2.rs': '',
                });
                for (const name of ['helpers', 'utils', 'misc', 'part1', 'part_2'])
                    assert.match(errors, new RegExp('instead of ' + name));
                assert.equal(
                    await findings(t, {
                        'engine/src/lib.rs':
                            sources['engine/src/lib.rs'] +
                            '\nmod partitions; mod values; #[cfg(test)] mod helpers {} const LABEL: &str = "string containing helpers";',
                        'engine/src/partitions.rs': '',
                        'engine/src/values.rs': '',
                    }),
                    '',
                );
            });
        },
        qualifiedBackEdge: () => {
            test('a qualified back edge after tests closes a loop through a mounted registry child and root re-exports', async (t) => {
                const errors = await findings(t, {
                    'types/src/facts.rs':
                        sources['types/src/facts.rs'] +
                        '\n#[cfg(not(test))] fn run() { let _: crate::languages::Language; }',
                    'query/src/attach.rs': 'use crate::query; pub struct Unmeasured;',
                    'report/src/model.rs':
                        'pub use archlens_report_model::sections::Sections; pub use crate::sections::ReportSections; pub struct Report; const PROVIDER: &str = "rust";',
                    'report/src/sections/bars/mod.rs': 'pub struct Model; use crate::model::Report;',
                    'report/src/text.rs': 'pub struct Label; use crate::sections;',
                    'inputs/src/formats/gates/mod.rs': 'pub use crate::join::Facts;',
                    'inputs/src/join.rs': 'pub struct Facts; use crate::formats;',
                });
                assert.match(errors, /languages -> facts -> languages.*languages\/rust\/mod.rs:1.*facts.rs:7/);
                assert.match(errors, /attach -> query -> attach.*steps\/limit.rs/);
                assert.match(errors, /model -> sections -> model.*src\/model.rs:1.*sections\/bars\/mod.rs:1/);
                assert.match(errors, /sections -> text -> sections.*sections\/mod.rs:1.*text.rs:1/);
                assert.match(errors, /formats -> join -> formats.*formats\/gates\/mod.rs/);
            });
        },
        emptyInlineChildren: () => {
            test('empty inline public children remain mounted and resolvable at a converted entry', async () => {
                const result = await familyFindings(
                    {
                        'analysis/src/lib.rs': 'mod test_results;',
                        'analysis/src/test_results.rs': 'pub mod api {} mod child { use super::api; }',
                    },
                    [{ file: 'analysis/src/test_results.rs', publicChildren: ['api'] }],
                );
                assert.equal(result.errors, '');
            });
        },
    };
};
