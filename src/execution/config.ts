// @feature decision-and-execution-analysis

import { assertPath } from '../core/util';
import type { ExecutionConfig } from './model';
const kinds = ['browser-main', 'node-main', 'dedicated-worker', 'shared-worker', 'node-worker', 'unknown'];
function object(v: unknown, where: string): Record<string, unknown> {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${where} must be an object`);
    return v as Record<string, unknown>;
}
function keys(v: Record<string, unknown>, allowed: string[], where: string) {
    for (const k of Object.keys(v)) if (!allowed.includes(k)) throw new Error(`Unknown ${where} key: ${k}`);
}
function string(v: unknown, where: string) {
    if (typeof v !== 'string' || !v.trim() || v.length > 500)
        throw new Error(`${where} must be a nonempty string (at most 500 characters)`);
}
// @topic schema-validation
export function validateExecutionConfig(value: unknown): ExecutionConfig {
    const v = object(value, 'execution');
    keys(v, ['entries', 'discoverHtml', 'callbacks', 'callbackPresets', 'maxContexts', 'maxPasses'], 'execution');
    if (v.discoverHtml !== undefined && typeof v.discoverHtml !== 'boolean')
        throw new Error('execution.discoverHtml must be boolean');
    for (const k of ['maxContexts', 'maxPasses'])
        if (v[k] !== undefined && (!Number.isSafeInteger(v[k]) || Number(v[k]) < 1 || Number(v[k]) > 512))
            throw new Error(`execution.${k} must be an integer from 1 to 512`);
    if (v.entries !== undefined) {
        if (!Array.isArray(v.entries) || v.entries.length > 128)
            throw new Error('execution.entries must be an array of at most 128 entries');
        for (const [i, raw] of v.entries.entries()) {
            const e = object(raw, `execution.entries[${i}]`);
            keys(e, ['file', 'symbol', 'kind', 'label', 'mode'], 'entry');
            string(e.file, 'entry.file');
            assertPath(e.file as string);
            if (!kinds.includes(e.kind as string))
                throw new Error(
                    `Unsupported execution entry kind ${JSON.stringify(e.kind)}; use one of ${kinds.join(', ')}`,
                );
            for (const k of ['symbol', 'label', 'mode']) if (e[k] !== undefined) string(e[k], 'entry.' + k);
        }
    }
    if (v.callbacks !== undefined) {
        if (!Array.isArray(v.callbacks) || v.callbacks.length > 64)
            throw new Error('execution.callbacks must be an array of at most 64 rules');
        for (const raw of v.callbacks) {
            const r = object(raw, 'callback rule');
            keys(r, ['module', 'export', 'argument', 'trigger'], 'callback');
            for (const k of ['module', 'export', 'trigger']) string(r[k], 'callback.' + k);
            if (!Number.isSafeInteger(r.argument) || Number(r.argument) < 0 || Number(r.argument) > 32)
                throw new Error('callback.argument must be 0..32');
        }
    }
    if (
        v.callbackPresets !== undefined &&
        (!Array.isArray(v.callbackPresets) ||
            v.callbackPresets.some((preset) => preset !== 'react') ||
            new Set(v.callbackPresets).size !== v.callbackPresets.length)
    ) {
        throw new Error('execution.callbackPresets must contain unique known preset names');
    }
    return v as ExecutionConfig;
}
