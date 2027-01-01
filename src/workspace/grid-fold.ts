// @feature workspace-review-viewer

/** Forms deterministic unchanged-unit folds and their visible grid rows. */
import type { ProjectedNode } from './model';
import type { GridRow } from './grid';

export const FOLD_ROW_PREFIX = '@grid/fold/';

function parentPath(path: string): string | undefined {
    const slash = path.lastIndexOf('/');
    return slash > 0 ? path.slice(0, slash) : undefined;
}

function foldSublabel(labels: string[]): string {
    if (labels.length <= 2) return labels.join(', ');
    return `${labels.slice(0, 2).join(', ')}, +${labels.length - 2}`;
}

export function foldGridRows(
    unitIds: string[],
    byId: Map<string, ProjectedNode>,
    inSources: Map<string, Set<string>>,
    outTargets: Map<string, Set<string>>,
    changedUnits: Set<string>,
    unfoldedGroups?: ReadonlySet<string>,
): { rows: GridRow[]; foldedGroupCount: number; foldedUnitCount: number } {
    const foldGroups = new Map<string, string[]>();
    const unitFoldKey = new Map<string, string>();
    for (const u of unitIds) {
        const n = byId.get(u);
        if (!n || n.status !== 'unchanged' || n.kind === 'remainder' || n.kind === 'scope' || changedUnits.has(u))
            continue;
        const inc = [...(inSources.get(u) ?? [])].sort().join('\u0001');
        const out = [...(outTargets.get(u) ?? [])].sort().join('\u0001');
        const key = `${inc}\u0002${out}`;
        unitFoldKey.set(u, key);
        if (!foldGroups.has(key)) foldGroups.set(key, []);
        foldGroups.get(key)!.push(u);
    }

    const rows: GridRow[] = [];
    const seenFoldKeys = new Set<string>();
    let foldedGroupCount = 0;
    let foldedUnitCount = 0;
    for (const u of unitIds) {
        const n = byId.get(u)!;
        const key = unitFoldKey.get(u);
        const members = key ? foldGroups.get(key)! : [];
        if (members.length >= 2 && key && !unfoldedGroups?.has(key)) {
            if (seenFoldKeys.has(key)) continue;
            seenFoldKeys.add(key);
            foldedGroupCount++;
            foldedUnitCount += members.length;
            const labels = members.map((id) => byId.get(id)!.label);
            rows.push({
                id: `${FOLD_ROW_PREFIX}${members[0]!}`,
                label: `${members.length} identical unchanged`,
                sublabel: foldSublabel(labels),
                status: 'unchanged',
                unitIds: members,
                foldedCount: members.length,
                foldKey: key,
                primaryNode: n,
                expandable: false,
            });
            continue;
        }
        rows.push({
            id: u,
            label: n.label,
            sublabel: parentPath(n.path),
            status: n.status,
            unitIds: [u],
            foldedCount: 0,
            foldKey: members.length >= 2 ? key : undefined,
            primaryNode: n,
            expandable: Boolean(n.hiddenChildren || n.kind === 'remainder'),
        });
    }
    return { rows, foldedGroupCount, foldedUnitCount };
}
