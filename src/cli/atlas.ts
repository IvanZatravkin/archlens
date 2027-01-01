#!/usr/bin/env node
// @feature standalone-code-atlas

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
    analyze,
    compare,
    readDirectory,
    readGit,
    mergeBase,
    renamedPaths,
    validateConfig,
    omitEmbeddedSource,
} from '../core';
import type { Config, Snapshot } from '../core';
import { atlasData, renderAtlasHtml } from '../atlas/report';
const HELP = `ArchLens 0.2 — local hierarchical code atlas

Explore a complete local Git snapshot:
  node dist/cli/atlas.js --repo /path/to/project --head HEAD --out reviews/explore
Review a branch against its merge base:
  node dist/cli/atlas.js --repo /path/to/project --base master --head HEAD --merge-base --out reviews/pr
Compare captured directories:
  node dist/cli/atlas.js --base-dir before --head-dir after --out reviews/compare
Explore a working directory (unverified scope):
  node dist/cli/atlas.js --directory /path/to/project --out reviews/working

Options:
  --config config.json     Trusted JSON configuration, same format as 0.1
  --project tsconfig.json  Compiler config relative to the repository
  --title text             Local report title
  --no-source              Omit embedded source; metadata still sensitive
  --help                   This help

No account, LLM, telemetry, CDN, target builds, installs, checkouts or Git fetches.
Outputs atlas.html and atlas.json. Existing files are never silently overwritten.
The old review CLI remains available at dist/cli/main.js.
`;
async function main() {
    const { values: v } = parseArgs({
        options: {
            repo: { type: 'string' },
            head: { type: 'string' },
            base: { type: 'string' },
            out: { type: 'string' },
            directory: { type: 'string' },
            'base-dir': { type: 'string' },
            'head-dir': { type: 'string' },
            'merge-base': { type: 'boolean' },
            config: { type: 'string' },
            project: { type: 'string' },
            title: { type: 'string' },
            'no-source': { type: 'boolean' },
            help: { type: 'boolean' },
        },
    });
    if (v.help) {
        console.log(HELP);
        return;
    }
    const modes = [!!v.repo, !!v.directory, !!(v['base-dir'] || v['head-dir'])].filter(Boolean).length;
    if (!v.repo && (v.base || v.head || v['merge-base']))
        throw new Error('--base, --head and --merge-base require --repo.');
    if (v['merge-base'] && !v.base) throw new Error('--merge-base requires --base.');
    if (modes !== 1) throw new Error('Choose exactly one source: --repo, --directory, or --base-dir/--head-dir.');
    const out = path.resolve(v.out ?? 'archlens-atlas');
    for (const name of ['atlas.html', 'atlas.json'])
        if (fs.existsSync(path.join(out, name))) throw new Error('Refusing to overwrite ' + path.join(out, name));
    const config: Config = validateConfig(v.config ? JSON.parse(fs.readFileSync(v.config, 'utf8')) : {});
    if (v.project) config.project = v.project;
    let base: Snapshot,
        head: Snapshot,
        renames: Record<string, string> = {};
    if (v.repo) {
        head = readGit(v.repo, v.head ?? 'HEAD', config);
        const ref = v.base
            ? v['merge-base']
                ? mergeBase(v.repo, v.base, v.head ?? 'HEAD')
                : v.base
            : (v.head ?? 'HEAD');
        base = v.base ? readGit(v.repo, ref, config) : head;
        if (v.base) renames = renamedPaths(v.repo, base.revision!, head.revision!);
    } else if (v.directory) {
        head = readDirectory(v.directory, 'Working directory', config);
        base = head;
    } else {
        if (!v['base-dir'] || !v['head-dir']) throw new Error('Both --base-dir and --head-dir are required.');
        base = readDirectory(v['base-dir'], 'Before', config);
        head = readDirectory(v['head-dir'], 'After', config);
    }
    if (v['merge-base'] && !v.base) throw new Error('--merge-base requires --base.');
    console.error(
        `Indexing inert source: ${Object.keys(base.files).length} → ${Object.keys(head.files).length} inputs`,
    );
    const a = analyze(base, config),
        b = base === head ? a : analyze(head, config),
        review = compare(a, b, base, head, config, renames);
    review.title =
        v.title ??
        (v.repo
            ? path.basename(path.resolve(v.repo))
            : v.directory
              ? path.basename(path.resolve(v.directory))
              : 'Architecture comparison');
    if (v['no-source']) omitEmbeddedSource(review);
    const data = atlasData(review);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'atlas.html'), renderAtlasHtml(data), { flag: 'wx' });
    fs.writeFileSync(path.join(out, 'atlas.json'), JSON.stringify(data), { flag: 'wx' });
    console.log(
        JSON.stringify(
            {
                output: out,
                files: b.metrics.files,
                declarations: b.metrics.nodes,
                relationships: b.metrics.edges,
                unknowns: b.unknowns.length,
                scope: b.scope,
                baseMs: a.metrics.elapsedMs,
                headMs: b.metrics.elapsedMs,
            },
            null,
            2,
        ),
    );
}
main().catch((error) => {
    console.error('ArchLens atlas: ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
});
