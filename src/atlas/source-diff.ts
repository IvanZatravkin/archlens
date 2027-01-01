// @feature standalone-code-atlas

/** Line diff via jsdiff's Myers algorithm with a bounded edit length; no target execution or model service. */
import { diffArrays } from 'diff';
import type { AtlasIndex } from './index';
// @topic line-diffing
export interface DiffLine {
    kind: 'same' | 'add' | 'remove';
    text: string;
    before?: number;
    after?: number;
}
// @topic line-diffing
export function declarationSource(index: AtlasIndex, id: string, side: 'base' | 'head') {
    const entity = index.entities.get(id),
        node = side === 'base' ? entity?.node?.before : entity?.node?.after;
    if (!node) return { present: false, omitted: false, lines: [] as string[], startLine: 1 };
    const text = index.review.sources[side][node.file];
    if (text === undefined)
        return { present: true, omitted: true, lines: [] as string[], startLine: node.location.line };
    const { start, end, line, endLine } = node.location;
    const body =
        start !== undefined && end !== undefined
            ? text.slice(start, end)
            : text
                  .split('\n')
                  .slice(line - 1, endLine)
                  .join('\n');
    return { present: true, omitted: false, lines: body.split('\n'), startLine: line };
}
/** Myers edit-script bound: beyond it the whole files are shown as removal plus addition. */
const maxEditLength = 5000;
// @topic line-diffing
/**
 * Myers line diff (jsdiff), then each changed run slides to an equal-cost position (`slideRuns`) so
 * placements usually match `git diff`. It is not git's algorithm and can still differ.
 */
export function diffLines(
    a: string[],
    b: string[],
    startBefore = 1,
    startAfter = 1,
): { rows: DiffLine[]; coarse: boolean } {
    const changes = diffArrays(a, b, { maxEditLength });
    const changedA = new Uint8Array(a.length + 1),
        changedB = new Uint8Array(b.length + 1);
    if (changes) {
        let i = 0,
            j = 0;
        for (const { added, removed, count } of changes) {
            if (removed) changedA.fill(1, i, i + count);
            if (added) changedB.fill(1, j, j + count);
            if (!added) i += count;
            if (!removed) j += count;
        }
        slideRuns(a, changedA, changedB);
        slideRuns(b, changedB, changedA);
    } else {
        changedA.fill(1, 0, a.length);
        changedB.fill(1, 0, b.length);
    }
    const rows: DiffLine[] = [];
    for (let i = 0, j = 0; i < a.length || j < b.length;)
        if (changedA[i]) rows.push({ kind: 'remove', text: a[i]!, before: startBefore + i++ });
        else if (changedB[j]) rows.push({ kind: 'add', text: b[j]!, after: startAfter + j++ });
        else rows.push({ kind: 'same', text: a[i]!, before: startBefore + i++, after: startAfter + j++ });
    return { rows, coarse: !changes };
}

/**
 * Moves each maximal run of changed lines on one side to another position with the same edit: a run
 * can shift by one line when the line it uncovers equals the line it covers. Runs go up as far as
 * possible, then down as far as possible, merging with runs they touch; the run then stays at the
 * lowest position facing changed lines on the other side, if one was passed after the last merge.
 * `changed` and `other` carry a trailing 0 sentinel.
 */
function slideRuns(lines: string[], changed: Uint8Array, other: Uint8Array) {
    const n = lines.length;
    // facing[u]: whether the other side has changed lines just before its u-th unchanged line
    const facing: boolean[] = [false];
    for (let k = 0; k < other.length - 1; k++)
        if (other[k]) facing[facing.length - 1] = true;
        else facing.push(false);
    let i = 0,
        u = 0;
    while (i < n) {
        if (!changed[i]) {
            i++;
            u++;
            continue;
        }
        let s = i,
            e = i;
        while (changed[e]) e++;
        while (s > 0 && !changed[s - 1] && lines[s - 1] === lines[e - 1]) {
            changed[--s] = 1;
            changed[--e] = 0;
            u--;
            while (s > 0 && changed[s - 1]) s--;
        }
        let best = facing[u] ? e : -1;
        while (e < n && lines[s] === lines[e]) {
            changed[s++] = 0;
            changed[e++] = 1;
            u++;
            if (changed[e]) {
                while (changed[e]) e++;
                best = -1;
            }
            if (facing[u]) best = e;
        }
        while (best >= 0 && e > best) {
            changed[--s] = 1;
            changed[--e] = 0;
            u--;
        }
        i = e;
    }
}
