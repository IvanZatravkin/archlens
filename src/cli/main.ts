#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
    analyze,
    compare,
    layoutReview,
    readGit,
    readDirectory,
    mergeBase,
    renamedPaths,
    renderHtml,
    markdownReport,
    Config,
    Snapshot,
    Report,
    validateConfig,
    omitEmbeddedSource,
} from '../core';
const HELP = `ArchLens 0.2.1 legacy viewer — local TypeScript architecture review\n\nUsage:\n  archlens --repo /path/to/repo --base main --head HEAD --out review\n  archlens --base-dir before --head-dir after --out review\n\nOptions:\n  --merge-base              Compare merge-base(base, head) to head (PR semantics)\n  --config path.json        Trusted local analysis configuration (never executes JS)\n  --project tsconfig.json   Repository-relative compiler configuration\n  --max-nodes 140           Diagram cap per level; omitted count stays visible (1–500)\n  --title text              Report title\n  --no-source               Omit embedded source text (graph/signatures still private)\n  --fail-on error|warning   Exit 2 if new findings meet severity threshold\n  --out path                Output directory; refuses to overwrite existing report files\n  --help                    This help\n\nNo accounts, telemetry, LLMs, CDN assets, target builds, checkouts or hooks.\nBoth base and head are immutable Git commits. Fetch branches yourself before running.\nReports contain private source/metadata: keep them local.\n`;
async function main(): Promise<void> {
    const { values: v } = parseArgs({
        options: {
            repo: { type: 'string' },
            base: { type: 'string' },
            head: { type: 'string' },
            out: { type: 'string' },
            'base-dir': { type: 'string' },
            'head-dir': { type: 'string' },
            'merge-base': { type: 'boolean' },
            config: { type: 'string' },
            project: { type: 'string' },
            'max-nodes': { type: 'string' },
            title: { type: 'string' },
            'no-source': { type: 'boolean' },
            'fail-on': { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (v.help) {
        console.log(HELP);
        return;
    }
    if (v['fail-on'] && !['error', 'warning'].includes(v['fail-on']))
        throw new Error('--fail-on must be error or warning');
    if (v.repo && (v['base-dir'] || v['head-dir'])) throw new Error('Choose either --repo or directory snapshots');
    if (!v.repo && (v.base !== undefined || v.head !== undefined || v['merge-base']))
        throw new Error('Git comparison flags require --repo; directory snapshots use --base-dir and --head-dir');
    const out = path.resolve(v.out ?? 'archlens-review');
    for (const file of ['review.html', 'review.json', 'review.md'])
        if (fs.existsSync(path.join(out, file)))
            throw new Error(`Refusing to overwrite ${path.join(out, file)}; choose another --out directory.`);
    const config: Config = validateConfig(v.config ? JSON.parse(fs.readFileSync(v.config, 'utf8')) : {});
    if (v.project) config.project = v.project;
    let base: Snapshot,
        head: Snapshot,
        renames: Record<string, string> = {};
    if (v.repo) {
        if (!v.base) throw new Error('--base is required for Git comparisons');
        const baseRef = v['merge-base'] ? mergeBase(v.repo, v.base, v.head ?? 'HEAD') : v.base;
        base = readGit(v.repo, baseRef, config);
        head = readGit(v.repo, v.head ?? 'HEAD', config);
        renames = renamedPaths(v.repo, base.revision!, head.revision!);
    } else if (v['base-dir'] && v['head-dir']) {
        base = readDirectory(v['base-dir'], 'base', config);
        head = readDirectory(v['head-dir'], 'head', config);
    } else throw new Error('Provide --repo/--base or both --base-dir/--head-dir. Use --help.');
    console.error(
        `Analyzing ${Object.keys(base.files).length} → ${Object.keys(head.files).length} source/config files without executing the target…`,
    );
    const before = analyze(base, config),
        after = analyze(head, config);
    const review = compare(before, after, base, head, config, renames);
    if (v.title) review.title = v.title;
    if (v['no-source']) omitEmbeddedSource(review);
    const report: Report = { ...review, diagrams: await layoutReview(review, Number(v['max-nodes'] ?? 140)) };
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'review.html'), renderHtml(report), { flag: 'wx' });
    fs.writeFileSync(path.join(out, 'review.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
    fs.writeFileSync(path.join(out, 'review.md'), markdownReport(report), { flag: 'wx' });
    console.log(
        JSON.stringify(
            {
                output: out,
                ...report.summary,
                findings: report.findings.length,
                baseMs: before.metrics.elapsedMs,
                headMs: after.metrics.elapsedMs,
            },
            null,
            2,
        ),
    );
    if (
        v['fail-on'] &&
        report.findings.some((f) => f.severity === 'error' || (v['fail-on'] === 'warning' && f.severity === 'warning'))
    )
        process.exitCode = 2;
}
main().catch((error) => {
    console.error('ArchLens: ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
});
