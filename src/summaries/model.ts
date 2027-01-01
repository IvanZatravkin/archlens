// @feature folder-summary-trees

import type { Edge, FileInfo, SourceNode } from '../core/model';

export const SUMMARIES_SCHEMA_VERSION = 1;
export const SUMMARIES_GENERATOR_VERSION = 'v2r3';
export const DEFAULT_SUMMARY_DEPTH = 3;
export const DEFAULT_SUMMARY_MAX_TOKENS = 350;
export type SummariesLayout = 'flat' | 'tree';
export const DEFAULT_SUMMARY_LAYOUT: SummariesLayout = 'flat';
export const TREE_SUMMARY_FILENAME = 'ARCHLENS.md';
export const TREE_IGNORE_FILENAME = '.ignore';
export const TREE_IGNORE_LINE = '!ARCHLENS.md';
export const SUGGESTED_ROOT_CLAUDE_LINE =
    'Each folder may contain an ARCHLENS.md: a generated summary of that folder (its revision is in the first line). Read it when you need orientation in that folder; it may be stale if the folder changed since.';

// @topic summary-tree-encoding
export interface SummariesInput {
    repoName: string;
    revision: string | null;
    pinned: boolean;
    depth: number;
    maxTokens: number;
    nodes: SourceNode[];
    edges: Edge[];
    files: FileInfo[];
    packageJsons: Record<string, string>;
    /** Repo-relative source texts used to extract file role comments without disk I/O. */
    sources?: Record<string, string>;
    configFilesCount: number;
    moduleRoots: string[];
    /** True when SourceNode.externalPackages was populated by analyze(); false falls back to file-level @package edges. */
    hasDeclExtPackages: boolean;
}

export interface EntryPointFact {
    label: string;
    file: string;
    reason: string;
}

export interface ExportFact {
    id: string;
    name: string;
    file: string;
    line: number;
    kind: SourceNode['kind'];
    sig: string;
    callable: boolean;
    isType: boolean;
}

export interface SummaryExportFact {
    name: string;
    file?: string;
    sig?: string;
}

export interface ModuleEdgeCountFact {
    physicalDir: string;
    total: number;
    symbols?: string[];
}

export interface WidelyUsedFact {
    name: string;
    physicalDir: string;
    file?: string;
}

export interface SummaryFileFact {
    file: string;
    lines: number;
    role?: string;
}

export interface ReusableHelperFact {
    name: string;
    sig: string;
    kind: SourceNode['kind'];
    file: string;
    line: number;
    score: number;
}

export interface TestCommandFact {
    file: string;
    command: string;
    own: boolean;
}

// @topic summary-tree-encoding
export interface ModuleSummaryFacts {
    physicalDir: string;
    module: string;
    slug: string;
    filesCount: number;
    lines: number;
    fanInM: number;
    fanInE: number;
    fanOutM: number;
    fanOutE: number;
    files: SummaryFileFact[];
    entryPoints: EntryPointFact[];
    exports: SummaryExportFact[];
    dependsOn: ModuleEdgeCountFact[];
    extPackages: { name: string; count: number }[];
    dependedOnBy: ModuleEdgeCountFact[];
    widelyUsed: WidelyUsedFact[];
    reusableHelpers: ReusableHelperFact[];
    tests: TestCommandFact[];
}

export interface RootAreaFact {
    area: string;
    modules: number;
    files: number;
    lines: number;
}

// @topic summary-tree-encoding
export interface RootSummaryFacts {
    prodFilesCount: number;
    totalLines: number;
    moduleCount: number;
    crossModuleEdgeCount: number;
    topAreas: RootAreaFact[];
    packageManager?: string;
    checkCommands: string[];
    toolingEntries: string[];
    excludedStats: {
        testFiles: number;
        generatedFiles: number;
        configFiles: number;
    };
}

// @topic summary-tree-encoding
export interface SummariesFacts {
    schemaVersion: 1;
    generatorVersion: 'v2r3';
    repo: string;
    revision: string | null;
    sha12: string | null;
    pinned: boolean;
    depth: number;
    maxTokens: number;
    maxBytes: number;
    root: RootSummaryFacts;
    modules: ModuleSummaryFacts[];
}

// @topic summary-tree-encoding
export interface SummariesManifestSection {
    module: string;
    physicalDir: string;
    sectionFile: string;
    bytes: number;
    approxTokens: number;
    overBudget: boolean;
}

// @topic summary-tree-encoding
export interface SummariesManifest {
    schemaVersion: 1;
    generatorVersion: 'v2r3';
    layout: SummariesLayout;
    repo: string;
    revision: string | null;
    sha12: string | null;
    pinned: boolean;
    depth: number;
    maxTokens: number;
    maxBytes: number;
    sectionCount: number;
    rootSections: number;
    moduleSections: number;
    overBudgetCount: number;
    maxSectionTokens: number;
    maxSectionFolder: string;
    minSectionTokens: number;
    minSectionFolder: string;
    suggestedRootLine?: string;
    ignoreFile?: string;
    sections: SummariesManifestSection[];
}

// @topic summary-tree-encoding
export interface SummarySectionOutput extends SummariesManifestSection {
    text: string;
}

export interface SummariesAuxiliaryFile {
    file: string;
    text: string;
}

// @topic summary-tree-encoding
export interface SummariesBundle {
    manifest: SummariesManifest;
    manifestTsv: string;
    sections: SummarySectionOutput[];
    ignoreFile?: SummariesAuxiliaryFile;
}
