const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const {
    buildCoChangeFacts,
    buildCoverageFacts,
    buildLinkChangesFacts,
    buildQuietChangesFacts,
    folderOf,
    optimalLeafOrderCluster,
} = require('../dist/pictures/facts');
const {
    PICTURE_GATE_BYTES,
    decidePictureMode,
    encodeCoChangeCards,
    encodeCoChangeText,
    encodeCoverageCards,
    encodeCoverageText,
    encodeLinkChangesCards,
    encodeLinkChangesText,
    encodeQuietChangesCards,
    encodeQuietChangesText,
} = require('../dist/pictures/encode');
const { FONT_FAMILY, FONT_LICENCE, measureText } = require('../dist/pictures/font');
const {
    PICTURE_REGISTRY,
    registerTechnique,
    renderCoChangeMatrix,
    renderCoverageBoard,
    renderLinkChangesButterfly,
    renderQuietChangesBoard,
    renderQuietChangesTreemap,
    renderViewPicture,
} = require('../dist/pictures/render');
const {
    readPngDimensions,
    verifyCoChange,
    verifyCoverage,
    verifyLinkChanges,
    verifyPictureSidecar,
    verifyQuietChanges,
} = require('../dist/pictures/verify');
const { renderSvgToPng } = require('../dist/cli/pictures');
const { light } = require('../dist/visual-language/tokens');
const { writeReviewReport } = require('../dist/review/stored');
const { DEFAULT_MAX_INPUT_BYTES } = require('../dist/connectors/checks');

const baseFiles = {
    'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
    'docs/readme.md': '# Ignored non-code artifact\n',
    'src/generated/out.ts': 'export const generatedValue = 1;\n',
    'src/engine/core.ts': [
        'export interface TickContext { frame: number; }',
        'export function runEngine(frame: number): number {',
        '    return frame + 1;',
        '}',
        'export function legacyHelper(): number {',
        '    return 1;',
        '}',
    ].join('\n'),
    'src/state/store.ts': [
        "import { runEngine } from '../engine/core';",
        'export const world = { hp: 100, ticks: 0 };',
        'export function applyDamage(this: { hp?: number }, amount = 1): number {',
        '    world.ticks = runEngine(world.ticks);',
        '    return world.hp;',
        '}',
    ].join('\n'),
    'src/ui/panel.ts': [
        "import { applyDamage } from '../state/store';",
        "import { legacyHelper } from '../engine/core';",
        'export function renderPanel(): number {',
        '    return applyDamage(2) + legacyHelper();',
        '}',
    ].join('\n'),
    'src/i18n/locale.ts': ['export function formatLabel(key: string): string {', '    return key;', '}'].join('\n'),
    'src/ui/panel.test.ts': [
        "import { applyDamage } from '../state/store';",
        'export function testPanel(): number {',
        '    return applyDamage(5);',
        '}',
    ].join('\n'),
};

const headFiles = {
    'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
    'docs/readme.md': '# Updated non-code artifact\n',
    'src/generated/out.ts': 'export const generatedValue = 2;\n',
    'src/engine/core.ts': [
        "import { renderPanel } from '../ui/panel';",
        'export interface TickContext { frame: number; fast?: boolean; }',
        'export function runEngine(frame: number, fast = false): number {',
        '    if (fast) {',
        '        return renderPanel();',
        '    }',
        '    return frame + 1;',
        '}',
    ].join('\n'),
    'src/state/store.ts': [
        "import { runEngine } from '../engine/core';",
        "import type { PanelProps } from '../ui/panel';",
        'export const world = { hp: 100, ticks: 0, lastMode: 0 as PanelProps | number };',
        'export function applyDamage(this: { hp?: number }, amount = 2): number {',
        '    if (amount <= 0) {',
        "        throw new Error('non-positive amount');",
        '    }',
        '    this.hp = amount;',
        '    world.ticks = runEngine(world.ticks, amount > 10);',
        '    return world.hp;',
        '}',
    ].join('\n'),
    'src/ui/panel.ts': [
        "import { applyDamage, world } from '../state/store';",
        'export type PanelProps = number;',
        'export function renderPanel(): number {',
        '    return applyDamage(2) + world.hp;',
        '}',
    ].join('\n'),
    'src/i18n/locale.ts': [
        "import { applyDamage } from '../state/store';",
        "export function formatLabel(key = 'default'): string {",
        '    if (!key) {',
        '        return String(applyDamage(1));',
        '    }',
        '    return key;',
        '}',
    ].join('\n'),
    'src/ui/panel.test.ts': [
        "import { applyDamage } from '../state/store';",
        'export function testPanel(): number {',
        '    return applyDamage(5);',
        '}',
    ].join('\n'),
};

let cachedReport;
function getReport() {
    if (!cachedReport) {
        const baseSnap = snapshotFromText(baseFiles, 'base');
        const headSnap = snapshotFromText(headFiles, 'head');
        cachedReport = buildViews(baseSnap, headSnap);
    }
    return cachedReport;
}

test('view facts extract link-changes and quiet-changes using ArchLens tags and moduleRoots', () => {
    const report = getReport();
    assert.equal(folderOf('packages/alpha/src/core/engine.ts', { moduleRoots: ['packages/alpha'] }), 'core');
    assert.equal(folderOf('src/state/store.ts', report), 'state');

    const rv1 = buildLinkChangesFacts(report);
    const folderLabels = rv1.folders.map((f) => f.label).sort();
    assert.deepEqual(folderLabels, ['engine', 'i18n', 'state', 'ui']);
    assert(!folderLabels.some((l) => l.includes('generated') || l.includes('docs')));
    assert(!rv1.edges.some((e) => e.file.endsWith('.test.ts') || e.file.includes('generated')));

    const uiToEngine = rv1.pairs.find((p) => p.src === 'ui' && p.dst === 'engine');
    assert(uiToEngine, 'expected removed runtime link ui -> engine');
    assert.equal(uiToEngine.removedRuntime, uiToEngine.removed);
    assert(uiToEngine.removed > 0 && uiToEngine.added === 0);

    const stateToUi = rv1.pairs.find((p) => p.src === 'state' && p.dst === 'ui');
    assert(stateToUi, 'expected added type-only link state -> ui');
    assert(stateToUi.addedType > 0 && stateToUi.addedRuntime === 0);
    assert.equal(stateToUi.coral, false);

    const engineToUi = rv1.pairs.find((p) => p.src === 'engine' && p.dst === 'ui');
    assert(engineToUi, 'expected added upward/cycle runtime link engine -> ui');
    assert(engineToUi.addedRuntime > 0);
    assert.equal(engineToUi.upward, true);
    assert.equal(engineToUi.newCycle, true);
    assert.equal(engineToUi.coral, true);

    const rv2 = buildQuietChangesFacts(report);
    assert.equal(rv2.decisionsPresent, true);
    const applyUnit = rv2.units.find((u) => u.name === 'applyDamage');
    assert(applyUnit, 'expected applyDamage in quiet-changes units');
    assert.equal(applyUnit.folder, 'state');
    assert.equal(applyUnit.changeClass, 'quiet');
    assert.equal(applyUnit.apiChanged, false);
    assert.equal(applyUnit.decisionChanged, true);
    assert(applyUnit.gatesAdded >= 1);
    assert(applyUnit.throwsChanged >= 1);
    assert(applyUnit.writesChanged >= 1);
    assert(applyUnit.defaultsChanged >= 1);
    assert(applyUnit.unchangedCallers >= 1);
    assert(applyUnit.testCallers >= 1);

    const runEngineUnit = rv2.units.find((u) => u.name === 'runEngine');
    assert(runEngineUnit, 'expected runEngine in quiet-changes units');
    assert.equal(runEngineUnit.folder, 'engine');
    assert.equal(runEngineUnit.changeClass, 'both');
    assert.equal(runEngineUnit.apiChanged, true);
    assert.equal(runEngineUnit.decisionChanged, true);

    const legacyUnit = rv2.units.find((u) => u.name === 'legacyHelper');
    assert(legacyUnit, 'expected removed export legacyHelper in quiet-changes units');
    assert.equal(legacyUnit.changeClass, 'contract');
    assert.equal(legacyUnit.removedExport, true);
});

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

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-pictures-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const reportPath = path.join(root, 'review');
    writeReviewReport(reportPath, getReport());

    const cli = path.resolve(__dirname, '../dist/cli/pictures.js');
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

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
    const i18nIdx = decoratedFolderLabel.sidecar.texts.findIndex((t) => t.role === 'row-label' && t.text === 'i18n');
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
    assert.throws(() => verifyPictureSidecar(tooManyCallouts.svg, tooManyCallouts.sidecar), /Callout count 16 > 15/);

    const oversized = clone();
    oversized.sidecar.width = 2001;
    assert.throws(() => verifyPictureSidecar(oversized.svg, oversized.sidecar), /exceed 2000px limit/);
});

test('folderOf resolves shortest unique labels across colliding module roots everywhere in src/pictures', () => {
    const collidingSnap = snapshotFromText(
        {
            'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
            'packages/alpha/package.json': '{"name":"@scope/alpha"}',
            'packages/beta/package.json': '{"name":"@scope/beta"}',
            'services/alpha/package.json': '{"name":"@srv/alpha"}',
            'eslint.config.ts': 'export const rootCfg = 1;\n',
            'src/index.ts': 'export const srcRoot = 2;\n',
            'state/legacy.ts': 'export const rootState = 3;\n',
            'src/state/store.ts': 'export const srcState = 4;\n',
            'packages/alpha/src/core/engine.ts': 'export const aCore = 5;\n',
            'packages/beta/src/core/engine.ts': 'export const bCore = 6;\n',
            'packages/alpha/src/shared/onlyAlpha.ts': 'export const aShared = 7;\n',
            'packages/alpha/src/net/http.ts': 'export const pkgAlphaNet = 8;\n',
            'services/alpha/src/net/http.ts': 'export const srvAlphaNet = 9;\n',
        },
        'head',
    );
    const collidingReport = buildViews(collidingSnap, collidingSnap);

    assert.equal(folderOf('eslint.config.ts', collidingReport), '(root)');
    assert.equal(folderOf('src/index.ts', collidingReport), 'src');
    assert.equal(folderOf('state/legacy.ts', collidingReport), 'state');
    assert.equal(folderOf('src/state/store.ts', collidingReport), 'src/state');
    assert.equal(folderOf('packages/alpha/src/shared/onlyAlpha.ts', collidingReport), 'shared');
    assert.equal(folderOf('packages/alpha/src/core/engine.ts', collidingReport), 'alpha/core');
    assert.equal(folderOf('packages/beta/src/core/engine.ts', collidingReport), 'beta/core');
    assert.equal(folderOf('packages/alpha/src/net/http.ts', collidingReport), 'packages/alpha/net');
    assert.equal(folderOf('services/alpha/src/net/http.ts', collidingReport), 'services/alpha/net');

    const covFacts = buildCoverageFacts(collidingReport);
    const covLabels = covFacts.rows.map((r) => r.label);
    assert.equal(new Set(covLabels).size, covLabels.length);
    assert(covLabels.includes('(root)') && covLabels.includes('src'));
    assert(covLabels.includes('state') && covLabels.includes('src/state'));
    assert(covLabels.includes('alpha/core') && covLabels.includes('beta/core'));
    assert(covLabels.includes('shared'));
});

test('optimalLeafOrderCluster orders leaves to minimize adjacent Jaccard distance and cuts clusters at 0.8', () => {
    // Cluster 1: A (0) and B (1) merge at 0.2. Cluster 2: C (2) and D (3) merge at 0.3.
    // B (1) and C (2) are close (0.4), while A (0) and D (3) are far (0.95).
    // Without leaf flipping, merging (A, B) with (C, D) could place A adjacent to C or B adjacent to D;
    // Bar-Joseph OLO must orient the leaves as [A, B, C, D] (or its exact reverse [D, C, B, A])
    // so B and C sit adjacent across the merge boundary (internal sum = 0.2 + 0.4 + 0.3 = 0.9).
    const items = ['A', 'B', 'C', 'D', 'E'];
    const dist = [
        [0.0, 0.2, 0.9, 0.95, 0.95],
        [0.2, 0.0, 0.4, 0.85, 0.95],
        [0.9, 0.4, 0.0, 0.3, 0.9],
        [0.95, 0.85, 0.3, 0.0, 0.88],
        [0.95, 0.95, 0.9, 0.88, 0.0],
    ];
    const { ordered, clusters } = optimalLeafOrderCluster(items, dist, 0.8);
    const abcd = ordered.filter((x) => x !== 'E');
    assert(
        JSON.stringify(abcd) === JSON.stringify(['A', 'B', 'C', 'D']) ||
            JSON.stringify(abcd) === JSON.stringify(['D', 'C', 'B', 'A']),
        `expected OLO to place B and C adjacent, got ${ordered.join(', ')}`,
    );
    // Merge({A,B}, {C,D}) has UPGMA distance (0.9 + 0.95 + 0.4 + 0.85) / 4 = 0.775 <= 0.8,
    // while E merges at > 0.8, so {A,B,C,D} forms one 4-folder cluster and E is unclustered.
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].folders.length, 4);
    assert(!clusters[0].folders.includes('E'));
});

test('coverage view facts, missing/not-loaded states, revision check, and card-to-picture parity', () => {
    const baseReport = getReport();
    const report = {
        ...baseReport,
        review: {
            ...baseReport.review,
            base: { ...baseReport.review.base, revision: '1111111111111111111111111111111111111111' },
            head: { ...baseReport.review.head, revision: '3af17adbd1a53204d985760abe0b483e53f1385e' },
        },
        history: {
            base: '1111111111111111111111111111111111111111',
            head: '3af17adbd1a53204d985760abe0b483e53f1385e',
            events: [
                {
                    id: 'c0',
                    order: 0,
                    subject: 'rename old store',
                    broad: false,
                    files: [{ path: 'src/state/oldStore.ts', status: 'modified', added: 3, removed: 1 }],
                },
                {
                    id: 'c1',
                    order: 1,
                    subject: 'move oldStore to store',
                    broad: false,
                    files: [
                        {
                            path: 'src/state/store.ts',
                            previousPath: 'src/state/oldStore.ts',
                            status: 'renamed',
                            added: 2,
                            removed: 0,
                        },
                        { path: 'src/engine/core.ts', status: 'modified', added: 4, removed: 1 },
                    ],
                },
            ],
        },
    };

    // 1. Without --coverage: shows size and churn only and states "coverage missing".
    const missingFacts = buildCoverageFacts(report);
    assert.equal(missingFacts.coverageMissing, true);
    assert.equal(missingFacts.coverageRevisionStatus, 'missing');
    assert.deepEqual(
        missingFacts.tracks.map((t) => [t.key, t.scale]),
        [
            ['lines', 'sqrt'],
            ['churn', 'linear'],
        ],
    );
    assert(missingFacts.files.every((f) => f.status === 'missing' && f.hits === null));
    const missingText = encodeCoverageText(missingFacts);
    const missingCards = encodeCoverageCards(missingFacts);
    const missingRender = renderCoverageBoard(missingFacts);
    const missingPng = renderSvgToPng(missingRender.svg);
    assert.match(missingText, /coverage missing/);
    assert(missingRender.sidecar.texts.some((t) => t.role === 'legend' && t.text.includes('coverage missing')));
    verifyCoverage(missingFacts, missingText, missingCards, missingRender, readPngDimensions(missingPng));

    // 2. With --coverage: matched revision, loaded tested file with cold branches, loaded 0-hit file, and absent ("not loaded") file.
    const covInput = {
        coverageRoot: '/worktrees/coverage-3af17adbd/',
        entries: {
            '/worktrees/coverage-3af17adbd/src/state/store.ts': {
                path: '/worktrees/coverage-3af17adbd/src/state/store.ts',
                f: { 0: 5 },
                s: { 0: 10 },
                b: { 0: [5, 0], 1: [3, 2] },
            },
            '/worktrees/coverage-3af17adbd/src/engine/core.ts': {
                path: '/worktrees/coverage-3af17adbd/src/engine/core.ts',
                f: {},
                s: { 0: 0, 1: 0 },
                b: { 0: [0, 0] },
            },
            // src/ui/panel.ts and src/i18n/locale.ts are omitted -> must count as "not-loaded".
        },
    };
    const covFacts = buildCoverageFacts(report, covInput);
    assert.equal(covFacts.coverageMissing, false);
    assert.equal(covFacts.coverageRevisionStatus, 'matched');
    assert.equal(covFacts.coverageRevision, '3af17adbd');

    const stateRow = covFacts.rows.find((r) => r.label === 'state');
    const engineRow = covFacts.rows.find((r) => r.label === 'engine');
    const uiRow = covFacts.rows.find((r) => r.label === 'ui');
    assert.equal(stateRow.untestedLines, 0);
    assert.equal(stateRow.coldBranches, 1);
    assert.equal(stateRow.churn, 2); // chained across rename c0 + c1
    assert.equal(engineRow.untestedLines, engineRow.lines);
    assert.equal(engineRow.coldBranches, 0); // 0-hit file branch arms do not count as cold tested branches
    assert.equal(uiRow.notLoadedFiles, 1);
    assert.equal(uiRow.notLoadedLines, uiRow.lines);
    assert.equal(uiRow.untestedLines, uiRow.lines);

    const uiFile = covFacts.files.find((f) => f.path === 'src/ui/panel.ts');
    assert.equal(uiFile.status, 'not-loaded');

    const covText = encodeCoverageText(covFacts);
    const covCards = encodeCoverageCards(covFacts);
    const covRender = renderCoverageBoard(covFacts);
    const covPng = renderSvgToPng(covRender.svg);
    assert.match(covText, /src\/ui\/panel\.ts\tui\t\d+\t0\t0\t0\t0\tnot-loaded/);
    assert.match(covCards.cards.ui, /not_loaded_files=1/);
    assert.match(covCards.cards.ui, /status=not-loaded/);
    verifyCoverage(covFacts, covText, covCards, covRender, readPngDimensions(covPng));

    // 3. Unchecked revision is explicitly disclosed (including UUID temp dirs and hex workspace IDs); mismatched revision throws.
    const uncheckedFacts = buildCoverageFacts(report, {
        coverageRoot: '/work/sample-agent-a/repo/',
        sourcePath: '/tmp/0e5c4198-bc6b-497d-b756-e50408788c88/coverage-final.json',
        entries: covInput.entries,
    });
    assert.equal(uncheckedFacts.coverageRevisionStatus, 'unchecked');
    const uncheckedText = encodeCoverageText(uncheckedFacts);
    const uncheckedCards = encodeCoverageCards(uncheckedFacts);
    const uncheckedRender = renderCoverageBoard(uncheckedFacts);
    assert.match(uncheckedText, /could not be checked/);
    verifyCoverage(uncheckedFacts, uncheckedText, uncheckedCards, uncheckedRender);

    const matchedInsideUuid = buildCoverageFacts(report, {
        coverageRoot: '/work/sample-agent-a/repo/',
        sourcePath: '/tmp/0e5c4198-bc6b-497d-b756-e50408788c88/coverage-3af17adbd/coverage-final.json',
        entries: covInput.entries,
    });
    assert.equal(matchedInsideUuid.coverageRevisionStatus, 'matched');
    assert.equal(matchedInsideUuid.coverageRevision, '3af17adbd');

    assert.throws(
        () =>
            buildCoverageFacts(report, {
                coverageRoot: '/worktrees/coverage-deadbeef0/',
                entries: covInput.entries,
            }),
        /Coverage revision deadbeef0 does not match capture head revision 3af17adbd/,
    );
});

test('pictures CLI replaces --coverage with --inputs manifest, enforces revision mismatch, and keeps coverage output byte-identical', (t) => {
    const baseReport = getReport();
    const report = {
        ...baseReport,
        review: {
            ...baseReport.review,
            base: { ...baseReport.review.base, revision: '1111111111111111111111111111111111111111' },
            head: { ...baseReport.review.head, revision: '3af17adbd1a53204d985760abe0b483e53f1385e' },
        },
        history: {
            base: '1111111111111111111111111111111111111111',
            head: '3af17adbd1a53204d985760abe0b483e53f1385e',
            events: [
                {
                    id: 'c0',
                    order: 0,
                    subject: 'rename old store',
                    broad: false,
                    files: [{ path: 'src/state/oldStore.ts', status: 'modified', added: 3, removed: 1 }],
                },
                {
                    id: 'c1',
                    order: 1,
                    subject: 'move oldStore to store',
                    broad: false,
                    files: [
                        {
                            path: 'src/state/store.ts',
                            previousPath: 'src/state/oldStore.ts',
                            status: 'renamed',
                            added: 2,
                            removed: 0,
                        },
                        { path: 'src/engine/core.ts', status: 'modified', added: 4, removed: 1 },
                    ],
                },
            ],
        },
    };
    const covInput = {
        coverageRoot: '/worktrees/coverage-3af17adbd/',
        entries: {
            '/worktrees/coverage-3af17adbd/src/state/store.ts': {
                path: '/worktrees/coverage-3af17adbd/src/state/store.ts',
                f: { 0: 5 },
                s: { 0: 10 },
                b: { 0: [5, 0], 1: [3, 2] },
            },
            '/worktrees/coverage-3af17adbd/src/engine/core.ts': {
                path: '/worktrees/coverage-3af17adbd/src/engine/core.ts',
                f: {},
                s: { 0: 0, 1: 0 },
                b: { 0: [0, 0] },
            },
        },
    };
    const expectedText = encodeCoverageText(buildCoverageFacts(report, covInput));

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-pictures-inputs-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const reportPath = path.join(root, 'review');
    writeReviewReport(reportPath, report);
    const covPath = path.join(root, 'coverage-final.json');
    const covBytes = JSON.stringify(covInput.entries);
    fs.writeFileSync(covPath, covBytes);
    const covSha = crypto.createHash('sha256').update(covBytes).digest('hex');
    const historyPath = path.join(root, 'history.json');
    const historyCopyPath = path.join(root, 'history-copy.json');
    const historyBytes = JSON.stringify({ ...report.history, schemaVersion: 1 });
    const historySha = crypto.createHash('sha256').update(historyBytes).digest('hex');
    fs.writeFileSync(historyPath, historyBytes);
    fs.writeFileSync(historyCopyPath, historyBytes);
    const oversizedGpuPath = path.join(root, 'oversized-gpu-frame.json');
    fs.writeFileSync(oversizedGpuPath, '');
    fs.truncateSync(oversizedGpuPath, DEFAULT_MAX_INPUT_BYTES + 1);

    const manifestPath = path.join(root, 'archlens-inputs.json');
    fs.writeFileSync(
        manifestPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: '3af17adbd',
            inputs: [
                { kind: 'istanbul-coverage', path: 'coverage-final.json', sha256: covSha },
                { kind: 'git-history', path: 'history.json', sha256: historySha },
                { kind: 'git-history', path: 'history-copy.json', sha256: historySha },
                { kind: 'trace-events', path: 'absent-trace.json', sha256: 'a'.repeat(64) },
                { kind: 'gpu-frame', path: 'oversized-gpu-frame.json', sha256: 'b'.repeat(64) },
            ],
        }),
    );

    const cli = path.resolve(__dirname, '../dist/cli/pictures.js');
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

    const legacyFlag = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--coverage',
        covPath,
        '--out',
        path.join(root, 'legacy'),
    );
    assert.equal(legacyFlag.status, 1);
    assert.match(legacyFlag.stderr, /Unknown option '--coverage'/);

    const outMatched = path.join(root, 'out-matched');
    const matched = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        manifestPath,
        '--mode',
        'text',
        '--out',
        outMatched,
    );
    assert.equal(matched.status, 0, matched.stderr);
    assert.deepEqual(
        [...matched.stderr.matchAll(/Ignoring git-history input ([^ ]+)/g)].map((m) => m[1]),
        ['history.json', 'history-copy.json'],
    );
    assert.match(matched.stderr, /git-history input history\.json \(revision matched\).*archlens-review --history/);
    const actualText = fs.readFileSync(path.join(outMatched, 'overview.txt'), 'utf8');
    assert.equal(actualText, expectedText);

    const noHistoryReportPath = path.join(root, 'review-without-history');
    writeReviewReport(noHistoryReportPath, { ...report, history: undefined });
    const ignoredHistory = run(
        '--report',
        noHistoryReportPath,
        '--view',
        'co-change',
        '--inputs',
        manifestPath,
        '--mode',
        'text',
        '--out',
        path.join(root, 'out-co-change'),
    );
    assert.equal(ignoredHistory.status, 1);
    assert.deepEqual(
        [...ignoredHistory.stderr.matchAll(/Ignoring git-history input ([^ ]+)/g)].map((m) => m[1]),
        ['history.json', 'history-copy.json'],
    );
    assert.match(ignoredHistory.stderr, /no history section/);

    // Pipeline slice 2: reading coverage embedded on the ReviewViewsData bundle without --inputs matches --inputs.
    const { parseIstanbulCoverage } = require('../dist/connectors/istanbul-coverage');
    const embeddedReportPath = path.join(root, 'review-with-coverage');
    const embeddedCov = parseIstanbulCoverage(
        { raw: covBytes, sourcePath: 'coverage-final.json', revision: '3af17adbd' },
        { headRevision: report.review.head.revision },
    );
    writeReviewReport(embeddedReportPath, { ...report, coverage: embeddedCov });
    const outEmbedded = path.join(root, 'out-embedded');
    const embedded = run('--report', embeddedReportPath, '--view', 'coverage', '--mode', 'text', '--out', outEmbedded);
    assert.equal(embedded.status, 0, embedded.stderr);
    assert.equal(fs.readFileSync(path.join(outEmbedded, 'overview.txt'), 'utf8'), expectedText);

    const mismatchManifest = path.join(root, 'mismatch-inputs.json');
    fs.writeFileSync(
        mismatchManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: 'deadbeef0',
            inputs: [{ kind: 'istanbul-coverage', path: 'coverage-final.json', sha256: covSha }],
        }),
    );
    const rejected = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        mismatchManifest,
        '--out',
        path.join(root, 'out-rej'),
    );
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /revision mismatch/i);

    const outAllowed = path.join(root, 'out-allowed');
    const allowed = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        mismatchManifest,
        '--allow-revision-mismatch',
        '--mode',
        'text',
        '--out',
        outAllowed,
    );
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(
        fs.readFileSync(path.join(outAllowed, 'overview.txt'), 'utf8'),
        /coverage revision mismatch \(deadbeef0\)/,
    );

    const missingEntryManifest = path.join(root, 'missing-entry-inputs.json');
    fs.writeFileSync(
        missingEntryManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: '3af17adbd',
            inputs: [{ kind: 'istanbul-coverage', path: 'does-not-exist.json', sha256: covSha }],
        }),
    );
    const missingEntryRun = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        missingEntryManifest,
        '--out',
        path.join(root, 'out-missing-entry'),
    );
    assert.equal(missingEntryRun.status, 1);
    assert.match(missingEntryRun.stderr, /does-not-exist\.json/);

    const mismatchedMissingTrace = path.join(root, 'mismatched-missing-trace.json');
    fs.writeFileSync(
        mismatchedMissingTrace,
        JSON.stringify({
            schemaVersion: 1,
            revision: 'deadbeef0',
            inputs: [{ kind: 'trace-events', path: 'absent-trace.json', sha256: 'a'.repeat(64) }],
        }),
    );
    const rejectedMissingTrace = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        mismatchedMissingTrace,
        '--out',
        path.join(root, 'out-mismatched-missing-trace'),
    );
    assert.equal(rejectedMissingTrace.status, 1);
    assert.match(rejectedMissingTrace.stderr, /revision mismatch/i);

    const badHashManifest = path.join(root, 'bad-hash-inputs.json');
    fs.writeFileSync(
        badHashManifest,
        JSON.stringify({
            schemaVersion: 1,
            revision: '3af17adbd',
            inputs: [{ kind: 'istanbul-coverage', path: 'coverage-final.json', sha256: '0'.repeat(64) }],
        }),
    );
    const badHashRun = run(
        '--report',
        reportPath,
        '--view',
        'coverage',
        '--inputs',
        badHashManifest,
        '--out',
        path.join(root, 'out-bad-hash'),
    );
    assert.equal(badHashRun.status, 1);
    assert.match(badHashRun.stderr, /SHA-256 mismatch/);

    // Direct runtime.json manifest is also accepted by --inputs and enforces revision against capture head.
    const rtCpu = JSON.stringify({ nodes: [], samples: [], startTime: 0, endTime: 5 });
    const rtCpuPath = path.join(root, 'rt.cpuprofile');
    fs.writeFileSync(rtCpuPath, rtCpu);
    const rtCpuSha = crypto.createHash('sha256').update(rtCpu).digest('hex');
    const rtManifest = path.join(root, 'runtime.json');
    const rtManifestText = JSON.stringify({
        schemaVersion: 1,
        revision: '3af17adbd',
        cpuProfilePath: 'rt.cpuprofile',
        cpuProfileSha256: rtCpuSha,
        bundles: [],
    });
    fs.writeFileSync(rtManifest, rtManifestText);
    const rtList = run('--report', reportPath, '--inputs', rtManifest);
    assert.equal(rtList.status, 0, rtList.stderr);
    assert.match(rtList.stdout, /coverage\tboard/);

    const baseRevision = report.review.base.revision;
    const headRtInputsPath = path.join(root, 'head-rt-inputs.json');
    fs.writeFileSync(
        headRtInputsPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: '3af17adbd',
            inputs: [
                {
                    kind: 'runtime',
                    path: 'runtime.json',
                    sha256: crypto.createHash('sha256').update(rtManifestText).digest('hex'),
                },
                { kind: 'git-history', path: 'history.json', sha256: historySha },
                { kind: 'git-history', path: 'history-copy.json', sha256: historySha },
            ],
        }),
    );
    const baseRuntimePath = path.join(root, 'runtime-base.json');
    const baseRuntimeText = JSON.stringify({
        schemaVersion: 1,
        revision: baseRevision,
        cpuProfilePath: 'rt.cpuprofile',
        cpuProfileSha256: rtCpuSha,
        bundles: [],
    });
    fs.writeFileSync(baseRuntimePath, baseRuntimeText);
    const baseHistoryText = JSON.stringify({
        ...report.history,
        schemaVersion: 1,
        base: baseRevision,
        head: baseRevision,
    });
    const baseHistorySha = crypto.createHash('sha256').update(baseHistoryText).digest('hex');
    fs.writeFileSync(path.join(root, 'history-base.json'), baseHistoryText);
    fs.writeFileSync(path.join(root, 'history-base-copy.json'), baseHistoryText);
    const baseInputsPath = path.join(root, 'base-inputs.json');
    fs.writeFileSync(
        baseInputsPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: baseRevision,
            inputs: [
                {
                    kind: 'runtime',
                    path: 'runtime-base.json',
                    sha256: crypto.createHash('sha256').update(baseRuntimeText).digest('hex'),
                },
                { kind: 'git-history', path: 'history-base.json', sha256: baseHistorySha },
                { kind: 'git-history', path: 'history-base-copy.json', sha256: baseHistorySha },
            ],
        }),
    );
    const baseHistory = run(
        '--report',
        reportPath,
        '--view',
        'runtime-delta',
        '--inputs',
        headRtInputsPath,
        '--inputs-base',
        baseInputsPath,
        '--mode',
        'text',
        '--out',
        path.join(root, 'out-base-history'),
    );
    assert.equal(baseHistory.status, 0, baseHistory.stderr);
    assert.deepEqual(
        [...baseHistory.stderr.matchAll(/Ignoring git-history input ([^ ]+)/g)].map((m) => m[1]),
        ['history.json', 'history-copy.json', 'history-base.json', 'history-base-copy.json'],
    );
    assert.match(
        baseHistory.stderr,
        /git-history input history-base\.json \(revision matched\).*archlens-review --history/,
    );

    // Base profile targeting head triggers a head-context reread; accepted base histories must not re-warn.
    const baseHeadTargetPath = path.join(root, 'runtime-base-head-target.json');
    const baseHeadTargetText = JSON.stringify({
        schemaVersion: 1,
        revision: '3af17adbd',
        cpuProfilePath: 'rt.cpuprofile',
        cpuProfileSha256: rtCpuSha,
        bundles: [],
    });
    fs.writeFileSync(baseHeadTargetPath, baseHeadTargetText);
    const baseRereadInputsPath = path.join(root, 'base-reread-inputs.json');
    fs.writeFileSync(
        baseRereadInputsPath,
        JSON.stringify({
            schemaVersion: 1,
            revision: '3af17adbd',
            inputs: [
                {
                    kind: 'runtime',
                    path: 'runtime-base-head-target.json',
                    sha256: crypto.createHash('sha256').update(baseHeadTargetText).digest('hex'),
                },
                { kind: 'git-history', path: 'history-base.json', sha256: baseHistorySha },
                { kind: 'git-history', path: 'history-base-copy.json', sha256: baseHistorySha },
            ],
        }),
    );
    const baseReread = run(
        '--report',
        reportPath,
        '--view',
        'runtime-delta',
        '--inputs',
        headRtInputsPath,
        '--inputs-base',
        baseRereadInputsPath,
        '--allow-revision-mismatch',
        '--mode',
        'text',
        '--out',
        path.join(root, 'out-base-reread'),
    );
    assert.equal(baseReread.status, 0, baseReread.stderr);
    assert.deepEqual(
        [...baseReread.stderr.matchAll(/Ignoring git-history input ([^ ]+)/g)].map((m) => m[1]),
        ['history.json', 'history-copy.json', 'history-base.json', 'history-base-copy.json'],
    );
});

test('co-change matrix facts, history guard, coral unlinked pairs, and card-to-picture parity', () => {
    const baseReport = getReport();
    assert.throws(() => buildCoChangeFacts(baseReport), /no history section; rerun archlens-review with --history/);

    // Construct commits where state and i18n co-change 6 times (linked at head -> runtimeLink=true, coral=false),
    // state and ui co-change 6 times (type-only state->ui plus runtime ui->state -> runtimeLink=true, coral=false),
    // engine and i18n co-change 6 times (no runtime edge between engine and i18n at head -> runtimeLink=false, coral=true),
    // and a transient production file state/spike.ts (colliding with src/state/store.ts) appears mid-history.
    const events = [];
    for (let k = 0; k < 2; k++) {
        events.push({
            id: `commit-${k}`,
            order: k,
            subject: `shared change ${k}`,
            broad: false,
            files: [
                { path: 'src/engine/core.ts', status: 'modified', added: 2, removed: 1 },
                { path: 'src/i18n/locale.ts', status: 'modified', added: 1, removed: 1 },
                { path: 'src/state/store.ts', status: 'modified', added: 2, removed: 1 },
            ],
        });
    }
    events.push({
        id: 'commit-transient',
        order: 2,
        subject: 'transient root state spike',
        broad: false,
        files: [
            { path: 'state/spike.ts', status: 'added', added: 10, removed: 0 },
            { path: 'src/i18n/locale.ts', status: 'modified', added: 1, removed: 0 },
        ],
    });
    for (let k = 2; k < 6; k++) {
        events.push({
            id: `commit-${k}`,
            order: k + 1,
            subject: `shared change ${k}`,
            broad: false,
            files: [
                { path: 'src/engine/core.ts', status: 'modified', added: 2, removed: 1 },
                { path: 'src/i18n/locale.ts', status: 'modified', added: 1, removed: 1 },
                { path: 'src/state/store.ts', status: 'modified', added: 2, removed: 1 },
            ],
        });
    }
    events.push({
        id: 'commit-6',
        order: 7,
        subject: 'ui touch',
        broad: false,
        files: [{ path: 'src/ui/panel.ts', status: 'modified', added: 1, removed: 0 }],
    });

    const reportWithHistory = {
        ...baseReport,
        history: {
            base: 'base',
            head: 'head',
            events,
        },
    };

    const labelBefore = folderOf('src/state/store.ts', reportWithHistory);
    assert.equal(labelBefore, 'src/state');
    assert.equal(folderOf('state/spike.ts', reportWithHistory), 'state');

    const v1 = buildCoChangeFacts(reportWithHistory);
    assert.equal(folderOf('src/state/store.ts', reportWithHistory), labelBefore);
    // Calling folderOf on an ad-hoc path not in the report must not mutate already-resolved labels.
    assert.equal(folderOf('ui/adHocUnseen.ts', reportWithHistory), 'ui');
    assert.equal(folderOf('src/ui/panel.ts', reportWithHistory), 'ui');

    assert.equal(v1.commitsCount, 8);
    assert.equal(v1.clusters.length, 1);
    assert.deepEqual(v1.clusters[0].folders.slice().sort(), ['engine', 'i18n', 'src/state']);

    const engineI18n = v1.pairs.find((p) => p.a === 'engine' && p.b === 'i18n');
    assert(engineI18n, 'expected engine-i18n co-change pair');
    assert.equal(engineI18n.cochange, 6);
    assert.equal(engineI18n.runtimeLink, false);
    assert.equal(engineI18n.coral, true);

    const i18nState = v1.pairs.find((p) => p.a === 'i18n' && p.b === 'src/state');
    assert(i18nState, 'expected i18n-src/state co-change pair');
    assert.equal(i18nState.cochange, 6);
    assert.equal(i18nState.runtimeLink, true);
    assert.equal(i18nState.coral, false);

    const v1Text = encodeCoChangeText(v1);
    const v1Cards = encodeCoChangeCards(v1);
    const v1Render = renderCoChangeMatrix(v1);
    const v1Png = renderSvgToPng(v1Render.svg);
    verifyCoChange(v1, v1Text, v1Cards, v1Render, readPngDimensions(v1Png));
});

test('quiet-changes treemap technique uses linear area, subsystem frames, and passes parity checks', (t) => {
    const report = getReport();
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

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-treemap-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const reportPath = path.join(root, 'review');
    writeReviewReport(reportPath, report);
    const cli = path.resolve(__dirname, '../dist/cli/pictures.js');
    const outDir = path.join(root, 'out-treemap');
    const res = spawnSync(
        process.execPath,
        [
            cli,
            '--report',
            reportPath,
            '--view',
            'quiet-changes',
            '--technique',
            'treemap',
            '--mode',
            'picture',
            '--out',
            outDir,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert(fs.existsSync(path.join(outDir, 'overview.png')));
    assert(fs.existsSync(path.join(outDir, 'cards', 'INDEX.txt')));
});
