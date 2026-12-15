import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { compilerIdentity } from '../core/engine-contract';
import { analyze } from '../core/analyze';
import type { Analysis, Config, Snapshot } from '../core/model';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
/** Full snapshot/options cache: more conservative than AST-local caching, but cross-file safe. */
export function analysisCache(directory: string, config: Config = {}) {
    fs.mkdirSync(directory, { recursive: true });
    const core = path.resolve(__dirname, '../core');
    const implementation = fs
        .readdirSync(core)
        .filter((p) => p.endsWith('.js'))
        .sort()
        .map((p) => fs.readFileSync(path.join(core, p), 'utf8'))
        .join('\0');
    const stats = { hits: 0, misses: 0, invalid: 0 };
    return {
        stats,
        analyze(snapshot: Snapshot): Analysis {
            const version = hash(
                `workspace-cache/3\0${compilerIdentity()}\0${implementation}\0${JSON.stringify(config)}`,
            );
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
