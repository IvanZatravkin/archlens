const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const { createRequire, syncBuiltinESMExports } = require('node:module');
const path = require('node:path');
const { VIRTUAL_ROOT } = require('arch-engine/snapshot');

function pinnedPackage(owner, specifier, name) {
    const file = createRequire(owner).resolve(specifier + '/package.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, '7.1.2');
    return file;
}

// Resolve both packages independently of the host under test. The sync client enables
// external code only with --runExternalCode, so the argument vector must match in full.
function compilerLaunch(pipe) {
    const compiler = pinnedPackage(require.resolve('arch-engine/querying'), 'typescript7', 'typescript');
    const name = '@typescript/typescript-' + process.platform + '-' + process.arch;
    const native = pinnedPackage(compiler, name, name);
    const windows = process.platform === 'win32';
    const executable = path.join(path.dirname(native), 'lib', windows ? 'tsc.exe' : 'tsc');
    assert(fs.statSync(executable).isFile());
    const args = [
        '--api',
        '--cwd',
        VIRTUAL_ROOT,
        '--useCaseSensitiveFileNames=true',
        '--callbacks=realpath:identity,stat:fakeStat,writeFile:error,removeFile:error,readFile,fileExists,directoryExists,getAccessibleEntries',
    ];
    if (windows) {
        const prefix = '\\\\.\\pipe\\typescript-sync-' + process.pid + '-';
        assert(typeof pipe === 'string' && pipe.startsWith(prefix), 'Unexpected compiler pipe');
        assert.match(pipe.slice(prefix.length), /^[0-9a-f]{32}$/, 'Unexpected compiler pipe');
        args.push('--pipe', pipe);
        return [executable, args, { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true }];
    }
    return [executable, args, { stdio: ['pipe', 'pipe', 'inherit'] }];
}

function withCompilerOnly(collect, forward = cp.spawn) {
    let attempts = 0;
    let child;
    const deny = () => {
        attempts++;
        assert.fail('Unexpected child process API');
    };
    const hooks = {
        exec: deny,
        execFile: deny,
        execFileSync: deny,
        execSync: deny,
        fork: deny,
        spawnSync: deny,
        spawn(...invocation) {
            assert.equal(++attempts, 1, 'Unexpected second compiler launch');
            const expected = compilerLaunch(invocation[1]?.[6]);
            assert.deepEqual(invocation, expected, 'Unexpected compiler invocation');
            child = forward(...expected);
            return child;
        },
    };
    const originals = Object.fromEntries(Object.keys(hooks).map((key) => [key, cp[key]]));
    try {
        Object.assign(cp, hooks);
        syncBuiltinESMExports();
        const result = collect();
        assert.equal(attempts, 1);
        assert(child);
        return result;
    } finally {
        Object.assign(cp, originals);
        syncBuiltinESMExports();
        if (child && child.exitCode === null && child.signalCode === null) child.kill();
    }
}

module.exports = { compilerLaunch, withCompilerOnly };
