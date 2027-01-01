// @feature local-source-review

/** Unified hunks are evidence, not complete files or input for the compiler. */
// @topic line-diffing
export interface PatchLine {
    kind: 'context' | 'add' | 'remove' | 'note';
    text: string;
    before?: number;
    after?: number;
}
// @topic line-diffing
export interface PatchHunk {
    header: string;
    lines: PatchLine[];
}
// @topic line-diffing
export interface PatchEvidence {
    baseRevision: string;
    headRevision: string;
    text: string;
    source: string;
}
// @topic line-diffing
export function parsePatch(text: string): PatchHunk[] {
    if (text.length > 2_000_000) throw new Error('Patch exceeds the 2 MB evidence limit.');
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const hunks: PatchHunk[] = [];
    let current: PatchHunk | undefined,
        old = 0,
        next = 0,
        oldLeft = 0,
        newLeft = 0;
    let previousOldEnd = 0,
        previousNewEnd = 0;
    const complete = () => {
        if (current && (oldLeft !== 0 || newLeft !== 0))
            throw new Error('Incomplete patch hunk: line counts do not match.');
    };
    for (const line of lines) {
        const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(line);
        if (header) {
            complete();
            old = Number(header[1]);
            next = Number(header[3]);
            oldLeft = header[2] === undefined ? 1 : Number(header[2]);
            newLeft = header[4] === undefined ? 1 : Number(header[4]);
            if (
                [old, next, oldLeft, newLeft].some((n) => !Number.isSafeInteger(n)) ||
                old < previousOldEnd ||
                next < previousNewEnd
            )
                throw new Error('Invalid or overlapping patch ranges.');
            previousOldEnd = old + oldLeft;
            previousNewEnd = next + newLeft;
            current = { header: line, lines: [] };
            hunks.push(current);
            continue;
        }
        if (!current) {
            if (
                /^(?:diff --git |index |--- |\+\+\+ |new file mode |deleted file mode |similarity index |rename from |rename to )/.test(
                    line,
                )
            )
                continue;
            throw new Error('Unexpected patch metadata; a single-file unified patch is required.');
        }
        if (line === '\\ No newline at end of file') {
            current.lines.push({ kind: 'note', text: line });
            continue;
        }
        const sign = line[0];
        if (sign === ' ') {
            current.lines.push({ kind: 'context', text: line.slice(1), before: old++, after: next++ });
            oldLeft--;
            newLeft--;
        } else if (sign === '+') {
            current.lines.push({ kind: 'add', text: line.slice(1), after: next++ });
            newLeft--;
        } else if (sign === '-') {
            current.lines.push({ kind: 'remove', text: line.slice(1), before: old++ });
            oldLeft--;
        } else throw new Error('Unexpected patch line; missing context is not an empty line.');
        if (oldLeft < 0 || newLeft < 0) throw new Error('Patch line counts exceed the declared hunk.');
    }
    complete();
    if (!hunks.length) throw new Error('No complete text hunks available.');
    return hunks;
}
// @topic line-diffing
export function validatePatch(
    patch: PatchEvidence,
    base: string | undefined,
    head: string | undefined,
    expectedPath?: string,
): PatchHunk[] {
    if (!base || !head || patch.baseRevision !== base || patch.headRevision !== head)
        throw new Error('Patch revisions do not match this comparison.');
    if (expectedPath) {
        const match = /^diff --git a\/(\S+) b\/(\S+)\n/.exec(patch.text);
        if (!match || match[2] !== expectedPath)
            throw new Error('Patch file does not match the selected artifact (quoted paths are not supported).');
    }
    return parsePatch(patch.text);
}
