const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { buildCoverageFacts } = require('../dist/pictures/facts');
const { encodeCoverageCards, encodeCoverageText } = require('../dist/pictures/encode');
const { renderCoverageBoard, renderQuietChangesTreemap } = require('../dist/pictures/render');
const { readPngDimensions, verifyCoverage, verifyPictureSidecar } = require('../dist/pictures/verify');
const { renderSvgToPng } = require('../dist/cli/pictures');

test('coverage verification rejects SVG mark and submark heights that differ from the sidecar', () => {
    const report = buildViews(
        snapshotFromText({ 'src/a.ts': 'export const value = 1;' }, 'base'),
        snapshotFromText({ 'src/a.ts': 'export const value = 2;' }, 'head'),
    );
    const facts = buildCoverageFacts(report);
    const text = encodeCoverageText(facts);
    const cards = encodeCoverageCards(facts);
    const render = renderCoverageBoard(facts);
    const verify = (picture) =>
        verifyCoverage(facts, text, cards, picture, readPngDimensions(renderSvgToPng(picture.svg)));

    assert.doesNotThrow(() => verify(render));
    const shortMark = { ...render, svg: render.svg.replace(/height="[^"]+"(?=[^>]*data-mark="bar")/, 'height="1"') };
    assert.notEqual(shortMark.svg, render.svg);
    assert.throws(() => verify(shortMark), /SVG data-mark rects do not match sidecar marks/);

    const rect =
        '<rect x="1" y="1" width="6" height="6" fill="#fff" stroke="none" stroke-width="1" data-submark="probe"/>';
    const withSubmark = {
        ...render,
        svg: render.svg.replace('</svg>', `${rect}</svg>`),
        sidecar: {
            ...render.sidecar,
            submarks: [...render.sidecar.submarks, { kind: 'probe', box: [1, 1, 6, 6], fill: '#fff', stroke: 'none' }],
        },
    };
    assert.doesNotThrow(() => verify(withSubmark));
    const shortSubmark = {
        ...withSubmark,
        svg: withSubmark.svg.replace(rect, rect.replace('height="6"', 'height="1"')),
    };
    assert.notEqual(shortSubmark.svg, withSubmark.svg);
    assert.throws(() => verify(shortSubmark), /SVG data-submark rects do not match sidecar submarks/);
});

test('quiet-changes treemap keeps a fractional tile height identical in SVG and sidecar', () => {
    const render = renderQuietChangesTreemap({
        folders: [
            { label: 'area/a', area: 'area', totalUnits: 21, quietUnits: 0, bothUnits: 0 },
            { label: 'area/b', area: 'area', totalUnits: 61, quietUnits: 0, bothUnits: 0 },
            { label: 'area/c', area: 'area', totalUnits: 59, quietUnits: 0, bothUnits: 0 },
        ],
    });
    const tile = render.sidecar.marks.find((mark) => mark.kind === 'tile' && mark.folder === 'area/c');
    assert.equal(tile.box[3], 507.4);
    assert.doesNotThrow(() => verifyPictureSidecar(render.svg, render.sidecar));
});
