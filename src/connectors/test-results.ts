// @feature local-source-review

import {
    buildConnectorResult,
    buildContentCheck,
    byteSizeOfRaw,
    capturedLineCountFor,
    capturedPathSet,
    compareRevisions,
    DEFAULT_MAX_INPUT_BYTES,
    makeFailedConnectorResult,
    normalizeSlash,
    notAvailableContentCheck,
    type CaptureContext,
} from './checks';
import type {
    ConnectorChecks,
    ConnectorResult,
    InputCheckEntry,
    IstanbulFileCoverage,
    MissingInputReport,
    TestCaseFact,
    TestFramework,
    TestResultsFacts,
    TestStatus,
    TestSuiteFact,
} from './model';
import type { V8ScriptCoverage } from './runtime';

export type { TestCaseFact, TestFramework, TestResultsFacts, TestStatus, TestSuiteFact };

// @topic external-input-connectors
export interface TestResultsRawInput {
    raw: string | Buffer;
    sourcePath?: string;
    suite?: string;
    revision?: string;
    rootDir?: string;
    /** Optional pre-extracted map from test file path to exercised source file paths. */
    perTestFiles?: Record<string, string[]>;
    /** Optional per-test Istanbul coverage maps (testFile -> coverage-final.json entries). */
    perTestIstanbul?: Record<string, Record<string, IstanbulFileCoverage>>;
    /** Optional per-test V8 coverage entries (testFile -> V8ScriptCoverage[]). */
    perTestV8?: Record<string, V8ScriptCoverage[]>;
}

function resolveRepoPath(
    rawPath: string,
    rootDir: string | undefined,
    known: Set<string>,
    sortedKnown: readonly string[],
): string {
    const clean = normalizeSlash(rawPath).replace(/^file:\/\//, '');
    if (rootDir) {
        const prefix = normalizeSlash(rootDir).replace(/\/+$/, '') + '/';
        if (clean.startsWith(prefix)) return clean.slice(prefix.length);
    }
    const stripped = clean.replace(/^\.\//, '');
    if (known.has(stripped)) return stripped;
    for (const p of sortedKnown) {
        if (clean.endsWith('/' + p)) return p;
    }
    return stripped;
}

function mapJestStatus(status: unknown): TestStatus {
    if (status === 'passed') return 'passed';
    if (status === 'failed') return 'failed';
    return 'skipped';
}

function parseJestResults(
    obj: Record<string, unknown>,
    rootDir: string | undefined,
    known: Set<string>,
    sortedKnown: readonly string[],
): { suites: TestSuiteFact[]; totalDurationMs: number } {
    const rawSuites = obj.testResults as Record<string, unknown>[];
    const suites: TestSuiteFact[] = [];
    let totalDurationMs = 0;

    for (const raw of rawSuites) {
        if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string') {
            throw new Error('Invalid Jest testResult entry');
        }
        const file = resolveRepoPath(raw.name, rootDir, known, sortedKnown);
        const assertions = Array.isArray(raw.assertionResults)
            ? (raw.assertionResults as Record<string, unknown>[])
            : [];
        const tests: TestCaseFact[] = [];
        let passed = 0;
        let failed = 0;
        let skipped = 0;

        for (const a of assertions) {
            if (!a || typeof a !== 'object') continue;
            const status = mapJestStatus(a.status);
            if (status === 'passed') passed++;
            else if (status === 'failed') failed++;
            else skipped++;

            const name =
                typeof a.fullName === 'string' && a.fullName.trim()
                    ? a.fullName
                    : typeof a.title === 'string'
                      ? a.title
                      : 'unnamed test';
            const durationMs =
                typeof a.duration === 'number' && Number.isFinite(a.duration) && a.duration >= 0 ? a.duration : 0;
            const loc =
                a.location && typeof a.location === 'object' ? (a.location as Record<string, unknown>) : undefined;
            const line =
                typeof loc?.line === 'number' && Number.isSafeInteger(loc.line) && loc.line >= 1 ? loc.line : undefined;
            const failureMessages = Array.isArray(a.failureMessages)
                ? a.failureMessages.filter((m): m is string => typeof m === 'string')
                : [];
            tests.push({
                name,
                file,
                ...(line !== undefined ? { line } : {}),
                status,
                durationMs,
                failureMessages,
            });
        }

        if (tests.length === 0 && raw.status === 'failed' && typeof raw.message === 'string' && raw.message.trim()) {
            failed = 1;
            tests.push({
                name: `${file} (suite error)`,
                file,
                status: 'failed',
                durationMs: 0,
                failureMessages: [raw.message],
            });
        }

        const start = typeof raw.startTime === 'number' ? raw.startTime : undefined;
        const end = typeof raw.endTime === 'number' ? raw.endTime : undefined;
        const suiteDuration =
            start !== undefined && end !== undefined && end >= start
                ? end - start
                : tests.reduce((s, t) => s + t.durationMs, 0);
        totalDurationMs += suiteDuration;

        const suiteStatus: TestStatus =
            failed > 0 || raw.status === 'failed' ? 'failed' : passed > 0 ? 'passed' : 'skipped';
        suites.push({
            file,
            status: suiteStatus,
            durationMs: suiteDuration,
            totalTests: tests.length,
            passedTests: passed,
            failedTests: failed,
            skippedTests: skipped,
            tests,
        });
    }

    return { suites, totalDurationMs };
}

function collectPlaywrightTests(
    suite: Record<string, unknown>,
    inheritedFile: string | undefined,
    titlePrefix: string[],
    rootDir: string | undefined,
    known: Set<string>,
    sortedKnown: readonly string[],
    byFile: Map<string, TestCaseFact[]>,
): void {
    const suiteFile = typeof suite.file === 'string' && suite.file ? suite.file : inheritedFile;
    const nextPrefix =
        typeof suite.title === 'string' && suite.title && suite.title !== suiteFile
            ? [...titlePrefix, suite.title]
            : titlePrefix;

    if (Array.isArray(suite.specs)) {
        for (const rawSpec of suite.specs as Record<string, unknown>[]) {
            if (!rawSpec || typeof rawSpec !== 'object') continue;
            const rawFile = (typeof rawSpec.file === 'string' && rawSpec.file ? rawSpec.file : suiteFile) ?? 'unknown';
            const file = resolveRepoPath(rawFile, rootDir, known, sortedKnown);
            const specLine =
                typeof rawSpec.line === 'number' && Number.isSafeInteger(rawSpec.line) && rawSpec.line >= 1
                    ? rawSpec.line
                    : undefined;
            const specTitle = typeof rawSpec.title === 'string' ? rawSpec.title : 'unnamed spec';
            const fullName = [...nextPrefix, specTitle].join(' > ');

            const pwTests = Array.isArray(rawSpec.tests) ? (rawSpec.tests as Record<string, unknown>[]) : [];
            for (const pwTest of pwTests) {
                if (!pwTest || typeof pwTest !== 'object') continue;
                const projectName =
                    typeof pwTest.projectName === 'string' && pwTest.projectName ? ` [${pwTest.projectName}]` : '';
                const results = Array.isArray(pwTest.results) ? (pwTest.results as Record<string, unknown>[]) : [];
                let durationMs = 0;
                const failureMessages: string[] = [];
                let errorLine: number | undefined;
                for (const res of results) {
                    if (!res || typeof res !== 'object') continue;
                    if (typeof res.duration === 'number' && Number.isFinite(res.duration) && res.duration >= 0) {
                        durationMs += res.duration;
                    }
                    const err =
                        res.error && typeof res.error === 'object' ? (res.error as Record<string, unknown>) : undefined;
                    if (typeof err?.message === 'string') failureMessages.push(err.message);
                    const loc =
                        err?.location && typeof err.location === 'object'
                            ? (err.location as Record<string, unknown>)
                            : undefined;
                    if (
                        errorLine === undefined &&
                        typeof loc?.line === 'number' &&
                        Number.isSafeInteger(loc.line) &&
                        loc.line >= 1
                    ) {
                        errorLine = loc.line;
                    }
                    if (Array.isArray(res.errors)) {
                        for (const e of res.errors as Record<string, unknown>[]) {
                            if (typeof e?.message === 'string' && !failureMessages.includes(e.message)) {
                                failureMessages.push(e.message);
                            }
                        }
                    }
                }
                const status: TestStatus =
                    pwTest.status === 'unexpected' ? 'failed' : pwTest.status === 'skipped' ? 'skipped' : 'passed';

                const list = byFile.get(file) ?? [];
                list.push({
                    name: `${fullName}${projectName}`,
                    file,
                    ...(specLine !== undefined || errorLine !== undefined ? { line: errorLine ?? specLine } : {}),
                    status,
                    durationMs,
                    failureMessages: status === 'failed' ? failureMessages : [],
                });
                byFile.set(file, list);
            }
        }
    }

    if (Array.isArray(suite.suites)) {
        for (const child of suite.suites as Record<string, unknown>[]) {
            if (child && typeof child === 'object') {
                collectPlaywrightTests(child, suiteFile, nextPrefix, rootDir, known, sortedKnown, byFile);
            }
        }
    }
}

function parsePlaywrightResults(
    obj: Record<string, unknown>,
    explicitRootDir: string | undefined,
    known: Set<string>,
    sortedKnown: readonly string[],
): { suites: TestSuiteFact[]; totalDurationMs: number } {
    const cfg = obj.config && typeof obj.config === 'object' ? (obj.config as Record<string, unknown>) : undefined;
    const rootDir = explicitRootDir ?? (typeof cfg?.rootDir === 'string' ? cfg.rootDir : undefined);
    const byFile = new Map<string, TestCaseFact[]>();

    for (const suite of obj.suites as Record<string, unknown>[]) {
        if (!suite || typeof suite !== 'object') throw new Error('Invalid Playwright suite entry');
        collectPlaywrightTests(suite, undefined, [], rootDir, known, sortedKnown, byFile);
    }

    const suites: TestSuiteFact[] = [];
    let sumDuration = 0;
    for (const [file, tests] of [...byFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        let passed = 0;
        let failed = 0;
        let skipped = 0;
        let durationMs = 0;
        for (const t of tests) {
            durationMs += t.durationMs;
            if (t.status === 'passed') passed++;
            else if (t.status === 'failed') failed++;
            else skipped++;
        }
        sumDuration += durationMs;
        suites.push({
            file,
            status: failed > 0 ? 'failed' : passed > 0 ? 'passed' : 'skipped',
            durationMs,
            totalTests: tests.length,
            passedTests: passed,
            failedTests: failed,
            skippedTests: skipped,
            tests,
        });
    }

    const stats = obj.stats && typeof obj.stats === 'object' ? (obj.stats as Record<string, unknown>) : undefined;
    const totalDurationMs =
        typeof stats?.duration === 'number' && Number.isFinite(stats.duration) && stats.duration >= 0
            ? stats.duration
            : sumDuration;
    return { suites, totalDurationMs };
}

function buildTestToFilesMap(
    input: TestResultsRawInput,
    rootDir: string | undefined,
    known: Set<string>,
    sortedKnown: readonly string[],
): { mappingAvailable: boolean; testToFiles: Record<string, string[]> } {
    const out = new Map<string, Set<string>>();
    let hasSource = false;

    const addPair = (rawTest: string, rawTarget: string) => {
        const t = resolveRepoPath(rawTest, rootDir, known, sortedKnown);
        const f = resolveRepoPath(rawTarget, rootDir, known, sortedKnown);
        if (!t || !f || f.includes('node_modules/')) return;
        let set = out.get(t);
        if (!set) {
            set = new Set<string>();
            out.set(t, set);
        }
        set.add(f);
    };

    if (input.perTestFiles) {
        hasSource = true;
        for (const [testFile, targets] of Object.entries(input.perTestFiles)) {
            for (const target of targets) addPair(testFile, target);
        }
    }

    if (input.perTestIstanbul) {
        hasSource = true;
        for (const [testFile, cov] of Object.entries(input.perTestIstanbul)) {
            for (const [rawKey, entry] of Object.entries(cov)) {
                if (!entry || typeof entry !== 'object') continue;
                const sVals = Object.values(entry.s ?? {});
                const fVals = Object.values(entry.f ?? {});
                const hit = sVals.some((n) => n > 0) || fVals.some((n) => n > 0);
                if (!hit) continue;
                addPair(testFile, typeof entry.path === 'string' && entry.path ? entry.path : rawKey);
            }
        }
    }

    if (input.perTestV8) {
        hasSource = true;
        for (const [testFile, scripts] of Object.entries(input.perTestV8)) {
            for (const s of scripts) {
                if (!s.url || s.url.startsWith('node:') || s.url.includes('node_modules/')) continue;
                const executed = s.functions.some((fn) => fn.ranges.some((r) => r.count > 0));
                if (executed) addPair(testFile, s.url);
            }
        }
    }

    const testToFiles: Record<string, string[]> = {};
    for (const [t, files] of [...out.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        testToFiles[t] = [...files].sort();
    }
    return { mappingAvailable: hasSource, testToFiles };
}

function checkTestResultsContent(
    suites: readonly TestSuiteFact[],
    testToFiles: Record<string, string[]>,
    context?: CaptureContext,
): ConnectorChecks['content'] {
    const known = capturedPathSet(context);
    if (!known.size) return notAvailableContentCheck();

    const maxLinesByFile = new Map<string, number>();
    const pathsToCheck = new Set<string>();
    for (const suite of suites) {
        pathsToCheck.add(suite.file);
        for (const tc of suite.tests) {
            if (tc.line !== undefined) {
                maxLinesByFile.set(suite.file, Math.max(maxLinesByFile.get(suite.file) ?? 0, tc.line));
            }
        }
    }
    for (const [testFile, exercised] of Object.entries(testToFiles)) {
        pathsToCheck.add(testFile);
        for (const f of exercised) pathsToCheck.add(f);
    }

    if (!pathsToCheck.size) return notAvailableContentCheck();
    let matchedFiles = 0;
    const mismatchedFiles: string[] = [];
    const missingFromCapture: string[] = [];

    for (const p of pathsToCheck) {
        if (!known.has(p)) {
            missingFromCapture.push(p);
            continue;
        }
        const maxLine = maxLinesByFile.get(p);
        const lineCount = capturedLineCountFor(p, context);
        if (maxLine !== undefined && lineCount !== undefined && maxLine > lineCount) {
            mismatchedFiles.push(p);
            continue;
        }
        matchedFiles++;
    }

    return buildContentCheck({
        kind: 'path-and-line-bounds',
        matchedFiles,
        mappedFiles: pathsToCheck.size,
        mismatchedFiles,
        missingFromCapture,
    });
}

// @topic external-input-connectors
export function parseTestResults(
    input: TestResultsRawInput | string | Buffer,
    context?: CaptureContext,
): ConnectorResult<TestResultsFacts> {
    const normalized: TestResultsRawInput =
        typeof input === 'string' || Buffer.isBuffer(input) ? { raw: input } : input;
    const bytes = byteSizeOfRaw(normalized.raw);
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;

    const fail = (
        schema: 'too-large' | 'unknown-format',
        reason: 'too-large' | 'unknown-format',
        detail: string,
    ): ConnectorResult<TestResultsFacts> =>
        makeFailedConnectorResult({
            connectorId: 'test-results',
            kind: 'test-results',
            path: normalized.sourcePath,
            suite: normalized.suite,
            presence: 'present',
            schema,
            reason,
            impact: 'Test durations, failures, and test-to-file mappings are omitted.',
            detail,
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });

    if (bytes > cap) {
        return fail('too-large', 'too-large', `Test results file (${bytes} bytes) exceeds ${cap} byte cap.`);
    }

    let parsed: unknown;
    try {
        const text = typeof normalized.raw === 'string' ? normalized.raw : normalized.raw.toString('utf8');
        parsed = JSON.parse(text);
    } catch (error) {
        return fail('unknown-format', 'unknown-format', error instanceof Error ? error.message : String(error));
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fail(
            'unknown-format',
            'unknown-format',
            'Test results JSON must be a Jest or Playwright report object.',
        );
    }

    const obj = parsed as Record<string, unknown>;
    let framework: TestFramework;
    if (Array.isArray(obj.testResults)) {
        framework = 'jest';
    } else if (Array.isArray(obj.suites) && ('config' in obj || 'stats' in obj || 'errors' in obj)) {
        framework = 'playwright';
    } else {
        return fail(
            'unknown-format',
            'unknown-format',
            'Unrecognized test report shape (expected Jest testResults or Playwright suites).',
        );
    }

    const known = capturedPathSet(context);
    const sortedKnown = [...known].sort((a, b) => b.length - a.length);

    let extracted: { suites: TestSuiteFact[]; totalDurationMs: number };
    try {
        extracted =
            framework === 'jest'
                ? parseJestResults(obj, normalized.rootDir, known, sortedKnown)
                : parsePlaywrightResults(obj, normalized.rootDir, known, sortedKnown);
    } catch (error) {
        return fail('unknown-format', 'unknown-format', error instanceof Error ? error.message : String(error));
    }

    const cfg = obj.config && typeof obj.config === 'object' ? (obj.config as Record<string, unknown>) : undefined;
    const effectiveRootDir = normalized.rootDir ?? (typeof cfg?.rootDir === 'string' ? cfg.rootDir : undefined);
    const { mappingAvailable, testToFiles } = buildTestToFilesMap(normalized, effectiveRootDir, known, sortedKnown);
    const failures: TestCaseFact[] = [];
    let totalTests = 0;
    let passedTests = 0;
    let failedTests = 0;
    let skippedTests = 0;

    for (const suite of extracted.suites) {
        totalTests += suite.totalTests;
        passedTests += suite.passedTests;
        failedTests += suite.failedTests;
        skippedTests += suite.skippedTests;
        if (mappingAvailable) {
            suite.exercisedFiles = testToFiles[suite.file] ?? [];
        }
        for (const tc of suite.tests) {
            if (tc.status === 'failed') failures.push(tc);
        }
    }

    const inputEntries: InputCheckEntry[] = [
        {
            kind: framework === 'jest' ? 'jest-json' : 'playwright-json',
            ...(normalized.sourcePath ? { path: normalized.sourcePath } : {}),
            ...(normalized.suite ? { suite: normalized.suite } : {}),
            presence: 'present',
            schema: 'accepted',
            bytes,
        },
    ];
    const missingInputs: MissingInputReport[] = [];
    if (!mappingAvailable) {
        missingInputs.push({
            kind: 'test-file-coverage',
            reason: 'missing',
            impact: 'Per-test source file mapping is unavailable (testToFiles omitted).',
        });
    }

    const docRevision = typeof obj.revision === 'string' ? obj.revision : undefined;
    const checks: ConnectorChecks = {
        revision: compareRevisions({
            expectedRevision: context?.headRevision,
            declaredRevision: normalized.revision,
            embeddedRevision: docRevision,
            expectedSide: context?.revisionSide,
        }),
        content: checkTestResultsContent(extracted.suites, testToFiles, context),
        presence: 'present',
        schema: 'accepted',
        inputs: inputEntries,
        missingInputs,
    };

    const facts: TestResultsFacts = {
        schemaVersion: 1,
        framework,
        totalDurationMs: extracted.totalDurationMs,
        totalSuites: extracted.suites.length,
        totalTests,
        passedTests,
        failedTests,
        skippedTests,
        mappingAvailable,
        suites: extracted.suites,
        failures,
        testToFiles,
    };
    return buildConnectorResult('test-results', facts, checks);
}

export const testResultsConnector = {
    id: 'test-results',
    version: 1 as const,
    kinds: ['test-results', 'jest-json', 'playwright-json'] as const,
    parse: parseTestResults,
};
