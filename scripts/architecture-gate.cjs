const fs = require('node:fs');
const path = require('node:path');
const { isBuiltin } = require('node:module');
const { finding, isSourceFile } = require('arch-engine/core');
const { openEngine, typescript } = require('arch-engine/engine');
const { runGate } = require('arch-engine/gate');
const { captureDirectory, defaultCapture } = require('arch-engine/snapshot');

const root = path.resolve(__dirname, '..');
const folders = fs
    .readdirSync(path.join(root, 'src'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

// A new src folder is analysis, and pure, until it is named here.
const ENTRYPOINTS = ['cli', 'server'];
const IO_OWNERS = ['atlas', 'connectors', 'core', 'review', 'workspace'];
const viewers = folders.filter((name) => name === 'viewer' || name.endsWith('-viewer'));
const analysis = folders.filter((name) => !viewers.includes(name) && !ENTRYPOINTS.includes(name));
const pure = analysis.filter((name) => !IO_OWNERS.includes(name));
// JSON is a dependency target, but cannot satisfy a source or tool population floor.
const sources = (folder) => `${folder}/**/*.{ts,tsx,mts,cts,js,jsx,cjs,mjs}`;
const allSource = sources('src');
const within = (names) => sources(`src/{${names.join(',')}}`);

const fileIO = (name) => /^(node:)?(fs|child_process)(\/|$)/.test(name);

const findings = [];

/** Every import of a forbidden thing reachable from `starts`, each with one chain that leads to it. */
function chains(view, starts, isHit, options) {
    const previous = new Map(starts.map((file) => [file, undefined]));
    const queue = [...starts];
    const found = [];
    while (queue.length) {
        const file = queue.shift();
        const step = (external) =>
            view
                .query()
                .files(file)
                .imports({ ...options, external })
                .all().items;
        for (const item of [...step(false), ...step(true)]) {
            const target = item.kind === 'package' ? item.name : item.location.file;
            if (isHit(item)) {
                const hops = [target];
                for (let at = file; at; at = previous.get(at)) hops.unshift(at);
                found.push(hops);
            } else if (item.kind === 'module' && !previous.has(target)) {
                previous.set(target, file);
                queue.push(target);
            }
        }
    }
    return found;
}

function directHits(view, file, isHit) {
    const items = view.query().files(file).imports({ external: true }).all().items;
    return items.filter(isHit).map((item) => [file, item.name]);
}

function report(rule, hops) {
    const found = finding(rule.id, hops[0], hops.join(' -> '), rule.why, rule.how);
    findings.push(found);
    return found;
}

/** No module in `from` may reach a hit through imports at any depth. */
function forbidReach({ id, selector, from, minPopulation, isHit, external, typeOnly, target, why, how }) {
    return {
        id,
        ...(selector ? { selector } : {}),
        why,
        how,
        scope: (query) => query.files(from),
        ...(target ? { target: (query) => query.files(target) } : {}),
        minPopulation,
        check(subjects, view) {
            const options = typeOnly === undefined ? {} : { typeOnly };
            const starts = subjects.map((subject) => subject.location.file);
            const reached = view
                .query()
                .files(from)
                .reachable({ ...options, external })
                .all()
                .items.some(isHit)
                ? chains(view, starts, isHit, options)
                : [];
            // A rule that follows runtime imports only still forbids the subject itself naming the thing as a type.
            const direct = typeOnly === false ? starts.flatMap((file) => directHits(view, file, isHit)) : [];
            const unique = new Map([...reached, ...direct].map((hops) => [hops.join(' -> '), hops]));
            return [...unique.values()].map((hops) => report({ id, why, how }, hops));
        },
    };
}

const intoFolders = (names) => {
    const pattern = new RegExp(`^src/(${names.join('|')})/`);
    return (item) => item.kind === 'module' && pattern.test(item.location.file);
};
const intoPath = (prefix) => (item) => item.kind === 'module' && item.location.file.startsWith(prefix);
const intoPackage = (test) => (item) => item.kind === 'package' && test(item.name);

const FIX_VIEWER =
    'Move shared types or pure queries into the owning analysis layer for viewers to import, or embed compiled viewer bundles via src/core/html-export.ts.';
const FIX_PURE = 'Perform file reads in src/connectors/host.ts or a CLI entrypoint and pass parsed data into analysis.';
const WHY_RESOLVE = 'An import the gate cannot follow hides a dependency from every other rule.';
const HOW_RESOLVE =
    'Import a relative path in src/, a Node built-in, or a package declared in package.json, with a literal specifier.';

const declared = (() => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return new Set(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }));
})();

const isUndeclaredPackage = (item) => item.kind === 'package' && !isBuiltin(item.name) && !declared.has(item.name);

const CYCLE_WHY =
    'A runtime import cycle can run a module before the exports it reads exist, so CommonJS hands it undefined values.';
const CYCLE_HOW =
    'Move the shared dependency into the module that owns it, so the import back to the starting module goes.';
const BLUEPRINT_WHY =
    'Each src area is entered through a visible source file; test, spec and declaration files stay out of src/.';
const TEST_OR_SPEC = /\.(?:test|spec)\.[^.]+$/;
// The engine leaves declaration files out of its modules, so no import rule would see what one imports.
const DECLARATION = /\.d(?:\.[^./]+)?\.[mc]?ts$/;

const rules = [
    forbidReach({
        id: 'analysis-does-not-import-viewers',
        from: within(analysis),
        minPopulation: 90,
        isHit: intoFolders(viewers),
        why: 'Analysis stays independent of browser UI and emits only serializable data.',
        how: FIX_VIEWER,
    }),
    forbidReach({
        id: 'analysis-does-not-import-entrypoints',
        from: within(analysis),
        minPopulation: 90,
        isHit: intoFolders(ENTRYPOINTS),
        why: 'Analysis stays independent of CLI parsing and HTTP orchestration.',
        how: 'Move shared types, options or queries into an analysis module and have src/cli or src/server call into it.',
    }),
    forbidReach({
        id: 'browser-does-not-import-node',
        from: within(viewers),
        minPopulation: 25,
        external: true,
        isHit: intoPackage(isBuiltin),
        why: 'Viewers run in an offline bundle without Node built-ins.',
        how: 'Do Node I/O in host modules and pass serializable data through report models.',
    }),
    forbidReach({
        id: 'source-does-not-import-native-typescript',
        from: allSource,
        minPopulation: 150,
        external: true,
        isHit: intoPackage((name) => /^(?:typescript7?|ts-morph)(?:\/|$)/.test(name)),
        why: 'Runtime source uses the arch-engine TypeScript provider; compiler packages are build or engine internals only.',
        how: 'Use the engine provider or arch-engine/querying.',
    }),
    forbidReach({
        id: 'source-does-not-import-agent-eval',
        from: allSource,
        minPopulation: 150,
        target: sources('tools/agent-eval'),
        isHit: intoPath('tools/agent-eval/'),
        why: 'The hand-run reader evaluation sends project-derived pictures to external models.',
        how: 'Keep tools/agent-eval/ standalone.',
    }),
    forbidReach({
        id: 'source-does-not-import-capture-kit',
        from: allSource,
        minPopulation: 150,
        target: sources('tools/capture-kit'),
        isHit: intoPath('tools/capture-kit/'),
        why: 'ArchLens analysis never executes the capture kit.',
        how: 'Keep tools/capture-kit/ standalone for target projects to copy and run.',
    }),
    // A type import deeper down cannot read a file, so only runtime imports are followed past the subject.
    forbidReach({
        id: 'facts-do-not-read-files',
        from: within(pure),
        minPopulation: 40,
        external: true,
        typeOnly: false,
        isHit: intoPackage(fileIO),
        why: 'Facts and pure analysis never read files or spawn processes, directly or through a module they load.',
        how: FIX_PURE,
    }),
    forbidReach({
        id: 'facts-do-not-read-files',
        selector: 'facts-do-not-read-files:review',
        from: 'src/review/{assemble,build,anchors}.ts',
        minPopulation: 3,
        external: true,
        typeOnly: false,
        isHit: intoPackage(fileIO),
        why: 'Review assembly receives host-read inputs; it never reads them.',
        how: FIX_PURE,
    }),
    {
        id: 'source-imports-resolve',
        why: WHY_RESOLVE,
        how: HOW_RESOLVE,
        scope: (query) => query.files(allSource),
        minPopulation: 150,
        check(subjects, view) {
            const rule = { id: 'source-imports-resolve', why: WHY_RESOLVE, how: HOW_RESOLVE };
            const reached = view.query().files(allSource).reachable({ external: true }).all();
            const missing = reached.limits.map((limit) =>
                report(rule, [limit.location?.file ?? limit.targetFile ?? 'src', `${limit.kind}: ${limit.detail}`]),
            );
            const hasUndeclared = reached.items.some(isUndeclaredPackage);
            const undeclared = hasUndeclared
                ? subjects.flatMap((subject) =>
                      view
                          .query()
                          .files(subject.location.file)
                          .imports({ external: true })
                          .all()
                          .items.filter(isUndeclaredPackage)
                          .map((item) => report(rule, [subject.location.file, item.name])),
                  )
                : [];
            return [...missing, ...undeclared];
        },
    },
    {
        id: 'no-runtime-import-cycles',
        why: CYCLE_WHY,
        how: CYCLE_HOW,
        scope: (query) => query.files(allSource),
        minPopulation: 150,
        check(subjects, view) {
            const rule = { id: 'no-runtime-import-cycles', why: CYCLE_WHY, how: CYCLE_HOW };
            // files() takes a glob: walk imports only from the one module the path selects.
            return subjects.flatMap((subject) => {
                const file = subject.location.file;
                const selected = view.query().files(file).all().items;
                if (selected.length !== 1 || selected[0].id !== subject.id) {
                    const detail = 'files() did not select exactly this module, so its cycles were not checked';
                    return [report(rule, [file, detail])];
                }
                const isSelf = (item) => item.kind === 'module' && item.location.file === file;
                const reached = view.query().files(file).reachable({ typeOnly: false, external: false });
                if (!reached.all().items.some(isSelf)) return [];
                const [witness] = chains(view, [file], isSelf, { typeOnly: false });
                return [report(rule, witness ?? [file, 'runtime imports reach this file again'])];
            });
        },
    },
    {
        id: 'folder-blueprint',
        why: BLUEPRINT_WHY,
        how: 'Put the file in a src/<area>/ folder, and keep tests and specs in tests/ or scripts/.',
        // Not repositoryFiles(): `rules diagnose` marks it incomplete when any provider is unavailable, whatever the glob.
        scope: (query) => query.files(allSource),
        locations: ['src/**'],
        minPopulation: 150,
        check(subjects) {
            const entered = new Set();
            const found = [];
            const blueprint = (file, detail, how) => {
                found.push(report({ id: 'folder-blueprint', why: BLUEPRINT_WHY, how }, [file, detail]));
            };
            for (const file of subjects.map((subject) => subject.location.file).filter(isSourceFile)) {
                const segments = file.split('/');
                const testOrSpec = TEST_OR_SPEC.test(segments.at(-1));
                if (testOrSpec) {
                    blueprint(file, 'test or spec module under src/', 'Move the module to tests/ or scripts/.');
                }
                if (segments.length === 2) {
                    blueprint(file, 'source file directly in src/', 'Move the file into a src/<area>/ folder.');
                }
                if (segments.length === 3 && !testOrSpec) entered.add(segments[1]);
            }
            for (const name of fs.readdirSync(path.join(root, 'src'), { recursive: true })) {
                if (!DECLARATION.test(name)) continue;
                blueprint(
                    `src/${name.split(path.sep).join('/')}`,
                    'declaration file under src/',
                    'Declare the types in a .ts module, where the import rules can read them.',
                );
            }
            for (const area of folders) {
                if (entered.has(area)) continue;
                blueprint(
                    `src/${area}/CLAUDE.md`,
                    `src/${area} has no entry source file`,
                    `Add an entry source file, such as index.ts, directly in src/${area}/.`,
                );
            }
            return found;
        },
    },
];

const gate = {
    rules,
    gating: rules.map((rule) => rule.selector ?? rule.id),
    failOn: { incomplete: true, emptyTarget: true, outsideScope: true },
};

function runArchitectureGate() {
    findings.length = 0;
    const capture = (file) =>
        (/^(src|tools)\//.test(file) && defaultCapture(file)) ||
        ['package.json', 'tsconfig.json', 'pnpm-workspace.yaml'].includes(file);
    const engine = openEngine(captureDirectory(root, 'arch-lens', { capture }), {
        cache: false,
        dependencyTypes: 'installed',
        providers: [
            typescript({
                tsconfig: 'tsconfig.json',
                mode: 'imports',
                globs: [allSource, sources('tools'), '{src,tools}/**/*.json'],
            }),
        ],
    });
    const census = runGate(engine, gate);
    const passed = census.failures.length === 0 && census.rules.every((row) => row.flag === 'ok');
    if (passed) console.log(`architecture: ${census.rules.length} rules pass`);
    else {
        // One line per violation: "<rule>: <file> -> ... -> <forbidden>". Tests assert on this line.
        for (const { ruleId, what, why, how } of findings) console.log(`${ruleId}: ${what}\n  ${why}\n  ${how}`);
        for (const row of census.rules) {
            if (row.flag !== 'ok') console.log(`FAIL ${row.id}: ${row.flag}`);
            for (const detail of row.notCollected) console.log(`  incomplete: ${detail}`);
        }
        // `rules diagnose --dir .` captures default globs across the repo because the CLI does not forward provider globs.
        console.log('Census: arch-engine rules diagnose --dir . --rules scripts/architecture-gate.cjs');
    }
    return { passed, census };
}

module.exports = { gate, runArchitectureGate };
if (require.main === module) process.exitCode = runArchitectureGate().passed ? 0 : 1;
