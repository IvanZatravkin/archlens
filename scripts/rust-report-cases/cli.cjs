'use strict';
/**
 * The command-line cases: exit code, stdout, ArchLens's own stderr lines and the written pages.
 * `prepare` builds the inputs once per recording; `run` executes one case against either command.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const LOOP = path.join(ROOT, 'examples/authoring-loop');
const EXPORT_REPORT = path.join(ROOT, 'examples/authoring/export-worker.report.yaml');
const DEMO_REPO = path.join(ROOT, 'out/workspace-history/repository');

function node(script, args) {
    const result = spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, ARCHLENS_ENGINE: 'typescript' },
    });
    if (result.status !== 0) throw new Error(`${script} failed: ${result.stderr || result.error}`);
    return result.stdout;
}

/*
 * The review's fingerprint hashes the configuration with its keys as written and the files in the order
 * of their "path,hash" text. The cases below are built so that any other order gives another value.
 */

/** A configuration that sorts its keys in no order; `1e3` and `4.0` read as the integers 1000 and 4. */
const UNSORTED_CONFIG = `{
  "maxFiles": 1e3,
  "wgsl": { "compose": [{ "preamble": ["README.md"], "shaders": ["**/*.wgsl"] }] },
  "rules": [{ "severity": "warning", "to": "packages/telemetry/**", "from": "apps/**", "name": "no-telemetry", "kinds": ["type-import", "import"] }],
  "maxTotalBytes": 100000000.0,
  "channels": [],
  "include": ["**/*"],
  "execution": { "entries": [{ "mode": "app", "label": "Editor", "kind": "browser-main", "file": "apps/editor/src/main.ts" }] },
  "maxFileBytes": 4.0e6
}
`;

/**
 * Names that byte order and the hashed order disagree on: a name that continues another one with a space
 * or `+`, which sort before the comma after the shorter name, and a character beyond U+FFFF, whose
 * UTF-16 units sort before U+E000 to U+FFFF.
 */
const AWKWARD_NAMES = ['a.ts', 'a.ts (1).ts', 'a.ts+b.ts', '\u{1f600}.ts', '\uff21.ts'];

/**
 * Two commits of a small repository, the same every time: `base` maps paths to texts, and `change`
 * edits the working tree for the second commit, given `write` and `git`.
 */
function repository(dir, name, base, change) {
    const repo = path.join(dir, name);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.mkdirSync(repo, { recursive: true });
    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
    for (const who of ['AUTHOR', 'COMMITTER']) {
        Object.assign(env, {
            [`GIT_${who}_NAME`]: 'Fixture',
            [`GIT_${who}_EMAIL`]: 'fixture@example.invalid',
            [`GIT_${who}_DATE`]: '2026-01-01T00:00:00Z',
        });
    }
    const git = (...args) => {
        const result = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
        if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr || result.error}`);
    };
    const commit = (message) => {
        git('add', '-A');
        git('commit', '-q', '-m', message);
    };
    const write = (file, text) => {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), text);
    };
    git('init', '-q', '-b', 'main');
    for (const [file, text] of Object.entries(base)) write(file, text);
    commit('base');
    change(write, git);
    commit('head');
    return repo;
}

function awkwardRepository(dir) {
    const base = Object.fromEntries(
        AWKWARD_NAMES.map((name, at) => [`src/${name}`, `export const value${at} = ${at};\n`]),
    );
    base['src/before.ts'] = "export function kept(): string {\n    return 'kept';\n}\n";
    return repository(dir, 'awkward-names', base, (write, git) => {
        write('src/a.ts', 'export const value0 = 10;\n');
        git('mv', 'src/before.ts', 'src/after.ts');
    });
}

/**
 * A crate whose module files byte order and `localeCompare` put in different orders. Each module
 * re-exports by glob and imports a name from the next one that no file declares, so each is named in a
 * `use-unverified` limit, listed in the order the modules are read.
 */
function rustRepository(dir) {
    const module = (next, name) => `pub use crate::inner::*;\nuse crate::${next}::${name};\n`;
    const base = {
        'Cargo.toml': '[package]\nname = "ordering"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': 'mod B;\nmod a;\nmod a_test;\nmod inner;\n',
        'src/inner.rs': 'pub struct Real;\n',
        'src/a.rs': module('a_test', 'One'),
        'src/a_test.rs': module('B', 'Two'),
        'src/B.rs': module('a', 'Three'),
    };
    return repository(dir, 'module-order', base, (write) =>
        write('src/inner.rs', 'pub struct Real;\npub struct Added;\n'),
    );
}

/** Returns the case list; `{out}` in an argument stands for the case's own output folder. */
function prepare(dir) {
    const review = path.join(dir, 'authoring-review');
    node('dist/cli/review.js', [
        '--base-dir',
        path.join(LOOP, 'fixture/before'),
        '--head-dir',
        path.join(LOOP, 'fixture/after'),
        '--config',
        path.join(LOOP, 'fixture/archlens.config.json'),
        '--out',
        review,
    ]);
    if (!fs.existsSync(path.join(DEMO_REPO, '.git'))) node('scripts/build-workspace-examples.cjs', []);
    const loop = (command, report, ...rest) => [
        command,
        '--report',
        path.join(LOOP, report),
        '--review',
        review,
        '--cache',
        '{cache}',
        ...rest,
    ];
    const yaml = fs.readFileSync(EXPORT_REPORT, 'utf8');
    const revision = (key) => new RegExp(`^${key}: (\\w+)`, 'm').exec(yaml)[1];
    const demo = (command, ...rest) => [
        command,
        ...(command === 'facts' ? [] : ['--report', EXPORT_REPORT]),
        '--repo',
        DEMO_REPO,
        '--base',
        revision('baseRevision'),
        '--head',
        revision('headRevision'),
        '--cache',
        '{cache}',
        ...rest,
    ];
    const written = (name, text) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, text);
        return file;
    };
    const config = ['--config', written('unsorted.config.json', UNSORTED_CONFIG)];
    const project = [...config, '--project', 'tsconfig.json'];
    const refs = (side) =>
        side === 'one-sided'
            ? ['--head', revision('headRevision')]
            : ['--base', revision('baseRevision'), '--head', revision('headRevision')];
    const source = (side, options) => ['--repo', DEMO_REPO, ...refs(side), '--cache', '{cache}', ...options];
    // TypeScript's own fingerprint of the same review, so that a check accepts the report only if Rust's agrees
    const bound = (name, side, options) => {
        const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-report-cache-'));
        const args = source(side, options).map((arg) => (arg === '{cache}' ? cache : arg));
        const facts = node('dist/cli/report.js', ['facts', ...args]);
        fs.rmSync(cache, { recursive: true, force: true });
        const fingerprint = /^fingerprint: (\w+)$/m.exec(facts)[1];
        let text = yaml.replace(/^fingerprint: .*$/m, `fingerprint: ${fingerprint}`);
        // one side has a single revision, and the report has to name it as its base too
        if (side === 'one-sided') {
            text = text.replace(/^baseRevision: .*$/m, `baseRevision: ${revision('headRevision')}`);
        }
        const report = written(`${name}.report.yaml`, text);
        return ['check', '--report', report, ...source(side, options)];
    };
    const built = (repo) => ['--repo', repo, '--base', 'HEAD~1', '--head', 'HEAD', '--cache', '{cache}'];
    return Object.entries({
        'order-config-facts': ['facts', ...source('two-sided', config)],
        'order-config-facts-one-sided': ['facts', ...source('one-sided', config)],
        'order-config-check': bound('order-config', 'two-sided', config),
        'order-config-check-one-sided': bound('order-config-one-sided', 'one-sided', config),
        'order-project-facts': ['facts', ...source('two-sided', project)],
        'order-project-check': bound('order-project', 'two-sided', project),
        'order-paths-facts': ['facts', ...built(awkwardRepository(dir))],
        'order-modules-facts': ['facts', ...built(rustRepository(dir))],
        'loop-facts': ['facts', '--review', review, '--cache', '{cache}'],
        'loop-check': loop('check', 'report.yaml'),
        'loop-check-strict': loop('check', 'report.yaml', '--strict'),
        'loop-check-bad': loop('check', 'report.bad.yaml'),
        'loop-check-bad-strict': loop('check', 'report.bad.yaml', '--strict'),
        'loop-render': loop('render', 'report.yaml', '--out', '{out}'),
        'loop-render-refused': loop('render', 'report.bad.yaml', '--out', '{out}'),
        'loop-preview-faults': loop('check', 'report.bad.yaml', '--render', '--preview-faults', '--out', '{out}'),
        'demo-facts': demo('facts'),
        'demo-check': demo('check'),
        'demo-check-strict': demo('check', '--strict'),
        'demo-render': demo('render', '--out', '{out}'),
        'demo-out-inside-repository': demo('render', '--out', path.join(DEMO_REPO, 'report-out')),
    }).map(([name, args]) => ({ id: `cli-${name}`, args }));
}

const NODE_NOISE = /^\(node:\d+\)|^\(Use `node |ExperimentalWarning/;

/** Runs `command ...args` and returns everything the case compares. */
function run(command, args, out, env) {
    fs.rmSync(out, { recursive: true, force: true });
    // outside every analysed root: ArchLens moves a cache it finds inside one to a folder of its own
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-report-cache-'));
    const given = { '{out}': out, '{cache}': cache };
    const result = spawnSync(command[0], [...command.slice(1), ...args.map((arg) => given[arg] ?? arg)], {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 1 << 28,
        timeout: 300_000,
        env: { ...process.env, ...env },
    });
    fs.rmSync(cache, { recursive: true, force: true });
    const own = (text) => (text ?? '').replaceAll(cache, '{cache}').replaceAll(out, '{out}');
    const files = {};
    if (fs.existsSync(out)) {
        for (const name of fs.readdirSync(out).sort()) files[name] = fs.readFileSync(path.join(out, name), 'utf8');
    }
    return {
        code: result.status,
        stdout: own(result.stdout),
        stderr: own(result.stderr)
            .split('\n')
            .filter((line) => !NODE_NOISE.test(line)),
        files,
    };
}

module.exports = { prepare, run };
