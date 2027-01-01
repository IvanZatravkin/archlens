'use strict';

const { checkSource, production } = require('../../scripts/rust-boundaries/dispatch.cjs');

function registerRegistrySectionTests(test, fixture) {
    const { assert, sources, findings } = fixture;
    return {
        renderBarExports: () => {
            test('the renderer owns typed bar exports while typed ledger reads remain allowed', async (t) => {
                assert.equal(await findings(t), '');
                const directModule = await findings(t, {
                    'report-render/src/lib.rs': sources['report-render/src/lib.rs'] + ' use sections::bars;',
                });
                assert.match(directModule, /keep feature modules private/);

                const missingExport = await findings(t, {
                    'report-render/src/lib.rs': sources['report-render/src/lib.rs'].replace('render_bar_ledger, ', ''),
                });
                assert.match(missingExport, /re-export the named typed bar render entry render_bar_ledger/);

                const wrongSignature = await findings(t, {
                    [fixture.renderSections]: sources[fixture.renderSections].replace(
                        'render_bar_html(picture: &BarPicture)',
                        'render_bar_html(picture: &str)',
                    ),
                });
                assert.match(wrongSignature, /sections\/mod\.rs: keep render_bar_html typed over &BarPicture/);

                const missingMixedImport = await findings(t, {
                    'report/src/sections/bars/check.rs': sources['report/src/sections/bars/check.rs'].replace(
                        'render_bar_ledger, render_bar_text',
                        'render_bar_ledger',
                    ),
                });
                assert.match(
                    missingMixedImport,
                    /bars\/check\.rs: mixed bar tests must import their named render operations/,
                );
            });
        },
        sectionReadIdentity: () => {
            test('section key checks distinguish typed ledger reads from document reads', () => {
                const list = {
                    name: 'sections',
                    file: 'report-model/src/sections/mod.rs',
                    modFile: 'report-model/src/sections/mod.rs',
                    definitionFiles: [
                        'report-model/src/sections/mod.rs',
                        'report/src/sections/mod.rs',
                        'report-render/src/sections/mod.rs',
                    ],
                    modules: new Set(['bars']),
                    keys: new Map([['barPicture', 'bars']]),
                    fields: new Map([['bar_picture', 'bars']]),
                    variants: new Set(['Bars']),
                };
                const ledgerErrors = [];
                checkSource(
                    'report-render/src/sections/mod.rs',
                    production('fn ledger() { writer.ledger.entries.get("barPicture"); }'),
                    [list],
                    (error) => ledgerErrors.push(error),
                );
                assert.deepEqual(ledgerErrors, []);

                const documentErrors = [];
                checkSource(
                    'report-render/src/sections/mod.rs',
                    production('fn check(doc: Doc) { doc.root.get("barPicture"); }'),
                    [list],
                    (file, message) => documentErrors.push(file + ': ' + message),
                );
                assert.match(documentErrors.join('\n'), /direct section read, use report::sections/);
            });
        },
    };
}

module.exports = registerRegistrySectionTests;
