const { test } = require('node:test');
const assert = require('node:assert/strict');
const { renderReportPages } = require('../dist/report/html');
const { ARROW_KINDS } = require('../dist/report/model');
const { KINDS, KIND_WORDS, TIP_PATHS } = require('../dist/report/picture');

test('picture and report output cover every declared arrow kind', async () => {
    assert.strictEqual(KINDS, ARROW_KINDS);
    for (const kind of ARROW_KINDS) {
        assert.equal(typeof TIP_PATHS[kind], 'string');
        assert.ok(TIP_PATHS[kind].trim(), `${kind} needs an SVG tip`);
        assert.equal(typeof KIND_WORDS[kind], 'string');
        assert.ok(KIND_WORDS[kind].trim(), `${kind} needs a legend label`);
    }

    const picture = {
        id: 'arrow-kinds',
        side: 'head',
        title: 'Arrow kinds',
        elements: [
            { id: 'source', kind: 'box', title: 'Source', lane: 'main', row: 0, refs: [], panelId: 'source' },
            { id: 'target', kind: 'box', title: 'Target', lane: 'worker', row: 0, refs: [], panelId: 'target' },
            {
                id: 'render-wire',
                kind: 'arrow',
                title: 'render: source → target',
                from: 'source',
                to: 'target',
                arrowKind: 'render',
                refs: [],
                panelId: 'render-wire',
            },
            {
                id: 'channel-wire',
                kind: 'arrow',
                title: 'channel: source → target',
                from: 'source',
                to: 'target',
                arrowKind: 'channel',
                channel: 'order-bus',
                refs: [],
                panelId: 'channel-wire',
            },
        ],
    };
    const model = {
        title: 'Arrow kinds',
        baseRevision: 'base',
        headRevision: 'head',
        terms: [],
        lanes: [
            { id: 'main', label: 'Main thread', context: 'main' },
            { id: 'worker', label: 'Worker', context: 'worker' },
        ],
        pictures: [picture],
        panels: [],
        also: [],
        changedFiles: [],
        sources: { base: {}, head: {} },
    };

    const { page } = await renderReportPages(model);
    assert.match(page, /<svg class="pic"/);
    assert.match(page, /class="wire render\b/);
    assert.match(page, /class="wire channel\b/);
    assert.match(page, />renders \(JSX\)</);
    assert.match(page, />declared channel \(pattern only, not proof\)</);
    assert.match(page, />order-bus</);

    const style = page.match(/<style>([\s\S]*?)<\/style>/)?.[1];
    assert.ok(style, 'report page should contain rendered CSS');
    for (const selector of [
        '.render .w',
        '.render .tip',
        '.channel .w',
        '.channel .tip',
        '.pic .render .t-label',
        '.pic .channel .t-label',
    ]) {
        const rule = style.match(new RegExp(`${selector.replaceAll('.', '\\.')}\\{([^}]*)\\}`));
        assert.ok(rule, `${selector} should have a CSS rule`);
        assert.match(rule[1], /var\(--al-/);
        assert.doesNotMatch(rule[1], /--al-fault/);
    }
    assert.match(style, /\.channel \.w\{[^}]*stroke-dasharray:6 4/);
});
