'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PNG } = require('pngjs');
const { decodePng, pixelAt } = require('../../scripts/audit-pages/png.cjs');
const {
    wcagContrast,
    oklchOf,
    isRedPixel,
    worstInkContrast,
    deadSpaceMetrics,
    nonFaultRedClusters,
    interiorClipCheck,
    standaloneContrastCheck,
} = require('../../scripts/audit-pages/pixels.cjs');

function registerPngDecodeTest(test, makeCanvas, paintRect) {
    test('png decode via pngjs, dead-space narrow-band/occupancy, and non-fault red clusters', () => {
        const src = makeCanvas(100, 100);
        paintRect(src, 40, 0, 20, 100, [24, 24, 27, 255]);
        const decoded = decodePng(
            PNG.sync.write(
                Object.assign(new PNG({ width: src.width, height: src.height }), { data: Buffer.from(src.data) }),
            ),
        );
        assert.deepEqual(pixelAt(decoded, 45, 10), [24, 24, 27, 255]);
        assert.deepEqual(pixelAt(decoded, 39, 10), [255, 255, 255, 255]);

        const narrow = deadSpaceMetrics(decoded, { stride: 2 });
        assert.ok(
            narrow.totalNarrowBandShare >= 0.7 && narrow.consecNarrowBand >= 0.35 && narrow.gridOccupancy8x8 < 0.3,
        );

        const balanced = makeCanvas(100, 100);
        paintRect(balanced, 10, 10, 80, 80, [24, 24, 27, 255]);
        const okSpace = deadSpaceMetrics(balanced, { stride: 2 });
        assert.ok(
            okSpace.totalNarrowBandShare < 0.7 && okSpace.consecNarrowBand < 0.35 && okSpace.gridOccupancy8x8 >= 0.3,
        );

        const swatchPng = makeCanvas(100, 100);
        paintRect(swatchPng, 10, 10, 12, 8, [183, 28, 14, 255]);
        // DOM-masked pages: a swatch-sized red mark outside the legend masks is no longer exempt; it counts toward the total.
        const domSwatch = nonFaultRedClusters(swatchPng, { stride: 2 });
        assert.equal(domSwatch.totalStride2Px, 24);
        assert.equal(domSwatch.uncertain.length, 0);
        // Standalone PNGs cannot tell a legend from a decorative mark: swatch-sized marks are uncertain, not failures.
        const standalone = nonFaultRedClusters(swatchPng, { stride: 2, standalone: true });
        assert.equal(standalone.violations.length, 0);
        assert.equal(standalone.uncertain.length, 1);

        const redPng = makeCanvas(100, 100);
        paintRect(redPng, 10, 10, 50, 10, [183, 28, 14, 255]);
        assert.equal(nonFaultRedClusters(redPng, { stride: 2 }).violations.length, 1);
        assert.equal(nonFaultRedClusters(redPng, { stride: 2, allowFaults: true }).violations.length, 0);
        assert.equal(
            nonFaultRedClusters(redPng, { stride: 2, maskedRects: [{ x: 10, y: 10, width: 50, height: 10 }] })
                .violations.length,
            0,
        );

        const paddedPng = makeCanvas(100, 100);
        paintRect(paddedPng, 10, 10, 80, 36, [24, 24, 27, 255]);
        assert.ok(deadSpaceMetrics(paddedPng, { stride: 2, ignoreYRanges: [[52, 99]] }).consecNarrowBand < 0.35);

        const borderCanvas = makeCanvas(80, 160);
        paintRect(borderCanvas, 40, 10, 1, 140, [120, 128, 138, 255]);
        for (let y = 20; y < 80; y += 4) paintRect(borderCanvas, 20, y, 16, 2, [24, 24, 27, 255]);
        assert.equal(interiorClipCheck(borderCanvas).length, 0);
        for (let y = 20; y < 80; y += 4) paintRect(borderCanvas, 34, y, 7, 2, [24, 24, 27, 255]);
        assert.ok(interiorClipCheck(borderCanvas).some((h) => h.axis === 'v' && h.pos === 40));

        // A two-pixel dotted wire that bends inside a lane is a wire, not a container border.
        const dottedWire = makeCanvas(240, 200, [244, 246, 248, 255]);
        for (let x = 52; x < 240; x += 4) {
            paintRect(dottedWire, x, 23, 2, 1, [191, 178, 126, 255]);
            paintRect(dottedWire, x, 24, 2, 1, [210, 202, 169, 255]);
        }
        for (let y = 26; y < 186; y += 4) {
            paintRect(dottedWire, 50, y, 1, 2, [191, 178, 126, 255]);
            paintRect(dottedWire, 51, y, 1, 2, [210, 202, 169, 255]);
        }
        assert.equal(interiorClipCheck(dottedWire).length, 0);

        const contrastCanvas = makeCanvas(64, 32);
        paintRect(contrastCanvas, 0, 8, 32, 1, [24, 24, 27, 255]);
        for (let y = 2; y < 14; y += 3) {
            for (let x = 34; x < 62; x += 4) paintRect(contrastCanvas, x, y, 2, 2, [175, 180, 186, 255]);
        }
        const lowC = standaloneContrastCheck(contrastCanvas);
        assert.equal(lowC.length, 1);
        assert.equal(lowC[0].bbox.x, 32);
    });
}

function registerStandaloneContrastTests(test, makeCanvas, paintRect) {
    test('standalone contrast samples stroke cores across a tile edge', () => {
        const png = makeCanvas(32, 17);
        for (let x = 2; x < 30; x += 4) paintRect(png, x, 8, 2, 8, [150, 150, 150, 255]);
        const expected = [{ bbox: { x: 0, y: 0, width: 32, height: 16 }, ratio: 2.96 }];
        assert.deepEqual(standaloneContrastCheck(png), expected);
        for (let x = 2; x < 30; x += 4) paintRect(png, x, 16, 2, 1, [95, 95, 95, 255]);
        assert.deepEqual(standaloneContrastCheck(png), []);
    });

    test('standalone contrast still detects one-pixel text strokes beside dark rules', () => {
        const png = makeCanvas(32, 16);
        for (let y = 2; y < 15; y += 3) {
            for (let x = 2; x < 30; x += 2) paintRect(png, x, y, 1, 2, [150, 150, 150, 255]);
        }
        const expected = [{ bbox: { x: 0, y: 0, width: 32, height: 16 }, ratio: 2.96 }];
        assert.deepEqual(standaloneContrastCheck(png), expected);
        paintRect(png, 30, 7, 1, 5, [0, 0, 0, 255]);
        assert.deepEqual(standaloneContrastCheck(png), expected);
        paintRect(png, 30, 7, 2, 5, [0, 0, 0, 255]);
        assert.deepEqual(standaloneContrastCheck(png), expected);
    });

    test('a two-pixel black rule cannot hide muted anti-aliased text', () => {
        const png = makeCanvas(32, 16);
        // Grayscale raster of “entry” in DejaVu Sans at 7px, painted #969696 on white.
        const label = [
            'ffffffffffffffffffffdbe1ffffffffffffffff',
            'fff3ab9bcad9be9dd2ffa996c2d9bd9ef6fdc0ff',
            'ffc896969ed9ccf7b5ffdbe1ffd9cbecd0dfe8ff',
            'ffc8ddfeffd9e3ffbdffdcdbffd9e3ffc0d3ffff',
            'fff4ac97add9e3ffbdfff09fc2d9e3ffd8e3ffff',
            'ffffffffffffffffffffffffffffffcfabfeffff',
        ];
        for (const top of [2, 9]) {
            label.forEach((row, y) => {
                Buffer.from(row, 'hex').forEach((gray, x) => paintRect(png, x, top + y, 1, 1, [gray, gray, gray, 255]));
            });
        }
        const expected = [{ bbox: { x: 0, y: 0, width: 32, height: 16 }, ratio: 2.96 }];
        assert.deepEqual(standaloneContrastCheck(png), expected);
        for (let gap = 1; gap <= 4; gap += 1) {
            for (let height = 1; height <= 6; height += 1) {
                for (const edge of [0, 96]) {
                    const withRule = { ...png, data: png.data.slice() };
                    // The label's rightmost ink is at x=18.
                    paintRect(withRule, 19 + gap, 4, 1, height, [0, 0, 0, 255]);
                    paintRect(withRule, 20 + gap, 4, 1, height, [edge, edge, edge, 255]);
                    assert.deepEqual(
                        standaloneContrastCheck(withRule),
                        expected,
                        `height ${height}px, gap ${gap}px, edge ${edge}`,
                    );
                }
            }
        }
    });
}

function registerPixelColorTest(test, makeCanvas, paintRect) {
    test('pixel contrast (WCAG + fail-closed worstInkContrast) and OKLCH separation', () => {
        assert.ok(wcagContrast([24, 24, 27], [255, 255, 255]) >= 4.5);
        assert.ok(wcagContrast([185, 190, 196], [255, 255, 255]) < 4.5);

        const ground = makeCanvas(20, 20);
        const darkShown = makeCanvas(20, 20);
        paintRect(darkShown, 4, 4, 8, 8, [24, 24, 27, 255]);
        const paleShown = makeCanvas(20, 20);
        paintRect(paleShown, 4, 4, 8, 8, [185, 190, 196, 255]);
        const rects = [{ x: 4, y: 4, width: 8, height: 8 }];

        assert.ok(worstInkContrast(darkShown, ground, { ink: [24, 24, 27, 1], rects }) >= 4.5);
        assert.ok(worstInkContrast(paleShown, ground, { ink: [185, 190, 196, 1], rects }) < 4.5);
        assert.equal(worstInkContrast(ground, ground, { ink: [255, 255, 255, 1], rects }), 1);

        const faultRed = oklchOf([183, 28, 14]);
        const neutralGray = oklchOf([128, 128, 128]);
        const accentBlue = oklchOf([37, 99, 235]);
        assert.equal(isRedPixel([183, 28, 14]), true);
        assert.equal(isRedPixel([37, 99, 235]), false);
        assert.ok(
            faultRed.chroma >= 0.15 && neutralGray.chroma < 0.01 && Math.abs(faultRed.hue - accentBlue.hue) > 100,
        );
    });
}

function registerDeliveredPngTest(test, makeCanvas, paintRect, runAudit) {
    test('a delivered PNG that is not a checked capture gets its own pixel audit and lists its DOM classes as not checked', async (t) => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-delivery-test-'));
        t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const writePng = (name, png) => {
            const file = path.join(tmp, name);
            fs.writeFileSync(
                file,
                PNG.sync.write({ width: png.width, height: png.height, data: Buffer.from(png.data) }),
            );
            return file;
        };
        const shown = writePng('shown-light.png', makeCanvas(200, 100));
        const redBlock = makeCanvas(200, 100);
        paintRect(redBlock, 70, 20, 60, 60, [220, 30, 30, 255]);
        const delivered = writePng('delivered.png', redBlock);
        const html = path.join(tmp, 'report.html');
        fs.writeFileSync(html, '<!doctype html><title>page</title>', 'utf8');
        const capture = async () => ({
            schemes: { light: { shownPngPath: shown, groundPngPath: shown, texts: [], svgs: [], redMasks: [] } },
        });

        const bound = await runAudit({ html, scheme: 'light', deliveryPng: shown }, { capture });
        assert.equal(bound.coverage.delivered, 'checked-capture');

        const exact = await runAudit({ html, scheme: 'light', deliveryPng: delivered }, { capture });
        assert.equal(exact.coverage.delivered, 'exact-delivery-png');
        assert.ok(
            exact.violations.some((v) => v.issueClass === 'C9'),
            'the red block only the delivered bytes carry is audited',
        );
        assert.ok(exact.coverage.notChecked.includes('C1'), 'DOM-only classes are not claimed for the delivered bytes');
    });
}

function registerPngOnlyTest(test, makeCanvas, runAudit) {
    test('a standalone PNG audit lists the classes no pixel check can judge instead of a plain pass', async (t) => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-png-only-test-'));
        t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const canvas = makeCanvas(200, 100);
        const file = path.join(tmp, 'page.png');
        fs.writeFileSync(
            file,
            PNG.sync.write({ width: canvas.width, height: canvas.height, data: Buffer.from(canvas.data) }),
        );

        const res = await runAudit({ png: file });
        assert.equal(res.coverage.delivered, 'png-only');
        assert.deepEqual(res.coverage.notChecked, ['C1', 'C3', 'C6', 'C10', 'C11', 'C12', 'C13', 'C14', 'C15']);
    });
}

module.exports = {
    registerPngDecodeTest,
    registerStandaloneContrastTests,
    registerPixelColorTest,
    registerDeliveredPngTest,
    registerPngOnlyTest,
};
