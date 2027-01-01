// @feature unified-query-engine-cross-source-queries

import { execFile, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const buildCache = new Map();

function defaultBinary() {
    let launcher;
    try {
        launcher = createRequire(import.meta.url)('../../dist/cli/launch.js');
    } catch (error) {
        throw new Error(
            'Cannot locate ArchLens launcher to find the query binary. Install the ArchLens package with its platform binary, or pass { binary, build }.',
            { cause: error },
        );
    }
    return launcher.resolveBinary('query');
}

async function readBuildId(binary) {
    const stat = statSync(binary);
    const key = `${binary}\0${stat.size}\0${stat.mtimeMs}`;
    const cached = buildCache.get(key);
    if (cached) return cached;
    const { stdout } = await execFileAsync(binary, ['query', '--help'], {
        shell: false,
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
    });
    const match = /^Batch build ([0-9a-f]{64})$/m.exec(stdout);
    if (!match) throw new Error(`Could not find "Batch build <sha256>" in ${binary} query --help.`);
    buildCache.set(key, match[1]);
    return match[1];
}

function fail(message) {
    throw new Error(`Invalid batch reply: ${message}`);
}

function validate(reply, build, questions) {
    if (reply?.version !== 'batch-1' || reply.build !== build) fail('version or build mismatch');
    if (
        typeof reply.snapshot !== 'string' ||
        !reply.snapshot ||
        !['inventory', 'imports', 'values', 'full'].includes(reply.plan)
    )
        fail('missing capture metadata');
    if (reply.planReason !== undefined && (typeof reply.planReason !== 'string' || !reply.planReason.trim()))
        fail('invalid plan reason');
    if (reply.plan === 'full' && typeof reply.planReason !== 'string') fail('missing full plan reason');
    if (reply.exit !== 0 || !Array.isArray(reply.errors) || reply.errors.length) fail('failed status or errors');
    if (!Array.isArray(reply.results) || reply.results.length !== questions.length) fail('result count mismatch');
    reply.results.forEach((row, index) => {
        const question = questions[index];
        if (row?.id !== question.id || !Array.isArray(row.counts) || !Array.isArray(row.items))
            fail('id or result shape mismatch');
        if (
            row.counts.length !== question.query.steps.length ||
            row.counts.some((n) => !Number.isSafeInteger(n) || n < 0)
        )
            fail('invalid step counts');
        if (row.counts.at(-1) !== row.items.length) fail('final count mismatch');
        if (!Array.isArray(row.limits) || !Array.isArray(row.unmeasured)) fail('missing gap fields');
    });
    return reply;
}

// Array.every skips holes, which would let absent evidence pass as complete.
function listOf(values, accepts) {
    if (!Array.isArray(values)) return false;
    for (const value of values) if (!accepts(value)) return false;
    return true;
}

function validLocation(location) {
    return (
        location &&
        typeof location.file === 'string' &&
        ['line', 'column', 'endLine', 'endColumn'].every(
            (key) => location[key] === undefined || (Number.isSafeInteger(location[key]) && location[key] >= 0),
        )
    );
}

const importGapReasons = ['outside-package', 'local-missing', 'computed', 'uncaptured', 'unknown'];

function detailedGap(gap) {
    if (
        !validLocation(gap.location) ||
        !Number.isSafeInteger(gap.location.line) ||
        !Number.isSafeInteger(gap.location.column)
    )
        return false;
    if (gap.kind === 'value-export' || gap.kind === 'list-entry') {
        return gap.location.line > 0 && gap.location.column > 0 && !!gap.location.file.trim() && !!gap.detail.trim();
    }
    return (
        (gap.kind === 'unresolved-import' || gap.kind === 'uncaptured') &&
        typeof gap.typeOnly === 'boolean' &&
        typeof gap.specifier === 'string' &&
        importGapReasons.includes(gap.reason)
    );
}

function validAnswer(answer) {
    return (
        answer &&
        typeof answer.id === 'string' &&
        answer.id.trim() &&
        listOf(answer.counts, (count) => Number.isSafeInteger(count) && count >= 0) &&
        listOf(
            answer.items,
            (item) =>
                item &&
                typeof item.id === 'string' &&
                typeof item.kind === 'string' &&
                typeof item.provider === 'string' &&
                validLocation(item.location),
        ) &&
        answer.counts.at(-1) === answer.items.length &&
        listOf(
            answer.limits,
            (gap) =>
                gap &&
                typeof gap.kind === 'string' &&
                typeof gap.detail === 'string' &&
                (gap.provider === undefined || typeof gap.provider === 'string') &&
                (gap.location === undefined || validLocation(gap.location)) &&
                (gap.targetFile === undefined || typeof gap.targetFile === 'string') &&
                (gap.typeOnly === undefined || typeof gap.typeOnly === 'boolean') &&
                (gap.specifier === undefined || typeof gap.specifier === 'string') &&
                (gap.reason === undefined || typeof gap.reason === 'string'),
        ) &&
        listOf(
            answer.unmeasured,
            (gap) =>
                gap &&
                Number.isSafeInteger(gap.step) &&
                gap.step > 0 &&
                gap.step <= answer.counts.length &&
                typeof gap.provider === 'string' &&
                (gap.family === null || typeof gap.family === 'string') &&
                typeof gap.name === 'string' &&
                listOf(gap.ids, (id) => typeof id === 'string'),
        )
    );
}

// @topic query-engine-evaluation
export function rule(results, decide, why, repair, projectGaps = [], setAside) {
    if (!Array.isArray(results) || !results.length) throw new TypeError('results must be a non-empty array.');
    if (typeof decide !== 'function') throw new TypeError('decide must be a function.');
    if (typeof why !== 'string' || !why.trim() || typeof repair !== 'string' || !repair.trim())
        throw new TypeError('why and repair must be nonblank strings.');
    if (!listOf(projectGaps, (gap) => typeof gap === 'string' && gap.trim()))
        throw new TypeError('projectGaps must contain nonblank strings.');
    if (setAside !== undefined && typeof setAside !== 'function') throw new TypeError('setAside must be a function.');
    const retained = structuredClone(results);
    if (!listOf(retained, validAnswer)) throw new TypeError('results contain malformed query evidence.');
    const retainedProjectGaps = [...projectGaps];
    const reasons = new Map();
    let hasGaps = retainedProjectGaps.length > 0 || retained.some((answer) => answer.unmeasured.length > 0);
    for (const answer of retained) {
        for (const gap of answer.limits) {
            const reason = setAside && detailedGap(gap) ? setAside(structuredClone(gap)) : undefined;
            if (reason !== undefined && typeof reason !== 'string')
                throw new TypeError('setAside must return a string or undefined.');
            if (typeof reason === 'string' && reason.trim()) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
            else hasGaps = true;
        }
    }
    const violation = decide(structuredClone(retained));
    if (typeof violation !== 'boolean') throw new TypeError('decide must return a boolean.');
    return {
        status: violation ? 'violation' : hasGaps ? 'unknown' : 'clean',
        why,
        repair,
        results: retained,
        projectGaps: retainedProjectGaps,
        setAside: [...reasons].map(([reason, count]) => ({ reason, count })),
    };
}

// @topic query-engine-evaluation
export async function run(capture, questions, options = {}) {
    if (options === null || typeof options !== 'object') throw new TypeError('options must be an object.');
    if (options.binary !== undefined && (typeof options.binary !== 'string' || !options.binary))
        throw new TypeError('binary must be a non-empty string.');
    if (options.build !== undefined && (typeof options.build !== 'string' || !options.build))
        throw new TypeError('build must be a non-empty string.');
    if (!Array.isArray(questions) || !questions.length) throw new TypeError('questions must be a non-empty array.');
    const ids = questions.map(({ id }) => id);
    if (ids.some((id) => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length)
        throw new TypeError('question IDs must be unique nonblank strings.');
    const binary = options.binary ?? defaultBinary();
    const build = options.build ?? (await readBuildId(binary));
    const payload = JSON.stringify({ version: 'batch-1', build, capture, questions });
    if (Buffer.byteLength(payload) > 1048576) throw new RangeError('Batch input exceeds the 1048576 byte cap.');
    const sent = JSON.parse(payload);
    return new Promise((resolve, reject) => {
        const child = spawn(binary, ['query', '--batch', '-'], { shell: false, stdio: 'pipe' });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
        child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
        child.on('error', reject);
        child.stdin.on('error', reject);
        child.on('close', (code, signal) => {
            if (signal || code !== 0)
                return reject(new Error(`Batch process failed (${signal || code}): ${stderr.trim()}`));
            try {
                if (!stdout.endsWith('\n') || stdout.indexOf('\n') !== stdout.length - 1)
                    fail('expected one complete JSON line');
                resolve(validate(JSON.parse(stdout), build, sent.questions));
            } catch (error) {
                reject(error);
            }
        });
        child.stdin.end(payload);
    });
}
