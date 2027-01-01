'use strict';

function registerBoundaryMacroDispatchTests(test, fixture) {
    const { assert, sources, findings, languages, commands } = fixture;

    test('language and step registrations reject duplicate identifiers', async (t) => {
        assert.equal(await findings(t), '');
        const duplicateLanguage = sources[languages].replace(
            'python Python(TABLE) => DISPATCH,',
            'python Rust(TABLE) => DISPATCH,',
        );
        assert.match(
            await findings(t, { [languages]: duplicateLanguage }),
            /types\/src\/languages\/mod\.rs: use a unique variant in languages! for Rust/,
        );
        const duplicateStep = sources['query/src/query/steps/mod.rs'].replace(
            'limit Limit "limit",',
            'limit Limit "limit", limit Lookup "lookup",',
        );
        assert.match(
            await findings(t, { 'query/src/query/steps/mod.rs': duplicateStep }),
            /query\/src\/query\/steps\/mod\.rs: use a unique module in steps! for limit/,
        );
    });

    test('generated language dispatch passes and parallel dispatch is rejected', async (t) => {
        assert.equal(await findings(t), '');
        const parallel = await findings(t, {
            'lang-syntax/src/lib.rs': [
                'pub mod languages;',
                'fn alternate(language: archlens_types::languages::TreeSitterLanguage) {',
                'match language { archlens_types::languages::TreeSitterLanguage::Rust => (), _ => (), }',
                '}',
            ].join(' '),
        });
        assert.match(
            parallel,
            /lang-syntax\/src\/lib\.rs: remove secondary languages dispatch, use language_by_id via types\/src\/languages\/mod\.rs/,
        );
    });

    test('generated command dispatch stays exhaustive and callers use the registered lookup', async (t) => {
        assert.equal(await findings(t), '');
        const incomplete = sources[commands].replace(
            '$(Self::$variant => $module::run(),)+ } }',
            '$(Self::$variant => $module::run(),)+ _ => () } }',
        );
        assert.ok(incomplete !== sources[commands]);
        assert.match(
            await findings(t, { [commands]: incomplete }),
            /cli\/src\/commands\/mod\.rs: generate exhaustive commands! arms without a wildcard/,
        );
        assert.match(
            await findings(t, {
                'cli/src/main.rs':
                    'use archlens_cli::commands::Command; fn main() { match Command::Serve { Command::Serve => (), _ => (), } }',
            }),
            /cli\/src\/main\.rs: .*dispatch through commands::find and Command::run via cli\/src\/commands\/mod\.rs/,
        );
    });

    test('command dispatch is resolved to the CLI Command type, including import and type aliases', async (t) => {
        const local = await findings(t, {
            'replay/src/main.rs':
                'enum Command { Review } fn dispatch(command: Command) { match command { Command::Review => (), } }',
        });
        assert.doesNotMatch(local, /replay\/src\/main\.rs: .*dispatch through commands::find/);

        const recordedLiteral = await findings(t, {
            'replay/src/main.rs': 'mod review_cases; fn main() {}',
            'replay/src/review_cases.rs':
                'fn out_of_reach(name: &str, args: &[Value]) { match name { "core/html-export.renderReportHtml" if args[0] != "review" => (), _ => (), } }',
        });
        assert.doesNotMatch(recordedLiteral, /review_cases\.rs: .*secondary commands dispatch/);

        const stringDispatch = await findings(t, {
            'replay/src/main.rs': 'mod review_cases; fn main() {}',
            'replay/src/review_cases.rs': 'fn dispatch(command: &str) { match command { "review" => (), _ => (), } }',
        });
        assert.match(stringDispatch, /review_cases\.rs: .*secondary commands dispatch/);

        const imported = await findings(t, {
            'replay/src/main.rs':
                'use archlens_cli::commands::Command as CliCommand; fn dispatch(command: CliCommand) { match command { CliCommand::Review => (), } }',
        });
        assert.match(imported, /replay\/src\/main\.rs: .*dispatch through commands::find and Command::run/);

        const typeAlias = await findings(t, {
            'replay/src/main.rs':
                'type ReplayCommand = archlens_cli::commands::Command; fn dispatch(command: ReplayCommand) { match command { ReplayCommand::Review => (), } }',
        });
        assert.match(typeAlias, /replay\/src\/main\.rs: .*dispatch through commands::find and Command::run/);

        const chainedAlias = await findings(t, {
            'replay/src/main.rs':
                'use archlens_cli::commands::Command as CliCommand; type ReplayCommand = CliCommand; fn dispatch(command: ReplayCommand) { match command { ReplayCommand::Review => (), } }',
        });
        assert.match(chainedAlias, /replay\/src\/main\.rs: .*dispatch through commands::find and Command::run/);
    });
}

module.exports = registerBoundaryMacroDispatchTests;
