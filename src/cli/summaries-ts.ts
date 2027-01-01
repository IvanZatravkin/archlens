#!/usr/bin/env node
// @feature folder-summary-trees

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { analyze } from '../core/analyze';
import { validateConfig } from '../core/config';
import { readGit, resolveRevision } from '../core/snapshots';
import { isConfig } from '../core/util';
import { readReviewReport } from '../review/stored';
import { encodeSummaries } from '../summaries/encode';
import { buildSummariesFacts, fromAnalysis, fromReview } from '../summaries/facts';
import {
    DEFAULT_SUMMARY_DEPTH,
    DEFAULT_SUMMARY_LAYOUT,
    DEFAULT_SUMMARY_MAX_TOKENS,
    SUGGESTED_ROOT_CLAUDE_LINE,
    type SummariesLayout,
} from '../summaries/model';
import { uncoveredLines } from '../summaries/uncovered';
import { analysisCache } from '../workspace/cache';

const HELP = `ArchLens summaries — emit compact per-folder orientation sections for implementers (never reviewers)

  node dist/cli/summaries.js --repo /path/to/repo [--rev HEAD] --out /path/to/out
  node dist/cli/summaries.js --repo /path/to/repo [--rev HEAD] --layout tree --out /path/to/out
  node dist/cli/summaries.js --report reviews/pr --out /path/to/out

With --layout flat (default), writes one <slug>.md per depth-N production folder plus _root.md, manifest.tsv, and manifest.json.
With --layout tree, writes <out>/ARCHLENS.md and <out>/<rel-dir>/ARCHLENS.md (mirroring folders), <out>/.ignore (!ARCHLENS.md for rg), manifest.tsv, and manifest.json, and prints one suggested root CLAUDE.md line.
Never modifies CLAUDE.md or AGENTS.md, and never writes into the analysed repository unless --out points there explicitly.

--repo path         Git repository path (mutually exclusive with --report)
--rev ref           Git revision to analyze (default HEAD; requires --repo)
--report dir        Report directory written by archlens-review (head side; mutually exclusive with --repo)
--out dir           Output directory (required; refuses non-empty directory unless --force)
--layout mode       Output layout: flat (default) or tree (ARCHLENS.md per folder)
--force             Allow writing into a non-empty --out directory
--cache dir         Optional analysis cache directory (only with --repo)
--config file.json  Trusted data-only analysis configuration (only with --repo)
--project tsconfig  Repository-relative compiler configuration (only with --repo)
--depth N           Max folder depth within package/src roots (default ${DEFAULT_SUMMARY_DEPTH})
--max-tokens N      Target token cap per section (default ${DEFAULT_SUMMARY_MAX_TOKENS}; maxBytes = floor(N * 3.5))
--json              Print manifest.json to stdout
--help              Print this help
`;

function parsePositiveInt(raw: string | undefined, fallback: number, flag: string): number {
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 1) {
        throw new Error(`${flag} must be a positive integer (got ${JSON.stringify(raw)}).`);
    }
    return n;
}

function parseLayout(raw: string | undefined): SummariesLayout {
    if (raw === undefined) return DEFAULT_SUMMARY_LAYOUT;
    if (raw === 'flat' || raw === 'tree') return raw;
    throw new Error(`--layout must be "flat" or "tree" (got ${JSON.stringify(raw)}).`);
}

function writeOutFile(outDir: string, relFile: string, text: string): void {
    const dest = path.resolve(outDir, relFile);
    if (dest !== outDir && !dest.startsWith(outDir + path.sep)) {
        throw new Error(`Refusing to write file outside --out: ${relFile}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text, 'utf8');
}

// @topic summary-tree-encoding
export function main(): void {
    const { values: v } = parseArgs({
        options: {
            repo: { type: 'string' },
            rev: { type: 'string' },
            report: { type: 'string' },
            out: { type: 'string' },
            layout: { type: 'string' },
            force: { type: 'boolean' },
            cache: { type: 'string' },
            config: { type: 'string' },
            project: { type: 'string' },
            depth: { type: 'string' },
            'max-tokens': { type: 'string' },
            json: { type: 'boolean' },
            help: { type: 'boolean' },
        },
    });
    if (v.help) {
        console.log(HELP);
        return;
    }
    if (Boolean(v.repo) === Boolean(v.report)) {
        throw new Error('Specify exactly one of --repo or --report.');
    }
    if (!v.out) throw new Error('--out is required.');
    if (!v.repo && (v.rev || v.cache || v.config || v.project)) {
        throw new Error('--rev, --cache, --config, and --project require --repo.');
    }

    const layout = parseLayout(v.layout);
    const depth = parsePositiveInt(v.depth, DEFAULT_SUMMARY_DEPTH, '--depth');
    const maxTokens = parsePositiveInt(v['max-tokens'], DEFAULT_SUMMARY_MAX_TOKENS, '--max-tokens');

    const outDir = path.resolve(v.out);
    if (fs.existsSync(outDir)) {
        if (!fs.statSync(outDir).isDirectory()) {
            throw new Error(`--out exists and is not a directory: ${v.out}`);
        }
        if (fs.readdirSync(outDir).length > 0 && !v.force) {
            throw new Error(`Output directory already exists and is not empty: ${v.out}`);
        }
    }

    const { input, inventory, diagnostics } = (() => {
        if (v.report) {
            const data = readReviewReport(v.report).data;
            const { inventory, diagnostics } = data.review.head;
            return { input: fromReview(data, { depth, maxTokens }), inventory, diagnostics };
        }
        const repoPath = path.resolve(v.repo!);
        const config = validateConfig(v.config ? JSON.parse(fs.readFileSync(v.config, 'utf8')) : {});
        if (v.project) config.project = v.project;
        const revision = resolveRevision(repoPath, v.rev ?? 'HEAD');
        const snapshot = readGit(repoPath, revision, config);
        const analysis = v.cache
            ? analysisCache(path.resolve(v.cache), config).analyze(snapshot)
            : analyze(snapshot, config);
        const configFilesCount = Object.keys(snapshot.files).filter((p) => isConfig(p)).length;
        return {
            input: fromAnalysis(analysis, snapshot.files, {
                repoName: path.basename(repoPath),
                configFilesCount,
                depth,
                maxTokens,
            }),
            inventory: analysis.inventory,
            diagnostics: analysis.diagnostics,
        };
    })();

    const facts = buildSummariesFacts(input);
    const bundle = encodeSummaries(facts, { layout });
    const uncovered = uncoveredLines(
        input,
        facts.modules.map((m) => m.physicalDir),
        inventory,
        diagnostics,
    );

    fs.mkdirSync(outDir, { recursive: true });
    for (const sec of bundle.sections) {
        writeOutFile(outDir, sec.sectionFile, sec.text);
    }
    if (bundle.ignoreFile) {
        writeOutFile(outDir, bundle.ignoreFile.file, bundle.ignoreFile.text);
    }
    fs.writeFileSync(path.join(outDir, 'manifest.tsv'), bundle.manifestTsv, 'utf8');
    const manifestJson = JSON.stringify(bundle.manifest, null, 2) + '\n';
    fs.writeFileSync(path.join(outDir, 'manifest.json'), manifestJson, 'utf8');

    if (v.json) {
        process.stdout.write(manifestJson);
        for (const line of uncovered) console.error(line);
    } else {
        const m = bundle.manifest;
        console.log(
            `${m.repo}@${m.sha12 ?? 'unpinned'}: sections=${m.sectionCount} (modules=${m.moduleSections}), max=${m.maxSectionTokens}t (${m.maxSectionFolder}), min=${m.minSectionTokens}t (${m.minSectionFolder}) -> ${outDir}`,
        );
        if (layout === 'tree') {
            console.log(`Suggested root CLAUDE.md line:\n${SUGGESTED_ROOT_CLAUDE_LINE}`);
        }
        for (const line of uncovered) console.log(line);
    }
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}
