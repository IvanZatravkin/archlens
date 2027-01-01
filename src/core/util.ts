// @feature local-source-review

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { Minimatch } from 'minimatch';
import { semanticFingerprint } from 'arch-engine/querying';
// @topic sha256-hashing
export const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
// @topic path-safety-normalization
export const slash = (s: string): string => s.replace(/\\/g, '/');
export const semanticHash = semanticFingerprint;
// @topic glob-matching
/** Small, intentionally documented path-glob dialect: *, **, ?. No regex injection. */
export function glob(pattern: string, path: string): boolean {
    let re = '^';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i]!;
        if (c === '*' && pattern[i + 1] === '*') {
            i++;
            if (pattern[i + 1] === '/') {
                i++;
                re += '(?:.*/)?';
            } else re += '.*';
        } else if (c === '*') re += '[^/]*';
        else if (c === '?') re += '[^/]';
        else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(re + '$').test(path);
}
// @topic glob-matching
export const matches = (path: string, patterns: string[]): boolean => patterns.some((p) => glob(p, path));
// @topic glob-matching
/**
 * Minimatch dialect for authored path lists: braces and globstars; a `!` entry vetoes every include, in any order.
 * Each pattern is normalized after its `!` is removed, so `./dir` and `!./dir` match captured `dir/...` paths.
 */
export function globSet(patterns: readonly string[]): (path: string) => boolean {
    const matcher = (p: string) =>
        new Minimatch(posix.normalize(p), { nonegate: true, nocomment: true, platform: 'linux' });
    const includes = patterns.filter((p) => !p.startsWith('!')).map(matcher);
    const excludes = patterns.filter((p) => p.startsWith('!')).map((p) => matcher(p.slice(1)));
    return (path) => includes.some((m) => m.match(path)) && !excludes.some((m) => m.match(path));
}
export const globSetIdentity = `minimatch/${createRequire(__filename)('minimatch/package.json').version};nonegate;nocomment;linux;veto/1;posix-normalize/1`;
// @topic source-classification
export const isSource = (p: string): boolean => /\.(?:[cm]?tsx?|[cm]?jsx?)$/i.test(p);
// @topic source-classification
export const isDeclaration = (p: string): boolean => /\.d\.[cm]?ts$/.test(p);
// @topic source-classification
export const isConfig = (p: string): boolean =>
    /(?:^|\/)(?:tsconfig[^/]*|jsconfig|package)\.json$/.test(p) || p === 'pnpm-workspace.yaml';
export const defaultTests = [
    '**/*.test.*',
    '**/*.spec.*',
    '**/*.e2e.*',
    '**/*.pw.*',
    '**/__tests__/**',
    'tests/**',
    'test/**',
];
export const defaultGenerated = ['**/*.generated.*', '**/generated/**', '**/__generated__/**'];
export const defaultExclude = ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**', '**/coverage/**'];
// @topic glob-matching
export const pathExcluded = (file: string, config?: { exclude?: string[] }): boolean =>
    matches(file, [...defaultExclude, ...(config?.exclude ?? [])]);
// @topic glob-matching
export const pathSelected = (file: string, config?: { include?: string[]; exclude?: string[] }): boolean => {
    if (pathExcluded(file, config)) return false;
    if (!config?.include?.length) return true;
    if (isConfig(file) || file === 'Cargo.toml' || file.endsWith('/Cargo.toml')) return true;
    return matches(file, config.include);
};
// @topic path-safety-normalization
export function assertPath(p: string): void {
    if (
        !p ||
        p.startsWith('/') ||
        /^[A-Za-z]:/.test(p) ||
        p.split('/').some((x) => x === '..') ||
        p.includes('\0') ||
        p.includes('\\')
    )
        throw new Error(`Unsafe repository path: ${JSON.stringify(p)}`);
}
export function stable<T>(items: T[], key: (item: T) => string): T[] {
    return items.sort((a, b) => key(a).localeCompare(key(b), 'en'));
}
