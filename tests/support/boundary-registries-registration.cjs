'use strict';

function registerRegistryRegistrationTests(test, fixture) {
    const { assert, sources, findings } = fixture;
    return {
        registeredTestsProvider: () => {
            test('views and the registered tests evidence provider join the shared source population', async (t) => {
                assert.equal(await findings(t), '');
                const errors = await findings(t, { 'pictures/src/views/orphan/mod.rs': '' });
                assert.match(
                    errors,
                    /pictures\/src\/views\/orphan: remove this free registry directory or register it once in pictures\/src\/views\/mod\.rs/,
                );
                assert.match(errors, /orphan production source file/);
            });
        },
        sectionDispatchMount: () => {
            test('an unrelated file cannot take the section dispatch mount or expose its children', async (t) => {
                const file = 'report/src/sections/mod.rs';
                const body = sources[file];
                assert.match(
                    await findings(t, { 'report/src/lib.rs': 'mod model; mod sections; mod text;' }),
                    /lib.rs: mount pub mod sections/,
                );
                assert.match(
                    await findings(t, { [file]: body.replace('sections!', 'other!') }),
                    /sections\/mod.rs: invoke sections!/,
                );
                const exposed = await findings(t, {
                    [file]: body.replace('mod frame;', 'pub mod frame;'),
                    [fixture.sections]: sources[fixture.sections].replace('pub(super) mod model', 'pub mod model'),
                });
                assert.match(exposed, /sections\/mod.rs: .*private declarations/);
                assert.match(
                    exposed,
                    /report-model\/src\/sections\/mod\.rs: mount each sections entry as mod <name> \{ pub\(super\) mod model; \}/,
                );
                assert.match(
                    await findings(t, {
                        'report-render/src/lib.rs': sources['report-render/src/lib.rs'].replace(
                            'mod sections;',
                            'pub mod sections;',
                        ),
                    }),
                    /report-render\/src\/lib\.rs: mount mod sections from report-render\/src\/sections\/mod\.rs/,
                );
            });
        },
    };
}

module.exports = registerRegistryRegistrationTests;
