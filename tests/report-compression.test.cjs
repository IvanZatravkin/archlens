const { test } = require('node:test'),
    assert = require('node:assert/strict'),
    { gunzipSync } = require('node:zlib'),
    { createHash } = require('node:crypto');
const { renderReviewViews } = require('../dist/review/report');
function embedded(html) {
    const m = html.match(/id="review-data" data-encoding="(.*?)">([\s\S]*?)<\/script>/);
    assert.ok(m);
    return { encoding: m[1], text: m[2] };
}
test('large report: compression preserves all evidence and script CSP matches exact bootstrap', () => {
    const data = { payload: 'some source <script>\n"line"\n'.repeat(550000), sentinel: 'END' };
    const html = renderReviewViews(data, { modelDigest: 'fixture' }),
        packed = embedded(html);
    assert.equal(packed.encoding, 'gzip');
    assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(JSON.parse(packed.text), 'base64')).toString('utf8')), data);
    assert.ok(html.length < data.payload.length / 3);
    const script = html.match(/<script>([\s\S]*)<\/script><\/body>/)[1];
    assert.ok(html.includes('sha256-' + createHash('sha256').update(script).digest('base64')));
    assert.ok(html.includes("connect-src 'none'"));
});
test('small report: unchanged raw JSON format with safe markup escaping', () => {
    const d = { x: '</script><img src=x>' };
    const h = renderReviewViews(d, { modelDigest: 'fixture' }),
        e = embedded(h);
    assert.equal(e.encoding, 'json');
    assert.deepEqual(JSON.parse(e.text), d);
    assert.ok(!e.text.includes('</script>'));
});
test('large report: explicit uncompressed export remains available', () => {
    const old = process.env.ARCHLENS_UNCOMPRESSED;
    try {
        process.env.ARCHLENS_UNCOMPRESSED = '1';
        const d = { x: 'x'.repeat(13 * 1024 * 1024) };
        assert.equal(embedded(renderReviewViews(d, { modelDigest: 'fixture' })).encoding, 'json');
    } finally {
        if (old === undefined) delete process.env.ARCHLENS_UNCOMPRESSED;
        else process.env.ARCHLENS_UNCOMPRESSED = old;
    }
});
