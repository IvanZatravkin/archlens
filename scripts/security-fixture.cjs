const fs = require('node:fs'),
    path = require('node:path');
const { analyze, compare, layoutReview, renderHtml } = require('../dist/core');
(async () => {
    const a = { label: 'safe', scope: 'fixture', files: {} };
    const b = {
        label: 'hostile-source',
        scope: 'fixture',
        files: {
            'payload.ts':
                'export const payload = "</script><script>globalThis.__ARCHLENS_PWNED = true</script>";\nexport const tag="<img src=https://never-request.invalid/x onerror=alert(1)>";',
        },
    };
    const r = compare(analyze(a), analyze(b), a, b);
    r.title = '<img src=https://never-request.invalid/x onerror=alert(1)> — source is text';
    fs.writeFileSync(
        path.resolve(__dirname, '../out/security.html'),
        renderHtml({ ...r, diagrams: await layoutReview(r) }),
    );
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
