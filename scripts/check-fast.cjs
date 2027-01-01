const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Cap host CPU contention when agents run fast checks concurrently on the shared machine.
const DEFAULT_TEST_CONCURRENCY = 4;
const STATIC_CONCURRENCY = 2;
// `build` runs `tsc -p tsconfig.json`, so a separate `typecheck` step would run tsc twice.
const STATIC_STEPS = [
    'format:check',
    'lint',
    'lint:architecture',
    'lint:rust-boundaries',
    'lint:source-size',
    'check:context',
    'build',
];

// Files that read external captures or analyse a real repository; they run only in `pnpm run check:full`.
const FULL_ONLY_TESTS = [
    // Runs Oxlint, Oxfmt, Stylelint and dependency-cruiser over the whole ArchLens tree.
    'quality.test.cjs',
    // Summarises ArchLens's own Git HEAD and runs the architecture gate.
    'summaries.test.cjs',
];

const root = path.resolve(__dirname, '..');

function allTests() {
    return fs
        .readdirSync(path.join(root, 'tests'))
        .filter((name) => name.endsWith('.test.cjs'))
        .sort()
        .map((name) => path.join('tests', name));
}

function fastTests() {
    const all = allTests();
    const names = all.map((file) => path.basename(file));
    const missing = FULL_ONLY_TESTS.filter((name) => !names.includes(name));
    if (missing.length) throw new Error(`FULL_ONLY_TESTS names missing files: ${missing.join(', ')}`);
    return all.filter((file) => !FULL_ONLY_TESTS.includes(path.basename(file)));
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
    let next = 0;
    async function worker() {
        while (next < items.length) {
            await task(items[next++]);
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function run(_label, command, args, env) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] });
        child.once('error', reject);
        child.on('close', (code) => resolve(code === 0));
    });
}

async function runParts(parts, { runStep = run, concurrency = 1, log = console.log } = {}) {
    const pending = new Map(parts.map((part) => [part.label, part]));
    if (pending.size !== parts.length) throw new Error('Check part labels must be unique.');
    const statuses = new Map();

    while (pending.size) {
        const ready = [...pending.values()].filter((part) =>
            (part.after ?? []).every((dependency) => statuses.has(dependency)),
        );
        if (!ready.length) throw new Error('Check parts contain a missing or cyclic prerequisite.');

        await runWithLimit(ready, concurrency, async (part) => {
            pending.delete(part.label);
            const blockers = (part.after ?? []).filter((dependency) => statuses.get(dependency) !== 'passed');
            if (blockers.length) {
                statuses.set(part.label, 'blocked');
                const reasons = blockers.map((dependency) => `${dependency} (${statuses.get(dependency)})`);
                log(`${part.label} blocked by prerequisite: ${reasons.join(', ')}`);
                return;
            }
            try {
                const passed = part.action
                    ? (await part.action()) !== false
                    : await runStep(part.label, part.command, part.args, part.env);
                const status = passed ? 'passed' : 'failed';
                statuses.set(part.label, status);
                log(`${part.label} ${status}`);
            } catch (error) {
                statuses.set(part.label, 'failed');
                log(`${part.label} failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        });
    }

    return { passed: [...statuses.values()].every((status) => status === 'passed'), statuses };
}

function pnpmCommand() {
    return process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
}

async function runCheckFast({ runStep = run, env = process.env, log = console.log } = {}) {
    const started = Date.now();
    const testConcurrency = resolveTestConcurrency(env);
    const pnpm = pnpmCommand();
    const parts = [
        ...STATIC_STEPS.map((step) => ({ label: step, command: pnpm, args: ['run', step] })),
        {
            label: 'node tests',
            command: process.execPath,
            args: ['--test', `--test-concurrency=${testConcurrency}`, ...fastTests()],
            after: ['build'],
        },
        {
            label: 'check:tags',
            command: pnpm,
            args: ['run', 'check:tags'],
            after: ['build'],
        },
    ];
    const result = await runParts(parts, { runStep, concurrency: STATIC_CONCURRENCY, log });
    log(`check:fast ${result.passed ? 'passed' : 'failed'} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    const issues = parts
        .map(({ label }) => [label, result.statuses.get(label)])
        .filter(([, status]) => status === 'failed' || status === 'blocked')
        .map(([label, status]) => `${label} ${status}`);
    if (issues.length) log(`check:fast issues: ${issues.join(', ')}`);
    return result.passed;
}

const viewers = ['viewer', 'atlas', 'review'];
const buildParts = [
    { label: 'tsc', command: 'tsc', args: ['-p', 'tsconfig.json'] },
    ...viewers.map((name) => ({
        label: 'build-' + name,
        command: process.execPath,
        args: ['scripts/build-' + name + '.cjs'],
        after: ['tsc'],
    })),
];

const fixtureParts = [
    'workspace-examples',
    'review-examples',
    'execution-examples',
    'flow-fixtures',
    'change-view-fixture',
    'query-bars-fixture',
].map((name) => ({
    label: name,
    command: process.execPath,
    args: ['scripts/build-' + name + '.cjs'],
    after: [
        name === 'atlas-examples'
            ? 'build-atlas'
            : name === 'report-fixture' || name === 'query-bars-fixture'
              ? 'tsc'
              : 'build-review',
    ],
    env: name === 'decision-examples' ? { ...process.env, ARCHLENS_BUILD_DECISION_SCALE: '1' } : undefined,
}));

function commonCheckoutRoot(baseRoot = root) {
    const gitPath = path.join(baseRoot, '.git');
    let stat;
    try {
        stat = fs.lstatSync(gitPath);
    } catch {
        return null;
    }
    if (!stat.isFile()) return null;
    const match = fs.readFileSync(gitPath, 'utf8').match(/^gitdir:\s*(.+)$/m);
    if (!match) return null;
    const gitDir = path.resolve(baseRoot, match[1].trim());
    const commonDirFile = path.join(gitDir, 'commondir');
    const commonDir = fs.existsSync(commonDirFile)
        ? path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim())
        : gitDir;
    return path.basename(commonDir) === '.git' ? path.dirname(commonDir) : null;
}

function browserPython(baseRoot = root) {
    const localVenv = path.join(baseRoot, '.cache', 'browser-venv', 'bin', 'python3');
    if (fs.existsSync(localVenv)) return localVenv;
    const sharedRoot = commonCheckoutRoot(baseRoot);
    if (sharedRoot) {
        const sharedVenv = path.join(sharedRoot, '.cache', 'browser-venv', 'bin', 'python3');
        if (fs.existsSync(sharedVenv)) return sharedVenv;
    }
    return 'python3';
}

function browserParts(withFixtures) {
    const python = browserPython();
    return [
        ['execution-browser', 'execution-examples'],
        ['unified-flow-browser', 'flow-fixtures'],
        ['review-images-browser', 'workspace-examples'],
        ['query-bars-browser', 'query-bars-fixture'],
        ['browser-probes'],
        ['serve-browser', 'workspace-examples'],
    ].map(([name, fixture]) => ({
        label: name,
        command: python,
        args: ['scripts/' + name + '-tests.py'],
        after: withFixtures && fixture ? [fixture] : [],
    }));
}

async function runCheckFull({ runStep = run, log = console.log } = {}) {
    const started = Date.now();
    const pnpm = pnpmCommand();
    const parts = [
        { label: 'format:check', command: pnpm, args: ['run', 'format:check'] },
        { label: 'lint', command: pnpm, args: ['run', 'lint'] },
        { label: 'lint:architecture', command: pnpm, args: ['run', 'lint:architecture'] },
        { label: 'check:context', command: pnpm, args: ['run', 'check:context'] },
        { label: 'typecheck', command: pnpm, args: ['run', 'typecheck'] },
        {
            label: 'third-party notices',
            command: process.execPath,
            args: ['scripts/generate-third-party-notices.cjs', '--check'],
        },
        {
            label: 'lint:rust-boundaries',
            command: process.execPath,
            args: ['scripts/check-rust-boundaries.cjs'],
        },
        { label: 'lint:source-size', command: pnpm, args: ['run', 'lint:source-size'] },
        ...buildParts,
        {
            label: 'node tests',
            command: process.execPath,
            args: ['--test', '--test-concurrency=1', ...allTests()],
            after: viewers.map((name) => 'build-' + name),
        },
        ...fixtureParts,
        ...browserParts(true),
    ];
    const result = await runParts(parts, { runStep, concurrency: 1, log });
    log(`check:full ${result.passed ? 'passed' : 'failed'} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return result.passed;
}

async function main({ full = process.argv.includes('--full'), error = console.error, ...options } = {}) {
    try {
        let parts;
        if (process.argv.includes('--build')) parts = buildParts;
        if (process.argv.includes('--fixtures')) parts = [...buildParts, ...fixtureParts];
        if (process.argv.includes('--browsers')) parts = browserParts(false);
        const passed = parts
            ? (await runParts(parts, options)).passed
            : await (full ? runCheckFull : runCheckFast)(options);
        return passed ? 0 : 1;
    } catch (caught) {
        error(caught instanceof Error ? caught.message : String(caught));
        return 1;
    }
}

module.exports = {
    DEFAULT_TEST_CONCURRENCY,
    STATIC_CONCURRENCY,
    STATIC_STEPS,
    browserPython,
    commonCheckoutRoot,
    fastTests,
    main,
    resolveTestConcurrency,
    runParts,
    runCheckFast,
    runCheckFull,
};

if (require.main === module) {
    main().then((exitCode) => {
        process.exitCode = exitCode;
    });
}
