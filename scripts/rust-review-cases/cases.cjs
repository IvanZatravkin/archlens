'use strict';
/**
 * The whole-command cases S0 to S7 and the large ones. A case is one or more `archlens-review` runs on inputs
 * written here by hand; `{out}` and `{cache}` stand for folders that each program gets for itself. Every file and
 * repository a case needs is made under the temporary folder `prepare` is given.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { required } = require('../rust-review-run.cjs');

const ROOT = path.resolve(__dirname, '../..');
const LOOP = path.join(ROOT, 'examples/authoring-loop');
const DEMO = path.join(ROOT, 'out/workspace-history/repository');

/** S0: reviews written earlier by today's TypeScript, read by Rust and written again. */
function savedReviews() {
    const dir = required('ARCHLENS_REVIEW_SAVED', 'the folder of saved reviews');
    // The last one has a history.json.
    return ['diagram-sample', 'crate-graph-old-shape', 'this-repository-history'].map((name) => path.join(dir, name));
}

/**
 * Writes at `out` a saved review whose page both servers compress: the smallest saved one, with the name of its base
 * made over 12 MiB long. The served page holds only what belongs to the whole repository, and no saved review has
 * that much of it.
 */
function largeReview(out) {
    const { readReviewReport, writeReviewReport } = require(path.join(ROOT, 'dist/review/stored'));
    const { data } = readReviewReport(savedReviews()[0]);
    data.review.base.label = 'base '.repeat((13 * 1024 * 1024) / 5);
    writeReviewReport(out, data, { skipHtml: true });
    return out;
}

function must(command, args, options = {}) {
    const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...options });
    if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.error}`);
    return result.stdout.trim();
}

/** Git with nothing of this machine's configuration, no hooks and fixed dates, so commits are the same each time. */
function git(repo, ...args) {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    for (const who of ['AUTHOR', 'COMMITTER']) {
        env[`GIT_${who}_NAME`] = 'Fixture';
        env[`GIT_${who}_EMAIL`] = 'fixture@example.invalid';
        env[`GIT_${who}_DATE`] = '2026-01-01T00:00:00Z';
    }
    const settings = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false'];
    return must('git', [...settings, '-C', repo, ...args], { env });
}

/** Two data-only commits holding the text files of two captures; nothing of them is run. */
function captureRepository(dir, baseName, headName) {
    const repo = path.join(dir, `${baseName}-${headName}`);
    fs.mkdirSync(repo);
    git(repo, 'init', '--quiet');
    const captures = required('ARCHLENS_REVIEW_CAPTURES', 'the folder of captured inputs');
    let config;
    const [base, head] = [baseName, headName].map((name) => {
        const capture = JSON.parse(fs.readFileSync(path.join(captures, `${name}.json`), 'utf8'));
        config = capture.config;
        for (const entry of fs.readdirSync(repo))
            if (entry !== '.git') fs.rmSync(path.join(repo, entry), { recursive: true });
        for (const [file, text] of Object.entries(capture.snapshot.files)) {
            const target = path.resolve(repo, file);
            if (!target.startsWith(repo + path.sep) || file.split('/').includes('.git'))
                throw new Error(`Unsafe path in the capture: ${file}`);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, text);
        }
        // forced: a captured .gitignore would otherwise leave captured files out
        git(repo, 'add', '--all', '--force');
        git(repo, 'commit', '--quiet', '--allow-empty', '--message', name);
        return git(repo, 'rev-parse', 'HEAD');
    });
    const file = `${repo}.config.json`;
    fs.writeFileSync(file, JSON.stringify(config ?? {}));
    return ['--repo', repo, '--base', base, '--head', head, '--config', file];
}

/** Validates the external review manifest for L1-L3 so shortened entries fail loudly. */
function validateReviewManifest(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new Error('ARCHLENS_REVIEW_MANIFEST must be a JSON object.');
    }
    for (const key of ['L1First', 'L1Second', 'L2', 'L3']) {
        const entry = spec[key];
        if (
            !entry ||
            typeof entry !== 'object' ||
            !Array.isArray(entry.pair) ||
            entry.pair.length !== 2 ||
            entry.pair.some((p) => typeof p !== 'string' || !p.trim())
        ) {
            throw new Error(`ARCHLENS_REVIEW_MANIFEST is missing ${key}.pair (2 non-empty capture refs).`);
        }
    }
    for (const key of ['L2', 'L3']) {
        const rows = spec[key].commentRows ?? spec.commentRows;
        if (!Array.isArray(rows) || !rows.length || rows.some((r) => typeof r !== 'string' || !r.trim())) {
            throw new Error(`ARCHLENS_REVIEW_MANIFEST is missing non-empty commentRows for ${key}.`);
        }
    }
    return spec;
}

/**
 * Cases that are declared and run only when named with `--only`: this repository's pairs, and the large captures,
 * which need much memory and disk and run one at a time.
 */
function declared(dir) {
    // Both programs read the same input, made when the first of them asks for it.
    const once = (make) => {
        let made;
        return () => (made ??= make());
    };
    const here = (base, head, ...rest) => ({
        steps: () => [['--repo', ROOT, '--base', base, '--head', head, '--out', '{out}', ...rest]],
    });
    const large = (pair, more) => ({
        large: true,
        steps: once(() => [[...captureRepository(dir, ...pair), '--out', '{out}']]),
        ...more,
    });
    // `--out` as a person may type it. Each program runs in a folder of its own, under `{base}`.
    const written = (cwd, out, writes) => ({
        cwd,
        writes,
        steps: () => [
            [
                ...['--base-dir', path.join(LOOP, 'fixture/before'), '--head-dir', path.join(LOOP, 'fixture/after')],
                ...['--config', path.join(LOOP, 'fixture/archlens.config.json'), '--out', out],
            ],
        ],
    });
    // From a subfolder of the repository, every input named from there.
    const fromSubfolder = once(() => {
        const repo = path.join(dir, 'from-subfolder');
        fs.mkdirSync(repo);
        git(repo, 'init', '--quiet');
        fs.cpSync(path.join(LOOP, 'fixture/before'), repo, { recursive: true });
        fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
        fs.writeFileSync(path.join(repo, 'sub/config.json'), '{}');
        fs.copyFileSync(path.join(LOOP, 'diagram.links.yaml'), path.join(repo, 'sub/diagram.links.yaml'));
        const commit = (name) => {
            git(repo, 'add', '--all', '--force');
            git(repo, 'commit', '--quiet', '--message', name);
            return git(repo, 'rev-parse', 'HEAD');
        };
        const base = commit('base');
        fs.cpSync(path.join(LOOP, 'fixture/after'), repo, { recursive: true });
        const head = commit('head');
        const probe = path.join(dir, 'from-subfolder-probe');
        const review = path.join(ROOT, 'dist/cli/review.js');
        must(process.execPath, [review, '--repo', repo, '--base', base, '--head', head, '--no-html', '--out', probe], {
            env: { ...process.env, ARCHLENS_ENGINE: 'typescript' },
        });
        const { repository } = JSON.parse(fs.readFileSync(path.join(probe, 'report/folder.json'), 'utf8'));
        const lane = '{ boxes: [], arrows: [] }';
        fs.writeFileSync(
            path.join(repo, 'sub/flows.yaml'),
            `baseRevision: ${base}\nheadRevision: ${head}\nfingerprint: ${repository.review.fingerprint}\n` +
                `flows:\n  - id: run\n    title: Run\n    before: ${lane}\n    after: ${lane}\n`,
        );
        fs.writeFileSync(
            path.join(repo, 'sub/inputs.json'),
            JSON.stringify({ schemaVersion: 1, revision: head, inputs: [] }),
        );
        return { cwd: path.join(repo, 'sub'), base, head };
    });
    return {
        'S8-out-dot': written('{out}', '.', '.'),
        'S8-out-relative': written('{base}', './rel', 'rel'),
        'S8-out-absolute': written('{base}', '{out}'),
        'S8-from-subfolder': {
            get cwd() {
                return fromSubfolder().cwd;
            },
            steps: () => {
                const { base, head } = fromSubfolder();
                return [
                    [
                        ...['--repo', '..', '--base', base, '--head', head, '--config', 'config.json'],
                        ...['--links', 'diagram.links.yaml', '--flows', 'flows.yaml', '--inputs', 'inputs.json'],
                        ...['--out', '{out}'],
                    ],
                ];
            },
        },
        'S7-history': { ...here('37ab557f', 'f45b7f7a', '--history') },
        'S7-cargo': { ...here('3a9b6f6', 'b02664b'), outside: true },
        // Commits without copied library files, which change workers, messages and the map.
        'S7-workers': {
            ...here('2a62eb6', '97c0efb'),
            edge: ['inSelection', 'ProjectedNode.entityId'],
        },
        // Large capture pairs and commentRows are loaded from ARCHLENS_REVIEW_MANIFEST (JSON outside Git).
        // ARCHLENS_REVIEW_CAPTURES names the folder holding the captured input files.
        ...(() => {
            const manifestPath = process.env.ARCHLENS_REVIEW_MANIFEST;
            if (!manifestPath) return {};
            const spec = validateReviewManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
            return {
                'L1-first': large(spec.L1First.pair),
                'L1-second': large(spec.L1Second.pair),
                L2: large(spec.L2.pair, {
                    serve: true,
                    commentRows: spec.L2.commentRows ?? spec.commentRows,
                }),
                L3: large(spec.L3.pair, {
                    commentRows: spec.L3.commentRows ?? spec.commentRows,
                }),
            };
        })(),
        // Today's program runs out of its usual memory here; the machine has to have room for the larger heap.
        L5: {
            ...here('37ab557f', 'f45b7f7a', '--structural-history'),
            todayEnv: { NODE_OPTIONS: '--max-old-space-size=12288' },
            todayNeeds: 20 * 2 ** 30,
            todayTimeout: 3_600_000,
        },
    };
}

/** The cases every run runs. */
function prepare(dir) {
    const written = (name, text) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, text);
        return file;
    };
    const loop = [
        ...['--base-dir', path.join(LOOP, 'fixture/before'), '--head-dir', path.join(LOOP, 'fixture/after')],
        ...['--config', path.join(LOOP, 'fixture/archlens.config.json')],
    ];
    const links = path.join(LOOP, 'diagram.links.yaml');
    const secondLinks = written('second.links.yaml', fs.readFileSync(links, 'utf8'));
    const yamlConfig = written(
        'config.yaml',
        'channels: []\nexecution:\n  entries:\n    - { file: src/main.ts, kind: browser-main, label: Main, mode: app }\n',
    );

    if (!fs.existsSync(path.join(DEMO, '.git')))
        must(process.execPath, [path.join(ROOT, 'scripts/build-workspace-examples.cjs')], { cwd: ROOT });
    const demo = path.join(dir, 'demo');
    fs.cpSync(DEMO, demo, { recursive: true });
    const revision = (name) => git(demo, 'rev-parse', name);
    const [base, head] = [revision('HEAD~3'), revision('HEAD')];
    const pair = ['--repo', demo, '--base', base, '--head', head];

    // Today's own fingerprint of the pair, so that an authored flows file is accepted only if Rust's agrees.
    const bound = path.join(dir, 'bound');
    must(process.execPath, [path.join(ROOT, 'dist/cli/review.js'), ...pair, '--no-html', '--out', bound], {
        env: { ...process.env, ARCHLENS_ENGINE: 'typescript' },
    });
    const { repository } = JSON.parse(fs.readFileSync(path.join(bound, 'report/folder.json'), 'utf8'));
    const flows = (name, fingerprint) => {
        const lane = '{ boxes: [{ id: b, title: run, symbol: runExport }], arrows: [] }';
        return written(
            name,
            `baseRevision: ${base}\nheadRevision: ${head}\nfingerprint: ${fingerprint}\n` +
                `flows:\n  - id: run\n    title: Run\n    before: ${lane}\n    after: ${lane}\n`,
        );
    };

    const manifest = (side, commit) => {
        const gates = JSON.stringify({ schemaVersion: 1, gates: [{ id: 'lint', passed: side === 'base' }] });
        written(`${side}.gates.json`, gates);
        const name = `${side}-${commit.slice(0, 12)}.inputs.json`;
        const sha256 = createHash('sha256').update(gates).digest('hex');
        return written(
            name,
            JSON.stringify({
                schemaVersion: 1,
                revision: commit,
                inputs: [{ kind: 'gates', path: `${side}.gates.json`, sha256 }],
            }),
        );
    };
    const inputs = ['--inputs', manifest('head', head), '--inputs-base', manifest('base', base)];

    // Each side's manifest names the other side's commit.
    const otherRevision = ['--inputs', manifest('head', base), '--inputs-base', manifest('base', head)];

    const existing = path.join(dir, 'existing');
    fs.mkdirSync(path.join(existing, 'report'), { recursive: true });

    // Names that byte order, JavaScript order and the walk of today's directory capture put differently.
    const NAMES = ['Z.ts', '_a.ts', 'a.ts', 'A.ts', 'é.ts', 'e.ts', 'f.ts', 'Ａ.ts', '𝐀.ts', 'a-b.ts', 'a_b.ts'];
    NAMES.push('ab.ts', '10.ts', '9.ts', 'ａ/x.ts', '𝐀b/x.ts', 'Ａb/x.ts', 'main.ts');
    const named = (side, value) => {
        const root = path.join(dir, 'names', side);
        for (const name of NAMES) {
            fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
            fs.writeFileSync(path.join(root, name), `export const v${name.length} = ${value};\n`);
        }
        return root;
    };
    const names = ['--base-dir', named('before', 1), '--head-dir', named('after', 2)];

    // A file that moved and changed: its decisions are told under the new name.
    const moved = path.join(dir, 'renamed');
    fs.mkdirSync(moved);
    git(moved, 'init', '--quiet');
    const kept = (name, text) => fs.writeFileSync(path.join(moved, name), text);
    const committed = (name) => {
        git(moved, 'add', '--all', '--force');
        git(moved, 'commit', '--quiet', '--message', name);
        return git(moved, 'rev-parse', 'HEAD');
    };
    const pick = (limit) =>
        `export function pick(x: number) {\n    if (x > ${limit}) return 'high';\n    return x < 0 ? 'low' : 'mid';\n}\n`;
    kept('old.ts', pick(10));
    kept('main.ts', "import { pick } from './old';\nexport const run = () => pick(1);\n");
    const before = committed('base');
    git(moved, 'mv', 'old.ts', 'new.ts');
    kept('new.ts', pick(20));
    kept('main.ts', "import { pick } from './new';\nexport const run = () => pick(1);\n");
    const renamed = ['--repo', moved, '--base', before, '--head', committed('head')];

    const one = (args, more = {}) => ({ steps: () => [args], ...more });
    const review = (args, more) => one([...args, '--out', '{out}'], more);
    const cached = (args) => ({
        steps: () => [0, 1].map((i) => [...args, '--cache', '{cache}', '--out', `{out${i}}`]),
    });
    // Each with the text today's command refuses it with; `help` is answered, not refused.
    const refusals = {
        'no-source': [['--out', '{out}'], 'Choose --repo or --base-dir/--head-dir.'],
        'two-sources': [['--repo', demo, '--base-dir', demo], 'Choose --repo or --base-dir/--head-dir.'],
        'ref-without-repo': [
            ['--base-dir', demo, '--head-dir', demo, '--base', 'HEAD'],
            'Git ref options require --repo.',
        ],
        'merge-base-without-base': [['--repo', demo, '--merge-base'], '--merge-base requires --base.'],
        'one-directory': [['--base-dir', demo, '--out', '{out}'], 'Both directory sides are required.'],
        'existing-output': [[...loop, '--out', existing], 'Refusing to overwrite report'],
        'out-inside-source': [
            ['--base-dir', demo, '--head-dir', demo, '--out', path.join(demo, 'review-out')],
            /outside the analysed repository .*\/review-out$/m,
        ],
        'cache-inside-source': [
            [...pair, '--cache', path.join(demo, 'cache'), '--out', '{out}'],
            /outside the analysed repository .*\/cache$/m,
        ],
        'history-without-base': [
            ['--repo', demo, '--history', '--out', '{out}'],
            'History requires --repo and --base.',
        ],
        'history-of-directories': [[...loop, '--history', '--out', '{out}'], 'History requires --repo and --base.'],
        'history-limit': [
            [...pair, '--history', '--history-limit', '1', '--out', '{out}'],
            'exceeding --history-limit 1.',
        ],
        'history-limit-not-a-number': [
            [...pair, '--history', '--history-limit', 'x', '--out', '{out}'],
            'history limit must be 1..10000',
        ],
        'history-limit-fraction': [
            [...pair, '--history', '--history-limit', '1.5', '--out', '{out}'],
            'history limit must be 1..10000',
        ],
        'config-missing': [
            [...pair, '--config', path.join(dir, 'absent.json'), '--out', '{out}'],
            /ENOENT: .*absent\.json'/,
        ],
        'config-invalid': [
            [...pair, '--config', written('bad.json', '{"maxFiles":"many"}'), '--out', '{out}'],
            'maxFiles must be a positive integer',
        ],
        'project-missing': [
            [...pair, '--project', 'absent.json', '--out', '{out}'],
            'Project config not present in snapshot: absent.json',
        ],
        'links-missing': [
            [...loop, '--links', path.join(dir, 'absent.links.yaml'), '--out', '{out}'],
            /Could not read links file .*absent\.links\.yaml: ENOENT/,
        ],
        'stale-flows': [
            [...pair, '--flows', flows('stale.flows.yaml', 'stale'), '--out', '{out}'],
            /stale\.flows\.yaml\): fingerprint mismatch/,
        ],
        'flows-invalid': [
            [...pair, '--flows', written('bad.flows.yaml', 'flows: 1\n'), '--out', '{out}'],
            'flows.flows must be an array',
        ],
        'inputs-missing': [
            [...pair, '--inputs', path.join(dir, 'absent.json'), '--out', '{out}'],
            /Could not read manifest .*absent\.json: ENOENT/,
        ],
        'revision-mismatch': [[...pair, ...otherRevision, '--out', '{out}'], 'does not match capture head revision'],
        'revision-unknown': [['--repo', demo, '--head', 'no-such-ref', '--out', '{out}'], 'Needed a single revision'],
        'unknown-option': [['--nope'], "Unknown option '--nope'"],
        'missing-value': [['--out'], "Option '--out <value>' argument missing"],
        positional: [['extra'], "Unexpected argument 'extra'."],
        help: [['--help'], undefined],
    };

    return {
        S1: review([...loop, '--no-html']),
        'S1-names': review(names),
        'S1-renamed': review(renamed),
        S2: review([...loop, '--links', links], { serve: true }),
        'S2-links-twice': review([...loop, '--links', links, '--links', secondLinks, '--no-html']),
        'S2-uncompressed': review(loop, { env: { ARCHLENS_UNCOMPRESSED: '1' } }),
        'S2-yaml-config': review([...loop.slice(0, 4), ...['--config', yamlConfig, '--title', 'Named', '--timings']]),
        S3: review(pair),
        'S3-history': review([...pair, '--history', '--broad-threshold', '2']),
        'S3-structural-history': cached([...pair, '--structural-history']),
        'S3-history-cache': cached([...pair, '--history']),
        'S3-bundle-cache': cached(pair),
        'S3-merge-base': review([...pair, '--merge-base', '--project', 'tsconfig.json']),
        'S3-one-commit-two-labels': review(['--repo', demo, '--base', head, '--head', 'HEAD']),
        'S3-head-only': review(['--repo', demo, '--head', 'HEAD']),
        'S4-flows': review([...pair, '--flows', flows('current.flows.yaml', repository.review.fingerprint)]),
        'S5-inputs': review([...pair, ...inputs]),
        'S5-inputs-cache': cached([...pair, ...inputs]),
        'S5-revision-mismatch': review([...pair, ...otherRevision, '--allow-revision-mismatch']),
        ...Object.fromEntries(
            Object.entries(refusals).map(([name, [args, refuses]]) => [`S6-${name}`, one(args, { refuses })]),
        ),
    };
}

module.exports = { savedReviews, largeReview, prepare, declared, validateReviewManifest };
