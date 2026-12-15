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
    type SummarySectionOutput,
} from './model';

const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
    return encoder.encode(text).length;
}

export function approxTokens(text: string): number {
    return Math.round(utf8Bytes(text) / 3.5);
}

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

export function truncateSig(sig: string, maxLen: number): string {
    const clean = sig.replace(/\s+/g, ' ').replace(/`/g, "'").trim();
    if (clean.length <= maxLen) return clean;
    return clean.slice(0, Math.max(1, maxLen - 1)) + '…';
}

interface ModulePreset {
    maxEntries: number;
    maxSigExps: number;
    maxNameExps: number;
    maxDeps: number;
    maxUsedBy: number;
    maxExtPkgs: number;
    maxReuse: number;
    maxReuseSig: number;
    maxWidely: number;
    maxTests: number;
    sigLen: number;
    includeFileInExp: boolean;
}

const MODULE_PRESETS: readonly ModulePreset[] = [
    {
        maxEntries: 2,
        maxSigExps: 2,
        maxNameExps: 20,
        maxDeps: 3,
        maxUsedBy: 2,
        maxExtPkgs: 3,
        maxReuse: 6,
        maxReuseSig: 2,
        maxWidely: 10,
        maxTests: 1,
        sigLen: 28,
        includeFileInExp: true,
    },
    {
        maxEntries: 2,
        maxSigExps: 2,
        maxNameExps: 18,
        maxDeps: 2,
        maxUsedBy: 2,
        maxExtPkgs: 2,
        maxReuse: 6,
        maxReuseSig: 1,
        maxWidely: 10,
        maxTests: 1,
        sigLen: 24,
        includeFileInExp: false,
    },
    {
        maxEntries: 1,
        maxSigExps: 1,
        maxNameExps: 14,
        maxDeps: 2,
        maxUsedBy: 1,
        maxExtPkgs: 2,
        maxReuse: 6,
        maxReuseSig: 1,
        maxWidely: 10,
        maxTests: 1,
        sigLen: 22,
        includeFileInExp: false,
    },
    {
        maxEntries: 1,
        maxSigExps: 1,
        maxNameExps: 10,
        maxDeps: 2,
        maxUsedBy: 1,
        maxExtPkgs: 1,
        maxReuse: 5,
        maxReuseSig: 1,
        maxWidely: 10,
        maxTests: 1,
        sigLen: 20,
        includeFileInExp: false,
    },
    {
        maxEntries: 1,
        maxSigExps: 1,
        maxNameExps: 8,
        maxDeps: 1,
        maxUsedBy: 0,
        maxExtPkgs: 0,
        maxReuse: 4,
        maxReuseSig: 0,
        maxWidely: 6,
        maxTests: 1,
        sigLen: 18,
        includeFileInExp: false,
    },
    {
        maxEntries: 1,
        maxSigExps: 0,
        maxNameExps: 6,
        maxDeps: 1,
        maxUsedBy: 0,
        maxExtPkgs: 0,
        maxReuse: 3,
        maxReuseSig: 0,
        maxWidely: 5,
        maxTests: 1,
        sigLen: 18,
        includeFileInExp: false,
    },
    {
        maxEntries: 1,
        maxSigExps: 0,
        maxNameExps: 4,
        maxDeps: 1,
        maxUsedBy: 0,
        maxExtPkgs: 0,
        maxReuse: 2,
        maxReuseSig: 0,
        maxWidely: 4,
        maxTests: 1,
        sigLen: 16,
        includeFileInExp: false,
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
        const lines = [
            `Repo \`${facts.repo}\`: ${root.prodFilesCount} production/tooling files (${root.totalLines}L) across ${root.moduleCount} depth-${facts.depth} modules, ${root.crossModuleEdgeCount} cross-module edges.`,
            '',
            `- **Top-level areas**: ${shownAreas.join(', ') || 'none'}${remAreas > 0 ? `, +${remAreas}` : ''}`,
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
    ];
    let fallback = '';
    for (const [ma, mt] of ladders) {
        const cand = render(ma, mt);
        fallback = cand;
        if (withinBudget(cand, facts.maxTokens, facts.maxBytes)) return cand;
    }
    return fallback;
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
    if (m.exports.length && (p.maxSigExps > 0 || p.maxNameExps > 0)) {
        const sigItems = m.exports.slice(0, p.maxSigExps).map((ex) => {
            const sigPart = ex.sig ? ` \`${truncateSig(ex.sig, p.sigLen)}\`` : '';
            if (!ex.file) return `\`${ex.name}\`${sigPart}`;
            const sf = shortPathInDir(ex.file, m.physicalDir);
            return p.includeFileInExp ? `\`${ex.name}\` (\`${sf}\`)${sigPart}` : `\`${ex.name}\`${sigPart}`;
        });
        const restExps = m.exports.slice(p.maxSigExps);
        const extraNames = restExps.slice(0, p.maxNameExps).map((ex) => `\`${ex.name}\``);
        const rem = restExps.length - extraNames.length;
        const allParts = [...sigItems, ...extraNames];
        lines.push(`- **Exports** (${m.exports.length}): ${allParts.join(', ')}${rem > 0 ? `, +${rem}` : ''}`);
    }

    const depParts: string[] = [];
    if (m.fanOutM > 0 && p.maxDeps > 0) {
        const shown = m.dependsOn.slice(0, p.maxDeps).map((d) => `\`${d.physicalDir}\` (${d.total}e)`);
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
        const wItems = m.widelyUsed.slice(0, p.maxWidely).map((w) => `\`${w.name}\` (\`${w.physicalDir}\`)`);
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
        const shown = m.tests.slice(0, p.maxTests).map((t) => `\`${t.command}\``);
        const restT = m.tests.length - shown.length;
        lines.push(`- **Tests**: ${shown.join(', ')}${restT > 0 ? `, +${restT} more` : ''}`);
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

export function sectionFileFor(physicalDir: string, slug: string, layout: SummariesLayout): string {
    if (layout === 'tree') {
        return physicalDir === '.' ? TREE_SUMMARY_FILENAME : `${physicalDir}/${TREE_SUMMARY_FILENAME}`;
    }
    return physicalDir === '.' ? '_root.md' : `${slug}.md`;
}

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
