/**
 * Says, case by case, whether the Rust pictures, summaries, diagram, runtime and connector code gives what
 * today's TypeScript gives. The expected side always comes from dist/, built from this worktree's src/.
 *
 *   node scripts/rust-pictures-parity.cjs [--only runtime,workspace/folders,commands] [--corrupt runtime/facts]
 *   node scripts/rust-pictures-parity.cjs --images      compares the PNGs the run above wrote
 *   node scripts/rust-pictures-parity.cjs --self-test   seconds, no cargo: shows this script goes red and green
 *
 * --only takes module names, their first segment, or `commands`. --corrupt damages one expected value of the
 * named seam, to show that a wrong value is reported. Run through the shared command queue after `pnpm run build`.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual, parseArgs } = require('node:util');
const { PORTED, EXCLUDED, OBJECTS, contentDigest, keepReview } = require('./rust-pictures-recorder.cjs');

const ROOT = path.resolve(__dirname, '..');
/** The folders come from environment variables or ARCHLENS_PICTURES_MANIFEST (no private defaults). */
const IS_SELF_TEST = process.argv.includes('--self-test');
/** Validates the external pictures manifest so missing or shortened entries fail loudly. */
function validatePicturesManifest(manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('ARCHLENS_PICTURES_MANIFEST must be a JSON object.');
    }
    const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
    if (
        !manifest.captures ||
        typeof manifest.captures !== 'object' ||
        Array.isArray(manifest.captures) ||
        Object.keys(manifest.captures).length !== 4 ||
        Object.values(manifest.captures).some((v) => !Array.isArray(v) || !v.length || !v.every(isNonEmptyStr))
    ) {
        throw new Error('ARCHLENS_PICTURES_MANIFEST must list exactly 4 captures.');
    }
    if (
        !manifest.largeRepositories ||
        typeof manifest.largeRepositories !== 'object' ||
        Array.isArray(manifest.largeRepositories) ||
        Object.keys(manifest.largeRepositories).length !== 2 ||
        Object.values(manifest.largeRepositories).some(
            (v) => !Array.isArray(v) || v.length !== 2 || !v.every(isNonEmptyStr),
        )
    ) {
        throw new Error('ARCHLENS_PICTURES_MANIFEST must list exactly 2 largeRepositories.');
    }
    const wo = manifest.writtenOut;
    if (
        !wo ||
        typeof wo !== 'object' ||
        !['type', 'declaredIn', 'entry', 'command', 'repositoryKey'].every((k) => isNonEmptyStr(wo[k])) ||
        !Number.isInteger(wo.expected) ||
        wo.expected <= 0 ||
        !Object.hasOwn(manifest.largeRepositories, wo.repositoryKey)
    ) {
        throw new Error('ARCHLENS_PICTURES_MANIFEST is missing complete writtenOut with a listed repositoryKey.');
    }
    if (
        !Array.isArray(manifest.acceptedMembers) ||
        !manifest.acceptedMembers.length ||
        manifest.acceptedMembers.some(
            (m) =>
                !m || typeof m !== 'object' || !['file', 'name', 'member', 'command'].every((k) => isNonEmptyStr(m[k])),
        )
    ) {
        throw new Error('ARCHLENS_PICTURES_MANIFEST is missing non-empty acceptedMembers.');
    }
    return manifest;
}
const PARITY_MANIFEST = (() => {
    const manifestPath = process.env.ARCHLENS_PICTURES_MANIFEST;
    if (!manifestPath) {
        if (IS_SELF_TEST) return null;
        throw new Error('Set ARCHLENS_PICTURES_MANIFEST to the JSON pictures manifest outside Git.');
    }
    return validatePicturesManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
})();
function requireParityEnv(name) {
    const value = process.env[name];
    if (!value) {
        if (IS_SELF_TEST) return '';
        throw new Error(`Set ${name} before running rust-pictures-parity.cjs.`);
    }
    return value;
}
const NOTES = process.env.ARCHLENS_PARITY_NOTES ?? requireParityEnv('ARCHLENS_PARITY_NOTES');
const INPUTS = process.env.ARCHLENS_PARITY_INPUTS ?? requireParityEnv('ARCHLENS_PARITY_INPUTS');
const CAPTURES = PARITY_MANIFEST?.captures ?? {};
const HISTORY_COMMITS = 30;
/**
 * The head of the review of this repository's history, fixed to one commit because ruled messages name files in it.
 * The review therefore no longer follows the newest commit of `src`.
 */
const HISTORY_HEAD = 'f45b7f7aa05024d6d67706768b64cbceec9e495c';
/**
 * For about a day `dev` wrote a crate graph without its modules and uses, and TypeScript reads such reviews. One is
 * made from this review, the smallest at hand with a crate graph, by a script kept beside the other old reviews.
 */
const OLD_SHAPE_SOURCE = process.env.ARCHLENS_PARITY_OLD_SHAPE_SOURCE ?? PARITY_MANIFEST?.oldShapeSource ?? '';
/** A fixed revision of this repository, so that the commands on it do not move with the checkout. */
const SUMMARIZABLE = 'a290e257aa1733b92488313b56c6bc47eae48c3e';
const REVIEWS = path.join(NOTES, 'reviews');
const CASES = path.join(NOTES, 'cases');
const WORK = path.join(NOTES, 'work');
const DIFFERENCES = path.join(NOTES, 'differences');
const IMAGES = path.join(NOTES, 'images');
const BIN = path.join(NOTES, 'bin', path.basename(ROOT));
/** Two worktrees building in one folder can link each other's code, so this one has its own. */
const TARGET = process.env.CARGO_TARGET_DIR ?? '';
if (!IS_SELF_TEST && (!TARGET || path.basename(path.resolve(TARGET)) === '.cargo-target')) {
    throw new Error("Set CARGO_TARGET_DIR to this worktree's own build folder.");
}
const RECORDER = path.join(__dirname, 'rust-pictures-recorder.cjs');
const SIGNATURE_CHECK = path.join(__dirname, 'rust-signature-check.cjs');
/** Other work shares this machine: one process per capture or case, none much above 6 GB. */
const HEAP = '--max-old-space-size=6000';
const MEMORY = path.join(NOTES, 'peak-memory.tsv');

// The picture bound, fixed before any Rust picture was drawn. It is never loosened after a measurement.
/** A dark glyph or edge shifted by a fifth of a pixel changes its edge pixels by about this much. */
const MAX_CHANNEL_DIFFERENCE = 48;
/** Above this a pixel counts as visibly different. */
const NOTICEABLE_DIFFERENCE = 8;
/** Room for anti-aliasing. Hatched cells are left out: a repeated tile is resampled differently. */
const MAX_NOTICEABLE_SHARE = 0.005;
/** A missing pale cell, a missing hatch or two swapped greys could pass the three limits above. */
const MAX_MARK_MEAN_DIFFERENCE = 2;

const need = (file) => require(path.join(ROOT, 'dist', file));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const walk = (dir) =>
    fs.existsSync(dir)
        ? fs
              .readdirSync(dir, { withFileTypes: true, recursive: true })
              .filter((e) => e.isFile())
              .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
              .sort()
        : [];
/** Two calls that need a technique and a view registered at run time, which the port has no way to do. */
const RUNTIME_REGISTRATIONS = ['6d150d2bf6d0ad38', '549e1fa18095e955'];
/** Writes the peak resident memory of the command it runs, in KiB, to its first argument; Node cannot read it. */
const MEASURE = [
    'import os, resource, subprocess, sys',
    'code = subprocess.run(sys.argv[2:]).returncode',
    'open(sys.argv[1], "w").write(str(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss))',
    'code < 0 and os.kill(os.getpid(), -code)',
    'sys.exit(code)',
].join('\n');
/** The saved review whose calls and commands run first, and on which the commands' memory is reported. */
const LARGEST = PARITY_MANIFEST?.largest ?? '';
const onLargest = (name) => Boolean(LARGEST) && name.includes(LARGEST);
/**
 * The reviews of hundreds of megabytes and more, where a run takes about a minute. Each view runs on them once, in the
 * form that writes the most; the smaller reviews get every form.
 */
const isLarge = (name) => Object.keys(CAPTURES).some((key) => name.includes(key));
/**
 * The two test reviews whose history lacks a field its type requires, approved by name. Today's build reads them, the
 * port refuses them by file and field, and the comparison is made on a copy with only the missing fields added.
 */
const APPROVED_REVIEWS = [
    '4941e46e51c435a4f60955fd18479caa3ce97749295450caa2f3d0090f96533c',
    '47985a015bbd6f503a32a745a87a938c2cbda77acc28cd2055413808c5244e01',
];
/** The folder of the saved review a command reads, if it reads one from its own files. */
const reviewOf = (spec) => {
    const at = spec.args.indexOf('--report');
    const slot = at < 0 ? null : /\{(\d+)\}/.exec(spec.args[at + 1] ?? '');
    return slot ? path.join(spec.from, slot[1]) : undefined;
};
const reviewDigest = (spec) => {
    const review = reviewOf(spec);
    const top = review && path.join(review, 'report', 'folder.json');
    return top && fs.existsSync(top) ? contentDigest(fs.readFileSync(top, 'utf8')) : undefined;
};
const approvedReview = (spec) => APPROVED_REVIEWS.includes(reviewDigest(spec));
/** How many calls may be completed under each rule that names a number; one more fails the run. */
const RULED_AT_MOST = { 'graph context': 65, 'review-tree history': 4 };
/** A rule whose calls count against another's limit: the ruling on review histories names one number for both. */
const COUNTED_WITH = { 'approved review history': 'review-tree history' };
/** The module whose calls each of those rules completes: when it runs, no completed call means the rule is broken. */
const RULED_MODULE = { 'graph context': 'runtime/facts', 'review-tree history': 'summaries/facts' };
/** How many places in written files the signature check is expected to accept, one a command on this repository. */
const SIGNATURE_PLACES_EXPECTED = 10;
/** The head commits of the large repositories, loaded from ARCHLENS_PICTURES_MANIFEST. */
const LARGE_REPOSITORIES = PARITY_MANIFEST?.largeRepositories ?? {};
/** What today's build answered to a command, kept for the same build, command and inputs. */
const TODAY = path.join(NOTES, 'today');
const PROGRESS = path.join(NOTES, 'progress.jsonl');
/** Results of the groups and commands already finished on the same inputs, by key. */
const finished = new Map();
const fresh = (dir) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
};
const git = (...args) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' }).stdout.trim();

/** The queue stops a command that prints nothing for ten minutes. */
const HEARTBEAT_MS = 60_000;
let logFile;
/** To the log only. */
const detail = (line) => fs.appendFileSync(logFile, `${line}\n`);
function say(line) {
    console.log(line);
    if (logFile) detail(line);
}
const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)} s`;

async function step(name, work) {
    const started = Date.now();
    say(`start ${name}`);
    const beat = setInterval(() => say(`      ${name}: still running after ${seconds(started)}`), HEARTBEAT_MS);
    try {
        return await work();
    } finally {
        clearInterval(beat);
        say(`end   ${name} (${seconds(started)})`);
    }
}

const gib = (kib) => `${(kib / 2 ** 20).toFixed(2)} GiB`;
/** The command that runs `argv` and writes its peak memory to `memory`. */
const measuring = (memory, argv) => ['python3', '-I', '-c', MEASURE, memory, ...argv];
const readPeak = (memory) => (fs.existsSync(memory) ? Number(fs.readFileSync(memory, 'utf8')) : 0);

/** Runs a child without blocking the heartbeat; what it prints goes to the log, and its time and memory are said. */
function run(command, args, options = {}) {
    const out = fs.openSync(logFile, 'a');
    const started = Date.now();
    const memory = path.join(NOTES, 'process-memory');
    fs.rmSync(memory, { force: true });
    const [measure, ...measured] = measuring(memory, [command, ...args]);
    const name = [command, ...args].map((part) => path.basename(part)).join(' ');
    return new Promise((resolve, reject) => {
        const child = spawn(measure, measured, { cwd: ROOT, stdio: ['ignore', out, out], ...options });
        child.on('error', reject);
        child.on('close', (status, signal) => {
            say(`      process ${name.slice(0, 90)}: ${seconds(started)}, peak ${gib(readPeak(memory))}`);
            if (status === 0) resolve();
            else reject(new Error(`${command} ${args.join(' ')} ended with ${status ?? signal}; see ${logFile}`));
        });
    }).finally(() => fs.closeSync(out));
}

// ---- saved reviews, written by today's TypeScript ----

async function buildCaptureReview(name) {
    const { assembleReviewBundle } = need('review/assemble');
    const { writeReviewReport } = need('review/stored');
    const { validateConfig } = need('core/config');
    const sides = CAPTURES[name].map((rev) => JSON.parse(fs.readFileSync(path.join(INPUTS, `${rev}.json`), 'utf8')));
    const data = await assembleReviewBundle(sides[0].snapshot, sides[1].snapshot, {
        config: validateConfig(sides[1].config ?? {}),
        renames: {},
        title: name,
        storeCache: false,
    });
    writeReviewReport(path.join(REVIEWS, name), data, { skipHtml: true });
}

async function savedReview(name, inputs, write) {
    const dir = path.join(REVIEWS, name);
    const stampFile = path.join(REVIEWS, `${name}.stamp.json`);
    const stamp = JSON.stringify({ src: git('rev-parse', 'HEAD:src'), inputs });
    if (fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8') === stamp)
        return say(`saved review ${name}: already written from these inputs`);
    fs.rmSync(stampFile, { force: true });
    fresh(dir);
    await step(`saved review ${name}`, () => write(dir));
    fs.writeFileSync(stampFile, stamp);
}

async function saveReviews() {
    fs.mkdirSync(REVIEWS, { recursive: true });
    for (const [name, revisions] of Object.entries(CAPTURES)) {
        const inputs = revisions.map((rev) => {
            const stat = fs.statSync(path.join(INPUTS, `${rev}.json`));
            return { file: `${INPUTS}/${rev}.json`, bytes: stat.size, modified: stat.mtimeMs };
        });
        await savedReview(name, inputs, () => run(process.execPath, [HEAP, __filename, '--build-review', name]));
    }
    const review = path.join(ROOT, 'dist/cli/review.js');
    const base = git('rev-parse', '--verify', `${HISTORY_HEAD}~${HISTORY_COMMITS}^{commit}`);
    if (!base)
        throw new Error(`This clone lacks ${HISTORY_HEAD} or the ${HISTORY_COMMITS} commits before it; fetch them.`);
    await savedReview('this-repository-history', [base, HISTORY_HEAD], (dir) =>
        run(
            process.execPath,
            [
                HEAP,
                review,
                '--repo',
                ROOT,
                '--base',
                base,
                '--head',
                HISTORY_HEAD,
                '--history',
                '--no-html',
                '--out',
                dir,
            ],
            { env: { ...process.env, ARCHLENS_ENGINE: 'typescript' } },
        ),
    );
    const maker = path.join(NOTES, 'old-reviews', 'make_old_shape.cjs');
    const source = fs.statSync(path.join(OLD_SHAPE_SOURCE, 'report', 'folder.json'));
    const from = { folder: OLD_SHAPE_SOURCE, bytes: source.size, modified: source.mtimeMs };
    await savedReview('crate-graph-old-shape', [from, sha256(fs.readFileSync(maker))], async (dir) => {
        // The maker also writes an unchanged copy, which nothing reads.
        const same = `${dir}-unchanged`;
        await run(process.execPath, [HEAP, maker, ROOT, OLD_SHAPE_SOURCE, same, dir]);
        fs.rmSync(same, { recursive: true, force: true });
    });
    const sample = path.join(ROOT, 'examples/authoring/diagram-sample');
    const files = walk(sample).map((f) => sha256(fs.readFileSync(path.join(sample, f))));
    await savedReview('diagram-sample', files, (dir) =>
        run(process.execPath, [
            review,
            '--base-dir',
            sample,
            '--head-dir',
            sample,
            '--links',
            path.join(sample, 'arch.links.yaml'),
            '--no-html',
            '--out',
            dir,
        ]),
    );
}

const reviewDirs = (root) =>
    fs.existsSync(root)
        ? fs
              .readdirSync(root)
              .filter((n) => fs.existsSync(path.join(root, n, 'report', 'folder.json')))
              .map((n) => path.join(root, n))
        : [];

// ---- recording ----

const attempt = (call) => {
    try {
        return call();
    } catch {
        // The recorder has written the thrown message down; the Rust side must refuse with the same one.
        return undefined;
    }
};

/** Verifiers also get damaged inputs, so their refusals are compared, not only their silence. */
function verifyWithDamage(verify, facts, text, cards, picture) {
    const size = picture && { width: picture.sidecar.width, height: picture.sidecar.height };
    attempt(() => verify(facts, text, cards, picture, size));
    const lines = text.split('\n');
    for (const at of new Set([0, 1, lines.length >> 1, lines.length - 2]))
        attempt(() => verify(facts, lines.filter((_, i) => i !== at).join('\n'), cards, picture, size));
    // A changed number, and one card missing.
    for (const found of [...text.matchAll(/\d+/g)].filter((_, i) => i % 3 === 0).slice(0, 6)) {
        const changed = `${text.slice(0, found.index)}${Number(found[0]) + 1}${text.slice(found.index + found[0].length)}`;
        attempt(() => verify(facts, changed, cards, picture, size));
    }
    for (const name of Object.keys(cards.cards).slice(0, 3)) {
        const rest = { ...cards.cards };
        delete rest[name];
        attempt(() => verify(facts, text, { ...cards, cards: rest }, picture, size));
    }
    attempt(() => verify(facts, text, { ...cards, index: '' }, picture, size));
    attempt(() => verify(facts, text, { ...cards, cards: {} }, picture, size));
    if (!picture) return;
    attempt(() => verify(facts, text, cards, picture, { ...size, width: size.width + 1 }));
    const side = picture.sidecar;
    for (const damaged of [
        { width: 5000 },
        { marks: side.marks.slice(1) },
        { marks: side.marks.map((m, i) => (i ? m : { ...m, box: [side.width + 10, 0, 8, 8] })) },
        { texts: side.texts.slice(1) },
        { texts: side.texts.map((t) => ({ ...t, size: 6 })) },
    ])
        attempt(() => verify(facts, text, cards, { ...picture, sidecar: { ...side, ...damaged } }, size));
}

const SECTIONS = ['diagrams', 'decisions', 'history', 'coverage', 'runtime'];
/** What a driven review holds, so the parent process never has to read a large one. */
const summaryFile = (dir) => path.join(CASES, `review-${path.basename(dir)}.json`);
const summaryOf = (dir) => JSON.parse(fs.readFileSync(summaryFile(dir), 'utf8'));

/** Sends one saved review's facts through every encoder, renderer and verifier, with the recorder on. */
function drive(dir) {
    const { data } = need('review/stored').readReviewReport(dir);
    const summary = {
        sections: [...SECTIONS, 'runtimeDelta'].filter((s) => data[s]),
        diagrams: (data.diagrams?.diagrams ?? []).map((d) => ({ id: d.id, boxes: d.boxes.map((b) => b.id) })),
    };
    fs.writeFileSync(summaryFile(dir), JSON.stringify(summary));
    const facts = need('pictures/facts');
    const encode = need('pictures/encode');
    const render = need('pictures/render');
    const verify = need('pictures/verify');
    const views = [
        ['LinkChanges', () => facts.buildLinkChangesFacts(data), ['renderLinkChangesButterfly']],
        ['LinkChanges', () => facts.buildLinkChangesFacts(data, { allFolders: true }), ['renderLinkChangesButterfly']],
        [
            'QuietChanges',
            () => facts.buildQuietChangesFacts(data),
            ['renderQuietChangesBoard', 'renderQuietChangesTreemap'],
        ],
        ['Coverage', () => facts.buildCoverageFacts(data, data.coverage), ['renderCoverageBoard']],
        ['CoChange', () => facts.buildCoChangeFacts(data), ['renderCoChangeMatrix']],
        ['RuntimeRoutes', () => data.runtime, []],
        ['RuntimeDelta', () => data.runtimeDelta, []],
    ];
    for (const [view, build, renderers] of views) {
        const built = attempt(build);
        if (!built) continue;
        const text = attempt(() => encode[`encode${view}Text`](built));
        const cards = attempt(() => encode[`encode${view}Cards`](built));
        if (text === undefined || !cards) continue;
        attempt(() => encode.decidePictureMode(text, 'auto', renderers.length > 0));
        const pictures = renderers.map((name) => attempt(() => render[name](built)));
        for (const picture of pictures.length ? pictures : [undefined])
            verifyWithDamage(verify[`verify${view}`], built, text, cards, picture);
    }
    if (data.runtime) {
        const validate = need('runtime/validate');
        attempt(() => validate.validateRuntimeFacts(data.runtime));
        attempt(() => validate.validateRuntimeFacts({ ...data.runtime, routes: [{}] }));
    }
    const summaries = need('summaries/facts');
    const layouts = need('summaries/encode');
    const input = attempt(() => summaries.fromReview(data));
    const built = input && attempt(() => summaries.buildSummariesFacts(input));
    if (built) for (const layout of ['flat', 'tree']) attempt(() => layouts.encodeSummaries(built, { layout }));
    const { compactText } = need('diagram/encode');
    for (const diagram of data.diagrams?.diagrams ?? []) {
        attempt(() => compactText.overview(data.diagrams, diagram));
        for (const box of diagram.boxes) attempt(() => compactText.box(data.diagrams, diagram, box));
    }
}

/** Made-up inputs for exported functions that neither a test nor a command reaches. TypeScript gives the answers. */
function writtenCases() {
    const call = (module, name, ...args) => attempt(() => need(module)[name](...args));
    for (const file of ['src/a/b/c.ts', 'a.ts', 'packages/x/src/y/z.ts', ''])
        for (const depth of [undefined, 1, 3]) call('runtime/facts', 'defaultRuntimeFolderOf', file, depth);
    const captured = new Set(['src/a.ts', 'packages/x/src/index.ts', 'packages/y/src/index.ts']);
    for (const [raw, root] of [
        ['src/a.ts'],
        ['../../src/a.ts'],
        ['/build/.worktrees/w/src/a.ts'],
        ['/repo/src/a.ts', '/repo'],
        ['src/index.ts'],
        ['node_modules/m/index.js'],
        ['webpack/runtime/x'],
        ['absent.ts'],
        [''],
    ])
        call('runtime/facts', 'resolveOriginalSource', raw, captured, root);
    for (const command of [
        'node run.js --port 3000',
        '  NODE_ENV=production   node /work/repo/dist/run.js  ',
        'npx playwright test "/work/repo/e2e/a.spec.ts" --output=/tmp/out',
        '',
    ])
        for (const browser of [false, true])
            call('runtime/delta', 'normalizeScenarioCommand', command, ['/work/repo'], browser, '/work/repo');
    for (const kind of ['embedded-source', 'path-and-line-bounds', 'not-available'])
        for (const status of ['matched', 'mismatch', 'not-available'])
            for (const extra of [{}, { mismatchedFiles: ['a.ts'], missingFromCapture: ['b.ts'], detail: 'why' }])
                call('connectors/checks', 'formatContentStatusLine', {
                    status,
                    kind,
                    matchedFiles: 1,
                    mappedFiles: 2,
                    ...extra,
                });
    for (const reason of ['missing', 'too-large', 'invalid-json'])
        for (const at of [undefined, 'input.json'])
            call('connectors/checks', 'formatMissingInputStatusLine', {
                kind: 'git-history',
                ...(at ? { path: at } : {}),
                reason,
                impact: 'History is omitted...',
            });
    const context = { headRevision: 'abc1234', capturedFiles: { 'src/a.ts': 'one\ntwo\n' } };
    const entry = { path: '/work/repo/src/a.ts', statementMap: { 0: { start: { line: 9 }, end: { line: 9 } } } };
    for (const coverage of [
        { entries: {} },
        { entries: { '/work/repo/src/a.ts': entry }, sourcePath: 'coverage.json' },
        { entries: { 'src/a.ts': entry }, revision: 'def5678', coverageRoot: '/work/repo/' },
    ])
        for (const given of [undefined, context])
            call('connectors/istanbul-coverage', 'checkParsedCoverage', coverage, given);
    const history = {
        schemaVersion: 1,
        base: 'abc0000',
        head: 'abc1234',
        policy: 'first-parent',
        unit: 'commit',
        events: [],
        complete: true,
        structuralComplete: false,
        broadThreshold: 20,
        limitations: ['made up'],
    };
    for (const given of [undefined, context, { headRevision: 'def5678' }]) {
        call('connectors/git-history', 'checkHistoryData', history, given);
        call('connectors/git-history', 'checkHistoryData', history, given, 'history.json', 12, 'def5678');
    }
    // Each part of a partial report absent, empty and filled, for what reads only those parts.
    const event = {
        id: 'e1',
        order: 1,
        files: [{ path: 'packages/x/src/a/new.ts', previousPath: 'src/a/old.ts', status: 'renamed' }],
    };
    for (const part of [
        {},
        { moduleRoots: [] },
        { moduleRoots: ['packages/x'] },
        { review: {} },
        { review: { files: [] } },
        { review: { files: [{ path: 'packages/x/src/a/b.ts' }] } },
        { artifacts: [] },
        { artifacts: [{ path: 'packages/x/src/a/c.ts' }] },
        { history: { events: [] } },
        { history: { events: [event] } },
    ]) {
        // A report of its own each time: labels are remembered per object.
        const report = () => structuredClone(part);
        const asked = report();
        for (const file of ['packages/x/src/a/b.ts', 'src/a/old.ts', 'a.ts'])
            call('workspace/folders', 'folderOf', file, asked);
        call('workspace/folders', 'orderedChainedHistory', report());
    }
    const paths = ['src/a/b.ts', 'packages/x/src/y/z.ts', 'src/test/fixtures/a.ts', 'a.ts', ''];
    for (const file of paths) {
        call('summaries/facts', 'isExcludedSectionPath', file);
        for (const depth of [1, 3]) call('summaries/facts', 'physicalDirOf', file, ['packages/x'], depth);
    }
    for (const source of ['', '/** Reads a thing. */\nexport const a = 1;\n', '// plain\nexport const b = 2;\n'])
        call('summaries/facts', 'extractFileRole', source, 2);
    for (const text of ['', 'abc', 'é𝄞']) call('summaries/encode', 'utf8Bytes', text);
    for (const layout of ['flat', 'tree'])
        for (const revision of [null, 'abc1234'])
            call('summaries/encode', 'wrapBlock', revision, ['- one', '- two'], layout);
    for (const [signature, length] of [
        ['(a: number) => void', 40],
        ['(a:  `x`,\n b) => void', 8],
        ['é𝄞é𝄞é𝄞', 4],
    ])
        call('summaries/encode', 'truncateSig', signature, length);
    for (const layout of ['flat', 'tree'])
        for (const dir of ['.', 'src/a']) call('summaries/encode', 'sectionFileFor', dir, 'src__a', layout);
    const squares = [
        ['a', 5],
        ['b', 3],
        ['c', 1],
    ];
    for (const items of [[], squares]) call('pictures/render', 'squarify', items, 0, 0, 100, 60);
    const site = (kind, file, line) => ({ kind, file, line, text: 'made up' });
    const unit = {
        id: 'u',
        name: 'u',
        unitKind: 'function',
        status: 'modified',
        exported: true,
        folder: 'src',
        file: 'src/a.ts',
        startLine: 3,
        endLine: 9,
        ...Object.fromEntries(
            ['gatesAdded', 'gatesRemoved', 'gatesModified', 'gatesChanged', 'guardedOpsChanged', 'writesChanged']
                .concat('throwsChanged', 'defaultsChanged', 'contractEdges', 'unchangedCallers')
                .concat('prodCallers', 'testCallers')
                .map((name) => [name, 0]),
        ),
        decisionShapeChanged: false,
        decisionChanged: false,
        apiChanged: false,
        removedExport: false,
        contractChanged: false,
        changeClass: 'quiet',
        details: [
            site('caller:prod', 'src/c.ts', 4),
            site('gate', 'src/b.ts', 2),
            site('write', 'src/a.ts', 3),
            site('write', 'src/a.ts', 5),
        ],
    };
    for (const details of [[], unit.details]) call('pictures/encode', 'unitSites', { ...unit, details });
    for (const text of ['', 'a', 'a\nb\r\nc\n', 'é𝄞\n\n']) {
        const starts = call('connectors/runtime', 'computeLineStarts', text);
        for (const offset of [0, 1, 2, 5, 99]) call('connectors/runtime', 'offsetToLineCol', starts, offset);
    }
    // Tests give a mismatched coverage revision only with partial reports, which Rust cannot read.
    const sample = path.join(NOTES, 'reviews', 'diagram-sample', 'report');
    const stored = fs.existsSync(sample) ? need('review/stored').readReviewReport(sample).data : undefined;
    // The self-test's stand-in review has no review part.
    if (stored?.review) {
        const data = structuredClone(stored);
        data.review.head.revision = 'abc1234abc1234';
        const coverage = { revision: 'deadbeef0', entries: {} };
        for (const allowRevisionMismatch of [false, true])
            call('pictures/facts', 'buildCoverageFacts', data, coverage, { allowRevisionMismatch });
        const links = attempt(() => need('pictures/facts').buildLinkChangesFacts(stored));
        call('pictures/render', 'renderViewPicture', 'link-changes', links, 'no-such-technique');
        call('pictures/render', 'renderViewPicture', 'no-such-view', links);
    }
}

// ---- the shape of completed inputs ----

/**
 * The functions whose report or bundle arguments tests build partially: argument number, then the properties leading
 * to what is completed. Where the parameter is a `Partial`, its type requires no field of the report itself, so only
 * what is inside these three parts is completed.
 */
const partialReport = (arg) => [
    [arg, 'review', 'files'],
    [arg, 'artifacts'],
    [arg, 'history'],
];
const COMPLETED = {
    'workspace/folders.folderOf': partialReport(1),
    'workspace/folders.orderedChainedHistory': partialReport(0),
    'workspace/history.chainRenames': [[0]],
    'runtime/join.buildReportCaptureContext': [[0]],
    'runtime/join.attachRuntime': [[0]],
    'runtime/join.runtimeFactsFromConnectorResult': [[1]],
    'runtime/join.buildRuntimeDeltaFromConnectorResults': [[0, 'report']],
    'runtime/join.inferAncestryFromReport': [[0]],
    'runtime/facts.buildRuntimeGraphContext': [[0]],
    'runtime/facts.matchScriptUrl': [[1]],
    // Only for the reports the recorder's history rules name.
    'summaries/facts.fromReview': [[0, 'history']],
    'pictures/facts.buildLinkChangesFacts': [[0]],
    'pictures/facts.buildQuietChangesFacts': [[0]],
    'pictures/facts.buildCoChangeFacts': [[0]],
    'pictures/facts.buildCoverageFacts': [[0]],
    'pictures/render.renderQuietChangesTreemap': [[0]],
};

/** Reads the declared types of those arguments with the TypeScript compiler and writes them to `file`. */
function shapes(file) {
    const T = require(process.env.ARCHLENS_PARITY_TYPESCRIPT ?? require.resolve('typescript/sync', { paths: [ROOT] }));
    const table = JSON.parse(process.env.ARCHLENS_PARITY_COMPLETED ?? 'null') ?? COMPLETED;
    if (!Object.keys(table).length) return fs.writeFileSync(file, JSON.stringify({ seams: {}, nodes: [] }));
    const api = new T.API({ cwd: ROOT });
    const project = api.createSnapshot({ openProjects: [path.join(ROOT, 'tsconfig.json')] }).getProjects()[0];
    const checker = project.checker;
    const nodes = [];
    const ids = new Map();
    const has = (type, flag) => (type.flags & T.TypeFlags[flag]) !== 0;
    const shape = (type) => {
        if (ids.has(type.id)) return ids.get(type.id);
        const id = nodes.length;
        const node = {};
        nodes.push(node);
        ids.set(type.id, id);
        if (has(type, 'Undefined') || has(type, 'Void')) node.k = 'undefined';
        else if (has(type, 'Null')) Object.assign(node, { k: 'null', value: null });
        else if (type.isStringLiteralType() || type.isNumberLiteralType())
            Object.assign(node, { k: 'literal', value: type.value });
        else if (has(type, 'BooleanLiteral'))
            Object.assign(node, { k: 'literal', value: checker.typeToString(type) === 'true' });
        else if (has(type, 'String')) node.k = 'string';
        else if (has(type, 'Number')) node.k = 'number';
        else if (has(type, 'Boolean')) node.k = 'boolean';
        else if (type.isUnionType()) {
            const all = type.getTypes();
            const texts = all.map((t) => checker.typeToString(t));
            // `boolean` is the union of its two literals.
            if (texts.every((t) => ['true', 'false', 'undefined'].includes(t))) node.k = 'boolean';
            else {
                const of = all.map(shape);
                const rank = (i) => ({ undefined: 2, null: 0 })[nodes[i].k] ?? 1;
                Object.assign(node, { k: 'union', of: of.filter((i) => nodes[i].k !== 'undefined') });
                node.of.sort((a, b) => rank(a) - rank(b));
                if (node.of.length === 1) Object.assign(node, nodes[node.of[0]]);
            }
        } else if (type.isTypeParameter()) Object.assign(node, nodes[shape(checker.getBaseConstraintOfType(type))]);
        else if (checker.isArrayType(type))
            Object.assign(node, { k: 'array', of: shape(checker.getTypeArguments(type)[0]) });
        else if (has(type, 'Object') && !/^(Readonly)?(Set|Map)\b/.test(checker.typeToString(type))) {
            node.k = 'object';
            node.props = {};
            const index = type.getStringIndexType();
            if (index) node.values = shape(index);
            for (const property of type.getProperties()) {
                const required = (property.flags & T.SymbolFlags.Optional) === 0;
                node.props[property.name] = [required, shape(checker.getTypeOfSymbol(property))];
            }
        } else node.k = 'any';
        return id;
    };
    const seams = {};
    for (const [seam, wanted] of Object.entries(table)) {
        const [module, name] = seam.split('.');
        const source = project.program.getSourceFile(path.join(ROOT, 'src', `${module}.ts`));
        const symbol = source && checker.resolveName(name, T.SymbolFlags.Value, source);
        if (!symbol) throw new Error(`no function ${seam} to read the argument types of`);
        const signature = checker.getSignaturesOfType(checker.getTypeOfSymbol(symbol), T.SignatureKind.Call)[0];
        seams[seam] = wanted.map(([arg, ...keys]) => {
            let type = checker.getParameterType(signature, arg);
            for (const key of keys) {
                type = checker.getTypeOfSymbol(type.getProperty(key));
                // An optional property; the next step is read from what it holds when present.
                if (type.isUnionType()) {
                    const present = type.getTypes().filter((t) => !has(t, 'Undefined'));
                    if (present.length === 1) type = present[0];
                }
            }
            return { arg, keys, node: shape(type) };
        });
    }
    api.close();
    fs.writeFileSync(file, JSON.stringify({ seams, nodes }));
}

function testFiles() {
    const uses =
        /dist\/(pictures|summaries|diagram|runtime|connectors|workspace\/(folders|history)|cli\/(pictures|summaries|diagram))|'(pictures|summaries|diagram)\.js'/;
    return fs
        .readdirSync(path.join(ROOT, 'tests'))
        .filter((f) => f.endsWith('.test.cjs') && uses.test(fs.readFileSync(path.join(ROOT, 'tests', f), 'utf8')))
        .map((f) => `tests/${f}`);
}

/** Everything a recording is made from: the build, the tests, the recorder, this script's driver and the reviews. */
function recordingStamp() {
    const hash = createHash('sha256');
    for (const dir of ['dist', 'src', 'tests', 'examples'].map((d) => path.join(ROOT, d)))
        for (const file of walk(dir)) hash.update(`${file}\0`).update(fs.readFileSync(path.join(dir, file)));
    for (const source of [
        fs.readFileSync(RECORDER, 'utf8'),
        drive,
        verifyWithDamage,
        writtenCases,
        attempt,
        shapes,
        JSON.stringify(COMPLETED),
    ])
        hash.update(`${source}\0`);
    for (const file of fs
        .readdirSync(REVIEWS)
        .filter((f) => f.endsWith('.stamp.json'))
        .sort())
        hash.update(fs.readFileSync(path.join(REVIEWS, file)));
    return hash.digest('hex');
}

async function record() {
    const stampFile = path.join(CASES, 'recorded.stamp');
    const stamp = recordingStamp();
    const kept = fs.existsSync(stampFile) && JSON.parse(fs.readFileSync(stampFile, 'utf8'));
    if (kept && kept.stamp === stamp) {
        say(`recording: kept from an earlier run of the same build, tests and recorder (${CASES})`);
        return kept.failed;
    }
    fresh(CASES);
    const shapesFile = path.join(CASES, 'shapes.json');
    await step('read the declared argument types', () => run(process.execPath, [__filename, '--shapes', shapesFile]));
    const env = {
        ...process.env,
        ARCHLENS_PARITY_SHAPES: shapesFile,
        NODE_OPTIONS: `--require ${RECORDER}`,
        ARCHLENS_PARITY_OUT: CASES,
        ARCHLENS_PARITY_MEMORY: path.join(CASES, 'peak-memory.tsv'),
    };
    for (const dir of ['cases', 'blobs', 'commands', 'reviews']) fs.mkdirSync(path.join(CASES, dir));
    const files = testFiles();
    // A failing test fails the run, but only after the comparison: the other calls are still worth comparing.
    const failed = [];
    for (const [i, file] of files.entries())
        await step(`record ${i + 1}/${files.length} ${file}`, () =>
            run(process.execPath, ['--test', '--test-concurrency=1', file], { env }),
        ).catch((error) => {
            failed.push(file);
            say(error.message);
        });
    for (const dir of [...reviewDirs(REVIEWS), ...reviewDirs(path.join(CASES, 'reviews'))])
        await step(`record saved review ${path.basename(dir)}`, () =>
            run(process.execPath, [HEAP, __filename, '--drive', dir], { env }),
        );
    await step('record written cases', () => run(process.execPath, [__filename, '--written-cases'], { env }));
    fs.writeFileSync(stampFile, JSON.stringify({ stamp, failed }));
    return failed;
}

const jsonLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);

function recordedCases() {
    const cases = new Map();
    const unwritable = new Map();
    const folders = new Map();
    const allowed = [];
    for (const name of fs.readdirSync(path.join(CASES, 'cases'))) {
        const file = path.join(CASES, 'cases', name);
        for (const line of jsonLines(file)) {
            if (name.startsWith('raw-')) cases.set(line.slice(7, 23), line);
            else if (name.startsWith('folders-')) {
                const { id, calls } = JSON.parse(line);
                folders.set(id, calls);
            } else if (name.startsWith('allowed-')) allowed.push(line);
            else unwritable.set(line, (unwritable.get(line) ?? 0) + 1);
        }
    }
    const warmed = [...cases.values()].map((line) => {
        // Only the field the recorder appends: recorded data has fields of the same name.
        if (!/,"folders":\["[\d-]+",\d+\]\}$/.test(line)) return line;
        const item = JSON.parse(line);
        const [id, count] = item.folders;
        return JSON.stringify({ ...item, warm: folders.get(id).slice(0, count) });
    });
    return { cases: warmed, unwritable, allowed };
}

/** The calls completed under a rule, one `rule, tab, name` line for each call, counted and held to their number. */
function ruledCompletions(lines, modules) {
    const rules = new Map(Object.keys(RULED_AT_MOST).map((rule) => [rule, []]));
    for (const line of lines) {
        const [rule, name] = line.split('\t');
        if (!rules.has(rule)) rules.set(rule, []);
        rules.get(rule).push(name);
    }
    const found = [...rules].map(([rule, names]) => ({ rule, names, atMost: RULED_AT_MOST[rule] }));
    const failures = Object.entries(RULED_AT_MOST).flatMap(([limit, atMost]) => {
        const counted = found.filter((f) => f.rule === limit || COUNTED_WITH[f.rule] === limit);
        const count = counted.reduce((n, f) => n + f.names.length, 0);
        return count > atMost ? [`${limit}: ${count} calls were completed, the ruling allows ${atMost}`] : [];
    });
    for (const { rule, names } of found)
        if (!names.length && modules.includes(RULED_MODULE[rule]))
            failures.push(`${rule}: expected up to ${RULED_AT_MOST[rule]} completed calls, found none`);
    return { found, failures };
}

// ---- which modules can run ----

function rustFiles(module) {
    if (module === 'yaml') return ['crates/archlens-core/src/yaml.rs'];
    const [group, name] = module.split('/');
    const stem = name.replaceAll('-', '_');
    if (module === 'runtime/join') return ['crates/archlens-inputs/src/join.rs'];
    if (group === 'connectors' && name !== 'checks') {
        const leaf = ['registry', 'validate'].includes(name) ? stem + '.rs' : stem + '/mod.rs';
        const parser = 'crates/archlens-inputs/src/formats/' + leaf;
        return ['runtime', 'istanbul-coverage'].includes(name)
            ? [parser, 'crates/archlens-core/src/connectors/' + stem + '.rs']
            : [parser];
    }
    if (group === 'pictures') return ['crates/archlens-pictures/src/' + stem + '.rs'];
    return ['crates/archlens-core/src/' + group + '/' + stem + '.rs'];
}

const REQUIRES = {
    'connectors/runtime': ['connectors/checks'],
    'pictures/render': ['pictures/draw', 'pictures/encode', 'pictures/facts'],
    'pictures/verify': ['pictures/render'],
    'diagram/links': ['yaml'],
    'connectors/istanbul-coverage': ['connectors/checks'],
    'connectors/git-history': ['connectors/checks'],
    'connectors/authored-diagrams': ['connectors/checks', 'diagram/links'],
    'pictures/facts': ['workspace/folders'],
    'runtime/join': [
        'connectors/checks',
        'connectors/runtime',
        'runtime/profile',
        'runtime/facts',
        'runtime/delta',
        'workspace/folders',
    ],
};

/** Why a module cannot be replayed yet, or undefined when it can. */
function notRunReason(module) {
    for (const relative of [module, ...(REQUIRES[module] ?? [])].flatMap(rustFiles)) {
        const file = path.join(ROOT, relative);
        if (!fs.existsSync(file)) return `no ${relative}`;
        if (path.basename(file) === 'mod.rs') {
            const name = path.basename(path.dirname(file));
            const list = fs.readFileSync(path.join(ROOT, 'crates/archlens-core/src/format_list.rs'), 'utf8');
            const mount = fs.readFileSync(path.resolve(file, '../../mod.rs'), 'utf8');
            if (
                !new RegExp('^\\s*' + name + '\\s+', 'm').test(list) ||
                !/archlens_core::with_input_formats!\s*\(\s*registry\s+register_formats\s*\)/.test(mount)
            )
                return 'no format registration for ' + relative;
            continue;
        }
        const parent = ['mod.rs', 'lib.rs'].map((n) => path.join(path.dirname(file), n)).find(fs.existsSync);
        if (!new RegExp(`\\bmod ${path.basename(file, '.rs')};`).test(fs.readFileSync(parent, 'utf8')))
            return `no module line for ${relative}`;
    }
    const manifest = fs.readFileSync(path.join(ROOT, 'crates/archlens-replay/Cargo.toml'), 'utf8');
    if (!manifest.includes(`\n${module.replace('/', '-')} = [`)) return 'picture_cases.rs has no adapter for it';
}

function exportedSeams(module) {
    const exports = need(module);
    const functions = Object.keys(exports)
        .filter((n) => typeof exports[n] === 'function' && !/^class\b/.test(String(exports[n])))
        .map((n) => `${module}.${n}`);
    const methods = (OBJECTS[module] ?? []).flatMap((o) => Object.keys(exports[o]).map((m) => `${module}.${o}.${m}`));
    return [...functions, ...methods].filter((seam) => !EXCLUDED[seam]);
}

// ---- comparison ----

const show = (value) => (JSON.stringify(value) ?? 'absent').slice(0, 160);

function textDifference(expected, actual) {
    let at = 0;
    while (at < expected.length && expected[at] === actual[at]) at++;
    const line = expected.slice(0, at).split('\n').length;
    return `at character ${at} (line ${line}): today ${show(expected.slice(at, at + 60))}, Rust ${show(actual.slice(at, at + 60))}`;
}

/** Where two parsed values first differ, or undefined when they are equal. */
function difference(expected, actual, where = '$') {
    if (expected === actual) return;
    if (typeof expected === 'string' && typeof actual === 'string')
        return `${where} ${textDifference(expected, actual)}`;
    const objects = expected && actual && typeof expected === 'object' && typeof actual === 'object';
    if (!objects || Array.isArray(expected) !== Array.isArray(actual))
        return `${where}: today ${show(expected)}, Rust ${show(actual)}`;
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
        const at = Array.isArray(expected) ? `${where}[${key}]` : `${where}.${key}`;
        if (!Object.hasOwn(expected, key)) return `${at}: absent today, Rust ${show(actual[key])}`;
        if (!Object.hasOwn(actual, key)) return `${at}: today ${show(expected[key])}, absent in Rust`;
        const found = difference(expected[key], actual[key], at);
        if (found) return found;
    }
}

/**
 * The objects whose keys came in another order, which `difference` takes as equal: where each is, and the first two
 * keys that changed places.
 */
function swappedKeys(today, rust, where = '$', found = []) {
    if (today === rust || !today || !rust || typeof today !== 'object' || typeof rust !== 'object') return found;
    const list = Array.isArray(today);
    const shared = (keys, other) => keys.filter((key) => Object.hasOwn(other, key));
    const ours = shared(Object.keys(today), rust);
    if (!list) {
        const theirs = shared(Object.keys(rust), today);
        const at = ours.findIndex((key, i) => key !== theirs[i]);
        if (at >= 0) found.push(`${where}: today has ${ours[at]} where Rust has ${theirs[at]}`);
    }
    for (const key of ours) swappedKeys(today[key], rust[key], list ? `${where}[${key}]` : `${where}.${key}`, found);
    return found;
}

/** Adds to `into` what was found in one function or file: how many places, and the first. */
function countSwapped(into, source, count, example) {
    if (count) (into[source] ??= [0, example])[0] += count;
}

function mergeSwapped(into, from) {
    for (const [source, [count, example]] of Object.entries(from)) countSwapped(into, source, count, example);
}

const SHOWN_SWAPPED = 20;

/** Printed on every run, so that an order that changed is never only silence. */
function reportSwapped(swapped) {
    const found = Object.entries(swapped);
    const places = (entries) => entries.reduce((n, [, [count]]) => n + count, 0);
    say(`Places where an object's keys come in another order: ${places(found)}.`);
    say('Keys that are whole numbers are always sorted by JavaScript, so their order is not checked.');
    for (const [source, [count, example]] of found.slice(0, SHOWN_SWAPPED)) say(`  ${source} (${count}): ${example}`);
    const rest = found.slice(SHOWN_SWAPPED);
    if (rest.length) say(`  and ${places(rest)} places in ${rest.length} more functions or files`);
}

const SHOWN_LINES = 20;

/** Every line of a text file that differs, by line number: the first ones shown, the rest counted. */
function lineDifferences(expected, actual) {
    const [today, rust] = [expected.split('\n'), actual.split('\n')];
    const differing = [];
    for (let i = 0; i < Math.max(today.length, rust.length); i++) if (today[i] !== rust[i]) differing.push(i);
    const shown = differing.slice(0, SHOWN_LINES).map((i) => {
        let at = 0;
        while (today[i]?.[at] !== undefined && today[i][at] === rust[i]?.[at]) at++;
        const part = (line) => show(line?.slice(Math.max(0, at - 40), at + 80));
        return `\n      line ${i + 1}: today ${part(today[i])}\n      line ${i + 1}: Rust  ${part(rust[i])}`;
    });
    const rest = differing.length - shown.length;
    return `\n    ${differing.length} lines differ:${shown.join('')}${rest ? `\n      and ${rest} more` : ''}`;
}

/** Walks both facts: the signatures the two programs printed differently, and every other difference. */
function factDifferences(today, rust, at = [], owner = {}, found = { signatures: [], other: [] }) {
    if (today === rust) return found;
    const comparable =
        today &&
        rust &&
        typeof today === 'object' &&
        typeof rust === 'object' &&
        Array.isArray(today) === Array.isArray(rust) &&
        isDeepStrictEqual(Object.keys(today).sort(), Object.keys(rust).sort());
    if (comparable) {
        const next = {
            file: today.file ?? today.physicalDir ?? owner.file,
            name: today.name ?? today.module ?? owner.name,
        };
        for (const key of Object.keys(today)) factDifferences(today[key], rust[key], [...at, key], next, found);
    } else if (at.at(-1) === 'sig' && typeof today === 'string' && typeof rust === 'string')
        found.signatures.push({ at, ...owner, today, rust });
    else found.other.push(`$.${at.join('.')}: today ${show(today)}, Rust ${show(rust)}`);
    return found;
}

/**
 * Members only the port prints, each accepted for one function by name and expected in one command. The signature
 * check, which other comparisons use too, stays as strict as it is.
 */
const ACCEPTED_MEMBERS = PARITY_MANIFEST?.acceptedMembers ?? [];

/** The rule whose one member, taken out of the port's text, leaves a signature the check accepts. */
function acceptedMember({ file, name, today, rust }, command, compareSignatures) {
    const rule = ACCEPTED_MEMBERS.find((r) => r.file === file && r.name === name && r.command === command);
    if (!rule) return;
    const printed = `${rule.member}; `;
    const at = rust.indexOf(printed);
    if (at < 0 || !/[{;] $/.test(rust.slice(0, at))) return;
    const rest = compareSignatures(today, rust.slice(0, at) + rust.slice(at + printed.length));
    if (rest.equal || rest.kind)
        return { by: 'member', label: `\`${rule.member}\`, accepted by name`, kind: rest.kind };
}

/** Prints where each member accepted by name was found; a command that no longer has its own is a failure. */
function acceptedMembers(commands, found) {
    return ACCEPTED_MEMBERS.flatMap((rule) => {
        const { file, name, member, command } = rule;
        const where = found.filter((f) => f.file === file && f.name === name).map((f) => f.command);
        const what = `${file} ${name} \`${member}\``;
        say(`  Accepted by name: ${what}: found in ${where.join(', ') || 'no command'}.`);
        return commands.includes(command) && !where.includes(command)
            ? [`signature check: ${what} is accepted by name and no longer found in ${command}`]
            : [];
    });
}

/**
 * The one type the port writes out where today's build prints its name, accepted in the summaries of one commit and
 * only where the written text is the declaration in that commit. `expected` signatures show it: none, or more, fails.
 */
const WRITTEN_OUT = PARITY_MANIFEST?.writtenOut ?? {
    type: '',
    declaredIn: '',
    entry: '',
    command: '',
    expected: 0,
    repositoryKey: '',
};

/** The tokens of TypeScript text without spacing and comments, strings by value. */
function typeTokens(text) {
    const { createScanner } = require('typescript/ast/scanner');
    const { SyntaxKind } = require('typescript/ast');
    const skipped = ['WhitespaceTrivia', 'NewLineTrivia', 'SingleLineCommentTrivia', 'MultiLineCommentTrivia'];
    const scanner = createScanner(false, 0, text);
    const found = [];
    for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
        if (skipped.includes(SyntaxKind[kind])) continue;
        const quoted = kind === SyntaxKind.StringLiteral;
        const value = quoted ? JSON.stringify(scanner.getTokenValue()) : scanner.getTokenText();
        found.push({ value, start: scanner.getTokenStart(), end: scanner.getTokenEnd() });
    }
    return found;
}

/** The names a file imports or re-exports by name, each with the module it comes from. */
function namedModules(text, keyword) {
    const clause = new RegExp(`\\b${keyword}(?: type)?\\s*\\{([^}]*)\\}\\s*from\\s*["']([^"']+)["']`, 'g');
    return new Map(
        [...text.matchAll(clause)].flatMap(([, names, from]) =>
            names.split(',').map((name) => [name.trim().replace(/^type /, ''), from]),
        ),
    );
}

/**
 * From the files `read` gives: a function that puts the type's name into the port's signature wherever it writes out
 * the declaration and today's signature prints the name. The two are matched by order of appearance, so a place where
 * both write it out stays as it is. An imported name in the declaration may be printed through the package's own
 * entry and nothing else, and only while that entry re-exports the name from the module the declaration takes it from.
 */
function writtenOutType({ type, declaredIn, entry }, read) {
    const { dirname, join } = path.posix;
    const declaring = read(declaredIn);
    const imports = namedModules(declaring, 'import');
    const exports = namedModules(read(entry), 'export');
    const reexported = (name) =>
        exports.has(name) && join(dirname(declaredIn), imports.get(name)) === join(dirname(entry), exports.get(name));
    const packageName = JSON.parse(read(join(dirname(dirname(entry)), 'package.json'))).name;
    const all = typeTokens(declaring);
    const at = all.findIndex((t, i) => t.value === 'type' && all[i + 1]?.value === type && all[i + 2]?.value === '=');
    if (at < 0) throw new Error(`${declaredIn} declares no type ${type}`);
    const declared = [];
    for (let i = at + 3, depth = 0; i < all.length && (depth || all[i].value !== ';'); i++) {
        depth += /^[([{<]$/.test(all[i].value) ? 1 : /^[)\]}>]$/.test(all[i].value) ? -1 : 0;
        declared.push(all[i].value);
    }
    /** Every place a text names the type: by its name, or written out, then with the name it stands for. */
    const sites = (text, file) => {
        const leads = (quoted) => {
            const from = JSON.parse(quoted);
            const relative = from.startsWith('.') && join(dirname(file), from) === entry.replace(/ts$/, 'js');
            return from === packageName || relative;
        };
        const tokens = typeTokens(text);
        const found = [];
        for (let start = 0; start < tokens.length; start++) {
            let i = start;
            const through = new Set();
            const whole = declared.every((value) => {
                if (imports.has(value)) {
                    let from;
                    const [word, open, spec, close, dot] = tokens.slice(i, i + 5).map((t) => t.value);
                    if (word === 'import' && open === '(' && close === ')' && dot === '.') {
                        if (!leads(spec)) return false;
                        from = spec;
                        i += 5;
                    }
                    through.add(from);
                    if (!reexported(value) && from) return false;
                }
                return tokens[i++]?.value === value;
            });
            if (whole && through.size <= 1 && tokens[start - 1]?.value !== '.') {
                const [from] = through;
                const printed = from ? `import(${from}).${type}` : type;
                found.push({ from: tokens[start].start, to: tokens[i - 1].end, printed });
                start = i - 1;
            } else if (tokens[start].value === type) found.push({});
        }
        return found;
    };
    return (today, rust, file) => {
        const [ours, theirs] = [sites(today, file), sites(rust, file)];
        if (ours.length !== theirs.length) return rust;
        return theirs.reduceRight(
            (out, { from, to, printed }, i) =>
                printed && !ours[i].printed ? out.slice(0, from) + printed + out.slice(to) : out,
            rust,
        );
    };
}

/** The declaration as the analysed commit holds it, read from Git's objects. */
function writtenOutOfCommit() {
    const entry = LARGE_REPOSITORIES[WRITTEN_OUT.repositoryKey];
    if (!entry) return undefined;
    const [repository, revision] = entry;
    return writtenOutType(WRITTEN_OUT, (file) => {
        const shown = spawnSync('git', ['-C', repository, 'show', `${revision}:${file}`], { encoding: 'utf8' });
        if (shown.status !== 0) throw new Error(`${file} cannot be read at ${revision}: ${show(shown.stderr)}`);
        return shown.stdout;
    });
}

/** Accepts a signature that the check passes once the type's name stands where the port writes it out. */
function acceptedType({ file, today, rust }, writtenOut, compareSignatures) {
    const named = writtenOut?.(today, rust, file);
    if (named === undefined || named === rust) return;
    const rest = compareSignatures(today, named);
    if (rest.equal || rest.kind)
        return {
            by: WRITTEN_OUT.type,
            label: `\`${WRITTEN_OUT.type}\` written out, accepted by name`,
            kind: rest.kind,
        };
}

/** Printed on every run: how often the written-out type was accepted against how often it may be. */
function writtenOutCount(commands, found) {
    const { type, command, expected } = WRITTEN_OUT;
    const count = found.filter((f) => f.by === type && f.command === command).length;
    say(`  Written out and accepted by name: ${type}: expected ${expected}, found ${count}.`);
    return commands.includes(command) && (!count || count > expected)
        ? [`signature check: ${type} written out: expected ${expected} in ${command}, found ${count}`]
        : [];
}

/**
 * Whether the two programs' files differ only by what follows from signatures printed differently in the accepted
 * ways: today's build, given its own facts with the port's signatures, must write exactly the port's files. Returns
 * the places that show in those files and how many signatures differ in each way, or why it is not accepted.
 */
function signatureVerdict(facts, today, rust, encode, { writtenOut, command } = {}) {
    const { compareSignatures } = require(SIGNATURE_CHECK);
    const { signatures, other } = factDifferences(facts.today, facts.rust);
    if (other.length) return { why: `the facts differ beyond their signatures: ${other[0]}` };
    const kinds = {};
    const named = [];
    for (const signature of signatures) {
        const strict = compareSignatures(signature.today, signature.rust);
        const accepted = strict.kind
            ? undefined
            : (acceptedMember(signature, command, compareSignatures) ??
              acceptedType(signature, writtenOut, compareSignatures));
        if (accepted) named.push({ file: signature.file, name: signature.name, by: accepted.by });
        else if (!strict.kind)
            return { why: `a new kind of difference in ${signature.file} ${signature.name}: ${strict.difference}` };
        const kind = accepted ? accepted.kind : strict.kind;
        signature.kind = kind ?? accepted.label;
        if (kind) kinds[kind] = (kinds[kind] ?? 0) + 1;
    }
    for (const stream of ['exit', 'stdout', 'stderr'])
        if (today[stream] !== rust[stream]) return { why: `${stream} differs` };
    const ported = structuredClone(facts.today);
    const put = ({ at }, value) => (at.slice(0, -1).reduce((node, key) => node[key], ported)[at.at(-1)] = value);
    const unexplained = (encoded, files) =>
        [...new Set([...encoded.keys(), ...files.keys()])].find((n) => encoded.get(n) !== files.get(n)?.toString());
    const original = encode(ported);
    const unmade = unexplained(original, today.files);
    if (unmade) return { why: `today's ${unmade} is not what the compared facts encode to` };
    // A place is a signature that changes the written files by itself; the others are cut before the difference.
    const places = signatures.filter((signature) => {
        put(signature, signature.rust);
        const changed = [...encode(ported)].some(([name, text]) => original.get(name) !== text);
        put(signature, signature.today);
        return changed;
    });
    for (const signature of signatures) put(signature, signature.rust);
    const extra = unexplained(encode(ported), rust.files);
    if (extra) return { why: `${extra} differs by more than follows from the signatures` };
    const counted = [...today.files.keys()].filter(
        (n) => !n.endsWith('.md') && !today.files.get(n).equals(rust.files.get(n)),
    );
    if (counted.length)
        return { why: `${counted.join(', ')} differ: counts or sizes follow from these places and need an approval` };
    return { places, kinds, named };
}

/** Only a summary made from a repository has signatures that each program reads from the source itself. */
const comparesSignatures = (spec) => spec.command === 'summaries' && spec.args.includes('--repo');

/** The options of `archlens-summaries` that decide the facts and how they are written. */
function summaryOptions(args) {
    const option = { type: 'string' };
    const { values } = parseArgs({
        args,
        options: {
            ...Object.fromEntries(
                ['repo', 'rev', 'out', 'layout', 'cache', 'config', 'project'].map((n) => [n, option]),
            ),
            depth: option,
            'max-tokens': option,
            force: { type: 'boolean' },
            json: { type: 'boolean' },
        },
    });
    return {
        repo: path.resolve(values.repo),
        rev: values.rev ?? 'HEAD',
        config: values.config ? JSON.parse(fs.readFileSync(values.config, 'utf8')) : {},
        project: values.project ?? null,
        depth: Number(values.depth ?? need('summaries/model').DEFAULT_SUMMARY_DEPTH),
        maxTokens: Number(values['max-tokens'] ?? need('summaries/model').DEFAULT_SUMMARY_MAX_TOKENS),
        layout: values.layout ?? need('summaries/model').DEFAULT_SUMMARY_LAYOUT,
    };
}

/** Writes today's summary facts of a repository to `file`, as `archlens-summaries` builds them. */
function repositoryFacts(request, file) {
    const { repo, rev, config, project, depth, maxTokens } = JSON.parse(request);
    const checked = need('core/config').validateConfig(structuredClone(config));
    if (project) checked.project = project;
    const { readGit, resolveRevision } = need('core/snapshots');
    const snapshot = readGit(repo, resolveRevision(repo, rev), checked);
    const analysis = need('core/analyze').analyze(snapshot, checked);
    const { isConfig } = need('core/util');
    const { fromAnalysis, buildSummariesFacts } = need('summaries/facts');
    const input = fromAnalysis(analysis, snapshot.files, {
        repoName: path.basename(repo),
        configFilesCount: Object.keys(snapshot.files).filter((p) => isConfig(p)).length,
        depth,
        maxTokens,
    });
    fs.writeFileSync(file, JSON.stringify(buildSummariesFacts(input)));
}

/** The summary facts of a command's repository from both programs, with the signatures uncut. */
function bothFacts(options) {
    const dir = path.join(WORK, 'facts');
    fresh(dir);
    const done = (name, argv) => {
        const memory = path.join(dir, 'peak');
        const [command, ...args] = measuring(memory, argv);
        const started = Date.now();
        const ran = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 2 ** 30 });
        say(`      ${name} facts: ${seconds(started)}, peak ${gib(readPeak(memory))}`);
        if (ran.status !== 0) throw new Error(`reading the facts failed: ${show(ran.stderr)}`);
    };
    const today = path.join(dir, 'today.json');
    const own = [HEAP, __filename, '--repository-facts', JSON.stringify(options), '--facts-out', today];
    done('today', [process.execPath, ...own]);
    const { repo, rev, config, project, depth, maxTokens } = options;
    const cases = path.join(dir, 'cases.jsonl');
    const answered = path.join(dir, 'answered.jsonl');
    const args = [repo, rev, config, project, depth, maxTokens];
    fs.writeFileSync(cases, `${JSON.stringify({ id: 'facts', seam: 'summaries/facts.repository', args })}\n`);
    const flags = ['--cases', cases, '--blobs', dir, '--out', answered, '--memory', path.join(dir, 'memory')];
    done('Rust', [path.join(BIN, 'archlens-replay'), 'picture-cases', ...flags]);
    const answer = JSON.parse(fs.readFileSync(answered, 'utf8'));
    if (!('ok' in answer)) throw new Error(`Rust gave no facts: ${show(answer)}`);
    return { today: JSON.parse(fs.readFileSync(today, 'utf8')), rust: answer.ok };
}

/** The files `archlens-summaries` writes for `facts`. */
function summaryFiles(facts, layout) {
    const bundle = need('summaries/encode').encodeSummaries(facts, { layout });
    const files = new Map(bundle.sections.map((s) => [s.sectionFile, s.text]));
    if (bundle.ignoreFile) files.set(bundle.ignoreFile.file, bundle.ignoreFile.text);
    files.set('manifest.tsv', bundle.manifestTsv);
    files.set('manifest.json', `${JSON.stringify(bundle.manifest, null, 2)}\n`);
    return files;
}

/** The signature check for one command on a repository. */
function checkedSignatures(spec, today, rust) {
    try {
        const options = summaryOptions(spec.args);
        const facts = bothFacts(options);
        const factsSwapped = swappedKeys(facts.today, facts.rust);
        const encode = (ported) => summaryFiles(ported, options.layout);
        const writtenOut = spec.name === WRITTEN_OUT.command ? writtenOutOfCommit() : undefined;
        return { factsSwapped, ...signatureVerdict(facts, today, rust, encode, { writtenOut, command: spec.name }) };
    } catch (error) {
        return { why: error.message };
    }
}

function resolveRecorded(value) {
    if (Array.isArray(value)) return value.map(resolveRecorded);
    if (value === null || typeof value !== 'object') return value;
    if (typeof value.$blob === 'string')
        return resolveRecorded(JSON.parse(fs.readFileSync(path.join(CASES, 'blobs', `${value.$blob}.json`), 'utf8')));
    if (typeof value.$bytes === 'string') return [...Buffer.from(value.$bytes, 'base64')];
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRecorded(v)]));
}

/**
 * Ruled: the recorded calls the port refuses while reading, which no output is compared for, each with the test whose
 * run records it. Their inputs are made up by those tests: a coverage file and histories written by hand, the latter
 * on reviews of a made-up repository. A name is the function and a digest of its arguments without how long each side
 * of the review took to analyse (`review.base` and `review.head` `metrics.elapsedMs`), which no two recordings repeat.
 * Inputs that differ only in that share a name, so the number of calls under a name is not fixed.
 */
const UNREAD_RULED = {
    'pictures/facts.buildCoverageFacts 7b2001504d5d': 'tests/pictures.test.cjs',
    'workspace/history.chainRenames 23a78267aca7': 'tests/review-tree.test.cjs',
    'pictures/facts.buildLinkChangesFacts 3b6172fe7759': 'tests/review-tree.test.cjs',
    'pictures/facts.buildLinkChangesFacts 752bfc4fa71f': 'tests/review-tree.test.cjs',
    'pictures/facts.buildQuietChangesFacts 3b6172fe7759': 'tests/review-tree.test.cjs',
    'pictures/facts.buildCoverageFacts ffc503c2c175': 'tests/review-tree.test.cjs',
    'pictures/facts.buildCoChangeFacts 3b6172fe7759': 'tests/review-tree.test.cjs',
    'pictures/facts.buildLinkChangesFacts 5ecb0256ff39': 'tests/review-tree.test.cjs',
    'pictures/facts.buildLinkChangesFacts a3ab79b02a3f': 'tests/review-tree.test.cjs',
    'pictures/facts.buildQuietChangesFacts 5ecb0256ff39': 'tests/review-tree.test.cjs',
    'pictures/facts.buildCoverageFacts 5483aa831225': 'tests/review-tree.test.cjs',
    'pictures/facts.buildCoChangeFacts 5ecb0256ff39': 'tests/review-tree.test.cjs',
};

const steadyName = (item) => {
    const args = resolveRecorded(item.args);
    for (const arg of args) for (const side of ['base', 'head']) delete arg?.review?.[side]?.metrics?.elapsedMs;
    return `${item.seam} ${sha256(JSON.stringify(args)).slice(0, 12)}`;
};

/**
 * `calls` holds the number of refused calls under each name. A name that is not ruled fails every run; a ruled one
 * that was not found fails where `inRun` says the run ran its function and recorded its test.
 */
function unreadFailures(calls, inRun) {
    const ruled = Object.keys(UNREAD_RULED);
    say(`Refused while read: ${ruled.length} inputs are ruled, ${calls.size} found. A ruled one is made up by a test.`);
    for (const name of new Set([...ruled, ...[...calls.keys()].sort()]))
        say(`  ${calls.get(name) ?? 0} calls, ${name}: ${UNREAD_RULED[name] ?? 'NOT RULED'}`);
    return [
        ...[...calls.keys()].flatMap((n) => (n in UNREAD_RULED ? [] : [`refused while read, not ruled: ${n}`])),
        ...ruled.flatMap((n) => (calls.has(n) || !inRun(n) ? [] : [`refused while read, ruled but not found: ${n}`])),
    ];
}

/** A copy that differs in one place. */
function damage(value) {
    if (typeof value === 'number') return value + 1;
    if (typeof value === 'string') return `${value}!`;
    if (value === null || typeof value !== 'object') return 'damaged';
    const key = Object.keys(value)[0];
    if (key === undefined) return 'damaged';
    const copy = Array.isArray(value) ? [...value] : { ...value };
    copy[key] = damage(copy[key]);
    return copy;
}

/** One process for each saved review and each module group, so none holds everything at once. */
/** A replay process holds its inputs parsed, at several times their size on disk. */
const INPUT_BYTES_PER_PROCESS = 200 * 1024 * 1024;

/** Cases by module and saved review, cut so that no process reads much more than the limit. */
function caseGroups(lines) {
    const groups = new Map();
    const parts = new Map();
    const sizes = new Map();
    const size = (name) => {
        if (!sizes.has(name)) sizes.set(name, fs.statSync(path.join(CASES, 'blobs', `${name}.json`)).size);
        return sizes.get(name);
    };
    for (const line of lines) {
        const { seam, args } = JSON.parse(line);
        const review = args.find((a) => a?.$review)?.$review;
        const key = `${seam.split('.')[0]}${review ? ` on ${path.basename(review)}` : ''}`;
        const blobs = [...line.matchAll(/"\$blob":"(\w+)"/g)].map((m) => m[1]);
        let part = parts.get(key);
        const added = () => [...new Set(blobs)].filter((b) => !part.blobs.has(b)).reduce((n, b) => n + size(b), 0);
        if (!part || (part.bytes && part.bytes + added() > INPUT_BYTES_PER_PROCESS)) {
            part = { number: (part?.number ?? 0) + 1, blobs: new Set(), bytes: 0 };
            parts.set(key, part);
        }
        part.bytes += added();
        for (const blob of blobs) part.blobs.add(blob);
        const name = part.number > 1 ? `${key} part ${part.number}` : key;
        if (!groups.has(name)) groups.set(name, []);
        groups.get(name).push(line);
    }
    return groups;
}

/**
 * Keeps the results of an earlier, stopped run if nothing they depend on has changed: what was recorded (which
 * covers dist and the saved reviews), the Rust sources and these two scripts. Otherwise forgets them.
 */
function resume(corrupt) {
    const crates = path.join(ROOT, 'crates');
    const sources = walk(crates)
        .filter((file) => !file.startsWith(`target${path.sep}`))
        .sort()
        .map((file) => path.join(crates, file));
    const inputs = [
        path.join(CASES, 'recorded.stamp'),
        __filename,
        RECORDER,
        SIGNATURE_CHECK,
        path.join(ROOT, 'Cargo.toml'),
        path.join(ROOT, 'Cargo.lock'),
        ...sources,
    ].map((file) => [file, fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null]);
    const stand = Object.entries(process.env).filter(([name]) => name.startsWith('SELFTEST_'));
    const fingerprint = sha256(JSON.stringify([inputs, stand, corrupt ?? null]));
    const [first, ...rest] = fs.existsSync(PROGRESS) ? fs.readFileSync(PROGRESS, 'utf8').split('\n') : [];
    finished.clear();
    if (first === fingerprint) {
        // A run stopped while writing leaves a last line that is not whole.
        for (const line of rest.filter((l) => l.endsWith('}'))) {
            const { key, result } = JSON.parse(line);
            finished.set(key, result);
        }
    } else {
        fs.writeFileSync(PROGRESS, `${fingerprint}\n`);
        fresh(DIFFERENCES);
        fresh(IMAGES);
    }
    fs.mkdirSync(DIFFERENCES, { recursive: true });
    fs.mkdirSync(IMAGES, { recursive: true });
    say(`Results kept from an earlier run on the same inputs: ${finished.size}.`);
}

function keep(key, result) {
    finished.set(key, result);
    fs.appendFileSync(PROGRESS, `${JSON.stringify({ key, result })}\n`);
}

/** Writes both values whole, since the line naming a difference only shows where it starts. */
function keepDifference(id, expected, actual) {
    const file = path.join(DIFFERENCES, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ expected, actual }, null, 1));
    return file;
}

async function replay(lines, corrupt, failures, swapped, refusedUnread) {
    const file = path.join(CASES, 'replayed.jsonl');
    const out = path.join(CASES, 'answered.jsonl');
    const memory = path.join(CASES, 'replay-memory');
    const blobs = path.join(CASES, 'blobs');
    const counts = new Map();
    const modules = {};
    let damaged = false;
    let peak = 0;
    const registrations = [];
    // Every kind of call is seen early: the groups that read a large review come last.
    const rank = (name) => (isLarge(name) ? (onLargest(name) ? 1 : 2) : 0);
    const groups = [...caseGroups(lines)].sort(([a], [b]) => rank(a) - rank(b));
    for (const [name, group] of groups) {
        const key = `replay ${name} ${sha256(group.join('\n'))}`;
        let result = finished.get(key);
        const kept = Boolean(result);
        if (!kept) {
            const started = Date.now();
            fs.writeFileSync(file, group.map((l) => `${l}\n`).join(''));
            const args = ['picture-cases', '--cases', file, '--blobs', blobs, '--out', out, '--memory', memory];
            await step(`replay ${name}`, () => run(path.join(BIN, 'archlens-replay'), args));
            const answers = new Map(jsonLines(out).map((line) => [JSON.parse(line).id, line]));
            result = { seams: {}, failures: [], said: [], registrations: [], damaged: false, swapped: {}, unread: [] };
            result.used = Number(fs.readFileSync(memory, 'utf8'));
            for (const line of group) {
                const item = JSON.parse(line);
                const count = (result.seams[item.seam] ??= noneCounted());
                const answer = JSON.parse(answers.get(item.id) ?? '{"harness":"no answer"}');
                const expected = resolveRecorded(item.out);
                if (item.after !== undefined) expected.after = resolveRecorded(item.after);
                if (corrupt && !damaged && !result.damaged && item.seam.includes(corrupt) && 'ok' in expected) {
                    expected.ok = damage(expected.ok);
                    result.damaged = true;
                }
                delete answer.id;
                // The port's types can refuse an input before the function sees it: no message of its own to compare.
                const unread = item.refuses && /^(argument|field) /.test(answer.harness ?? '');
                if (unread) result.unread.push(steadyName(item));
                const found = answer.unsupported
                    ? 'picture_cases.rs has no adapter for this function'
                    : item.refuses
                      ? unread
                          ? undefined
                          : answer.err === undefined
                            ? 'TypeScript throws on this input and Rust does not'
                            : difference(expected.err, answer.err, '$.err')
                      : (answer.harness ?? difference(expected, answer));
                if (!item.refuses) {
                    // Compared member by member: the envelope around them is the replay's own.
                    const places = ['ok', 'after'].flatMap((m) => swappedKeys(expected[m], answer[m], `$.${m}`));
                    countSwapped(result.swapped, item.seam, places.length, `case ${item.id} ${places[0]}`);
                }
                if (item.refuses && !found) {
                    const how = unread ? 'refused while read' : 'both refuse with the same message';
                    result.said.push(`${how}: ${item.seam} case ${item.id} (from ${item.source})`);
                }
                if (!found) {
                    // A recorded call that throws is one the test made to see it throw.
                    count[unread ? 'uncompared' : 'err' in expected ? 'refused' : 'compared']++;
                    continue;
                }
                if (RUNTIME_REGISTRATIONS.includes(item.id)) {
                    result.registrations.push(`${item.seam} case ${item.id} (from ${item.source})`);
                    continue;
                }
                count.different++;
                const whole = keepDifference(item.id, expected, answer);
                result.failures.push(
                    `case ${item.id} ${item.seam} (from ${item.source}): ${found}; both values: ${whole}`,
                );
                // Said at once as well, so that a stopped run leaves what it had found.
                say(`differs: ${result.failures.at(-1)}`);
            }
            result.seconds = seconds(started);
            keep(key, result);
        }
        damaged ||= result.damaged;
        peak = Math.max(peak, result.used);
        failures.push(...result.failures);
        mergeSwapped(swapped, result.swapped);
        for (const name of result.unread) refusedUnread.set(name, (refusedUnread.get(name) ?? 0) + 1);
        registrations.push(...result.registrations);
        for (const line of result.said) say(line);
        const total = (modules[name.split(' ')[0]] ??= noneCounted());
        const own = noneCounted();
        for (const [seam, part] of Object.entries(result.seams)) {
            counts.set(seam, addCounted(counts.get(seam) ?? noneCounted(), part));
            addCounted(own, part);
        }
        addCounted(total, own);
        const when = kept
            ? 'kept from an earlier run'
            : `${result.seconds}, peak ${(result.used / 2 ** 20).toFixed(2)} GiB`;
        say(`replayed ${name}: ${counted(own)}, ${when}`);
    }
    for (const found of registrations) say(`runtime registration, not ported: ${found}`);
    if (corrupt && !damaged) failures.push(`--corrupt ${corrupt}: no answered case to damage`);
    say(`Highest peak memory of one replay process: ${(peak / 2 ** 20).toFixed(2)} GiB.`);
    for (const [module, found] of Object.entries(modules).sort()) say(`${module}: ${counted(found)}`);
    for (const [seam, found] of [...counts].sort()) say(`  ${seam}: ${counted(found)}`);
    return counts;
}

/** Runs a few calls that need no saved review, to find a replay that cannot run at all before the long part. */
async function smallReplay(lines) {
    const few = lines.filter((line) => !line.includes('"$review"') && !line.includes('"$blob"')).slice(0, 5);
    if (!few.length) return;
    const file = path.join(CASES, 'replayed.jsonl');
    const out = path.join(CASES, 'answered.jsonl');
    const memory = path.join(CASES, 'replay-memory');
    fs.writeFileSync(file, few.map((l) => `${l}\n`).join(''));
    const args = ['picture-cases', '--cases', file, '--blobs', path.join(CASES, 'blobs'), '--out', out];
    await step('the small replay', () => run(path.join(BIN, 'archlens-replay'), [...args, '--memory', memory]));
    const answered = jsonLines(out).length;
    if (answered !== few.length)
        throw new Error(`The small replay did not run: ${answered} answers to ${few.length} calls.`);
}

// ---- whole commands ----

const COMMANDS = ['pictures', 'summaries', 'diagram'];
const commandReason = (command) =>
    fs.existsSync(path.join(ROOT, `crates/archlens-cli/src/commands/${command}.rs`))
        ? undefined
        : `no crates/archlens-cli/src/commands/${command}.rs`;

function testCommands() {
    const root = path.join(CASES, 'commands');
    return (fs.existsSync(root) ? fs.readdirSync(root).sort() : []).flatMap((name) => {
        const spec = JSON.parse(fs.readFileSync(path.join(root, name, 'command.json'), 'utf8'));
        const one = { name, ...spec, from: path.join(root, name), bothNames: true, fails: spec.exit > 0 };
        if (!spec.args.includes('--inputs')) return [one];
        const allow = '--allow-revision-mismatch';
        const args = spec.args.includes(allow) ? spec.args.filter((a) => a !== allow) : [...spec.args, allow];
        // With the flag flipped the test saw nothing: only a mismatch may be refused, unless it failed before.
        const mayRefuse = one.fails ? '' : 'revision mismatch';
        return [one, { ...one, name: `${name}-mismatch-flipped`, args, fails: false, mayRefuse }];
    });
}

function reviewCommands(left) {
    const { PICTURE_REGISTRY } = need('pictures/render');
    const list = [];
    const add = (command, name, args, extra = {}) =>
        list.push({ name, command, args, outSlot: undefined, files: [], ...extra });
    for (const dir of reviewDirs(REVIEWS)) {
        const label = path.basename(dir);
        const report = ['--report', dir];
        const large = isLarge(label);
        const { sections } = summaryOf(dir);
        const needs = {
            'quiet-changes': 'decisions',
            'co-change': 'history',
            'runtime-routes': 'runtime',
            'runtime-delta': 'runtimeDelta',
        };
        // Whether this form runs on this review; one that does not is named.
        const wanted = (form, most = false) => {
            if (large && !most) left.add(form);
            return !large || most;
        };
        add('pictures', `${label}-views`, report, { bothNames: wanted('the `archlens <command>` spelling') });
        for (const [view, entry] of Object.entries(PICTURE_REGISTRY)) {
            const techniques = Object.keys(entry.techniques);
            for (const technique of techniques.length ? techniques : [undefined])
                for (const mode of ['auto', 'picture', 'text']) {
                    const named = technique ? ['--technique', technique] : [];
                    // A picture writes the image and the cards; a view without one writes the most as text.
                    const most = technique
                        ? mode === 'picture' && technique === (entry.defaultTechnique ?? techniques[0])
                        : mode === 'text';
                    if (!wanted(`${view} ${technique ?? 'text'} --mode ${mode}`, most)) continue;
                    // Refused without the section the view reads, and as a picture where there is no technique.
                    const fails =
                        (needs[view] && !sections.includes(needs[view])) || (mode === 'picture' && !technique);
                    const args = [...report, '--view', view, ...named, '--mode', mode, '--out', 'out'];
                    add('pictures', `${label}-${view}-${technique ?? 'text'}-${mode}`, args, { fails });
                }
        }
        if (wanted('link-changes --all-folders'))
            add('pictures', `${label}-all-folders`, [
                ...report,
                '--view',
                'link-changes',
                '--all-folders',
                '--out',
                'out',
            ]);
        for (const layout of ['flat', 'tree'])
            if (wanted(`summaries --layout ${layout}`, layout === 'tree'))
                add('summaries', `${label}-summaries-${layout}`, [
                    ...report,
                    '--layout',
                    layout,
                    '--json',
                    '--out',
                    'out',
                ]);
        add('diagram', `${label}-diagrams`, report, { bothNames: !large, fails: !sections.includes('diagrams') });
        // The refusals of names that do not exist, on the smallest review.
        if (label === 'diagram-sample') {
            const unknown = ['--view', 'link-changes', '--technique', 'no-such-technique', '--out', 'out'];
            add('pictures', `${label}-unknown-technique`, [...report, ...unknown], { fails: true });
            const noView = [...report, '--view', 'no-such-view', '--out', 'out'];
            add('pictures', `${label}-unknown-view`, noView, { fails: true });
            // An empty name is given, not left out: each view and mode says what today's build says to it.
            add('pictures', `${label}-empty-technique-no-view`, [...report, '--technique', '']);
            for (const view of Object.keys(PICTURE_REGISTRY))
                for (const mode of ['auto', 'picture', 'text']) {
                    const empty = ['--view', view, '--technique', '', '--mode', mode, '--out', 'out'];
                    // In auto mode the size of the text decides whether a picture, and with it the refusal, comes.
                    const fails = (needs[view] && !sections.includes(needs[view])) || mode === 'picture';
                    const mayRefuse = mode === 'auto' ? 'has no picture renderer' : undefined;
                    const args = [...report, ...empty];
                    add('pictures', `${label}-${view}-empty-technique-${mode}`, args, { fails, mayRefuse });
                }
        }
        for (const d of summaryOf(dir).diagrams) {
            add('diagram', `${label}-diagram-${d.id}`, [...report, '--diagram', d.id]);
            for (const box of d.boxes)
                add('diagram', `${label}-diagram-${d.id}-${box}`, [...report, '--diagram', d.id, '--box', box]);
        }
    }
    return list;
}

function repositoryCommands() {
    const settings = path.join(WORK, 'settings');
    fresh(settings);
    const config = (name, value) => {
        fs.writeFileSync(path.join(settings, name), value);
        return path.join(settings, name);
    };
    const good = config('good.json', '{"exclude":["docs/**"]}');
    const changed = config('changed.json', '{"exclude":["examples/**"]}');
    const repo = ['--repo', ROOT, '--rev', SUMMARIZABLE, '--out', 'out'];
    const variants = {
        rev: [],
        'earlier-rev': ['--rev', `${SUMMARIZABLE}~1`],
        tree: ['--layout', 'tree', '--json'],
        config: ['--config', good],
        'config-unknown-key': ['--config', config('unknown.json', '{"nope":1}')],
        'config-not-json': ['--config', config('broken.json', '{')],
        'config-missing': ['--config', path.join(settings, 'absent.json')],
        project: ['--project', 'tsconfig.json'],
        'project-missing': ['--project', 'absent.json'],
        limits: ['--depth', '2', '--max-tokens', '120'],
        'bad-depth': ['--depth', '1e2'],
        'bad-max-tokens': ['--max-tokens', ' 0x10 '],
        'bad-rev': ['--rev', 'no-such-revision'],
        force: ['--force'],
    };
    const list = Object.entries(variants).map(([name, args]) => ({
        name: `repository-${name}`,
        command: 'summaries',
        args: [...repo, ...args],
        files: [],
        absent: name === 'config-missing' ? [args[1]] : undefined,
        fails: ['config-unknown-key', 'config-not-json', 'config-missing', 'project-missing', 'bad-rev'].includes(name),
    }));
    for (const [name, [repository, revision]] of Object.entries(LARGE_REPOSITORIES)) {
        const refPrefix = PARITY_MANIFEST?.captureFilePrefixes?.[name] ?? revision.slice(0, 9);
        const inputs = JSON.parse(fs.readFileSync(path.join(INPUTS, `${refPrefix}.json`), 'utf8'));
        const captured = config(`${name}.json`, JSON.stringify(inputs.config));
        list.push({
            name: `repository-${name}`,
            command: 'summaries',
            args: ['--repo', repository, '--rev', revision, '--config', captured, '--out', 'out'],
            files: [],
            comparesFacts: true,
        });
    }
    // Whatever is checked out, read without `--rev`.
    const head = ['--repo', ROOT, '--out', 'out'];
    list.push({ name: 'repository-head', command: 'summaries', args: head, files: [] });
    // Run in this order: each pair of builds keeps its own cache directory across the three.
    for (const [name, extra] of [
        ['cache-first', []],
        ['cache-second', []],
        ['cache-changed-config', ['--config', changed]],
    ])
        list.push({
            name: `repository-${name}`,
            command: 'summaries',
            args: [...repo, '--cache', 'CACHE', ...extra],
            files: [],
        });
    for (const command of COMMANDS) {
        list.push({ name: `${command}-help`, command, args: ['--help'], files: [], bothNames: true });
        const refused = { files: [], bothNames: true, fails: true };
        list.push({ name: `${command}-unknown-flag`, command, args: ['--nope'], ...refused });
        list.push({ name: `${command}-nothing`, command, args: [], ...refused });
    }
    return list;
}

function execute(spec, side, launcher) {
    const dir = path.join(WORK, 'run');
    fresh(dir);
    // Paths are the same for both builds, so messages that quote them compare as they are.
    const slot = (id) => (id === spec.outSlot ? 'out' : `in${id}`);
    for (const id of spec.files) {
        const from = path.join(spec.from, id);
        if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, slot(id)), { recursive: true });
    }
    // Each build has its own cache but is given the same path for it, since output may quote the path.
    const cache = path.join(WORK, 'cache');
    const kept = path.join(WORK, `cache-${side}`);
    fs.rmSync(cache, { recursive: true, force: true });
    if (spec.args.includes('CACHE') && fs.existsSync(kept)) fs.renameSync(kept, cache);
    const out = path.join(dir, 'out');
    for (const [file, text] of Object.entries(spec.holds ?? {})) {
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, file), text);
    }
    // `OUTDIR` stands for the output folder as an absolute path, the same one for both builds.
    const named = { CACHE: cache, OUTDIR: out };
    const args = spec.args.map((a) => named[a] ?? a.replace(/\{(\d+)\}/g, (_, id) => slot(id)));
    const cwd = spec.cwd === undefined ? dir : path.join(dir, spec.cwd);
    fs.mkdirSync(cwd, { recursive: true });
    const svg = path.join(WORK, 'today.svg');
    fs.rmSync(svg, { force: true });
    const memory = path.join(WORK, 'command-memory');
    fs.rmSync(memory, { force: true });
    const argv =
        side === 'today'
            ? [process.execPath, HEAP, '--require', RECORDER, path.join(ROOT, `dist/cli/${spec.command}.js`), ...args]
            : [...launcher, ...args];
    const env =
        side === 'today' ? { ...process.env, ARCHLENS_ENGINE: 'typescript', ARCHLENS_PARITY_SVG: svg } : process.env;
    const [measure, ...measured] = measuring(memory, argv);
    const started = Date.now();
    const done = spawnSync(measure, measured, { cwd, env, maxBuffer: 2 ** 30 });
    const peak = readPeak(memory);
    say(`      ${side} ${path.basename(launcher?.[0] ?? spec.command)}: ${seconds(started)}, peak ${gib(peak)}`);
    if (fs.existsSync(cache)) {
        fs.rmSync(kept, { recursive: true, force: true });
        fs.renameSync(cache, kept);
    }
    // Where the run folder holds only the output folder, anything else in it was written outside `--out`.
    const beside = spec.confined ? fs.readdirSync(dir).filter((name) => name !== 'out') : [];
    if (beside.length) throw new Error(`${side} ${spec.name} wrote outside its output folder: ${beside.join(', ')}`);
    const files = new Map(walk(out).map((f) => [f, fs.readFileSync(path.join(out, f))]));
    return {
        exit: done.status ?? `${done.signal}`,
        stdout: done.stdout?.toString() ?? '',
        stderr: done.stderr?.toString() ?? '',
        files,
        folders: folders(out),
        svg: fs.existsSync(svg) ? fs.readFileSync(svg, 'utf8') : undefined,
        peak,
        seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
    };
}

/** The folders under `dir`, itself among them: a refused command may leave an empty one behind. */
const folders = (dir) =>
    fs.existsSync(dir)
        ? [
              '.',
              ...fs
                  .readdirSync(dir, { withFileTypes: true, recursive: true })
                  .filter((e) => e.isDirectory())
                  .map((e) => path.relative(dir, path.join(e.parentPath, e.name))),
          ].sort()
        : [];

/** A review is its top folder file, which holds the digests of all the others. */
const contents = (target) => {
    if (!fs.existsSync(target)) return null;
    if (!fs.statSync(target).isDirectory()) return sha256(fs.readFileSync(target));
    const top = path.join(target, 'report', 'folder.json');
    if (fs.existsSync(top)) return sha256(fs.readFileSync(top));
    return walk(target)
        .sort()
        .map((file) => [file, sha256(fs.readFileSync(path.join(target, file)))]);
};
let buildOfToday;

/** Today's answer to \`spec\`, from an earlier run if neither the build nor the command nor its inputs changed. */
function today(spec) {
    // The cache commands build on one another, and this one reads whatever is checked out.
    if (spec.args.includes('CACHE') || spec.name === 'repository-head') return execute(spec, 'today');
    const dist = path.join(ROOT, 'dist');
    buildOfToday ??= sha256(JSON.stringify([process.version, contents(dist), contents(RECORDER)]));
    // A repository is not read for this: the command names the commit, and its objects do not change.
    const inputs = spec.args.filter((a, i) => path.isAbsolute(a) && spec.args[i - 1] !== '--repo').map(contents);
    const given = [
        buildOfToday,
        spec.command,
        spec.args,
        spec.outSlot,
        inputs,
        spec.from ? contents(spec.from) : null,
        ...(spec.cwd ? [spec.cwd] : []),
        ...(spec.holds ? [spec.holds] : []),
    ];
    const file = path.join(TODAY, `${sha256(JSON.stringify(given))}.json`);
    if (fs.existsSync(file)) {
        const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
        say(`      today: kept from an earlier run (${kept.seconds} s, peak ${gib(kept.peak)})`);
        return { ...kept, files: new Map(kept.files.map(([name, text]) => [name, Buffer.from(text, 'base64')])) };
    }
    const result = execute(spec, 'today');
    if (typeof result.exit === 'number') {
        fs.mkdirSync(TODAY, { recursive: true });
        const files = [...result.files].map(([name, bytes]) => [name, bytes.toString('base64')]);
        fs.writeFileSync(file, JSON.stringify({ ...result, files }));
    }
    return result;
}

/** A copy of a test command's files in which the history of its review has the fields its type requires. */
function completedCopy(spec) {
    const from = path.join(WORK, 'completed', spec.name);
    fs.rmSync(from, { recursive: true, force: true });
    fs.cpSync(spec.from, from, { recursive: true });
    const review = reviewOf({ ...spec, from });
    const history = JSON.parse(fs.readFileSync(path.join(review, 'history.json'), 'utf8'));
    history.schemaVersion ??= 1;
    for (const event of history.events) event.files ??= [];
    const text = JSON.stringify(history);
    fs.writeFileSync(path.join(review, 'history.json'), text);
    const top = path.join(review, 'report', 'folder.json');
    const folder = { ...JSON.parse(fs.readFileSync(top, 'utf8')), history: sha256(text) };
    fs.writeFileSync(top, JSON.stringify(folder));
    return { ...spec, from };
}

/** Whether the port refused a review naming the file it was given and the field it lacks. */
const refusedByName = (rust) =>
    rust.exit !== 0 && /Invalid ReviewViewsData in in\d+ at history\S*: missing field `\w+`/.test(rust.stderr);

/** The message of a command that ran to the end and whose picture then failed its own check. */
const REFUSED_AFTER_WORK = 'Picture verification failed: ';
/**
 * Ruled: the commands on the saved reviews that today's build refuses so, each with what follows that opening. A
 * command's name is its review and its form. Another command, a missing one or another message fails.
 */
const REFUSED_AFTER_WORK_RULED = {
    'crate-graph-old-shape-quiet-changes-treemap-picture': 'RV2-T1 track headers != tracks',
    'diagram-sample-quiet-changes-treemap-picture': 'RV2-T1 track headers != tracks',
    'this-repository-history-coverage-board-auto':
        'Mark bar (examples/authoring/diagram-sample/lines) size 5.89x11 < 6px',
    'this-repository-history-coverage-board-picture':
        'Mark bar (examples/authoring/diagram-sample/lines) size 5.89x11 < 6px',
    ...(PARITY_MANIFEST?.refusedAfterWorkRuled ?? {}),
};

/**
 * Ruled by name: the crafted commands on which the port is meant to differ. Each passes only if both programs do
 * exactly what is written here, and is counted apart from the equal ones.
 */
const DIFFERS_RULED = {
    // TypeScript looks at the path as typed, finds nothing there, and writes into a folder that holds a file.
    'out-missing-into-filled': {
        today: { exit: 0, stderr: '', writes: ['kept.txt', 'overview.png', 'cards/INDEX.txt'] },
        rust: {
            exit: 1,
            stderr: 'Output directory already exists and is not empty: missing/../..\n',
            files: { 'kept.txt': 'kept\n' },
            folders: ['.', 'deep'],
        },
    },
    'coverage-branch-not-a-list': {
        today: { exit: 1, stderr: 'arr.filter is not a function\n', files: {}, folders: [] },
        rust: {
            exit: 1,
            stderr: 'Coverage for src/a/one.ts has a branch that is not a list.\n',
            files: {},
            folders: [],
        },
    },
};

/** What a run of the command \`name\` did that its ruled difference does not allow; nothing if it is as ruled. */
function notAsRuled(name, today, rust) {
    const wrong = [];
    for (const [side, done] of Object.entries({ today, rust })) {
        const want = DIFFERS_RULED[name][side];
        if (done.exit !== want.exit) wrong.push(`${side} exit ${done.exit}, ruled ${want.exit}`);
        if (done.stderr !== want.stderr) wrong.push(`${side} stderr ${show(done.stderr)}`);
        if (want.exit !== 0 && done.stdout !== '') wrong.push(`${side} stdout ${show(done.stdout)}`);
        for (const file of want.writes ?? []) if (!done.files.has(file)) wrong.push(`${side} did not leave ${file}`);
        if (want.files) {
            const left = Object.fromEntries([...done.files].map(([file, bytes]) => [file, bytes.toString()]));
            if (!isDeepStrictEqual(left, want.files)) wrong.push(`${side} left ${Object.keys(left).join(', ')}`);
        }
        if (want.folders && !isDeepStrictEqual(done.folders, want.folders))
            wrong.push(`${side} left the folders ${done.folders.join(', ')}`);
    }
    return wrong.length ? wrong.join('; ') : undefined;
}

/** The ways a case can be counted. One that no real output was compared for is never counted as compared. */
const KINDS_COUNTED = {
    compared: 'compared with real output',
    full: 'refused by both after full work',
    refused: 'refused by both with the same message (built to be refused)',
    uncompared: 'not compared',
    different: 'different',
};
const noneCounted = () => Object.fromEntries(Object.keys(KINDS_COUNTED).map((kind) => [kind, 0]));
const addCounted = (into, from) => {
    for (const kind of Object.keys(KINDS_COUNTED)) into[kind] += from[kind] ?? 0;
    return into;
};
const counted = (found) =>
    Object.entries(KINDS_COUNTED)
        .map(([kind, text]) => `${found[kind]} ${text}`)
        .join(', ');

/**
 * Every command refused after full work by name. One that is not as ruled fails every run; a ruled one that was not
 * found fails only where `inRun` says the run had it to find.
 */
function refusedAfterWork(found, inRun) {
    const ruled = Object.entries(REFUSED_AFTER_WORK_RULED);
    say(`Refused by both after full work: expected ${ruled.length}, found ${found.size}.`);
    for (const [name, message] of [...found].sort()) say(`  ${name}: ${message}`);
    const unruled = [...found].filter(
        ([name, message]) => message !== `${REFUSED_AFTER_WORK}${REFUSED_AFTER_WORK_RULED[name]}`,
    );
    return [
        ...unruled.map(([name, message]) => `refused by both after full work, not as ruled: ${name}: ${message}`),
        ...ruled.flatMap(([name]) =>
            found.has(name) || !inRun(name) ? [] : [`refused by both after full work, ruled but not found: ${name}`],
        ),
    ];
}

/** Counts a command both programs ran alike: a failure both report is a match only where the case is meant to fail. */
function countAlike(result, spec, expected) {
    const failed = expected.exit !== 0;
    // Exit code, output and what was left behind are already known to be equal here.
    if (failed && expected.stderr.startsWith(REFUSED_AFTER_WORK)) {
        result.full++;
        result.afterWork.push([spec.name, expected.stderr.trim()]);
        return;
    }
    const meant = spec.fails || (spec.mayRefuse !== undefined && new RegExp(spec.mayRefuse).test(expected.stderr));
    if (failed && meant) result.refused++;
    else if (!failed && !spec.fails) result.compared++;
    else {
        result.uncompared++;
        const why = failed
            ? `both fail and nothing says they should: ${show(expected.stderr)}`
            : 'is meant to be refused and was answered';
        result.failures.push(`command ${spec.name}: ${why}`);
    }
}

/** Runs one command on both builds. */
function runCommand(spec, position) {
    const started = Date.now();
    say(`start command ${position} ${spec.name}`);
    const measured = onLargest(spec.name);
    const expected = today(spec);
    const launchers = [[path.join(BIN, `archlens-${spec.command}`)]];
    if (spec.bothNames) launchers.push([path.join(BIN, 'archlens'), spec.command]);
    const result = {
        ...noneCounted(),
        afterWork: [],
        failures: [],
        pairs: [],
        places: [],
        kinds: {},
        named: [],
        ruled: [],
        swapped: {},
    };
    let refused = false;
    if (measured)
        result.cost = { today: { peak: expected.peak, seconds: expected.seconds }, rust: { peak: 0, seconds: 0 } };
    // A run ended by a signal says nothing about the build, so it is not kept.
    result.stopped = typeof expected.exit === 'string';
    // These builds answered nothing at all, or today's command refused: the tooling, not a difference.
    result.broken = expected.exit !== 0;
    for (const launcher of launchers) {
        const rust = execute(spec, 'rust', launcher);
        result.stopped ||= typeof rust.exit === 'string';
        result.broken ||= typeof rust.exit === 'string';
        if (measured)
            for (const what of ['peak', 'seconds'])
                result.cost.rust[what] = Math.max(result.cost.rust[what], rust[what]);
        // Both names run one program, so its order is counted once.
        const swapped = launcher === launchers[0] ? result.swapped : undefined;
        if (Object.hasOwn(DIFFERS_RULED, spec.name)) {
            const wrong = notAsRuled(spec.name, expected, rust);
            if (wrong) {
                result.different++;
                result.failures.push(`command ${spec.name} as ${path.basename(launcher[0])}: not as ruled: ${wrong}`);
                say(`differs: ${result.failures.at(-1)}`);
            } else if (launcher === launchers[0]) result.ruled.push(spec.name);
            continue;
        }
        let found = commandDifference(expected, rust, swapped, spec.name);
        // The port refuses an approved review that lacks a field: the comparison is made on a completed copy.
        // An approved review is one the port refuses, also where both write the same: only an unknown option is
        // reported before anything is read.
        if (approvedReview(spec) && !(!found && rust.exit !== 0 && /Unknown option '/.test(rust.stderr))) {
            if (refusedByName(rust)) [found, refused] = [undefined, true];
            else found = `the original is not refused by file and field: ${found ?? 'both write the same'}`;
        }
        // The large repositories have their facts compared even where the written files are the same.
        if (comparesSignatures(spec) && (found || (spec.comparesFacts && expected.exit === 0))) {
            const { places, kinds, named, why, factsSwapped = [] } = checkedSignatures(spec, expected, rust);
            if (swapped) countSwapped(swapped, `facts of ${spec.name}`, factsSwapped.length, factsSwapped[0]);
            if (why) found = `${found ?? 'the facts differ'}\n  not accepted by the signature check: ${why}`;
            else {
                found = undefined;
                result.kinds = kinds;
                result.named = named;
                for (const { file, name, kind, today: ours, rust: theirs } of places)
                    result.places.push({ file, name, kind, today: ours, rust: theirs });
            }
        }
        if (!found && spec.comparesFacts && expected.exit !== 0)
            found = `today refused it, so no facts were compared: ${show(expected.stderr)}`;
        if (found) {
            result.different++;
            result.failures.push(`command ${spec.name} as ${path.basename(launcher[0])}: ${found}`);
            say(`differs: ${result.failures.at(-1)}`);
        } else if (!refused) countAlike(result, spec, expected);
        if (launcher !== launchers[0]) continue;
        for (const [name, png] of expected.files) {
            if (!name.endsWith('.png') || !rust.files.has(name)) continue;
            // A command that draws nothing leaves a picture its --out folder already held: nothing to compare.
            const held = spec.outSlot === undefined ? undefined : path.join(spec.from, spec.outSlot, name);
            if (expected.svg === undefined && held && fs.existsSync(held) && fs.readFileSync(held).equals(png)) {
                say(`      not a drawn picture, the command found it in --out: ${spec.name} ${name}`);
                continue;
            }
            const pair = `${spec.name}-${name.replaceAll('/', '-').replace(/\.png$/, '')}`;
            fs.writeFileSync(path.join(IMAGES, `${pair}.today.png`), png);
            fs.writeFileSync(path.join(IMAGES, `${pair}.rust.png`), rust.files.get(name));
            fs.writeFileSync(path.join(IMAGES, `${pair}.svg`), expected.svg ?? '');
            result.pairs.push(pair);
        }
    }
    if (refused) {
        compareCompleted(spec, expected, launchers, result);
        result.completed = expected.exit === 0 ? 'answered' : 'refused';
    }
    say(`end   command ${spec.name}: ${result.different} differences (${seconds(started)})`);
    return result;
}

/** Today must answer the completed copy as it answers the original, and the port must match that exactly. */
function compareCompleted(spec, expected, launchers, result) {
    const copy = completedCopy(spec);
    const completed = today(copy);
    const changed = commandDifference(expected, completed);
    if (changed) result.failures.push(`command ${spec.name} completed: today answers differently: ${changed}`);
    for (const launcher of launchers) {
        const swapped = launcher === launchers[0] ? result.swapped : undefined;
        const found = commandDifference(completed, execute(copy, 'rust', launcher), swapped, copy.name);
        if (found) {
            result.different++;
            result.failures.push(`command ${spec.name} completed as ${path.basename(launcher[0])}: ${found}`);
        } else countAlike(result, spec, completed);
    }
}

/** Every difference between what the two builds did: exit code, streams and each written file. */
function commandDifference(today, rust, swapped, label) {
    const found = [];
    if (today.exit !== rust.exit)
        found.push(`exit code: today ${today.exit}, Rust ${rust.exit}; Rust stderr ${show(rust.stderr)}`);
    const text = (name, expected, actual) =>
        found.push(`${name} ${textDifference(expected, actual)}${lineDifferences(expected, actual)}`);
    for (const stream of ['stdout', 'stderr'])
        if (today[stream] !== rust[stream]) text(stream, today[stream], rust[stream]);
    const names = difference([...today.files.keys()], [...rust.files.keys()], 'written files');
    if (names) found.push(names);
    const left = difference(today.folders ?? [], rust.folders ?? [], 'folders left');
    if (left) found.push(left);
    for (const [name, expected] of today.files) {
        const actual = rust.files.get(name);
        if (!actual || name.endsWith('.png') || expected.equals(actual)) continue;
        const [ours, theirs] = [expected.toString(), actual.toString()];
        if (name.endsWith('.json')) {
            const parsed = attempt(() => [JSON.parse(expected), JSON.parse(actual)]);
            if (parsed && swapped) {
                const places = swappedKeys(...parsed);
                countSwapped(swapped, `${label} ${name}`, places.length, places[0]);
            }
            if (parsed && isDeepStrictEqual(...parsed)) continue;
            if (parsed) {
                found.push(`${name} ${difference(...parsed)}${lineDifferences(ours, theirs)}`);
                continue;
            }
        }
        text(name, ours, theirs);
    }
    return found.length ? found.join('\n  ') : undefined;
}

/** Prints how many commands read each approved review; a review that none reads is a failure. */
function missingApproved(list) {
    const reading = APPROVED_REVIEWS.map((digest) => list.filter((spec) => reviewDigest(spec) === digest).length);
    const found = reading.filter(Boolean).length;
    say(`Approved reviews: expected ${APPROVED_REVIEWS.length}, found ${found}; commands reading each: ${reading}.`);
    return APPROVED_REVIEWS.filter((_, i) => !reading[i]).map((digest) => `no command reads approved review ${digest}`);
}

/** The options whose value names something a command reads. */
const INPUT_OPTIONS = ['--repo', '--report', '--inputs', '--inputs-base', '--config'];

/** The inputs a command names that are not there: two programs failing alike on one compare nothing. */
function missingInputs(spec) {
    return spec.args.flatMap((arg, i) => {
        const option = spec.args[i - 1];
        if (!INPUT_OPTIONS.includes(option) || spec.absent?.includes(arg)) return [];
        const kept = /^\{(\d+)\}(.*)$/.exec(arg);
        const file = kept ? path.join(spec.from, kept[1], kept[2]) : arg;
        return path.isAbsolute(file) && !fs.existsSync(file)
            ? [`command ${spec.name}: ${option} ${arg} is not there`]
            : [];
    });
}

/**
 * A small made-up review drawn into the forms of `--out` a person types, and one whose folder names lead out of it: a
 * picture of that is refused before anything is written. A command with `cwd` runs inside its output folder, so that
 * what it writes into the current folder is compared too.
 */
function craftedCommands() {
    const { buildViews, snapshotFromText } = need('review/build');
    const written = (name, data) => {
        const dir = path.join(WORK, name);
        fresh(dir);
        need('review/stored').writeReviewReport(dir, data, { skipHtml: true });
        return dir;
    };
    const base = {
        'src/a/one.ts': 'export function one(): number { return 1; }',
        'src/b/two.ts': "import { one } from '../a/one';\nexport const two = (): number => one();",
    };
    // A folder gets a card only where a link changed.
    const head = {
        ...base,
        'src/a/one.ts': 'export function one(): number { return 2; }',
        'src/b/two.ts': `${base['src/b/two.ts']}\nexport const three = (): number => one() + 1;`,
    };
    const data = buildViews(snapshotFromText(base, 'base'), snapshotFromText(head, 'head'));
    const small = written('crafted-small-review', data);
    const escaping = JSON.parse(JSON.stringify(data).replaceAll('src/a/one.ts', '../../../escaped.ts'));
    const crafted = written('crafted-folder-outside-out', escaping);
    const coverage = (name, entry) => {
        const inputs = path.join(WORK, name);
        fresh(inputs);
        const counts = JSON.stringify({ 'src/a/one.ts': entry });
        fs.writeFileSync(path.join(inputs, 'coverage-final.json'), counts);
        const manifest = path.join(inputs, 'archlens-inputs.json');
        const covered = { kind: 'istanbul-coverage', path: 'coverage-final.json', sha256: sha256(counts) };
        fs.writeFileSync(
            manifest,
            JSON.stringify({ schemaVersion: 1, revision: data.review.head.revision, inputs: [covered] }),
        );
        return ['--view', 'coverage', '--mode', 'text', '--inputs', manifest, '--allow-revision-mismatch'];
    };
    // Counts written as arrays, which a tool other than Istanbul may write.
    const arrays = coverage('crafted-coverage-arrays', { f: [3], s: [1, 0], b: [[1, 0]] });
    const unlisted = coverage('crafted-branch-not-a-list', { f: [3], b: [1, 0] });
    const command = (name, tool, report, args, out, more = {}) => ({
        name,
        command: tool,
        args: ['--report', report, ...args, '--out', out],
        files: [],
        ...more,
    });
    const drawn = (mode) => ['--view', 'link-changes', '--mode', mode];
    const inOut = { cwd: 'out' };
    return [
        command('coverage-arrays', 'pictures', small, arrays, 'out'),
        command('coverage-branch-not-a-list', 'pictures', small, unlisted, 'out'),
        // As text this view writes no card, so there is nothing to refuse.
        ...['picture', 'text'].map((mode) =>
            command(`crafted-folder-outside-out-${mode}`, 'pictures', crafted, drawn(mode), 'out', {
                fails: mode === 'picture',
                confined: true,
            }),
        ),
        command('crafted-folder-outside-dot', 'pictures', crafted, drawn('picture'), '.', {
            ...inOut,
            fails: true,
            confined: true,
        }),
        // From a folder inside the output folder this names the output folder itself, through a folder that is missing.
        command('out-missing-into-filled', 'pictures', small, drawn('picture'), 'missing/../..', {
            cwd: 'out/deep',
            holds: { 'kept.txt': 'kept\n' },
        }),
        command('out-dot-pictures', 'pictures', small, drawn('picture'), '.', inOut),
        command('out-dot-slash-pictures', 'pictures', small, drawn('picture'), './rel', inOut),
        command('out-absolute-pictures', 'pictures', small, drawn('picture'), 'OUTDIR'),
        command('out-dot-summaries', 'summaries', small, ['--layout', 'tree', '--json'], '.', inOut),
    ];
}

function commandList() {
    const left = new Set();
    const list = [...testCommands(), ...reviewCommands(left), ...repositoryCommands(), ...craftedCommands()]
        .filter((c) => !commandReason(c.command))
        .sort((a, b) => onLargest(b.name) - onLargest(a.name));
    const large = list.filter((c) => isLarge(c.name)).length;
    const runs = list.reduce((n, c) => n + (c.bothNames ? 2 : 1), 0);
    say(
        `Commands: ${list.length - large} on small reviews and test inputs, then ${large} on the large reviews; ${runs} Rust runs.`,
    );
    const approved = list.filter(approvedReview).map((c) => c.name);
    say(`Commands reading a review approved by digest: ${approved.length}: ${approved.join(', ') || 'none'}.`);
    const without = list.filter((c) => c.absent?.length).map((c) => c.name);
    say(`Commands whose test gives them an input that does not exist: ${without.join(', ') || 'none'}.`);
    say(`Left out on the large reviews: ${[...left].join('; ') || 'nothing'}.`);
    return list;
}

/** Runs \`list\` and adds what it finds to \`tally\`. */
function compareCommands(list, tally, failures) {
    // One small case of each command first: a launcher or an input that does not work stops the run here.
    for (const name of ['views', 'summaries-flat', 'diagrams']) {
        const spec = list.find((c) => c.name === `diagram-sample-${name}`);
        if (!spec || finished.has(`command ${JSON.stringify(spec)}`)) continue;
        const result = runCommand(spec, 'first, small');
        if (result.broken)
            throw new Error(
                `The small case ${spec.name} did not run on both builds; see ${logFile} and rerun it by hand.`,
            );
        keep(`command ${JSON.stringify(spec)}`, result);
    }
    for (const [index, spec] of list.entries()) {
        const key = `command ${JSON.stringify(spec)}`;
        const result = finished.get(key) ?? runCommand(spec, `${index + 1}/${list.length}`);
        // The cache commands build on one another, and this one reads a commit the inputs do not cover.
        if (!finished.has(key) && !result.stopped && !spec.args.includes('CACHE') && spec.name !== 'repository-head')
            keep(key, result);
        failures.push(...result.failures);
        tally.pairs.push(...result.pairs);
        (tally.ruled ??= []).push(...result.ruled);
        mergeSwapped(tally.swapped, result.swapped);
        for (const found of result.named) (tally.named ??= []).push({ command: spec.name, ...found });
        const count = (tally.counts[spec.command] ??= noneCounted());
        if (result.completed) (tally.completed ??= []).push([spec.command, result.completed, spec.name]);
        for (const place of result.places)
            (tally.places ??= []).push({ command: spec.name, own: !spec.comparesFacts, ...place });
        if (Object.keys(result.kinds).length) (tally.kinds ??= []).push([spec.name, result.kinds]);
        addCounted(count, result);
        tally.afterWork ??= new Map();
        for (const [name, message] of result.afterWork) tally.afterWork.set(name, message);
        if (!result.cost) continue;
        const most = (count.cost ??= { today: { peak: 0, seconds: 0 }, rust: { peak: 0, seconds: 0 } });
        for (const side of ['today', 'rust'])
            for (const what of ['peak', 'seconds'])
                most[side][what] = Math.max(most[side][what], result.cost[side][what]);
    }
}

function reportCommands({ counts, pairs, completed = [], places = [], kinds = [], ruled = [] }) {
    const expected = Object.keys(DIFFERS_RULED).length;
    say(`  Different as ruled, by name: expected ${expected}, found ${ruled.length}: ${ruled.join(', ')}`);
    const through = {
        answered: 'compared through the completed copy',
        refused: 'both refuse; compared through the completed copy',
    };
    for (const command of COMMANDS)
        for (const [kind, label] of Object.entries(through)) {
            const names = completed.filter(([c, k]) => c === command && k === kind).map((c) => c[2]);
            if (names.length) say(`  archlens-${command}, ${label}: ${names.length}: ${names.join(', ')}`);
        }
    say(`  Signatures printed differently that show in written files: ${places.length}.`);
    for (const { command, file, name, kind, today, rust } of places)
        say(
            `    ${command}: ${file} ${name} (${kind})\n      today ${JSON.stringify(today)}\n      Rust  ${JSON.stringify(rust)}`,
        );
    say('  All signatures printed differently, by kind, for each command that compared the facts:');
    const { KINDS } = require(SIGNATURE_CHECK);
    for (const [command, found] of kinds)
        say(
            `    ${command}: ${Object.values(KINDS)
                .map((kind) => `${kind} ${found[kind] ?? 0}`)
                .join(', ')}`,
        );
    for (const [command, found] of Object.entries(counts)) say(`  archlens-${command}: ${counted(found)}`);
    fs.writeFileSync(path.join(IMAGES, 'index.json'), JSON.stringify(pairs));
    say(`  ${pairs.length} pictures written to ${IMAGES}; compare them with --images`);
}

// ---- pictures ----

/** Points along an SVG arc with one radius and no axis rotation, which is all the renderer writes. */
function arcPoints([x1, y1], r, large, sweep, [x2, y2]) {
    const [mx, my] = [(x1 - x2) / 2, (y1 - y2) / 2];
    const d = mx * mx + my * my;
    const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, r * r - d) / d);
    const [cx, cy] = [k * my + (x1 + x2) / 2, -k * mx + (y1 + y2) / 2];
    const from = Math.atan2(y1 - cy, x1 - cx);
    let turn = Math.atan2(y2 - cy, x2 - cx) - from;
    if (sweep && turn < 0) turn += 2 * Math.PI;
    if (!sweep && turn > 0) turn -= 2 * Math.PI;
    return Array.from({ length: 91 }, (_, i) => [
        cx + r * Math.cos(from + (turn * i) / 90),
        cy + r * Math.sin(from + (turn * i) / 90),
    ]);
}

/** The pixel boxes of every rectangle, line and path today's SVG draws. */
function marksOf(svg) {
    const drawn = svg.replace(/<defs>[\s\S]*?<\/defs>/, '');
    return [...drawn.matchAll(/<(rect|line|path)\b([^>]*?)\/>/g)].map(([element, kind, attributes]) => {
        const read = Object.fromEntries([...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
        const n = (name) => Number(read[name] ?? 0);
        let points;
        if (kind === 'rect')
            points = [
                [n('x'), n('y')],
                [n('x') + n('width'), n('y') + n('height')],
            ];
        else if (kind === 'line')
            points = [
                [n('x1'), n('y1')],
                [n('x2'), n('y2')],
            ];
        else {
            points = [];
            for (const [, command, rest] of read.d.matchAll(/([MLAZ])([^MLAZ]*)/g)) {
                const v = rest
                    .trim()
                    .split(/[\s,]+/)
                    .map(Number);
                if (command === 'M' || command === 'L') points.push([v[0], v[1]]);
                else if (command === 'A') points.push(...arcPoints(points.at(-1), v[0], v[3], v[4], [v[5], v[6]]));
            }
        }
        const xs = points.map((p) => p[0]);
        const ys = points.map((p) => p[1]);
        const [left, top] = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys))];
        const box = [
            left,
            top,
            Math.max(left + 1, Math.ceil(Math.max(...xs))),
            Math.max(top + 1, Math.ceil(Math.max(...ys))),
        ];
        return { element, box, hatched: read.fill === 'url(#hatch)' };
    });
}

function comparePicture(pair) {
    const { PNG } = require('pngjs');
    const read = (suffix) => PNG.sync.read(fs.readFileSync(path.join(IMAGES, `${pair}.${suffix}.png`)));
    const [today, rust] = [read('today'), read('rust')];
    const { width, height } = today;
    if (rust.width !== width || rust.height !== height)
        return { problems: [`size: today ${width}x${height}, Rust ${rust.width}x${rust.height}`], lines: [] };
    const svg = fs.readFileSync(path.join(IMAGES, `${pair}.svg`), 'utf8');
    if (!svg) return { problems: ['today wrote a PNG but no SVG was caught for it'], lines: [] };
    const marks = marksOf(svg);
    const inside = ([l, t, r, b]) => [Math.max(0, l), Math.max(0, t), Math.min(width, r), Math.min(height, b)];
    const hatched = new Uint8Array(width * height);
    for (const mark of marks.filter((m) => m.hatched)) {
        const [l, t, r, b] = inside(mark.box);
        for (let y = t; y < b; y++) hatched.fill(1, y * width + l, y * width + r);
    }
    const a = today.data;
    const b = rust.data;
    const side = new PNG({ width: width * 3, height });
    const sheet = side.data;
    const tally = [0, 1].map(() => ({ pixels: 0, noticeable: 0, largest: 0, at: '' }));
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
            const at = (y * width + x) * 4;
            let delta = 0;
            for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs(a[at + c] - b[at + c]));
            const t = tally[hatched[y * width + x]];
            t.pixels++;
            if (delta > NOTICEABLE_DIFFERENCE) t.noticeable++;
            if (delta > t.largest) [t.largest, t.at] = [delta, `${x},${y}`];
            const row = y * width * 3 * 4;
            a.copy(sheet, row + x * 4, at, at + 4);
            b.copy(sheet, row + (width + x) * 4, at, at + 4);
            const shade = 255 - Math.min(255, delta * 5);
            sheet.set([255, shade, shade, 255], row + (width * 2 + x) * 4);
        }
    fs.writeFileSync(path.join(IMAGES, `${pair}.side-by-side.png`), PNG.sync.write(side));
    const share = (t) => (t.pixels ? t.noticeable / t.pixels : 0);
    const [plain, hatch] = tally;
    const problems = [];
    for (const t of tally)
        if (t.largest > MAX_CHANNEL_DIFFERENCE) problems.push(`a pixel differs by ${t.largest} at ${t.at}`);
    if (share(plain) > MAX_NOTICEABLE_SHARE)
        problems.push(`${(share(plain) * 100).toFixed(3)}% of pixels differ by more than ${NOTICEABLE_DIFFERENCE}`);
    let worst = { difference: 0 };
    let failing = 0;
    for (const mark of marks) {
        const [l, t, r, bottom] = inside(mark.box);
        const sums = [0, 0, 0];
        for (let y = t; y < bottom; y++)
            for (let x = l; x < r; x++)
                for (let c = 0; c < 3; c++) sums[c] += a[(y * width + x) * 4 + c] - b[(y * width + x) * 4 + c];
        const area = Math.max(1, (r - l) * (bottom - t));
        const mean = Math.max(...sums.map((s) => Math.abs(s) / area));
        if (mean > MAX_MARK_MEAN_DIFFERENCE) failing++;
        if (mean > worst.difference) worst = { difference: mean, mark };
    }
    if (failing)
        problems.push(
            `${failing} marks differ in mean colour; the worst by ${worst.difference.toFixed(2)}: ${worst.mark.element}`,
        );
    const line = (name, t) =>
        `    ${name}: largest ${t.largest}, above ${NOTICEABLE_DIFFERENCE}: ${(share(t) * 100).toFixed(3)}%`;
    const lines = [`  ${pair} ${width}x${height}, ${marks.length} marks`, line('outside hatch', plain)];
    if (hatch.pixels) lines.push(line('hatched cells', hatch));
    return { problems, lines, share: share(plain), largest: Math.max(plain.largest, hatch.largest) };
}

function compareImages() {
    const index = path.join(IMAGES, 'index.json');
    const binary = path.join(BIN, 'archlens');
    if (!fs.existsSync(index) || !fs.existsSync(binary))
        throw new Error('No pictures to compare; run without --images first.');
    if (fs.statSync(index).mtimeMs < fs.statSync(binary).mtimeMs)
        throw new Error('The pictures are older than the binary; run without --images first.');
    const pairs = JSON.parse(fs.readFileSync(index, 'utf8'));
    if (!pairs.length) throw new Error('The main run wrote no picture pairs.');
    const failures = [];
    const measured = [];
    for (const pair of pairs) {
        const { problems, lines, share, largest } = comparePicture(pair);
        for (const line of lines) say(line);
        failures.push(...problems.map((p) => `picture ${pair}: ${p}`));
        if (share !== undefined) measured.push({ pair, share, largest });
    }
    say(`${pairs.length} pictures compared.`);
    say('Largest differences, side by side (today, Rust, difference in red):');
    measured.sort((a, b) => b.share - a.share || b.largest - a.largest);
    for (const { pair, share, largest } of measured.slice(0, 5))
        say(`  ${path.join(IMAGES, `${pair}.side-by-side.png`)}: ${(share * 100).toFixed(3)}%, largest ${largest}`);
    return failures;
}

// ---- the run ----

async function build(features, commands) {
    fs.mkdirSync(BIN, { recursive: true });
    const env = { ...process.env, CARGO_TARGET_DIR: TARGET };
    const built = (name) => path.join(TARGET, 'release', name);
    const copy = (name) => fs.copyFileSync(built(name), path.join(BIN, name));
    if (features.length) {
        const args = ['build', '--release', '--offline', '-p', 'archlens-replay', '--features', features.join(',')];
        await step('Rust build of archlens-replay', () => run('cargo', args, { env }));
        copy('archlens-replay');
    }
    if (commands) {
        const args = ['build', '--release', '--offline', '-p', 'archlens-cli', '--bin', 'archlens'];
        await step('Rust build of archlens', () => run('cargo', args, { env }));
        copy('archlens');
        for (const command of COMMANDS) {
            const link = path.join(BIN, `archlens-${command}`);
            fs.rmSync(link, { force: true });
            fs.symlinkSync('archlens', link);
        }
    }
}

function reportSections() {
    const built = reviewDirs(REVIEWS);
    const fromTests = reviewDirs(path.join(CASES, 'reviews'));
    const found = new Set(built.flatMap((dir) => summaryOf(dir).sections));
    // Test-written reviews are small enough to read here.
    const { readReviewReport } = need('review/stored');
    for (const dir of fromTests) {
        const data = attempt(() => readReviewReport(dir).data);
        for (const section of SECTIONS) if (data?.[section]) found.add(section);
    }
    say(
        `Saved reviews: ${built.length} in ${REVIEWS}, ${fromTests.length} written by tests. Sections present: ${[...found].join(', ')}.`,
    );
    return SECTIONS.filter((s) => !found.has(s));
}

/** How many copies of test-written reviews the recording kept no second time, by the review they copy. */
function reportDroppedCopies(cases) {
    const file = path.join(cases, 'dropped-reviews');
    const names = fs.existsSync(file) ? jsonLines(file) : [];
    say(`Copies of test-written reviews dropped: ${names.length}.`);
    for (const name of new Set(names.sort())) say(`  ${names.filter((n) => n === name).length} of ${name}`);
    return names.length;
}

/** Saved reviews written in this run and the processes of the recording, whenever that was made. */
function reportMemory() {
    const files = [MEMORY, path.join(CASES, 'peak-memory.tsv')].filter((f) => fs.existsSync(f));
    const peaks = files.flatMap(jsonLines).map((l) => l.split('\t'));
    if (!peaks.length) return say('No node process was measured.');
    const [kib, what] = peaks.sort((a, b) => b[0] - a[0])[0];
    say(`Highest peak memory of one node process: ${(kib / 2 ** 20).toFixed(2)} GiB (${what}).`);
}

async function compare(only, corrupt) {
    const selected = (name) => !only || only.some((o) => name === o || name.startsWith(`${o}/`));
    const modules = PORTED.filter(selected);
    const commands = selected('commands');
    if (!modules.length && !commands) throw new Error(`--only ${only} names nothing; modules: ${PORTED.join(', ')}`);
    say(
        `Expected side: dist built from ${git('rev-parse', 'HEAD')}; changed under src or tests: ${git('status', '--porcelain', '--', 'src', 'tests') || 'nothing'}.`,
    );
    say(`Captures: ${JSON.stringify(CAPTURES)} from ${INPUTS}.`);
    // A comparison that cannot report a difference proves nothing.
    if (!difference({ a: [1] }, { a: [damage(1)] })?.startsWith('$.a[0]')) throw new Error('The comparison is broken.');
    fs.mkdirSync(NOTES, { recursive: true });
    fs.rmSync(MEMORY, { force: true });
    process.env.ARCHLENS_PARITY_MEMORY = MEMORY;
    // What can be found out about readiness comes first, so that a build that fails costs the least.
    const reasons = new Map(modules.map((m) => [m, notRunReason(m)]));
    const ready = modules.filter((m) => !reasons.get(m));
    const commandsReady = commands && COMMANDS.some((c) => !commandReason(c));
    await build(
        ready.map((m) => m.replace('/', '-')),
        commandsReady,
    );
    await saveReviews();
    const failures = (await record()).map(
        (file) => `recording: ${file} failed; a result of the TypeScript tests, not a Rust difference (see ${logFile})`,
    );
    for (const [module, reason] of reasons) if (reason) failures.push(`NOT RUN ${module}: ${reason}`);
    if (commands)
        for (const command of COMMANDS)
            if (commandReason(command)) failures.push(`NOT RUN command ${command}: ${commandReason(command)}`);

    reportDroppedCopies(CASES);
    const { cases, unwritable, allowed } = recordedCases();
    const ruled = ruledCompletions(allowed, ready);
    failures.push(...ruled.failures);
    for (const { rule, names, atMost } of ruled.found) {
        const expected = atMost ? `expected ${atMost}, ` : '';
        say(`Completed under a ruling: ${rule}: ${expected}found ${names.length} calls.`);
        // The graph contexts are many and alike; the others are few enough to read.
        for (const name of names) (atMost === RULED_AT_MOST['graph context'] ? detail : say)(`  ${name}`);
    }
    const lines = cases.filter((line) => ready.some((m) => line.includes(`"seam":"${m}.`)));
    const completed = new Map();
    for (const line of lines) {
        const count = /,"completed":(\d+)(,"folders":\[[^\]]*\])?\}$/.exec(line)?.[1];
        if (!count) continue;
        const seam = /"seam":"([^"]+)"/.exec(line)[1];
        completed.set(seam, (completed.get(seam) ?? 0) + Number(count));
    }
    say('Calls whose inputs got the fields their types require (count, function):');
    for (const [seam, count] of [...completed].sort()) say(`  ${count}\t${seam}`);
    say(`Recorded calls: ${cases.length} distinct; ${lines.length} belong to the ${ready.length} modules run.`);
    resume(corrupt);
    await smallReplay(lines);
    const commandsToRun = commandsReady ? commandList() : [];
    if (commandsReady) failures.push(...missingApproved(commandsToRun), ...commandsToRun.flatMap(missingInputs));
    const tally = { counts: {}, pairs: [], swapped: {} };
    if (commandsReady) {
        for (const side of ['today', 'rust'])
            fs.rmSync(path.join(WORK, `cache-${side}`), { recursive: true, force: true });
        compareCommands(
            commandsToRun.filter((c) => !isLarge(c.name)),
            tally,
            failures,
        );
    }
    const refusedUnread = new Map();
    const replayed = ready.length ? await replay(lines, corrupt, failures, tally.swapped, refusedUnread) : new Map();
    if (ready.length) {
        const recorded = testFiles();
        const inRun = (name) =>
            ready.includes(name.slice(0, name.indexOf('.'))) && recorded.includes(UNREAD_RULED[name]);
        failures.push(...unreadFailures(refusedUnread, inRun));
    }
    if (commandsReady) {
        compareCommands(
            commandsToRun.filter((c) => isLarge(c.name)),
            tally,
            failures,
        );
        reportCommands(tally);
        const ran = commandsToRun.map((c) => c.name);
        // A ruled command was there to find if its review was saved and today's build has its view.
        const { PICTURE_REGISTRY } = need('pictures/render');
        const inRun = (name) => {
            const [, review, view] = /^(.*)-(quiet-changes|coverage)-/.exec(name);
            return ran.includes(`${review}-views`) && view in PICTURE_REGISTRY;
        };
        failures.push(...refusedAfterWork(tally.afterWork ?? new Map(), inRun));
        for (const name of Object.keys(DIFFERS_RULED))
            if (ran.includes(name) && !tally.ruled.includes(name))
                failures.push(`different as ruled, but not found: ${name}`);
        failures.push(...acceptedMembers(ran, tally.named ?? []), ...writtenOutCount(ran, tally.named ?? []));
        const places = tally.places?.filter((place) => place.own).length ?? 0;
        say(`Signature places on this repository: expected ${SIGNATURE_PLACES_EXPECTED}, found ${places}.`);
        if (SIGNATURE_PLACES_EXPECTED && !places && commandsToRun.some(comparesSignatures))
            failures.push(`signature check: expected ${SIGNATURE_PLACES_EXPECTED} places, found none`);
    }
    const run = tally.counts;

    const missing = reportSections();
    reportSwapped(tally.swapped);
    reportMemory();
    if (missing.length) failures.push(`no saved review has: ${missing.join(', ')}`);
    say('Calls not written down (count, function, reason):');
    for (const [line, count] of [...unwritable].sort()) {
        say(`  ${count}\t${line}`);
        const [seam, reason] = line.split('\t');
        const wanted = seam.startsWith('command ') ? commands : modules.includes(seam.split('.')[0]);
        if (wanted) failures.push(`not written down: ${seam}: ${reason} (${count} times)`);
    }
    for (const seam of modules.includes('pictures/verify') ? exportedSeams('pictures/verify') : []) {
        const refused = (line) => line.includes(`"seam":"${seam}"`) && line.includes('"out":{"err":');
        if (seam.includes('.verify') && !cases.some(refused)) failures.push(`${seam}: no case that TypeScript refuses`);
    }
    const called = new Set(cases.map((line) => /"seam":"([^"]+)"/.exec(line)[1]));
    const uncalled = modules.flatMap(exportedSeams).filter((seam) => !called.has(seam));
    say(`Exported functions no case called (${uncalled.length}): ${uncalled.join(', ') || 'none'}`);
    for (const seam of uncalled) failures.push(`no case called ${seam}`);
    say('Not replayed one by one:');
    for (const [seam, reason] of Object.entries(EXCLUDED)) say(`  ${seam}: ${reason}`);
    commandTable(replayed, run, uncalled, failures);
    return failures;
}

/** Cases, matches, differences by cause and functions without a case, for each command and for what they share. */
function commandTable(replayed, run, uncalled, failures) {
    const commandOf = (module) => COMMANDS.find((c) => module === c || module.startsWith(`${c}/`)) ?? 'shared';
    const ownerOf = (failure) => {
        const module = /^(?:case \w+ |not written down: |no case called |NOT RUN )(?:command )?([\w/-]+)/.exec(
            failure,
        )?.[1];
        const command = /^(?:command \S+ as archlens-|NOT RUN command |picture )(\w+)/.exec(failure)?.[1];
        return command ? commandOf(command) : module ? commandOf(module) : 'the run';
    };
    for (const [what, groups] of [
        ['Whole commands, each Rust run', Object.values(run)],
        ['Function calls', [...replayed.values()]],
    ]) {
        const total = groups.reduce(addCounted, noneCounted());
        say(`${what}:`);
        for (const [kind, text] of Object.entries(KINDS_COUNTED)) say(`  ${text}: ${total[kind]}`);
    }
    say('Per command:');
    for (const command of [...COMMANDS, 'shared', 'the run']) {
        const calls = noneCounted();
        for (const [seam, count] of replayed) if (commandOf(seam.split('.')[0]) === command) addCounted(calls, count);
        const whole = run[command];
        const own = failures.filter((f) => ownerOf(f) === command);
        const unreached = uncalled.filter((seam) => commandOf(seam.split('.')[0]) === command);
        if (command === 'the run' && !own.length) continue;
        say(`  ${command}`);
        say(`    function calls: ${counted(calls)}`);
        if (COMMANDS.includes(command)) {
            say(`    whole commands: ${whole ? counted(whole) : 'not run'}`);
        }
        say(`    functions no case reaches: ${unreached.join(', ') || 'none'}`);
        if (whole?.cost) {
            const { today, rust } = whole.cost;
            const side = ({ peak, seconds }) => `${seconds} s and ${gib(peak)}`;
            say(`    slowest and largest run on ${LARGEST}: today ${side(today)}, Rust ${side(rust)}`);
        }
        say(`    failures by cause: ${own.length ? '' : 'none'}`);
        for (const [cause, found] of byCause(own)) say(`      ${found.length}  ${cause}`);
    }
}

// ---- self-test ----

/** A review with every section, one diagram and one box. */
const SMALL_REVIEW = { diagrams: { diagrams: [{ id: 'd', boxes: [{ id: 'b' }] }] } };
for (const section of SECTIONS) SMALL_REVIEW[section] ??= { routes: [] };

/**
 * A made-up worktree small enough to run the whole script on in seconds: a dist of a few lines, one test, the Rust
 * files the readiness check looks for, and a `cargo` that writes stand-ins for the two binaries.
 */
function makeTree(base) {
    const root = path.join(base, 'tree');
    const put = (file, text, mode) => {
        fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
        fs.writeFileSync(path.join(base, file), text, { mode });
    };
    for (const script of [__filename, RECORDER, SIGNATURE_CHECK])
        put(`tree/scripts/${path.basename(script)}`, fs.readFileSync(script));
    put(
        'tree/dist/connectors/checks.js',
        `module.exports = { normalizeSlash: (v) => v.replace(/x/g, '/'), refuse: (v) => { throw new Error('no ' + v); } };`,
    );
    put('tree/dist/connectors/registry.js', 'module.exports = {};');
    put(
        'tree/dist/review/stored.js',
        `const fs = require('node:fs'); const path = require('node:path');
        module.exports = {
            writeReviewReport: (out) => {
                fs.mkdirSync(path.join(out, 'report'), { recursive: true });
                fs.writeFileSync(path.join(out, 'report', 'folder.json'), '{}');
                return { digest: 'digest-of-review' };
            },
            readReviewReport: () => ({ data: ${JSON.stringify(SMALL_REVIEW)} }),
        };`,
    );
    // A crafted coverage input names the revision of the review it goes with.
    put(
        'tree/dist/review/build.js',
        `module.exports = { snapshotFromText: () => ({}), buildViews: () => ({ review: { head: { revision: 'made-up' } } }) };`,
    );
    put('tree/dist/review/assemble.js', 'module.exports = { assembleReviewBundle: async () => ({}) };');
    put('tree/dist/core/config.js', 'module.exports = { validateConfig: (c) => c };');
    put('tree/dist/pictures/render.js', 'module.exports = { PICTURE_REGISTRY: {} };');
    for (const module of ['pictures/facts', 'pictures/encode', 'pictures/verify', 'runtime/validate'])
        put(`tree/dist/${module}.js`, 'module.exports = {};');
    for (const module of ['summaries/facts', 'summaries/encode']) put(`tree/dist/${module}.js`, 'module.exports = {};');
    put('tree/dist/diagram/encode.js', 'module.exports = { compactText: {} };');
    put(
        'tree/dist/cli/review.js',
        `require('../review/stored').writeReviewReport(process.argv[process.argv.indexOf('--out') + 1]);`,
    );
    // Both stand-in builds refuse what the generated commands are meant to see refused.
    const refuses = `if (!args.length || /--nope|no-such-|(unknown|broken|absent)\\.json|outside-out.*--mode picture/.test(args.join(' '))) {
            process.stderr.write('refused: made up\\n');
            process.exit(1);
        }`;
    const afterWork = `if (args.includes('--after-work')) {
            process.stderr.write('Picture verification failed: made up\\n');
            process.exit(1);
        }`;
    const ruledStandIn = (side) => {
        const [filled, branch] = ['out-missing-into-filled', 'coverage-branch-not-a-list'].map(
            (name) => DIFFERS_RULED[name][side],
        );
        const writes =
            side === 'today'
                ? `fs.mkdirSync('../cards', { recursive: true });
            fs.writeFileSync('../overview.png', 'made up');
            fs.writeFileSync('../cards/INDEX.txt', 'made up');`
                : '';
        return `if (args.includes('missing/../..')) {
            const fs = require('node:fs');
            ${writes}
            process.stderr.write(${JSON.stringify(filled.stderr)});
            process.exit(${filled.exit});
        }
        if (args.join(' ').includes('crafted-branch-not-a-list')) {
            process.stderr.write(${JSON.stringify(branch.stderr)});
            process.exit(${branch.exit});
        }`;
    };
    for (const command of COMMANDS)
        put(
            `tree/dist/cli/${command}.js`,
            `const [command, args] = ['${command}', process.argv.slice(2)];
            ${ruledStandIn('today')}
            ${refuses}
            ${afterWork}
            console.log(command, args.join(' '));`,
        );
    put(
        'tree/tests/checks.test.cjs',
        `const checks = require('../dist/connectors/checks');
        require('node:test')('calls', () => {
            checks.normalizeSlash('axb');
            try { checks.refuse({ folders: [] }); } catch {}
        });`,
    );
    put('tree/examples/authoring/diagram-sample/arch.links.yaml', 'links: []\n');
    put('tree/crates/archlens-core/src/connectors/mod.rs', 'pub mod checks;\n');
    put('tree/crates/archlens-core/src/connectors/checks.rs', '');
    for (const command of COMMANDS) put(`tree/crates/archlens-cli/src/commands/${command}.rs`, '');
    put('old-source/report/folder.json', '{}');
    put(
        'notes/old-reviews/make_old_shape.cjs',
        `const [, , root, , same, old] = process.argv;
        for (const dir of [same, old]) require(root + '/dist/review/stored').writeReviewReport(dir);`,
    );
    put('tree/crates/archlens-replay/Cargo.toml', '[features]\nconnectors-checks = []\nconnectors-registry = []\n');
    for (const revision of Object.values(CAPTURES).flat()) put(`inputs/${revision}.json`, '{"snapshot":{}}');

    // Answers each case with what was recorded, except where the scenario asks for a wrong one.
    const replayer = `#!${process.execPath}
        const fs = require('node:fs');
        const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
        const answers = fs.readFileSync(arg('--cases'), 'utf8').split('\\n').filter(Boolean).map((line) => {
            const { id, seam, out } = JSON.parse(line);
            if (seam.endsWith(process.env.SELFTEST_REFUSE)) return JSON.stringify({ id, harness: 'field x: no' });
            if (seam.endsWith(process.env.SELFTEST_WRONG_VALUE) && 'ok' in out) out.ok = 'wrong';
            if (seam.endsWith(process.env.SELFTEST_WRONG_THROWN) && 'err' in out) out.err = 'another message';
            return JSON.stringify({ id, ...out });
        });
        fs.writeFileSync(arg('--out'), answers.join('\\n') + '\\n');
        fs.writeFileSync(arg('--memory'), '1');`;
    const archlens = `#!${process.execPath}
        const path = require('node:path');
        let command = path.basename(process.argv[1]).replace('archlens-', '');
        let args = process.argv.slice(2);
        if (command === 'archlens') [command, ...args] = args;
        const at = args.indexOf('--report');
        const fs = require('node:fs');
        const history = at < 0 ? '' : path.join(args[at + 1], 'history.json');
        if (!process.env.SELFTEST_READS_OLD && fs.existsSync(history) && !JSON.parse(fs.readFileSync(history, 'utf8')).schemaVersion) {
            const given = path.basename(args[at + 1]);
            const said = ' at history: missing field \\x60schemaVersion\\x60\\n';
            process.stderr.write('Invalid ReviewViewsData in ' + given + said);
            process.exit(1);
        }
        if (command === process.env.SELFTEST_WRONG_COMMAND) console.log('extra');
        if (command === process.env.SELFTEST_BROKEN_COMMAND) process.kill(process.pid, 'SIGKILL');
        ${ruledStandIn('rust')}
        ${refuses}
        ${afterWork}
        console.log(command, args.join(' '));`;
    put('stand-ins/archlens-replay', replayer, 0o755);
    put('stand-ins/archlens', archlens, 0o755);
    put(
        'path/cargo',
        `#!/bin/sh
[ -n "$SELFTEST_BUILD_FAILS" ] && { echo 'error[E0000]: made up' >&2; exit 101; }
mkdir -p "$CARGO_TARGET_DIR/release" && cp "${base}"/stand-ins/* "$CARGO_TARGET_DIR/release/"
`,
        0o755,
    );
    return root;
}

/** Commits with nothing in them, one more than the history review goes back, and the newest one's name. */
function madeHistory(root) {
    const who = { NAME: 'made-up', EMAIL: 'made-up@example.invalid' };
    const env = { ...process.env };
    for (const [key, value] of Object.entries(who)) env[`GIT_AUTHOR_${key}`] = env[`GIT_COMMITTER_${key}`] = value;
    const made = (...args) => spawnSync('git', args, { cwd: root, env, input: '', encoding: 'utf8' }).stdout.trim();
    made('init', '--quiet');
    const tree = made('mktree');
    let head = made('commit-tree', tree, '-m', 'made-up');
    for (let i = 0; i < HISTORY_COMMITS; i++) head = made('commit-tree', tree, '-p', head, '-m', 'made-up');
    return head;
}

/** Test reviews that differ only in run time are one; a difference anywhere else keeps both. */
function keptReviewCheck(check) {
    const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'parity-reviews-'));
    const into = path.join(base, 'cases');
    let written = 0;
    const keep = (elapsedMs, top, history) => {
        const out = path.join(base, `${written++}`);
        fs.mkdirSync(path.join(out, 'report'), { recursive: true });
        const review = { base: { metrics: { elapsedMs } }, head: { metrics: { elapsedMs } } };
        fs.writeFileSync(path.join(out, 'report', 'folder.json'), JSON.stringify({ repository: { review }, ...top }));
        fs.writeFileSync(path.join(out, 'history.json'), history);
        keepReview(out, into, 'made-up');
        return fs.readdirSync(path.join(into, 'reviews'));
    };
    const [first] = keep(1, {}, 'first');
    const again = keep(2, {}, 'second');
    check(
        'reviews that differ only in run time are kept once, and the first stays whole',
        again.join() === first &&
            fs.readFileSync(path.join(into, 'reviews', first, 'history.json'), 'utf8') === 'first',
    );
    check(
        'reviews that differ in anything else are kept apart, run times elsewhere too',
        keep(1, { title: 'other' }, '').length === 2 &&
            keep(1, { elapsedMs: 1 }, '').length === 3 &&
            keep(1, { elapsedMs: 2 }, '').length === 4,
    );
    check('each dropped copy is counted', reportDroppedCopies(into) === 1);
    check('nothing made aside is left', fs.readdirSync(into).sort().join() === 'dropped-reviews,reviews');
    fs.rmSync(base, { recursive: true, force: true });
}

/** A test's repository is gone when the commands run, so the recorder has to have copied it. */
function keptCommandCheck(check) {
    const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'parity-kept-'));
    const script = path.join(base, 'dist/cli/summaries.js');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(script, '');
    fs.writeFileSync(path.join(repo, '.git/HEAD'), 'made up');
    const args = ['--repo', repo, '--config', path.join(repo, 'none.json'), '--cache', path.join(base, 'cache')];
    const env = { ...process.env, ARCHLENS_PARITY_OUT: path.join(base, 'out'), ARCHLENS_PARITY_MEMORY: '' };
    spawnSync(process.execPath, ['--require', RECORDER, script, ...args], { env: { ...env, NODE_OPTIONS: '' } });
    fs.rmSync(repo, { recursive: true });
    const commands = path.join(base, 'out/commands');
    const from = path.join(commands, fs.readdirSync(commands)[0]);
    const spec = JSON.parse(fs.readFileSync(path.join(from, 'command.json'), 'utf8'));
    check(
        'a recorded command keeps its repository, its cache and the inputs it never had',
        fs.existsSync(path.join(from, '0/.git/HEAD')) &&
            !missingInputs({ ...spec, name: 'kept', from }).length &&
            spec.absent.join() === '{1}/none.json' &&
            spec.args.includes('CACHE'),
    );
    fs.rmSync(path.join(from, '0'), { recursive: true });
    check('a recorded command whose copy is gone fails', missingInputs({ ...spec, name: 'kept', from }).length === 1);
    fs.rmSync(base, { recursive: true, force: true });
}

/** The rules that accept a difference or complete an input, each with what it must refuse. */
function ruleChecks(problems) {
    const check = (name, ok) => {
        if (!ok) problems.push(name);
        console.log(`${ok ? 'ok   ' : 'WRONG'} ${name}`);
    };
    const facts = (signature) => ({ modules: [{ file: 'a.ts', exports: [{ name: 'f', sig: signature }] }] });
    const encode = (f) =>
        new Map([
            ['a.md', `# a\n${f.modules[0].exports[0].sig.slice(0, 40)}\nend\n`],
            ['manifest.json', JSON.stringify({ chars: f.modules[0].exports[0].sig.length > 20 })],
        ]);
    const written = (files) => ({
        exit: 0,
        stdout: '',
        stderr: '',
        files: new Map([...files].map(([name, text]) => [name, Buffer.from(text)])),
    });
    const verdict = (today, rust, files = encode(facts(rust))) =>
        signatureVerdict(
            { today: facts(today), rust: facts(rust) },
            written(encode(facts(today))),
            written(files),
            encode,
        );
    const accepted = verdict('{ a, b, }', '{ a, b }');
    check('a comma before a bracket is accepted and listed', accepted.places?.length === 1);
    const unseen = verdict(`${'x'.repeat(40)} [\n string\n ]`, `${'x'.repeat(40)} [string]`);
    check(
        'a difference after the cut is counted and is no place',
        unseen.places?.length === 0 && unseen.kinds['spaces inside tuple brackets'] === 1,
    );
    check('a second kind of difference in the same signature fails', Boolean(verdict('{ a, b, }', '{ a, c }').why));
    const changed = new Map([...encode(facts('{ a, b }')), ['a.md', '# a\n{ a, b }\nchanged\n']]);
    check(
        'a comma difference with another change in the file fails',
        Boolean(verdict('{ a, b, }', '{ a, b }', changed).why),
    );
    check(
        'a count that follows from the comma fails',
        Boolean(verdict('{ first, seconds12, }', '{ first, seconds12 }').why),
    );
    const { compareSignatures } = require(SIGNATURE_CHECK);
    for (const [name, today, rust] of [
        ['string against number', '(a: string) => void', '(a: number) => void'],
        ['an optional mark removed', '(a?: string) => void', '(a: string) => void'],
        ['two union members swapped', '(a: A | B) => void', '(a: B | A) => void'],
        ['a parameter renamed', '(a: X) => void', '(b: X) => void'],
        ['a different literal value', '(a: "x") => void', '(a: "y") => void'],
        ['a different literal in a template', '`a${string}b`', '`a${string}c`'],
        ['a comma the port adds', '{ a }', '{ a, }'],
        ['a skipped element alone', '[, ]', '[ ]'],
        ['a skipped element after a comma', '[a, , ]', '[a, ]'],
        ['other spacing', 'A<B>', 'A <B>'],
        ['a comment on one side', '/* x */ a', 'a'],
    ])
        check(`${name} fails`, Boolean(compareSignatures(today, rust).difference));
    for (const [name, today, rust] of [
        ['lines', '(a: A) => {\n    b: B;\n}', '(a: A) => { b: B; }'],
        ['comma', '({ a, }: T) => void', '({ a }: T) => void'],
        ['comma', '({ a, }: X, { b, }: Y) => 1', '({ a }: X, { b }: Y) => 1'],
        ['tuple', '() => [\n    string,\n    number\n]', '() => [string, number]'],
        ['escapes', '() => "\\u00B1"', '() => "\u00b1"'],
    ])
        check(
            `${name} is accepted as its kind`,
            compareSignatures(today, rust).kind === require(SIGNATURE_CHECK).KINDS[name],
        );
    const rule = { file: 'src/a/mod.js', name: 'fn', member: 'extra?: any', command: 'repository-example' };
    const savedMembers = ACCEPTED_MEMBERS.splice(0, ACCEPTED_MEMBERS.length, rule);
    try {
        const member = (file, name, printed, command = rule.command) => {
            const facts = (sig) => ({ modules: [{ file, exports: [{ name, sig }] }] });
            const encode = () => new Map([['a.md', 'cut before the difference']]);
            const [today, rust] = ['(o?: {\n    a: any;\n}) => void', `(o?: { ${printed} a: any; }) => void`];
            const ran = {
                exit: 0,
                stdout: '',
                stderr: '',
                files: new Map([['a.md', Buffer.from(encode().get('a.md'))]]),
            };
            return signatureVerdict({ today: facts(today), rust: facts(rust) }, ran, ran, encode, { command });
        };
        const named = member(rule.file, rule.name, 'extra?: any;');
        check('the member accepted by name passes and is named', named.named?.length === 1);
        for (const [what, file, name, printed] of [
            ['in another function', rule.file, 'other', 'extra?: any;'],
            ['in the same function of another file', 'src/a/other.js', rule.name, 'extra?: any;'],
            ['of another name', rule.file, rule.name, 'otherField?: any;'],
            ['of another type', rule.file, rule.name, 'extra?: string;'],
            ['beside a second extra member', rule.file, rule.name, 'extra?: any; more?: any;'],
            ['printed twice', rule.file, rule.name, 'extra?: any; extra?: any;'],
        ])
            check(`an extra member ${what} fails`, Boolean(member(file, name, printed).why));
        check(
            'the member accepted by name fails in another command',
            Boolean(member(rule.file, rule.name, 'extra?: any;', 'repository-rev').why),
        );
        const lost = (found) => acceptedMembers([rule.command], found).length;
        check('a member accepted by name that is no longer found fails', lost([]) === 1 && !lost([{ ...rule }]));
    } finally {
        ACCEPTED_MEMBERS.splice(0, ACCEPTED_MEMBERS.length, ...savedMembers);
    }
    check('a comma as the first token is never skipped', Boolean(verdict(', a', 'a').why));
    const ran = (left) => ({ exit: 1, stdout: '', stderr: '', files: new Map(), folders: left });
    check(
        'an empty folder left by one build only is a difference',
        /folders left/.test(commandDifference(ran(['.']), ran([]), undefined, 'x') ?? ''),
    );

    const savedWrittenOut = { ...WRITTEN_OUT };
    Object.assign(WRITTEN_OUT, {
        type: 'ExampleView',
        declaredIn: 'p/src/a/shape.ts',
        entry: 'p/src/index.ts',
        command: 'repository-example',
        expected: 11,
        repositoryKey: 'example',
    });
    try {
        const made = {
            'p/src/a/shape.ts':
                'import { type Part } from "../model.js";\nexport type Shape = Readonly<{\n  one: Part;\n' +
                '  many: readonly Part[];\n  state: "new" | "old";\n}>;\n',
            'p/src/index.ts': 'export type { Part } from "./model.js";\n',
            'p/package.json': '{"name":"@made/up"}',
        };
        const shape = { type: 'ExampleView', declaredIn: 'p/src/a/shape.ts', entry: 'p/src/index.ts' };
        made['p/src/a/shape.ts'] = made['p/src/a/shape.ts'].replace('type Shape', `type ${shape.type}`);
        const writing = (part) => `Readonly<{ one: ${part}; many: readonly ${part}[]; state: "new" | "old"; }>`;
        const out = (rust, today, files = made) => {
            const facts = (sig) => ({ modules: [{ file: 'q/b.ts', exports: [{ name: 'f', sig }] }] });
            const encode = () => new Map([['a.md', 'cut before the difference']]);
            const ran = {
                exit: 0,
                stdout: '',
                stderr: '',
                files: new Map([['a.md', Buffer.from(encode().get('a.md'))]]),
            };
            const rule = writtenOutType(shape, (file) => files[file]);
            return signatureVerdict({ today: facts(today), rust: facts(rust) }, ran, ran, encode, { writtenOut: rule });
        };
        const list = (type) => `(items: readonly ${type}[]) => void`;
        for (const [what, qualifier] of [
            ['bare', ''],
            ['through the package', 'import("@made/up").'],
            ['through a path to its entry', 'import("../p/src/index.js").'],
        ]) {
            const passed = out(list(writing(`${qualifier}Part`)), list(`${qualifier}${shape.type}`));
            check(`the written-out type, ${what}, passes and is named`, passed.named?.[0]?.by === shape.type);
        }
        const good = writing('Part');
        for (const [what, rust, today, files] of [
            ['with a changed field', good.replace('many', 'some')],
            ['with another field type', good.replace('one: Part', 'one: Other')],
            ['without a readonly of the declaration', good.replace('readonly ', '')],
            ['without the Readonly around it', good.slice('Readonly<'.length, -1)],
            ['through another package', writing('import("@other/one").Part')],
            ['through a path elsewhere', writing('import("../r/src/index.js").Part')],
            ['where another name is printed today', good, list('Another')],
            ['beside a second difference', good.replace('"old"', '"gone"')],
            [
                'where the entry exports another type of that name',
                writing('import("@made/up").Part'),
                list(`import("@made/up").${shape.type}`),
                { ...made, 'p/src/index.ts': 'export type { Part } from "./other.js";\n' },
            ],
        ])
            check(`the written-out type ${what} fails`, Boolean(out(list(rust), today ?? list(shape.type), files).why));
        const both = `(a: ${good}, b: ${shape.type}) => void`;
        check(
            'where both write it out in one place, the other place is still accepted',
            out(both.replace(`b: ${shape.type}`, `b: ${good}`), both).named?.length === 1,
        );
        check(
            'a name the port prints where today writes the type out fails',
            Boolean(out(`(a: ${shape.type}, b: ${good}) => void`, both).why),
        );
        check(
            'a readonly missing outside the written-out type fails',
            Boolean(out(`(items: ${good}[]) => void`, list(shape.type)).why),
        );
        const times = (n) => Array(n).fill({ by: WRITTEN_OUT.type, command: WRITTEN_OUT.command });
        const counted = (n) => writtenOutCount([WRITTEN_OUT.command], times(n)).length;
        check(
            'the written-out type found never or more often than expected fails, and less often passes',
            counted(0) === 1 &&
                counted(WRITTEN_OUT.expected + 1) === 1 &&
                !counted(1) &&
                !counted(WRITTEN_OUT.expected),
        );
    } finally {
        Object.assign(WRITTEN_OUT, savedWrittenOut);
    }

    const summaries = (...args) => comparesSignatures({ command: 'summaries', args });
    check('a comma difference in a saved review fails', !summaries('--report', '{0}') && summaries('--repo', ROOT));

    const files = (a, b) => ({
        exit: 0,
        stdout: '',
        stderr: '',
        files: new Map([
            ['a.md', Buffer.from(a)],
            ['b.md', Buffer.from(b)],
        ]),
    });
    const listed = commandDifference(files('1\n2\n3', '4'), files('1\nx\ny', 'z'));
    check(
        'every differing file and line is listed',
        ['a.md', '2 lines differ', 'line 3', 'b.md'].every((part) => listed.includes(part)),
    );

    const swapped = {};
    const json = (text) => ({ exit: 0, stdout: '', stderr: '', files: new Map([['a.json', Buffer.from(text)]]) });
    const passed = !commandDifference(json('[{"a":1,"b":2}]'), json('[{"b":2,"a":1}]'), swapped, 'made up');
    check(
        'two objects with swapped keys are counted',
        passed && swapped['made up a.json']?.[0] === 1 && swapped['made up a.json'][1].startsWith('$[0]: today has a'),
    );
    check(
        'objects in the same order are not counted',
        !swappedKeys({ a: { b: 1, c: 2 } }, { a: { b: 1, c: 2 } }).length,
    );

    const calls = (rule, count) => ruledCompletions(Array(count).fill(`${rule}\tmade up`), []).failures.length;
    for (const [rule, most] of Object.entries(RULED_AT_MOST))
        check(`${most} calls of ${rule} pass and one more fails`, !calls(rule, most) && calls(rule, most + 1) === 1);

    const histories = (tree, approved) => {
        const lines = [
            ...Array(tree).fill('review-tree history\tmade up'),
            ...Array(approved).fill('approved review history\tmade up'),
        ];
        return ruledCompletions(lines, []).failures.length;
    };
    check('the two history rules share one limit', !histories(2, 2) && histories(2, 3) === 1 && histories(0, 5) === 1);

    const input = (args, absent) => missingInputs({ name: 'x', from: __dirname, args, absent }).length;
    check(
        'a command with a missing input fails, whatever names it',
        INPUT_OPTIONS.every((option) => input([option, '{0}/nowhere']) === 1 && input([option, '/no/where']) === 1) &&
            !input(['--repo', '/no/where'], ['/no/where']) &&
            !input(['--report', __dirname, '--out', '{9}']),
    );
    keptCommandCheck(check);
    keptReviewCheck(check);

    const names = Object.keys(UNREAD_RULED);
    const unreadCount = (list, inRun = () => true) =>
        unreadFailures(new Map(list.map((name) => [name, 1])), inRun).length;
    check(
        'exactly the ruled inputs refused while read pass; one more, one fewer and one swapped fail',
        names.length === 12 &&
            !unreadCount(names) &&
            unreadCount([...names, 'another']) === 1 &&
            unreadCount(names.slice(1)) === 1 &&
            unreadCount([...names.slice(1), 'another']) === 2 &&
            !unreadCount([], () => false),
    );
    check('a 13th name fails', unreadCount([...names, 'pictures/facts.buildCoverageFacts 000000000000']) === 1);
    const nameOf = (base, head, rest = { file: 'a' }) =>
        steadyName({
            seam: 's',
            args: [
                { review: { base: { metrics: { elapsedMs: base } }, head: { metrics: { elapsedMs: head } } }, ...rest },
            ],
        });
    const name = nameOf(1, 2);
    check(
        'a name leaves out how long each side took to analyse and nothing else',
        nameOf(3, 4) === name &&
            nameOf(1, 2, { file: 'b' }) !== name &&
            nameOf(1, 2, { file: 'a', elapsedMs: 1 }) !== nameOf(1, 2, { file: 'a', elapsedMs: 2 }),
    );

    const alike = (spec, exit, stderr = '') => {
        const result = { ...noneCounted(), failures: [], afterWork: [] };
        countAlike(result, { name: 'x', ...spec }, { exit, stderr });
        return `${result.compared}${result.refused}${result.uncompared}${result.failures.length}${result.full}`;
    };
    check('an answered command counts as compared', alike({}, 0) === '10000');
    check('a refusal that is meant counts apart', alike({ fails: true }, 1) === '01000');
    check('two builds failing alike where nothing says so fail the run', alike({}, 1, 'no such file') === '00110');
    check('a command meant to be refused and answered fails', alike({ fails: true }, 0) === '00110');
    check(
        'only the named refusal is allowed to a flipped command',
        alike({ mayRefuse: 'revision mismatch' }, 1, 'revision mismatch') === '01000' &&
            alike({ mayRefuse: 'revision mismatch' }, 1, 'no such file') === '00110',
    );
    check(
        'a refusal by the picture check is counted apart, and an early failure is not one',
        alike({}, 1, 'Picture verification failed: made up') === '00001' && alike({}, 1, 'made up') === '00110',
    );
    const refusal = (more) => ({
        exit: 1,
        stdout: '',
        stderr: 'Picture verification failed: made up',
        files: new Map(),
        folders: ['.'],
        ...more,
    });
    const unlike = (more) => commandDifference(refusal(), refusal(more), undefined, 'x');
    check(
        'two refusals differ by message, exit code and an extra file',
        !unlike({}) &&
            /stderr/.test(unlike({ stderr: 'Picture verification failed: other' }) ?? '') &&
            /exit code/.test(unlike({ exit: 2 }) ?? '') &&
            /written files/.test(unlike({ files: new Map([['a.txt', Buffer.from('a')]]) }) ?? ''),
    );
    const syntheticRuled = [
        ['example-first-coverage-board-picture', 'Sidecar dimensions 777x4087 exceed 2000px limit'],
        ['example-second-coverage-board-picture', 'Sidecar dimensions 777x4087 exceed 2000px limit'],
    ];
    for (const [k, v] of syntheticRuled) {
        if (!Object.hasOwn(REFUSED_AFTER_WORK_RULED, k)) REFUSED_AFTER_WORK_RULED[k] = v;
    }
    try {
        const rows = Object.entries(REFUSED_AFTER_WORK_RULED).map(([name, m]) => [name, `${REFUSED_AFTER_WORK}${m}`]);
        const unruled = (list, inRun = () => true) => refusedAfterWork(new Map(list), inRun).length;
        check(
            'exactly the ruled refusals after full work pass; one fewer, one more and another message fail',
            rows.length === 6 &&
                !unruled(rows) &&
                unruled(rows.slice(1)) === 1 &&
                unruled([...rows, ['another', rows[0][1]]]) === 1 &&
                unruled([[rows[0][0], `${REFUSED_AFTER_WORK}other`], ...rows.slice(1)]) === 1 &&
                !unruled([], () => false),
        );
    } finally {
        for (const [k] of syntheticRuled) {
            if (!Object.hasOwn(PARITY_MANIFEST?.refusedAfterWorkRuled ?? {}, k)) delete REFUSED_AFTER_WORK_RULED[k];
        }
    }

    const did = (more) => ({ stdout: '', stderr: '', files: new Map(), folders: [], ...more });
    const kept = () => new Map([['kept.txt', Buffer.from('kept\n')]]);
    const wrote = new Map([...kept(), ['overview.png', Buffer.from('p')], ['cards/INDEX.txt', Buffer.from('i')]]);
    const today = did({ exit: 0, files: wrote });
    const filled = 'out-missing-into-filled';
    const rust = (more) => did({ ...DIFFERS_RULED[filled].rust, files: kept(), ...more });
    check(
        'a ruled difference passes only as written: not with another message, a written file or a refusing TypeScript',
        !notAsRuled(filled, today, rust()) &&
            notAsRuled(filled, today, rust({ stderr: 'another message\n' })) &&
            notAsRuled(filled, today, rust({ files: wrote })) &&
            notAsRuled(filled, rust(), rust()),
    );
    check('another name has no ruled difference', !Object.hasOwn(DIFFERS_RULED, 'out-dot-pictures'));

    const top = (elapsedMs, records) =>
        JSON.stringify({ records, repository: { review: { base: { metrics: { elapsedMs, files: 1 } } } } });
    check(
        'a review that differs only in its run times is the same',
        contentDigest(top(1, 2)) === contentDigest(top(3, 2)),
    );
    check(
        'a review that differs in another field is not approved',
        contentDigest(top(1, 2)) !== contentDigest(top(1, 3)),
    );
    for (const [rule, module] of Object.entries(RULED_MODULE))
        check(`no call of ${rule} fails`, ruledCompletions([], [module]).failures.length === 1);

    const { onlyAddedSources, historyRule } = require(RECORDER);
    const history = { events: [{ sha: 'a' }] };
    check(
        'only the hand-written history is completed for the review-tree test',
        historyRule({ history }) === 'review-tree history' && !historyRule({ history: { events: [{ sha: 'b' }] } }),
    );
    const report = { review: {} };
    const whole = { review: { sources: { head: {}, base: {} } } };
    const added = new Set([`sources\0${JSON.stringify(whole.review.sources)}`]);
    const answers = (completed) => onlyAddedSources({ headRevision: 'a' }, completed, [report], [whole], added);
    check('the added sources alone are accepted', answers({ headRevision: 'a', sourcesHead: {} }));
    check('a second change beside sourcesHead fails', !answers({ headRevision: 'b', sourcesHead: {} }));
}

function selfTest() {
    const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'parity-self-test-'));
    const problems = [];
    const root = makeTree(base);
    // The stand-in for an approved review takes the place of the first one, by its digest.
    const approved = '{"name":"approved"}';
    const copy = path.join(root, 'scripts', path.basename(__filename));
    // The stand-in tree has one approved review only where a scenario writes it, and no signature places.
    const pinned = fs
        .readFileSync(copy, 'utf8')
        .replace('const SIGNATURE_PLACES_EXPECTED = 10;', 'const SIGNATURE_PLACES_EXPECTED = 0;')
        .replace('const CAPTURES = PARITY_MANIFEST?.captures ?? {};', 'const CAPTURES = {};')
        .replace(
            'const LARGE_REPOSITORIES = PARITY_MANIFEST?.largeRepositories ?? {};',
            'const LARGE_REPOSITORIES = {};',
        );
    // Its history is its own; only the scenario for a missing commit keeps the pinned one.
    const source = pinned.replace(/const HISTORY_HEAD = '[0-9a-f]+';/, `const HISTORY_HEAD = '${madeHistory(root)}';`);
    const approve = (...digests) =>
        fs.writeFileSync(
            copy,
            source.replace(
                /const APPROVED_REVIEWS = \[[^\]]*\];/,
                `const APPROVED_REVIEWS = ${JSON.stringify(digests)};`,
            ),
        );
    approve();
    ruleChecks(problems);
    const notes = path.join(base, 'notes');
    const validManifest = {
        captures: {
            'example-first': ['00000000', '11111111'],
            'example-second': ['11111111', '22222222'],
            'other-first': ['33333333', '44444444'],
            'other-second': ['44444444', '55555555'],
        },
        largeRepositories: {
            'example-second': [path.join(base, 'unused-repo-a'), '22222222'],
            'other-second': [path.join(base, 'unused-repo-b'), '55555555'],
        },
        writtenOut: {
            type: 'ExampleView',
            declaredIn: 'p/src/a/shape.ts',
            entry: 'p/src/index.ts',
            command: 'repository-example',
            expected: 1,
            repositoryKey: 'example-second',
        },
        acceptedMembers: [{ file: 'src/a/mod.js', name: 'fn', member: 'extra?: any', command: 'repository-example' }],
    };
    const manifestFile = path.join(base, 'pictures-manifest.json');
    fs.writeFileSync(manifestFile, JSON.stringify(validManifest));
    const shortManifestFile = path.join(base, 'pictures-manifest-short.json');
    fs.writeFileSync(shortManifestFile, JSON.stringify({ ...validManifest, acceptedMembers: [] }));
    const emptyCapsFile = path.join(base, 'pictures-manifest-empty-caps.json');
    fs.writeFileSync(emptyCapsFile, JSON.stringify({ ...validManifest, captures: {} }));
    const badRepoKeyFile = path.join(base, 'pictures-manifest-bad-key.json');
    fs.writeFileSync(
        badRepoKeyFile,
        JSON.stringify({ ...validManifest, writtenOut: { ...validManifest.writtenOut, repositoryKey: 'missing' } }),
    );
    const env = {
        ...process.env,
        PATH: `${path.join(base, 'path')}:${process.env.PATH}`,
        ARCHLENS_PARITY_NOTES: notes,
        ARCHLENS_PARITY_INPUTS: path.join(base, 'inputs'),
        ARCHLENS_PARITY_OLD_SHAPE_SOURCE: path.join(base, 'old-source'),
        ARCHLENS_PICTURES_MANIFEST: manifestFile,
        CARGO_TARGET_DIR: path.join(base, 'target'),
        ARCHLENS_PARITY_COMPLETED: '{}',
        ARCHLENS_PARITY_TYPESCRIPT: require.resolve('typescript/sync', { paths: [ROOT] }),
        NODE_OPTIONS: '',
        // The signature check reads TypeScript, which the stand-in tree does not hold.
        NODE_PATH: path.join(ROOT, 'node_modules'),
    };
    const checks = '--only=connectors/checks';
    /** Runs the copied script and notes any exit code or line that is not as expected. */
    const scenario = (name, args, expected, extra = {}) => {
        const script = path.join(root, 'scripts', path.basename(__filename));
        const done = spawnSync(process.execPath, [script, ...args], { env: { ...env, ...extra }, encoding: 'utf8' });
        const log = path.join(notes, 'parity.log');
        const text = `${done.stdout}${done.stderr}${fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''}`;
        const before = problems.length;
        if (done.status !== expected.exit) problems.push(`${name}: exit ${done.status}, expected ${expected.exit}`);
        for (const line of expected.says)
            if (!text.includes(line)) problems.push(`${name}: does not say ${JSON.stringify(line)}`);
        for (const line of expected.not ?? [])
            if (text.includes(line)) problems.push(`${name}: says ${JSON.stringify(line)}`);
        if (problems.length > before) problems.push(text.split('\n').slice(-25).join('\n'));
        console.log(`${problems.length > before ? 'WRONG' : 'ok   '} ${name}`);
    };
    const add = (file, text) => fs.appendFileSync(path.join(root, file), text);
    const restore = (file) => {
        const kept = fs.readFileSync(path.join(root, file));
        return () => fs.writeFileSync(path.join(root, file), kept);
    };

    scenario(
        'a shortened manifest without acceptedMembers fails',
        [checks],
        {
            exit: 1,
            says: ['missing non-empty acceptedMembers'],
        },
        { ARCHLENS_PICTURES_MANIFEST: shortManifestFile },
    );
    scenario(
        'a shortened manifest with empty captures fails',
        [checks],
        {
            exit: 1,
            says: ['exactly 4 captures'],
        },
        { ARCHLENS_PICTURES_MANIFEST: emptyCapsFile },
    );
    scenario(
        'a manifest with unknown writtenOut.repositoryKey fails',
        [checks],
        {
            exit: 1,
            says: ['listed repositoryKey'],
        },
        { ARCHLENS_PICTURES_MANIFEST: badRepoKeyFile },
    );
    scenario('all right, with whole commands', [`${checks},commands`], {
        exit: 0,
        says: [
            'connectors/checks: 1 compared with real output, 0 refused by both after full work, 1 refused',
            'archlens-diagram:',
            ' 0 different',
            'Different as ruled, by name: expected 2, found 2',
            'PASS',
        ],
    });
    if (!fs.existsSync(path.join(notes, 'images', 'index.json')))
        problems.push('the pictures are not listed for --images');
    scenario('the recording is kept', [checks], { exit: 0, says: ['recording: kept from an earlier run', 'PASS'] });
    const again =
        'replayed connectors/checks: 1 compared with real output, 0 refused by both after full work, ' +
        '1 refused by both with the same message (built to be refused), 0 not compared, 0 different, ' +
        'kept from an earlier run';
    scenario('finished results are kept', [checks], { exit: 0, says: [again, 'PASS'] });
    add('crates/archlens-cli/src/commands/diagram.rs', '// changed\n');
    scenario('today is not asked again', [`${checks},commands`], {
        exit: 0,
        says: ['today: kept from an earlier run', 'Left out on the large reviews', 'PASS'],
    });
    add('crates/archlens-cli/src/commands/diagram.rs', '// changed again\n');
    scenario('a changed Rust source runs again', [checks], {
        exit: 0,
        says: ['Results kept from an earlier run on the same inputs: 0.', 'PASS'],
        not: [again],
    });
    fs.writeFileSync(copy, pinned);
    scenario('a clone without the pinned commit stops the run', [checks], {
        exit: 1,
        says: [`This clone lacks ${HISTORY_HEAD}`],
        not: ['PASS'],
    });
    approve();
    const oldReview = (name, folder) => {
        const dir = path.join(notes, 'cases', 'commands', name);
        fs.mkdirSync(path.join(dir, '0', 'report'), { recursive: true });
        const command = { command: 'pictures', args: ['--report', '{0}'], outSlot: '1', files: ['0', '1'] };
        fs.writeFileSync(path.join(dir, 'command.json'), JSON.stringify(command));
        fs.writeFileSync(path.join(dir, '0', 'report', 'folder.json'), folder);
        fs.writeFileSync(path.join(dir, '0', 'history.json'), '{"events":[{}]}');
        return () => fs.rmSync(dir, { recursive: true, force: true });
    };
    approve(contentDigest(approved));
    scenario('an approved review that no command reads fails', ['--only=commands'], {
        exit: 1,
        says: ['Approved reviews: expected 1, found 0', 'no command reads approved review'],
    });
    const removeApproved = oldReview('pictures-111111111111', approved);
    scenario('an approved old review is compared through a completed copy', ['--only=commands'], {
        exit: 0,
        says: [
            'approved by digest: 1: pictures-111111111111.',
            'compared through the completed copy: 1: pictures-111111111111',
            'PASS',
        ],
    });
    scenario(
        'an approved review the port no longer refuses fails',
        ['--only=commands'],
        { exit: 1, says: ['not refused by file and field: both write the same'] },
        { SELFTEST_READS_OLD: '1' },
    );
    const unlisted = path.join(notes, 'cases', 'commands', 'pictures-222222222222');
    fs.mkdirSync(unlisted, { recursive: true });
    const spec = { command: 'pictures', args: ['--after-work'], files: [], exit: 1 };
    fs.writeFileSync(path.join(unlisted, 'command.json'), JSON.stringify(spec));
    scenario('an unlisted refusal after full work fails', ['--only=commands'], {
        exit: 1,
        says: ['not as ruled: pictures-222222222222'],
    });
    fs.rmSync(unlisted, { recursive: true, force: true });
    const removeOther = oldReview('pictures-000000000000', '{"name":"other"}');
    scenario('another review the port cannot load fails', ['--only=commands'], {
        exit: 1,
        says: ['command pictures-000000000000 as archlens-pictures'],
    });
    removeApproved();
    removeOther();
    scenario(
        'one value differs',
        [checks],
        { exit: 1, says: ['1 different', 'connectors/checks.normalizeSlash', 'both values:', '1 failures.'] },
        { SELFTEST_WRONG_VALUE: 'normalizeSlash' },
    );
    if (walk(path.join(notes, 'differences')).length !== 1) problems.push('one value differs: no difference file');
    scenario(
        'one thrown message differs',
        [checks],
        { exit: 1, says: ['connectors/checks.refuse', 'another message'] },
        { SELFTEST_WRONG_THROWN: 'refuse' },
    );
    scenario('--corrupt damages one value', [checks, '--corrupt=normalizeSlash'], { exit: 1, says: ['1 failures.'] });
    scenario(
        'one command differs',
        ['--only=commands'],
        { exit: 1, says: ['as archlens-pictures:'] },
        { SELFTEST_WRONG_COMMAND: 'pictures' },
    );
    scenario(
        'a command that cannot run stops the run',
        ['--only=commands'],
        { exit: 1, says: ['The small case diagram-sample-views did not run'], not: ['start command 1/'] },
        { SELFTEST_BROKEN_COMMAND: 'pictures' },
    );
    scenario('a module cannot run', [`${checks},connectors/registry`], {
        exit: 1,
        says: ['NOT RUN connectors/registry', '1 compared with real output'],
    });
    scenario('the build fails', [checks], { exit: 1, says: ['ended with 101'] }, { SELFTEST_BUILD_FAILS: '1' });

    const undo = [restore('dist/connectors/checks.js'), restore('tests/checks.test.cjs')];
    add('dist/connectors/checks.js', '\nmodule.exports.idle = () => 1;');
    scenario('an export nobody calls', [checks], {
        exit: 1,
        says: ['start record 1/1', 'no case called connectors/checks.idle'],
    });
    add('tests/checks.test.cjs', `\nrequire('../dist/connectors/checks').idle();`);
    add('dist/connectors/checks.js', '\nmodule.exports.idle = async () => 1;');
    scenario('a call that cannot be written down', [checks], {
        exit: 1,
        says: ['not written down: connectors/checks.idle'],
    });
    for (const restoreOne of undo) restoreOne();
    for (const restoreOne of undo) restoreOne();
    // Two functions that get an object without its required `extra`; only the second one's answer depends on it.
    fs.mkdirSync(path.join(root, 'src/connectors'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"include":["src"],"compilerOptions":{"strict":true}}');
    fs.writeFileSync(
        path.join(root, 'src/connectors/checks.ts'),
        `interface Given { id: string; extra: number }
        export function named(given: Given): string { return given.id; }
        export function kind(given: Given): string { return given.id; }
        export function strict(given: Given): string { return given.id; }`,
    );
    const partial = (name, body) => {
        add('dist/connectors/checks.js', `\nmodule.exports.${name} = ${body};`);
        add('tests/checks.test.cjs', `\ntry { require('../dist/connectors/checks').${name}({ id: 'a' }); } catch {}`);
        return { ARCHLENS_PARITY_COMPLETED: JSON.stringify({ [`connectors/checks.${name}`]: [[0]] }) };
    };
    const named = partial('named', '(given) => given.id');
    scenario(
        'an absent required field is added',
        [checks],
        { exit: 0, says: ['  1\tconnectors/checks.named', 'PASS'] },
        named,
    );
    scenario(
        'Rust refuses the completed input',
        [checks],
        { exit: 1, says: ['field x: no'] },
        { ...named, SELFTEST_REFUSE: 'named' },
    );
    for (const restoreOne of undo) restoreOne();
    const strict = partial('strict', "(given) => { throw new Error('no ' + given.id); }");
    scenario('both refuse with the same message', [checks], { exit: 0, says: ['both refuse with', 'PASS'] }, strict);
    scenario(
        'both refuse with different messages fails',
        [checks],
        { exit: 1, says: ['$.err', 'another message'] },
        { ...strict, SELFTEST_WRONG_THROWN: 'strict' },
    );
    scenario(
        'an input the port refuses while reading, and no ruling names, fails',
        [checks],
        { exit: 1, says: ['1 not compared', 'refused while read, not ruled: connectors/checks.strict'] },
        { ...strict, SELFTEST_REFUSE: 'strict' },
    );
    for (const restoreOne of undo) restoreOne();
    const kind = partial('kind', "(given) => ('extra' in given ? 'whole' : 'part')");
    scenario(
        'the added field changes the answer',
        [checks],
        { exit: 1, says: ['not written down: connectors/checks.kind: the answer changes'] },
        kind,
    );
    for (const restoreOne of undo) restoreOne();
    add('tests/checks.test.cjs', `\nrequire('node:test')('red', () => { throw new Error('red'); });`);
    scenario('a test file fails', [checks], {
        exit: 1,
        says: ['recording: tests/checks.test.cjs failed', 'connectors/checks: '],
    });

    if (problems.length) console.log([...problems, `Left for reading: ${base}`].join('\n'));
    else fs.rmSync(base, { recursive: true, force: true });
    console.log(problems.length ? 'SELF-TEST FAILED' : 'SELF-TEST PASSED');
    process.exitCode = problems.length ? 1 : 0;
}

/** Failures that differ only in case, position and values are one cause. */
function byCause(failures) {
    const causes = new Map();
    for (const failure of failures) {
        const cause = failure
            .replace(/^case \w+ (\S+) \(from [^)]*\): /, '$1: ')
            .replace(/^command \S+ as (\S+): /, '$1: ')
            .replace(/"(?:[^"\\]|\\.)*"?|\d+/g, '_')
            .slice(0, 120);
        if (!causes.has(cause)) causes.set(cause, []);
        causes.get(cause).push(failure);
    }
    return causes;
}

async function main() {
    const { values } = parseArgs({
        options: {
            only: { type: 'string' },
            corrupt: { type: 'string' },
            images: { type: 'boolean' },
            'build-review': { type: 'string' },
            drive: { type: 'string' },
            'written-cases': { type: 'boolean' },
            shapes: { type: 'string' },
            'repository-facts': { type: 'string' },
            'facts-out': { type: 'string' },
            'self-test': { type: 'boolean' },
        },
    });
    if (values['self-test']) return selfTest();
    if (values['build-review']) return buildCaptureReview(values['build-review']);
    if (values.drive) return drive(values.drive);
    if (values['written-cases']) return writtenCases();
    if (values.shapes) return shapes(values.shapes);
    if (values['repository-facts']) return repositoryFacts(values['repository-facts'], values['facts-out']);
    if (!fs.existsSync(path.join(ROOT, 'dist/cli/pictures.js'))) throw new Error('No dist/; run `pnpm run build`.');
    fs.mkdirSync(NOTES, { recursive: true });
    logFile = path.join(NOTES, values.images ? 'parity-images.log' : 'parity.log');
    fs.writeFileSync(logFile, '');
    say(`Everything in full: ${logFile}`);
    const failures = values.images ? compareImages() : await compare(values.only?.split(','), values.corrupt);
    for (const failure of failures) detail(`FAIL ${failure}`);
    for (const [cause, found] of byCause(failures)) {
        console.log(`FAIL (${found.length} like this) ${cause}`);
        for (const failure of found.slice(0, 5)) console.log(`  ${failure.slice(0, 600)}`);
    }
    say(failures.length ? `${failures.length} failures.` : 'PASS');
    console.log(`Every difference in full: ${logFile}`);
    process.exitCode = failures.length ? 1 : 0;
}

main().catch((error) => {
    console.error(error.stack ?? String(error));
    process.exitCode = 1;
});
