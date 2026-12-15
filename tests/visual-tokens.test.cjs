const { test } = require('node:test');
const assert = require('node:assert/strict');
const Color = require('colorjs.io').default;
const { simulate } = require('@bjornlu/colorblind');
const { light, dark, tokenCss } = require('../dist/visual-language/tokens');

const THEMES = { light, dark };
const VISIONS = ['normal', 'protanopia', 'deuteranopia', 'tritanopia'];
const CHANGE_AND_FAULT = ['added', 'modified', 'moved', 'removed', 'fault'];
const CATEGORIES = ['cat1', 'cat2', 'cat3', 'cat4'];
const TEXT = ['ink', 'inkMuted', 'focus', ...CHANGE_AND_FAULT, 'caution', ...CATEGORIES];

const contrast = (fg, bg) => new Color(fg).contrast(new Color(bg), 'WCAG21');
const isOutsideFaultHue = (color) => {
    const hue = new Color(color).to('hsl').coords[0];
    return hue === null || (hue >= 20 && hue <= 340);
};

function seen(hex, vision) {
    if (vision === 'normal') return new Color(hex);
    const [r, g, b] = new Color(hex).to('srgb').coords.map((v) => Math.round(v * 255));
    const s = simulate({ r, g, b }, vision);
    return new Color('srgb', [s.r / 255, s.g / 255, s.b / 255]);
}

function failures(theme, pairs, minimum) {
    const out = [];
    for (const vision of VISIONS) {
        for (const [a, b] of pairs) {
            const delta = seen(theme[a], vision).deltaE(seen(theme[b], vision), '2000');
            if (delta < minimum) out.push(`${a}/${b} ${vision} ΔE ${delta.toFixed(1)}`);
        }
    }
    return out;
}

const allPairs = (names) => names.flatMap((a, i) => names.slice(i + 1).map((b) => [a, b]));

for (const [name, theme] of Object.entries(THEMES)) {
    test(`${name} tokens meet the guide's contrast thresholds on canvas and surface`, () => {
        const short = [];
        for (const bg of ['canvas', 'surface']) {
            for (const fg of TEXT) if (contrast(theme[fg], theme[bg]) < 4.5) short.push(`${fg} on ${bg}`);
            if (contrast(theme.line, theme[bg]) < 3) short.push(`line on ${bg}`);
        }
        for (const fill of [...CHANGE_AND_FAULT, ...CATEGORIES])
            if (contrast(theme.onBadge, theme[fill]) < 4.5) short.push(`onBadge on ${fill}`);
        for (const fg of ['ink', 'inkMuted'])
            if (contrast(theme[fg], theme.removedFill) < 4.5) short.push(`${fg} on removedFill`);
        for (const fill of ['diffAdd', 'diffDel'])
            if (contrast(theme.ink, theme[fill]) < 4.5) short.push(`ink on ${fill}`);
        assert.deepEqual(short, []);
    });

    test(`${name} meanings stay ΔE2000 >= 12 apart under normal vision and three simulations`, () => {
        const pairs = [
            ...allPairs(CHANGE_AND_FAULT),
            ...allPairs(CATEGORIES),
            ...CATEGORIES.map((cat) => ['caution', cat]),
            ...['canvas', 'surface', 'untouched'].map((bg) => ['removedFill', bg]),
            ['diffDel', 'fault'],
        ];
        assert.deepEqual(failures(theme, pairs, 12), []);
    });

    test(`${name} deleted diff fill stays outside the red fault hue`, () => {
        assert.ok(isOutsideFaultHue(theme.diffDel), `diffDel hue ${new Color(theme.diffDel).to('hsl').coords[0]}`);
        assert.ok(isOutsideFaultHue('#e8e8e8'));
        assert.ok(isOutsideFaultHue('#303030'));
        assert.equal(isOutsideFaultHue(theme.fault), false);
    });

    test(`${name} runtime heat steps move away from the canvas in order, stay ΔE2000 >= 12 apart and carry ink`, () => {
        const steps = ['heatLow', 'heatMid', 'heatHigh'];
        const lightness = steps.map((step) => new Color(theme[step]).to('oklch').coords[0]);
        const ordered =
            name === 'light'
                ? lightness[0] > lightness[1] && lightness[1] > lightness[2]
                : lightness[0] < lightness[1] && lightness[1] < lightness[2];
        assert.ok(ordered, lightness.join());
        assert.deepEqual(failures(theme, [steps.slice(0, 2), steps.slice(1)], 12), []);
        assert.deepEqual(
            steps.filter((step) => contrast(theme.ink, theme[step]) < 4.5),
            [],
        );
    });
}

test('the threshold check rejects a pair that only colour-blind readers confuse', () => {
    // Red and green of equal lightness separate for normal vision and merge under deuteranopia.
    const merged = failures({ a: '#c0392b', b: '#5f8a00' }, [['a', 'b']], 12);
    assert.ok(
        merged.some((f) => f.includes('deuteranopia')) && !merged.some((f) => f.includes('normal')),
        merged.join(),
    );
});

test('the emitted CSS defines every token for light, system dark and pinned dark', () => {
    const css = tokenCss();
    const blocks = [
        /^:root\{([^}]*)\}/m,
        /:root:not\(\[data-theme="light"\]\)\{([^}]*)\}/,
        /:root\[data-theme="dark"\]\{([^}]*)\}/,
    ];
    const [lightBlock, systemDark, pinnedDark] = blocks.map((re) => css.match(re)?.[1]);
    assert.match(css, /@media \(prefers-color-scheme:dark\)\{:root:not/);
    assert.ok(lightBlock.includes('--al-ink-muted:#57606a;') && lightBlock.includes('--al-cat-1:#0e3a7b;'));
    assert.ok(lightBlock.includes('--al-dash-inferred:6 4;'));
    assert.equal(systemDark, pinnedDark);
    for (const token of Object.keys(light)) {
        const variable = token.replace(/[A-Z0-9]/g, (ch) => '-' + ch.toLowerCase());
        assert.ok(lightBlock.includes(`--al-${variable}:${light[token]};`), token);
        assert.ok(pinnedDark.includes(`--al-${variable}:${dark[token]};`), token);
    }
});

test('viewer pages carry the token blocks and pin no theme, so the system setting decides', () => {
    const { renderReportHtml } = require('../dist/core/html-export');
    const review = renderReportHtml('review', {});
    const atlas = renderReportHtml('atlas', {});
    for (const html of [review, atlas]) assert.match(html, /^<!doctype html><html lang="en">/);
    for (const html of [review, atlas]) assert.ok(html.includes(`<style>${tokenCss()}\n`));
});

async function unlabelledMessageReport() {
    const { parseReportFile } = require('../dist/report/file');
    const { renderReportPages } = require('../dist/report/html');
    const { resolveReport } = require('../dist/report/resolve');
    const { reportFixture, reportYaml } = require('./fixtures/report.cjs');
    const data = reportFixture();
    const yaml = reportYaml(data)
        .replace('        label: [frame number]\n', '')
        .replace(
            'also:\n',
            `      - id: ret
        from: frame
        to: start
        kind: return
        anchors: [{ at: head, file: main.ts, lines: "4" }]
      - id: transfer
        from: start
        to: frame
        kind: transfer
        anchors: [{ at: head, file: main.ts, lines: "4" }]
      - id: gpu
        from: start
        to: frame
        kind: gpu
        anchors: [{ at: head, file: main.ts, lines: "4" }]
also:
`,
        );
    const { model } = resolveReport(parseReportFile(yaml), data);
    return renderReportPages(model);
}

test('unlabelled wire kinds have distinct markers that match the legend', async () => {
    const { page } = await unlabelledMessageReport();
    assert.match(page, /\.message \.tip\{fill:none;stroke:var\(--al-ink\)/);
    assert.match(page, /aria-label="added: message \(a copy\):/);
    const markerPaths = [];
    for (const kind of ['call', 'return', 'message', 'transfer', 'gpu']) {
        const marker = page.match(
            new RegExp(`<marker id="after-tip-${kind}" class="${kind}"[^>]*><path class="tip" d="([^"]+)"`),
        );
        const legend = page.match(new RegExp(`<span class="${kind}"><svg[^]*?<path class="tip" d="([^"]+)"`));
        assert.ok(marker && legend, kind);
        assert.equal(marker[1], legend[1], `${kind} legend uses its wire marker`);
        markerPaths.push(marker[1]);
    }
    assert.equal(new Set(markerPaths).size, markerPaths.length);
    const wires = [...page.matchAll(/<g class="wire (\S+)(?:\s+[^"]*)?"[^>]*>([\s\S]*?)<\/g>/g)];
    assert.deepEqual(wires.map(([, kind]) => kind).sort(), ['call', 'gpu', 'message', 'return', 'transfer']);
    for (const [, kind, wire] of wires)
        assert.match(
            wire,
            new RegExp(`marker-end="url\\(#after-tip-${kind}(?:-unchecked)?\\)"`),
            `${kind} wire target`,
        );
    assert.doesNotMatch(wires.find(([, kind]) => kind === 'message')[2], /frame number/);
    const route = (kind) =>
        wires.find(([, wireKind]) => wireKind === kind)[2].match(/<path class="w" d="([^"]+)"/)?.[1];
    const messageRoute = route('message');
    for (const kind of ['return', 'transfer', 'gpu']) {
        assert.ok(route(kind), `${kind} route is rendered`);
        assert.notEqual(route(kind), messageRoute, `${kind} uses a distinct visible route`);
        assert.doesNotMatch(wires.find(([, wireKind]) => wireKind === kind)[2], /frame number/);
    }
});

test('changed report rows use readable ink and retain the deletion mark', async () => {
    const { diffs } = await unlabelledMessageReport();
    assert.match(
        diffs,
        /\.diff tr\.add td,\.diff tr\.del td,\.diff tr\.add span,\.diff tr\.del span\{color:var\(--al-ink\)\}/,
    );
    assert.match(diffs, /<tr class="del(?: focus)?"><td class="ln">\d+<\/td><td class="sg">−<\/td>/);
});
