const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildViews, snapshotFromText } = require('../../dist/review/build');
const { buildLinkChangesFacts, buildQuietChangesFacts } = require('../../dist/pictures/facts');
const {
    PICTURE_GATE_BYTES,
    decidePictureMode,
    encodeCoverageCards,
    encodeCoverageText,
    encodeLinkChangesCards,
    encodeLinkChangesText,
    encodeQuietChangesCards,
    encodeQuietChangesText,
} = require('../../dist/pictures/encode');
const { FONT_FAMILY, FONT_LICENCE, measureText } = require('../../dist/pictures/font');
const {
    PICTURE_REGISTRY,
    registerTechnique,
    renderCoverageBoard,
    renderLinkChangesButterfly,
    renderQuietChangesBoard,
    renderQuietChangesTreemap,
    renderViewPicture,
} = require('../../dist/pictures/render');
const {
    readPngDimensions,
    verifyCoverage,
    verifyLinkChanges,
    verifyPictureSidecar,
    verifyQuietChanges,
} = require('../../dist/pictures/verify');
const { renderSvgToPng } = require('../../dist/cli/pictures');
const { light } = require('../../dist/visual-language/tokens');

function registerPictureMode(test, getReport, createCliScenario) {
    test('picture-or-text gate switches at 25 KB and respects --mode overrides in API and CLI', (t) => {
        assert.equal(PICTURE_GATE_BYTES, 25_000);
        const sparseLoser = 'x'.repeat(15_500);
        const denseWinner = 'x'.repeat(31_200);
        const belowBoundary = 'x'.repeat(PICTURE_GATE_BYTES - 1);
        const atBoundary = 'x'.repeat(PICTURE_GATE_BYTES);

        assert.equal(decidePictureMode(sparseLoser, 'auto'), 'text');
        assert.equal(decidePictureMode(belowBoundary, 'auto'), 'text');
        assert.equal(decidePictureMode(atBoundary, 'auto'), 'picture');
        assert.equal(decidePictureMode(denseWinner, 'auto'), 'picture');

        assert.equal(decidePictureMode(sparseLoser, 'picture'), 'picture');
        assert.equal(decidePictureMode(denseWinner, 'text'), 'text');
        assert.equal(decidePictureMode(denseWinner, 'auto', false), 'text');

        const { root, reportPath, run } = createCliScenario(t, getReport, 'archlens-pictures-');
        const listAuto = run('--report', reportPath);
        assert.equal(listAuto.status, 0, listAuto.stderr);
        assert.match(
            listAuto.stdout,
            /^link-changes\tbutterfly\t\d+B\ttext\nquiet-changes\tboard\t\d+B\ttext\ncoverage\tboard\t\d+B\ttext\nco-change\tmatrix\t0B\tunavailable\nruntime-routes\ttext\t0B\tunavailable\nruntime-delta\ttext\t0B\tunavailable\n$/,
        );

        const listForced = run('--report', reportPath, '--mode', 'picture');
        assert.equal(listForced.status, 0, listForced.stderr);
        assert.match(
            listForced.stdout,
            /^link-changes\tbutterfly\t\d+B\tpicture\nquiet-changes\tboard\t\d+B\tpicture\ncoverage\tboard\t\d+B\tpicture\nco-change\tmatrix\t0B\tunavailable\nruntime-routes\ttext\t0B\tunavailable\nruntime-delta\ttext\t0B\tunavailable\n$/,
        );

        const outAuto = path.join(root, 'out-auto');
        const runAuto = run('--report', reportPath, '--view', 'link-changes', '--out', outAuto);
        assert.equal(runAuto.status, 0, runAuto.stderr);
        assert(fs.existsSync(path.join(outAuto, 'overview.txt')));
        assert(!fs.existsSync(path.join(outAuto, 'overview.png')));

        const outPic = path.join(root, 'out-pic');
        const runPic = run('--report', reportPath, '--view', 'link-changes', '--mode', 'picture', '--out', outPic);
        assert.equal(runPic.status, 0, runPic.stderr);
        assert(fs.existsSync(path.join(outPic, 'overview.png')));
        assert(fs.existsSync(path.join(outPic, 'cards', 'INDEX.txt')));
        assert(fs.existsSync(path.join(outPic, 'cards', 'state.txt')));
        assert(fs.existsSync(path.join(outPic, 'cards', 'i18n.txt')));

        const overwrite = run('--report', reportPath, '--view', 'link-changes', '--out', outPic);
        assert.equal(overwrite.status, 1);
        assert.match(overwrite.stderr, /Output directory already exists and is not empty/);
    });
}

function registerCardPictureParity(test, getReport) {
    test('card-to-picture number parity holds across link-changes butterfly and quiet-changes board', () => {
        const report = getReport();

        const rv1 = buildLinkChangesFacts(report);
        const rv1Text = encodeLinkChangesText(rv1);
        const rv1Cards = encodeLinkChangesCards(rv1);
        const rv1Render = renderLinkChangesButterfly(rv1);
        const rv1Png = renderSvgToPng(rv1Render.svg);
        const rv1PngSize = readPngDimensions(rv1Png);
        verifyLinkChanges(rv1, rv1Text, rv1Cards, rv1Render, rv1PngSize);

        const rv1Tracks = new Map(rv1Render.sidecar.tracks.map((t) => [t.key, t]));
        for (const folder of rv1.folders) {
            const cardHeader = rv1Cards.cards[folder.label].split('\n')[0];
            for (const key of ['removed', 'added', 'modified']) {
                const m = rv1Render.sidecar.marks.find((mk) => mk.folder === folder.label && mk.track === key);
                const tm = rv1Tracks.get(key);
                const barValue = m ? Math.round((m.box[2] / tm.width) ** 2 * tm.max) : 0;
                const headerMatch = new RegExp(`\\b${key}=(\\d+)\\b`).exec(cardHeader);
                assert(headerMatch, `missing ${key} in ${cardHeader}`);
                assert.equal(barValue, Number(headerMatch[1]));
                assert.equal(barValue, folder[key]);
            }
        }

        const rv2 = buildQuietChangesFacts(report);
        const rv2Text = encodeQuietChangesText(rv2);
        const rv2Cards = encodeQuietChangesCards(rv2);
        const rv2Render = renderQuietChangesBoard(rv2);
        const rv2Png = renderSvgToPng(rv2Render.svg);
        const rv2PngSize = readPngDimensions(rv2Png);
        verifyQuietChanges(rv2, rv2Text, rv2Cards, rv2Render, rv2PngSize);

        const rv2Tracks = new Map(rv2Render.sidecar.tracks.map((t) => [t.key, t]));
        for (const folder of rv2.folders) {
            for (const tr of rv2.tracks) {
                const m = rv2Render.sidecar.marks.find((mk) => mk.folder === folder.label && mk.track === tr.key);
                const tm = rv2Tracks.get(tr.key);
                const barValue = m ? Math.round((m.box[2] / tm.width) ** 2 * tm.max) : 0;
                assert.equal(barValue, folder[tr.key]);
            }
        }

        let customCalled = false;
        registerTechnique('link-changes', 'custom-butterfly', (facts) => {
            customCalled = true;
            return renderLinkChangesButterfly(facts);
        });
        try {
            const customRes = renderViewPicture('link-changes', rv1, 'custom-butterfly');
            assert.equal(customCalled, true);
            assert.equal(customRes.sidecar.width, rv1Render.sidecar.width);
        } finally {
            delete PICTURE_REGISTRY['link-changes'].techniques['custom-butterfly'];
        }
    });
}

function registerLinkChangesButterfly(test, getReport) {
    test('link-changes butterfly draws added links in the added token and marks cycles and upward links in words', () => {
        const facts = buildLinkChangesFacts(getReport());
        const { svg, sidecar } = renderLinkChangesButterfly(facts);
        const colours = new Set([...svg.matchAll(/(?:fill|stroke)="([^"]+)"/g)].map((m) => m[1]));
        const tokens = new Set([...Object.values(light), 'none', 'url(#hatch)']);
        assert.deepEqual(
            [...colours].filter((c) => !tokens.has(c)),
            [],
        );
        const addedBars = sidecar.marks.filter((m) => m.track === 'added');
        assert.ok(addedBars.length > 0 && addedBars.every((m) => m.fill === light.added));
        assert.ok(!colours.has(light.fault));
        const flags = (folder) => {
            const row = sidecar.rows.find((r) => r.label === folder);
            return sidecar.texts
                .filter((t) => t.role === 'flag' && t.y > row.y[0] && t.y <= row.y[0] + row.y[1])
                .map((t) => t.text)
                .sort();
        };
        const pairs = facts.pairs.filter((p) => p.src === 'ui' || p.dst === 'ui');
        assert.ok(pairs.some((p) => p.newCycle) && pairs.some((p) => p.upward && p.addedRuntime > 0));
        assert.deepEqual(flags('ui'), ['cycle', '\u2191 upward']);
        assert.deepEqual(flags('i18n'), []);
        const legend = sidecar.texts.filter((t) => t.role === 'legend' || t.role === 'flag').map((t) => t.text);
        assert.ok(legend.includes('added links close a cycle or point upward'));
    });
}

function registerDrawnMarks(test, getReport) {
    test('drawn marks and labels contain no digits and sidecar legibility checks reject violations', () => {
        assert.equal(FONT_FAMILY, 'Liberation Sans');
        assert.match(FONT_LICENCE, /GPL-2\.0-only WITH Font-exception-2\.0/);
        assert(measureText('state/defenseInstance', 13) > 100);

        const report = getReport();
        const rv1 = buildLinkChangesFacts(report);
        const rendered = renderLinkChangesButterfly(rv1);
        const folderSet = new Set(rv1.folders.map((f) => f.label));
        assert(folderSet.has('i18n'));
        verifyPictureSidecar(rendered.svg, rendered.sidecar, undefined, folderSet);
        assert(rendered.sidecar.texts.some((t) => t.role === 'row-label' && t.text === 'i18n'));
        for (const txt of rendered.sidecar.texts) {
            if (txt.role === 'row-label' || txt.role === 'callout-label' || txt.role === 'tile-label') {
                assert(folderSet.has(txt.text), `unexpected modified folder label: ${txt.text}`);
            } else {
                assert(!/\d/.test(txt.text), `unexpected digit in drawn text: ${txt.text}`);
            }
        }

        const clone = () => JSON.parse(JSON.stringify(rendered));

        const withDigit = clone();
        withDigit.sidecar.texts[0].text = 'cut 12 links';
        withDigit.svg = withDigit.svg.replace('>cut links<', '>cut 12 links<');
        assert.throws(
            () => verifyPictureSidecar(withDigit.svg, withDigit.sidecar, undefined, folderSet),
            /Digits are forbidden on drawn labels/,
        );

        const decoratedFolderLabel = clone();
        const i18nIdx = decoratedFolderLabel.sidecar.texts.findIndex(
            (t) => t.role === 'row-label' && t.text === 'i18n',
        );
        assert(i18nIdx >= 0);
        decoratedFolderLabel.sidecar.texts[i18nIdx].text = 'i18n (12)';
        decoratedFolderLabel.svg = decoratedFolderLabel.svg.replace('>i18n<', '>i18n (12)<');
        assert.throws(
            () => verifyPictureSidecar(decoratedFolderLabel.svg, decoratedFolderLabel.sidecar, undefined, folderSet),
            /Digits are forbidden on drawn labels/,
        );

        const smallFont = clone();
        smallFont.sidecar.texts[0].size = 12;
        smallFont.svg = smallFont.svg.replace('font-size="13"', 'font-size="12"');
        assert.throws(() => verifyPictureSidecar(smallFont.svg, smallFont.sidecar), /size 12px < 13px/);

        const overlap = clone();
        overlap.sidecar.texts[1].box = [...overlap.sidecar.texts[0].box];
        assert.throws(() => verifyPictureSidecar(overlap.svg, overlap.sidecar), /Text overlap between/);

        const tinyMark = clone();
        tinyMark.sidecar.marks[0].box[2] = 5.5;
        tinyMark.svg = tinyMark.svg.replace(`width="${rendered.sidecar.marks[0].box[2].toFixed(3)}"`, 'width="5.500"');
        assert.throws(() => verifyPictureSidecar(tinyMark.svg, tinyMark.sidecar), /< 6px/);

        const tooManyCallouts = clone();
        for (let i = 0; i < 16; i++) {
            const y = 300 + i * 20;
            tooManyCallouts.sidecar.texts.push({
                text: 'callout',
                role: 'callout-label',
                x: 10,
                y,
                size: 13,
                rotate: false,
                box: [10, y - 10, 50, y + 3],
            });
            tooManyCallouts.svg = tooManyCallouts.svg.replace(
                '</svg>',
                `\n<text x="10.0" y="${y.toFixed(1)}" font-size="13" fill="${light.ink}" data-role="callout-label">callout</text></svg>`,
            );
        }
        tooManyCallouts.sidecar.height = 700;
        assert.throws(
            () => verifyPictureSidecar(tooManyCallouts.svg, tooManyCallouts.sidecar),
            /Callout count 16 > 15/,
        );

        const oversized = clone();
        oversized.sidecar.width = 2001;
        assert.throws(() => verifyPictureSidecar(oversized.svg, oversized.sidecar), /exceed 2000px limit/);
    });
}

function assertMissingCoverageOutput(missingFacts) {
    const missingText = encodeCoverageText(missingFacts);
    const missingCards = encodeCoverageCards(missingFacts);
    const missingRender = renderCoverageBoard(missingFacts);
    const missingPng = renderSvgToPng(missingRender.svg);
    assert.match(missingText, /coverage missing/);
    assert(missingRender.sidecar.texts.some((t) => t.role === 'legend' && t.text.includes('coverage missing')));
    verifyCoverage(missingFacts, missingText, missingCards, missingRender, readPngDimensions(missingPng));
}

function assertMatchedCoverageOutput(covFacts) {
    const covText = encodeCoverageText(covFacts);
    const covCards = encodeCoverageCards(covFacts);
    const covRender = renderCoverageBoard(covFacts);
    const covPng = renderSvgToPng(covRender.svg);
    assert.match(covText, /src\/ui\/panel\.ts\tui\t\d+\t0\t0\t0\t0\tnot-loaded/);
    assert.match(covCards.cards.ui, /not_loaded_files=1/);
    assert.match(covCards.cards.ui, /status=not-loaded/);
    verifyCoverage(covFacts, covText, covCards, covRender, readPngDimensions(covPng));
}

function assertUncheckedCoverageOutput(uncheckedFacts) {
    const uncheckedText = encodeCoverageText(uncheckedFacts);
    const uncheckedCards = encodeCoverageCards(uncheckedFacts);
    const uncheckedRender = renderCoverageBoard(uncheckedFacts);
    assert.match(uncheckedText, /could not be checked/);
    verifyCoverage(uncheckedFacts, uncheckedText, uncheckedCards, uncheckedRender);
}

function assertQuietChangesTreemap(report) {
    const rv2 = buildQuietChangesFacts(report);
    const rv2Text = encodeQuietChangesText(rv2);
    const rv2Cards = encodeQuietChangesCards(rv2);
    const treemapRender = renderQuietChangesTreemap(rv2);
    const registryTreemap = renderViewPicture('quiet-changes', rv2, 'treemap');
    assert.equal(treemapRender.svg, registryTreemap.svg);
    const treemapPng = renderSvgToPng(treemapRender.svg);
    verifyQuietChanges(rv2, rv2Text, rv2Cards, treemapRender, readPngDimensions(treemapPng));

    const tiles = treemapRender.sidecar.marks.filter((m) => m.kind === 'tile');
    const subsystems = treemapRender.sidecar.marks.filter((m) => m.kind === 'subsystem');
    assert.equal(tiles.length, rv2.folders.length);
    assert(subsystems.length >= 1);

    const totalUnits = rv2.folders.reduce((s, r) => s + r.totalUnits, 0);
    const totalTileArea = tiles.reduce((s, m) => s + m.box[2] * m.box[3], 0);
    for (const m of tiles) {
        const folder = rv2.folders.find((r) => r.label === m.folder);
        const areaShare = (m.box[2] * m.box[3]) / totalTileArea;
        const unitShare = folder.totalUnits / totalUnits;
        assert(Math.abs(areaShare - unitShare) < 0.015, `expected linear tile area on ${m.folder}`);
    }
}

function registerLinkChangesList(test) {
    test('link-changes lists only folders with link changes unless allFolders is set', () => {
        const files = (head) => ({
            'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
            'src/a/a.ts': 'export const a = 1;\n',
            'src/b/b.ts': head ? "import { a } from '../a/a';\nexport const b = a;\n" : 'export const b = 1;\n',
            'src/c/c.ts': 'export const c = 1;\n',
        });
        const report = buildViews(snapshotFromText(files(false), 'base'), snapshotFromText(files(true), 'head'));

        const changed = buildLinkChangesFacts(report);
        assert.deepEqual(changed.folders.map((f) => f.label).sort(), ['a', 'b']);
        assert.equal(changed.totalFolders, 3);
        assert.match(encodeLinkChangesText(changed), /: 2 of 3 depth-\d+ production folders and/);

        const every = buildLinkChangesFacts(report, { allFolders: true });
        assert.deepEqual(every.folders.map((f) => f.label).sort(), ['a', 'b', 'c']);
        assert.deepEqual(every.pairs, changed.pairs);
    });
}

function registerQuietChangesTreemap(test, getReport, createCliScenario) {
    test('quiet-changes treemap technique uses linear area, subsystem frames, and passes parity checks', (t) => {
        const report = getReport();
        assertQuietChangesTreemap(report);

        const scenario = createCliScenario(t, () => report, 'archlens-treemap-');
        const outDir = path.join(scenario.root, 'out-treemap');
        const res = scenario.run(
            '--report',
            scenario.reportPath,
            '--view',
            'quiet-changes',
            '--technique',
            'treemap',
            '--mode',
            'picture',
            '--out',
            outDir,
        );
        assert.equal(res.status, 0, res.stderr);
        assert(fs.existsSync(path.join(outDir, 'overview.png')));
        assert(fs.existsSync(path.join(outDir, 'cards', 'INDEX.txt')));
    });
}

function registerPictureContainment(test, getReport, createCliScenario) {
    test('pictures refuses a review whose folder names would place a card outside --out', (t) => {
        const scenario = createCliScenario(
            t,
            () => JSON.parse(JSON.stringify(getReport()).replaceAll('src/state/store.ts', '../../../escaped.ts')),
            'archlens-pictures-outside-',
        );

        // Deep enough that whatever escapes --out still lands inside the temporary folder.
        const work = path.join(scenario.root, 'a', 'b');
        const out = path.join(work, 'out');
        fs.mkdirSync(work, { recursive: true });
        const args = ['--report', scenario.reportPath, '--view', 'link-changes', '--mode', 'picture', '--out', out];
        const res = scenario.run(...args);

        const written = fs.readdirSync(work, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
        assert.deepEqual(
            written.map((e) => path.relative(work, path.join(e.parentPath, e.name))),
            [],
        );
        assert.equal(res.status, 1, res.stdout);
        assert.match(res.stderr, /^Refusing to write file outside --out: cards\/.*\.\./);
    });
}

module.exports = {
    assertMatchedCoverageOutput,
    assertMissingCoverageOutput,
    assertQuietChangesTreemap,
    assertUncheckedCoverageOutput,
    registerCardPictureParity,
    registerDrawnMarks,
    registerLinkChangesButterfly,
    registerLinkChangesList,
    registerPictureMode,
    registerPictureContainment,
    registerQuietChangesTreemap,
};
