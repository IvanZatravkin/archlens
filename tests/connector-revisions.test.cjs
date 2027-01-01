const { test } = require('node:test');
const assert = require('node:assert/strict');

const { compareRevisions, enforceRevisionMatch, formatRevisionStatusLine } = require('../dist/connectors/checks');
const { validateConnectorChecks, validateConnectorResult } = require('../dist/connectors/validate');
const { parseGates } = require('../dist/connectors/gates');
const { parseTraceSpans } = require('../dist/connectors/trace-spans');
const { parseTestResults } = require('../dist/connectors/test-results');
const { parseIstanbulCoverage } = require('../dist/connectors/istanbul-coverage');
const { parseGpuFrame } = require('../dist/connectors/gpu-frame');
const { parseAuthoredDiagram } = require('../dist/connectors/authored-diagrams');
const { parseGitHistory } = require('../dist/connectors/git-history');

function assertValidRevisionCheck(rev) {
    validateConnectorChecks({
        revision: rev,
        content: { status: 'not-available', kind: 'not-available', matchedFiles: 0, mappedFiles: 0 },
        presence: 'present',
        schema: 'accepted',
        inputs: [{ kind: 'gates', presence: 'present', schema: 'accepted' }],
        missingInputs: [],
    });
}

test('compareRevisions rejects declared/embedded conflicts in every direction and stays valid for validateConnectorChecks', () => {
    const cases = [
        {
            name: 'current manifest over stale embedded',
            input: {
                expectedRevision: '1111111aaaa',
                declaredRevision: '1111111aaaa',
                embeddedRevision: '2222222bbbb',
            },
            actual: '2222222bbbb',
            detailRe: /embedded revision 2222222bbbb conflicts with declared revision 1111111aaaa/,
            lineRe: /^Revision: mismatch \(2222222bbbb does not match capture head 1111111aaaa\)\. embedded revision 2222222bbbb conflicts with declared revision 1111111aaaa\.$/,
        },
        {
            name: 'stale manifest over current embedded',
            input: {
                expectedRevision: '1111111aaaa',
                declaredRevision: '2222222bbbb',
                embeddedRevision: '1111111aaaa',
                expectedSide: 'base',
            },
            actual: '2222222bbbb',
            detailRe: /declared revision 2222222bbbb conflicts with embedded revision 1111111aaaa/,
            lineRe: /^Revision: mismatch \(2222222bbbb does not match capture base 1111111aaaa\)\. declared revision 2222222bbbb conflicts with embedded revision 1111111aaaa\.$/,
        },
        {
            name: 'both differ from capture and each other',
            input: {
                expectedRevision: '3333333cccc',
                declaredRevision: '2222222bbbb',
                embeddedRevision: '1111111aaaa',
                expectedSide: 'base',
            },
            actual: '2222222bbbb',
            detailRe: /declared revision 2222222bbbb also conflicts with embedded revision 1111111aaaa/,
            lineRe: /^Revision: mismatch \(2222222bbbb does not match capture base 3333333cccc\)\. declared revision 2222222bbbb also conflicts with embedded revision 1111111aaaa\.$/,
        },
        {
            name: 'no capture revision with conflicting claims',
            input: {
                declaredRevision: '1111111aaaa',
                embeddedRevision: '2222222bbbb',
            },
            actual: '2222222bbbb',
            detailRe: /declared revision 1111111aaaa conflicts with embedded revision 2222222bbbb/,
            lineRe: /^Revision: mismatch \(declared revision 1111111aaaa conflicts with embedded revision 2222222bbbb\)\.$/,
        },
        {
            name: 'divergent extensions of a short capture revision',
            input: {
                expectedRevision: 'abc1234',
                declaredRevision: 'abc12345',
                embeddedRevision: 'abc12349',
            },
            actual: 'abc12345',
            detailRe:
                /declared revision abc12345 conflicts with embedded revision abc12349 \(capture head is abc1234\)/,
            lineRe: /^Revision: mismatch \(declared revision abc12345 conflicts with embedded revision abc12349 \(capture head is abc1234\)\)\.$/,
        },
    ];

    for (const c of cases) {
        const rev = compareRevisions(c.input);
        assertValidRevisionCheck(rev);
        assert.equal(rev.status, 'mismatch', c.name);
        assert.equal(rev.actualRevision, c.actual, c.name);
        assert.match(rev.detail, c.detailRe, c.name);
        assert.match(formatRevisionStatusLine(rev), c.lineRe, c.name);
        assert.throws(() => enforceRevisionMatch('test', rev, false), c.detailRe, c.name);
        assert.doesNotThrow(() => enforceRevisionMatch('test', rev, true), c.name);
    }

    const matched = compareRevisions({
        expectedRevision: 'abc1234def',
        declaredRevision: 'abc1234def',
        embeddedRevision: 'abc1234',
    });
    assertValidRevisionCheck(matched);
    assert.equal(matched.status, 'matched');
});

test('connector parsers compare declared and embedded revisions instead of masking stale evidence', () => {
    const captureRev = 'aaaa11112222';
    const staleRev = 'bbbb33334444';

    const parsers = [
        {
            id: 'gates',
            parse: parseGates,
            raw: JSON.stringify({
                schemaVersion: 1,
                revision: staleRev,
                gates: [{ id: 'g1', passed: true }],
            }),
            hasFactsRevision: true,
        },
        {
            id: 'trace-spans',
            parse: parseTraceSpans,
            raw: JSON.stringify({
                displayTimeUnit: 'ms',
                metadata: { revision: staleRev },
                traceEvents: [{ ph: 'X', pid: 1, tid: 1, name: 'step', ts: 0, dur: 10 }],
            }),
            hasFactsRevision: true,
        },
        {
            id: 'test-results',
            parse: parseTestResults,
            raw: JSON.stringify({
                revision: staleRev,
                testResults: [],
            }),
            hasFactsRevision: false,
        },
        {
            id: 'istanbul-coverage-metadata',
            parse: parseIstanbulCoverage,
            raw: JSON.stringify({
                revision: staleRev,
                'src/a.ts': { path: 'src/a.ts', s: { 0: 1 } },
            }),
            hasFactsRevision: false,
        },
        {
            id: 'istanbul-coverage-path',
            parse: parseIstanbulCoverage,
            raw: JSON.stringify({
                'src/a.ts': { path: 'src/a.ts', s: { 0: 1 } },
            }),
            sourcePath: `cov-${staleRev}/coverage-final.json`,
            hasFactsRevision: false,
        },
        {
            id: 'gpu-frame',
            parse: parseGpuFrame,
            raw: JSON.stringify({
                schemaVersion: 1,
                revision: staleRev,
                backend: 'webgpu',
                scope: 'partial',
                scenario: { fixture: 'smoke' },
                measured: { passCounts: true, timestamps: false, resourceAccesses: false },
                passes: [
                    {
                        id: 'p1',
                        kind: 'render-pass',
                        recordedOps: 1,
                        encodedPasses: 1,
                        anchor: { file: 'src/pass.rs', line: 1 },
                    },
                ],
            }),
            hasFactsRevision: true,
        },
        {
            id: 'git-history',
            parse: parseGitHistory,
            raw: JSON.stringify({
                schemaVersion: 1,
                base: '0000000',
                head: staleRev,
                policy: 'first-parent',
                unit: 'commit',
                events: [],
                complete: true,
                structuralComplete: false,
                broadThreshold: 80,
                limitations: [],
            }),
            hasFactsRevision: false,
        },
    ];

    for (const p of parsers) {
        const res = p.parse(
            {
                raw: p.raw,
                ...(p.sourcePath ? { sourcePath: p.sourcePath } : {}),
                revision: captureRev,
            },
            { headRevision: captureRev },
        );
        validateConnectorResult(res);
        assert.equal(res.checks.revision.status, 'mismatch', p.id);
        assert.equal(res.checks.revision.actualRevision, staleRev, p.id);
        assert.match(res.checks.revision.detail, new RegExp(captureRev), p.id);
        assert.match(res.checks.revision.detail, new RegExp(staleRev), p.id);
        assert.match(
            res.statusLines[0],
            new RegExp(`^Revision: mismatch \\(${staleRev} does not match capture head ${captureRev}\\)`),
            p.id,
        );
        assert.throws(() => enforceRevisionMatch(p.id, res.checks.revision, false), new RegExp(staleRev), p.id);
        if (p.hasFactsRevision) {
            assert.equal(res.facts.revision, staleRev, p.id);
        }
    }

    // Reverse conflict: stale manifest over matching embedded evidence.
    const reverseGates = parseGates(
        {
            raw: JSON.stringify({
                schemaVersion: 1,
                revision: captureRev,
                gates: [{ id: 'g1', passed: true }],
            }),
            revision: staleRev,
        },
        { headRevision: captureRev },
    );
    validateConnectorResult(reverseGates);
    assert.equal(reverseGates.checks.revision.status, 'mismatch');
    assert.equal(reverseGates.checks.revision.actualRevision, staleRev);
    assert.equal(reverseGates.facts.revision, captureRev);
    assert.match(
        reverseGates.statusLines[0],
        /declared revision bbbb33334444 conflicts with embedded revision aaaa11112222/,
    );

    // Trace metadata fallback still matches when no manifest revision is declared.
    const traceFallback = parseTraceSpans(
        {
            raw: JSON.stringify({
                displayTimeUnit: 'ms',
                metadata: { revision: 'abc1234' },
                traceEvents: [{ ph: 'X', pid: 1, tid: 1, name: 'step', ts: 0, dur: 10 }],
            }),
        },
        { headRevision: 'abc1234def5678' },
    );
    validateConnectorResult(traceFallback);
    assert.equal(traceFallback.checks.revision.status, 'matched');
});

test('istanbul-coverage, authored-diagrams, and git-history report base side on accepted and failure paths', () => {
    const baseRev = '11112222';
    const staleRev = 'deadbeef';
    const ctx = { headRevision: baseRev, revisionSide: 'base' };
    const tinyCtx = { headRevision: baseRev, revisionSide: 'base', maxFileBytes: 4 };

    const checks = [
        [
            'istanbul-coverage accepted',
            parseIstanbulCoverage(
                { raw: JSON.stringify({ 'src/a.ts': { path: 'src/a.ts', s: { 0: 1 } } }), revision: staleRev },
                ctx,
            ),
        ],
        ['istanbul-coverage too-large', parseIstanbulCoverage({ raw: '{"src/a.ts":{}}', revision: staleRev }, tinyCtx)],
        ['istanbul-coverage unknown-format', parseIstanbulCoverage({ raw: '{not-json', revision: staleRev }, ctx)],
        [
            'authored-diagrams accepted',
            parseAuthoredDiagram({ path: 'd.links.yaml', raw: 'diagram: d.svg\nboxes: []\n', revision: staleRev }, ctx),
        ],
        [
            'authored-diagrams too-large',
            parseAuthoredDiagram({ path: 'd.links.yaml', raw: 'diagram: d.svg\n', revision: staleRev }, tinyCtx),
        ],
        [
            'authored-diagrams unknown-format',
            parseAuthoredDiagram({ path: 'd.links.yaml', raw: '[]\n', revision: staleRev }, ctx),
        ],
        [
            'git-history accepted',
            parseGitHistory(
                {
                    raw: JSON.stringify({
                        schemaVersion: 1,
                        base: '0000000',
                        head: staleRev,
                        policy: 'first-parent',
                        unit: 'commit',
                        events: [],
                        complete: true,
                        structuralComplete: false,
                        broadThreshold: 80,
                        limitations: [],
                    }),
                },
                ctx,
            ),
        ],
        ['git-history too-large', parseGitHistory({ raw: '{"schemaVersion":1}', revision: staleRev }, tinyCtx)],
        ['git-history unknown-format', parseGitHistory({ raw: '{not-json', revision: staleRev }, ctx)],
    ];

    for (const [label, res] of checks) {
        validateConnectorResult(res);
        assert.equal(res.checks.revision.status, 'mismatch', label);
        assert.equal(res.checks.revision.expectedSide, 'base', label);
        assert.match(
            res.statusLines[0],
            /^Revision: mismatch \(deadbeef does not match capture base 11112222\)\./,
            label,
        );
    }
});
