import type { Answer, Capture, Limit, RunOptions } from './run.mjs';
import type { TagEntry } from './tags.mjs';

export type FeatureRemovalOptions = RunOptions & {
    tagsFile?: string;
    mapDir?: string;
};

export type TaggedFile = {
    file: string;
    fileLevel: boolean;
    coversOnlyThisFile?: true;
    taggedCount: number;
    language: string;
};

export type TaggedDecl = {
    file: string;
    line: number;
    tagLine: number;
    symbol: string;
    language: string;
    exported: boolean;
    joinKey?: string;
};

export type UnattachedFeatureTag = {
    file: string;
    tagLine: number;
    language: string;
};

export type OnlyObservedUser = {
    file: string;
    importedBy: string[];
    note: 'only observed users';
};

export type ExcludedEntryPoint = {
    file: string;
    importedBy: string[];
    reason: string;
};

export type UncertainPartialDependency = {
    file: string;
    importedByPartialFiles: string[];
    note: string;
};

export type SharedDependency = {
    file: string;
    usedByFeature: string[];
    usedByOthers: string[];
    otherFeatures: string[];
};

export type ExternalCaller = {
    file: string;
    importsFeatureFiles: string[];
};

export type UntaggedAreaCaller = {
    file: string;
    importsUntaggedFiles: string[];
};

export type UnreadAreaFile = {
    file: string;
    kinds: string[];
};

export type FormatFeatureRemovalOptions = {
    details?: boolean;
};

export type UntaggedArea = {
    areas: string[];
    files: string[];
    declarations: Array<{ file: string; line: number; symbol: string; exported: boolean }>;
    unreadFiles: UnreadAreaFile[];
};

export type UnresolvedLinksSummary = {
    inFeatureArea: Limit[];
    otherCount: number;
};

export type FeatureRemovalReport = {
    featureId: string;
    mapEntry: TagEntry | null;
    tagged: {
        files: TaggedFile[];
        declarations: TaggedDecl[];
        unattached: UnattachedFeatureTag[];
        ownedFiles: string[];
        partiallyTaggedFiles: string[];
    };
    onlyObservedUsers: OnlyObservedUser[];
    excludedEntryPoints: ExcludedEntryPoint[];
    uncertainPartialDependencies: UncertainPartialDependency[];
    sharedWithOthers: {
        dependencies: SharedDependency[];
        externalCallers: ExternalCaller[];
        untaggedAreaCallers: UntaggedAreaCaller[];
    };
    untaggedInArea: UntaggedArea;
    unresolvedLinks: UnresolvedLinksSummary;
    limits: Limit[];
    unmeasured: Answer['unmeasured'];
    caveat: string;
};

export declare function analyzeFeatureRemoval(
    capture: Capture,
    featureId: string,
    options?: FeatureRemovalOptions,
): Promise<FeatureRemovalReport>;

export declare function formatFeatureRemoval(
    report: FeatureRemovalReport,
    options?: FormatFeatureRemovalOptions,
): string;
