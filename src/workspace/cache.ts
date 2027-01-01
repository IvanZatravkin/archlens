// @feature workspace-review-viewer

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { cacheContentIdentity } from '../core/cache-identity';
import { analyze } from '../core/analyze';
import type { Analysis, Config, Snapshot } from '../core/model';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
// @topic disk-cache-envelope
/** Full snapshot/options cache: more conservative than AST-local caching, but cross-file safe. */
export function analysisCache(directory: string, config: Config = {}) {
    const stats = { hits: 0, misses: 0, invalid: 0 };
    return {
        stats,
        analyze(snapshot: Snapshot): Analysis {
            const identity = cacheContentIdentity();
            if (!identity) {
                stats.misses++;
                return analyze(snapshot, config);
            }
            const version = hash(`workspace-cache/5\0${identity}\0${JSON.stringify(config)}`);
            const key = hash(
                version +
                    '\0' +
                    JSON.stringify({
                        files: Object.entries(snapshot.files).sort(([a], [b]) => a.localeCompare(b)),
                        scope: snapshot.scope,
                        scopeNote: snapshot.scopeNote,
                        inventory: snapshot.inventory,
                    }),
            );
            const file = path.join(directory, key + '.json.gz');
            if (fs.existsSync(file))
                try {
                    if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink())
                        throw new Error('Cache is not a regular file');
                    const wrap = JSON.parse(
                        gunzipSync(fs.readFileSync(file), { maxOutputLength: 512 * 1024 * 1024 }).toString(),
                    );
                    if (
                        wrap.key !== key ||
                        hash(JSON.stringify(wrap.analysis)) !== wrap.digest ||
                        !Array.isArray(wrap.analysis.nodes) ||
                        !Array.isArray(wrap.analysis.edges)
                    )
                        throw new Error('Invalid cache');
                    stats.hits++;
                    return { ...wrap.analysis, label: snapshot.label, revision: snapshot.revision };
                } catch {
                    stats.invalid++;
                }
            stats.misses++;
            const result = analyze(snapshot, config);
            const bytes = gzipSync(JSON.stringify({ key, digest: hash(JSON.stringify(result)), analysis: result }));
            fs.mkdirSync(directory, { recursive: true });
            const temp = path.join(directory, randomUUID() + '.tmp');
            try {
                fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
                fs.renameSync(temp, file);
            } finally {
                fs.rmSync(temp, { force: true });
            }
            return result;
        },
    };
}
