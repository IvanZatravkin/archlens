const test = require('node:test'),
    assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { WorkspaceIndex } = require('../dist/workspace/index');
const { structureDelta } = require('../dist/workspace/guide');
const { reviewImagePlan } = require('../dist/workspace/review-images');
const build = (before, after, renames) =>
    new WorkspaceIndex(buildViews(snapshotFromText(before, 'base'), snapshotFromText(after, 'head'), {}, renames));

test('quotient churn counts equal-total replacement and revision-specific source tags', () => {
    const index = build(
        {
            'src/core.ts': 'export function old(){return 1} export function next(){return 2}',
            'src/caller.test.ts': 'import {old} from "./core"; old();',
        },
        {
            'src/core.ts': 'export function old(){return 1} export function next(){return 2}',
            'src/caller.test.ts': 'import {next} from "./core"; next();',
        },
    );
    const calls = [...index.edges.values()].filter((e) => e.kind === 'call');
    const old = calls.filter((e) => e.before).map((e) => e.id),
        next = calls.filter((e) => e.after).map((e) => e.id);
    const delta = structureDelta(index, old, next);
    assert.equal(delta.presence, 'retained');
    assert.deepEqual([delta.added, delta.removed, delta.retained, delta.changed], [1, 1, 0, true]);
    assert.deepEqual([delta.before.testTagged, delta.after.testTagged, delta.after.untagged], [1, 1, 0]);
    const imports = [...index.edges.values()].filter((e) => e.kind === 'import');
    const moved = structureDelta(
        index,
        [],
        imports.map((e) => e.id),
    );
    assert.equal(moved.presence, 'added');
    assert.equal(moved.before.relations, 0);
    assert.equal(moved.after.relations, 1);
});

test('drill recipe preserves small consequences, area coverage, consumers and complete omission accounting', () => {
    const base = {
        'src/contract/api.ts': 'export class Api { run(){return 1} } export const value=1;',
        'src/consumer/use.ts': 'import {Api,value} from "../contract/api"; export const result=new Api().run()+value;',
        'src/another/use.ts': 'import {value} from "../contract/api"; export const other=value;',
        'src/old/thing.ts': 'export function thing(){return 1}',
        'src/cycle/a.ts': 'import "./b"; export const a=1;',
        'src/cycle/b.ts': 'export const b=1;',
        'src/stable/a.ts': 'import "./b"; export const a=1;',
        'src/stable/b.ts': 'import "./a"; export const b=1;',
    };
    const after = {
        ...base,
        'src/contract/api.ts': 'export class Api { run(){return "ok"} } export const value="changed";',
        'src/new/thing.ts': 'export function thing(){return 1}',
        'src/cycle/b.ts': 'import "./a"; export const b=1;',
        'src/bulk/many.test.ts': Array.from({ length: 80 }, (_, i) => `const local${i}=${i};`).join('\n'),
    };
    delete after['src/old/thing.ts'];
    const index = build(base, after),
        plan = reviewImagePlan(index, 4);
    assert.deepEqual(plan, reviewImagePlan(index, 4));
    assert(plan.selected.some((f) => f.path === 'src/cycle/a.ts'));
    assert(plan.selected.some((f) => f.path === 'src/contract/api.ts'));
    assert(!plan.selected.some((f) => f.path === 'src/bulk/many.test.ts'));
    assert.equal(new Set(plan.selected.map((f) => f.area)).size, 4);
    const byName = (name) => index.data.review.nodes.find((n) => n.qualifiedName === name);
    assert.equal(plan.contracts[0].id, byName('value').id);
    for (const name of ['Api', 'value']) {
        const contract = plan.contracts.find((c) => c.id === byName(name).id);
        assert(contract.edgeIds.some((id) => index.file(index.edges.get(id).source) === 'src/consumer/use.ts'));
    }
    const candidate = plan.candidates.find((c) => c.name === 'function thing');
    assert.deepEqual(
        candidate.removed.map((id) => index.file(id)),
        ['src/old/thing.ts'],
    );
    assert.deepEqual(
        candidate.added.map((id) => index.file(id)),
        ['src/new/thing.ts'],
    );
    assert.equal(plan.sccs.before.length, 1);
    assert.equal(plan.sccs.after.length, 2);
    assert.equal(plan.sccs.added.length, 1);
    const all = [...plan.selected, ...plan.omitted];
    assert.equal(new Set(all.map((f) => f.id)).size, all.length);
    assert(plan.omitted.some((f) => f.path === 'src/bulk/many.test.ts'));
    assert.equal(
        plan.areas.reduce((n, a) => n + a.drilled.length + a.omitted.length, 0),
        all.length,
    );
    assert.equal(reviewImagePlan(index, 0).selected.length, 0);
    assert.throws(() => reviewImagePlan(index, -1), /budget/);
});

test('coverage selection retains consumed removals amid new SCC owners and new external imports', () => {
    const before = {
        'package.json': '{"dependencies":{"fresh-library":"1.0.0"}}',
        'src/legacy/api.ts': 'export function retired(){return 1}',
        'src/client/use.ts': 'import {retired} from "../legacy/api"; export const result=retired();',
    };
    const after = { 'package.json': before['package.json'], 'src/client/use.ts': 'export const result=0;' };
    for (let i = 0; i < 6; i++) {
        after[`src/area${i}/a.ts`] = 'import "./b"; export const a=1;';
        after[`src/area${i}/b.ts`] = 'import "./a"; export const b=1;';
    }
    after['src/new/owner.ts'] = 'import "fresh-library"; export const added=1;';
    const index = build(before, after),
        plan = reviewImagePlan(index, 4);
    const removed = plan.selected.find((f) => f.path === 'src/legacy/api.ts');
    assert(removed, 'consumed removals must survive competing new SCC owners');
    assert.deepEqual(removed.signals, ['removal', 'prior-consumers', 'contract']);
    const contract = plan.contracts.find((c) => c.id === 'src/legacy/api.ts#function:retired');
    assert(
        contract.edgeIds.some(
            (id) => index.edges.get(id).before && index.file(index.edges.get(id).source) === 'src/client/use.ts',
        ),
    );
    assert(
        plan.selected.some(
            (f) => f.path === 'src/new/owner.ts' && f.signals.includes('external') && f.signals.includes('new-owner'),
        ),
    );
    const available = new Set([...plan.selected, ...plan.omitted].flatMap((f) => f.signals));
    assert.deepEqual(new Set(plan.selected.flatMap((f) => f.signals)), available);
});

test('drill owner retains the physical base path after canonical file rename', () => {
    const index = build(
        { 'src/old.ts': 'export function run(){return 1}' },
        { 'src/new.ts': 'export function run(){return 2}' },
        { 'src/new.ts': 'src/old.ts' },
    );
    const owner = reviewImagePlan(index).selected[0];
    assert.equal(owner.path, 'src/new.ts');
    assert.equal(owner.beforePath, 'src/old.ts');
    assert.equal(owner.id, 'src/old.ts#file');
});
