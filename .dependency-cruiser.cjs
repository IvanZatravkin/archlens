module.exports = {
    forbidden: [
        {
            name: 'analysis-does-not-import-viewers',
            severity: 'error',
            comment:
                'Analysis modules must stay independent of browser UI and emit only serializable report data. Move shared types or pure queries into the owning analysis layer (such as src/core/model.ts, src/review/model.ts, or src/workspace/model.ts) for viewers to import, or embed compiled viewer bundles via src/core/html-export.ts.',
            from: {
                path: '^src/(core|atlas|connectors|decision|diagram|execution|pictures|report|review|runtime|rust|summaries|workspace)/',
            },
            to: { path: '^src/([^/]+-viewer|viewer)/' },
        },
        {
            name: 'analysis-does-not-import-entrypoints',
            severity: 'error',
            comment:
                'Analysis stages must stay independent of CLI flag parsing and HTTP server orchestration so they remain pure-ish and reusable. Move shared types, options, or data queries into an analysis module (such as src/core/config.ts, src/review/model.ts, or src/review/queries.ts) and have entrypoints in src/cli/ or src/server/review.ts call into analysis instead.',
            from: {
                path: '^src/(core|atlas|connectors|decision|diagram|execution|pictures|report|review|runtime|rust|summaries|workspace)/',
            },
            to: { path: '^src/(cli|server)/' },
        },
        {
            name: 'browser-does-not-import-node',
            severity: 'error',
            comment:
                'Browser viewers run in a self-contained offline bundle without Node built-ins or direct filesystem and Git access. Perform Node I/O in host modules (such as src/core/snapshots.ts, src/review/snapshot.ts, or src/core/html-export.ts) and pass serializable data through report models (src/core/model.ts, src/atlas/model.ts, src/review/model.ts), or serve read-only slices via src/server/review.ts and src/review-viewer/lazy.ts.',
            from: { path: '^src/([^/]+-viewer|viewer)/' },
            to: { dependencyTypes: ['core'] },
        },
        {
            name: 'source-does-not-import-native-typescript',
            severity: 'error',
            comment:
                'Runtime source must use the shared engine TypeScript provider rather than importing compiler packages directly. Keep TypeScript as a development dependency only for build and scanner tooling.',
            from: { path: '^src/' },
            to: { path: '(^|/)node_modules/(?:typescript7?|ts-morph)(/|$)' },
        },
        {
            name: 'source-imports-resolve',
            severity: 'error',
            comment:
                'Every value, type-only, and triple-slash import in src/ must resolve statically so dependency-boundary checks and self-contained builds retain complete coverage. Point local imports at an existing relative path in src/ (such as ../core/model or ../review/model; tsconfig path aliases are not used), or for Node-only modules import an exported subpath of a dependency declared in package.json (viewers under src/*-viewer/ and src/viewer/ allow only relative src/ imports).',
            from: { path: '^src/' },
            to: { couldNotResolve: true },
        },
        {
            name: 'source-does-not-import-agent-eval',
            severity: 'error',
            comment:
                'Product and CLI modules under src/ must never import the hand-run reader evaluation harness in tools/agent-eval/, which sends pictures and cards derived from a project to external models. Keep tools/agent-eval/ standalone and run it only by hand from the command line.',
            from: { path: '^src/' },
            to: { path: '(^|/)tools/agent-eval(/|$)' },
        },
        {
            name: 'source-does-not-import-capture-kit',
            severity: 'error',
            comment:
                'ArchLens analysis never executes the capture kit in tools/capture-kit/. Keep tools/capture-kit/ standalone for target projects to copy and run themselves.',
            from: { path: '^src/' },
            to: { path: '(^|/)tools/capture-kit(/|$)' },
        },
        {
            name: 'facts-do-not-read-files',
            severity: 'error',
            comment:
                'Facts and pure analysis modules must never read files or spawn processes directly; perform file reads in src/connectors/host.ts or CLI entrypoints and pass parsed data into analysis.',
            from: {
                path: '^src/(?:(?:pictures|runtime|rust|testing|decision|diagram|summaries|report)/|review/(?:assemble|build|anchors)\\.ts$)',
            },
            to: { dependencyTypes: ['core'], path: '^(?:node:)?(?:fs|child_process)(?:/|$)' },
        },
    ],
    options: {
        doNotFollow: { path: 'node_modules' },
        tsPreCompilationDeps: true,
        parser: 'swc',
        enhancedResolveOptions: {
            extensions: ['.ts', '.tsx', '.js', '.cjs', '.mjs', '.d.ts', '.json'],
            exportsFields: ['exports'],
            conditionNames: ['types', 'import', 'require', 'node', 'default'],
        },
    },
};
