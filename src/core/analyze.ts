// @feature local-source-review

import type { Engine, StoreCache } from 'arch-engine/engine';
import { defineFactKey, sourceTreeFactsKey, type QueryContext, type ReviewSourceTree } from 'arch-engine/querying';
import { decisionExtension, decisionFactsKey } from '../decision/extension';
import { executionEngineExtension, executionFactsKey } from '../execution/extension';
import { openReviewEngine } from './engine-context';
import type { ReviewSideResult, TypeScriptEvidence, TypeScriptProviderOptions } from './engine-contract';
import { resolveSnapshotTsconfig, toEngineSnapshot, type EngineSnapshot } from './engine-snapshot';
import type { Analysis, Config, Snapshot, SourceNode, Unknown } from './model';
import { idOf, projectDeclarations } from './project-declarations';
import { projectModules } from './project-modules';
import { declRefId, projectRelations } from './project-relations';
import { assertPath, stable } from './util';

// @topic ts-compiler-adapter
export type AnalysisContext = QueryContext;
export type AnalyzeReviewSide = (snapshot: Snapshot, config?: Config, cache?: StoreCache | false) => ReviewSideResult;

const observeFactKey = defineFactKey<null>('archlens.observe.v2');

function prepareSnapshot(
    snapshot: Snapshot,
    config: Config,
): { readonly engineSnapshot: EngineSnapshot; readonly tsconfig?: string } {
    Object.keys(snapshot.files).forEach(assertPath);
    const engineSnapshot = toEngineSnapshot(snapshot, config);
    const { tsconfig, captured } = resolveSnapshotTsconfig(engineSnapshot, config);
    if (config.project !== undefined && !captured) {
        throw new Error(`Project config not present in snapshot: ${config.project}`);
    }
    return { engineSnapshot, tsconfig };
}

function signatureUnavailableUnknowns(facts: TypeScriptEvidence): Unknown[] {
    const out: Unknown[] = [];
    for (const declaration of facts.declarations) {
        for (const evidence of declaration.signatureEvidence) {
            if (evidence.status === 'unavailable') {
                out.push({
                    file: evidence.location.file,
                    line: evidence.location.line,
                    kind: 'signature-unavailable',
                    detail: evidence.detail ?? 'Signature unavailable',
                });
            }
        }
    }
    for (const moduleEntry of facts.modules) {
        for (const exported of moduleEntry.exports) {
            if (exported.signatureEvidence?.status === 'unavailable' && exported.target === undefined) {
                out.push({
                    file: exported.signatureEvidence.location.file,
                    line: exported.signatureEvidence.location.line,
                    kind: 'signature-unavailable',
                    detail: `export ${exported.name}: ${exported.signatureEvidence.detail ?? 'Signature unavailable'}`,
                });
            }
        }
    }
    return out;
}

function buildAnalysis(
    engine: Engine,
    snapshot: Snapshot,
    engineSnapshot: EngineSnapshot,
    config: Config,
    start: number,
): Analysis {
    const tree = engine.facts(sourceTreeFactsKey)[0] as ReviewSourceTree | undefined;
    const facts = tree?.typescriptEvidence;
    if (!facts) throw new Error('TypeScript review evidence was not collected by arch-engine.');

    const declProjection = projectDeclarations(facts, engineSnapshot, idOf, config);
    const moduleProjection = projectModules(facts, idOf);

    const nodesById = new Map<string, SourceNode>();
    for (const node of declProjection.nodes) nodesById.set(node.id, node);
    for (const node of moduleProjection.nodes) {
        if (!nodesById.has(node.id)) nodesById.set(node.id, node);
    }

    const initial: Analysis = {
        label: snapshot.label,
        revision: snapshot.revision,
        nodes: stable([...nodesById.values()], (node) => node.id),
        edges: [...moduleProjection.edges],
        files: [...declProjection.files],
        unknowns: [...moduleProjection.unknowns, ...signatureUnavailableUnknowns(facts)],
        diagnostics: [...facts.diagnostics],
        ...(facts.baseUrlCompatibility ? { baseUrlCompatibility: facts.baseUrlCompatibility } : {}),
        scope: snapshot.scope,
        scopeNote: snapshot.scopeNote,
        inventory: snapshot.inventory ?? Object.keys(snapshot.files).sort(),
        metrics: {
            files: declProjection.files.length,
            nodes: nodesById.size,
            edges: moduleProjection.edges.length,
            calls: 0,
            resolvedCalls: 0,
            elapsedMs: Math.round(performance.now() - start),
        },
    };
    const result = projectRelations(facts, initial, declRefId);
    result.metrics.elapsedMs = Math.round(performance.now() - start);
    return result;
}

// @topic ts-compiler-adapter
/** Analyze captured source text on the pinned arch-engine provider without executing target code. */
export function analyze(
    snapshot: Snapshot,
    config: Config = {},
    observe?: (context: AnalysisContext) => void,
): Analysis {
    const start = performance.now();
    const { engineSnapshot, tsconfig } = prepareSnapshot(snapshot, config);
    const extensions: TypeScriptProviderOptions['extensions'] = observe
        ? [{ key: observeFactKey, collect: (context) => (observe(context), []) }]
        : undefined;
    const engine = openReviewEngine(engineSnapshot, {
        mode: 'review',
        ...(tsconfig !== undefined ? { tsconfig } : {}),
        ...(extensions ? { extensions } : {}),
    });
    return buildAnalysis(engine, snapshot, engineSnapshot, config, start);
}

// @topic ts-compiler-adapter
/** Analyze one review side (analysis, execution, decision) in a single arch-engine run. */
export const analyzeReviewSide: AnalyzeReviewSide = (
    snapshot: Snapshot,
    config: Config = {},
    cache?: StoreCache | false,
): ReviewSideResult => {
    const start = performance.now();
    const { engineSnapshot, tsconfig } = prepareSnapshot(snapshot, config);
    const engine = openReviewEngine(engineSnapshot, {
        mode: 'review',
        ...(tsconfig !== undefined ? { tsconfig } : {}),
        ...(cache !== undefined ? { cache } : {}),
        extensions: [executionEngineExtension(engineSnapshot, config.execution), decisionExtension],
    });
    const analysis = buildAnalysis(engine, snapshot, engineSnapshot, config, start);
    const execution = engine.facts(executionFactsKey)[0]?.snapshot;
    const decision = engine.facts(decisionFactsKey)[0]?.snapshot;
    if (!execution) throw new Error('Execution snapshot was not collected by arch-engine.');
    if (!decision) throw new Error('Decision snapshot was not collected by arch-engine.');
    // Clone top-level containers so downstream caller mutations cannot alias arch-engine's in-memory StoreCache.
    return {
        analysis,
        execution,
        decision: { functions: { ...decision.functions }, calls: [...decision.calls] },
    };
};
