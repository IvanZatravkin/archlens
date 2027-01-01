const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { encodeLinkChangesText } = require('../dist/pictures/encode');
const { buildLinkChangesFacts } = require('../dist/pictures/facts');

function linkChanges(base, head) {
    return buildLinkChangesFacts(buildViews(snapshotFromText(base, 'base'), snapshotFromText(head, 'head')));
}

function pair(facts, src, dst) {
    return facts.pairs.find((item) => item.src === src && item.dst === dst);
}

test('link-change cycle evidence excludes type-only returns and includes indirect runtime returns', () => {
    const facts = linkChanges(
        {
            'src/a/a.ts': 'export interface A {}\n',
            'src/b/b.ts': 'export const b = 1;\n',
            'src/c/c.ts': 'export const c = 1;\n',
            'src/d/d.ts': "import { e } from '../e/e';\nexport const d = e;\n",
            'src/e/e.ts': 'export const e = 1;\n',
        },
        {
            'src/a/a.ts': "import '../b/b';\nexport interface A {}\n",
            'src/b/b.ts': "import type { A } from '../a/a';\nexport const b: A = {};\n",
            'src/c/c.ts': "import { d } from '../d/d';\nexport const c = d;\n",
            'src/d/d.ts': "import { e } from '../e/e';\nexport const d = e;\n",
            'src/e/e.ts': "import { c } from '../c/c';\nexport const e = c;\n",
        },
    );
    const runtimeLink = pair(facts, 'a', 'b');
    const typeReturnLink = pair(facts, 'b', 'a');
    const closingLink = pair(facts, 'c', 'd');
    assert.ok((runtimeLink?.addedRuntime ?? 0) > 0);
    assert.ok((typeReturnLink?.addedType ?? 0) > 0);
    assert.equal(typeReturnLink?.addedRuntime, 0);
    assert.equal(runtimeLink?.newCycle, false);
    assert.ok((closingLink?.addedRuntime ?? 0) > 0);
    assert.equal(closingLink?.newCycle, true);
});

test('link-change text names a place to open for each folder pair and how to ask further', () => {
    const facts = linkChanges(
        {
            'src/a/a.ts': "import { c } from '../c/c';\nexport const a = c;\n",
            'src/b/b.ts': 'export const b = 1;\n',
            'src/c/c.ts': 'export const c = 1;\n',
        },
        {
            'src/a/a.ts': "import { b } from '../b/b';\nexport const a = b;\n",
            'src/b/b.ts': 'export const b = 1;\n',
            'src/c/c.ts': 'export const c = 1;\n',
        },
    );
    const text = encodeLinkChangesText(facts);
    const open = (dst) =>
        text
            .split('\n')
            .find((line) => line.startsWith(`pair\ta\t${dst}\t`))
            .split('\t')
            .at(-1);
    assert.equal(open('b'), 'src/a/a.ts:1');
    assert.equal(open('c'), 'src/a/a.ts:1@base');
    assert.match(
        text,
        /archlens-query --repo \. --head \S+ --query '\{"v":1,"steps":\[\["files","<file>"\],\["importedBy"\]\]\}'/,
    );
});
