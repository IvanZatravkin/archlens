#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { selectSourceFiles, listTrackedAndUnignored } = require('./source-size/population.cjs');
const { createRustCounter } = require('./source-size/rust.cjs');
const { createTypeScriptCounter } = require('./source-size/typescript.cjs');
const { countShell } = require('./source-size/shell.cjs');
const { countPython } = require('./source-size/python.cjs');
const { loadFrozen } = require('./source-size/frozen.cjs');
const { FILE_LIMIT, FUNCTION_LIMIT, TS7_DATA_PATH, fileFinding, functionFinding } = require('./source-size/limits.cjs');

const ROOT = path.resolve(__dirname, '..');

function measurement(records, exception) {
    const byLanguage = {};
    const functionsByLanguage = {};
    const overFiles = [];
    const overFunctions = [];
    for (const record of records) {
        byLanguage[record.language] = (byLanguage[record.language] ?? 0) + 1;
        if (record.lines > FILE_LIMIT) {
            overFiles.push({ path: record.path, lines: record.lines, limit: FILE_LIMIT });
        }
        for (const fn of record.functions ?? []) {
            functionsByLanguage[record.language] = (functionsByLanguage[record.language] ?? 0) + 1;
            if (fn.lines > FUNCTION_LIMIT) {
                overFunctions.push({ path: record.path, ...fn, limit: FUNCTION_LIMIT });
            }
        }
    }
    return {
        files: records.length,
        byLanguage,
        functionsByLanguage,
        overFiles,
        overFunctions,
        dataException: exception,
    };
}

async function census(root) {
    const frozen = loadFrozen(root);
    const paths = presentFiles(root, listTrackedAndUnignored(root));
    const files = selectSourceFiles(paths, {
        frozenPaths: frozen,
        readFirstLine: (relative) => fs.readFileSync(path.join(root, relative), 'utf8').split(/\r?\n/, 1)[0],
    });
    const records = [];
    const rust = files.some((file) => file.language === 'rust') ? await createRustCounter() : undefined;
    const typescript = files.some((file) => ['javascript', 'typescript'].includes(file.language))
        ? createTypeScriptCounter()
        : undefined;
    let exception = { path: TS7_DATA_PATH, status: 'missing' };
    try {
        for (const file of files) {
            const source = fs.readFileSync(path.join(root, file.path), 'utf8');
            let result;
            if (file.language === 'rust') result = rust.count(source, file.path);
            else if (file.language === 'javascript' || file.language === 'typescript') {
                result = typescript.count(source, file.path);
            } else if (file.language === 'python') result = countPython(source, file.path);
            else if (file.language === 'shell') result = countShell(source, file.path);
            else throw new Error(file.path + ': unhandled source language ' + file.language);
            records.push({ path: file.path, language: file.language, ...result });
        }
        const table = records.find((record) => record.path === TS7_DATA_PATH);
        if (table) {
            if (!table.dataOnly) exception = { path: TS7_DATA_PATH, status: 'invalid', lines: table.lines };
            else if (table.lines <= FILE_LIMIT)
                exception = { path: TS7_DATA_PATH, status: 'stale', lines: table.lines };
            else exception = { path: TS7_DATA_PATH, status: 'active', lines: table.lines };
        }
        return { records, exception };
    } finally {
        rust?.close();
        typescript?.close();
    }
}

function isWithinRoot(root, candidate) {
    const fromRoot = path.relative(root, candidate);
    return (
        fromRoot === '' || (fromRoot !== '..' && !fromRoot.startsWith('..' + path.sep) && !path.isAbsolute(fromRoot))
    );
}

function resolveInsideRoot(root, filename, relative, description) {
    let resolved;
    try {
        resolved = fs.realpathSync(filename);
    } catch (error) {
        throw new Error(relative + ': cannot inspect ' + description + ': ' + error.message, { cause: error });
    }
    if (!isWithinRoot(root, resolved)) {
        throw new Error(relative + ': ' + description + ' escapes root');
    }
}

function presentFiles(root, paths) {
    const absoluteRoot = path.resolve(root);
    const realRoot = fs.realpathSync(root);
    const present = [];
    for (const relative of paths) {
        const filename = path.resolve(root, relative);
        if (!isWithinRoot(absoluteRoot, filename)) {
            throw new Error(relative + ': source path escapes root');
        }
        let stat;
        try {
            stat = fs.lstatSync(filename);
        } catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
        }
        if (stat.isSymbolicLink()) {
            resolveInsideRoot(realRoot, filename, relative, 'symlink target');
            continue;
        }
        if (stat.isDirectory()) continue;
        if (!stat.isFile()) {
            throw new Error(relative + ': source candidates must be regular files');
        }
        resolveInsideRoot(realRoot, filename, relative, 'source path');
        present.push(relative);
    }
    return present;
}

function gate(records, exception) {
    const findings = [];
    for (const record of records) {
        if (record.path === TS7_DATA_PATH) {
            if (exception.status !== 'active') {
                findings.push(
                    record.path +
                        ': data-only exception is ' +
                        exception.status +
                        '; it must remain over ' +
                        FILE_LIMIT +
                        ' lines and contain only the ordered include_str! table.',
                );
            }
        } else {
            const issue = fileFinding(record.path, record.lines, record.language);
            if (issue) findings.push(issue);
        }
        for (const fn of record.functions ?? []) {
            const issue = functionFinding(record.path, fn);
            if (issue) findings.push(issue);
        }
    }
    if (exception.status === 'missing') {
        findings.push(TS7_DATA_PATH + ': data-only exception entry is stale because its path is missing.');
    }
    return findings;
}

async function run(argv = process.argv.slice(2), root = ROOT) {
    if (argv.some((arg) => arg !== '--measure') || argv.length > 1) {
        throw new Error('usage: node scripts/check-source-size.cjs [--measure]');
    }
    const measured = await census(root);
    if (argv.includes('--measure')) {
        console.log(JSON.stringify(measurement(measured.records, measured.exception), null, 2));
        return 0;
    }
    const findings = gate(measured.records, measured.exception);
    if (findings.length) {
        for (const finding of findings) console.error('[source-size] FAIL: ' + finding);
        return 1;
    }
    console.log(
        '[source-size] PASS: ' +
            measured.records.length +
            ' authored source files; file limit ' +
            FILE_LIMIT +
            ', script function limit ' +
            FUNCTION_LIMIT +
            '.',
    );
    return 0;
}

if (require.main === module) {
    run()
        .then((status) => {
            process.exitCode = status;
        })
        .catch((error) => {
            console.error('[source-size] FAIL: ' + (error.stack ?? String(error)));
            process.exitCode = 1;
        });
}

module.exports = { census, gate, measurement, presentFiles, run };
