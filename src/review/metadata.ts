// @feature local-source-review

import type { Artifact, ReviewViewsData } from './model';

const configuration = /(?:^|\/)(?:[^/]+\.config\.[^/]+|\.[^/]*rc(?:\.[^/]+)?|[^/]+\.(?:ya?ml|toml|ini))$/i;
// Single list for notice exemption and the config panel; never matches config-named source files (e.g. src/config.rs).
export const CONFIG_MANIFEST =
    /\.(?:json|jsonc|ya?ml|toml|lock|ini|cfg|conf|env|properties)$|(?:^|\/)(?:go\.mod|Cargo\.lock|requirements(?:-[^/]+)?\.txt|CMakeLists\.txt|\.(?:env(?:\.[^/]+)?|editorconfig|[^/]*rc(?:\.[^/]+)?))$/i;
export const ENV_FILE = /(?:^|\/)\.env(?:rc|\.[^/]+)?$|\.env$/i;

// @topic source-classification
export function configurationPath(path: string): boolean {
    return configuration.test(path);
}

export function capturedText(data: ReviewViewsData, file: Artifact) {
    const before = data.review.sources.base[file.previousPath ?? file.path];
    const after = data.review.sources.head[file.path];
    const missing = !!(
        file.presenceUncertain ||
        (file.before && before === undefined) ||
        (file.after && after === undefined)
    );
    return { before, after, missing };
}

export interface JsonDelta {
    path: string;
    kind: 'added' | 'removed' | 'modified';
    before?: unknown;
    after?: unknown;
}
/** Strict JSON. JSONC/invalid input falls back to the exact line diff, never guessed parsing. */
export function jsonChanges(
    before: string | undefined,
    after: string | undefined,
): {
    changes: JsonDelta[];
    error?: string;
} {
    const changes: JsonDelta[] = [];
    let a: unknown, b: unknown;
    try {
        for (const text of [before, after])
            if (text !== undefined && duplicateKey(text))
                throw new Error('Duplicate object key; value comparison would hide an earlier value.');
        a = before === undefined ? undefined : JSON.parse(before);
        b = after === undefined ? undefined : JSON.parse(after);
    } catch (error) {
        return { changes: [], error: 'Strict JSON parsing failed; use the source diff. ' + String(error) };
    }
    const escape = (k: string) => k.replace(/~/g, '~0').replace(/\//g, '~1');
    const visit = (x: unknown, y: unknown, p: string, depth: number) => {
        if (depth > 100) {
            changes.push({
                path: p || '/',
                kind: 'modified',
                before: x,
                after: y,
            });
            return;
        }
        if (x === y) return;
        const xo = x !== null && typeof x === 'object',
            yo = y !== null && typeof y === 'object';
        if (
            (xo || x === undefined) &&
            (yo || y === undefined) &&
            (x === undefined || y === undefined || Array.isArray(x) === Array.isArray(y))
        ) {
            const xx = (x ?? {}) as Record<string, unknown>,
                yy = (y ?? {}) as Record<string, unknown>;
            const keys = [...new Set([...Object.keys(xx), ...Object.keys(yy)])].sort();
            if (keys.length) {
                for (const k of keys)
                    visit(
                        Object.hasOwn(xx, k) ? xx[k] : undefined,
                        Object.hasOwn(yy, k) ? yy[k] : undefined,
                        p + '/' + escape(k),
                        depth + 1,
                    );
                return;
            }
            if (x !== undefined && y !== undefined && Array.isArray(x) === Array.isArray(y)) return;
        }
        changes.push({
            path: p || '/',
            kind: x === undefined ? 'added' : y === undefined ? 'removed' : 'modified',
            before: x,
            after: y,
        });
    };
    visit(a, b, '', 0);
    return { changes };
}
export function markdownHeadings(text: string): Array<{
    title: string;
    line: number;
    depth: number;
}> {
    const result: Array<{
        title: string;
        line: number;
        depth: number;
    }> = [];
    let fence = '';
    text.split('\n').forEach((line, i) => {
        const f = line.match(/^\s{0,3}(`{3,}|~{3,})/);
        if (f) {
            if (!fence) fence = f[1]![0]!;
            else if (f[1]![0] === fence) fence = '';
            return;
        }
        if (fence) return;
        const m = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
        if (m) result.push({ title: m[2]!, line: i + 1, depth: m[1]!.length });
    });
    return result;
}
/** Check duplicate object keys after strict parsing; do not silently accept last-key-wins review. */
function duplicateKey(text: string): boolean {
    JSON.parse(text);
    const stack: Array<Set<string> | null> = [];
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (c === '{') stack.push(new Set());
        else if (c === '[') stack.push(null);
        else if (c === '}' || c === ']') stack.pop();
        else if (c === '"') {
            const start = i;
            for (i++; i < text.length; i++) {
                if (text[i] === '\\') {
                    i++;
                    continue;
                }
                if (text[i] === '"') break;
            }
            let next = i + 1;
            while (/\s/.test(text[next] ?? '') && next < text.length) next++;
            if (text[next] === ':' && stack.at(-1)) {
                const key = JSON.parse(text.slice(start, i + 1)) as string,
                    set = stack.at(-1)!;
                if (set.has(key)) return true;
                set.add(key);
            }
        }
    }
    return false;
}
