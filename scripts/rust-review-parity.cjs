#!/usr/bin/env node
'use strict';
/**
 * Whether the Rust `archlens-review` and `archlens-serve` give today's result.
 *
 *   node scripts/rust-review-parity.cjs cases [--only S1,S3]   whole commands; S7 and L1 to L5 only when named;
 *                                                               S8-serve is the server from four places and its compressed page
 *   node scripts/rust-review-parity.cjs compare <today> <rust>  two review folders
 *   node scripts/rust-review-parity.cjs writer <rust>           today reads a Rust review and writes it again
 *   node scripts/rust-review-parity.cjs calls                   calls recorded from today's tests, replayed
 *   node scripts/rust-review-parity.cjs tests                   today's tests with the Rust binary in their place
 *   node scripts/rust-review-parity.cjs --self-test             a planted fault for every check
 *
 * Exit 0 only when everything asked for ran and matched; 1 on a difference or a case that did not run.
 * Environment: ARCHLENS_REVIEW_NOTES takes the outputs of the last run; CARGO_TARGET_DIR holds the release
 * binaries, unless ARCHLENS_RUST_BIN and ARCHLENS_REPLAY_BIN name them; `cases` also needs ARCHLENS_REVIEW_SAVED,
 * and its large cases ARCHLENS_REVIEW_CAPTURES (folder) + ARCHLENS_REVIEW_MANIFEST (JSON manifest).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { spawnSync } = require('node:child_process');
const { ROOT, NOTES, BINARY, REPLAY, required, run, used, refuseStale } = require('./rust-review-run.cjs');
const { compareReviews, compareValues, printTally, newTally, fail, skipped } = require('./rust-review-compare.cjs');
const { rewriteSaved, runCase, writerCheck } = require('./rust-review-commands.cjs');
const { PORTED, TESTS, NOT_APPLICABLE } = require('./rust-review-recorder.cjs');
const { UNREAD_RULED, unreadFailures } = require('./rust-review-unread.cjs');

const SHIM_TESTS = [
    'review',
    'git-cli',
    'flows',
    'connectors',
    'runtime',
    'cli-pilot-fixes',
    'report',
    'summaries',
    'authoring-loop-speed',
    'review-tree',
];

/** Options of the two commands that no case passes, and refusals that no case provoked. */
function uncovered(argumentLists, said) {
    const faults = [];
    const passed = new Set(argumentLists.flat().map((arg) => String(arg).split('=')[0]));
    for (const file of ['src/cli/review-ts.ts', 'src/cli/serve-ts.ts']) {
        const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
        const options = /options: \{([\s\S]*?)\},?\s*\}\)/.exec(source)[1];
        for (const [, quoted, bare] of options.matchAll(/(?:'([\w-]+)'|(\w+)): \{ type:/g))
            if (file.endsWith('review-ts.ts') && !passed.has(`--${quoted ?? bare}`))
                faults.push(`no case passes --${quoted ?? bare}`);
        if (said)
            for (const [, message] of source.matchAll(/new Error\(\s*'([^']+)'/g))
                if (!said.some((text) => text.includes(message))) faults.push(`no case gives the refusal "${message}"`);
    }
    return faults;
}

const SERVE_PLACES = 'S8-serve';

async function cases(only, tally) {
    const { savedReviews, largeReview, prepare, declared } = require('./rust-review-cases/cases.cjs');
    const server = require('./rust-review-cases/server.cjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-review-cases-'));
    try {
        const usual = prepare(dir);
        const all = { ...usual, ...declared(dir) };
        const names = only ?? ['S0', SERVE_PLACES, ...Object.keys(usual)];
        const unknownName = names.filter((name) => name !== 'S0' && name !== SERVE_PLACES && !all[name]);
        if (unknownName.length) fail(tally, `no such case: ${unknownName.join(', ')}`);
        const said = [];
        if (names.includes('S0')) for (const saved of savedReviews()) await rewriteSaved(saved, tally);
        if (names.includes(SERVE_PLACES)) {
            await server.compareLocations(savedReviews()[0], path.join(dir, 'served-from'), tally);
            await server.compareLargePage(largeReview(path.join(dir, 'large-page')), tally);
        }
        for (const name of names.filter((n) => all[n])) {
            const counted = all[name].outside ? newTally() : tally;
            const { today, written } = await runCase(name, all[name], counted);
            if (counted !== tally)
                printTally(counted, (line) => console.log(`${name}, outside the pass condition | ${line}`));
            said.push(...today.map((step) => step.result.stderr));
            if (!all[name].serve) continue;
            const report = written[0];
            const missing = path.join(dir, 'no-review');
            said.push(...(await server.compareRefusals(report, missing, tally)));
            if (!fs.existsSync(BINARY)) {
                const served = `${name} served, and changes while served`;
                fail(tally, `${served}: Rust side missing: no binary at ${BINARY}`);
                skipped(tally, served, 'no Rust binary');
                continue;
            }
            await server.compareServers(report, tally);
            await server.changeWhileServed(report, path.join(dir, `${name}-served`), tally);
        }
        if (!only) {
            const lists = Object.values(usual).flatMap((spec) => spec.steps());
            for (const fault of uncovered(lists, said)) fail(tally, fault);
        }
        console.log(`cases run: ${names.join(' ')}`);
        const notRun = Object.keys(all).filter((name) => !names.includes(name));
        console.log(`declared, not run: ${notRun.join(' ') || 'none'}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** Runs a test file of this repository with `preload` in every Node process it starts. */
async function testFile(name, preload, env) {
    const file = path.join(ROOT, 'tests', `${name}.test.cjs`);
    const options = `${process.env.NODE_OPTIONS ?? ''} --require ${preload}`;
    const result = await run([process.execPath, '--test-concurrency=1', file], {
        env: { ...env, NODE_OPTIONS: options },
        timeout: 1_800_000,
    });
    console.log(`${name}: exit ${result.code}, ${used(result)}`);
    return result;
}

/** Why a test file run with the shim does not count, if it does not. */
function shimFault(name, log, code) {
    if (!log.split('\n').some((line) => line.startsWith('replaced\t')))
        return `${name}: no run reached the Rust binary`;
    if (code !== 0) return `${name}: tests failed with the Rust binary (exit ${code})`;
}

async function shimmed(tally) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-review-shim-'));
    for (const name of SHIM_TESTS) {
        if (!fs.existsSync(BINARY)) {
            fail(tally, `${name}: Rust side missing: no binary at ${BINARY}`);
            skipped(tally, name, 'no Rust binary');
            continue;
        }
        const file = path.join(dir, `${name}.log`);
        fs.writeFileSync(file, '');
        const env = { ARCHLENS_SHIM_LOG: file, ARCHLENS_SHIM_BINARY: BINARY };
        const result = await testFile(name, path.join(__dirname, 'rust-review-shim.cjs'), env);
        const log = fs.readFileSync(file, 'utf8');
        const counts = {};
        for (const line of log.split('\n').filter(Boolean)) counts[line] = (counts[line] ?? 0) + 1;
        console.log(`  ${JSON.stringify(counts)}`);
        const fault = shimFault(name, log, result.code);
        if (fault) fail(tally, `${fault}\n${result.stdout.slice(-2000)}`);
        if (fault) skipped(tally, name, 'its tests did not pass with the Rust binary');
        else tally.compared++;
    }
    fs.rmSync(dir, { recursive: true, force: true });
}

/** A Rust answer that says the arguments were not taken, so there is no output to compare. */
const UNREAD = /^(argument does not read: |overrides are not ported$)/;
const DIGESTED = 'review/stored.writeReviewReport';

/** Why a call cannot be compared, if it cannot. */
function unread(call, answer) {
    if (call.notApplicable) return `not applicable, ${call.notApplicable}`;
    if (call.tooLarge) return `a call of ${call.tooLarge} characters is too long to record`;
    if (!answer || answer.missing) return `no Rust answer: ${answer?.missing ?? 'no answer'}`;
    if (call.error === undefined && UNREAD.test(answer.error)) return answer.error;
}

/**
 * Whether two digests of `writeReviewReport` differ for accepted key orders only: both programs write the call's
 * files again, each must give the digest it answered with, and the files are compared.
 */
function filesBehind(call, answer) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-review-digest-'));
    try {
        const [today, rust] = ['today', 'rust'].map((side) => path.join(dir, side));
        const { writeReviewReport } = require(path.join(ROOT, 'dist/review/stored'));
        const written = writeReviewReport(today, structuredClone(call.args[0]), { skipHtml: true });
        const [asked, answered] = ['asked', 'answered'].map((name) => path.join(dir, name));
        fs.writeFileSync(asked, `${JSON.stringify({ id: call.id, fn: call.fn, args: [call.args[0], rust] })}\n`);
        const ran = spawnSync(REPLAY, ['review', 'calls', asked, answered], { timeout: 120_000 });
        if (ran.status !== 0) return false;
        const again = JSON.parse(fs.readFileSync(answered, 'utf8'));
        if (written.digest !== call.ok.digest || again.ok?.digest !== answer.ok.digest) return false;
        const found = compareReviews(today, rust, { tally: newTally() });
        return !found.failed && found.keyOrder.size > 0 && !found.signatures.size && !found.elapsedMs;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * Each recorded call with its Rust answer. `functions` must each have at least one call that was compared, and the
 * calls that are not compared must be the ones `ruled` names for the tests in `ran`.
 */
function judgeCalls(calls, answers, functions, tally, how = {}) {
    const { ran = new Set(), ruled = UNREAD_RULED, sameFiles = filesBehind } = how;
    let digests = 0;
    const compared = new Map();
    const found = new Map();
    const repeats = new Map();
    for (const { repeat, times } of calls) if (repeat) repeats.set(repeat, (repeats.get(repeat) ?? 0) + times);
    for (const call of calls) {
        if (call.repeat) continue;
        if (call.unrecorded) {
            fail(tally, `${call.fn}: a call could not be recorded: ${call.unrecorded}`);
            skipped(tally, call.fn, 'the call could not be recorded');
            continue;
        }
        const answer = call.rust ? JSON.parse(call.rust) : answers.get(call.id);
        const why = unread(call, answer);
        if (why) {
            const name = call.name ?? `${call.fn} unnamed`;
            const count = (found.get(name)?.count ?? repeats.get(name) ?? 0) + 1;
            found.set(name, { count, why, test: call.test });
            skipped(tally, name, why);
            continue;
        }
        compared.set(call.fn, (compared.get(call.fn) ?? 0) + 1);
        const where = `${call.fn} ${call.id}`;
        if (call.error !== answer.error) fail(tally, `${where}: error today ${call.error}, Rust ${answer.error}`);
        else if (call.error !== undefined) tally.refused++;
        else {
            let ok = answer.ok;
            if (call.fn === DIGESTED && ok?.digest !== call.ok.digest && sameFiles(call, answer)) {
                // Not compared as text: the files it stands for were.
                ok = { ...ok, digest: call.ok.digest };
                digests++;
            }
            compareValues(call.ok, ok, PORTED[call.fn]?.at ?? '', where, { tally, delta: 0 });
            tally.compared++;
        }
    }
    console.log(`digests not compared, their files differ in accepted key orders only: ${digests}`);
    for (const fault of unreadFailures(found, ran, ruled)) fail(tally, fault);
    for (const name of functions) {
        const all = calls.filter((c) => c.fn === name).length;
        if (!all) fail(tally, `${name}: no test calls it`);
        else console.log(`  ${compared.get(name) ?? 0} of ${all}  ${name}`);
        if (all && !compared.get(name)) fail(tally, `${name}: not one of its calls was compared`);
    }
}

const jsonLines = (file) =>
    fs.existsSync(file)
        ? fs
              .readFileSync(file, 'utf8')
              .split('\n')
              .filter(Boolean)
              .map((l) => JSON.parse(l))
        : [];

async function recorded(tally) {
    const dir = path.join(NOTES, 'calls');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'calls.jsonl');
    for (const name of TESTS) {
        const before = jsonLines(file).length;
        const env = { ARCHLENS_CALLS: dir, ARCHLENS_REPLAY_BIN: REPLAY, ARCHLENS_TEST: name };
        const result = await testFile(name, path.join(__dirname, 'rust-review-recorder.cjs'), env);
        if (result.code !== 0) fail(tally, `${name}: today's tests failed while recording (exit ${result.code})`);
        if (jsonLines(file).length === before) fail(tally, `${name}: no call recorded`);
    }
    const notApplicable = [];
    for (const [name, why] of Object.entries(NOT_APPLICABLE)) {
        const source = fs.readFileSync(path.join(ROOT, `tests/${name}.test.cjs`), 'utf8');
        const titles = [...source.matchAll(/^test\('([^']+)'/gm)].map(([, title]) => title);
        if (!titles.length) fail(tally, `${name}: none of its tests could be listed`);
        for (const title of titles) notApplicable.push({ name: `${name} "${title}"`, test: name, notApplicable: why });
    }
    const answers = path.join(dir, 'answers.jsonl');
    if (!fs.existsSync(REPLAY)) fail(tally, `Rust side missing: no binary at ${REPLAY}`);
    else {
        const result = await run([REPLAY, 'review', 'calls', file, answers]);
        console.log(`replay: exit ${result.code}, ${used(result)}`);
        if (result.code !== 0) fail(tally, `replay failed: ${result.stderr.trim()}`);
    }
    const calls = [...jsonLines(file), ...notApplicable];
    const ran = new Set([...TESTS, ...Object.keys(NOT_APPLICABLE)]);
    judgeCalls(calls, new Map(jsonLines(answers).map((a) => [a.id, a])), Object.keys(PORTED), tally, { ran });
}

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: { only: { type: 'string' }, 'self-test': { type: 'boolean' } },
    });
    if (values['self-test']) {
        process.exitCode = require('./rust-review-selftest.cjs').selfTest({ uncovered, shimFault, judgeCalls });
        return;
    }
    const [command, ...given] = positionals;
    if (command !== 'compare') {
        required('ARCHLENS_REVIEW_NOTES', 'a folder outside the repository for the outputs');
        if (!BINARY || !REPLAY) required('CARGO_TARGET_DIR', 'the cargo target folder that holds the binaries');
    }
    const tally = newTally();
    const folders = given.map((dir) => path.resolve(dir));
    if (command === 'compare' && folders.length === 2) {
        compareReviews(...folders, { tally });
        tally.compared++;
    } else if (command === 'writer' && folders.length === 1) {
        refuseStale();
        writerCheck(folders[0], tally);
        tally.compared++;
    } else if (['cases', 'calls', 'tests'].includes(command) && !folders.length) {
        refuseStale();
        if (command === 'cases') await cases(values.only?.split(','), tally);
        else if (command === 'calls') await recorded(tally);
        else await shimmed(tally);
    } else throw new Error('Usage: see the head of scripts/rust-review-parity.cjs');
    printTally(tally);
    process.exitCode = tally.failed ? 1 : 0;
}

main().catch((error) => {
    console.error(error.stack ?? String(error));
    process.exitCode = 2;
});
