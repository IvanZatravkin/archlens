// @feature local-source-review

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { git, resolveRevision } from '../core/snapshots';
import { isSecretEnvFile } from '../core/env-file';
import { assertPath, pathSelected, slash } from '../core/util';
import type { Config } from '../core/model';
import type { Entry, RepositorySnapshot } from './model';
const obviousBinary =
    /\.(?:png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|zip|gz|7z|pdf|wasm|mp[34]|ogg|wav|exe|dll|so|bin)$/i;
function decode(buffer: Buffer): string | undefined {
    if (buffer.includes(0)) return;
    try {
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    } catch {
        return;
    }
}
function classify(file: string, mode: string, size: number, config: Config): Entry['availability'] {
    if (mode === '160000') return 'submodule';
    if (mode === '120000') return 'symlink';
    if (!pathSelected(file, config) || isSecretEnvFile(file)) return 'excluded';
    if (obviousBinary.test(file)) return 'binary';
    if (size > (config.maxFileBytes ?? 2 * 1024 * 1024)) return 'oversize';
    return 'embedded';
}
// @topic git-revision-capture
/** Full tracked inventory, bounded inert UTF-8 text, immutable Git objects. */
export function readReviewGit(repo: string, ref: string, config: Config = {}): RepositorySnapshot {
    const revision = resolveRevision(repo, ref);
    const entries: Entry[] = git(repo, ['ls-tree', '-r', '-z', '-l', revision])
        .toString()
        .split('\0')
        .filter(Boolean)
        .map((record) => {
            const tab = record.indexOf('\t');
            const [mode, type, oid, sizeText] = record.slice(0, tab).trim().split(/\s+/);
            const file = record.slice(tab + 1),
                size = Number(sizeText);
            assertPath(file);
            return {
                path: file,
                oid,
                mode,
                size: Number.isFinite(size) ? size : undefined,
                availability: classify(file, mode!, type === 'commit' ? 0 : size, config),
            };
        });
    const chosen = entries.filter((e) => e.availability === 'embedded');
    if (chosen.some((e) => e.size === undefined))
        throw new Error('Missing local Git object; automatic fetch is disabled.');
    if (chosen.length > (config.maxFiles ?? 20000))
        throw new Error('Text capture exceeds maxFiles; inventory is not silently truncated.');
    if (chosen.reduce((n, e) => n + e.size!, 0) > (config.maxTotalBytes ?? 128 * 1024 * 1024))
        throw new Error('Text capture exceeds maxTotalBytes; supply explicit limits/exclusions.');
    const files: Record<string, string> = Object.create(null);
    if (chosen.length) {
        const bytes = git(repo, ['cat-file', '--batch'], chosen.map((e) => e.oid).join('\n') + '\n');
        let offset = 0;
        for (const e of chosen) {
            const end = bytes.indexOf(10, offset);
            const [oid, type, size] = bytes.subarray(offset, end).toString().split(' ');
            if (oid !== e.oid || type !== 'blob' || Number(size) !== e.size)
                throw new Error('Invalid Git batch response');
            offset = end + 1;
            const text = decode(bytes.subarray(offset, offset + e.size!));
            offset += e.size! + 1;
            if (text === undefined) e.availability = 'binary';
            else files[e.path] = text;
        }
    }
    return {
        label: ref,
        revision,
        files,
        entries,
        inventory: entries.map((e) => e.path),
        scope: 'repository',
        scopeNote:
            'All tracked paths inventoried; bounded UTF-8 text embedded. Binary, excluded, oversized, symlink and submodule entries remain visible. No target code executed.',
    };
}
// @topic git-revision-capture
/** Fixture/working tree mode; never follows symlinks and never claims Git completeness. */
export function readReviewDirectory(root: string, label: string, config: Config = {}): RepositorySnapshot {
    root = path.resolve(root);
    const entries: Entry[] = [],
        files: Record<string, string> = Object.create(null);
    let bytes = 0;
    const walk = (dir: string) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const abs = path.join(dir, ent.name),
                file = slash(path.relative(root, abs));
            if (ent.isDirectory()) {
                if (ent.name === '.git' || ent.name === 'node_modules') continue;
                // Cargo's build output sits in `target/` beside the manifest that owns it.
                if (ent.name === 'target' && fs.existsSync(path.join(dir, 'Cargo.toml'))) continue;
                walk(abs);
                continue;
            }
            const stat = fs.lstatSync(abs),
                mode = ent.isSymbolicLink() ? '120000' : '100644';
            const availability = classify(file, mode, stat.size, config);
            const e: Entry = {
                path: file,
                mode,
                size: stat.size,
                availability,
            };
            // A `.env` file is hashed, never kept: without an id its change would not show.
            const secret = availability === 'excluded' && isSecretEnvFile(file);
            if (availability === 'embedded' || availability === 'binary' || secret) {
                if (stat.size <= (config.maxFileBytes ?? 2 * 1024 * 1024)) {
                    const raw = fs.readFileSync(abs);
                    e.oid = createHash('sha256').update(raw).digest('hex');
                    if (availability === 'embedded') {
                        const text = decode(raw);
                        if (text === undefined) e.availability = 'binary';
                        else {
                            files[file] = text;
                            bytes += raw.length;
                        }
                    }
                }
            }
            entries.push(e);
            if (entries.length > (config.maxFiles ?? 20000) || bytes > (config.maxTotalBytes ?? 128 * 1024 * 1024))
                throw new Error('Directory snapshot exceeds configured capture limits');
        }
    };
    walk(root);
    return {
        label,
        files,
        entries,
        inventory: entries.map((e) => e.path),
        scope: 'subset',
        scopeNote:
            'Directory input, not a verified full Git snapshot. .git, node_modules and Cargo target/ not traversed; symlinks not followed.',
    };
}
