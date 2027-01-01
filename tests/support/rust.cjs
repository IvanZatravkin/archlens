'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const MAX_BUFFER = 64 * 1024 * 1024;

function resolveReplayBinary(env = process.env) {
    const explicit = env.ARCHLENS_REPLAY_BINARY;
    if (explicit !== undefined && explicit !== '') {
        if (!path.isAbsolute(explicit)) {
            throw new Error(`ARCHLENS_REPLAY_BINARY must be an absolute path (got ${JSON.stringify(explicit)}).`);
        }
        if (!fs.existsSync(explicit) || !fs.statSync(explicit).isFile()) {
            throw new Error(`archlens-replay binary not found at ${explicit}.`);
        }
        return explicit;
    }
    const name = process.platform === 'win32' ? 'archlens-replay.exe' : 'archlens-replay';
    const local = path.join(ROOT, 'dist', 'bin', name);
    if (!fs.existsSync(local) || !fs.statSync(local).isFile()) {
        throw new Error(
            `archlens-replay binary not found at ${local}. Set ARCHLENS_REPLAY_BINARY or run "node scripts/build-rust.cjs --replay".`,
        );
    }
    return local;
}

function withTempDir(prefix, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    try {
        return fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function runReplay(args, env = process.env) {
    const binary = resolveReplayBinary(env);
    const result = spawnSync(binary, args, {
        encoding: 'utf8',
        shell: false,
        maxBuffer: MAX_BUFFER,
        env,
    });
    if (result.error) {
        throw new Error(`archlens-replay failed to run (${binary}): ${result.error.message}`);
    }
    if (result.status !== 0) {
        const detail = (result.stderr || result.stdout || '').trim();
        throw new Error(`archlens-replay ${args[0]} exited with ${result.status ?? result.signal}: ${detail}`);
    }
    return result;
}

function smallCase(seam, args) {
    return withTempDir('archlens-rust-small-', (dir) => {
        const caseFile = path.join(dir, 'case.json');
        const outFile = path.join(dir, 'out.json');
        fs.writeFileSync(caseFile, JSON.stringify({ seam, args }));
        runReplay(['small-cases', '--case', caseFile, '--out', outFile]);
        const answer = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        if (answer.error !== undefined) throw new Error(answer.error);
        return answer.result;
    });
}

function reportCase(payload, blobs = {}) {
    return withTempDir('archlens-rust-report-', (dir) => {
        const blobsDir = path.join(dir, 'blobs');
        fs.mkdirSync(blobsDir);
        for (const [name, value] of Object.entries(blobs)) {
            fs.writeFileSync(path.join(blobsDir, name), typeof value === 'string' ? value : JSON.stringify(value));
        }
        const caseFile = path.join(dir, 'case.json');
        const outFile = path.join(dir, 'out.json');
        fs.writeFileSync(caseFile, JSON.stringify(payload));
        runReplay(['report-cases', '--case', caseFile, '--blobs', blobsDir, '--out', outFile]);
        const answer = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        if (answer.error && typeof answer.error === 'object' && typeof answer.error.message === 'string') {
            throw new Error(answer.error.message);
        }
        return answer;
    });
}

function reviewCalls(calls) {
    return withTempDir('archlens-rust-review-', (dir) => {
        const callsFile = path.join(dir, 'calls.jsonl');
        const outFile = path.join(dir, 'answers.jsonl');
        const lines = calls.map((call, index) => JSON.stringify({ id: call.id ?? String(index), ...call }));
        fs.writeFileSync(callsFile, lines.join('\n') + '\n');
        runReplay(['review', 'calls', callsFile, outFile]);
        return fs
            .readFileSync(outFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line));
    });
}

function reviewCall(fn, args) {
    const [answer] = reviewCalls([{ fn, args }]);
    if (!answer) throw new Error(`No answer returned for ${fn}`);
    if (answer.missing !== undefined) throw new Error(`Unsupported Rust bridge call ${fn}: ${answer.missing}`);
    if (answer.error !== undefined) throw new Error(answer.error);
    return answer.ok;
}

function pictureCases(cases, blobs = {}) {
    return withTempDir('archlens-rust-picture-', (dir) => {
        const blobsDir = path.join(dir, 'blobs');
        fs.mkdirSync(blobsDir);
        for (const [name, value] of Object.entries(blobs)) {
            fs.writeFileSync(path.join(blobsDir, name), typeof value === 'string' ? value : JSON.stringify(value));
        }
        const casesFile = path.join(dir, 'cases.jsonl');
        const outFile = path.join(dir, 'out.jsonl');
        const memFile = path.join(dir, 'memory.txt');
        const lines = cases.map((item, index) => JSON.stringify({ id: item.id ?? String(index), ...item }));
        fs.writeFileSync(casesFile, lines.join('\n') + '\n');
        runReplay(['picture-cases', '--cases', casesFile, '--blobs', blobsDir, '--out', outFile, '--memory', memFile]);
        return fs
            .readFileSync(outFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line));
    });
}

function pictureCall(seam, args, { blobs = {}, warm = [] } = {}) {
    const [answer] = pictureCases([{ seam, args, warm }], blobs);
    if (!answer) throw new Error(`No answer returned for ${seam}`);
    if (answer.unsupported) {
        throw new Error(
            `Rust replay binary does not include feature for ${seam}; rebuild archlens-replay with the matching cargo feature.`,
        );
    }
    if (answer.harness !== undefined) throw new Error(`Bridge error for ${seam}: ${answer.harness}`);
    if (answer.err !== undefined) throw new Error(answer.err);
    return answer.ok;
}

// small-cases (P1)
const buildViews = (base, head, config = undefined, renames = undefined) =>
    smallCase('buildViews', [base, head, config ?? null, renames ?? null]);
const analyze = (snapshot, config = undefined) => smallCase('analyze', [snapshot, config ?? null]);
const compare = (baseAnalysis, headAnalysis, baseSnapshot, headSnapshot, config = undefined, renames = undefined) =>
    smallCase('compare', [baseAnalysis, headAnalysis, baseSnapshot, headSnapshot, config ?? null, renames ?? null]);

// report-cases (2a)
const resolveReport = (yaml, data, options = {}) =>
    reportCase({ seam: 'resolve', yaml, data: 'review.json', options }, { 'review.json': data });
const renderReportPages = (model) => {
    const res = reportCase({ seam: 'render', model });
    return { page: res.page, diffs: res.diffs };
};
const renderReportText = (model) => reportCase({ seam: 'render', model }).txt;
const renderFactsText = (data, project = undefined) =>
    reportCase({ seam: 'facts', data: 'review.json', project: project ?? null }, { 'review.json': data }).text;

// review calls (2b)
const writeReviewReport = (outDir, data) => reviewCall('review/stored.writeReviewReport', [data, outDir]);
function defaultProcessAssets(overrides = {}) {
    return {
        viewer: path.join(ROOT, 'dist', 'review-viewer'),
        elk: path.join(ROOT, 'node_modules', 'elkjs', 'lib', 'elk.bundled.js'),
        uncompressed: process.env.ARCHLENS_UNCOMPRESSED === '1',
        ...overrides,
    };
}

const writeReviewHtml = (outDir, written, data, options = {}, processAssets = {}) =>
    reviewCall('review/stored.writeReviewHtml', [
        outDir,
        { data, ...written },
        options,
        defaultProcessAssets(processAssets),
    ]);
const partitionReview = (data) => reviewCall('review/tree.partitionReview', [data]);
const safeJson = (value) => reviewCall('core/html-export.safeJson', [value]);
const renderReportHtml = (kind, data, options = {}, processAssets = {}) =>
    reviewCall('core/html-export.renderReportHtml', [kind, data, options, defaultProcessAssets(processAssets)]);
const globSet = (patterns) => (filePath) => reviewCall('core/util.globSet', [patterns, filePath]);
const readHistory = (repo, baseRef, headRef, config = null, options = {}) =>
    reviewCall('connectors/git-history.readHistory', [repo, baseRef, headRef, config, options]);
const readGitHistoryConnector = (repo, baseRef, headRef, config = null, options = {}, context = null) =>
    reviewCall('connectors/git-history.readGitHistoryConnector', [repo, baseRef, headRef, config, options, context]);
const bindCall = (fn, call, overrides = {}) => reviewCall('decision/evaluate.bindCall', [fn, call, overrides]);
const evaluate = (expression, inputs) => reviewCall('decision/evaluate.evaluate', [expression, inputs]);
const truth = (value) => reviewCall('decision/evaluate.truth', [value]);
const routeNodeIds = (data) => reviewCall('review/change-view.routeNodeIds', [data]);
const configurationPath = (text) => reviewCall('review/metadata.configurationPath', [text]);
const preferredSite = (edge) => reviewCall('review/queries.preferredSite', [edge]);
const foldedFiles = (data) => reviewCall('review/small-edit.foldedFiles', [data]);
const parseAuthoredFlows = (text, file = undefined) =>
    reviewCall('connectors/flows.parseAuthoredFlows', [text, file ?? null]);
const readLocalFlowsFile = (filePath) => reviewCall('connectors/host.readLocalFlowsFile', [filePath]);
const readLocalLinksConnectors = (paths, context = null) =>
    reviewCall('connectors/host.readLocalLinksConnectors', [paths, context]);
const parseNameStatus = (text) => reviewCall('connectors/git-history.parseNameStatus', [text]);
const parseNumstat = (text) => reviewCall('connectors/git-history.parseNumstat', [text]);
const readMermaid = (markdown) => reviewCall('diagram/mermaid.readMermaid', [markdown]);
const resolveDiagrams = (analysis, snapshot, execution = null, config = {}, local = null) =>
    reviewCall('diagram/resolve.resolveDiagrams', [analysis, snapshot, execution, config, local]);

// picture-cases (2c) — requires archlens-replay built with the matching feature flags.
const buildSummariesFacts = (input) => pictureCall('summaries/facts.buildSummariesFacts', [input]);
const encodeSummaries = (facts, options) => pictureCall('summaries/encode.encodeSummaries', [facts, options]);
const compactText = {
    overview: (diagrams, diagram) => pictureCall('diagram/encode.compactText.overview', [diagrams, diagram]),
    box: (diagrams, diagram, box) => pictureCall('diagram/encode.compactText.box', [diagrams, diagram, box]),
};

module.exports = {
    resolveReplayBinary,
    smallCase,
    reportCase,
    reviewCalls,
    reviewCall,
    pictureCases,
    pictureCall,
    buildViews,
    analyze,
    compare,
    resolveReport,
    renderReportPages,
    renderReportText,
    renderFactsText,
    writeReviewReport,
    writeReviewHtml,
    partitionReview,
    safeJson,
    renderReportHtml,
    globSet,
    readHistory,
    readGitHistoryConnector,
    bindCall,
    evaluate,
    truth,
    routeNodeIds,
    configurationPath,
    preferredSite,
    foldedFiles,
    parseAuthoredFlows,
    readLocalFlowsFile,
    readLocalLinksConnectors,
    parseNameStatus,
    parseNumstat,
    readMermaid,
    resolveDiagrams,
    buildSummariesFacts,
    encodeSummaries,
    compactText,
};
