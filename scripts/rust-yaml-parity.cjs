#!/usr/bin/env node
'use strict';
/**
 * Every .yaml and .yml file of the six captures and of this repository, read by yaml 2.9.1 as the
 * report command reads it and by `archlens_core::yaml`: the verdict and the JSON text of the value,
 * key order included, must be equal. Exits 1 on any difference.
 *
 *   node scripts/rust-yaml-parity.cjs <archlens-replay binary>
 *
 * Captured files are data. They are copied to a temporary folder for the Rust side and removed.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parse } = require('yaml');

const ROOT = path.resolve(__dirname, '..');
const INPUTS =
    process.env.ARCHLENS_CAPTURE_INPUTS ||
    (process.env.ARCHLENS_SLICE1_NOTES ? path.join(process.env.ARCHLENS_SLICE1_NOTES, 'inputs') : null);
const CAPTURES = (process.env.ARCHLENS_CAPTURES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
const isYaml = (file) => /\.ya?ml$/i.test(file);
const MAX_OUTPUT = 1 << 30;

function typescript(text) {
    try {
        const value = parse(text, { schema: 'core', maxAliasCount: 0, prettyErrors: true, logLevel: 'error' });
        return { ok: true, value: JSON.stringify(value) ?? 'null' };
    } catch (error) {
        return { ok: false, error: error.message };
    }
}

function capturedFiles() {
    if (!INPUTS || !CAPTURES.length) {
        throw new Error('Set ARCHLENS_CAPTURE_INPUTS (or ARCHLENS_SLICE1_NOTES) and ARCHLENS_CAPTURES.');
    }
    return CAPTURES.flatMap((ref) => {
        const { files } = JSON.parse(fs.readFileSync(path.join(INPUTS, `${ref}.json`), 'utf8')).snapshot;
        return Object.keys(files)
            .filter(isYaml)
            .map((file) => ({ where: 'captures', name: `${ref}:${file}`, text: files[file] }));
    });
}

function repositoryFiles() {
    const listed = execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: MAX_OUTPUT,
    });
    return listed
        .split('\0')
        .filter((file) => isYaml(file) && fs.existsSync(path.join(ROOT, file)))
        .map((file) => ({ where: 'repository', name: file, text: fs.readFileSync(path.join(ROOT, file), 'utf8') }));
}

/** The Rust answer for each distinct text. */
function rust(binary, texts) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-yaml-'));
    try {
        const paths = texts.map((text, i) => {
            const file = path.join(folder, `${i}.yaml`);
            fs.writeFileSync(file, text);
            return file;
        });
        const list = path.join(folder, 'list');
        fs.writeFileSync(list, paths.join('\n'));
        const output = execFileSync(binary, ['yaml-files', '--list', list], {
            encoding: 'utf8',
            maxBuffer: MAX_OUTPUT,
        });
        const answers = output
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line));
        if (answers.length !== texts.length) throw new Error(`${answers.length} answers for ${texts.length} files`);
        return new Map(texts.map((text, i) => [text, answers[i]]));
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
}

const binary = process.argv[2];
if (!binary) throw new Error('Give the archlens-replay binary.');
const files = [...capturedFiles(), ...repositoryFiles()];
const count = (where) => files.filter((file) => file.where === where).length;
if (!count('captures') || !count('repository')) throw new Error('A population is empty: nothing was compared.');

const texts = [...new Set(files.map((file) => file.text))];
const answers = rust(path.resolve(binary), texts);
const expected = new Map(texts.map((text) => [text, typescript(text)]));
let differences = 0;
for (const { name, text } of files) {
    const [ts, rs] = [expected.get(text), answers.get(text)];
    if (ts.ok !== rs.ok) {
        const refused = ts.ok ? rs : ts;
        console.log(`DIFF ${name}: ${ts.ok ? 'Rust' : 'TypeScript'} refuses: ${refused.error.split('\n')[0]}`);
    } else if (ts.ok && ts.value !== rs.value) {
        let at = 0;
        while (ts.value[at] === rs.value[at]) at += 1;
        // The offset only: a captured line stays out of any log that may be kept.
        console.log(`DIFF ${name}: values differ from JSON offset ${at}`);
    } else if (!ts.ok && ts.error !== rs.error) {
        console.log(`DIFF ${name}: both refuse, with different messages`);
    } else {
        continue;
    }
    differences += 1;
}
const refused = files.filter((file) => !expected.get(file.text).ok).length;
console.log(
    `yaml parity: ${count('captures')} capture files, ${count('repository')} repository files, ` +
        `${texts.length} distinct texts, ${refused} refused by TypeScript, ${differences} differences`,
);
process.exitCode = differences ? 1 : 0;
