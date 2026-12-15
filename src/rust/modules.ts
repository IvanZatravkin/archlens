import { posix } from 'node:path';
import { Language, Parser, type Node } from 'web-tree-sitter';
import { rustParserWasmPath } from 'arch-engine/rust';
import {
    rustUseKey,
    type RustLimit,
    type RustModule,
    type RustModuleChange,
    type RustUseChange,
    type RustUseEdge,
} from './model';

/** Dependency and target metadata extracted from one crate's Cargo.toml. */
export interface CrateModuleInput {
    id: string;
    dir: string;
    doc: Record<string, unknown>;
    /** Rust ident (`key.replace(/-/g, '_')`) -> local workspace crate id, or `null` when external. */
    depIdents: Map<string, string | null>;
}

interface TargetSpec {
    target: string;
    rootId: string;
    file: string;
    explicit: boolean;
}

interface RawUse {
    segments: string[];
    alias?: string;
    isWildcard: boolean;
    pub: boolean;
    cfg?: string;
    line: number;
    rawPath: string;
}

interface ImportedSymbol {
    targetId: string;
    isModule: boolean;
    itemName?: string;
    unverified?: boolean;
}

interface ModNode {
    mod: RustModule;
    rootId: string;
    children: Map<string, string>;
    /** Child `mod` names skipped due to limits (`#[path]`, missing, ambiguous, macro); uses through them stay unresolved. */
    unmodelledChildren: Map<string, string>;
    localDecls: Set<string>;
    /** Declared `enum` name -> variant names in this module. */
    enumVariants: Map<string, Set<string>>;
    /** True when this module contains `pub use ...::*` (glob re-exports cannot be enumerated statically). */
    hasGlobReexport: boolean;
    /** True when this module invokes a non-file-including module-scope macro (macro-defined items cannot be enumerated). */
    hasItemMacro: boolean;
    rawUses: RawUse[];
    /** Symbols imported into this module: local name -> resolution target and item metadata. */
    importedSymbols: Map<string, ImportedSymbol>;
    /** `pub` re-exported modules: local name -> resolved target module id. */
    reexportedModules: Map<string, string>;
    /** `pub` re-exported item names from external crates (e.g. `pub use glam::DVec2;`). */
    reexportedExternalItems: Set<string>;
}

const BUILTIN_CRATES = new Set(['std', 'core', 'alloc', 'proc_macro', 'test']);
const DECL_NODE_TYPES = new Set([
    'struct_item',
    'enum_item',
    'union_item',
    'type_item',
    'trait_item',
    'function_item',
    'const_item',
    'static_item',
    'macro_definition',
]);

const isTable = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const crateIdent = (id: string) => id.replace(/-/g, '_');
const join = (dir: string, rel: string) => {
    const p = posix.normalize(dir ? `${dir}/${rel}` : rel).replace(/\/$/, '');
    return p === '.' ? '' : p;
};

let parserPromise: Promise<Parser> | undefined;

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

/** Discovers Cargo targets (`lib`, `bin`, `test`, `example`, `bench`) from manifest tables and standard layout. */
function crateTargets(crate: CrateModuleInput, crateFiles: string[]): TargetSpec[] {
    const { id, dir, doc } = crate;
    const pkg = isTable(doc.package) ? doc.package : {};
    const auto = (key: string) => pkg[key] !== false;
    const targets: TargetSpec[] = [];
    const seenFiles = new Set<string>();
    const add = (target: string, rootId: string, file: string, explicit: boolean) => {
        if (seenFiles.has(file)) return;
        seenFiles.add(file);
        targets.push({ target, rootId, file, explicit });
    };

    const lib = isTable(doc.lib) ? doc.lib : undefined;
    const libPath = typeof lib?.path === 'string' ? join(dir, lib.path) : join(dir, 'src/lib.rs');
    const hasLib = crateFiles.includes(libPath) || typeof lib?.path === 'string';
    if (hasLib && doc.lib !== false) add('lib', id, libPath, typeof lib?.path === 'string');

    const binList = Array.isArray(doc.bin) ? doc.bin.filter(isTable) : [];
    for (const b of binList) {
        const name = typeof b.name === 'string' ? b.name : id;
        const rel =
            typeof b.path === 'string'
                ? b.path
                : name === id && crateFiles.includes(join(dir, 'src/main.rs'))
                  ? 'src/main.rs'
                  : crateFiles.includes(join(dir, `src/bin/${name}.rs`))
                    ? `src/bin/${name}.rs`
                    : `src/bin/${name}/main.rs`;
        const rootId = !hasLib && binList.length === 1 && rel === 'src/main.rs' ? id : `${id}/bin:${name}`;
        add(`bin:${name}`, rootId, join(dir, rel), typeof b.path === 'string');
    }

    const addAuto = (kind: string, folder: string, rootPrefix: string, isSingleMain = false) => {
        for (const f of crateFiles) {
            const rel = dir ? f.slice(dir.length + 1) : f;
            if (isSingleMain && rel === 'src/main.rs') {
                add('bin:main', hasLib ? `${id}/bin:main` : id, f, false);
                continue;
            }
            const m = new RegExp(`^${folder}/([^/]+)(?:/main)?\\.rs$`).exec(rel);
            if (m) add(`${kind}:${m[1]}`, `${id}/${rootPrefix}:${m[1]}`, f, false);
        }
    };

    if (auto('autobins')) {
        if (crateFiles.includes(join(dir, 'src/main.rs'))) {
            add('bin:main', hasLib ? `${id}/bin:main` : id, join(dir, 'src/main.rs'), false);
        }
        addAuto('bin', 'src/bin', 'bin');
    }
    for (const [arrKey, autoKey, kind, folder] of [
        ['test', 'autotests', 'test', 'tests'],
        ['example', 'autoexamples', 'example', 'examples'],
        ['bench', 'autobenches', 'bench', 'benches'],
    ] as const) {
        const entries = Array.isArray(doc[arrKey]) ? doc[arrKey].filter(isTable) : [];
        for (const entry of entries) {
            const name = typeof entry.name === 'string' ? entry.name : 'target';
            const rel =
                typeof entry.path === 'string'
                    ? entry.path
                    : crateFiles.includes(join(dir, `${folder}/${name}.rs`))
                      ? `${folder}/${name}.rs`
                      : `${folder}/${name}/main.rs`;
            add(`${kind}:${name}`, `${id}/${kind}:${name}`, join(dir, rel), typeof entry.path === 'string');
        }
        if (auto(autoKey)) addAuto(kind, folder, kind);
    }

    return targets;
}

/** Preceding `#[...]` attribute items attached to a syntax item (skipping doc comments). */
function itemAttrs(node: Node): { pathAttr?: string; cfg?: string } {
    const cfgs: string[] = [];
    let pathAttr: string | undefined;
    let prev = node.previousNamedSibling;
    while (prev && (prev.type === 'attribute_item' || prev.type === 'line_comment' || prev.type === 'block_comment')) {
        if (prev.type === 'attribute_item') {
            const attr = prev.firstNamedChild;
            const attrName = attr?.firstNamedChild?.text;
            if (attrName === 'path') {
                pathAttr = attr?.childForFieldName('value')?.text ?? prev.text;
            } else if (attrName === 'cfg' || attrName === 'cfg_attr') {
                cfgs.unshift(prev.text.slice(2, -1).trim());
            }
        }
        prev = prev.previousNamedSibling;
    }
    return { ...(pathAttr !== undefined ? { pathAttr } : {}), ...(cfgs.length ? { cfg: cfgs.join(' && ') } : {}) };
}

function firstParseError(root: Node): { line: number; snippet: string } | undefined {
    let found: { line: number; snippet: string } | undefined;
    const walk = (n: Node) => {
        if (found) return;
        if (n.type === 'ERROR' || n.isMissing) {
            found = {
                line: n.startPosition.row + 1,
                snippet: (n.isMissing ? `missing ${n.type}` : n.text).replace(/\s+/g, ' ').trim().slice(0, 60),
            };
            return;
        }
        for (const c of n.children) walk(c);
    };
    walk(root);
    return found;
}

interface ExpandedLeaf {
    segments: string[];
    alias?: string;
    isWildcard: boolean;
}

function expandUseTree(node: Node, prefix: string[] = []): ExpandedLeaf[] {
    switch (node.type) {
        case 'identifier':
        case 'crate':
        case 'self':
        case 'super':
            return [{ segments: [...prefix, node.text], isWildcard: false }];
        case 'scoped_identifier': {
            const p = node.childForFieldName('path');
            const n = node.childForFieldName('name');
            if (!n) return [];
            if (!p) return [{ segments: [...prefix, '::', n.text], isWildcard: false }];
            const bases = expandUseTree(p, prefix);
            return bases.map((b) => ({ segments: [...b.segments, n.text], isWildcard: false }));
        }
        case 'use_as_clause': {
            const p = node.childForFieldName('path');
            const alias = node.childForFieldName('alias')?.text;
            if (!p) return [];
            return expandUseTree(p, prefix).map((leaf) => ({ ...leaf, ...(alias ? { alias } : {}) }));
        }
        case 'use_wildcard': {
            const child = node.namedChildren[0];
            if (!child) return [{ segments: [...prefix, '*'], isWildcard: true }];
            return expandUseTree(child, prefix).map((b) => ({
                segments: [...b.segments, '*'],
                isWildcard: true,
            }));
        }
        case 'scoped_use_list': {
            const p = node.childForFieldName('path');
            const list = node.childForFieldName('list');
            if (!list) return [];
            const bases = p ? expandUseTree(p, prefix) : [{ segments: prefix, isWildcard: false }];
            return bases.flatMap((b) => expandUseTree(list, b.segments));
        }
        case 'use_list':
            return node.namedChildren.flatMap((c) => expandUseTree(c, prefix));
        default:
            return [];
    }
}

function formatUsePath(segments: string[]): string {
    if (segments[0] === '::') return '::' + segments.slice(1).join('::');
    return segments.join('::');
}

const isPubVis = (node: Node) => node.namedChildren.some((c) => c.type === 'visibility_modifier');
const isFileIncludingMacro = (ident: string) =>
    ident === 'include' || (ident.startsWith('include_') && ident !== 'include_str' && ident !== 'include_bytes');

function collectDeclsAndUses(block: Node, mod: ModNode, inheritedCfg?: string, inModuleScope = true): void {
    for (const c of block.namedChildren) {
        if (c.type === 'mod_item') continue;
        if (inModuleScope && DECL_NODE_TYPES.has(c.type)) {
            const name = c.childForFieldName('name')?.text;
            if (name) {
                mod.localDecls.add(name);
                if (c.type === 'enum_item') {
                    const body = c.childForFieldName('body');
                    const variants = new Set<string>();
                    for (const v of body?.namedChildren ?? []) {
                        if (v.type !== 'enum_variant') continue;
                        const vn = v.childForFieldName('name')?.text;
                        if (vn) variants.add(vn);
                    }
                    mod.enumVariants.set(name, variants);
                }
            }
        }
        if (c.type === 'use_declaration') {
            const arg = c.childForFieldName('argument');
            if (!arg) continue;
            const { cfg } = itemAttrs(c);
            const effCfg = [inheritedCfg, cfg].filter(Boolean).join(' && ') || undefined;
            const pub = isPubVis(c);
            const line = c.startPosition.row + 1;
            for (const leaf of expandUseTree(arg)) {
                if (!leaf.segments.length) continue;
                if (pub && leaf.isWildcard) mod.hasGlobReexport = true;
                mod.rawUses.push({
                    segments: leaf.segments,
                    ...(leaf.alias ? { alias: leaf.alias } : {}),
                    isWildcard: leaf.isWildcard,
                    pub,
                    ...(effCfg ? { cfg: effCfg } : {}),
                    line,
                    rawPath: formatUsePath(leaf.segments),
                });
            }
            continue;
        }
        // Recurse into functions, impls, blocks (but never into nested `mod_item`s) to catch local `use` items.
        const { cfg } = itemAttrs(c);
        const childCfg = [inheritedCfg, cfg].filter(Boolean).join(' && ') || undefined;
        collectDeclsAndUses(c, mod, childCfg, false);
    }
}

/** Builds module trees and resolved local `use` edges for all primary-workspace crates. */
export async function buildCrateModules(
    crates: CrateModuleInput[],
    files: Record<string, string>,
    inventory: string[] | undefined,
    limits: RustLimit[],
): Promise<{ modules: RustModule[]; uses: RustUseEdge[] }> {
    const allPaths = inventory ?? Object.keys(files);
    const rsPaths = allPaths.filter((f) => f.endsWith('.rs'));
    const hasAnyRs = crates.some((c) => rsPaths.some((f) => (c.dir ? f.startsWith(`${c.dir}/`) : true)));
    if (!hasAnyRs) return { modules: [], uses: [] };

    const parser = await getRustParser();
    const allKnown = new Set(allPaths);
    const crateById = new Map(crates.map((c) => [c.id, c]));
    const modNodes = new Map<string, ModNode>();
    const modules: RustModule[] = [];
    const parsedFiles = new Set<string>();

    for (const crate of crates) {
        const prefix = crate.dir ? `${crate.dir}/` : '';
        const otherPrefixes = crates.filter((c) => c !== crate && c.dir).map((c) => `${c.dir}/`);
        const crateRs = rsPaths.filter((f) =>
            prefix ? f.startsWith(prefix) : !otherPrefixes.some((p) => f.startsWith(p)),
        );
        const targets = crateTargets(crate, crateRs);

        const walkFile = (
            filePath: string,
            modId: string,
            targetName: string,
            rootId: string,
            parentId: string | undefined,
            modPath: string[],
            kind: 'root' | 'file',
            anchorLine: number,
            anchorFile: string,
            cfg: string | undefined,
            visitedInTarget: Set<string>,
        ) => {
            if (visitedInTarget.has(filePath)) return;
            visitedInTarget.add(filePath);
            const src = files[filePath];
            if (src === undefined) {
                limits.push({ kind: 'rust-uncaptured', file: filePath, detail: 'Rust source text not captured' });
                return;
            }
            const tree = parser.parse(src);
            if (!tree) return;
            const childFileWalks: Array<{
                file: string;
                id: string;
                parentId: string;
                path: string[];
                line: number;
                cfg?: string;
            }> = [];
            try {
                if (tree.rootNode.hasError && !parsedFiles.has(filePath)) {
                    const err = firstParseError(tree.rootNode);
                    limits.push({
                        kind: 'rust-parse-error',
                        file: filePath,
                        ...(err ? { line: err.line } : {}),
                        detail: err
                            ? `tree-sitter-rust parse error near "${err.snippet}"; items inside error region may be lost`
                            : 'tree-sitter-rust reported parse errors',
                    });
                }
                parsedFiles.add(filePath);

                const rustMod: RustModule = {
                    id: modId,
                    crate: crate.id,
                    target: targetName,
                    path: modPath,
                    kind,
                    ...(parentId ? { parent: parentId } : {}),
                    file: filePath,
                    ...(cfg ? { cfg } : {}),
                    anchor: { file: anchorFile, line: anchorLine },
                };
                modules.push(rustMod);
                const rootNodeData: ModNode = {
                    mod: rustMod,
                    rootId,
                    children: new Map(),
                    unmodelledChildren: new Map(),
                    localDecls: new Set(),
                    enumVariants: new Map(),
                    hasGlobReexport: false,
                    hasItemMacro: false,
                    rawUses: [],
                    importedSymbols: new Map(),
                    reexportedModules: new Map(),
                    reexportedExternalItems: new Set(),
                };
                modNodes.set(modId, rootNodeData);

                const baseName = posix.basename(filePath);
                const dirOfFile = posix.dirname(filePath).replace(/^\.$/, '');
                const childBaseDir =
                    kind === 'root' || baseName === 'mod.rs'
                        ? dirOfFile
                        : join(dirOfFile, baseName.slice(0, -'.rs'.length));

                const visitModuleBlock = (block: Node, cur: ModNode, inlineSegs: string[]) => {
                    collectDeclsAndUses(block, cur, cur.mod.cfg);
                    for (const c of block.namedChildren) {
                        const macroNode =
                            c.type === 'macro_invocation'
                                ? c
                                : c.type === 'expression_statement' && c.firstNamedChild?.type === 'macro_invocation'
                                  ? c.firstNamedChild
                                  : undefined;
                        if (macroNode) {
                            const macroText = macroNode.childForFieldName('macro')?.text ?? '';
                            const macroIdent = macroText.split('::').at(-1) ?? '';
                            const tokens = macroNode.namedChildren.find((ch) => ch.type === 'token_tree')?.text ?? '';
                            const macroLine = macroNode.startPosition.row + 1;
                            if (isFileIncludingMacro(macroIdent)) {
                                const compactArg = tokens.replace(/\s+/g, ' ').trim();
                                const shownArg = compactArg.length > 80 ? `${compactArg.slice(0, 77)}...` : compactArg;
                                limits.push({
                                    kind: 'macro-module',
                                    file: filePath,
                                    line: macroLine,
                                    detail: `${macroText}!${shownArg} may include mod or use items; file-including macros are not expanded`,
                                });
                            } else {
                                if (macroIdent !== 'compile_error') cur.hasItemMacro = true;
                                if (/\b(?:pub(?:\([^)]*\))?\s+)?(?:mod|use)\s+[A-Za-z_]/.test(tokens)) {
                                    limits.push({
                                        kind: 'macro-module',
                                        file: filePath,
                                        line: macroLine,
                                        detail: `macro invocation may generate mod or use items; macros are not expanded`,
                                    });
                                    for (const m of tokens.matchAll(
                                        /\b(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)/g,
                                    )) {
                                        cur.unmodelledChildren.set(m[1]!, `macro-module at ${filePath}:${macroLine}`);
                                    }
                                }
                            }
                            continue;
                        }
                        if (c.type !== 'mod_item') continue;
                        const name = c.childForFieldName('name')?.text;
                        if (!name) continue;
                        const line = c.startPosition.row + 1;
                        const attrs = itemAttrs(c);
                        const effCfg = [cur.mod.cfg, attrs.cfg].filter(Boolean).join(' && ') || undefined;
                        if (attrs.pathAttr !== undefined) {
                            const detail = `#[path = ${attrs.pathAttr}] on mod ${name} is not modelled`;
                            limits.push({
                                kind: 'unsupported-module',
                                file: filePath,
                                line,
                                detail,
                            });
                            cur.unmodelledChildren.set(name, `unsupported-module: ${detail}`);
                            continue;
                        }
                        const childId = `${cur.mod.id}::${name}`;
                        const duplicateCfg = Boolean(attrs.cfg && cur.children.has(name));
                        if (attrs.cfg) {
                            limits.push({
                                kind: 'cfg-module',
                                file: filePath,
                                line,
                                detail: `#[${attrs.cfg}] on mod ${name}; cfg conditions are not evaluated${duplicateCfg ? ' (duplicate cfg variant skipped)' : ''}`,
                            });
                        }
                        if (duplicateCfg) continue;

                        const body = c.childForFieldName('body');
                        if (body) {
                            cur.children.set(name, childId);
                            const childMod: RustModule = {
                                id: childId,
                                crate: crate.id,
                                target: targetName,
                                path: [...cur.mod.path, name],
                                kind: 'inline',
                                parent: cur.mod.id,
                                file: filePath,
                                ...(effCfg ? { cfg: effCfg } : {}),
                                anchor: { file: filePath, line },
                            };
                            modules.push(childMod);
                            const childData: ModNode = {
                                mod: childMod,
                                rootId,
                                children: new Map(),
                                unmodelledChildren: new Map(),
                                localDecls: new Set(),
                                enumVariants: new Map(),
                                hasGlobReexport: false,
                                hasItemMacro: false,
                                rawUses: [],
                                importedSymbols: new Map(),
                                reexportedModules: new Map(),
                                reexportedExternalItems: new Set(),
                            };
                            modNodes.set(childId, childData);
                            visitModuleBlock(body, childData, [...inlineSegs, name]);
                            continue;
                        }

                        const searchDir = inlineSegs.length ? join(childBaseDir, inlineSegs.join('/')) : childBaseDir;
                        const opt1 = join(searchDir, `${name}.rs`);
                        const opt2 = join(searchDir, `${name}/mod.rs`);
                        const has1 = allKnown.has(opt1);
                        const has2 = allKnown.has(opt2);
                        if (has1 && has2) {
                            const detail = `ambiguous mod ${name}: both ${opt1} and ${opt2} exist`;
                            limits.push({
                                kind: 'unsupported-module',
                                file: filePath,
                                line,
                                detail,
                            });
                            cur.unmodelledChildren.set(name, `unsupported-module: ${detail}`);
                            continue;
                        }
                        const target = has1 ? opt1 : has2 ? opt2 : undefined;
                        if (!target) {
                            if (!attrs.cfg) {
                                const detail = `mod ${name} file not found (${opt1} or ${opt2})`;
                                limits.push({
                                    kind: 'module-missing',
                                    file: filePath,
                                    line,
                                    detail,
                                });
                                cur.unmodelledChildren.set(name, `module-missing: ${detail}`);
                            } else {
                                cur.unmodelledChildren.set(
                                    name,
                                    `cfg-module: #[${attrs.cfg}] on mod ${name} file not captured`,
                                );
                            }
                            continue;
                        }
                        cur.children.set(name, childId);
                        childFileWalks.push({
                            file: target,
                            id: childId,
                            parentId: cur.mod.id,
                            path: [...cur.mod.path, name],
                            line,
                            ...(effCfg ? { cfg: effCfg } : {}),
                        });
                    }
                };
                visitModuleBlock(tree.rootNode, rootNodeData, []);
            } finally {
                tree.delete();
            }
            for (const ch of childFileWalks) {
                walkFile(
                    ch.file,
                    ch.id,
                    targetName,
                    rootId,
                    ch.parentId,
                    ch.path,
                    'file',
                    ch.line,
                    filePath,
                    ch.cfg,
                    visitedInTarget,
                );
            }
        };

        for (const t of targets) {
            if (!allKnown.has(t.file)) {
                if (t.explicit) {
                    limits.push({
                        kind: 'module-missing',
                        file: join(crate.dir, 'Cargo.toml'),
                        detail: `explicit target ${t.target} path ${t.file} not found`,
                    });
                }
                continue;
            }
            walkFile(t.file, t.rootId, t.target, t.rootId, undefined, [], 'root', 1, t.file, undefined, new Set());
        }
    }

    // Resolve `use` edges across two passes so re-exports (`pub use`) and local symbol aliases (`use Item as Alias;`) resolve.
    type UseOutcome =
        | { kind: 'local'; targetId: string; targetCrate: string; isModuleTarget: boolean; itemName?: string }
        | { kind: 'unverified'; targetId: string; targetCrate: string; moduleId: string; name: string }
        | { kind: 'external' }
        | { kind: 'unresolved'; reason?: string };

    const resolveImportedOrigin = (
        startMod: ModNode,
        startName: string,
    ): { origin: ModNode; itemName: string; unverified?: boolean } | undefined => {
        let cur = startMod;
        let name = startName;
        const seen = new Set<string>();
        while (true) {
            const key = `${cur.mod.id}\0${name}`;
            if (seen.has(key)) return undefined;
            seen.add(key);
            if (cur.localDecls.has(name)) return { origin: cur, itemName: name };
            const imp = cur.importedSymbols.get(name);
            if (!imp || imp.isModule) return undefined;
            const next = modNodes.get(imp.targetId);
            if (!next) return undefined;
            if (imp.unverified) return { origin: next, itemName: imp.itemName ?? name, unverified: true };
            cur = next;
            name = imp.itemName ?? name;
        }
    };

    const checkEnumSuffix = (
        origin: ModNode,
        originEnumName: string,
        exportedSym: string,
        rem: string[],
        targetId: string,
        targetCrate: string,
    ): UseOutcome => {
        const variants = origin.enumVariants.get(originEnumName);
        if (variants && rem.length === 2 && (rem[1] === '*' || variants.has(rem[1]!))) {
            return { kind: 'local', targetId, targetCrate, isModuleTarget: false, itemName: exportedSym };
        }
        return {
            kind: 'unresolved',
            reason: variants
                ? `${rem.slice(1).join('::')} is not a variant of enum ${originEnumName} in ${origin.mod.id}`
                : `${rem.join('::')} is not a known module or enum in ${origin.mod.id}`,
        };
    };

    const checkItemSuffix = (
        cur: ModNode,
        rawRem: string[],
        edgeTargetId: string,
        edgeTargetCrate: string,
    ): UseOutcome => {
        const rem = rawRem.length >= 2 && rawRem.at(-1) === 'self' ? rawRem.slice(0, -1) : rawRem;
        if (rem.length === 0) {
            return { kind: 'local', targetId: edgeTargetId, targetCrate: edgeTargetCrate, isModuleTarget: true };
        }
        const sym = rem[0]!;
        if (cur.localDecls.has(sym)) {
            if (rem.length === 1) {
                return {
                    kind: 'local',
                    targetId: edgeTargetId,
                    targetCrate: edgeTargetCrate,
                    isModuleTarget: false,
                    itemName: sym,
                };
            }
            return checkEnumSuffix(cur, sym, sym, rem, edgeTargetId, edgeTargetCrate);
        }
        if (cur.importedSymbols.has(sym)) {
            if (rem.length === 1) {
                return {
                    kind: 'local',
                    targetId: edgeTargetId,
                    targetCrate: edgeTargetCrate,
                    isModuleTarget: false,
                    itemName: sym,
                };
            }
            const resolved = resolveImportedOrigin(cur, sym);
            if (resolved?.unverified) {
                return {
                    kind: 'unverified',
                    targetId: edgeTargetId,
                    targetCrate: edgeTargetCrate,
                    moduleId: resolved.origin.mod.id,
                    name: resolved.itemName,
                };
            }
            if (resolved) {
                return checkEnumSuffix(resolved.origin, resolved.itemName, sym, rem, edgeTargetId, edgeTargetCrate);
            }
            return { kind: 'unresolved', reason: `${rem.join('::')} is not a known module or enum in ${cur.mod.id}` };
        }
        if (cur.reexportedExternalItems.has(sym)) {
            return {
                kind: 'local',
                targetId: edgeTargetId,
                targetCrate: edgeTargetCrate,
                isModuleTarget: false,
                itemName: sym,
            };
        }
        if (cur.hasGlobReexport || cur.hasItemMacro) {
            return {
                kind: 'unverified',
                targetId: edgeTargetId,
                targetCrate: edgeTargetCrate,
                moduleId: cur.mod.id,
                name: sym,
            };
        }
        return { kind: 'unresolved', reason: `${sym} is not a known module or item in ${cur.mod.id}` };
    };

    const resolveSegments = (mod: ModNode, segs: string[]): UseOutcome => {
        const leadingRoot = segs[0] === '::';
        const clean = leadingRoot ? segs.slice(1) : segs;
        const first = clean[0];
        if (!first) return { kind: 'unresolved' };

        const crate = crateById.get(mod.mod.crate)!;
        let cur: ModNode | undefined;
        let idx = 1;

        if (!leadingRoot && first === 'crate') {
            cur = modNodes.get(mod.rootId);
        } else if (!leadingRoot && first === 'self') {
            cur = mod;
        } else if (!leadingRoot && first === 'super') {
            cur = mod.mod.parent ? modNodes.get(mod.mod.parent) : undefined;
            while (idx < clean.length && clean[idx] === 'super') {
                cur = cur?.mod.parent ? modNodes.get(cur.mod.parent) : undefined;
                idx++;
            }
            if (!cur) return { kind: 'unresolved' };
        } else if (!leadingRoot && mod.children.has(first)) {
            cur = modNodes.get(mod.children.get(first)!);
        } else if (!leadingRoot && mod.unmodelledChildren.has(first)) {
            return { kind: 'unresolved', reason: mod.unmodelledChildren.get(first) };
        } else if (first === crateIdent(crate.id) && modNodes.has(crate.id)) {
            cur = modNodes.get(crate.id);
        } else if (crate.depIdents.has(first)) {
            const pkg = crate.depIdents.get(first);
            if (pkg && crateById.has(pkg)) {
                cur = modNodes.get(pkg);
                if (!cur) return { kind: 'local', targetId: pkg, targetCrate: pkg, isModuleTarget: false };
            } else return { kind: 'external' };
        } else if (BUILTIN_CRATES.has(first)) {
            return { kind: 'external' };
        } else if (!leadingRoot && mod.importedSymbols.has(first)) {
            const imp = mod.importedSymbols.get(first)!;
            if (!imp.isModule) {
                const target = modNodes.get(imp.targetId);
                if (!target) return { kind: 'unresolved' };
                if (imp.unverified && clean.length === 1) {
                    return {
                        kind: 'unverified',
                        targetId: target.mod.id,
                        targetCrate: target.mod.crate,
                        moduleId: target.mod.id,
                        name: imp.itemName ?? first,
                    };
                }
                return checkItemSuffix(
                    target,
                    [imp.itemName ?? first, ...clean.slice(1)],
                    target.mod.id,
                    target.mod.crate,
                );
            }
            cur = modNodes.get(imp.targetId);
        } else if (!leadingRoot && mod.localDecls.has(first)) {
            return checkItemSuffix(mod, clean, mod.mod.id, mod.mod.crate);
        } else {
            return { kind: 'unresolved' };
        }

        if (!cur) return { kind: 'unresolved' };
        while (idx < clean.length) {
            const s = clean[idx]!;
            if (s === 'self' || s === '*') {
                idx++;
                continue;
            }
            const nextChild: string | undefined = cur.children.get(s) ?? cur.reexportedModules.get(s);
            if (nextChild && modNodes.has(nextChild)) {
                cur = modNodes.get(nextChild)!;
                idx++;
            } else if (cur.unmodelledChildren.has(s)) {
                return { kind: 'unresolved', reason: cur.unmodelledChildren.get(s) };
            } else {
                break;
            }
        }
        return checkItemSuffix(cur, clean.slice(idx), cur.mod.id, cur.mod.crate);
    };

    // Pass 1: record direct imports and pub re-exports so Pass 2 resolves chained aliases.
    for (let pass = 0; pass < 2; pass++) {
        for (const mod of modNodes.values()) {
            for (const u of mod.rawUses) {
                const res = resolveSegments(mod, u.segments);
                const localName = u.alias ?? u.segments.at(-1);
                if (!localName || localName === '*' || localName === 'self' || localName === 'super') continue;
                if (res.kind === 'external') {
                    if (u.pub) mod.reexportedExternalItems.add(localName);
                    continue;
                }
                if (res.kind !== 'local' && res.kind !== 'unverified') continue;
                const isModule = res.kind === 'local' ? res.isModuleTarget : false;
                mod.importedSymbols.set(localName, {
                    targetId: res.targetId,
                    isModule,
                    itemName: res.kind === 'local' ? (res.itemName ?? localName) : res.name,
                    ...(res.kind === 'unverified' ? { unverified: true } : {}),
                });
                if (u.pub && isModule) {
                    mod.reexportedModules.set(localName, res.targetId);
                }
            }
        }
    }

    const uses: RustUseEdge[] = [];
    const seenUses = new Set<string>();
    const unverifiedByModule = new Map<string, Set<string>>();
    for (const mod of modNodes.values()) {
        for (const u of mod.rawUses) {
            const res = resolveSegments(mod, u.segments);
            if (res.kind === 'external') continue;
            if (res.kind === 'unresolved') {
                limits.push({
                    kind: 'use-unresolved',
                    file: mod.mod.file,
                    line: u.line,
                    detail: `cannot resolve use path "${u.rawPath}" from ${mod.mod.id}${res.reason ? ` (${res.reason})` : ''}`,
                });
                continue;
            }
            if (res.kind === 'unverified') {
                let names = unverifiedByModule.get(res.moduleId);
                if (!names) {
                    names = new Set();
                    unverifiedByModule.set(res.moduleId, names);
                }
                names.add(res.name);
            }
            const edge: RustUseEdge = {
                from: mod.mod.id,
                fromCrate: mod.mod.crate,
                to: res.targetId,
                toCrate: res.targetCrate,
                path: u.rawPath,
                ...(u.pub ? { pub: true } : {}),
                ...(u.cfg ? { cfg: u.cfg } : {}),
                anchor: { file: mod.mod.file, line: u.line },
            };
            const key = rustUseKey(edge);
            if (seenUses.has(key)) continue;
            seenUses.add(key);
            uses.push(edge);
        }
    }
    for (const [moduleId, names] of unverifiedByModule) {
        const targetMod = modNodes.get(moduleId)!;
        const why =
            targetMod.hasItemMacro && targetMod.hasGlobReexport
                ? 'item-making macro and glob re-export'
                : targetMod.hasItemMacro
                  ? 'item-making macro'
                  : 'glob re-export';
        limits.push({
            kind: 'use-unverified',
            file: targetMod.mod.file,
            detail: `${moduleId}: ${names.size} ${names.size === 1 ? 'name' : 'names'} not checked: ${why} (${[...names].sort().join(', ')})`,
        });
    }

    return { modules, uses };
}

const sameModule = (a: RustModule, b: RustModule) =>
    a.kind === b.kind && a.file === b.file && (a.cfg ?? '') === (b.cfg ?? '');

const sameUse = (a: RustUseEdge, b: RustUseEdge) =>
    Boolean(a.pub) === Boolean(b.pub) && (a.cfg ?? '') === (b.cfg ?? '');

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
