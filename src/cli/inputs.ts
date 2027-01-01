import path from 'node:path';
import type { ConnectorResult } from '../connectors/model';
import {
    assertLoadedConnectorsAccepted,
    SOFT_FAIL_MEASURED_CONNECTORS,
    type CaptureContext,
} from '../connectors/checks';
import { loadInputsFromManifest, type LoadedInputsBundle } from '../connectors/host';
import { isAncestor } from '../core/snapshots';
import type { LinksSource } from '../diagram/model';
import type { ReviewBundleInputs } from '../review/assemble';
import type { RuntimeAttachInputs } from '../runtime/join';

// @topic external-input-connectors
export interface LoadBundleInputsOptions {
    inputsPath?: string;
    inputsBasePath?: string;
    headContext: CaptureContext;
    baseContext: CaptureContext;
    allowRevisionMismatch: boolean;
    requireInputsForBase?: boolean;
    repoPath?: string;
    baseRevision?: string;
    headRevision?: string;
}

// @topic external-input-connectors
export interface LoadedCliBundleInputs {
    links: LinksSource[];
    runtime?: RuntimeAttachInputs;
    measured: Pick<ReviewBundleInputs, 'coverage' | 'testResults' | 'spans' | 'gates' | 'gpuFrame'>;
}

function loadAndCheck(manifestPath: string, context: CaptureContext): LoadedInputsBundle {
    const loaded = loadInputsFromManifest(manifestPath, context);
    assertLoadedConnectorsAccepted(loaded.results, SOFT_FAIL_MEASURED_CONNECTORS);
    return loaded;
}

// @topic external-input-connectors
/** Emits one stderr warning per accepted `git-history` entry in a loaded manifest bundle. */
export function warnAcceptedHistories(loaded: LoadedInputsBundle | undefined): void {
    for (const result of loaded?.results ?? []) {
        if (
            result.connectorId !== 'git-history' ||
            !result.facts ||
            result.checks.presence !== 'present' ||
            result.checks.schema !== 'accepted'
        ) {
            continue;
        }
        for (const input of result.checks.inputs) {
            if (input.kind !== 'git-history' || !input.path) continue;
            console.error(
                `Ignoring git-history input ${input.path} (revision ${result.checks.revision.status}); imported history does not supply review chronology. Use archlens-review --history.`,
            );
        }
    }
}

function sideValue<F>(
    baseItems: readonly ConnectorResult<F>[] | undefined,
    headItems: readonly ConnectorResult<F>[] | undefined,
): { base?: ConnectorResult<F> | ConnectorResult<F>[]; head?: ConnectorResult<F> | ConnectorResult<F>[] } | undefined {
    const pick = (items: readonly ConnectorResult<F>[] | undefined) =>
        !items?.length ? undefined : items.length === 1 ? items[0] : [...items];
    const base = pick(baseItems);
    const head = pick(headItems);
    return base || head ? { ...(base ? { base } : {}), ...(head ? { head } : {}) } : undefined;
}

// @topic external-input-connectors
/** Loads `--inputs` (head) and `--inputs-base` (base) manifests for `archlens-review` and `archlens-report`. */
export function loadCliBundleInputs(opts: LoadBundleInputsOptions): LoadedCliBundleInputs {
    if (opts.requireInputsForBase && opts.inputsBasePath && !opts.inputsPath) {
        throw new Error('--inputs-base requires --inputs.');
    }

    const headLoaded = opts.inputsPath ? loadAndCheck(opts.inputsPath, opts.headContext) : undefined;
    const baseLoaded = opts.inputsBasePath ? loadAndCheck(opts.inputsBasePath, opts.baseContext) : undefined;
    warnAcceptedHistories(headLoaded);
    warnAcceptedHistories(baseLoaded);

    const links = (headLoaded?.diagrams ?? []).flatMap((d) => (d.facts ? [d.facts.linksSource] : []));
    const headRuntime = headLoaded?.runtime;
    const baseManifest = opts.inputsBasePath;
    const repo = opts.repoPath;

    const runtime: RuntimeAttachInputs | undefined =
        headRuntime && opts.inputsPath
            ? {
                  head: headRuntime,
                  headManifestDir: path.dirname(path.resolve(opts.inputsPath)),
                  allowRevisionMismatch: opts.allowRevisionMismatch,
                  ...(baseManifest && baseLoaded?.runtime
                      ? {
                            base: {
                                manifestPath: baseManifest,
                                manifestDir: path.dirname(path.resolve(baseManifest)),
                                read: (context) => loadInputsFromManifest(baseManifest, context),
                            },
                        }
                      : {}),
                  ...(repo
                      ? {
                            checkAncestry: (baseProfileRev?: string, headProfileRev?: string) => {
                                const baseRev = baseProfileRev ?? opts.baseRevision;
                                const headRev = headProfileRev ?? opts.headRevision;
                                if (!baseRev || !headRev) return undefined;
                                const ok = isAncestor(repo, baseRev, headRev);
                                return ok === true ? 'ancestor' : ok === false ? 'not-ancestor' : 'unchecked';
                            },
                        }
                      : {}),
              }
            : undefined;

    const testResults = sideValue(baseLoaded?.testResults, headLoaded?.testResults);
    const spans =
        baseLoaded?.spans || headLoaded?.spans
            ? {
                  ...(baseLoaded?.spans ? { base: baseLoaded.spans } : {}),
                  ...(headLoaded?.spans ? { head: headLoaded.spans } : {}),
              }
            : undefined;
    const gates = sideValue(baseLoaded?.gates, headLoaded?.gates);
    const gpuFrame = sideValue(baseLoaded?.gpuFrame, headLoaded?.gpuFrame);

    return {
        links,
        ...(runtime ? { runtime } : {}),
        measured: {
            ...(headLoaded?.coverage ? { coverage: headLoaded.coverage } : {}),
            ...(testResults ? { testResults } : {}),
            ...(spans ? { spans } : {}),
            ...(gates ? { gates } : {}),
            ...(gpuFrame ? { gpuFrame } : {}),
        },
    };
}
