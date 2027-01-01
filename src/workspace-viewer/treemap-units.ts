// @feature workspace-review-viewer

import type { RuntimeFacts, RuntimeFolderFact } from '../runtime/model';

// @topic source-map-runtime
export function buildTreemapUnits(
    prodFiles: readonly { path: string; lines: number; mod: string; rawSub: string }[],
    modsWithSub: ReadonlySet<string>,
    runtime: RuntimeFacts,
) {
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

    return [...unitAcc.entries()].map(([unitPath, info]) => {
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
}
