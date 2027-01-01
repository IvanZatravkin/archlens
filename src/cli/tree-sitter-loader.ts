// @feature rust-and-wgsl-analysis

import {
    getTreeSitterTable,
    loadTreeSitterLanguage,
    ProviderUnavailable,
    type TreeSitterLanguageRuntime,
} from 'arch-engine/engine';

// @topic syntax-tree-extraction
export interface PreloadTreeSitterOptions {
    readonly unavailableLanguages?: Partial<Record<string, string>>;
    readonly wasmPaths?: Partial<Record<string, string>>;
}

// @topic syntax-tree-extraction
export interface PreloadedTreeSitterRuntimes {
    readonly treeSitter: Partial<Record<string, TreeSitterLanguageRuntime>>;
    readonly unavailableLanguages: Partial<Record<string, string>>;
}

// @topic syntax-tree-extraction
/** Preloads tree-sitter WASM runtimes for the given language ids, recording load failures as unavailable reasons. */
export async function preloadTreeSitterRuntimes(
    languageIds: readonly string[],
    options?: PreloadTreeSitterOptions,
): Promise<PreloadedTreeSitterRuntimes> {
    const treeSitter: Partial<Record<string, TreeSitterLanguageRuntime>> = {};
    const unavailableLanguages: Partial<Record<string, string>> = {};
    const uniqueIds = [...new Set(languageIds)].sort();
    await Promise.all(
        uniqueIds.map(async (id) => {
            const presetUnavailable = options?.unavailableLanguages?.[id];
            if (presetUnavailable !== undefined) {
                unavailableLanguages[id] = presetUnavailable;
                return;
            }
            const table = getTreeSitterTable(id);
            if (table === undefined) {
                unavailableLanguages[id] = `No tree-sitter language table is registered for "${id}"`;
                return;
            }
            const wasmPath = options?.wasmPaths?.[id];
            try {
                treeSitter[id] = await loadTreeSitterLanguage(table, wasmPath !== undefined ? { wasmPath } : undefined);
            } catch (error) {
                unavailableLanguages[id] =
                    error instanceof ProviderUnavailable || error instanceof Error ? error.message : String(error);
            }
        }),
    );
    return { treeSitter, unavailableLanguages };
}
