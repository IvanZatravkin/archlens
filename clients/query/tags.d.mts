import type { Answer, Capture, Limit, Location, RunOptions } from './run.mjs';

export type TagEntry = {
    id: string;
    description: string;
    aliases?: string[];
    example?: string;
    title?: string;
    type?: string;
    status?: string;
    parent?: string;
};

export type DimensionDef = {
    name: string;
    source: 'map' | 'tags-file';
    entries: TagEntry[];
};

export type TagRegistry = {
    tagsFile: string;
    mapDir: string;
    dimensions: Record<string, DimensionDef>;
    extraDimensions: string[];
    warnings: string[];
};

export type LoadTagRegistryOptions = {
    repo: string;
    tagsFile?: string;
    mapDir?: string;
};

export type TagSuggestion = {
    id: string;
    dimension: string;
    description: string;
    matchReason: string;
    score: number;
};

export type SuggestNearestOptions = {
    limit?: number;
};

export type CodeTagRow = {
    id: string;
    dimension: string;
    value: string;
    targetKind: 'declaration' | 'member' | 'file' | 'unattached';
    language: 'typescript' | 'rust' | 'wgsl';
    tagLine: number;
    file: string;
    location: Location;
    symbol?: string;
    exported?: boolean;
    joinKey?: string;
};

export type TagListEntry = {
    dimension: string;
    id: string;
    description: string;
    count: number;
    files: string[];
};

export type TagQueryView = {
    snapshot: string;
    limits: Limit[];
    unmeasured: Answer['unmeasured'];
    rows: CodeTagRow[];
    list(dimension?: string): TagListEntry[];
    places(dimension: string, value: string): CodeTagRow[];
    forPlace(file: string, symbol?: string): CodeTagRow[];
    suggest(dimension: string, word: string, opts?: SuggestNearestOptions): TagSuggestion[];
};

export declare function loadTagRegistry(options: LoadTagRegistryOptions): TagRegistry;
export declare function suggestNearestTags(
    registry: TagRegistry,
    dimension: string,
    wishedWord: string,
    options?: SuggestNearestOptions,
): TagSuggestion[];
export declare function queryTags(
    capture: Capture,
    registry: TagRegistry,
    options?: RunOptions,
): Promise<TagQueryView>;
