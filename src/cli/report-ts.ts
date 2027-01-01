#!/usr/bin/env node
// @feature checked-change-reports

import fs from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { assertCacheDirectoryOutsideRoots } from 'arch-engine/snapshot';
import { parseDataOnlyConfig, validateConfig } from '../core/config';
import type { Config } from '../core/model';
import { mergeBase, resolveRevision } from '../core/snapshots';
import { readFileCapped } from '../connectors/host';
import {
    reportQueryAnchorSides,
    sideHasRustSources,
    sideHasWgslSources,
    sideTreeSitterLanguages,
    type ReportCheckOptions,
} from '../report/engine-anchor';
import { renderFactsText, reportFacts } from '../report/facts';
import { parseReportFile, REPORT_MAX_INPUT_BYTES } from '../report/file';
import { renderReportPages } from '../report/html';
import {
    SYNTACTIC_LANGUAGES,
    SYNTACTIC_LANGUAGE_LABELS,
    type ReportDocument,
    type ReportResult,
} from '../report/model';
import { resolveReport } from '../report/resolve';
import { renderFindingsText, renderReportText, formatStrictArrowSummary } from '../report/text';
import { assembleReviewBundle, attachMeasuredInputs } from '../review/assemble';
import type { ReviewViewsData } from '../review/model';
import { readReviewReport } from '../review/stored';
import { attachRuntime, buildReportCaptureContext } from '../runtime/join';
import { getRustParser } from '../rust/modules';
import {
    bundleCacheKey,
    collectAnalysedTargetRoots,
    createCacheRunStats,
    recordDeferredStoreCache,
    formatCacheSummary,
    openWrappedStoreCache,
    pruneCache,
    readCachedBundle,
    readCachedFacts,
    resolveCacheLayout,
    touchCachedBundle,
    writeCachedBundle,
    writeCachedFacts,
    type CacheLayout,
    type CacheRunStats,
} from './cache';
import { captureGitRevisions } from './capture';
import { loadCliBundleInputs } from './inputs';
import { canAnalyzeSidesInParallel, startReviewAnalysisWorkers } from './review-workers';
import { preloadTreeSitterRuntimes } from './tree-sitter-loader';
import { getRustParserKey, getWgslParser } from './wgsl-loader';
import { createPhaseReporter, measurePhase, type PhaseCallback } from './timings';

const HELP = `archlens-report — check and render a change report bound to two captured revisions

  archlens-report facts  --repo /path --base SHA --head SHA --config trusted-config.json
  archlens-report check  --report change.report.yaml --review reviews/pr --render --out dir
  archlens-report render --report change.report.yaml --repo /path --head SHA --config trusted-config.json --out dir

A single-revision report (revision: SHA in the YAML) needs one revision: omit --base, or give the head again.

facts   prints the binding header, contexts, messages m1…mN, context membership changes, changed files and gaps
check   prints one PASS/FAIL/WARN line per rule and element; exits 1 when anything fails
render  refuses a failing report; writes report.html, diffs.html (changed files only) and report.txt

--report file.report.yaml   The authored report (format archlens-report/1); check and render only
--review dir                A saved archlens-review report directory, instead of capturing
--repo, --base, --head      Capture revisions from Git objects, as archlens-review does; without --base, one revision
--merge-base                Compare against the merge base of --base and --head
--config trusted-config.json  Data-only JSON or YAML config (limits, execution entries, callback contracts, frame.callShapes, wgsl.compose)
--project tsconfig.json       Repository-relative compiler configuration
--inputs manifest.json      Optional head archlens-inputs.json or runtime.json manifest
--inputs-base manifest.json Optional base-revision runtime manifest for runtime delta comparison
--allow-revision-mismatch   Proceed when an input manifest revision differs from capture head/base
--render                    With check, render report.html, diffs.html and report.txt after a single check pass
--preview-faults            Attach failing fault models for diagnostic rendering while still exiting 1
--strict                    Fails (exit 1) on contradicted, not-checked, or authored arrows, including declared-channel
                             arrows; lists unproven arrows under UNKNOWN. Compiler-verified, message, WGSL, and
                             listed per-language syntactic call arrows (${SYNTACTIC_LANGUAGES.map((lang) => SYNTACTIC_LANGUAGE_LABELS[lang]).join(', ')}) pass; generic name-only matches remain
                             not checked. Always prints the per-language syntactic count(s) alongside the verified count.
--cache dir                 Override disk cache directory (default: $ARCHLENS_CACHE_DIR, $XDG_CACHE_HOME/arch-lens, ~/.cache/arch-lens)
--no-cache                  Disable disk store, facts, and bundle caching
--timings                   Print phase timings and peak RSS
--out directory             Output directory for render (default archlens-report)
--help                      Print this help
`;

// @topic report-claim-checking
export interface ExecuteReportOptions {
    shouldRender: boolean;
    printFindings: boolean;
    outDir: string;
    onPhase?: PhaseCallback;
}

// @topic report-claim-checking
/** Runs `resolveReport` once and writes HTML/text artifacts when `shouldRender` is enabled and a model exists. */
export async function executeReportCheckAndRender(
    doc: ReportDocument,
    data: ReviewViewsData,
    options: ReportCheckOptions,
    execOpts: ExecuteReportOptions,
): Promise<ReportResult> {
    const result = execOpts.onPhase
        ? measurePhase(execOpts.onPhase, 'Report check', () => resolveReport(doc, data, options))
        : resolveReport(doc, data, options);
    if (execOpts.printFindings || !result.ok || !result.model) {
        console.log(renderFindingsText(result.findings));
        if (result.strictArrowCounts) {
            console.log(formatStrictArrowSummary(result.strictArrowCounts));
        }
    }
    if (!result.ok) {
        process.exitCode = 1;
    }
    if (!execOpts.shouldRender) {
        return result;
    }
    if (!result.model) {
        console.error('The report fails its check; not rendering.');
        process.exitCode = 1;
        return result;
    }
    const out = path.resolve(execOpts.outDir);
    const reportTxt = renderReportText(result.model);
    const { page, diffs } = execOpts.onPhase
        ? await (async () => {
              const started = performance.now();
              execOpts.onPhase!('Report render', 'start');
              try {
                  return await renderReportPages(result.model!);
              } finally {
                  execOpts.onPhase!('Report render', 'end', performance.now() - started);
              }
          })()
        : await renderReportPages(result.model);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'report.html'), page);
    fs.writeFileSync(path.join(out, 'diffs.html'), diffs);
    fs.writeFileSync(path.join(out, 'report.txt'), reportTxt);
    console.error(`Wrote ${path.join(out, 'report.html')}, diffs.html and report.txt. Contains source; keep private.`);
    return result;
}

interface BundleCacheIdentity {
    key?: string;
    repo: string;
    baseRevision: string;
    headRevision: string;
    repoTitle: string;
}

interface PreparedBundle {
    data: ReviewViewsData;
    persist?(): Promise<void>;
    discard?(): Promise<void>;
}

function resolveBundleCacheIdentity(
    v: Record<string, string | boolean | undefined>,
    config: Config,
    layout: CacheLayout,
): BundleCacheIdentity | undefined {
    if (typeof v.repo !== 'string') return undefined;
    const repo = v.repo;
    const baseRef = typeof v.base === 'string' ? v.base : undefined;
    if (v['merge-base'] && !baseRef) throw new Error('--merge-base requires --base.');
    const headRef = typeof v.head === 'string' ? v.head : 'HEAD';
    const headRevision = resolveRevision(repo, headRef);
    const baseRevision = baseRef
        ? v['merge-base']
            ? mergeBase(repo, baseRef, headRevision)
            : resolveRevision(repo, baseRef)
        : headRevision;
    const repoTitle = path.basename(path.resolve(repo));
    if (!layout.enabled) return { repo, baseRevision, headRevision, repoTitle };
    const key = bundleCacheKey(layout, {
        baseRevision,
        headRevision,
        config,
        allowRevisionMismatch: Boolean(v['allow-revision-mismatch']),
        repoTitle,
        inputsPath: typeof v.inputs === 'string' ? v.inputs : undefined,
        inputsBasePath: typeof v['inputs-base'] === 'string' ? v['inputs-base'] : undefined,
    });
    return { repo, key, baseRevision, headRevision, repoTitle };
}

export async function writeFactsAndPersist(
    text: string,
    persist: () => Promise<void>,
    output: Writable = process.stdout,
): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const onClose = () => finish(new Error('stdout closed before facts output was written.'));
        function finish(error?: Error | null) {
            output.off('error', finish);
            output.off('close', onClose);
            if (error) reject(error);
            else resolve();
        }
        output.once('error', finish);
        output.once('close', onClose);
        try {
            output.write(text, (error) => {
                // A failed write can also emit 'error' after invoking the callback.
                if (error) setImmediate(finish, error);
                else finish();
            });
        } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
        }
    });
    await persist();
}

async function bundle(
    v: Record<string, string | boolean | undefined>,
    config: Config,
    hasExplicitConfig: boolean,
    layout: CacheLayout,
    stats: CacheRunStats,
    onPhase: PhaseCallback,
    identity = resolveBundleCacheIdentity(v, config, layout),
    deferPersistence = false,
): Promise<PreparedBundle> {
    const allowRevisionMismatch = Boolean(v['allow-revision-mismatch']);
    const inputsPath = typeof v.inputs === 'string' ? v.inputs : undefined;
    const inputsBasePath = typeof v['inputs-base'] === 'string' ? v['inputs-base'] : undefined;

    if (typeof v.review === 'string') {
        const { data } = readReviewReport(v.review);
        if (hasExplicitConfig && config.frame) data.frameConfig = config.frame;
        if (hasExplicitConfig && config.wgsl) data.wgslConfig = config.wgsl;
        if (!inputsPath && !inputsBasePath) {
            return { data };
        }
        const cliInputs = loadCliBundleInputs({
            inputsPath,
            inputsBasePath,
            headContext: buildReportCaptureContext(data, allowRevisionMismatch, 'head'),
            baseContext: buildReportCaptureContext(data, allowRevisionMismatch, 'base'),
            allowRevisionMismatch,
        });
        if (cliInputs.runtime) attachRuntime(data, cliInputs.runtime);
        attachMeasuredInputs(data, cliInputs.measured);
        return { data };
    }

    const { repo, key, headRevision, baseRevision, repoTitle } = identity!;
    if (key) {
        const cached = measurePhase(onPhase, 'Bundle cache read', () =>
            readCachedBundle(layout, key, stats, { touch: !deferPersistence }),
        );
        if (cached) return { data: cached, persist: async () => touchCachedBundle(layout, key, stats) };
    }

    const { base, head, renames } = measurePhase(onPhase, 'Capture', () =>
        captureGitRevisions(repo, v.base ? baseRevision : undefined, headRevision, false, config),
    );
    const baseSelected = base.entries.filter((entry) => entry.availability !== 'excluded').length;
    const headSelected = head.entries.filter((entry) => entry.availability !== 'excluded').length;
    console.error(
        `Inventoried ${base.entries.length} → ${head.entries.length} paths ` +
            `(${baseSelected} → ${headSelected} selected). Analyzing inert source.`,
    );
    const cliInputs = loadCliBundleInputs({
        inputsPath,
        inputsBasePath,
        headContext: {
            ...(head.revision ? { headRevision: head.revision } : {}),
            capturedFiles: head.files,
            capturedPaths: head.inventory,
            allowRevisionMismatch,
        },
        baseContext: {
            ...(base.revision ? { headRevision: base.revision } : {}),
            revisionSide: 'base',
            capturedFiles: base.files,
            capturedPaths: base.inventory,
            allowRevisionMismatch,
        },
        allowRevisionMismatch,
        repoPath: repo,
        baseRevision: base.revision,
        headRevision: head.revision,
    });
    const bundleInputs = {
        config,
        renames,
        ...(cliInputs.links.length ? { links: cliInputs.links } : {}),
        ...(cliInputs.runtime ? { runtime: cliInputs.runtime } : {}),
        ...cliInputs.measured,
        title: repoTitle,
        onPhase,
    };
    function saveBundle(data: ReviewViewsData): void {
        if (!key) return;
        try {
            writeCachedBundle(layout, key, data, stats);
        } catch (error) {
            console.error(
                `Warning: could not write bundle cache: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    if (!deferPersistence) {
        const storeCache = openWrappedStoreCache(layout, layout.excludeRoots, stats) ?? false;
        const data = await assembleReviewBundle(base, head, { ...bundleInputs, storeCache });
        saveBundle(data);
        return { data };
    }

    const workers = startReviewAnalysisWorkers(base, head, config, layout, onPhase, {
        parallel: canAnalyzeSidesInParallel(),
    });
    let assembled: ReviewViewsData;
    try {
        assembled = await assembleReviewBundle(base, head, { ...bundleInputs, analysis: workers.ready });
    } catch (error) {
        await workers.cancel();
        throw error;
    }
    const persist = async () => {
        const flushed = await workers.flush();
        recordDeferredStoreCache(layout, flushed.summaries, flushed.writtenKeys, stats);
        if (flushed.errors.length) {
            throw new Error(
                flushed.errors
                    .map(({ key, message }) => `Could not write analysis store ${key}: ${message}`)
                    .join('\n'),
            );
        }
        saveBundle(assembled);
    };
    return { data: assembled, persist, discard: workers.cancel };
}

// @topic report-claim-checking
export async function main(): Promise<void> {
    const { values: v, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            report: { type: 'string' },
            review: { type: 'string' },
            repo: { type: 'string' },
            base: { type: 'string' },
            head: { type: 'string' },
            'merge-base': { type: 'boolean' },
            config: { type: 'string' },
            project: { type: 'string' },
            inputs: { type: 'string' },
            'inputs-base': { type: 'string' },
            'allow-revision-mismatch': { type: 'boolean' },
            render: { type: 'boolean' },
            'preview-faults': { type: 'boolean' },
            strict: { type: 'boolean' },
            cache: { type: 'string' },
            'no-cache': { type: 'boolean' },
            timings: { type: 'boolean' },
            out: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    const command = positionals[0];
    if (v.help || !command) {
        console.log(HELP);
        return;
    }
    if (command !== 'facts' && command !== 'check' && command !== 'render') {
        throw new Error(`Unknown command "${command}"; use facts, check or render.`);
    }
    if (command !== 'facts' && !v.report) throw new Error('--report is required.');
    if (!!v.review === !!v.repo) throw new Error('Choose --review or --repo.');

    const hasExplicitConfig = typeof v.config === 'string';
    const rawConfig = hasExplicitConfig
        ? parseDataOnlyConfig(fs.readFileSync(v.config as string, 'utf8'), v.config as string)
        : validateConfig({});
    const config = typeof v.project === 'string' ? validateConfig({ ...rawConfig, project: v.project }) : rawConfig;
    const shouldRender = command === 'render' || Boolean(v.render);
    const outDir = typeof v.out === 'string' ? v.out : 'archlens-report';
    if (shouldRender && typeof v.repo === 'string') {
        assertCacheDirectoryOutsideRoots(outDir, collectAnalysedTargetRoots([v.repo]));
    }
    const phaseReporter = createPhaseReporter(Boolean(v.timings));
    const cacheStats = createCacheRunStats();
    const layout = resolveCacheLayout({
        cacheDir: typeof v.cache === 'string' ? v.cache : undefined,
        noCache: Boolean(v['no-cache']),
        repo: typeof v.repo === 'string' ? v.repo : undefined,
        review: typeof v.review === 'string' ? v.review : undefined,
    });

    try {
        if (command === 'facts') {
            const identity = resolveBundleCacheIdentity(v, config, layout);
            const key = identity?.key;
            const cachedFacts = key ? readCachedFacts(layout, key, cacheStats) : undefined;
            if (key && cachedFacts !== undefined) {
                await writeFactsAndPersist(cachedFacts, async () => touchCachedBundle(layout, key, cacheStats));
                return;
            }
            const prepared = await bundle(
                v,
                config,
                hasExplicitConfig,
                layout,
                cacheStats,
                phaseReporter.onPhase,
                identity,
                true,
            );
            try {
                const factsText = renderFactsText(reportFacts(prepared.data), { project: config.project });
                await writeFactsAndPersist(factsText, async () => {
                    await prepared.persist?.();
                    if (!key) return;
                    try {
                        writeCachedFacts(layout, key, factsText, cacheStats);
                    } catch (error) {
                        console.error(
                            `Warning: could not write facts cache: ${error instanceof Error ? error.message : String(error)}`,
                        );
                    }
                });
            } finally {
                await prepared.discard?.();
            }
            return;
        }

        const read = readFileCapped(path.resolve(v.report as string), REPORT_MAX_INPUT_BYTES);
        if (!read.ok) throw new Error(`Cannot read ${v.report}: ${read.detail}`);
        const doc = parseReportFile(read.buffer.toString('utf8'));
        const { data } = await bundle(v, config, hasExplicitConfig, layout, cacheStats, phaseReporter.onPhase);

        const options: ReportCheckOptions = {
            ...(config.project ? { tsconfig: config.project } : {}),
            ...(config.wgsl ? { wgslConfig: config.wgsl } : {}),
            ...(config.channels ? { channels: config.channels } : {}),
            ...(v['preview-faults'] ? { previewOnFault: true } : {}),
            ...(v.strict ? { strict: true } : {}),
        };
        if (layout.enabled && layout.engineDir) {
            const storeCache = openWrappedStoreCache(layout, layout.excludeRoots, cacheStats);
            if (storeCache) {
                options.cacheDirectory = layout.engineDir;
                options.cacheRepositoryRoot = layout.cacheRepositoryRoot;
                options.cache = storeCache;
            }
        } else {
            options.cache = false;
        }

        const querySides = reportQueryAnchorSides(doc);
        const needBase =
            querySides.base || (doc.pictures ?? []).some((pic) => pic.side === 'base') || doc.frame?.side === 'base';
        const needHead =
            querySides.head ||
            (doc.pictures ?? []).some((pic) => pic.side === 'head') ||
            (doc.frame !== undefined && doc.frame.side !== 'base');

        if ((needBase && sideHasRustSources(data, 'base')) || (needHead && sideHasRustSources(data, 'head'))) {
            try {
                options.rustParser = await getRustParser();
                options.rustParserKey = getRustParserKey();
            } catch {
                // The resolver reports Rust facts as unavailable when the optional parser cannot load.
            }
        }
        if ((needBase && sideHasWgslSources(data, 'base')) || (needHead && sideHasWgslSources(data, 'head'))) {
            try {
                const loaded = await getWgslParser();
                options.wgslParser = loaded.parser;
                options.wgslParserKey = loaded.parserKey;
            } catch {
                // The resolver reports WGSL facts as unavailable when the optional Naga IR parser cannot load.
            }
        }

        const treeSitterLanguages = [
            ...new Set([...sideTreeSitterLanguages(data, 'base'), ...sideTreeSitterLanguages(data, 'head')]),
        ];
        let mergedOptions: ReportCheckOptions = options;
        if (treeSitterLanguages.length > 0) {
            const loaded = await preloadTreeSitterRuntimes(treeSitterLanguages);
            mergedOptions = {
                ...options,
                ...(Object.keys(loaded.treeSitter).length > 0 ? { treeSitter: loaded.treeSitter } : {}),
                ...(Object.keys(loaded.unavailableLanguages).length > 0
                    ? { unavailableLanguages: loaded.unavailableLanguages }
                    : {}),
            };
        }

        await executeReportCheckAndRender(doc, data, mergedOptions, {
            shouldRender,
            printFindings: command === 'check',
            outDir,
            onPhase: phaseReporter.onPhase,
        });
    } finally {
        if (layout.enabled) {
            try {
                if (cacheStats.storeWrites > 0 || cacheStats.bundleWrites > 0) {
                    pruneCache(layout, { stats: cacheStats });
                }
                console.error(formatCacheSummary(layout, cacheStats));
            } catch (error) {
                console.error(
                    `Warning: cache cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        }
        phaseReporter.printTimings();
    }
}

if (require.main === module) {
    main().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}
