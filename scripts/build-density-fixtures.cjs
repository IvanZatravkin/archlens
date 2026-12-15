// Additional renderer fixture. It never executes reviewed source or a patch.
const path = require('node:path');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { writeReviewReport } = require('../dist/review/stored');
const a = snapshotFromText({ 'src/main.ts': 'export function f(flag:boolean){}' }, 'base'),
    b = snapshotFromText({ 'src/main.ts': 'export function f(flag:boolean){if(flag){run("a  b", false);}}' }, 'head');
a.revision = 'base-fixture';
b.revision = 'head-fixture';
const d = buildViews(a, b);
d.title = 'Patch-only source · synthetic fixture';
d.initialFunction = 'src/main.ts#function:f';
const good =
    'diff --git a/README.md b/README.md\n@@ -1 +1,2 @@\n-old\n+<img src="https://example.invalid/track" onerror="globalThis.pwned=true">\n+<script>globalThis.pwned=true</script>\n';
const entry = (p) => ({ path: p, availability: 'unavailable' });
for (const [p, text, baseRevision] of [
    ['README.md', good, a.revision],
    ['stale.md', good.replaceAll('README.md', 'stale.md'), 'wrong-revision'],
    ['wrong.md', good, a.revision],
])
    d.artifacts.push({
        path: p,
        category: 'markdown',
        status: 'modified',
        before: entry(p),
        after: entry(p),
        patch: { text, baseRevision, headRevision: b.revision, source: 'Synthetic diff fixture' },
    });
const large = 'large.md';
d.artifacts.push({
    path: large,
    category: 'markdown',
    status: 'added',
    after: entry(large),
    patch: {
        baseRevision: a.revision,
        headRevision: b.revision,
        source: 'Synthetic large diff fixture',
        text:
            `diff --git a/${large} b/${large}\n@@ -0,0 +1,600 @@\n` +
            Array.from({ length: 600 }, (_, i) => `+line ${i}\n`).join(''),
    },
});
const out = path.join(__dirname, '../out/density-patches');
writeReviewReport(out, d, { replace: true });
