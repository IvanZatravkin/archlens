const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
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
