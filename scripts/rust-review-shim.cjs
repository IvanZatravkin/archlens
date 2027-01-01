/**
 * Preload that sends the existing tests' `archlens-review` and `archlens-serve` runs to the Rust binary, so that no
 * test file changes. Each replaced run, and each run left on Node, is written to the file ARCHLENS_SHIM_LOG names.
 */
'use strict';
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DIST = path.resolve(__dirname, '../dist/cli');
const COMMANDS = new Map(['review', 'serve'].map((name) => [path.join(DIST, `${name}.js`), name]));

/** `[binary, args]` for a Node run of one of the two commands, or undefined to leave it alone. */
function replaced(command, args, binary, log) {
    if (command !== process.execPath && command !== 'node') return undefined;
    const at = args.findIndex((arg) => COMMANDS.has(path.resolve(String(arg))));
    if (at < 0) return undefined;
    const name = COMMANDS.get(path.resolve(String(args[at])));
    // A preload before the script reaches into the JavaScript itself, which the binary does not run.
    const kept = args.slice(0, at).some((arg) => /^(--require|-r)(=|$)/.test(String(arg)));
    log(`${kept ? 'left on Node' : 'replaced'}\t${name}`);
    return kept ? undefined : [binary, [name, ...args.slice(at + 1)]];
}

const { ARCHLENS_SHIM_LOG: file, ARCHLENS_SHIM_BINARY: binary } = process.env;
if (file && binary) {
    const log = (line) => fs.appendFileSync(file, `${line}\n`);
    for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
        const original = childProcess[method];
        childProcess[method] = function (command, args, ...rest) {
            const to = Array.isArray(args) ? replaced(command, args, binary, log) : undefined;
            return to ? original.call(this, to[0], to[1], ...rest) : original.call(this, command, args, ...rest);
        };
    }
}

module.exports = { replaced };
