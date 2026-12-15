const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { WorkspaceIndex, initialWorkspaceState } = require('../dist/workspace/index');
const { citationMembership, readCitation } = require('../dist/review-viewer/citation');
const { projectWorkspace } = require('../dist/workspace/projection');
const { readReviewReport, writeReviewReport } = require('../dist/review/stored');
const files = {
    'src/lib/api.ts': 'export function api(n:number){return n;}',
    'src/ui/main.ts': 'import {api} from "../lib/api"; export function main(){return api(1)+api(2);}',
    'tests/api.test.ts': 'import {api} from "../src/lib/api"; export const result=api(3);',
};
const data = buildViews(snapshotFromText(files, 'Before'), snapshotFromText(files, 'After'));
const index = new WorkspaceIndex(data);
function citation() {
    const h = initialWorkspaceState(index);
    const e = data.review.edges.find((e) => e.kind === 'call');
    h.selected = { kind: 'bundle', source: e.source, target: e.target, edgeIds: [e.id] };
    return {
        schemaVersion: 1,
        identity: { model: 'model', renderer: 'renderer' },
        state: {
            view: 'composition',
            fileCategory: 'all',
            fileQuery: '',
            filePage: 0,
            onlyChanged: true,
            usageMode: 'calls',
            usageScope: 'all',
            usageQuery: '',
            usagePage: 0,
            showEveryUsage: false,
            functionQuery: '',
            functionsAll: false,
            composeAll: false,
            modulePage: 0,
            filePinned: false,
            project: { query: '', kind: 'all', all: false, list: false, limit: 6 },
            hierarchyState: h,
        },
        inspection: { kind: 'edge', id: e.id, revision: 'base', site: 1 },
        membership: citationMembership(index, h),
        inspectionScroll: 87,
    };
}
test('exact exporter identity binds the stored report digest and all renderer assets rather than source/version labels', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-identity-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const other = structuredClone(data);
    other.review.nodes[0].signature += 'changed model';
    writeReviewReport(path.join(root, 'a'), data);
    writeReviewReport(path.join(root, 'b'), other);
    const a = fs.readFileSync(path.join(root, 'a', 'review.html'), 'utf8');
    const identity = (html) => JSON.parse(html.match(/id="report-identity">(.*?)<\/script>/s)[1]);
    const first = identity(a),
        second = identity(fs.readFileSync(path.join(root, 'b', 'review.html'), 'utf8'));
    assert.equal(other.review.fingerprint, data.review.fingerprint);
    assert.equal(other.review.toolVersion, data.review.toolVersion);
    assert.notEqual(first.model, second.model);
    assert.equal(first.renderer, second.renderer);
    const digest = (v) => createHash('sha256').update(v).digest('hex');
    const assets = ['bundle.js', 'style.css', 'shell.html'].map((f) =>
        fs.readFileSync(path.join(__dirname, '../dist/review-viewer', f), 'utf8'),
    );
    const { safeJson } = require('../dist/core/html-export');
    assert.equal(first.model, readReviewReport(path.join(root, 'a')).digest);
    assert.equal(
        first.renderer,
        digest(
            safeJson([
                ...assets,
                fs.readFileSync(require.resolve('elkjs/lib/elk.bundled.js'), 'utf8'),
                a.match(/Content-Security-Policy" content="([^"]*)"/)[1],
                a.match(/<title>(.*?)<\/title>/)[1],
            ]),
        ),
    );
});
test('citation round-trip retains canonical selection and occurrence; mismatches and stale references fail atomically', () => {
    const saved = citation();
    assert.deepEqual(readCitation(JSON.parse(JSON.stringify(saved)), saved.identity, data), saved);
    const served = { ...data, workspace: { ...data.workspace, lazy: true } };
    assert.deepEqual(readCitation(JSON.parse(JSON.stringify(saved)), saved.identity, served), saved);
    for (const [change, error] of [
        [(v) => (v.identity.model = 'other'), /complete report\/model/],
        [(v) => (v.identity.renderer = 'other'), /renderer identity/],
        [(v) => v.state.hierarchyState.expanded.push('missing'), /Missing canonical entity/],
        [(v) => v.state.hierarchyState.selected.edgeIds.push('missing'), /Missing canonical relationship/],
        [(v) => (v.membership.edges = []), /membership differs/],
        [(v) => (v.inspection.site = 30), /occurrence is unavailable/],
        [(v) => (v.inspection.id = 'missing'), /Missing inspected relationship/],
        [(v) => (v.state.hierarchyState.filter.tests = 'yes'), /citation format/],
        [(v) => (v.state.hierarchyState.view = 'invented'), /citation format/],
    ]) {
        const bad = structuredClone(saved);
        change(bad);
        const original = structuredClone(bad);
        assert.throws(() => readCitation(bad, saved.identity, data), error);
        assert.deepEqual(bad, original);
    }
    const grouped = citation();
    const state = grouped.state.hierarchyState;
    state.limits['@ws/directory/src'] = 1;
    const remainder = projectWorkspace(index, state).nodes.find((n) => n.kind === 'remainder');
    assert.ok(remainder);
    state.selected = { kind: 'node', id: remainder.id };
    grouped.membership = citationMembership(index, state);
    assert.deepEqual(readCitation(grouped, grouped.identity, data).membership, grouped.membership);
    state.limits['@ws/directory/src'] = 2;
    assert.throws(() => readCitation(grouped, grouped.identity, data), /Missing selected group|membership differs/);
});
test('observed test contributions partition relationships by each side source tag, including unknown', () => {
    const edges = data.review.edges.filter((e) => e.kind === 'call');
    const m = index.metrics(edges);
    assert.equal(m.before.testTagged, 1);
    assert.equal(m.before.untagged, 1);
    assert.equal(m.before.tagUnknown, 0);
    const changed = structuredClone(data);
    const testCaller = changed.review.nodes.find(
        (n) => n.id === edges.find((e) => e.source.startsWith('tests/')).source,
    );
    delete testCaller.after.test;
    const after = new WorkspaceIndex(changed).metrics(edges).after;
    assert.equal(after.testTagged, 0);
    assert.equal(after.untagged, 1);
    assert.equal(after.tagUnknown, 1);
    assert.equal(after.testTagged + after.untagged + after.tagUnknown, after.relations);
});
test('citation source targets use the consumer keyspace while folders and hierarchy keep their own scopes', () => {
    const saved = citation(),
        source = data.review.nodes.find((n) => n.name === 'api');
    for (const target of [
        { kind: 'file', path: 'src/ui/main.ts' },
        { kind: 'folder', path: 'src/ui' },
        { kind: 'symbol', id: source.id },
        { kind: 'uses', id: source.id },
    ])
        assert.deepEqual(readCitation({ ...saved, inspection: target }, saved.identity, data).inspection, target);
    for (const change of [
        (v) => (v.inspection = { kind: 'file', path: 'src/ui' }),
        (v) => (v.state.selectedFile = 'src/ui'),
        (v) => (v.state.selectedFunction = '@ws/root'),
        (v) => (v.state.selectedFunction = ''),
        ...['symbol', 'uses', 'execution'].map((kind) => (v) => (v.inspection = { kind, id: '@ws/root' })),
        (v) =>
            (v.inspection = { kind: 'decision-evidence', id: '@ws/root', label: 'Declaration', fullDeclaration: true }),
        (v) =>
            (v.inspection = {
                kind: 'decision-evidence',
                id: source.id,
                label: 'Source',
                before: { file: 'src/ui', line: 1, endLine: 1, column: 1 },
            }),
    ]) {
        const bad = structuredClone(saved);
        change(bad);
        const original = structuredClone(bad);
        assert.throws(
            () => readCitation(bad, saved.identity, data),
            /unavailable|Missing source entity|Missing inspected source entity/,
        );
        assert.deepEqual(bad, original);
    }
    const consumer = {
        kind: 'uses',
        id: index.edges.get(saved.inspection.id).target,
        positions: {
            [saved.inspection.id]: { revision: 'base', site: 1 },
        },
    };
    assert.deepEqual(readCitation({ ...saved, inspection: consumer }, saved.identity, data).inspection, consumer);
    for (const positions of [
        { [saved.inspection.id]: { revision: 'base', site: 100 } },
        { [data.review.edges.find((e) => e.target !== consumer.id).id]: { revision: 'base', site: 0 } },
        { missing: { revision: 'base', site: 0 } },
    ])
        assert.throws(
            () => readCitation({ ...saved, inspection: { ...consumer, positions } }, saved.identity, data),
            /occurrence is unavailable|Missing consumer-card relationship/,
        );
});
test('producer records actual passed boundary rules even when no findings result; empty is explicit', () => {
    const config = { rules: [{ name: 'unused rule', from: 'other/**', to: 'nowhere/**' }] };
    const withRules = buildViews(snapshotFromText(files, 'Before'), snapshotFromText(files, 'After'), config);
    assert.deepEqual(withRules.review.policy, config);
    assert.equal(withRules.review.findings.filter((f) => f.kind === 'boundary').length, 0);
    config.rules[0].name = 'later mutation';
    assert.equal(withRules.review.policy.rules[0].name, 'unused rule');
    assert.deepEqual(data.review.policy, { rules: [] });
});
