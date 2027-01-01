// @feature decision-and-execution-analysis

import type { ExecutionSnapshot } from './model';

// @topic points-to-execution
/** Keep review symbol IDs aligned with Git rename correspondence. Source spans stay
 * revision-local. Context families deliberately keep their construction identity:
 * moving an entry/factory can produce added/removed families, not a proven migration. */
export function canonicalizeExecution(s: ExecutionSnapshot, renames: Record<string, string>): ExecutionSnapshot {
    const paths = Object.keys(renames).sort((a, b) => b.length - a.length);
    const canonical = (id: string): string => {
        const p = paths.find((p) => id.startsWith(p + '#'));
        return p ? renames[p]! + id.slice(p.length) : id;
    };
    return {
        ...s,
        procedures: s.procedures.map((p) => ({
            ...p,
            id: canonical(p.id),
            symbolId: p.symbolId ? canonical(p.symbolId) : undefined,
        })),
        reachable: s.reachable.map((r) => ({
            ...r,
            procedureId: canonical(r.procedureId),
            fromProcedure: r.fromProcedure ? canonical(r.fromProcedure) : undefined,
        })),
        bindings: s.bindings.map((b) => ({ ...b, targetId: canonical(b.targetId), callerId: canonical(b.callerId) })),
        events: s.events.map((e) => ({
            ...e,
            procedureId: canonical(e.procedureId),
            callbackId: e.callbackId ? canonical(e.callbackId) : undefined,
        })),
        gaps: s.gaps.map((g) => ({ ...g, procedureId: g.procedureId ? canonical(g.procedureId) : undefined })),
    };
}
