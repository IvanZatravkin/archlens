import { folderOf } from '../workspace/folders';
import type { ReviewViewsData } from '../review/model';
import type { RuntimeFacts, RuntimeFolderFact } from '../runtime/model';

export interface TreemapUnit {
    path: string;
    module: string;
    lines: number;
    files: number;
    selfMs: number;
    stackMs: number;
    calls: number | null;
}

export interface TreemapNode {
    name: string;
    path: string;
    module: string;
    depth: number;
    lines: number;
    files: number;
    selfMs: number;
    stackMs: number;
    calls: number | null;
    unit?: TreemapUnit;
    children: TreemapNode[];
    x0: number;
    y0: number;
    x1: number;
    y1: number;
}

export interface MinimapTree {
    root: TreemapNode;
    leaves: TreemapNode[];
    byPath: Map<string, TreemapNode>;
    byUnit: Map<string, TreemapNode>;
    moduleSet: Set<string>;
    maxSelfMs: number;
    srcStackMs: number;
    regionOf: (module: string) => TreemapNode[];
    clickTarget: (node: TreemapNode) => string;
}

function isProductionHeadFile(
    filePath: string,
    testFlag: boolean | undefined,
    generatedFlag: boolean | undefined,
    categories: Map<string, string>,
): boolean {
    if (testFlag || generatedFlag) return false;
    if (categories.size > 0) return categories.get(filePath) === 'code';
    return true;
}

function buildUnitTree(units: readonly TreemapUnit[]): TreemapNode {
    interface MutableNode {
        name: string;
        path: string;
        module: string;
        children: MutableNode[];
        unit?: TreemapUnit;
    }

    const root: MutableNode = { name: 'project', path: '', module: '', children: [] };

    for (const u of units) {
        const parts = u.path.split('/').filter(Boolean);
        if (parts.length === 0) continue;
        let cur = root;
        for (let i = 0; i < parts.length; i++) {
            const seg = parts[i]!;
            const nextPath = parts.slice(0, i + 1).join('/');
            let child = cur.children.find((c) => c.path === nextPath);
            if (!child) {
                child = { name: seg, path: nextPath, module: u.module, children: [] };
                cur.children.push(child);
            }
            cur = child;
        }
        cur.unit = u;
    }

    // If a directory node holds both direct files (unit) and child folders, split direct files into (files).
    const normalize = (node: MutableNode, depth: number): TreemapNode => {
        if (node.unit && node.children.length > 0) {
            const existingFiles = node.children.find((c) => c.name === '(files)');
            if (existingFiles && existingFiles.unit) {
                existingFiles.unit = {
                    ...existingFiles.unit,
                    lines: existingFiles.unit.lines + node.unit.lines,
                    files: existingFiles.unit.files + node.unit.files,
                    selfMs: existingFiles.unit.selfMs + node.unit.selfMs,
                    stackMs: Math.max(existingFiles.unit.stackMs, node.unit.stackMs),
                    calls:
                        existingFiles.unit.calls === null && node.unit.calls === null
                            ? null
                            : (existingFiles.unit.calls ?? 0) + (node.unit.calls ?? 0),
                };
            } else {
                node.children.push({
                    name: '(files)',
                    path: `${node.path}/(files)`,
                    module: node.unit.module,
                    children: [],
                    unit: node.unit,
                });
            }
            node.unit = undefined;
        }
        const kids = node.children.map((c) => normalize(c, depth + 1));
        if (kids.length === 0 && node.unit) {
            return {
                name: node.name,
                path: node.path,
                module: node.unit.module,
                depth,
                lines: Math.max(1, node.unit.lines),
                files: node.unit.files,
                selfMs: node.unit.selfMs,
                stackMs: node.unit.stackMs,
                calls: node.unit.calls,
                unit: node.unit,
                children: [],
                x0: 0,
                y0: 0,
                x1: 0,
                y1: 0,
            };
        }
        kids.sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));
        const lines = kids.reduce((s, c) => s + c.lines, 0);
        const files = kids.reduce((s, c) => s + c.files, 0);
        const selfMs = kids.reduce((s, c) => s + c.selfMs, 0);
        const stackMs = kids.reduce((s, c) => Math.max(s, c.stackMs), 0);
        const hasCalls = kids.some((c) => c.calls !== null);
        const calls = hasCalls ? kids.reduce((s, c) => s + (c.calls ?? 0), 0) : null;
        return {
            name: node.name,
            path: node.path,
            module: kids[0]?.module ?? node.module,
            depth,
            lines: Math.max(1, lines),
            files,
            selfMs,
            stackMs,
            calls,
            children: kids,
            x0: 0,
            y0: 0,
            x1: 0,
            y1: 0,
        };
    };

    return normalize(root, 0);
}

function squarifyRow(
    nodes: readonly TreemapNode[],
    x: number,
    y: number,
    w: number,
    h: number,
    totalVal: number,
    layoutChild: (n: TreemapNode, x0: number, y0: number, x1: number, y1: number) => void,
): void {
    if (nodes.length === 0 || w <= 0 || h <= 0) return;
    if (nodes.length === 1) {
        layoutChild(nodes[0]!, x, y, x + w, y + h);
        return;
    }

    const area = w * h;
    const scale = totalVal > 0 ? area / totalVal : 0;
    const values = nodes.map((n) => Math.max(1, n.lines) * scale);

    const worstRatio = (row: number[], side: number): number => {
        if (row.length === 0 || side <= 0) return Infinity;
        const sum = row.reduce((s, v) => s + v, 0);
        const s2 = side * side;
        let maxR = 0;
        for (const v of row) {
            if (v <= 0) continue;
            const r = Math.max((s2 * v) / (sum * sum), (sum * sum) / (s2 * v));
            if (r > maxR) maxR = r;
        }
        return maxR;
    };

    const placeStrip = (
        rowNodes: readonly TreemapNode[],
        rowVals: readonly number[],
        rx: number,
        ry: number,
        rw: number,
        rh: number,
        horizontal: boolean,
    ) => {
        const sum = rowVals.reduce((s, v) => s + v, 0);
        if (horizontal) {
            const stripH = rw > 0 ? sum / rw : 0;
            let cx = rx;
            for (let i = 0; i < rowNodes.length; i++) {
                const cw = stripH > 0 ? rowVals[i]! / stripH : rw / rowNodes.length;
                layoutChild(rowNodes[i]!, cx, ry, cx + cw, ry + stripH);
                cx += cw;
            }
            return { x: rx, y: ry + stripH, w: rw, h: Math.max(0, rh - stripH) };
        }
        const stripW = rh > 0 ? sum / rh : 0;
        let cy = ry;
        for (let i = 0; i < rowNodes.length; i++) {
            const ch = stripW > 0 ? rowVals[i]! / stripW : rh / rowNodes.length;
            layoutChild(rowNodes[i]!, rx, cy, rx + stripW, cy + ch);
            cy += ch;
        }
        return { x: rx + stripW, y: ry, w: Math.max(0, rw - stripW), h: rh };
    };

    let rx = x;
    let ry = y;
    let rw = w;
    let rh = h;
    let idx = 0;

    while (idx < nodes.length) {
        const horizontal = rw < rh;
        const side = Math.min(rw, rh);
        const rowNodes: TreemapNode[] = [nodes[idx]!];
        const rowVals: number[] = [values[idx]!];
        let curWorst = worstRatio(rowVals, side);
        idx++;

        while (idx < nodes.length) {
            const nextVals = [...rowVals, values[idx]!];
            const nextWorst = worstRatio(nextVals, side);
            if (nextWorst <= curWorst) {
                rowNodes.push(nodes[idx]!);
                rowVals.push(values[idx]!);
                curWorst = nextWorst;
                idx++;
            } else {
                break;
            }
        }

        const rem = placeStrip(rowNodes, rowVals, rx, ry, rw, rh, horizontal);
        rx = rem.x;
        ry = rem.y;
        rw = rem.w;
        rh = rem.h;
    }
}

function layoutTree(root: TreemapNode, x0: number, y0: number, width: number, height: number): void {
    const place = (node: TreemapNode, nx0: number, ny0: number, nx1: number, ny1: number) => {
        node.x0 = nx0;
        node.y0 = ny0;
        node.x1 = nx1;
        node.y1 = ny1;
        if (node.children.length === 0) return;

        const padOuter = node.depth === 0 ? 0 : node.depth === 1 ? 3 : 2;
        const padTop = node.depth === 0 ? 0 : node.depth === 1 ? 18 : 2;
        const padInner = node.depth === 0 ? 3 : 1.5;

        const ix = nx0 + padOuter;
        const iy = ny0 + padTop;
        const iw = Math.max(0, nx1 - nx0 - padOuter * 2);
        const ih = Math.max(0, ny1 - ny0 - padTop - padOuter);
        if (iw <= 0 || ih <= 0) {
            for (const c of node.children) place(c, nx0, ny0, nx0, ny0);
            return;
        }

        const total = node.children.reduce((s, c) => s + Math.max(1, c.lines), 0);
        squarifyRow(node.children, ix, iy, iw, ih, total, (child, cx0, cy0, cx1, cy1) => {
            const half = padInner / 2;
            const px0 = Math.min(cx1, cx0 + (cx0 > ix + 0.1 ? half : 0));
            const py0 = Math.min(cy1, cy0 + (cy0 > iy + 0.1 ? half : 0));
            const px1 = Math.max(px0, cx1 - (cx1 < ix + iw - 0.1 ? half : 0));
            const py1 = Math.max(py0, cy1 - (cy1 < iy + ih - 0.1 ? half : 0));
            place(child, px0, py0, px1, py1);
        });
    };

    place(root, x0, y0, x0 + width, y0 + height);
}

/** Builds a fixed squarified treemap of the whole project sized by head lines and shaded by self time. */
export function buildMinimapTree(
    data: ReviewViewsData,
    runtime: RuntimeFacts,
    bounds: { x: number; y: number; width: number; height: number },
): MinimapTree {
    const depth = runtime.folderDepth;
    const categories = new Map(data.artifacts.map((a) => [a.path, a.category]));
    const prodFiles: { path: string; lines: number; mod: string; rawSub: string }[] = [];
    const modsWithSub = new Set<string>();

    for (const f of data.review.files) {
        if (!f.after) continue;
        if (!isProductionHeadFile(f.after.path, f.after.test, f.after.generated, categories)) continue;
        const mod = folderOf(f.after.path, data, depth);
        const rawSub = folderOf(f.after.path, data, depth + 1);
        if (rawSub !== mod) modsWithSub.add(mod);
        prodFiles.push({ path: f.after.path, lines: Math.max(1, f.after.lines), mod, rawSub });
    }

    const subFactMap = new Map<string, RuntimeFolderFact>();
    for (const sf of runtime.subfolders ?? runtime.folders) {
        subFactMap.set(sf.folder, sf);
    }
    const modFactMap = new Map<string, RuntimeFolderFact>();
    for (const mf of runtime.folders) {
        modFactMap.set(mf.folder, mf);
    }

    const unitAcc = new Map<string, { module: string; lines: number; files: number }>();
    for (const pf of prodFiles) {
        const unitPath = pf.rawSub !== pf.mod ? pf.rawSub : modsWithSub.has(pf.mod) ? `${pf.mod}/(files)` : pf.mod;
        const cur = unitAcc.get(unitPath);
        if (cur) {
            cur.lines += pf.lines;
            cur.files += 1;
        } else {
            unitAcc.set(unitPath, { module: pf.mod, lines: pf.lines, files: 1 });
        }
    }

    // Include any runtime-active units not represented in head production files (e.g. partial captures).
    for (const sf of runtime.subfolders ?? runtime.folders) {
        if (unitAcc.has(sf.folder)) continue;
        const guessedMod = sf.folder.endsWith('/(files)')
            ? sf.folder.slice(0, -'/(files)'.length)
            : (runtime.folders.find((f) => sf.folder === f.folder || sf.folder.startsWith(f.folder + '/'))?.folder ??
              sf.folder);
        if (sf.folder.endsWith('/(files)') && unitAcc.has(guessedMod)) {
            const direct = unitAcc.get(guessedMod)!;
            unitAcc.delete(guessedMod);
            unitAcc.set(sf.folder, direct);
            continue;
        }
        unitAcc.set(sf.folder, { module: guessedMod, lines: 20, files: 1 });
    }

    const units: TreemapUnit[] = [...unitAcc.entries()].map(([unitPath, info]) => {
        const sf = subFactMap.get(unitPath) ?? (unitPath === info.module ? modFactMap.get(info.module) : undefined);
        return {
            path: unitPath,
            module: info.module,
            lines: info.lines,
            files: info.files,
            selfMs: sf?.selfMs ?? 0,
            stackMs: sf?.stackMs ?? 0,
            calls: sf?.calls ?? null,
        };
    });

    const root = buildUnitTree(units);
    layoutTree(root, bounds.x, bounds.y, bounds.width, bounds.height);

    const leaves: TreemapNode[] = [];
    const byPath = new Map<string, TreemapNode>();
    const byUnit = new Map<string, TreemapNode>();
    const moduleSet = new Set<string>(units.map((u) => u.module));
    for (const f of runtime.folders) moduleSet.add(f.folder);

    const collect = (n: TreemapNode) => {
        byPath.set(n.path, n);
        if (n.children.length === 0) {
            leaves.push(n);
            if (n.unit) byUnit.set(n.unit.path, n);
        } else {
            for (const c of n.children) collect(c);
        }
    };
    collect(root);

    const collectLeaves = (n: TreemapNode): TreemapNode[] => {
        if (n.children.length === 0) return [n];
        return n.children.flatMap(collectLeaves);
    };

    const regionCache = new Map<string, TreemapNode[]>();
    const regionOf = (module: string): TreemapNode[] => {
        const cached = regionCache.get(module);
        if (cached) return cached;
        const node = byPath.get(module);
        let nodes: TreemapNode[] = [];
        if (node) {
            const nodeLeaves = collectLeaves(node);
            if (nodeLeaves.length > 0 && nodeLeaves.every((l) => l.module === module)) {
                nodes = [node];
            }
        }
        if (nodes.length === 0) {
            nodes = leaves.filter((l) => l.module === module);
        }
        regionCache.set(module, nodes);
        return nodes;
    };

    const clickTarget = (node: TreemapNode): string => {
        if (node.children.length === 0) return node.module;
        const byMod = new Map<string, number>();
        for (const l of collectLeaves(node)) {
            byMod.set(l.module, (byMod.get(l.module) ?? 0) + l.lines);
        }
        let bestMod = node.module;
        let bestLines = -1;
        for (const [m, lines] of byMod.entries()) {
            if (lines > bestLines) {
                bestLines = lines;
                bestMod = m;
            }
        }
        return bestMod;
    };

    const maxSelfMs = leaves.reduce((mx, l) => Math.max(mx, l.selfMs), 0);
    const srcStackMs = Math.max(
        runtime.folders.reduce((mx, f) => Math.max(mx, f.stackMs ?? 0), 0),
        runtime.breakdown.capturedMs,
    );

    return {
        root,
        leaves,
        byPath,
        byUnit,
        moduleSet,
        maxSelfMs,
        srcStackMs,
        regionOf,
        clickTarget,
    };
}
