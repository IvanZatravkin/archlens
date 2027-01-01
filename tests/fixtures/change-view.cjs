const { buildViews, snapshotFromText } = require('../../dist/review/build');

function changeFixture(competingRoot = false) {
    const before = {
        'src/app/entry.ts': `import { middle } from '../app/middle';
export function start() { return middle(); }`,
        'src/app/middle.ts': `import { oldTask } from '../old/task';
export function middle() { return oldTask(1); }`,
        'src/old/task.ts': 'export function oldTask(value = 1) { return value; }',
        'src/stable/link.ts': 'export function existing() { return 1; }',
        'src/stable/ref.ts': 'import { existing } from "./link"; export const ref = existing;',
        'src/retain/from.ts':
            'import { existing } from "../stable/link"; export function keep() { return existing(); }',
        'package.json': '{\n  "name": "fixture",\n  "version": "1.0.0"\n}',
        'build.config.ts': 'export default { production: true };',
    };
    const headFiles = {
        ...before,
        'src/app/entry.ts': '// Head entry\n' + before['src/app/entry.ts'],
        'src/app/middle.ts': `import { newTask } from '../new/task';
import { existing } from '../stable/link';
export function middle() {
    postMessage('worker');
    import(String('plugin'));
    return newTask(2) + (typeof existing === 'function' ? 1 : 0);
}
export const ref = newTask;`,
        'src/new/task.ts': 'export function newTask(value = 2) { if (value < 0) throw Error("range"); return value; }',
        'src/retain/from.ts':
            'import { existing } from "../stable/link"; export function keep() { return existing() + existing(); }',
        'package.json': '{\n  "name": "fixture",\n  "version": "2.0.0"\n}',
    };
    if (competingRoot)
        Object.assign(headFiles, {
            'src/app/z-new.ts': `import './middle'; import './first'; import './second'; import './third';`,
            'src/app/first.ts': 'export const first = 1;',
            'src/app/second.ts': 'export const second = 2;',
            'src/app/third.ts': 'export const third = 3;',
        });
    delete headFiles['src/old/task.ts'];
    delete headFiles['build.config.ts'];
    const head = snapshotFromText(headFiles, 'After');
    head.entries.push({ path: 'build.config.ts', availability: 'oversize', oid: 'oversize-object' });
    head.inventory = head.entries.map(({ path }) => path).sort();
    return buildViews(snapshotFromText(before, 'Before'), head);
}

function syntheticFlowBeforeFiles() {
    return {
        'src/app/entry.ts': `import { runTask } from './runner';
export function start(flag: boolean) {
    return runTask(1, { mode: flag ? 'fast' : 'safe' });
}`,
        'src/app/runner.ts': `import { target } from '../worker/target';
export function runTask(step: number, opts: { mode: string }) {
    return target(step, opts.mode);
}`,
        'src/worker/target.ts': `export function target(step: number, mode = 'safe') {
    return step + mode.length;
}`,
        'src/state/helper.ts': `export function inspectHelper(box: { count: number; extra: { flag: boolean } }) {
    return box.count + (box.extra.flag ? 1 : 0);
}`,
        'README.md': '# Base guide\n',
        'tests/entry.test.ts': 'export const ok = true;\n',
        'package.json': '{\n  "name": "flows-fixture",\n  "version": "1.0.0"\n}\n',
    };
}

function syntheticFlowAfterFiles(before) {
    return {
        ...before,
        'src/app/entry.ts': `import { runTask } from './runner';
export function start(flag: boolean, ...extra: number[]) {
    new Worker(new URL('../worker/worker.ts', import.meta.url));
    return runTask(2, { mode: flag ? 'fast' : 'safe' }, ...extra);
}`,
        'src/app/runner.ts': `import { target } from '../worker/target';
export function runTask(step: number, opts: { mode: string }, ...rest: number[]) {
    const worker = new Worker(new URL('../worker/worker.ts', import.meta.url));
    worker.postMessage({ kind: 'tick', step });
    return target(step, opts.mode, ...rest);
}`,
        'src/worker/target.ts': `export function target(step: number, mode = 'safe', ...rest: number[]) {
    if (step > 1) return step + mode.length + rest.length;
    return step;
}`,
        'src/worker/worker.ts': `import { target } from './target';
self.addEventListener('message', (event: MessageEvent<{ step: number }>) => {
    target(event.data.step, 'worker');
});`,
        'src/state/helper.ts': `export function inspectHelper(box: { count: number; extra: { flag: boolean } }, extraLabel = 'v2') {
    if (!box.extra.flag) return 0;
    return box.count + extraLabel.length;
}`,
        'README.md': '# Updated guide\nDescribes worker path.\n',
        'tests/entry.test.ts': 'export const ok = true;\nexport const extra = 2;\n',
        'package.json': '{\n  "name": "flows-fixture",\n  "version": "2.0.0"\n}\n',
    };
}

function syntheticFlowsFixture(options = {}) {
    const before = syntheticFlowBeforeFiles();
    const after = syntheticFlowAfterFiles(before);
    const baseSnap = { ...snapshotFromText(before, 'Before'), revision: 'base-1111aaaa' };
    const headSnap = { ...snapshotFromText(after, 'After'), revision: 'head-2222bbbb' };
    const config = options.withExecutionEntries
        ? { execution: { entries: [{ file: 'src/app/entry.ts', symbol: 'start', kind: 'browser-main' }] } }
        : {};
    const prelim = buildViews(baseSnap, headSnap, config);
    const afterWitnesses = [
        '        - src/app/entry.ts:2',
        ...(options.includeUnresolved ? ['        - src/app/entry.ts:999', '        - missingSymbolAnchor'] : []),
    ].join('\n');
    const flowsYaml = `schemaVersion: 1
baseRevision: ${prelim.review.base.revision}
headRevision: ${prelim.review.head.revision}
fingerprint: ${prelim.review.fingerprint}
title: Synthetic Worker & Binding Flow
summary: Demonstrates authored narrative separate from code-derived marks, concrete bindings, binding unavailable, and explicit continuity.
story: /nonexistent/must-never-be-read.md
flows:
  - id: dispatch
    concern: state
    title: Task Dispatch & Worker Message
    question: How do arguments bind at start/runTask/target and cross into the worker?
    before:
      label: Direct synchronous chain
      narrative: Before, start called runTask directly with one conditional mode property and no worker boundary.
      witnessLinks:
        - src/app/entry.ts:3
      boxes:
        - id: b-start
          title: start(flag)
          subtitle: Entry caller on main thread
          symbol: start
          variant: page
        - id: b-runner
          title: runTask(step, opts)
          subtitle: Synchronous forwarder
          symbol: runTask
          variant: page
        - id: b-target
          title: target(step, mode)
          subtitle: Direct calculation
          symbol: target
          variant: default
      arrows:
        - id: b-a1
          fromMarkId: b-start
          toMarkId: b-runner
          file: src/app/entry.ts
          line: 3
          callee: runTask
          caption: Passes literal step=1 and conditional mode object
        - id: b-a2
          fromMarkId: b-runner
          toMarkId: b-target
          file: src/app/runner.ts
          line: 3
          callee: target
          caption: Forwards step and opts.mode synchronously
    after:
      label: Spread forward + worker message
      narrative: After, start spawns worker.ts and forwards rest args while runTask posts a tick message.
      witnessLinks:
${afterWitnesses}
      boxes:
        - id: a-start
          title: start(flag, ...extra)
          subtitle: Spawns worker and passes rest args
          symbol: start
          variant: page
        - id: a-runner
          title: runTask(step, opts, ...rest)
          subtitle: Posts worker message and calls target
          symbol: runTask
          variant: new
        - id: a-worker
          title: worker.ts message handler
          subtitle: Dedicated worker target consumer
          file: src/worker/worker.ts
          line: 2
          variant: worker
        - id: a-doc
          title: Updated documentation
          subtitle: Guide entry describing worker path
          file: README.md
          line: 2
          variant: default
      arrows:
        - id: a-a1
          fromMarkId: a-start
          toMarkId: a-runner
          file: src/app/entry.ts
          line: 4
          callee: runTask
          caption: Forwards step=2, mode object, and ...extra rest arguments
        - id: a-a2
          fromMarkId: a-runner
          toMarkId: a-worker
          file: src/app/runner.ts
          line: 4
          caption: Posts tick message across worker boundary
          certainty: inferred
        - id: a-a3
          fromMarkId: a-worker
          toMarkId: a-doc
          caption: Documented worker behavior (authored link only)
`;
    return { baseSnap, headSnap, config, prelim, flowsYaml };
}

module.exports = { changeFixture, syntheticFlowsFixture };
