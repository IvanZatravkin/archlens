// @feature local-source-review

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { compilerIdentity, resolvePackageRoot } from './engine-contract';

// @topic disk-cache-envelope
export interface CacheContentIdentityOptions {
    packageName?: string;
    archLensDistDir?: string;
    engineDistDir?: string;
}

const requireFromHere = createRequire(__filename);
const identityMemo = new Map<string, string>();

function collectSortedFiles(rootDir: string, extensions: ReadonlySet<string>): string[] {
    if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) return [];
    const results: string[] = [];
    const visit = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            const isDir = entry.isDirectory() || (entry.isSymbolicLink() && statSync(full).isDirectory());
            if (isDir) {
                visit(full);
                continue;
            }
            const isFile = entry.isFile() || (entry.isSymbolicLink() && statSync(full).isFile());
            if (!isFile) continue;
            if (extensions.has(path.extname(entry.name))) {
                results.push(path.relative(rootDir, full).split(path.sep).join('/'));
            }
        }
    };
    visit(rootDir);
    return results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function hashDirectoryFiles(
    hash: ReturnType<typeof createHash>,
    label: string,
    rootDir: string,
    relPaths: readonly string[],
): void {
    hash.update(`${label}\0`);
    for (const rel of relPaths) {
        const bytes = readFileSync(path.join(rootDir, rel));
        hash.update(`${rel}\0${bytes.byteLength}\0`);
        hash.update(bytes);
    }
}

// @topic [sha256-hashing, disk-cache-envelope]
/**
 * Computes a SHA-256 content identity over compiled ArchLens JS, installed `arch-engine` dist assets
 * (`.js`, `.mjs`, `.wasm`), and `compilerIdentity`. Fails closed (`undefined`) if either distribution
 * directory yields zero files or cannot be resolved.
 */
export function computeCacheContentIdentity(opts?: CacheContentIdentityOptions): string | undefined {
    return contentIdentity(opts ?? {}, false);
}

function contentIdentity(opts: CacheContentIdentityOptions, memoize: boolean): string | undefined {
    const packageName = opts.packageName ?? 'arch-engine';
    const archLensDistDir = opts.archLensDistDir ?? path.resolve(__dirname, '..');
    try {
        const compiler = compilerIdentity(packageName);
        if (!compiler) return undefined;
        const cached = memoize && identityMemo.get(compiler);
        if (cached) return cached;
        const archLensFiles = collectSortedFiles(archLensDistDir, new Set(['.js']));
        if (archLensFiles.length === 0) return undefined;

        const engineDistDir =
            opts.engineDistDir ??
            path.join(
                resolvePackageRoot(packageName, realpathSync(requireFromHere.resolve(`${packageName}/engine`))),
                'dist',
            );
        const engineFiles = collectSortedFiles(engineDistDir, new Set(['.js', '.mjs', '.wasm']));
        if (engineFiles.length === 0) return undefined;

        const hash = createHash('sha256');
        hashDirectoryFiles(hash, 'arch-lens', archLensDistDir, archLensFiles);
        hashDirectoryFiles(hash, 'arch-engine', engineDistDir, engineFiles);
        hash.update(`compiler\0${compiler}`);
        const identity = hash.digest('hex');
        if (memoize) identityMemo.set(compiler, identity);
        return identity;
    } catch {
        return undefined;
    }
}

// @topic [sha256-hashing, disk-cache-envelope]
/** Process-memoized cache content identity, or `undefined` when fail-closed. */
export function cacheContentIdentity(packageName = 'arch-engine'): string | undefined {
    return contentIdentity({ packageName }, true);
}
