// @feature folder-summary-trees

import { isExcludedSectionPath, physicalDirOf } from './facts';
import type { SummariesInput } from './model';

/** Source languages a summary is never written from. */
const UNREAD_LANGUAGES: Record<string, string> = {
    rs: 'Rust',
    py: 'Python',
    wgsl: 'WGSL',
    go: 'Go',
    rb: 'Ruby',
    java: 'Java',
};
const MAX_NAMED = 20;

const listed = (names: string[]): string =>
    names.slice(0, MAX_NAMED).join(', ') + (names.length > MAX_NAMED ? `, and ${names.length - MAX_NAMED} more` : '');

// @topic summary-tree-encoding
/**
 * What the sections leave out: folders that get none because of their language, files of such a language
 * beside summarised ones, and files the analysis reported errors in.
 */
export function uncoveredLines(
    input: SummariesInput,
    summarised: readonly string[],
    inventory: readonly string[],
    diagnostics: readonly string[],
): string[] {
    const folders = new Map<string, Set<string>>();
    const files: string[] = [];
    const roots = [...input.moduleRoots].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const file of [...inventory].sort()) {
        const language = UNREAD_LANGUAGES[file.slice(file.lastIndexOf('.') + 1)];
        if (!language || isExcludedSectionPath(file)) continue;
        const dir = physicalDirOf(file, roots, input.depth);
        if (summarised.includes(dir)) files.push(file);
        else folders.set(dir, (folders.get(dir) ?? new Set()).add(language));
    }
    const failed = inventory.filter((file) => diagnostics.some((d) => d.startsWith(`${file}:`))).sort();
    const lines: string[] = [];
    if (folders.size) {
        const named = [...folders].map(([dir, languages]) => `${dir} (${[...languages].sort().join(', ')})`);
        lines.push(
            `No summary for ${folders.size} folder(s), only JavaScript and TypeScript are read: ${listed(named)}`,
        );
    }
    if (files.length) lines.push(`Not read in summarised folders: ${listed(files)}`);
    if (failed.length) lines.push(`Read with errors: ${listed(failed)}`);
    return lines;
}
