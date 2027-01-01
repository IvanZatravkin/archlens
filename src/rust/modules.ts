// @feature rust-and-wgsl-analysis

import { Language, Parser } from 'web-tree-sitter';
import { rustParserWasmPath } from 'arch-engine/rust';
import { rustUseKey, type RustModule, type RustModuleChange, type RustUseChange, type RustUseEdge } from './model';

let parserPromise: Promise<Parser> | undefined;

// @topic [rust-cargo-analysis, syntax-tree-extraction]
export async function getRustParser(): Promise<Parser> {
    if (!parserPromise) {
        parserPromise = (async () => {
            await Parser.init();
            const lang = await Language.load(rustParserWasmPath());
            const parser = new Parser();
            parser.setLanguage(lang);
            return parser;
        })();
    }
    return parserPromise;
}

const sameModule = (a: RustModule, b: RustModule) =>
    a.kind === b.kind && a.file === b.file && (a.cfg ?? '') === (b.cfg ?? '');

const sameUse = (a: RustUseEdge, b: RustUseEdge) =>
    Boolean(a.pub) === Boolean(b.pub) && (a.cfg ?? '') === (b.cfg ?? '');

// @topic rust-cargo-analysis
export function diffModulesAndUses(
    baseModules: RustModule[],
    headModules: RustModule[],
    baseUses: RustUseEdge[],
    headUses: RustUseEdge[],
): { moduleChanges: RustModuleChange[]; useChanges: RustUseChange[] } {
    const bMods = new Map(baseModules.map((m) => [m.id, m]));
    const hMods = new Map(headModules.map((m) => [m.id, m]));
    const moduleChanges: RustModuleChange[] = [];
    for (const [id, m] of hMods) {
        const old = bMods.get(id);
        if (!old) moduleChanges.push({ change: 'added', id, head: m });
        else if (!sameModule(old, m)) moduleChanges.push({ change: 'modified', id, base: old, head: m });
    }
    for (const [id, m] of bMods) if (!hMods.has(id)) moduleChanges.push({ change: 'removed', id, base: m });

    const bUses = new Map(baseUses.map((u) => [rustUseKey(u), u]));
    const hUses = new Map(headUses.map((u) => [rustUseKey(u), u]));
    const useChanges: RustUseChange[] = [];
    for (const [key, u] of hUses) {
        const old = bUses.get(key);
        if (!old) useChanges.push({ change: 'added', key, head: u });
        else if (!sameUse(old, u)) useChanges.push({ change: 'modified', key, base: old, head: u });
    }
    for (const [key, u] of bUses) if (!hUses.has(key)) useChanges.push({ change: 'removed', key, base: u });

    return { moduleChanges, useChanges };
}
