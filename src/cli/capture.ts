import type { Config } from '../core/model';
import { mergeBase, renamedPaths } from '../core/snapshots';
import type { RepositorySnapshot } from '../review/model';
import { readReviewGit } from '../review/snapshot';

// @topic git-revision-capture
/** Captures base and head from Git objects; without a base, both sides are the head. */
export function captureGitRevisions(
    repo: string,
    baseRef: string | undefined,
    headRef = 'HEAD',
    useMergeBase: boolean,
    config: Config,
): { base: RepositorySnapshot; head: RepositorySnapshot; renames: Record<string, string> } {
    const head = readReviewGit(repo, headRef, config);
    if (!baseRef) return { base: head, head, renames: {} };
    const base = readReviewGit(repo, useMergeBase ? mergeBase(repo, baseRef, headRef) : baseRef, config);
    return { base, head, renames: renamedPaths(repo, base.revision!, head.revision!) };
}
