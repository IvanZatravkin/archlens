// @feature local-source-review

import { parse as parseYaml } from 'yaml';
import { FRAME_ACCESS_MODES, FRAME_LOAD_OPS } from '../connectors/model';
import { validateDiagramConfig } from '../diagram/config';
import { validateExecutionConfig } from '../execution/config';
import { ChannelConfig, ChannelEndpointConfig, Config, EdgeKind, FrameConfig, WgslConfig } from './model';
import { assertPath } from './util';
import {
    asObject,
    assertAllowedKeys,
    assertNonEmptyString,
    assertOneOf,
    assertOptionalString,
    assertStringArray,
} from './validate';

function assertSafeRepoRelativePath(file: string, where: string): void {
    assertPath(file);
    if (file.startsWith('./') || file.split('/').some((seg) => seg === '.' || seg === '..' || seg === '')) {
        throw new Error(`${where} must be a normalized repository-relative path: ${JSON.stringify(file)}`);
    }
}

function validateWgslConfig(value: unknown): WgslConfig {
    const obj = asObject(value, 'wgsl');
    assertAllowedKeys(obj, ['compose'], 'wgsl');
    if (obj.compose !== undefined) {
        if (!Array.isArray(obj.compose) || obj.compose.length > 64) {
            throw new Error('wgsl.compose must be an array of at most 64 rules');
        }
        for (const [i, raw] of obj.compose.entries()) {
            const where = `wgsl.compose[${i}]`;
            const rule = asObject(raw, where);
            assertAllowedKeys(rule, ['shaders', 'preamble'], where);
            const shaders = assertStringArray(rule.shaders, `${where}.shaders`);
            if (shaders.length < 1) {
                throw new Error(`${where}.shaders must contain at least 1 nonempty pattern`);
            }
            if (!Array.isArray(rule.preamble) || rule.preamble.length < 1 || rule.preamble.length > 16) {
                throw new Error(`${where}.preamble must be an array of 1 to 16 entries`);
            }
            for (const [j, entry] of rule.preamble.entries()) {
                const pWhere = `${where}.preamble[${j}]`;
                if (typeof entry === 'string') {
                    const file = assertNonEmptyString(entry, pWhere);
                    assertSafeRepoRelativePath(file, pWhere);
                } else {
                    const pObj = asObject(entry, pWhere);
                    assertAllowedKeys(pObj, ['file', 'rustConst'], pWhere);
                    const file = assertNonEmptyString(pObj.file, `${pWhere}.file`);
                    assertSafeRepoRelativePath(file, `${pWhere}.file`);
                    if (pObj.rustConst !== undefined) {
                        const rc = assertNonEmptyString(pObj.rustConst, `${pWhere}.rustConst`);
                        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(rc)) {
                            throw new Error(`${pWhere}.rustConst must be a valid Rust identifier`);
                        }
                        if (!file.endsWith('.rs')) {
                            throw new Error(`${pWhere}.rustConst requires a .rs file`);
                        }
                    }
                }
            }
        }
    }
    return obj as WgslConfig;
}

function validateFrameConfig(value: unknown): FrameConfig {
    const obj = asObject(value, 'frame');
    assertAllowedKeys(obj, ['callShapes'], 'frame');
    if (obj.callShapes !== undefined) {
        if (!Array.isArray(obj.callShapes) || obj.callShapes.length > 128) {
            throw new Error('frame.callShapes must be an array of at most 128 entries');
        }
        for (const [i, raw] of obj.callShapes.entries()) {
            const where = `frame.callShapes[${i}]`;
            const entry = asObject(raw, where);
            assertAllowedKeys(entry, ['mode', 'direction', 'pattern', 'match', 'loadOp', 'label'], where);
            if (entry.mode !== undefined) assertOneOf(entry.mode, FRAME_ACCESS_MODES, `${where}.mode`);
            if (entry.direction !== undefined)
                assertOneOf(entry.direction, ['read', 'write'] as const, `${where}.direction`);
            if (entry.mode === undefined && entry.direction === undefined) {
                throw new Error(`${where} must specify mode or direction`);
            }
            const pattern = assertNonEmptyString(entry.pattern, `${where}.pattern`);
            if (pattern.length > 200) throw new Error(`${where}.pattern exceeds 200 characters`);
            const match =
                entry.match !== undefined
                    ? assertOneOf(entry.match, ['substring', 'regex'] as const, `${where}.match`)
                    : 'substring';
            if (match === 'regex') {
                try {
                    new RegExp(pattern);
                } catch (error) {
                    throw new Error(
                        `${where}.pattern is not a valid regex: ${error instanceof Error ? error.message : String(error)}`,
                        { cause: error },
                    );
                }
            }
            if (entry.loadOp !== undefined) assertOneOf(entry.loadOp, FRAME_LOAD_OPS, `${where}.loadOp`);
            assertOptionalString(entry.label, `${where}.label`);
        }
    }
    return obj as FrameConfig;
}

function validateChannelEndpointConfig(value: unknown, where: string): ChannelEndpointConfig {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['scope', 'call', 'keyArg', 'keyProp'], where);
    const scope =
        typeof obj.scope === 'string'
            ? [assertNonEmptyString(obj.scope, `${where}.scope`)]
            : assertStringArray(obj.scope, `${where}.scope`);
    if (scope.length === 0) throw new Error(`${where}.scope must contain at least one nonempty string`);
    const call = assertNonEmptyString(obj.call, `${where}.call`);
    if (!/^[A-Za-z_$][\w$]*$/.test(call)) throw new Error(`${where}.call must be a valid identifier`);
    if (!Number.isSafeInteger(obj.keyArg) || Number(obj.keyArg) < 0 || Number(obj.keyArg) > 32) {
        throw new Error(`${where}.keyArg must be a safe integer from 0 to 32`);
    }
    let keyProp: string | undefined;
    if (obj.keyProp !== undefined) {
        keyProp = assertNonEmptyString(obj.keyProp, `${where}.keyProp`);
        if (!/^[A-Za-z_$][\w$]*$/.test(keyProp)) {
            throw new Error(`${where}.keyProp must be a valid identifier`);
        }
    }
    return { scope, call, keyArg: Number(obj.keyArg), ...(keyProp !== undefined ? { keyProp } : {}) };
}

function validateChannelsConfig(value: unknown): ChannelConfig[] {
    if (!Array.isArray(value) || value.length > 64) {
        throw new Error('channels must be an array of at most 64 entries');
    }
    const ids = new Set<string>();
    return value.map((raw, index) => {
        const where = `channels[${index}]`;
        const entry = asObject(raw, where);
        assertAllowedKeys(entry, ['id', 'label', 'send', 'receive'], where);
        const id = assertNonEmptyString(entry.id, `${where}.id`);
        if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || id === 'message' || id === 'transfer') {
            throw new Error(`${where}.id must be a channel id other than message or transfer`);
        }
        if (ids.has(id)) throw new Error(`Duplicate channel id: ${id}`);
        ids.add(id);
        const label = assertOptionalString(entry.label, `${where}.label`);
        if (label !== undefined && label.length > 80) throw new Error(`${where}.label exceeds 80 characters`);
        return {
            id,
            ...(label !== undefined ? { label } : {}),
            send: validateChannelEndpointConfig(entry.send, `${where}.send`),
            receive: validateChannelEndpointConfig(entry.receive, `${where}.receive`),
        };
    });
}

// @topic schema-validation
/** Parse data-only configuration; reject typos rather than silently disabling checks. */
export function validateConfig(value: unknown): Config {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Configuration must be a JSON object');
    const data = value as Record<string, unknown>;
    const keys = new Set([
        'project',
        'include',
        'exclude',
        'generated',
        'tests',
        'rules',
        'maxFileBytes',
        'maxFiles',
        'maxTotalBytes',
        'execution',
        'diagrams',
        'frame',
        'wgsl',
        'channels',
    ]);
    for (const key of Object.keys(data)) if (!keys.has(key)) throw new Error(`Unknown configuration key: ${key}`);
    if (data.project !== undefined) {
        if (typeof data.project !== 'string') throw new Error('project must be a repository-relative string');
        assertPath(data.project);
    }
    for (const key of ['include', 'exclude', 'generated', 'tests']) {
        const patterns = data[key];
        if (
            patterns !== undefined &&
            (!Array.isArray(patterns) || patterns.some((p) => typeof p !== 'string' || !p.length))
        )
            throw new Error(`${key} must be an array of nonempty globs`);
    }
    for (const key of ['maxFileBytes', 'maxFiles', 'maxTotalBytes']) {
        if (data[key] !== undefined && (!Number.isSafeInteger(data[key]) || (data[key] as number) < 1))
            throw new Error(`${key} must be a positive integer`);
    }
    if (data.rules !== undefined) {
        if (!Array.isArray(data.rules)) throw new Error('rules must be an array');
        const kinds: EdgeKind[] = [
            'import',
            'type-import',
            'reexport',
            'call',
            'construct',
            'reference',
            'type-reference',
            'heritage',
            'jsx',
        ];
        for (const [index, rule] of data.rules.entries()) {
            if (!rule || typeof rule !== 'object' || Array.isArray(rule))
                throw new Error(`rules[${index}] must be an object`);
            for (const key of Object.keys(rule))
                if (!['name', 'from', 'to', 'kinds', 'severity'].includes(key))
                    throw new Error(`Unknown rules[${index}] key: ${key}`);
            for (const key of ['name', 'from', 'to'])
                if (typeof rule[key] !== 'string' || !rule[key])
                    throw new Error(`rules[${index}].${key} must be a nonempty string`);
            if (rule.severity !== undefined && !['error', 'warning'].includes(rule.severity))
                throw new Error(`rules[${index}].severity must be error or warning`);
            if (
                rule.kinds !== undefined &&
                (!Array.isArray(rule.kinds) ||
                    !rule.kinds.length ||
                    rule.kinds.some((k: EdgeKind) => !kinds.includes(k)))
            )
                throw new Error(`rules[${index}].kinds contains an unsupported relationship kind`);
        }
    }
    if (data.execution !== undefined) validateExecutionConfig(data.execution);
    if (data.diagrams !== undefined) validateDiagramConfig(data.diagrams);
    if (data.frame !== undefined) validateFrameConfig(data.frame);
    if (data.wgsl !== undefined) validateWgslConfig(data.wgsl);
    if (data.channels !== undefined) data.channels = validateChannelsConfig(data.channels);
    return data as Config;
}

// @topic schema-validation
/** Parses data-only JSON or YAML configuration, refusing executable JS/TS config scripts. */
export function parseDataOnlyConfig(text: string, filePath?: string): Config {
    if (filePath !== undefined && /\.(?:[cm]?[jt]s)$/i.test(filePath)) {
        throw new Error(`Refusing executable config "${filePath}"; --config accepts data-only JSON or YAML files.`);
    }
    const raw: unknown =
        filePath !== undefined && /\.ya?ml$/i.test(filePath)
            ? parseYaml(text, { schema: 'core', maxAliasCount: 0, prettyErrors: true })
            : JSON.parse(text);
    return validateConfig(raw);
}
