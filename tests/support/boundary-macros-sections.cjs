'use strict';

function registerBoundaryMacroSectionTests(test, fixture) {
    const { assert, findings, sections, reportSections, renderSections, sources } = fixture;

    test('all three section consumers use their callback and renderer children are mounted', async (t) => {
        assert.equal(await findings(t), '');
        for (const file of [sections, reportSections, renderSections]) {
            const missingCall = sources[file].replace(
                /(?:(?:archlens_report_model|crate)::)?with_sections!\(sections\);/,
                '',
            );
            const errors = await findings(t, { [file]: missingCall });
            assert.ok(errors.includes('crates/archlens-' + file + ': invoke sections! through'));
        }
        const missingRendererChild = await findings(t, { 'report-render/src/sections/bars/mod.rs': null });
        assert.match(
            missingRendererChild,
            /report-render\/src\/sections\/mod\.rs: supply report-render\/src\/sections\/bars\/mod\.rs and mount it through the registry/,
        );
        const wrongModelPath = await findings(t, {
            'report-model/src/sections/bars/model.rs': null,
            'report-model/src/sections/bars/mod.rs': 'pub(super) mod model;',
        });
        assert.match(
            wrongModelPath,
            /report-model\/src\/sections\/mod\.rs: supply report-model\/src\/sections\/bars\/model\.rs and mount it through the registry/,
        );
    });
}

module.exports = registerBoundaryMacroSectionTests;
