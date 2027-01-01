'use strict';

const { execFileSync } = require('node:child_process');
const { runParts } = require('./check-fast.cjs');

const env = { ...process.env, CARGO_BUILD_JOBS: '3', CARGO_INCREMENTAL: '1', CARGO_PROFILE_DEV_DEBUG: '0' };
function run(command, ...args) {
    execFileSync(command, args, { stdio: 'inherit', env });
}

function testParts(name, scope, ...options) {
    const args = ['test', ...scope, '--locked', '--offline', '--no-fail-fast'];
    return [
        { label: `${name} compile`, action: () => run('cargo', ...args, '--no-run') },
        {
            label: `${name} tests`,
            after: [`${name} compile`],
            action: () => run('cargo', ...args, '--', '--test-threads=3', ...options),
        },
    ];
}

async function runRustChecks({ log = console.log } = {}) {
    const parts = [
        { label: 'build', action: () => run(process.execPath, 'scripts/check-fast.cjs', '--build') },
        { label: 'cargo fmt', action: () => run('cargo', 'fmt', '--all', '--', '--check') },
        {
            label: 'cargo clippy',
            action: () =>
                run(
                    'cargo',
                    'clippy',
                    '--workspace',
                    '--all-targets',
                    '--locked',
                    '--offline',
                    '--',
                    '-D',
                    'warnings',
                    '-D',
                    'clippy::too_many_lines',
                ),
        },
        {
            label: 'replay all-features clippy',
            action: () =>
                run(
                    'cargo',
                    'clippy',
                    '-p',
                    'archlens-replay',
                    '--all-features',
                    '--all-targets',
                    '--locked',
                    '--offline',
                    '--',
                    '-D',
                    'warnings',
                    '-D',
                    'clippy::too_many_lines',
                ),
        },
        {
            label: 'Rust boundary check',
            action: () => run(process.execPath, 'scripts/check-rust-boundaries.cjs'),
        },
        {
            label: 'cargo check',
            action: () =>
                run(
                    'cargo',
                    'check',
                    '-p',
                    'archlens-replay',
                    '--all-features',
                    '--all-targets',
                    '--locked',
                    '--offline',
                ),
        },
        ...testParts('workspace', ['--workspace', '--exclude', 'archlens-replay']),
        ...testParts(
            'replay',
            ['--profile', 'replay', '-p', 'archlens-replay', '--features', 'archlens-replay/pictures-render'],
            '--show-output',
        ),
    ];
    const result = await runParts(parts, { concurrency: 1, log });
    log(`check:rust ${result.passed ? 'passed' : 'failed'}`);
    return result.passed;
}

module.exports = { runRustChecks };

if (require.main === module) {
    runRustChecks().then(
        (passed) => {
            process.exitCode = passed ? 0 : 1;
        },
        (error) => {
            console.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        },
    );
}
