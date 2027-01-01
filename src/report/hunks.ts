// @feature checked-change-reports

import { diffLines } from '../atlas/source-diff';
import type { Hunk } from './model';

// @topic line-diffing
/** Lines as git counts them: a final newline ends the last line rather than starting an empty one. */
export function sourceLines(text: string | undefined): string[] {
    if (text === undefined || text === '') return [];
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    return lines;
}

// @topic line-diffing
/**
 * Zero-context hunks between two captured texts, numbered like `git diff -U0`. Placement comes from
 * `diffLines`' slide rule, not git's, and the diff is minimal where git's can be slightly larger.
 */
export function hunksBetween(
    before: string | undefined,
    after: string | undefined,
): { hunks: Hunk[]; coarse: boolean } {
    const a = sourceLines(before),
        b = sourceLines(after);
    const { rows, coarse } = diffLines(a, b);
    const hunks: Hunk[] = [];
    let lastBefore = 0,
        lastAfter = 0,
        open: Hunk | undefined;
    for (const row of rows) {
        if (row.kind === 'same') {
            open = undefined;
            lastBefore = row.before!;
            lastAfter = row.after!;
            continue;
        }
        if (!open) {
            open = { old: [lastBefore, 0], new: [lastAfter, 0], added: [], deleted: [] };
            hunks.push(open);
        }
        if (row.kind === 'remove') {
            if (!open.deleted.length) open.old[0] = row.before!;
            open.deleted.push(row.before!);
            open.old[1]++;
        } else {
            if (!open.added.length) open.new[0] = row.after!;
            open.added.push(row.after!);
            open.new[1]++;
        }
    }
    return { hunks, coarse };
}
