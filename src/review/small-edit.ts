// @feature local-source-review

import { sameDecisionShape } from '../decision/compare';
import { configurationPath } from './metadata';
import type { Artifact, ReviewViewsData } from './model';
import { callable } from './queries';
// @topic decision-gate-extraction
/**
 * A modified callable is a small edit when no declaration inside it is added or removed and its decision shape
 * holds. `undefined` marks a declaration whose flow evidence is absent or, on the local server, not yet loaded.
 */
export function smallEdits(
    data: ReviewViewsData,
    loaded: (id: string) => boolean = () => true,
): Map<string, boolean | undefined> {
    const byId = new Map(data.review.nodes.map((n) => [n.id, n]));
    const restructured = new Set<string>();
    for (const n of data.review.nodes)
        if (n.status === 'added' || n.status === 'removed')
            for (let owner = n.ownerId; owner && !restructured.has(owner); owner = byId.get(owner)?.ownerId)
                restructured.add(owner);
    const result = new Map<string, boolean | undefined>();
    for (const n of data.review.nodes) {
        if (n.status !== 'modified' || !callable(n)) continue;
        const a = data.decisions?.base.functions[n.id],
            b = data.decisions?.head.functions[n.id];
        result.set(n.id, restructured.has(n.id) ? false : a && b && loaded(n.id) ? sameDecisionShape(a, b) : undefined);
    }
    return result;
}
export type FoldedKind = 'tests' | 'generated' | 'docs' | 'configuration' | 're-export-only';
// @topic source-classification
/** Changed files a review folds away from the declaration being read, in the first kind that holds. */
export function foldedFiles(data: ReviewViewsData): { kind: FoldedKind; artifact: Artifact }[] {
    const files = new Map(data.review.files.map((f) => [f.path, f]));
    const reexportOnly = (path: string) => {
        const edges = data.review.edges.filter((e) => e.source === `${path}#file`);
        return (
            edges.length > 0 &&
            edges.every((e) => e.kind === 'reexport' || e.kind === 'type-import') &&
            !data.review.nodes.some((n) => n.file === path && n.kind !== 'file')
        );
    };
    return data.artifacts.flatMap((artifact) => {
        if (artifact.status === 'unchanged') return [];
        const info = files.get(artifact.path),
            flag = (key: 'test' | 'generated') => !!(info?.after?.[key] || info?.before?.[key]);
        const kind: FoldedKind | undefined = flag('test')
            ? 'tests'
            : flag('generated')
              ? 'generated'
              : artifact.category === 'markdown'
                ? 'docs'
                : artifact.category === 'json' || configurationPath(artifact.path)
                  ? 'configuration'
                  : artifact.category === 'code' && reexportOnly(artifact.path)
                    ? 're-export-only'
                    : undefined;
        return kind ? [{ kind, artifact }] : [];
    });
}
