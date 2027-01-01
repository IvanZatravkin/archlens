// @feature local-source-review

import { authoredDiagramsConnector } from './authored-diagrams';
import { gatesConnector } from './gates';
import { gitHistoryConnector } from './git-history';
import { gpuFrameConnector } from './gpu-frame';
import { istanbulCoverageConnector } from './istanbul-coverage';
import type { InputsManifest, RuntimeManifest } from './model';
import { runtimeConnector } from './runtime';
import { testResultsConnector } from './test-results';
import { traceSpansConnector } from './trace-spans';
import { validateInputsManifest, validateRuntimeManifest } from './validate';

export type AnyConnector =
    | typeof runtimeConnector
    | typeof istanbulCoverageConnector
    | typeof gitHistoryConnector
    | typeof authoredDiagramsConnector
    | typeof testResultsConnector
    | typeof traceSpansConnector
    | typeof gatesConnector
    | typeof gpuFrameConnector;

export const CONNECTORS: readonly AnyConnector[] = [
    runtimeConnector,
    istanbulCoverageConnector,
    gitHistoryConnector,
    authoredDiagramsConnector,
    testResultsConnector,
    traceSpansConnector,
    gatesConnector,
    gpuFrameConnector,
];

export const CONNECTOR_REGISTRY: Record<string, AnyConnector> = Object.fromEntries(
    CONNECTORS.map((connector) => [connector.id, connector]),
);

// @topic external-input-connectors
export function getConnector(id: string): AnyConnector {
    const connector = CONNECTOR_REGISTRY[id];
    if (!connector) {
        throw new Error(`Unknown connector ${id}; registered: ${CONNECTORS.map((c) => c.id).join(', ')}`);
    }
    return connector;
}

// @topic external-input-connectors
export function findConnectorForKind(kind: string): AnyConnector | undefined {
    return CONNECTORS.find((connector) => (connector.kinds as readonly string[]).includes(kind));
}

// @topic external-input-connectors
export function describeConnectors(): Array<{ id: string; version: 1; kinds: readonly string[] }> {
    return CONNECTORS.map((c) => ({ id: c.id, version: c.version, kinds: [...c.kinds] }));
}

export type NormalizedManifest =
    | { kind: 'runtime'; manifest: RuntimeManifest }
    | { kind: 'inputs'; manifest: InputsManifest };

// @topic schema-validation
/** Recognizes either `runtime.json` (RuntimeManifest) or `archlens-inputs.json` (InputsManifest). */
export function parseManifest(raw: unknown): NormalizedManifest {
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'cpuProfilePath' in raw) {
        return { kind: 'runtime', manifest: validateRuntimeManifest(raw) };
    }
    return { kind: 'inputs', manifest: validateInputsManifest(raw) };
}
