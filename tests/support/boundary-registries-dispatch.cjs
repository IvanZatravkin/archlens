'use strict';

function registerRegistryDispatchTests(test, fixture) {
    const { assert, sources, findings, commands, formats } = fixture;
    return {
        registrationDispatchVersion: () => {
            test('registration, dispatch and version violations identify their repair sites', async (t) => {
                const errors = await findings(t, {
                    [commands]: 'commands! { Serve => ("serve", serve); Other => ("serve", other); }',
                    'types/src/languages/orphan/mod.rs': '',
                    'cli/src/lib.rs':
                        sources['cli/src/lib.rs'] +
                        ' const HANDLERS: &[(&str, Handler)] = &[("serve", cmd_serve::run)];',
                    'cli/src/main.rs': 'fn main() { match name { "serve" => run(), _ => () } }',
                    'report/src/model.rs':
                        sources['report/src/model.rs'] +
                        ' fn supports(provider: &str) -> bool { ["rust"].contains(&provider) }',
                    'cli/src/inputs.rs': 'fn load() { let gates = bundle.gates; }',
                    'core/src/model.rs': 'formats! { gates Gates gates "gates" Bytes All Hard [], }',
                    'core/src/connectors/mod.rs': sources['core/src/connectors/mod.rs'].replace('pub mod checks;', ''),
                    [formats]:
                        sources[formats]
                            .replace('mod gates;', 'pub mod gates;')
                            .replace('packing pack_inputs', 'packing other') + ' fn pack() { let _ = head.gates; }',
                    'inputs/src/formats/load.rs': 'use crate::formats::{api::gates, Format};',
                    'inputs/src/formats/loose.rs': '',
                    'inputs/src/formats/unlisted/mod.rs': '',
                    'types/src/naga_version.rs': 'pub const NAGA_VERSION: &str = "1.2.4";',
                });
                assert.match(errors, /commands\/mod.rs: use a unique key.*serve/);
                assert.match(errors, /supply .*commands\/other.rs/);
                assert.match(
                    errors,
                    /languages\/orphan: remove this free registry directory or register it once in types\/src\/languages\/mod\.rs/,
                );
                assert.match(errors, /lib.rs: .*commands::find/);
                assert.match(errors, /main.rs: .*commands::find/);
                assert.match(errors, /model.rs: .*language_by_id/);
                assert.match(errors, /inputs.rs: .*MeasuredInputs/);
                assert.match(errors, /core\/src\/model.rs: .*only formats! list/);
                assert.match(errors, /connectors\/mod.rs: .*pub mod checks/);
                assert.match(
                    errors,
                    /formats\/mod\.rs: invoke archlens_core::with_input_formats!\(registry register_formats\) and generate private format modules/,
                );
                assert.match(errors, /formats\/mod.rs: .*packing pack_inputs/);
                assert.match(errors, /formats\/mod.rs: .*MeasuredInputs/);
                assert.match(errors, /load.rs: .*through Format/);
                assert.match(errors, /formats\/loose.rs: register/);
                assert.match(
                    errors,
                    /formats\/unlisted: remove this free registry directory or register it once in core\/src\/format_list\.rs/,
                );
                assert.match(errors, /naga_version.rs: .*1\.2\.4.*=1\.2\.3/);
            });
        },
        commandShims: () => {
            test('command shims and direct variant dispatch are rejected', async (t) => {
                const errors = await findings(t, {
                    'cli/src/cmd_serve.rs': 'pub fn run() {}',
                    'cli/src/lib.rs':
                        sources['cli/src/lib.rs'] +
                        ' mod cmd_serve { fn run() {} }' +
                        ' use crate::commands::Command::{Serve};',
                    'cli/src/main.rs':
                        'use archlens_cli::commands::Command; fn main() { let command = Command::Serve; command.run(&[]); }',
                });
                assert.match(errors, /cli\/src\/cmd_serve\.rs: remove obsolete forwarding file/);
                assert.match(errors, /lib\.rs: remove inline cmd_\* modules/);
                assert.match(errors, /lib\.rs: .*dispatch through commands::find/);
                assert.match(errors, /main\.rs: .*dispatch through commands::find/);
            });
        },
    };
}

module.exports = registerRegistryDispatchTests;
