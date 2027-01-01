const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    validateConnectorResult,
    validateInputsManifest,
    validateRuntimeManifest,
} = require('../dist/connectors/validate');
const { validateRuntimeFacts } = require('../dist/runtime/validate');
const { PICTURE_REGISTRY, describeViewEntry, renderViewPicture } = require('../dist/pictures/render');
const { validateViewRegistryDescriptor } = require('../dist/pictures/validate');

function readFixture(name) {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
}

function assertRuntimeManifestCases(manifestFixture) {
    const validatedManifest = validateRuntimeManifest(manifestFixture);
    assert.deepEqual(JSON.parse(JSON.stringify(validatedManifest)), manifestFixture);

    const minimalManifest = validateRuntimeManifest({
        schemaVersion: 1,
        cpuProfilePath: 'run.cpuprofile',
        bundles: [{ bundlePath: 'app.js' }],
    });
    assert.equal(minimalManifest.revision, undefined);
    assert.equal(minimalManifest.coveragePath, undefined);

    assert.throws(
        () => validateRuntimeManifest({ ...manifestFixture, extraField: true }),
        /Unknown runtimeManifest key: extraField/,
    );
    assert.throws(() => validateRuntimeManifest({ ...manifestFixture, cpuProfilePath: '' }), /nonempty string/);

    const inputsManifest = validateInputsManifest({
        schemaVersion: 1,
        revision: '3af17adbd',
        inputs: [
            {
                kind: 'istanbul-coverage',
                path: 'coverage-final.json',
                sha256: 'abcd1234',
                revision: '3af17adbd',
            },
        ],
    });
    assert.equal(inputsManifest.inputs.length, 1);
    assert.throws(
        () => validateInputsManifest({ schemaVersion: 1, inputs: [{ kind: 'istanbul-coverage', path: 'c.json' }] }),
        /sha256 must be a nonempty string/,
    );
}

function assertAcceptedConnectorResultCases(resultFixture) {
    const validatedResult = validateConnectorResult(resultFixture, validateRuntimeFacts);
    assert.deepEqual(JSON.parse(JSON.stringify(validatedResult)), resultFixture);

    for (const [status, extra] of [
        ['matched', { expectedRevision: '3af17adbd', actualRevision: '3af17ad' }],
        ['mismatch', { expectedRevision: '3af17adbd', actualRevision: 'deadbeef' }],
        ['unchecked', { actualRevision: '3af17adbd' }],
        ['missing', { expectedRevision: '3af17adbd' }],
    ]) {
        const res = validateConnectorResult({
            ...resultFixture,
            checks: { ...resultFixture.checks, revision: { status, ...extra } },
        });
        assert.equal(res.checks.revision.status, status);
    }

    const istanbulWeakCheck = validateConnectorResult({
        schemaVersion: 1,
        connectorId: 'istanbul-coverage',
        facts: null,
        checks: {
            revision: { status: 'missing', expectedRevision: '3af17adbd' },
            content: { status: 'mismatch', kind: 'path-and-line-bounds', matchedFiles: 8, mappedFiles: 10 },
            presence: 'missing',
            schema: 'accepted',
            inputs: [{ kind: 'istanbul-coverage', path: 'coverage-final.json', presence: 'missing' }],
            missingInputs: [
                {
                    kind: 'istanbul-coverage',
                    path: 'coverage-final.json',
                    reason: 'missing',
                    impact: 'Coverage view omits hit counts and states coverage missing.',
                },
            ],
        },
        statusLines: ['Coverage: coverage missing.'],
    });
    assert.equal(istanbulWeakCheck.facts, null);

    const noContentCheck = validateConnectorResult({
        ...resultFixture,
        checks: {
            ...resultFixture.checks,
            content: { status: 'not-available', kind: 'not-available', matchedFiles: 0, mappedFiles: 0 },
        },
    });
    assert.equal(noContentCheck.checks.content.status, 'not-available');
}

function assertRejectedConnectorResultCases(resultFixture) {
    assert.throws(
        () =>
            validateConnectorResult({
                ...resultFixture,
                checks: {
                    ...resultFixture.checks,
                    revision: { status: 'matched', expectedRevision: '3af17adbd', actualRevision: 'deadbeef' },
                },
            }),
        /status 'matched' contradicts/,
    );
    assert.throws(
        () =>
            validateConnectorResult({
                ...resultFixture,
                checks: {
                    ...resultFixture.checks,
                    revision: { status: 'mismatch', expectedRevision: '3af17adbd', actualRevision: '3af17adbd' },
                },
            }),
        /status 'mismatch' contradicts/,
    );
    assert.throws(
        () =>
            validateConnectorResult({
                ...resultFixture,
                checks: {
                    ...resultFixture.checks,
                    revision: { status: 'missing', actualRevision: '3af17adbd' },
                },
            }),
        /actualRevision must be omitted when status is 'missing'/,
    );
    assert.throws(
        () =>
            validateConnectorResult({
                ...resultFixture,
                checks: {
                    ...resultFixture.checks,
                    content: { status: 'matched', kind: 'embedded-source', matchedFiles: 10, mappedFiles: 12 },
                },
            }),
        /requires matchedFiles === mappedFiles/,
    );
    assert.throws(
        () =>
            validateConnectorResult({
                ...resultFixture,
                checks: {
                    ...resultFixture.checks,
                    content: { status: 'not-available', kind: 'embedded-source', matchedFiles: 0, mappedFiles: 0 },
                },
            }),
        /requires kind 'not-available'/,
    );
}

test('connector result and runtime.json manifest validators accept fixtures and enforce check invariants', () => {
    const manifestFixture = readFixture('runtime-manifest.json');
    assertRuntimeManifestCases(manifestFixture);

    const resultFixture = readFixture('connector-result.json');
    assertAcceptedConnectorResultCases(resultFixture);
    assertRejectedConnectorResultCases(resultFixture);
});

test('runtime facts validator accepts fixture and coverage-missing mode and rejects invalid shares or calls', () => {
    const factsFixture = readFixture('runtime-facts.json');
    const validated = validateRuntimeFacts(factsFixture);
    assert.deepEqual(JSON.parse(JSON.stringify(validated)), factsFixture);

    const noCoverageFacts = validateRuntimeFacts({
        ...factsFixture,
        coverageMissing: true,
        routes: factsFixture.routes.map((r) => ({ ...r, calls: null })),
        folders: factsFixture.folders.map((f) => ({ ...f, calls: null })),
        filePairs: factsFixture.filePairs.map((fp) => ({ ...fp, calls: null })),
    });
    assert.equal(noCoverageFacts.coverageMissing, true);
    assert.equal(noCoverageFacts.routes[0].calls, null);

    assert.throws(
        () => validateRuntimeFacts({ ...factsFixture, coverageMissing: true }),
        /must be null when coverageMissing is true/,
    );
    assert.throws(
        () =>
            validateRuntimeFacts({
                ...factsFixture,
                routes: [{ ...factsFixture.routes[0], share: 1.2 }],
            }),
        /finite number in \[0, 1\]/,
    );
    assert.throws(
        () =>
            validateRuntimeFacts({
                ...factsFixture,
                folders: [{ ...factsFixture.folders[0], selfMs: -1 }],
            }),
        /finite number in \[0, Infinity\]/,
    );
    assert.throws(() => validateRuntimeFacts({ ...factsFixture, extra: 1 }), /Unknown runtimeFacts key: extra/);
});

test('view registry entry supports text-and-cards-only views and rejects inconsistent picture metadata', () => {
    const entryFixture = readFixture('view-registry-entry.json');
    const validatedDescriptor = validateViewRegistryDescriptor(entryFixture);
    assert.deepEqual(JSON.parse(JSON.stringify(validatedDescriptor)), entryFixture);

    for (const viewId of Object.keys(PICTURE_REGISTRY)) {
        const desc = describeViewEntry(PICTURE_REGISTRY[viewId]);
        const checked = validateViewRegistryDescriptor(desc);
        assert.equal(checked.id, viewId);
        assert.equal(checked.defaultOutput, 'text');
        assert.equal(checked.hasPicture, viewId !== 'runtime-routes' && viewId !== 'runtime-delta');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(describeViewEntry(PICTURE_REGISTRY['runtime-routes']))), entryFixture);

    const textOnlyId = 'runtime-routes-contract-test';
    PICTURE_REGISTRY[textOnlyId] = {
        id: textOnlyId,
        description: entryFixture.description,
        defaultOutput: 'text',
        hasText: true,
        hasCards: true,
        techniques: {},
        interactiveTab: 'radial',
    };
    try {
        const projected = validateViewRegistryDescriptor(describeViewEntry(PICTURE_REGISTRY[textOnlyId]));
        assert.equal(projected.hasPicture, false);
        assert.deepEqual(projected.techniques, []);
        assert.throws(
            () => renderViewPicture(textOnlyId, {}),
            /View runtime-routes-contract-test has no picture renderer/,
        );
    } finally {
        delete PICTURE_REGISTRY[textOnlyId];
    }

    assert.throws(
        () => validateViewRegistryDescriptor({ ...entryFixture, defaultTechnique: 'board' }),
        /hasPicture=false cannot define techniques or defaultTechnique/,
    );
    assert.throws(
        () => validateViewRegistryDescriptor({ ...entryFixture, hasPicture: true, techniques: [] }),
        /hasPicture=true must define at least one technique/,
    );
    assert.throws(
        () =>
            validateViewRegistryDescriptor({
                ...entryFixture,
                hasPicture: true,
                techniques: ['board'],
                defaultTechnique: 'missing',
            }),
        /requires defaultTechnique in techniques/,
    );
    assert.throws(
        () => validateViewRegistryDescriptor({ ...entryFixture, hasText: false, hasCards: false }),
        /must support at least text or cards/,
    );
});
