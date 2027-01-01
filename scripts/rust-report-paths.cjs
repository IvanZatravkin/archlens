'use strict';
/**
 * Runs today's report command and the Rust one side by side with relative, nested and linked paths, from
 * several starting folders, and compares exit code, stdout, ArchLens's own stderr lines and every file
 * written, with its place. Nothing is recorded: both sides run now.
 *
 *   PATHS_BIN=<archlens binary> [PATHS_TS=<checkout with dist/ built>] node scripts/rust-report-paths.cjs
 *
 * Each case runs both sides one after the other in the same freshly made folder, so their messages are
 * compared with every path as printed; only the folder itself is shortened to {case} in the output.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const cli = require('./rust-report-cases/cli.cjs');
const { compare, substance } = require('./rust-report-parity.cjs');

const TS = path.resolve(process.env.PATHS_TS || path.join(__dirname, '..'));
const BIN = path.resolve(process.env.PATHS_BIN || path.join(TS, 'target/release/archlens'));
/** The scratch folder all case folders are made in; the main process makes it. */
let WORK;
const LOOP = path.join(TS, 'examples/authoring-loop');
const DEMO = path.join(TS, 'out/workspace-history');
const DEMO_REPORT = path.join(TS, 'examples/authoring/export-worker.report.yaml');

const demoYaml = fs.readFileSync(DEMO_REPORT, 'utf8');
const revision = (key) => new RegExp(`^${key}: (\\w+)`, 'm').exec(demoYaml)[1];
const [BASE, HEAD] = [revision('baseRevision'), revision('headRevision')];

function prepareShared() {
    const review = path.join(WORK, 'shared-review');
    const built = spawnSync(
        process.execPath,
        [
            path.join(TS, 'dist/cli/review.js'),
            ...['--base-dir', path.join(LOOP, 'fixture/before'), '--head-dir', path.join(LOOP, 'fixture/after')],
            ...['--config', path.join(LOOP, 'fixture/archlens.config.json'), '--out', review],
        ],
        {
            encoding: 'utf8',
            env: { ...process.env, ARCHLENS_ENGINE: 'typescript', XDG_CACHE_HOME: path.join(WORK, 'shared-cache') },
        },
    );
    if (built.status !== 0) throw new Error(`building the review failed: ${built.stderr || built.error}`);
    return review;
}

/** Commits `files` on top of the demo repository, and writes the demo report for that head. */
function commit(root, files) {
    const repo = path.join(root, 'repo');
    // fixed dates: both sides must get the same commit id
    const env = { ...process.env, GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000' };
    const git = (...args) => {
        const done = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
            encoding: 'utf8',
            env,
        });
        if (done.status !== 0) throw new Error(`git ${args[0]} failed: ${done.stderr || done.error}`);
        return done.stdout.trim();
    };
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), text);
    git('add', ...Object.keys(files));
    git('commit', '-qm', 'case');
    const head = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(root, 'in/committed.yaml'), demoYaml.replaceAll(HEAD, head));
    return head;
}

/** The case folder: the demo repository, a saved review, the input files under in/, and links into them. */
function lay(root, review) {
    fs.rmSync(root, { recursive: true, force: true });
    const at = (...parts) => path.join(root, ...parts);
    for (const dir of ['in', 'tmp', 'elsewhere', 'real-out']) fs.mkdirSync(at(dir), { recursive: true });
    fs.cpSync(path.join(DEMO, 'repository'), at('repo'), { recursive: true });
    fs.cpSync(review, at('review'), { recursive: true });
    const history = fs.readFileSync(path.join(DEMO, 'history.json'));
    fs.writeFileSync(at('in/history.json'), history);
    fs.writeFileSync(
        at('in/inputs.json'),
        JSON.stringify({
            schemaVersion: 1,
            revision: HEAD,
            inputs: [
                {
                    kind: 'git-history',
                    path: 'history.json',
                    sha256: createHash('sha256').update(history).digest('hex'),
                },
            ],
        }),
    );
    fs.writeFileSync(at('in/demo.yaml'), demoYaml);
    fs.copyFileSync(path.join(LOOP, 'report.yaml'), at('in/loop.yaml'));
    fs.writeFileSync(at('in/config.json'), '{ "maxFiles": 5000 }\n');
    for (const name of ['old', 'a-folder']) fs.mkdirSync(at(name));
    for (const name of ['report.html', 'report.txt', 'kept.txt']) fs.writeFileSync(at('old', name), 'older\n');
    fs.writeFileSync(at('a-file'), 'not a folder\n');
    fs.symlinkSync('repo', at('repo-link'));
    fs.symlinkSync('real-out', at('out-link'));
}

/** Every entry under `root`: a link's target, a folder, or a file's bytes. */
function entries(root, dir = root, found = new Map()) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        const name = path.relative(root, file);
        if (entry.isSymbolicLink()) found.set(name, `link to ${fs.readlinkSync(file)}`);
        else if (entry.isDirectory()) {
            found.set(`${name}/`, 'folder');
            entries(root, file, found);
        } else found.set(name, fs.readFileSync(file, 'latin1'));
    }
    return found;
}

/** What a run left behind: every new or changed entry, and what it deleted. */
function written(root, before) {
    const after = entries(root);
    const out = {};
    for (const [name, content] of after) {
        if (before.get(name) !== content) out[name] = Buffer.from(content, 'latin1').toString('utf8');
    }
    for (const name of before.keys()) if (!after.has(name)) out[name] = 'deleted';
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The folders each version keeps a cache in; the two name and fill them differently (lead's ruling). */
const STORES = { TypeScript: ['engine-store', 'review-bundles'], Rust: ['report-bundles'] };

/**
 * For the cases about where the cache lies: what one version wrote below its own store folders is left
 * out, so that both show the folder holding the stores and anything written outside them. A folder of
 * another name stays, as a problem and as a written file.
 */
function cachePlace(files, version) {
    const store = new RegExp(`^(.*?/)(?:${Object.values(STORES).flat().join('|')})/`);
    const places = [...new Set(Object.keys(files).flatMap((name) => store.exec(name)?.[1] ?? []))];
    if (places.length !== 1) return { files, problems: [`${version} wrote a cache in ${places.length} places`] };
    const [place] = places;
    const problems = new Set();
    const kept = Object.entries(files).filter(([name]) => {
        if (!name.startsWith(place) || name === place) return true;
        const [folder] = name.slice(place.length).split('/');
        if (STORES[version].includes(folder)) return false;
        problems.add(`${version} wrote ${folder} into its cache`);
        return true;
    });
    return { files: Object.fromEntries(kept), problems: [...problems] };
}

const CACHE_COUNTS = /^(Cache: .+ \()\d+ stores(, \d+ bundles, )[\d.]+ MB/;

function side(command, item, root, review, extraEnv = {}) {
    lay(root, review);
    const head = item.commit && commit(root, item.commit);
    const before = entries(root);
    const args = item.args.map((arg) => arg.replaceAll('{case}', root).replaceAll('{head}', head));
    const answer = cli.run(['env', '-C', path.join(root, item.cwd), ...command], args, path.join(WORK, 'unused'), {
        TMPDIR: path.join(root, 'tmp'),
        XDG_CACHE_HOME: path.join(root, 'xdg'),
        ...extraEnv,
    });
    const short = (text) => text.replaceAll(root, '{case}');
    return {
        code: answer.code,
        stdout: short(answer.stdout),
        stderr: answer.stderr.map((line) => short(line).replace(CACHE_COUNTS, '$1- stores$2- MB')),
        files: Object.fromEntries(Object.entries(written(root, before)).map(([name, text]) => [name, short(text)])),
    };
}

const CACHE = ['--cache', '{cache}'];
const review = (command, ...rest) => [command, '--report', 'in/loop.yaml', '--review', 'review', ...rest, ...CACHE];
const render = (out) => review('render', '--out', out);
const revisions = ['--base', BASE, '--head', HEAD];
const demo = (command, repo, rest = [], report = 'in/demo.yaml') => [
    command,
    ...(command === 'facts' ? [] : ['--report', report]),
    ...['--repo', repo, ...revisions],
    ...rest,
    ...(rest.includes('--cache') ? [] : CACHE),
];
const cached = (dir) => demo('facts', 'repo', ['--cache', dir]);
const at = (args, cwd = '') => ({ args, cwd });
/** The demo history was recorded at an earlier head than the report's. */
const INPUTS = ['--inputs', 'in/inputs.json', '--allow-revision-mismatch'];

const CASES = {
    'out-dot': at(render('.')),
    'out-relative': at(render('./rel')),
    'out-nested-missing': at(render('rel/deeper')),
    'out-parent': at(
        ['render', '--report', '../in/loop.yaml', '--review', '../review', '--out', '..', ...CACHE],
        'elsewhere',
    ),
    'out-absolute': at(render('{case}/absolute')),
    'out-space': at(render('with space')),
    'out-older-report': at(render('old')),
    'out-is-a-file': at(render('a-file')),
    'out-symlink': at(render('out-link')),
    'out-default': at(review('render')),
    'out-check-render-dot': at(review('check', '--render', '--out', '.')),
    'out-demo-dot': at(demo('render', '../repo', ['--out', '.'], '../in/demo.yaml'), 'elsewhere'),
    'out-demo-relative': at(demo('render', 'repo', ['--out', './rel'])),
    'out-demo-parent': at(demo('render', '../repo', ['--out', '..'], '../in/demo.yaml'), 'elsewhere'),
    'rel-review-facts': at(['facts', '--review', 'review', ...CACHE]),
    'rel-review-check': at(review('check')),
    'rel-config-facts': at(demo('facts', 'repo', ['--config', 'in/config.json', '--project', 'tsconfig.json'])),
    'rel-config-inputs-check': at(demo('check', 'repo', ['--config', 'in/config.json', ...INPUTS])),
    'rel-inputs-render': at(demo('render', 'repo', [...INPUTS, '--out', 'rel'])),
    'repo-dot-facts': at(demo('facts', '.'), 'repo'),
    'repo-dot-check': at(demo('check', '.', [], '../in/demo.yaml'), 'repo'),
    'repo-dot-render-out-dot': at(demo('render', '.', ['--out', '.'], '../in/demo.yaml'), 'repo'),
    'repo-left-out': at(['facts', ...revisions, ...CACHE]),
    'repo-symlink-facts': at(demo('facts', 'repo-link')),
    'repo-symlink-render': at(demo('render', 'repo-link', ['--out', 'rel'])),
    'from-subfolder-facts': at(demo('facts', '../..'), 'repo/apps/editor'),
    'from-subfolder-check': at(demo('check', '../..', [], '../../../in/demo.yaml'), 'repo/apps/editor'),
    'from-subfolder-render': at(
        demo('render', '../..', ['--out', '../../../rel'], '../../../in/demo.yaml'),
        'repo/apps/editor',
    ),
    'from-outside-facts': at(demo('facts', '../repo'), 'elsewhere'),
    'from-outside-check': at(demo('check', '../repo', [], '../in/demo.yaml'), 'elsewhere'),
    'cache-relative': at(cached('rel-cache')),
    'cache-inside': at(cached('repo/cache')),
    'cache-inside-dotdot': at(cached('elsewhere/../repo/cache')),
    'cache-inside-symlink': at(cached('repo-link/cache')),
    'out-inside': at(demo('render', 'repo', ['--out', 'repo/report'])),
    'out-inside-dotdot': at(demo('render', 'repo', ['--out', 'elsewhere/../repo/report'])),
    'out-inside-symlink': at(demo('render', 'repo', ['--out', 'repo-link/report'])),
    'cargo-pattern': {
        ...at([
            'check',
            '--report',
            'in/committed.yaml',
            '--repo',
            'repo',
            '--base',
            BASE,
            '--head',
            '{head}',
            ...CACHE,
        ]),
        commit: { 'Cargo.toml': '[workspace]\nexclude = ["{a"]\n' },
    },
};

/** Cases today's command refuses on purpose: an error or a refusal is all there is to compare. */
const ON_PURPOSE = {
    'out-is-a-file': 'the output folder is a file',
    'repo-left-out': 'neither --repo nor --review',
    'out-inside': 'the output may not be inside the repository',
    'out-inside-dotdot': 'the output may not be inside the repository',
    'out-inside-symlink': 'the output may not be inside the repository',
    'repo-dot-render-out-dot': 'the output may not be inside the repository',
    'cargo-pattern': 'a Cargo exclude pattern that cannot be read',
};

/** Where two answers differ, one line for each part that does. */
function differences(expected, actual) {
    const found = [];
    for (const part of ['code', 'stdout', 'stderr', 'files']) {
        const different = compare('cli', { [part]: expected[part] }, { [part]: actual[part] });
        if (different) found.push(`${different.kind} ${different.detail}`);
    }
    const places = (answer) => Object.keys(answer.files).join(' ');
    if (places(expected) !== places(actual))
        found.push(`places: TypeScript [${places(expected)}] Rust [${places(actual)}]`);
    return found;
}

/** How many cases run at once; each runs one side at a time. */
const WORKERS = 4;

function runCase(id, shared) {
    const root = path.join(WORK, id);
    const expected = side([process.execPath, path.join(TS, 'dist/cli/report.js')], CASES[id], root, shared, {
        ARCHLENS_ENGINE: 'typescript',
    });
    const actual = side([BIN, 'report'], CASES[id], root, shared);
    fs.rmSync(root, { recursive: true, force: true });
    const problems = [];
    if (id.startsWith('cache-')) {
        for (const [answer, version] of [
            [expected, 'TypeScript'],
            [actual, 'Rust'],
        ]) {
            const cache = cachePlace(answer.files, version);
            answer.files = cache.files;
            problems.push(...cache.problems);
        }
    }
    const refusals = Object.keys(ON_PURPOSE).map((from) => ({ from }));
    const held = substance({ seam: 'cli', id, origins: [id] }, expected, actual, false, refusals);
    const found = [...problems, ...differences(expected, actual)];
    if (held.nothing) found.push(`not compared: ${held.nothing}`);
    const places = Object.keys(expected.files).filter((name) => !name.startsWith('tmp/'));
    const lines = [
        `${found.length ? 'DIFFERS' : 'equal'} ${id}: exit ${expected.code}/${actual.code}, TypeScript wrote [${places.join(' ')}]`,
    ];
    if (held === 'refused')
        lines.push(`    refused (${ON_PURPOSE[id]}): ${expected.stderr.filter(Boolean).at(-1) ?? ''}`);
    lines.push(...found.map((line) => `    ${line}`));
    return { id, held: held.nothing ? 'nothing' : held, differs: found.length > 0, lines };
}

/** One worker's cases, as rows in a file the main process reads. */
function worker(index, shared, results) {
    for (const [i, id] of Object.keys(CASES).entries()) {
        if (i % WORKERS === index) fs.appendFileSync(results, `${JSON.stringify(runCase(id, shared))}\n`);
    }
}

async function main() {
    const [index, folder, shared, results] = process.argv.slice(2);
    if (index !== undefined) {
        WORK = folder;
        return worker(Number(index), shared, results);
    }
    const started = Date.now();
    WORK = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rust-report-paths-')));
    const review = prepareShared();
    const files = await Promise.all(
        Array.from({ length: WORKERS }, (_, i) => {
            const out = path.join(WORK, `results-${i}.ndjson`);
            const child = spawn(process.execPath, [__filename, String(i), WORK, review, out], { stdio: 'inherit' });
            return new Promise((resolve, reject) =>
                child.on('close', (code) =>
                    code === 0 ? resolve(out) : reject(new Error(`worker ${i} exited ${code}`)),
                ),
            );
        }),
    );
    const rows = new Map(
        files
            .flatMap((file) =>
                fs
                    .readFileSync(file, 'utf8')
                    .split('\n')
                    .filter(Boolean)
                    .map((l) => JSON.parse(l)),
            )
            .map((row) => [row.id, row]),
    );
    fs.rmSync(WORK, { recursive: true, force: true });
    const count = { real: 0, refused: 0, nothing: 0 };
    let differing = 0;
    for (const id of Object.keys(CASES)) {
        const row = rows.get(id);
        count[row.held]++;
        if (row.differs) differing++;
        console.log(row.lines.join('\n'));
    }
    console.log(
        `${rows.size} cases in ${Math.round((Date.now() - started) / 1000)} s: compared with real output ${count.real}, ` +
            `refused by both as intended ${count.refused}, not really compared (must be 0) ${count.nothing}; differing ${differing}`,
    );
    if (differing) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
