const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Cap host CPU contention when agents run fast checks concurrently on the shared machine.
const DEFAULT_TEST_CONCURRENCY = 4;
const STATIC_CONCURRENCY = 2;
// `build` runs `tsc -p tsconfig.json`, so a separate `typecheck` step would run tsc twice.
const STATIC_STEPS = ['format:check', 'lint', 'lint:architecture', 'check:context', 'build'];

// Files that read external captures or analyse a real repository; they run only in `pnpm run check:full`.
const FULL_ONLY_TESTS = [
    // Runs Oxlint, Oxfmt, Stylelint and dependency-cruiser over the whole ArchLens tree.
    'quality.test.cjs',
    // Summarises ArchLens's own Git HEAD and runs the architecture gate.
    'summaries.test.cjs',
];

const root = path.resolve(__dirname, '..');

function fastTests() {
    const all = fs.readdirSync(path.join(root, 'tests')).filter((name) => name.endsWith('.test.cjs'));
    const missing = FULL_ONLY_TESTS.filter((name) => !all.includes(name));
    if (missing.length) throw new Error(`FULL_ONLY_TESTS names missing files: ${missing.join(', ')}`);
    return all.filter((name) => !FULL_ONLY_TESTS.includes(name)).map((name) => path.join('tests', name));
}

function resolveTestConcurrency(env = process.env) {
    const raw = env.ARCHLENS_TEST_CONCURRENCY;
    if (raw === undefined || raw.trim() === '') return DEFAULT_TEST_CONCURRENCY;
    const trimmed = raw.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
        throw new Error(`Invalid ARCHLENS_TEST_CONCURRENCY=${JSON.stringify(raw)}: expected a positive integer.`);
    }
    return Number(trimmed);
}

async function runWithLimit(items, limit, task) {
    if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(`Invalid concurrency limit: ${limit}`);
    }
    const results = new Array(items.length);
    let next = 0;
    async function worker() {
        while (next < items.length) {
            const index = next++;
            results[index] = await task(items[index]);
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

// Output is kept in memory and printed only for a failing step, so a passing run prints one line per step.
function run(label, command, args) {
    const started = Date.now();
    return new Promise((resolve) => {
        const child = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks = [];
        child.stdout.on('data', (chunk) => chunks.push(chunk));
        child.stderr.on('data', (chunk) => chunks.push(chunk));
        child.on('error', (error) => chunks.push(Buffer.from(String(error))));
        child.on('close', (code) => {
            const seconds = ((Date.now() - started) / 1000).toFixed(1);
            const ok = code === 0;
            console.log(`${ok ? 'ok  ' : 'FAIL'} ${label} (${seconds}s)`);
            if (!ok) process.stdout.write(Buffer.concat(chunks).toString('utf8').slice(-20000));
            resolve(ok);
        });
    });
}

async function runCheckFast({ runStep = run, env = process.env, log = console.log } = {}) {
    const started = Date.now();
    const testConcurrency = resolveTestConcurrency(env);
    const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    const results = await runWithLimit(STATIC_STEPS, STATIC_CONCURRENCY, (step) => runStep(step, pnpm, ['run', step]));
    if (results.every(Boolean)) {
        results.push(
            await runStep('node tests', process.execPath, [
                '--test',
                `--test-concurrency=${testConcurrency}`,
                ...fastTests(),
            ]),
        );
    }
    const passed = results.every(Boolean);
    log(`check:fast ${passed ? 'passed' : 'failed'} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return passed;
}

module.exports = {
    DEFAULT_TEST_CONCURRENCY,
    STATIC_CONCURRENCY,
    STATIC_STEPS,
    fastTests,
    resolveTestConcurrency,
    runWithLimit,
    runCheckFast,
};

if (require.main === module) {
    runCheckFast().then(
        (passed) => {
            process.exitCode = passed ? 0 : 1;
        },
        (error) => {
            console.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        },
    );
}
