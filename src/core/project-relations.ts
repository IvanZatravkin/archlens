// @feature local-source-review

import type { DeclRef, TypeScriptEvidence } from 'arch-engine/querying';
import type { Analysis, EdgeKind, Location, SourceNode, Unknown } from './model';
import { stable } from './util';

export type RelationIdOf = (ref: DeclRef) => string;

const fileId = (file: string): string => `${file}#file`;

/** Map a declaration occurrence reference to its stable logical ArchLens node ID. */
export const declRefId: RelationIdOf = (ref: DeclRef): string => `${ref.file}#${ref.kind}:${ref.qualifiedName}`;

function relationId(source: string, kind: EdgeKind, target: string): string {
    return `${source}\0${kind}\0${target}`;
}

function packageName(specifier: string): string {
    const parts = specifier.split('/');
    return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

// @topic ts-compiler-adapter
/** Project canonical symbol observations and dynamic boundaries into an ArchLens analysis without reopening source. */
export function projectRelations(
    facts: TypeScriptEvidence,
    analysis: Analysis,
    resolveId: RelationIdOf = declRefId,
): Analysis {
    const nodes = new Map(analysis.nodes.map((node) => [node.id, node]));
    const edges = new Map(analysis.edges.map((edge) => [edge.id, edge]));
    const packages = new Map<string, Set<string>>();
    const unknowns: Unknown[] = [];
    let calls = 0;
    let resolvedCalls = 0;

    const attributePackage = (owner: string, name: string): void => {
        const names = packages.get(owner) ?? new Set<string>();
        names.add(name);
        packages.set(owner, names);
    };

    for (const site of facts.moduleSites) {
        if (site.target.state === 'external' && site.owner && site.specifier) {
            attributePackage(resolveId(site.owner), packageName(site.specifier));
        }
    }

    for (const observation of facts.symbolSites) {
        const kind: EdgeKind = observation.kind;
        const isCall = kind === 'call' || kind === 'construct';
        if (isCall) calls++;
        if (observation.externalPackage && observation.owner) {
            attributePackage(resolveId(observation.owner), observation.externalPackage);
        }
        if (!observation.target) {
            const { span, operand, candidates, reason, selectedSignature } = observation;
            if (isCall || reason || candidates) {
                unknowns.push({
                    file: span.file,
                    line: span.line,
                    kind: isCall ? 'unresolved-call' : 'unresolved-reference',
                    detail: operand.slice(0, 160),
                    ...(reason || candidates || selectedSignature ? { location: { ...span } } : {}),
                    ...(reason ? { reason } : {}),
                    ...(candidates ? { candidates: candidates.map((candidate) => ({ ...candidate })) } : {}),
                    ...(selectedSignature ? { selectedSignature: { ...selectedSignature } } : {}),
                });
            }
            continue;
        }

        const source = observation.owner ? resolveId(observation.owner) : fileId(observation.span.file);
        const target = resolveId(observation.target);
        if (!nodes.has(source) || !nodes.has(target)) continue;
        if ((kind === 'reference' || kind === 'type-reference') && source === target) continue;

        const id = relationId(source, kind, target);
        let edge = edges.get(id);
        if (!edge) {
            edge = { id, source, target, kind, evidence: [], certainty: 'compiler', occurrences: [] };
            edges.set(id, edge);
        }
        const loc: Location = { ...observation.span };
        const duplicate = edge.evidence.some((prior) =>
            prior.start !== undefined && prior.end !== undefined
                ? prior.start === loc.start && prior.end === loc.end
                : prior.line === loc.line && prior.column === loc.column,
        );
        if (duplicate) continue;

        edge.evidence.push(loc);
        (edge.occurrences ??= []).push({
            location: loc,
            ownerId: source,
            text: observation.text,
            fingerprint: observation.fingerprint,
            ...(observation.route ? { route: { ...observation.route } } : {}),
        });
        if (isCall) resolvedCalls++;
    }

    const exportedPackages = new Map<string, Set<string>>();
    for (const [id, names] of packages) {
        for (
            let node: SourceNode | undefined = nodes.get(id);
            node;
            node = node.ownerId ? nodes.get(node.ownerId) : undefined
        ) {
            if (!node.exported || node.kind === 'file') continue;
            const inherited = exportedPackages.get(node.id) ?? new Set<string>();
            for (const name of names) inherited.add(name);
            exportedPackages.set(node.id, inherited);
        }
    }
    for (const node of analysis.nodes) {
        if (node.exported && node.kind !== 'file') {
            node.externalPackages = [...(exportedPackages.get(node.id) ?? [])].sort();
        }
    }

    for (const boundary of facts.dynamicBoundaries) {
        unknowns.push({
            file: boundary.span.file,
            line: boundary.span.line,
            kind: 'dynamic-boundary',
            detail: `${boundary.label} — callback/message routing not reconstructed`,
            ...(boundary.workerEntry === undefined
                ? {}
                : {
                      workerEntry: boundary.workerEntry
                          ? {
                                owner: boundary.owner ? resolveId(boundary.owner) : fileId(boundary.span.file),
                                specifier: boundary.workerEntry.specifier,
                            }
                          : null,
                  }),
        });
    }

    analysis.edges = stable([...edges.values()], (edge) => edge.id);
    analysis.unknowns.push(...unknowns);
    stable(
        analysis.unknowns,
        (item) => `${item.file}:${String(item.line).padStart(9, '0')}:${item.kind}:${item.detail}`,
    );
    analysis.metrics.edges = analysis.edges.length;
    analysis.metrics.calls = calls;
    analysis.metrics.resolvedCalls = resolvedCalls;
    return analysis;
}
