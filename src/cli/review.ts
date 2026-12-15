#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { validateConfig } from '../core/config';
import { readReviewDirectory } from '../review/snapshot';
import { captureGitRevisions } from './capture';
import { loadCliBundleInputs } from './inputs';
import { assembleReviewBundle } from '../review/assemble';
import { writeReviewReport } from '../review/stored';
import { readLocalFlowsFile, readLocalLinksConnectors } from '../connectors/host';
import { readGitHistoryConnector } from '../connectors/git-history';
import { analysisCache } from '../workspace/cache';
import type { RepositorySnapshot } from '../review/model';
import type { HistoryData } from '../workspace/model';
const HELP = `ArchLens 0.8 — hierarchical system-change workspace

  node dist/cli/review.js --repo /path/to/project --base master --head HEAD --merge-base --out reviews/pr
  node dist/cli/review.js --repo /path/to/project --head HEAD --out reviews/snapshot
  node dist/cli/review.js --base-dir before --head-dir after --out reviews/captured

Writes the review as a folder tree under <out>/report/ (open it with archlens-serve --report <out>),
plus review.html when the review fits one browser string. All tracked paths remain in the inventory;
UTF-8 text (including Markdown and JSON) is captured within explicit size limits.
Binary / excluded / oversized / symlink / submodule entries are labeled, not hidden.
The compiler graph covers supported JS/TS; metadata is not invented runtime flow.
No target execution, checkouts, installs, transport, models or cloud assets.
Execution contexts need HTML module-script roots or explicit execution.entries.
Missing roots/callback contracts remain visible gaps, not invented Main placement.

--config trusted-config.json  Data-only limits, execution entries and callback contracts
--project tsconfig.json       Repository-relative compiler configuration
--title text                  Report title
--history                     Index all first-parent commits between base and head
--structural-history          Also compare intermediate dependencies (implies --history)
--history-limit N             Refuse longer histories instead of silently sampling (default 200)
--broad-threshold N           Tag commits touching this many paths (default 80)
--cache directory             Cache complete history snapshot analyses by source/options hash
--links file.links.yaml       Check a local links file's diagram at head (repeatable); see docs/linked-diagrams.md
--flows file.flows.yaml       Attach reviewer-side before/after flows bound to base, head and fingerprint
--inputs manifest.json        Optional archlens-inputs.json or runtime.json manifest read as inert data
--inputs-base manifest.json   Optional base-revision runtime manifest for runtime delta comparison
--allow-revision-mismatch     Proceed when an input manifest revision differs from capture head/base
--help                        Print this help
`;
async function main() {
    const { values: v } = parseArgs({
        options: {
            repo: { type: 'string' },
            base: { type: 'string' },
            head: { type: 'string' },
            'base-dir': { type: 'string' },
            'head-dir': { type: 'string' },
            'merge-base': { type: 'boolean' },
            out: { type: 'string' },
            config: { type: 'string' },
            project: { type: 'string' },
            title: { type: 'string' },
            history: { type: 'boolean' },
            'structural-history': { type: 'boolean' },
            'history-limit': { type: 'string' },
            'broad-threshold': { type: 'string' },
            cache: { type: 'string' },
            links: { type: 'string', multiple: true },
            flows: { type: 'string' },
            inputs: { type: 'string' },
            'inputs-base': { type: 'string' },
            'allow-revision-mismatch': { type: 'boolean' },
            help: { type: 'boolean' },
        },
    });
    if (v.help) {
        console.log(HELP);
        return;
    }
    if (!!v.repo === !!(v['base-dir'] || v['head-dir'])) throw new Error('Choose --repo or --base-dir/--head-dir.');
    if (!v.repo && (v.base || v.head || v['merge-base'])) throw new Error('Git ref options require --repo.');
    if (v['merge-base'] && !v.base) throw new Error('--merge-base requires --base.');
    const config = validateConfig(v.config ? JSON.parse(fs.readFileSync(v.config, 'utf8')) : {});
    if (v.project) config.project = v.project;
    const out = path.resolve(v.out ?? 'archlens-review');
    for (const name of ['report', 'history.json', 'review.html'])
        if (fs.existsSync(path.join(out, name))) throw new Error('Refusing to overwrite ' + name);
    let base: RepositorySnapshot,
        head: RepositorySnapshot,
        renames: Record<string, string> = {};
    if (v.repo) ({ base, head, renames } = captureGitRevisions(v.repo, v.base, v.head, !!v['merge-base'], config));
    else {
        if (!v['base-dir'] || !v['head-dir']) throw new Error('Both directory sides are required.');
        base = readReviewDirectory(v['base-dir'], 'Before', config);
        head = readReviewDirectory(v['head-dir'], 'After', config);
    }
    console.error(`Inventoried ${base.entries.length} → ${head.entries.length} paths. Analyzing inert source.`);
    const allowRevisionMismatch = Boolean(v['allow-revision-mismatch']);
    const connectorContext = {
        ...(head.revision ? { headRevision: head.revision } : {}),
        capturedFiles: head.files,
        capturedPaths: head.inventory,
        allowRevisionMismatch,
    };
    const baseConnectorContext = {
        ...(base.revision ? { headRevision: base.revision } : {}),
        revisionSide: 'base' as const,
        capturedFiles: base.files,
        capturedPaths: base.inventory,
        allowRevisionMismatch,
    };
    const loadedFlows = v.flows ? readLocalFlowsFile(v.flows) : undefined;
    if (loadedFlows && !loadedFlows.ok) {
        throw new Error(`Invalid flows file ${loadedFlows.path}: ${loadedFlows.error}`);
    }
    const { links: localLinks } = readLocalLinksConnectors(v.links ?? [], connectorContext);
    const repo = v.repo;
    const cliInputs = loadCliBundleInputs({
        inputsPath: v.inputs,
        inputsBasePath: v['inputs-base'],
        headContext: connectorContext,
        baseContext: baseConnectorContext,
        allowRevisionMismatch,
        requireInputsForBase: true,
        repoPath: repo,
        baseRevision: base.revision,
        headRevision: head.revision,
    });
    const links = [...localLinks, ...cliInputs.links];
    let history: HistoryData | undefined;
    if (v.history || v['structural-history']) {
        if (!v.repo || !v.base)
            throw new Error('History requires --repo and --base. Directory snapshots have no verified chronology.');
        const cache = v.cache ? analysisCache(path.resolve(v.cache), config) : undefined;
        history =
            readGitHistoryConnector(
                v.repo,
                base.revision!,
                head.revision!,
                config,
                {
                    structural: !!v['structural-history'],
                    limit: Number(v['history-limit'] ?? 200),
                    broadThreshold: Number(v['broad-threshold'] ?? 80),
                    analyze: cache?.analyze,
                    progress: (done, total, sha) => console.error(`History ${done}/${total}: ${sha.slice(0, 10)}`),
                },
                connectorContext,
            ).facts ?? undefined;
        if (cache) console.error(`History analysis cache: ${JSON.stringify(cache.stats)}`);
    }
    const data = await assembleReviewBundle(base, head, {
        config,
        renames,
        links,
        ...(loadedFlows?.ok ? { flows: loadedFlows.flows } : {}),
        ...(cliInputs.runtime ? { runtime: cliInputs.runtime } : {}),
        ...cliInputs.measured,
        ...(history ? { history } : {}),
        title: v.title ?? (repo ? path.basename(path.resolve(repo)) : 'Captured source comparison'),
    });
    const { htmlRefused } = writeReviewReport(out, data);
    if (htmlRefused) console.error(htmlRefused);
    console.error(
        `Wrote ${path.join(out, htmlRefused ? 'report' : 'review.html')}; ${data.artifacts.filter((f) => f.status !== 'unchanged').length} changed paths. Contains source; keep private.`,
    );
}
main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
