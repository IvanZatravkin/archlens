'use strict';

const { checkDispatch } = require('../../scripts/rust-boundaries/registry-dispatch.cjs');

function registerRegistryOwnerTests(test, fixture) {
    const { assert, sources, findings } = fixture;
    return {
        movedInputOwners: () => {
            test('runtime records and measured review fields stay with their moved owners', async (t) => {
                assert.equal(await findings(t), '');
                const missingCoreRecords = await findings(t, { 'core/src/runtime/model.rs': null });
                assert.match(
                    missingCoreRecords,
                    /core\/src\/runtime\/mod\.rs: declare shared input contract pub mod model/,
                );
                const missingProfile = await findings(t, { 'runtime/src/runtime/profile.rs': null });
                assert.match(
                    missingProfile,
                    /runtime\/src\/runtime\/mod\.rs: declare shared input contract pub mod profile/,
                );

                const emptyLists = Object.fromEntries(
                    ['languages', 'commands', 'sections', 'steps'].map((name) => [name, { entries: [] }]),
                );
                const formatList = {
                    entries: [],
                    file: 'inputs/src/formats/mod.rs',
                    modFile: 'inputs/src/formats/mod.rs',
                    dir: 'inputs/src/formats',
                };
                const dispatchErrors = (file, code) => {
                    const errors = [];
                    checkDispatch(file, code, { ...emptyLists, formats: formatList }, (path, message) =>
                        errors.push(path + ': ' + message),
                    );
                    return errors.join('\n');
                };
                assert.equal(
                    dispatchErrors(
                        'review/src/review_bundle.rs',
                        'archlens_core::with_input_formats!(measured new_review);',
                    ),
                    '',
                );
                assert.match(
                    dispatchErrors('review/src/review_bundle.rs', ''),
                    /review\/src\/review_bundle\.rs: derive measured fields with archlens_core::with_input_formats!\(measured new_review\)/,
                );
                assert.match(
                    dispatchErrors(
                        'core/src/review_bundle.rs',
                        'crate::format_list::with_formats!(measured measured_inputs); crate::format_list::with_formats!(measured new_review);',
                    ),
                    /core\/src\/review_bundle\.rs: derive measured new_review in review\/src\/review_bundle\.rs/,
                );

                const reviewViewsFile = 'core/src/model/review.rs';
                const reviewViewsCallback = 'crate::format_list::with_formats!(measured review_views);';
                const reviewViewsSource = sources[reviewViewsFile];
                assert.equal(dispatchErrors(reviewViewsFile, reviewViewsSource), '');
                assert.equal(
                    dispatchErrors(reviewViewsFile, reviewViewsSource.replace(reviewViewsCallback, '')),
                    reviewViewsFile + ': derive measured fields with format_list::with_formats!(measured review_views)',
                );
            });
        },
    };
}

module.exports = registerRegistryOwnerTests;
