// @feature local-source-review

import type { StoreCache } from 'arch-engine/engine';
import type {
    ConnectorResult,
    CoverageInput,
    GatesFacts,
    GpuFrameFacts,
    TestResultsFacts,
    TraceSpansFacts,
} from '../connectors/model';
import type { Config } from '../core/model';
import type { LinksSource } from '../diagram/model';
import { buildRustGraphInWorker } from '../rust/cargo';
import { attachRuntime, type RuntimeAttachInputs } from '../runtime/join';
import type { HistoryData } from '../workspace/model';
import { buildViews, type ReviewAnalysisSides } from './build';
import {
    asMeasuredList,
    type AuthoredFlowsDocument,
    type MeasuredSideResult,
    type RepositorySnapshot,
    type ReviewViewsData,
} from './model';

// @topic external-input-connectors
export interface MeasuredSideInputs<F> {
    base?: MeasuredSideResult<F>;
    head?: MeasuredSideResult<F>;
}

/** Inputs the host has already read and validated; assembly itself performs no file, Git or process access. */
export interface ReviewBundleInputs {
    config?: Config;
    renames?: Record<string, string>;
    links?: LinksSource[];
    flows?: AuthoredFlowsDocument;
    runtime?: RuntimeAttachInputs;
    coverage?: ConnectorResult<CoverageInput>;
    testResults?: MeasuredSideInputs<TestResultsFacts>;
    spans?: MeasuredSideInputs<TraceSpansFacts>;
    gates?: MeasuredSideInputs<GatesFacts>;
    gpuFrame?: MeasuredSideInputs<GpuFrameFacts>;
    history?: HistoryData;
    title: string;
    onPhase?: (phase: string, stage: 'start' | 'end', ms?: number) => void;
    storeCache?: StoreCache | false;
    analysis?: Promise<ReviewAnalysisSides>;
}

function collapseList<F>(items: ConnectorResult<F>[]): MeasuredSideResult<F> | undefined {
    if (!items.length) return undefined;
    return items.length === 1 ? items[0] : items;
}

function mergeMeasuredSide<F>(
    existing: { base?: MeasuredSideResult<F>; head?: MeasuredSideResult<F> } | undefined,
    incoming: MeasuredSideInputs<F> | undefined,
): { base?: MeasuredSideResult<F>; head?: MeasuredSideResult<F> } | undefined {
    if (!incoming) return existing;
    const base = collapseList([...asMeasuredList(existing?.base), ...asMeasuredList(incoming.base)]);
    const head = collapseList([...asMeasuredList(existing?.head), ...asMeasuredList(incoming.head)]);
    if (!base && !head) return existing;
    return {
        ...(base ? { base } : {}),
        ...(head ? { head } : {}),
    };
}

function compactSingleSpans(
    sides?: MeasuredSideInputs<TraceSpansFacts>,
): { base?: ConnectorResult<TraceSpansFacts>; head?: ConnectorResult<TraceSpansFacts> } | undefined {
    if (!sides) return undefined;
    const base = asMeasuredList(sides.base)[0];
    const head = asMeasuredList(sides.head)[0];
    return base || head ? { ...(base ? { base } : {}), ...(head ? { head } : {}) } : undefined;
}

// @topic external-input-connectors
/** Attaches already-read measured connector results onto a `ReviewViewsData` bundle. */
export function attachMeasuredInputs(
    data: ReviewViewsData,
    inputs: Pick<ReviewBundleInputs, 'coverage' | 'testResults' | 'spans' | 'gates' | 'gpuFrame'>,
): void {
    if (inputs.coverage) data.coverage = inputs.coverage;
    const testResults = mergeMeasuredSide(data.testResults, inputs.testResults);
    if (testResults) data.testResults = testResults;
    const spans = compactSingleSpans(inputs.spans);
    if (spans) {
        data.spans = { ...(data.spans ?? {}), ...spans };
    }
    const gates = mergeMeasuredSide(data.gates, inputs.gates);
    if (gates) data.gates = gates;
    const gpuFrame = mergeMeasuredSide(data.gpuFrame, inputs.gpuFrame);
    if (gpuFrame) data.gpuFrame = gpuFrame;
}

/** Builds the complete `ReviewViewsData` bundle for two captured revisions. */
export async function assembleReviewBundle(
    base: RepositorySnapshot,
    head: RepositorySnapshot,
    inputs: ReviewBundleInputs,
): Promise<ReviewViewsData> {
    async function rustGraph() {
        const started = performance.now();
        inputs.onPhase?.('Rust graph', 'start');
        try {
            return await buildRustGraphInWorker(base, head);
        } finally {
            inputs.onPhase?.('Rust graph', 'end', performance.now() - started);
        }
    }
    const parallel = inputs.analysis && (await Promise.all([inputs.analysis, rustGraph()]));
    const data = buildViews(
        base,
        head,
        inputs.config,
        inputs.renames,
        inputs.links,
        inputs.flows,
        inputs.onPhase,
        inputs.storeCache,
        parallel?.[0],
    );
    if (data.changeFlows?.rejected) {
        const rej = data.changeFlows.rejected;
        throw new Error(
            `rejected-flows (${rej.path}): ${rej.reason}. Expected base=${rej.expected.baseRevision}, head=${rej.expected.headRevision}, fingerprint=${rej.expected.fingerprint}; got base=${rej.actual.baseRevision ?? 'missing'}, head=${rej.actual.headRevision ?? 'missing'}, fingerprint=${rej.actual.fingerprint ?? 'missing'}.`,
        );
    }
    // Runtime ancestry falls back to inference from `data.history`; it is inferred without commit
    // history, so history is attached only after the runtime join.
    if (inputs.runtime) attachRuntime(data, inputs.runtime);
    attachMeasuredInputs(data, inputs);
    if (inputs.history) data.history = inputs.history;
    const rust = parallel ? parallel[1] : await rustGraph();
    if (rust) data.rust = rust;
    data.title = inputs.title;
    return data;
}
