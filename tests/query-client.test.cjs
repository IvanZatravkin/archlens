'use strict';

const { execFileSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const client = path.join(__dirname, '..', 'clients', 'query');
for (const name of readdirSync(client)
    .filter((file) => file.endsWith('.test.mjs'))
    .sort()) {
    require(path.join(client, name));
}

test('the batch client declarations support the erasable TypeScript example', () => {
    const compiler = path.join(path.dirname(require.resolve('typescript/package.json')), 'bin', 'tsc');
    execFileSync(
        process.execPath,
        [
            compiler,
            '--ignoreConfig',
            '--noEmit',
            '--strict',
            '--module',
            'nodenext',
            '--target',
            'es2022',
            '--types',
            'node',
            '--erasableSyntaxOnly',
            'clients/query/example.mts',
            'clients/query/index.d.mts',
        ],
        { cwd: path.join(__dirname, '..'), stdio: 'inherit' },
    );
});
