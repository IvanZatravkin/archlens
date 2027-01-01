import type { Answer, Limit, RuleStatus } from './run.mjs';
import type { TagSuggestion } from './tags.mjs';

export type TagRulesSwitch = {
    unknownValues?: boolean;
    requireTags?: boolean;
    duplicateHint?: boolean;
};

export type TagRulesOptions = {
    repo: string;
    head: string;
    base?: string;
    project?: string;
    tagsFile?: string;
    mapDir?: string;
    binary?: string;
    build?: string;
    rules?: TagRulesSwitch;
    maxMatches?: number;
    showAll?: boolean;
    ignoreMapTypes?: string[];
    excludePaths?: (file: string) => boolean;
};

export type TagRuleError =
    | {
          code: 'unknown-tag' | 'dangling-feature';
          file: string;
          line: number;
          tagLine: number;
          symbol?: string;
          dimension: string;
          value: string;
          suggestions: TagSuggestion[];
          message: string;
      }
    | {
          code: 'missing-topic';
          file: string;
          line: number;
          symbol: string;
          kind: string;
          message: string;
      }
    | {
          code: 'untagged-feature';
          featureId: string;
          status: string;
          title: string;
          message: string;
      };

export type DuplicateMatch = {
    file: string;
    line: number;
    symbol: string;
    language: string;
    sharedTopics: string[];
    usingFiles?: number;
};

export type DuplicateHint = {
    file: string;
    line: number;
    symbol: string;
    topics: string[];
    matches: DuplicateMatch[];
    totalMatches: number;
    message: string;
};

export type TagRuleStats = {
    totalTags: number;
    newExportedDeclarations: number;
    checkedFeatures: number;
    duplicateCandidates: number;
};

export type TagRuleReport = {
    status: RuleStatus;
    errors: TagRuleError[];
    hints: DuplicateHint[];
    limits: Limit[];
    unmeasured: Answer['unmeasured'];
    stats: TagRuleStats;
};

export declare function checkTagRules(options: TagRulesOptions): Promise<TagRuleReport>;
