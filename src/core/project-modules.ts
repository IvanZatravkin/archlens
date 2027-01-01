// @feature local-source-review

import type { DeclRef, ModuleObservation, TypeScriptEvidence } from 'arch-engine/querying';
import type { Edge, EdgeKind, ImportRoute, Location, Occurrence, SourceNode, Unknown } from './model';
import { hash, stable } from './util';

export interface ModuleProjection {
    readonly nodes: SourceNode[];
    readonly edges: Edge[];
    readonly unknowns: Unknown[];
}

type ShadowedModuleObservation = ModuleObservation & { readonly requireIsShadowed?: boolean };
type ShadowedSymbolObservation = TypeScriptEvidence['symbolSites'][number] & {
    readonly requireIsShadowed?: boolean;
};

const fileId = (file: string): string => `${file}#file`;
const declarationId = (ref: DeclRef): string => `${ref.file}#${ref.kind}:${ref.qualifiedName}`;

function location(span: ModuleObservation['span']): Location {
    return {
        file: span.file,
        line: span.line,
        endLine: span.endLine,
        column: span.column,
        endColumn: span.endColumn,
        start: span.start,
        end: span.end,
    };
}

function packageName(specifier: string): string {
    const parts = specifier.split('/');
    return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

function isImporterRelative(specifier: string): boolean {
    return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

function siteKey(span: ModuleObservation['span']): string {
    return `${span.file}\0${span.start}\0${span.end}`;
}

// @topic ts-compiler-adapter
/** Project the engine's canonical module observations into ArchLens graph facts. */
export function projectModules(
    facts: TypeScriptEvidence,
    resolveId: (ref: DeclRef) => string = declarationId,
): ModuleProjection {
    const nodes = new Map<string, SourceNode>();
    const edges = new Map<string, Edge>();
    const unknowns: Unknown[] = [];
    const shadowedRequires = new Set(
        facts.symbolSites
            .filter((site) => (site as ShadowedSymbolObservation).requireIsShadowed === true)
            .map((site) => siteKey(site.span)),
    );

    for (const site of facts.moduleSites) {
        if (
            (site as ShadowedModuleObservation).requireIsShadowed === true ||
            shadowedRequires.has(siteKey(site.span))
        ) {
            continue;
        }

        const loc = location(site.span);
        const source = site.owner ? resolveId(site.owner) : fileId(site.span.file);
        const specifier = site.specifier;
        const target = site.target;
        let targetId: string | undefined;
        let route: ImportRoute | undefined;

        if (target.state === 'internal') {
            if (!target.file) {
                throw new Error(`Internal module target has no file at ${site.span.file}:${site.span.line}`);
            }
            targetId = fileId(target.file);
            route = {
                specifier: specifier ?? '',
                entryFile: target.file,
                implementationFile: target.file,
                via: target.file === site.span.file ? 'local' : 'direct',
            };
        } else if (target.state === 'external') {
            if (!specifier) {
                throw new Error(`External module site has no specifier at ${site.span.file}:${site.span.line}`);
            }
            const name = packageName(specifier);
            targetId = `@package/${name}`;
            route = { specifier, via: 'external' };
            if (!nodes.has(targetId)) {
                nodes.set(targetId, {
                    id: targetId,
                    file: '',
                    name,
                    qualifiedName: name,
                    kind: 'package',
                    location: loc,
                    fingerprint: hash(targetId),
                    signature: target.reason ?? 'external package',
                    exported: false,
                    test: false,
                    generated: false,
                    packageName: name,
                    importResolution: 'external',
                    importCandidates: [...(target.candidates ?? [])],
                });
            }
        } else if (target.state !== 'dynamic') {
            if (!specifier) {
                throw new Error(`Unresolved module site has no specifier at ${site.span.file}:${site.span.line}`);
            }
            const local = target.state === 'local-missing' || target.state === 'uncaptured';
            const candidates = target.candidates?.length
                ? [...target.candidates]
                : target.state === 'uncaptured' && target.file
                  ? [target.file]
                  : [];
            // Importer-relative missing paths vary by directory; bare and configured aliases keep fixed IDs.
            const suffix =
                local && isImporterRelative(specifier) && candidates.length ? `/${hash(candidates.join('\0'))}` : '';
            targetId = `@unresolved/${local ? 'local' : 'unknown'}/${specifier}${suffix}`;
            route = { specifier, via: 'unknown' };
            if (!nodes.has(targetId)) {
                nodes.set(targetId, {
                    id: targetId,
                    file: '',
                    name: specifier,
                    qualifiedName: specifier,
                    kind: 'unresolved',
                    location: loc,
                    fingerprint: hash(targetId),
                    signature: target.reason ?? target.state,
                    exported: false,
                    test: false,
                    generated: false,
                    importResolution: local ? 'local-missing' : 'unclassified',
                    importCandidates: candidates,
                });
            }
        }

        if (!targetId || !route) {
            unknowns.push({ file: loc.file, line: loc.line, kind: 'dynamic-import', detail: site.text });
            continue;
        }

        if (target.state !== 'internal') {
            unknowns.push({
                file: loc.file,
                line: loc.line,
                kind: target.state === 'external' ? 'external-import' : 'unresolved-import',
                detail: specifier ?? site.text,
            });
        }

        const kind: EdgeKind = site.kind;
        const id = `${source}\0${kind}\0${targetId}`;
        const occurrence: Occurrence = {
            location: loc,
            ownerId: source,
            text: site.text,
            fingerprint: site.fingerprint,
            route,
        };
        const edge = edges.get(id);
        if (edge) {
            const occurrences = (edge.occurrences ??= []);
            if (
                !occurrences.some(
                    (prior) =>
                        prior.location.file === loc.file &&
                        prior.location.start === loc.start &&
                        prior.location.end === loc.end,
                )
            ) {
                edge.evidence.push(loc);
                occurrences.push(occurrence);
            }
        } else {
            edges.set(id, {
                id,
                source,
                target: targetId,
                kind,
                evidence: [loc],
                certainty: 'syntax',
                occurrences: [occurrence],
            });
        }
    }

    return {
        nodes: stable([...nodes.values()], (node) => node.id),
        edges: stable([...edges.values()], (edge) => edge.id),
        unknowns: stable(
            unknowns,
            (item) => `${item.file}:${String(item.line).padStart(9, '0')}:${item.kind}:${item.detail}`,
        ),
    };
}
