// @feature local-source-review

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Config, Snapshot } from './model';
import { assertPath, isConfig, isSource, pathExcluded, pathSelected, slash } from './util';
const MAX_BUFFER = 256 * 1024 * 1024;
export const READONLY_GIT_FLAGS = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'gc.auto=0',
    '-c',
    'maintenance.auto=false',
] as const;

// @topic git-revision-capture
export function readonlyGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return {
        ...baseEnv,
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_PROTOCOL_FROM_USER: '0',
    };
}

// @topic git-revision-capture
export function git(repo: string, args: string[], input?: string): Buffer {
    return execFileSync('git', [...READONLY_GIT_FLAGS, '-C', repo, ...args], {
        input,
        encoding: undefined,
        maxBuffer: MAX_BUFFER,
        timeout: 120000,
        env: readonlyGitEnv(),
    });
}
// @topic git-revision-capture
export function resolveRevision(repo: string, ref: string): string {
    // oxlint-disable-next-line no-control-regex -- C0 control bytes are deliberately rejected in Git revisions.
    if (!ref || ref.startsWith('-') || /[\x00-\x1f]/.test(ref)) throw new Error('Invalid Git revision');
    const sha = git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])
        .toString()
        .trim();
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error('Git returned invalid commit id');
    return sha;
}
// @topic git-revision-capture
export function mergeBase(repo: string, base: string, head: string): string {
    return git(repo, ['merge-base', resolveRevision(repo, base), resolveRevision(repo, head)])
        .toString()
        .trim();
}
// @topic git-revision-capture
export function isAncestor(repo: string, ancestorRef: string, descendantRef: string): boolean | undefined {
    try {
        const anc = resolveRevision(repo, ancestorRef);
        const desc = resolveRevision(repo, descendantRef);
        git(repo, ['merge-base', '--is-ancestor', anc, desc]);
        return true;
    } catch (error) {
        if (error && typeof error === 'object' && 'status' in error && (error as { status?: number }).status === 1) {
            return false;
        }
        return undefined;
    }
}
// @topic git-revision-capture
export function renamedPaths(repo: string, base: string, head: string): Record<string, string> {
    const records = git(repo, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--name-status',
        '-z',
        '-M',
        resolveRevision(repo, base),
        resolveRevision(repo, head),
        '--',
    ])
        .toString()
        .split('\0');
    const renames: Record<string, string> = {};
    for (let i = 0; i < records.length - 1;) {
        const status = records[i++]!,
            old = records[i++]!;
        if (status.startsWith('R') || status.startsWith('C')) {
            const next = records[i++]!;
            if (status.startsWith('R')) renames[next] = old;
        }
    }
    return renames;
}
// @topic git-revision-capture
export function readGit(repo: string, ref: string, config: Config = {}): Snapshot {
    const revision = resolveRevision(repo, ref);
    const entries = git(repo, ['ls-tree', '-r', '-z', '-l', revision])
        .toString()
        .split('\0')
        .filter(Boolean)
        .map((record) => {
            const i = record.indexOf('\t');
            const [mode, type, oid, size] = record.slice(0, i).trim().split(/\s+/);
            return { mode, type, oid: oid!, size: Number(size), file: record.slice(i + 1) };
        });
    const inventory = entries.map((e) => e.file),
        max = config.maxFileBytes ?? 2 * 1024 * 1024;
    const selected = entries.filter(
        (e) =>
            e.type === 'blob' &&
            e.mode !== '120000' &&
            (isSource(e.file) || isConfig(e.file)) &&
            pathSelected(e.file, config),
    );
    if (selected.some((e) => !Number.isFinite(e.size)))
        throw new Error(
            'A Git source blob is missing locally. Fetch required objects yourself before running; automatic fetching is disabled.',
        );
    if (selected.length > (config.maxFiles ?? 20000)) throw new Error(`Snapshot exceeds maxFiles (${selected.length})`);
    if (selected.some((e) => e.size > max))
        throw new Error(`Source exceeds maxFileBytes: ${selected.find((e) => e.size > max)!.file}`);
    const total = selected.reduce((s, e) => s + e.size, 0);
    if (total > (config.maxTotalBytes ?? 128 * 1024 * 1024))
        throw new Error(`Snapshot source exceeds byte budget (${total})`);
    const files: Record<string, string> = Object.create(null);
    if (selected.length) {
        const output = git(repo, ['cat-file', '--batch'], selected.map((e) => e.oid).join('\n') + '\n');
        let pos = 0;
        for (const entry of selected) {
            assertPath(entry.file);
            const end = output.indexOf(10, pos);
            const [oid, type, size] = output.subarray(pos, end).toString().split(' ');
            if (oid !== entry.oid || type !== 'blob' || Number(size) !== entry.size)
                throw new Error('Invalid cat-file batch response');
            pos = end + 1;
            files[entry.file] = output.subarray(pos, pos + entry.size).toString('utf8');
            pos += entry.size + 1;
        }
    }
    return {
        label: ref,
        revision,
        files,
        inventory,
        scope: 'repository',
        scopeNote: `Tracked JS/TS plus compiler configuration at ${revision}; symlinks and submodules not followed.`,
    };
}
// @topic git-revision-capture
export function readDirectory(root: string, label: string, config: Config = {}): Snapshot {
    root = path.resolve(root);
    const files: Record<string, string> = Object.create(null),
        inventory = new Set<string>();
    let bytes = 0;
    const visit = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const absolute = path.join(dir, entry.name),
                relative = slash(path.relative(root, absolute));
            if (relative === 'pnpm-workspace.yaml') inventory.add(relative);
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) {
                if (pathExcluded(relative, config) || pathExcluded(relative + '/', config)) continue;
                // Cargo's build output sits in `target/` beside the manifest that owns it.
                if (entry.name === 'target' && fs.existsSync(path.join(dir, 'Cargo.toml'))) continue;
                visit(absolute);
            } else if (entry.isFile()) {
                inventory.add(relative);
                if ((isSource(relative) || isConfig(relative)) && pathSelected(relative, config)) {
                    const size = fs.statSync(absolute).size;
                    if (size > (config.maxFileBytes ?? 2 * 1024 * 1024))
                        throw new Error(`Source exceeds maxFileBytes: ${relative}`);
                    bytes += size;
                    if (bytes > (config.maxTotalBytes ?? 128 * 1024 * 1024))
                        throw new Error('Snapshot exceeds total byte budget');
                    if (Object.keys(files).length >= (config.maxFiles ?? 20000))
                        throw new Error('Snapshot exceeds maxFiles');
                    files[relative] = fs.readFileSync(absolute, 'utf8');
                }
            }
        }
    };
    visit(root);
    if (Object.keys(files).length > (config.maxFiles ?? 20000)) throw new Error('Snapshot exceeds maxFiles');
    return {
        label,
        files,
        inventory: [...inventory],
        scope: 'subset',
        scopeNote: 'Directory snapshot; not a verified full Git checkout. Symlinks are not followed.',
    };
}
