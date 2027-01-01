// @feature folder-summary-trees

import { shortPathInDir } from './facts';
import {
    DEFAULT_SUMMARY_LAYOUT,
    SUGGESTED_ROOT_CLAUDE_LINE,
    TREE_IGNORE_FILENAME,
    TREE_IGNORE_LINE,
    TREE_SUMMARY_FILENAME,
    type ModuleSummaryFacts,
    type RootSummaryFacts,
    type SummariesBundle,
    type SummariesFacts,
    type SummariesLayout,
    type SummariesManifestSection,
    type SummaryExportFact,
    type SummarySectionOutput,
    type TestCommandFact,
} from './model';

const encoder = new TextEncoder();

// @topic text-truncation
export function utf8Bytes(text: string): number {
    return encoder.encode(text).length;
}

// @topic text-truncation
export function approxTokens(text: string): number {
    return Math.round(utf8Bytes(text) / 3.5);
}

// @topic summary-tree-encoding
export function wrapBlock(
    sha12: string | null,
    lines: readonly string[],
    layout: SummariesLayout = DEFAULT_SUMMARY_LAYOUT,
): string {
    const rev = sha12 ?? 'unpinned';
    const header =
        layout === 'tree'
            ? [`<!-- archlens:rev:${rev} -->`, `## ArchLens (generated from code at ${rev}; facts, not rules)`, '']
            : [
                  '<!-- archlens:start -->',
                  `<!-- archlens:rev:${rev} -->`,
                  `## ArchLens (generated from code at ${rev}; facts, not rules)`,
                  '',
              ];
    const footer = layout === 'tree' ? [''] : ['<!-- archlens:end -->', ''];
    return [...header, ...lines, ...footer].join('\n');
}

// @topic text-truncation
export function truncateSig(sig: string, maxLen: number): string {
    const clean = sig.replace(/\s+/g, ' ').replace(/`/g, "'").trim();
    if (clean.length <= maxLen) return clean;
    return clean.slice(0, Math.max(1, maxLen - 1)) + '…';
}

function truncateRole(role: string, maxLen: number): string {
    const clean = role.replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) return clean;
    const limit = Math.max(1, maxLen - 1);
    let cut = clean.slice(0, limit);
    const lastSpace = cut.lastIndexOf(' ');
    if (lastSpace > Math.floor(limit * 0.55)) {
        cut = cut.slice(0, lastSpace);
    }
    cut = cut.replace(/[,;:\s]+$/, '');
    if ((cut.match(/`/g)?.length ?? 0) % 2 === 1) {
        cut += '`';
    }
    return cut + '…';
}

interface ModulePreset {
    maxFiles: number;
    roleLen: number;
    maxEntries: number;
    maxSigExps: number;
    maxNameExps: number;
    maxDeps: number;
    maxDepSymbols: number;
    maxUsedBy: number;
    maxExtPkgs: number;
    maxReuse: number;
    maxReuseSig: number;
    maxWidely: number;
    sigLen: number;
    maxTests: number;
    compactTests: boolean;
}

const MODULE_PRESETS: readonly ModulePreset[] = [
    {
        maxFiles: 12,
        roleLen: 120,
        maxEntries: 2,
        maxSigExps: 2,
        maxNameExps: 20,
        maxDeps: 3,
        maxDepSymbols: 4,
        maxUsedBy: 2,
        maxExtPkgs: 3,
        maxReuse: 6,
        maxReuseSig: 2,
        maxWidely: 10,
        sigLen: 28,
        maxTests: Infinity,
        compactTests: false,
    },
    {
        maxFiles: 10,
        roleLen: 100,
        maxEntries: 2,
        maxSigExps: 1,
        maxNameExps: 10,
        maxDeps: 2,
        maxDepSymbols: 4,
        maxUsedBy: 2,
        maxExtPkgs: 2,
        maxReuse: 4,
        maxReuseSig: 1,
        maxWidely: 6,
        sigLen: 26,
        maxTests: 12,
        compactTests: true,
    },
    {
        maxFiles: 8,
        roleLen: 88,
        maxEntries: 1,
        maxSigExps: 1,
        maxNameExps: 8,
        maxDeps: 2,
        maxDepSymbols: 4,
        maxUsedBy: 2,
        maxExtPkgs: 2,
        maxReuse: 2,
        maxReuseSig: 0,
        maxWidely: 4,
        sigLen: 26,
        maxTests: 8,
        compactTests: true,
    },
    {
        maxFiles: 7,
        roleLen: 76,
        maxEntries: 1,
        maxSigExps: 1,
        maxNameExps: 8,
        maxDeps: 2,
        maxDepSymbols: 3,
        maxUsedBy: 2,
        maxExtPkgs: 1,
        maxReuse: 0,
        maxReuseSig: 0,
        maxWidely: 2,
        sigLen: 22,
        maxTests: 6,
        compactTests: true,
    },
    {
        maxFiles: 6,
        roleLen: 72,
        maxEntries: 1,
        maxSigExps: 0,
        maxNameExps: 8,
        maxDeps: 2,
        maxDepSymbols: 2,
        maxUsedBy: 2,
        maxExtPkgs: 1,
        maxReuse: 0,
        maxReuseSig: 0,
        maxWidely: 0,
        sigLen: 18,
        maxTests: 5,
        compactTests: true,
    },
    {
        maxFiles: 5,
        roleLen: 64,
        maxEntries: 1,
        maxSigExps: 0,
        maxNameExps: 6,
        maxDeps: 2,
        maxDepSymbols: 2,
        maxUsedBy: 1,
        maxExtPkgs: 1,
        maxReuse: 0,
        maxReuseSig: 0,
        maxWidely: 0,
        sigLen: 18,
        maxTests: 4,
        compactTests: true,
    },
    {
        maxFiles: 4,
        roleLen: 60,
        maxEntries: 1,
        maxSigExps: 0,
        maxNameExps: 5,
        maxDeps: 2,
        maxDepSymbols: 0,
        maxUsedBy: 1,
        maxExtPkgs: 1,
        maxReuse: 0,
        maxReuseSig: 0,
        maxWidely: 0,
        sigLen: 16,
        maxTests: 4,
        compactTests: true,
    },
    {
        maxFiles: 4,
        roleLen: 52,
        maxEntries: 1,
        maxSigExps: 0,
        maxNameExps: 4,
        maxDeps: 1,
        maxDepSymbols: 0,
        maxUsedBy: 1,
        maxExtPkgs: 0,
        maxReuse: 0,
        maxReuseSig: 0,
        maxWidely: 0,
        sigLen: 16,
        maxTests: 3,
        compactTests: true,
    },
    {
        maxFiles: 3,
        roleLen: 48,
        maxEntries: 1,
        maxSigExps: 0,
        maxNameExps: 3,
        maxDeps: 1,
        maxDepSymbols: 0,
        maxUsedBy: 1,
        maxExtPkgs: 0,
        maxReuse: 0,
        maxReuseSig: 0,
        maxWidely: 0,
        sigLen: 16,
        maxTests: 2,
        compactTests: true,
    },
    {
        maxFiles: 2,
        roleLen: 44,
        maxEntries: 0,
        maxSigExps: 0,
        maxNameExps: 2,
        maxDeps: 1,
        maxDepSymbols: 0,
        maxUsedBy: 1,
        maxExtPkgs: 0,
        maxReuse: 0,
        maxReuseSig: 0,
        maxWidely: 0,
        sigLen: 16,
        maxTests: 2,
        compactTests: true,
    },
    {
        maxFiles: 2,
        roleLen: 40,
        maxEntries: 0,
        maxSigExps: 0,
        maxNameExps: 2,
        maxDeps: 1,
        maxDepSymbols: 0,
        maxUsedBy: 1,
        maxExtPkgs: 0,
        maxReuse: 0,
        maxReuseSig: 0,
        maxWidely: 0,
        sigLen: 16,
        maxTests: 1,
        compactTests: true,
    },
    {
        maxFiles: 0,
        roleLen: 40,
        maxEntries: 0,
        maxSigExps: 0,
        maxNameExps: 0,
        maxDeps: 0,
        maxDepSymbols: 0,
        maxUsedBy: 0,
        maxExtPkgs: 0,
        maxReuse: 0,
        maxReuseSig: 0,
        maxWidely: 0,
        sigLen: 16,
        maxTests: 1,
        compactTests: true,
    },
];

function withinBudget(text: string, maxTokens: number, maxBytes: number): boolean {
    return approxTokens(text) <= maxTokens && utf8Bytes(text) <= maxBytes;
}

function renderRoot(facts: SummariesFacts, root: RootSummaryFacts, layout: SummariesLayout): string {
    const areaItems = root.topAreas.map((a) => `\`${a.area}\` (${a.modules}m, ${a.files}f, ${a.lines}L)`);
    const render = (maxAreas: number, maxTooling: number): string => {
        const shownAreas = areaItems.slice(0, maxAreas);
        const remAreas = areaItems.length - shownAreas.length;
        const shownTooling = root.toolingEntries.slice(0, maxTooling).map((t) => `\`${t}\``);
        const remTooling = root.toolingEntries.length - shownTooling.length;
        const pm = root.packageManager ?? 'pnpm';
        const checksLine = root.checkCommands.length
            ? `- **Checks** (\`${pm}\`): ${root.checkCommands.map((c) => `\`${c}\``).join(', ')}`
            : undefined;
        const lines = [
            `Repo \`${facts.repo}\`: ${root.prodFilesCount} production/tooling files (${root.totalLines}L) across ${root.moduleCount} depth-${facts.depth} modules, ${root.crossModuleEdgeCount} cross-module edges.`,
            '',
            `- **Top-level areas**: ${shownAreas.join(', ') || 'none'}${remAreas > 0 ? `, +${remAreas}` : ''}`,
            ...(checksLine ? [checksLine] : []),
            `- **Entry points & tooling**: ${shownTooling.join(', ') || 'see subfolder summaries'}${remTooling > 0 ? `, +${remTooling} more` : ''}`,
            `- **Not covered**: computed or unresolved import targets, runtime-only loading, worker \`postMessage\`, DOM/event bindings, ${root.excludedStats.testFiles} test files, ${root.excludedStats.generatedFiles} generated / ${root.excludedStats.configFiles} config files.`,
        ];
        return wrapBlock(facts.sha12, lines, layout);
    };

    const ladders: readonly [number, number][] = [
        [8, 5],
        [6, 4],
        [5, 3],
        [4, 2],
        [3, 2],
        [2, 1],
    ];
    let fallback = '';
    for (const [ma, mt] of ladders) {
        const cand = render(ma, mt);
        fallback = cand;
        if (withinBudget(cand, facts.maxTokens, facts.maxBytes)) return cand;
    }
    return fallback;
}

function formatModuleTestsLine(tests: readonly TestCommandFact[], p: ModulePreset): string {
    if (tests.length === 1) {
        return `- **Tests**: \`${tests[0]!.command}\``;
    }
    const first = tests[0]!;
    const suffix = ` ${first.file}`;
    const prefixCand = first.command.endsWith(suffix) ? first.command.slice(0, -suffix.length) : undefined;
    const commonPrefix =
        prefixCand && tests.every((t) => t.command === `${prefixCand} ${t.file}`) ? prefixCand : undefined;

    if (!p.compactTests) {
        if (commonPrefix) {
            return `- **Tests** (\`${commonPrefix}\`): ${tests.map((t) => `\`${t.file}\``).join(', ')}`;
        }
        return `- **Tests**: ${tests.map((t) => `\`${t.command}\``).join(', ')}`;
    }

    interface CompactTestItem {
        rendered: string;
        count: number;
        own: boolean;
        order: number;
    }
    const parseItem = (t: TestCommandFact) => {
        const cmdPrefix = commonPrefix
            ? ''
            : t.command.endsWith(` ${t.file}`)
              ? t.command.slice(0, -(t.file.length + 1))
              : undefined;
        const slash = t.file.lastIndexOf('/');
        const dir = slash >= 0 ? t.file.slice(0, slash) : '';
        const base = slash >= 0 ? t.file.slice(slash + 1) : t.file;
        const match = /^([A-Za-z0-9]+)-[^/]+?(\.(?:test|spec|e2e|pw)\.[A-Za-z0-9]+|\.[^./]+)$/i.exec(base);
        const groupKey =
            cmdPrefix !== undefined && match ? `${cmdPrefix}\0${dir}\0${match[1]!}\0${match[2]!}` : undefined;
        return { cmdPrefix, dir, stemPrefix: match?.[1], ext: match?.[2], groupKey };
    };

    const parsed = tests.map(parseItem);
    const groupCounts = new Map<string, number>();
    for (const item of parsed) {
        if (item.groupKey) groupCounts.set(item.groupKey, (groupCounts.get(item.groupKey) ?? 0) + 1);
    }

    const items: CompactTestItem[] = [];
    const seenGroups = new Set<string>();
    for (let i = 0; i < tests.length; i++) {
        const t = tests[i]!;
        const meta = parsed[i]!;
        if (meta.groupKey && (groupCounts.get(meta.groupKey) ?? 0) >= 2) {
            if (seenGroups.has(meta.groupKey)) continue;
            seenGroups.add(meta.groupKey);
            const count = groupCounts.get(meta.groupKey)!;
            const pattern = `${meta.dir ? `${meta.dir}/` : ''}${meta.stemPrefix}-*${meta.ext}`;
            const label = !commonPrefix && meta.cmdPrefix ? `${meta.cmdPrefix} ${pattern}` : pattern;
            const anyOwn = tests.some((cand, j) => parsed[j]!.groupKey === meta.groupKey && cand.own);
            items.push({ rendered: `\`${label}\` (${count})`, count, own: anyOwn, order: i });
        } else {
            const label = commonPrefix ? t.file : t.command;
            items.push({ rendered: `\`${label}\``, count: 1, own: t.own, order: i });
        }
    }

    items.sort(
        (a, b) =>
            Number(!a.own) - Number(!b.own) ||
            (b.count > 1 ? b.count : 0) - (a.count > 1 ? a.count : 0) ||
            a.order - b.order,
    );

    const shown = items.slice(0, Math.max(1, p.maxTests));
    const shownCount = shown.reduce((sum, it) => sum + it.count, 0);
    const rem = tests.length - shownCount;
    const hasCompacted = rem > 0 || items.some((it) => it.count > 1);
    const body = `${shown.map((it) => it.rendered).join(', ')}${rem > 0 ? `, +${rem}` : ''}`;

    if (commonPrefix) {
        return hasCompacted
            ? `- **Tests** (\`${commonPrefix}\`, ${tests.length}): ${body}`
            : `- **Tests** (\`${commonPrefix}\`): ${body}`;
    }
    return hasCompacted ? `- **Tests** (${tests.length}): ${body}` : `- **Tests**: ${body}`;
}

function renderModuleWithPreset(
    sha12: string | null,
    m: ModuleSummaryFacts,
    p: ModulePreset,
    layout: SummariesLayout,
): string {
    const lines = [
        `Module \`${m.module}\` (\`${m.physicalDir}\`): ${m.filesCount} files, ${m.lines}L; fan-in ${m.fanInM}m/${m.fanInE}e, fan-out ${m.fanOutM}m/${m.fanOutE}e.`,
        '',
    ];
    if (m.entryPoints.length && p.maxEntries > 0) {
        const epItems = m.entryPoints
            .slice(0, p.maxEntries)
            .map((ep) => (ep.reason === 'CLI' ? `\`${ep.label}\`` : `\`${ep.label}\` (${ep.reason})`));
        lines.push(`- **Entry points**: ${epItems.join(', ')}`);
    }
    if (m.files.length && p.maxFiles > 0) {
        const shown = m.files.slice(0, p.maxFiles);
        const rem = m.files.length - shown.length;
        const withRole = shown.filter((f) => Boolean(f.role));
        const withoutRole = shown.filter((f) => !f.role);
        const summaryPrefix =
            rem > 0
                ? `- **Files** (${m.files.length}; top ${shown.length} by callers/exports/lines, +${rem} omitted)`
                : `- **Files** (${m.files.length})`;
        if (withRole.length === 0) {
            const names = withoutRole.map((f) => `\`${shortPathInDir(f.file, m.physicalDir)}\``).join(', ');
            lines.push(`${summaryPrefix}: ${names}`);
        } else {
            lines.push(`${summaryPrefix}:`);
            for (const f of withRole) {
                const sf = shortPathInDir(f.file, m.physicalDir);
                lines.push(`  - \`${sf}\`: ${truncateRole(f.role!, p.roleLen)}`);
            }
            if (withoutRole.length) {
                const other = withoutRole.map((f) => `\`${shortPathInDir(f.file, m.physicalDir)}\``).join(', ');
                lines.push(`  - Other: ${other}`);
            }
        }
    }
    if (m.exports.length && (p.maxSigExps > 0 || p.maxNameExps > 0)) {
        const formatExport = (ex: SummaryExportFact, withSig: boolean) => {
            const filePart = ex.file ? ` (\`${shortPathInDir(ex.file, m.physicalDir)}\`)` : '';
            const sigPart = withSig && ex.sig ? ` \`${truncateSig(ex.sig, p.sigLen)}\`` : '';
            return `\`${ex.name}\`${filePart}${sigPart}`;
        };
        const sigItems = m.exports.slice(0, p.maxSigExps).map((ex) => formatExport(ex, true));
        const restExps = m.exports.slice(p.maxSigExps);
        const extraNames = restExps.slice(0, p.maxNameExps).map((ex) => formatExport(ex, false));
        const rem = restExps.length - extraNames.length;
        const allParts = [...sigItems, ...extraNames];
        const label = rem > 0 ? `${m.exports.length}; top ${allParts.length} by callers/kind` : `${m.exports.length}`;
        lines.push(`- **Exports** (${label}): ${allParts.join(', ')}${rem > 0 ? `, +${rem}` : ''}`);
    }

    const depParts: string[] = [];
    if (m.fanOutM > 0 && p.maxDeps > 0) {
        const shown = m.dependsOn.slice(0, p.maxDeps).map((d) => {
            const syms =
                d.symbols?.length && p.maxDepSymbols > 0
                    ? `: ${d.symbols
                          .slice(0, p.maxDepSymbols)
                          .map((s) => `\`${s}\``)
                          .join(', ')}`
                    : '';
            return `\`${d.physicalDir}\` (${d.total}e${syms})`;
        });
        const rest = m.dependsOn.length - shown.length;
        depParts.push(shown.join(', ') + (rest > 0 ? `, +${rest}` : ''));
    }
    if (m.extPackages.length && p.maxExtPkgs > 0) {
        const pkgs = m.extPackages.slice(0, p.maxExtPkgs).map((pk) => `\`${pk.name}\``);
        const restP = m.extPackages.length - pkgs.length;
        depParts.push(`ext: ${pkgs.join(', ')}${restP > 0 ? `, +${restP}` : ''}`);
    }
    if (depParts.length) lines.push(`- **Depends on**: ${depParts.join('; ')}`);

    if (m.fanInM > 0 && p.maxUsedBy > 0) {
        const shown = m.dependedOnBy.slice(0, p.maxUsedBy).map((d) => `\`${d.physicalDir}\` (${d.total}e)`);
        const rest = m.dependedOnBy.length - shown.length;
        lines.push(`- **Depended on by**: ${shown.join(', ')}${rest > 0 ? `, +${rest}` : ''}`);
    }

    if (m.widelyUsed.length && p.maxWidely > 0) {
        const wItems = m.widelyUsed.slice(0, p.maxWidely).map((w) => {
            const loc = w.file ? shortPathInDir(w.file, m.physicalDir) : w.physicalDir;
            return `\`${w.name}\` (\`${loc}\`)`;
        });
        lines.push(`- **Widely used**: ${wItems.join(', ')}`);
    }

    if (p.maxReuse > 0 && m.reusableHelpers.length) {
        const hItems = m.reusableHelpers.slice(0, p.maxReuse).map((h, i) => {
            if (i < p.maxReuseSig && h.sig && h.kind !== 'class') {
                return `\`${h.name}\` \`${truncateSig(h.sig, 22)}\` (\`${h.file}:${h.line}\`)`;
            }
            return `\`${h.name}\` (\`${h.file}:${h.line}\`)`;
        });
        lines.push(`- **Reusable helpers**: ${hItems.join('; ')}`);
    }

    if (m.tests.length) {
        lines.push(formatModuleTestsLine(m.tests, p));
    } else {
        lines.push('- **Tests**: none captured');
    }

    return wrapBlock(sha12, lines, layout);
}

function renderModule(facts: SummariesFacts, m: ModuleSummaryFacts, layout: SummariesLayout): string {
    let fallback = '';
    for (const preset of MODULE_PRESETS) {
        const cand = renderModuleWithPreset(facts.sha12, m, preset, layout);
        fallback = cand;
        if (withinBudget(cand, facts.maxTokens, facts.maxBytes)) return cand;
    }
    return fallback;
}

// @topic summary-tree-encoding
export function sectionFileFor(physicalDir: string, slug: string, layout: SummariesLayout): string {
    if (layout === 'tree') {
        return physicalDir === '.' ? TREE_SUMMARY_FILENAME : `${physicalDir}/${TREE_SUMMARY_FILENAME}`;
    }
    return physicalDir === '.' ? '_root.md' : `${slug}.md`;
}

// @topic summary-tree-encoding
export function encodeSummaries(facts: SummariesFacts, opts?: { layout?: SummariesLayout }): SummariesBundle {
    const layout = opts?.layout ?? DEFAULT_SUMMARY_LAYOUT;
    const sections: SummarySectionOutput[] = [];
    const pushSection = (moduleLabel: string, physicalDir: string, sectionFile: string, text: string) => {
        const bytes = utf8Bytes(text);
        const tokens = approxTokens(text);
        sections.push({
            module: moduleLabel,
            physicalDir,
            sectionFile,
            text,
            bytes,
            approxTokens: tokens,
            overBudget: !withinBudget(text, facts.maxTokens, facts.maxBytes),
        });
    };

    pushSection('(root)', '.', sectionFileFor('.', '_root', layout), renderRoot(facts, facts.root, layout));
    for (const m of facts.modules) {
        pushSection(
            m.module,
            m.physicalDir,
            sectionFileFor(m.physicalDir, m.slug, layout),
            renderModule(facts, m, layout),
        );
    }

    const manifestSections: SummariesManifestSection[] = sections.map(
        ({ module, physicalDir, sectionFile, bytes, approxTokens: tokens, overBudget }) => ({
            module,
            physicalDir,
            sectionFile,
            bytes,
            approxTokens: tokens,
            overBudget,
        }),
    );

    const maxSection = manifestSections.reduce((best, s) => (s.approxTokens > best.approxTokens ? s : best));
    const minSection = manifestSections.reduce((best, s) => (s.approxTokens < best.approxTokens ? s : best));

    const manifestTsv =
        manifestSections.map((s) => `${s.physicalDir}\t${s.sectionFile}\t${s.module}\t${s.approxTokens}`).join('\n') +
        '\n';

    const ignoreFile = layout === 'tree' ? { file: TREE_IGNORE_FILENAME, text: `${TREE_IGNORE_LINE}\n` } : undefined;

    return {
        manifest: {
            schemaVersion: facts.schemaVersion,
            generatorVersion: facts.generatorVersion,
            layout,
            repo: facts.repo,
            revision: facts.revision,
            sha12: facts.sha12,
            pinned: facts.pinned,
            depth: facts.depth,
            maxTokens: facts.maxTokens,
            maxBytes: facts.maxBytes,
            sectionCount: manifestSections.length,
            rootSections: 1,
            moduleSections: facts.modules.length,
            overBudgetCount: manifestSections.filter((s) => s.overBudget).length,
            maxSectionTokens: maxSection.approxTokens,
            maxSectionFolder: maxSection.physicalDir,
            minSectionTokens: minSection.approxTokens,
            minSectionFolder: minSection.physicalDir,
            ...(layout === 'tree'
                ? { suggestedRootLine: SUGGESTED_ROOT_CLAUDE_LINE, ignoreFile: TREE_IGNORE_FILENAME }
                : {}),
            sections: manifestSections,
        },
        manifestTsv,
        sections,
        ...(ignoreFile ? { ignoreFile } : {}),
    };
}
