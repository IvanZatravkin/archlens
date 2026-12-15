import { openEngine, readLimits, typescript } from 'arch-engine/engine';
import type { Engine } from 'arch-engine/engine';
import type { Snapshot } from 'arch-engine/snapshot';
import type { OpenTypeScript, ReadLimits, TypeScriptProviderOptions } from './engine-contract';

export const readTypeScriptLimits: ReadLimits = readLimits;

/** Opens the captured TypeScript project and its ArchLens collectors on one engine run. */
export const openReviewEngine: OpenTypeScript = (capture: Snapshot, options: TypeScriptProviderOptions = {}): Engine =>
    openEngine(capture, {
        providers: [typescript({ ...options, mode: options.mode ?? 'review' })],
    });
