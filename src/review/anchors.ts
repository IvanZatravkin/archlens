// @feature local-source-review

import type { Location, NodeDelta } from '../core/model';
import type { AuthoredAnchorSpec, FlowInspectTarget, FlowLocation, FlowSide, ReviewViewsData } from './model';

/** Anchor resolution against one captured side of a review bundle, shared by authored flows and reports. */
export const sideNode = (node: NodeDelta, side: FlowSide) => (side === 'base' ? node.before : node.after);
export const toCoreLoc = (loc: FlowLocation): Location => ({
    file: loc.file,
    line: loc.line,
    endLine: loc.endLine ?? loc.line,
    column: 1,
});
export const toFlowLoc = (side: FlowSide, loc: Location): FlowLocation => ({
    side,
    file: loc.file,
    line: loc.line,
    endLine: Math.max(loc.line, loc.endLine),
});
export const decInspect = (side: FlowSide, id: string, label: string, loc: Location): FlowInspectTarget => ({
    kind: 'decision-evidence',
    id,
    label,
    [side === 'base' ? 'before' : 'after']: loc,
});
export const lineMatches = (loc: Pick<Location, 'file' | 'line' | 'endLine'>, target: FlowLocation) =>
    loc.file === target.file &&
    loc.line <= (target.endLine ?? target.line) &&
    Math.max(loc.line, loc.endLine) >= target.line;

// @topic anchor-resolution
export function parseAnchorString(raw: string, hasSourceFile: (path: string) => boolean): AuthoredAnchorSpec {
    const m = raw.match(/^(.*):(\d+)(?:-(\d+))?$/);
    if (m) {
        const line = Number(m[2]);
        const endLine = m[3] ? Number(m[3]) : undefined;
        return { label: raw, file: m[1], line, ...(endLine !== undefined && endLine >= line ? { endLine } : {}) };
    }
    // Bundled into browser viewers, so this stays free of arch-engine/engine; hasSourceFile and '/' cover captured/nested files.
    const isFile =
        hasSourceFile(raw) ||
        raw.includes('/') ||
        /\.(?:[cm]?[tj]sx?|py|rs|go|rb|wgsl|md|json|ya?ml|css|html|txt|sh)$/i.test(raw);
    return isFile ? { label: raw, file: raw } : { label: raw, symbol: raw };
}

// @topic anchor-resolution
export function resolveLocation(
    data: ReviewViewsData,
    side: FlowSide,
    file: string,
    line?: number,
    endLine?: number,
): { ok: true; location: FlowLocation; text: string } | { ok: false; reason: string } {
    const raw = data.review.sources[side][file];
    if (raw === undefined) return { ok: false, reason: `Source file "${file}" not captured on ${side} revision` };
    const lines = raw.split(/\r?\n/);
    const start = line ?? 1;
    const end = endLine ?? start;
    if (start < 1 || start > lines.length || end < start || end > lines.length) {
        return {
            ok: false,
            reason: `Line ${end > lines.length ? end : start} out of bounds for ${side}:${file} (1..${lines.length})`,
        };
    }
    return {
        ok: true,
        location: { side, file, line: start, endLine: end },
        text: lines
            .slice(start - 1, end)
            .join('\n')
            .trim(),
    };
}

// @topic anchor-resolution
export function resolveSymbolNode(
    nodes: readonly NodeDelta[],
    side: FlowSide,
    symbol: string,
    file?: string,
): { ok: true; node: NodeDelta } | { ok: false; kind: 'not-found' | 'ambiguous'; reason: string } {
    const onSide = nodes.filter((n) => {
        const s = sideNode(n, side);
        return !!s && n.kind !== 'package' && n.kind !== 'unresolved' && (!file || s.file === file || n.file === file);
    });
    const exactId = onSide.filter((n) => n.id === symbol);
    const byQual = onSide.filter((n) => {
        const s = sideNode(n, side)!;
        return s.qualifiedName === symbol || s.name === symbol || n.id.endsWith(`#${symbol}`);
    });
    const pool = exactId.length ? exactId : byQual;
    if (!pool.length)
        return { ok: false, kind: 'not-found', reason: `Symbol "${symbol}" not found on ${side} revision` };
    const files = new Set(pool.map((n) => sideNode(n, side)!.file));
    if (files.size > 1) {
        return {
            ok: false,
            kind: 'ambiguous',
            reason: `Ambiguous symbol "${symbol}" across multiple files on ${side} revision (${[...files].join(', ')})`,
        };
    }
    const hit = pool.find((n) => n.kind !== 'file') ?? pool[0]!;
    return { ok: true, node: hit };
}

// @topic anchor-resolution
export function buildInspectTarget(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    loc: FlowLocation | undefined,
    label?: string,
): FlowInspectTarget | undefined {
    if (!loc) return undefined;
    const node = [...nodesById.values()].find((n) => {
        const s = sideNode(n, side);
        return (
            s &&
            n.kind !== 'file' &&
            s.file === loc.file &&
            s.location.line <= loc.line &&
            s.location.endLine >= loc.line
        );
    });
    const fn = Object.values(data.decisions?.[side]?.functions ?? {}).find(
        (f) => f.location.file === loc.file && f.location.line <= loc.line && f.location.endLine >= loc.line,
    );
    const id = node?.id ?? fn?.id ?? loc.file;
    return decInspect(side, id, label ?? node?.qualifiedName ?? fn?.name ?? loc.file, toCoreLoc(loc));
}

// @topic anchor-resolution
export function resolveAnchorTarget(
    data: ReviewViewsData,
    nodesById: ReadonlyMap<string, NodeDelta>,
    side: FlowSide,
    spec: { symbol?: string; file?: string; line?: number; endLine?: number; label: string },
) {
    let node: NodeDelta | undefined;
    let unresolvedReason: string | undefined;
    let loc: FlowLocation | undefined;
    let sourceLine: string | undefined;

    if (spec.symbol) {
        const r = resolveSymbolNode(data.review.nodes, side, spec.symbol, spec.file);
        if (r.ok) node = r.node;
        else unresolvedReason = r.reason;
    }
    if (spec.file !== undefined) {
        const checked = resolveLocation(data, side, spec.file, spec.line, spec.endLine);
        if (checked.ok) {
            loc = checked.location;
            sourceLine = checked.text || undefined;
        } else {
            unresolvedReason = unresolvedReason ? `${unresolvedReason}; ${checked.reason}` : checked.reason;
        }
    } else if (!spec.symbol) {
        unresolvedReason = 'Anchor specifies neither symbol nor file:line';
    }

    const sNode = node ? sideNode(node, side) : undefined;
    const isSymbol = !!node && node.kind !== 'file' && !unresolvedReason;
    if (isSymbol && sNode) {
        const checked = resolveLocation(data, side, sNode.file, sNode.location.line, sNode.location.endLine);
        loc = checked.ok ? checked.location : toFlowLoc(side, sNode.location);
    }
    const inspect: FlowInspectTarget | undefined = isSymbol
        ? { kind: 'change-node', id: node!.id }
        : !unresolvedReason && loc
          ? buildInspectTarget(data, nodesById, side, loc, spec.label)
          : undefined;
    const showLine = !isSymbol && !unresolvedReason && spec.line !== undefined;
    return { node, sNode, isSymbol, loc, sourceLine: showLine ? sourceLine : undefined, unresolvedReason, inspect };
}
