const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { analyzeReviewSide } = require('../dist/core/analyze');
const { readLocalFlowsFile } = require('../dist/connectors/host');
const { parseAuthoredFlows } = require('../dist/connectors/flows');
const { buildViews } = require('../dist/review/build');
const { projectChangeFlows } = require('../dist/review/change-flows');
const { routeNodeIds } = require('../dist/review/change-view');
const { renderReviewViews } = require('../dist/review/report');
const { readReviewReport, writeReviewReport } = require('../dist/review/stored');
const { serveReview } = require('../dist/server/review');
const { changeFixture, syntheticFlowsFixture } = require('../tests/fixtures/change-view.cjs');

function configuredExecutionForCapture(data) {
    const entries = [
        { file: 'src/engine/index.ts', symbol: 'Engine.create', kind: 'browser-main' },
        { file: 'src/workerCore/BattleWorker.ts', symbol: 'BattleWorker.constructor', kind: 'browser-main' },
    ];
    const callbacks = [
        { module: 'mobx', export: 'autorun', argument: 0, trigger: 'autorun' },
        { module: 'mobx', export: 'untracked', argument: 0, trigger: 'untracked' },
    ];
    const hasTsConfig = Object.hasOwn(data.review.sources.head, 'tsconfig.json');
    const analyzeCfg = hasTsConfig ? { project: 'tsconfig.json' } : {};
    const headSnap = {
        label: 'head',
        revision: data.review.head.revision,
        files: data.review.sources.head,
        inventory: Object.keys(data.review.sources.head),
        scope: 'repository',
    };
    const exHead = analyzeReviewSide(headSnap, { ...analyzeCfg, execution: { entries, callbacks } }).execution;
    return {
        schemaVersion: 1,
        base: data.execution?.base ?? exHead,
        head: exHead,
    };
}

function buildData(opts) {
    const withEntries = Boolean(opts['with-execution-entries']);
    let data;
    let flowsDoc;

    if (opts['synthetic-flows']) {
        const fx = syntheticFlowsFixture({
            withExecutionEntries: withEntries,
            includeUnresolved: Boolean(opts['inject-unresolved']),
        });
        flowsDoc = parseAuthoredFlows(fx.flowsYaml, 'synthetic.flows.yaml');
        if (opts['stale-flows']) flowsDoc = { ...flowsDoc, fingerprint: 'stale-mismatch-fp' };
        data = buildViews(fx.baseSnap, fx.headSnap, fx.config, {}, [], flowsDoc);
    } else if (opts.capture) {
        data = readReviewReport(opts.capture).data;
        if (opts.omit) {
            if (!Object.hasOwn(data.review.sources.head, opts.omit))
                throw new Error(`Captured config missing: ${opts.omit}`);
            delete data.review.sources.head[opts.omit];
        }
        if (withEntries) {
            data.execution = configuredExecutionForCapture(data);
        }
        if (opts.flows) {
            const loaded = readLocalFlowsFile(opts.flows);
            if (!loaded.ok) throw new Error(loaded.error);
            flowsDoc = loaded.flows;
            if (opts['inject-unresolved'] && flowsDoc.flows.length) {
                const first = flowsDoc.flows[0];
                flowsDoc = {
                    ...flowsDoc,
                    flows: [
                        {
                            ...first,
                            after: {
                                ...first.after,
                                witnessLinks: [
                                    ...(first.after.witnessLinks ?? []),
                                    'src/engine/index.ts:9999',
                                    'UnresolvedMissingSymbol',
                                ],
                            },
                        },
                        ...flowsDoc.flows.slice(1),
                    ],
                };
            }
            if (opts['stale-flows']) flowsDoc = { ...flowsDoc, fingerprint: 'stale-mismatch-fp' };
            data.changeFlows = projectChangeFlows(data, flowsDoc, routeNodeIds(data));
        } else if (!opts['drop-change-flows'] && !data.changeFlows) {
            data.changeFlows = projectChangeFlows(data, undefined, routeNodeIds(data));
        }
    } else {
        data = changeFixture();
    }

    if (opts['drop-change-flows']) {
        delete data.changeFlows;
    }
    return data;
}

// The page identity is the stored report's digest, so store the fixture once to learn it.
function stored(data) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-change-view-'));
    try {
        return writeReviewReport(dir, data, { stringLimit: 0 });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            out: { type: 'string' },
            capture: { type: 'string' },
            omit: { type: 'string' },
            flows: { type: 'string' },
            'synthetic-flows': { type: 'boolean' },
            'with-execution-entries': { type: 'boolean' },
            'inject-unresolved': { type: 'boolean' },
            'stale-flows': { type: 'boolean' },
            'drop-change-flows': { type: 'boolean' },
            'corpus-out': { type: 'string' },
            serve: { type: 'boolean' },
        },
    });
    const opts = {
        ...values,
        out: values.out ?? positionals[0] ?? 'out/change-view/review.html',
        capture: values.capture ?? positionals[1],
        omit: values.omit ?? positionals[2],
    };
    const data = buildData(opts);
    if (opts['corpus-out']) {
        fs.mkdirSync(path.dirname(opts['corpus-out']), { recursive: true });
        fs.writeFileSync(opts['corpus-out'], JSON.stringify(data));
    }
    if (opts.serve) {
        const { server, url } = await serveReview(stored(data), 0);
        process.stdout.write(`SERVER_URL=${url}\n`);
        process.stdin.resume();
        const close = () => server.close(() => process.exit(0));
        process.stdin.on('end', close);
        process.on('SIGINT', close);
        process.on('SIGTERM', close);
        return;
    }
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, renderReviewViews(data, { modelDigest: stored(data).digest }));
}

main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
});
