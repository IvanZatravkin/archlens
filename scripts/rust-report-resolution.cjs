'use strict';
/**
 * Imports that one of the Rust resolver's own fallbacks, or a member's own options, can resolve, and files
 * that decide what is read at all: each in a small repository of its own, through `check` and `facts` of today's command and of the Rust one. Compares
 * the exit code and stdout of both; nothing is recorded. A case marked `verified` is one today's rules
 * resolve to code, and both programs must verify its arrow.
 *
 *   PATHS_BIN=<archlens binary> [PATHS_TS=<checkout with dist/ built>] node scripts/rust-report-resolution.cjs [name]
 *
 * REPORT_WORKERS (default 3) is how many cases run at once.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

const TS = path.resolve(process.env.PATHS_TS || path.join(__dirname, '..'));
const BIN = path.resolve(process.env.PATHS_BIN || path.join(TS, 'target/release/archlens'));
const PROGRAMS = [
    [process.execPath, [path.join(TS, 'dist/cli/report.js')]],
    [BIN, ['report']],
];
const COUNT = 50;
const TIMEOUT_MS = 120_000;
const WORKERS = Number(process.env.REPORT_WORKERS || 3);
if (!Number.isInteger(WORKERS) || WORKERS < 1) throw new Error('REPORT_WORKERS must be a positive whole number');

const CODE = 'export function h(n: number): number {\n  return n;\n}\n';
const TYPES = 'export declare function h(n: number): number;\n';
const DATA = '{ "n": 1 }\n';
const call = (from) => `import { h } from '${from}';\nexport function f(): number {\n  return h(1);\n}\n`;
const json = (value) => JSON.stringify(value);

/**
 * `packages/app/a.ts` holds `app`, and `packages/lib` is the member `lib`: `manifest` is its package.json
 * beside the name, `files` its files. The report claims a call from `f` to `h` in `target`.
 */
function repository({
    app = call('lib'),
    manifest = {},
    files = { 'index.ts': CODE },
    target,
    appManifest,
    appFiles,
    options,
    appOptions,
    libOptions,
    verified = false,
    broken,
}) {
    const tsconfig = (more) => json({ compilerOptions: { module: 'nodenext', strict: true, ...more } });
    const found = {
        'package.json': json({ name: 'root', private: true, workspaces: ['packages/*'] }),
        'tsconfig.json': json({
            compilerOptions: { module: 'nodenext', strict: true, ...options },
            include: ['packages'],
        }),
        'packages/app/package.json': json({ name: 'app', type: 'module', dependencies: { lib: '*' }, ...appManifest }),
        'packages/app/a.ts': app,
        'packages/lib/package.json': json({ name: 'lib', type: 'module', ...manifest }),
    };
    for (const [name, text] of Object.entries(files)) found[`packages/lib/${name}`] = text;
    for (const [name, text] of Object.entries(appFiles ?? {})) found[`packages/app/${name}`] = text;
    if (appOptions) found['packages/app/tsconfig.json'] = tsconfig(appOptions);
    if (libOptions) found['packages/lib/tsconfig.json'] = tsconfig(libOptions);
    const file = target ?? `packages/lib/${Object.keys(files)[0]}`;
    return { files: found, target: file, verified, broken };
}

const CASES = {};
const add = (name, spec) => (CASES[name] = repository(spec));

// The retry over the member's own fields, imported by name.
const ENDINGS = { ts: CODE, 'd.ts': TYPES };
for (const field of ['main', 'types', 'typings', 'module']) {
    for (const [ending, text] of Object.entries(ENDINGS)) {
        add(`${field} .${ending}`, {
            manifest: { [field]: `index.${ending}` },
            files: { [`index.${ending}`]: text },
            verified: ending === 'ts',
        });
    }
}
add('main .json', {
    app: "import data from 'lib';\nexport function f(): number {\n  return data.n;\n}\n",
    manifest: { main: 'data.json' },
    files: { 'data.json': DATA },
    options: { resolveJsonModule: true },
});
add('only index.ts', {});
for (const [name, main] of [
    ['build path .js', 'dist/index.js'],
    ['build path .ts', 'dist/index.ts'],
    ['build path .d.ts', 'dist/index.d.ts'],
]) {
    add(name, {
        manifest: { main },
        files: { 'src/index.ts': CODE },
        libOptions: { rootDir: 'src', outDir: 'dist' },
        verified: true,
    });
}
add('build path declarationDir', {
    verified: true,
    manifest: { types: 'decl/index.d.ts' },
    files: { 'src/index.ts': CODE },
    libOptions: { rootDir: 'src', declarationDir: 'decl', declaration: true },
});
// Subpaths of the member.
add('lib/index.ts', { verified: true, app: call('lib/index.ts'), manifest: { main: 'index.ts' } });
add('lib/index.ts allowed', {
    verified: true,
    app: call('lib/index.ts'),
    manifest: { main: 'index.ts' },
    options: { allowImportingTsExtensions: true, noEmit: true },
});
add('lib/index', { app: call('lib/index'), manifest: { main: 'index.ts' } });
add('lib/index.js', { verified: true, app: call('lib/index.js'), manifest: { main: 'index.ts' } });
add('lib/sub/x.ts', { verified: true, app: call('lib/sub/x.ts'), files: { 'sub/x.ts': CODE } });

// The lookup without `?…` or `#…`.
for (const [name, from] of [
    ['relative ?raw', './x.ts?raw'],
    ['relative #part', './x.ts#part'],
    ['relative no ending ?raw', './x?raw'],
]) {
    // nodenext asks for the extension
    add(name, {
        app: call(from),
        appFiles: { 'x.ts': CODE },
        target: 'packages/app/x.ts',
        verified: from !== './x?raw',
    });
}
add('lib/index.ts?raw', { app: call('lib/index.ts?raw'), manifest: { main: 'index.ts' } });
add('paths ?raw', {
    verified: true,
    app: call('@x/index.ts?raw'),
    options: { paths: { '@x/*': ['./packages/lib/*'] } },
});

// The direct lookup with the member's own options: by package name, and `#…`.
add('exports string .ts', { verified: true, manifest: { exports: './index.ts' } });
add('exports object .ts', { verified: true, manifest: { exports: { '.': './index.ts' } } });
add('exports types .d.ts', {
    manifest: { exports: { '.': { types: './index.d.ts' } } },
    files: { 'index.d.ts': TYPES },
});
add('exports * to .ts', {
    verified: true,
    app: call('lib/x'),
    manifest: { exports: { './*': './src/*.ts' } },
    files: { 'src/x.ts': CODE },
});
add('exports * kept, .ts imported', {
    verified: true,
    app: call('lib/x.ts'),
    manifest: { exports: { './*': './src/*' } },
    files: { 'src/x.ts': CODE },
});
add('exports * ending inside', {
    verified: true,
    app: call('lib/x.ts.omg'),
    manifest: { exports: { './*.omg': './src/*' } },
    files: { 'src/x.ts': CODE },
});
add('imports .ts', {
    verified: true,
    app: call('#x'),
    appManifest: { imports: { '#x': './x.ts' } },
    appFiles: { 'x.ts': CODE },
    target: 'packages/app/x.ts',
});
add('imports * to .ts', {
    verified: true,
    app: call('#in/x'),
    appManifest: { imports: { '#in/*': './src/*.ts' } },
    appFiles: { 'src/x.ts': CODE },
    target: 'packages/app/src/x.ts',
});
add('imports * kept, .ts imported', {
    verified: true,
    app: call('#in/x.ts'),
    appManifest: { imports: { '#in/*': './src/*' } },
    appFiles: { 'src/x.ts': CODE },
    target: 'packages/app/src/x.ts',
});

add('exports * covering part of the ending', {
    app: call('lib/ts'),
    manifest: { exports: { './*': './index.*' } },
    verified: true,
});
add('exports * to .d.ts, slash after', {
    app: call('lib/x.d.ts/'),
    manifest: { exports: { './*': './src/*' } },
    files: { 'src/x.d.ts': TYPES },
});

// `paths` and `baseUrl`, in the root's options and in a member's.
add('root paths', { verified: true, options: { paths: { lib: ['./packages/lib/index.ts'] } } });
add('root paths *', { app: call('@x/index'), options: { paths: { '@x/*': ['./packages/lib/*'] } } });
add('root paths *, .ts imported', {
    verified: true,
    app: call('@x/index.ts'),
    options: { paths: { '@x/*': ['./packages/lib/*'] } },
});
add('root baseUrl', { app: call('lib/index'), options: { baseUrl: './packages' } });
add('member paths', {
    app: call('#y'),
    appOptions: { paths: { '#y': ['./y.ts'] } },
    appFiles: { 'y.ts': CODE },
    target: 'packages/app/y.ts',
});
add('lib paths', { libOptions: { paths: { lib: ['./index.ts'] } } });
add('lib baseUrl', { libOptions: { baseUrl: '.' } });

// Other ways to write the import.
add('import type', {
    app: "import type { h } from 'lib';\nexport function f(g: typeof h): number {\n  return g(1);\n}\n",
    manifest: { main: 'index.ts' },
});
add('export from', {
    verified: true,
    app: call('./b.js'),
    appFiles: { 'b.ts': "export { h } from 'lib';\n" },
    manifest: { main: 'index.ts' },
});
add('await import', {
    verified: true,
    app: "export async function f(): Promise<number> {\n  const m = await import('lib');\n  return m.h(1);\n}\n",
    manifest: { main: 'index.ts' },
});

// What is read at all.
add('target folder below the root', {
    verified: true,
    app: call('./target/aim.js'),
    appFiles: { 'target/aim.ts': CODE },
    target: 'packages/app/target/aim.ts',
});
add('shader and text imports', {
    verified: true,
    app: `import './s.wgsl';\nimport './n.md';\n${call('lib')}`,
    appFiles: { 's.wgsl': 'fn s() {}\n', 'n.md': '# n\n' },
    manifest: { main: 'index.ts' },
});
// not an object, so that both programs word the limit alike
add('member manifest unusable', {
    manifest: { main: 'index.ts' },
    appFiles: { '../broken/package.json': '[]' },
});

// The arrow cites the broken file too, so that `check` gives that file's parse error as the reason. Each
// program quotes its own parser: `message` matches those two wordings, and nothing else is set aside.
add('broken root package.json', {
    manifest: { main: 'index.ts' },
    appFiles: { '../../package.json': '{"workspaces": [,]}' },
    broken: {
        file: 'package.json',
        message: /(Unexpected token[^]*?is not valid JSON|expected value at line \d+ column \d+)\n+/,
    },
});
add('broken pnpm-workspace.yaml', {
    manifest: { main: 'index.ts' },
    appFiles: { '../../pnpm-workspace.yaml': 'packages: [\n' },
    broken: {
        file: 'pnpm-workspace.yaml',
        message: /(Flow sequence in block collection[^]*?\^|did not find expected [^\n]*)\n+/,
    },
});

function run(command, argv, env = process.env) {
    return new Promise((resolve) => {
        const child = spawn(command, argv, { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: TIMEOUT_MS });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text));
        child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text));
        child.on('close', (code, signal) =>
            resolve({
                code: code ?? signal,
                stdout: stdout.replace(/^Cache: .*$/gm, ''),
                panic: stderr.split('\n').find((line) => line.includes('panicked')),
            }),
        );
    });
}

function commit(repo) {
    const git = (...argv) => {
        const done = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...argv], {
            encoding: 'utf8',
        });
        if (done.status !== 0) throw new Error(`git ${argv[0]} failed: ${done.stderr || done.error}`);
        return done.stdout.trim();
    };
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'case');
    return git('rev-parse', 'HEAD');
}

/** The lines of one answer that the other has not. */
const only = (a, b) => {
    const others = new Set(b.split('\n'));
    return a.split('\n').filter((line) => !others.has(line));
};

async function compare(name, { files, target, verified, broken }, work) {
    const repo = path.join(work, 'repo');
    for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), text);
    }
    const head = commit(repo);
    const app = files['packages/app/a.ts'].split('\n');
    const line = app.findIndex((text) => text.includes('(1)')) + 1;
    const anchors = (file, symbol) => [{ at: 'head', file, symbol }];
    const from = anchors('packages/app/a.ts', 'f');
    const boxes = [{ id: 'b', title: 'b', lane: 'l', anchors: from }];
    const arrows = [];
    // data has no function to call
    if (line) {
        boxes.push({ id: 'c', title: 'c', lane: 'l', anchors: anchors(target, 'h') });
        const at = [{ at: 'head', file: 'packages/app/a.ts', lines: String(line) }];
        if (broken) at.push({ at: 'head', file: broken.file, lines: '1' });
        arrows.push({ id: 'x', from: 'b', to: 'c', kind: 'call', label: 'h', anchors: at });
    }
    const report = path.join(work, 'report.yaml');
    fs.writeFileSync(
        report,
        json({
            format: 'archlens-report/1',
            title: 't',
            revision: head,
            lanes: [{ id: 'l', label: 'l', anchor: from[0] }],
            pictures: [{ id: 'p', side: 'head', title: 'p', boxes, arrows }],
        }),
    );
    const lines = [];
    let differs = false;
    for (const command of [['check', '--report', report], ['facts']]) {
        const [today, rust] = await Promise.all(
            PROGRAMS.map(([program, first], side) =>
                run(
                    program,
                    [
                        ...first,
                        ...command,
                        ...['--repo', repo, '--head', head, '--cache', path.join(work, `cache-${side}`)],
                    ],
                    side === 0 ? { ...process.env, ARCHLENS_ENGINE: 'typescript' } : process.env,
                ),
            ),
        );
        let unquoted = false;
        if (broken && command[0] === 'check') {
            for (const side of [today, rust]) {
                unquoted ||= !broken.message.test(side.stdout);
                side.stdout = side.stdout.replace(broken.message, '<parser message>\n');
            }
        }
        const same = today.code === rust.code && today.stdout === rust.stdout;
        const silent = !today.stdout.trim() && !rust.stdout.trim();
        const [arrow = '', rustArrow = ''] = [today, rust].map((side) =>
            side.stdout.split('\n').find((text) => /arrow x: (verified|not)/.test(text)),
        );
        // `facts` prints no verdicts
        const unproven =
            command[0] === 'check' &&
            verified &&
            ![arrow, rustArrow].every((text) => text.includes('arrow x: verified'));
        differs ||= !same || silent || unproven || unquoted;
        lines.push(`${same ? 'equal' : 'DIFFERS'} ${name}, ${command[0]}: exit ${today.code}/${rust.code} ${arrow}`);
        if (silent) lines.push('    FAILS: neither program printed anything');
        if (unproven) lines.push(`    FAILS: meant to be verified; Rust: ${rustArrow}`);
        if (unquoted) lines.push(`    FAILS: no parser message; Rust: ${rustArrow}`);
        if (same) continue;
        for (const text of only(today.stdout, rust.stdout).slice(0, 8)) lines.push(`    - ${text}`);
        for (const text of only(rust.stdout, today.stdout).slice(0, 8)) lines.push(`    + ${text}`);
        if (rust.panic) lines.push(`    ${rust.panic}`);
    }
    return { name, differs, lines };
}

async function main() {
    const wanted = Object.keys(CASES).filter((name) => !process.argv[2] || name === process.argv[2]);
    if (!wanted.length) throw new Error('No case matches: nothing was compared.');
    if (!process.argv[2] && wanted.length !== COUNT) throw new Error(`${wanted.length} cases, expected ${COUNT}`);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-report-resolution-'));
    const waiting = wanted.entries();
    const results = [];
    const next = async () => {
        for (const [i, name] of waiting) results[i] = await compare(name, CASES[name], path.join(work, String(i)));
    };
    try {
        await Promise.all(Array.from({ length: WORKERS }, next));
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
    for (const result of results) console.log(result.lines.join('\n'));
    const differing = results.filter((result) => result.differs).map((result) => result.name);
    console.log(`${results.length} cases, ${differing.length} failing: ${differing.join(', ')}`);
    if (differing.length) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
