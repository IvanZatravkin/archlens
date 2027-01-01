// @feature decision-and-execution-analysis

import type { CallbackRule, ExecutionCallbackPreset, ExecutionConfig } from './model';

const callbackPresets: Record<ExecutionCallbackPreset, readonly CallbackRule[]> = {
    react: [
        { module: 'react', export: 'useEffect', argument: 0, trigger: 'preset react: React useEffect' },
        { module: 'react', export: 'useLayoutEffect', argument: 0, trigger: 'preset react: React useLayoutEffect' },
        { module: 'react', export: 'useCallback', argument: 0, trigger: 'preset react: React useCallback' },
        { module: 'react', export: 'useMemo', argument: 0, trigger: 'preset react: React useMemo' },
    ],
};

// @topic points-to-execution
export function expandCallbackPresets(presets?: readonly ExecutionCallbackPreset[]): CallbackRule[] {
    return presets?.flatMap((preset) => callbackPresets[preset]) ?? [];
}

// @topic points-to-execution
export function hasReactPreset(config?: ExecutionConfig): boolean {
    return config?.callbackPresets?.includes('react') ?? false;
}
