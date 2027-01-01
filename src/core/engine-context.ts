// @feature local-source-review

import { openEngine, readLimits, typescript } from 'arch-engine/engine';
import type { Engine, StoreCache } from 'arch-engine/engine';
import type { Snapshot } from 'arch-engine/snapshot';
import type { OpenTypeScript, ReadLimits, TypeScriptProviderOptions } from './engine-contract';

export const readTypeScriptLimits: ReadLimits = readLimits;

export type OpenReviewEngineOptions = TypeScriptProviderOptions & { readonly cache?: StoreCache | false };

// @topic ts-compiler-adapter
/** Opens the captured TypeScript project and its ArchLens collectors on one engine run. */
export const openReviewEngine: OpenTypeScript = (capture: Snapshot, options: OpenReviewEngineOptions = {}): Engine => {
    const { cache, ...tsOptions } = options;
    return openEngine(capture, {
        providers: [typescript({ ...tsOptions, mode: tsOptions.mode ?? 'review' })],
        ...(cache !== undefined ? { cache } : {}),
    });
};
