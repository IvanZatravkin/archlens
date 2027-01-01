'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { filterFindings } = require('../../scripts/audit-pages/exceptions.cjs');
const {
    evaluateDomChecks,
    isEllipsisTruncation,
    isConversationalTitle,
} = require('../../scripts/audit-pages/dom-checks.cjs');

function assertDomFloorsAndContext(baseSvg) {
    assert.equal(
        evaluateDomChecks({
            captureData: { svgs: [baseSvg({ lanesCount: 3, minScaledFontPx: 9.38 })] },
            scheme: 'light',
            target: 'report.html',
        }).length,
        0,
    );

    const c1 = evaluateDomChecks({
        captureData: {
            svgs: [
                baseSvg({ picId: 'p3', lanesCount: 3, minScaledFontPx: 8.86 }),
                baseSvg({ picId: 'p2', lanesCount: 2, minScaledFontPx: 9.6 }),
            ],
        },
        scheme: 'light',
        target: 'report.html',
    });
    assert.deepEqual(
        c1.map((f) => `${f.issueClass}:${f.target}`),
        ['C1:report.html#p3', 'C1:report.html#p2'],
    );
    assert.equal(
        evaluateDomChecks({
            captureData: {
                svgs: [baseSvg({ picId: 'f', classes: ['frame-pic'], frameRowsCount: 2, minScaledFontPx: 10.29 })],
            },
            scheme: 'light',
            target: 'report.html',
        }).length,
        0,
    );
    assert.equal(
        evaluateDomChecks({
            captureData: {
                svgs: [
                    baseSvg({
                        picId: 'compact',
                        viewBox: { x: 0, y: 0, width: 970, height: 485 },
                        contentBounds: { x: 20, y: 10, width: 930, height: 160 },
                    }),
                ],
            },
            scheme: 'light',
            target: 'report.html',
        }).length,
        0,
    );
    assert.ok(
        evaluateDomChecks({
            captureData: {
                svgs: [
                    baseSvg({
                        picId: 'strip',
                        viewBox: { x: 0, y: 0, width: 970, height: 485 },
                        contentBounds: { x: 10, y: 10, width: 950, height: 60 },
                    }),
                ],
            },
            scheme: 'light',
            target: 'report.html',
        }).some((f) => f.issueClass === 'C8'),
    );
    const beforeSvg = baseSvg({ picId: 'pic-before', portRowsCount: 4, edgesCount: 2, portWiresCount: 0 });
    const contextFacts = {
        pictures: [
            { id: 'before', declaresPorts: true, portWired: false },
            { id: 'after', declaresPorts: true, portWired: true },
        ],
    };
    assert.equal(
        evaluateDomChecks({
            captureData: { svgs: [beforeSvg, baseSvg()] },
            scheme: 'light',
            target: 'report.html',
            reportMeta: contextFacts,
        }).length,
        0,
    );
    // Control: rows and an edge with no port-addressed wire anywhere in the report are decorative.
    assert.ok(
        evaluateDomChecks({
            captureData: { svgs: [beforeSvg] },
            scheme: 'light',
            target: 'report.html',
            reportMeta: { pictures: [{ id: 'before', declaresPorts: true, portWired: false }] },
        }).some((f) => f.issueClass === 'C6'),
    );
}

function assertDomGrouping(baseSvg) {
    assert.equal(isEllipsisTruncation('Promis…'), true);
    assert.equal(isEllipsisTruncation('(ReportDocument, …)'), false);

    const bundleSvg = baseSvg({ bundles: [{ label: '2 ports: a, b', itemsCount: 2 }] });
    assert.equal(evaluateDomChecks({ captureData: { svgs: [bundleSvg] }, scheme: 'light' }).length, 0);
    const authoredGroup = evaluateDomChecks({
        captureData: { svgs: [bundleSvg] },
        scheme: 'light',
        reportMeta: { pictures: [{ id: 'pic-after', groupedArrows: true }] },
    });
    assert.equal(authoredGroup.filter((f) => f.issueClass === 'C6').length, 0);
    const yamlC6 = evaluateDomChecks({
        captureData: { svgs: [bundleSvg] },
        scheme: 'light',
        reportMeta: { pictures: [{ id: 'pic-after', level: 'detail' }] },
    });
    assert.equal(yamlC6.filter((f) => f.issueClass === 'C6').length, 1);
}

function assertDomText(baseSvg) {
    const text = (kind, selector, body, ink, scaledFontPx) => ({ kind, selector, text: body, ink, scaledFontPx });
    const c9c11 = evaluateDomChecks({
        captureData: {
            svgs: [baseSvg()],
            texts: [
                text('html', 'table.outcomes-table .outcome-change.fault', 'regressed', [183, 28, 14, 1], 13),
                text('html', 'h2.section-title', 'Overview', [183, 28, 14, 1], 18),
                text('svg', 'svg.pic g.port-row text.pill-t', 'verified-ts', [24, 24, 27, 1], 9.5),
                text('svg', 'svg.pic g.wire text.pill-t', 'verified-ts', [24, 24, 27, 1], 9.5),
            ],
        },
        scheme: 'light',
        target: 'report.html',
    });
    assert.deepEqual(
        c9c11.map((f) => `${f.issueClass}:${f.element}`),
        ['C9:h2.section-title', 'C11:svg.pic g.wire text.pill-t'],
    );
}

function registerDomChecks(test, baseSvg) {
    test('dom-checks enforces C1 lane floors, C5/C6 rules, C9 outcomes vs non-fault red, and C11 pills', () => {
        assertDomFloorsAndContext(baseSvg);
        assertDomGrouping(baseSvg);
        assertDomText(baseSvg);
    });
}

function registerDomSeverityTest(test) {
    test('dom-checks keeps the probe severity: suggestions never fail a page, unmarked violations do', () => {
        const run = (overflowFailures) =>
            evaluateDomChecks({ captureData: { overflowFailures, svgs: [] }, scheme: 'light', target: 'pic' });
        const findings = run([
            { code: 'wire-near-label', detail: 'wire too close (3.0px)', severity: 'suggestion' },
            { code: 'wire-near-label', detail: 'wire too close (0.0px)' },
            { code: 'lane-top-gap', detail: 'lane top gap', severity: 'suggestion' },
            { code: 'lane-empty-void', detail: 'lane void' },
        ]);
        assert.deepEqual(
            findings.map((f) => `${f.issueClass}:${f.severity}`),
            ['C3:suggestion', 'C3:blocking', 'C4:suggestion', 'C4:blocking'],
        );

        const split = filterFindings(findings);
        assert.equal(split.violations.length, 2);
        assert.equal(split.suggestions.length, 2);
    });
}

function registerDomAspectTest(test) {
    test('dom-checks keeps the aspect probe out of wire-crossing findings', () => {
        const findings = evaluateDomChecks({
            captureData: {
                overflowFailures: [{ code: 'aspect-wider-2to1', detail: 'wider than 2:1: 300x100' }],
                svgs: [],
                texts: [],
            },
            scheme: 'light',
            target: 'pic',
        });
        assert.deepEqual(
            findings.filter((f) => f.issueClass === 'C3'),
            [],
        );
    });
}

function registerConversationalTitleTest(test, REPO_ROOT) {
    test('conversational titles match the colon-terminated labels, and the capture-side matcher is the same pattern', () => {
        assert.equal(isConversationalTitle('What happened: calibration rerun'), true);
        assert.equal(isConversationalTitle('Yes, all four are connected'), true);
        assert.equal(isConversationalTitle('Yesterday pipeline overview'), false);
        const captureSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/audit-pages/capture_snapshot.py'), 'utf8');
        const captureRe = String.raw`/^(?:(?:yes|no|here is|as requested|as you asked|we now|v\d+ missed)\b|(?:what happened|result|needs you):)/i;`;
        assert.ok(captureSrc.includes(`const CONVERSATIONAL_RE = ${captureRe}`));
    });
}

module.exports = {
    registerDomChecks,
    registerDomSeverityTest,
    registerDomAspectTest,
    registerConversationalTitleTest,
};
