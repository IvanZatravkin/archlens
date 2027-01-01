// @feature authored-module-diagrams

import { assertPath } from '../core/util';
import type { DiagramConfig } from './model';

function object(v: unknown, where: string): Record<string, unknown> {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${where} must be an object`);
    return v as Record<string, unknown>;
}
function keys(v: Record<string, unknown>, allowed: string[], where: string) {
    for (const k of Object.keys(v)) if (!allowed.includes(k)) throw new Error(`Unknown ${where} key: ${k}`);
}
function strings(v: unknown, where: string) {
    if (v !== undefined && (!Array.isArray(v) || v.some((p) => typeof p !== 'string' || !p.trim() || p.length > 500)))
        throw new Error(`${where} must be an array of nonempty strings (at most 500 characters)`);
}
function directory(v: unknown, where: string) {
    if (typeof v !== 'string' || !v.trim()) throw new Error(`${where} must be a repository-relative directory`);
    assertPath(v);
}
// @topic schema-validation
export function validateDiagramConfig(value: unknown): DiagramConfig {
    const v = object(value, 'diagrams');
    keys(v, ['links', 'workerCopies', 'helperFolds'], 'diagrams');
    strings(v.links, 'diagrams.links');
    if (v.workerCopies !== undefined) {
        if (!Array.isArray(v.workerCopies)) throw new Error('diagrams.workerCopies must be an array');
        for (const raw of v.workerCopies) {
            const p = object(raw, 'worker copy premise');
            keys(p, ['directory', 'sourceRoot', 'separator', 'suffixes'], 'worker copy premise');
            directory(p.directory, 'workerCopies.directory');
            directory(p.sourceRoot, 'workerCopies.sourceRoot');
            if (typeof p.separator !== 'string' || p.separator.length !== 1 || p.separator === '/')
                throw new Error('workerCopies.separator must be one character other than /');
            strings(p.suffixes, 'workerCopies.suffixes');
        }
    }
    if (v.helperFolds !== undefined) {
        const h = object(v.helperFolds, 'diagrams.helperFolds');
        keys(h, ['packages', 'files'], 'diagrams.helperFolds');
        strings(h.packages, 'helperFolds.packages');
        strings(h.files, 'helperFolds.files');
    }
    return v as DiagramConfig;
}
