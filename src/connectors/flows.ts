// @feature local-source-review

import { parse } from 'yaml';
import {
    asObject,
    assertBoolean,
    assertFiniteNumber,
    assertNonEmptyString,
    assertOneOf,
    assertOptionalString,
} from '../core/validate';
import type {
    AuthoredAnchorSpec,
    AuthoredArrowSpec,
    AuthoredBoxSpec,
    AuthoredFlowLaneSpec,
    AuthoredFlowSpec,
    AuthoredFlowsDocument,
    FlowCertainty,
    FlowOrigin,
} from '../review/model';

export const FLOWS_MAX_INPUT_BYTES = 1024 * 1024;
const ORIGINS: readonly FlowOrigin[] = ['decision-ir', 'execution-ir', 'source-text'];
const CERTAINTIES: readonly FlowCertainty[] = ['resolved', 'possible', 'inferred'];
const VARIANTS = ['page', 'new', 'worker', 'default'] as const;

const posInt = (v: unknown, where: string): number | undefined => {
    if (v === undefined) return undefined;
    const n = assertFiniteNumber(v, where, 1);
    if (!Number.isInteger(n)) throw new Error(`${where} must be an integer`);
    return n;
};

function readSite(obj: Record<string, unknown>, where: string): { file?: string; line?: number; endLine?: number } {
    const file = assertOptionalString(obj.file, `${where}.file`);
    const line = posInt(obj.line, `${where}.line`);
    const endLine = posInt(obj.endLine, `${where}.endLine`);
    if (endLine !== undefined && line !== undefined && endLine < line) {
        throw new Error(`${where}.endLine (${endLine}) must be >= line (${line})`);
    }
    return { ...(file ? { file } : {}), ...(line !== undefined ? { line } : {}), ...(endLine ? { endLine } : {}) };
}

function parseAnchors(raw: unknown, where: string): Array<string | AuthoredAnchorSpec> | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) throw new Error(`${where} must be an array`);
    return raw.map((item, i) => {
        if (typeof item === 'string') return assertNonEmptyString(item, `${where}[${i}]`);
        const o = asObject(item, `${where}[${i}]`);
        const label = assertOptionalString(o.label, `${where}[${i}].label`);
        const symbol = assertOptionalString(o.symbol, `${where}[${i}].symbol`);
        const site = readSite(o, `${where}[${i}]`);
        if (!site.file && !symbol) throw new Error(`${where}[${i}] requires file or symbol`);
        return { ...(label ? { label } : {}), ...(symbol ? { symbol } : {}), ...site };
    });
}

function parseLane(raw: unknown, where: string): AuthoredFlowLaneSpec {
    const o = asObject(raw, where);
    const seen = new Set<string>();
    const markId = (v: unknown, loc: string) => {
        const id = assertNonEmptyString(v, `${loc}.id`);
        if (seen.has(id)) throw new Error(`${loc}: duplicate mark id ${id}`);
        seen.add(id);
        return id;
    };
    const rawBoxes = o.boxes ?? [];
    if (!Array.isArray(rawBoxes)) throw new Error(`${where}.boxes must be an array`);
    const boxes: AuthoredBoxSpec[] = rawBoxes.map((b, i) => {
        const w = `${where}.boxes[${i}]`;
        const x = asObject(b, w);
        const subtitle = assertOptionalString(x.subtitle, `${w}.subtitle`);
        const symbol = assertOptionalString(x.symbol, `${w}.symbol`);
        return {
            id: markId(x.id, w),
            title: assertNonEmptyString(x.title, `${w}.title`),
            ...(subtitle ? { subtitle } : {}),
            ...(symbol ? { symbol } : {}),
            ...(x.variant !== undefined ? { variant: assertOneOf(x.variant, VARIANTS, `${w}.variant`) } : {}),
            ...readSite(x, w),
        };
    });
    const rawArrows = o.arrows ?? [];
    if (!Array.isArray(rawArrows)) throw new Error(`${where}.arrows must be an array`);
    const arrows: AuthoredArrowSpec[] = rawArrows.map((a, i) => {
        const w = `${where}.arrows[${i}]`;
        const x = asObject(a, w);
        const callee = assertOptionalString(x.callee, `${w}.callee`);
        const evidence = assertOptionalString(x.evidence, `${w}.evidence`);
        const caption = assertOptionalString(x.caption, `${w}.caption`);
        return {
            id: markId(x.id, w),
            fromMarkId: assertNonEmptyString(x.fromMarkId, `${w}.fromMarkId`),
            toMarkId: assertNonEmptyString(x.toMarkId, `${w}.toMarkId`),
            ...readSite(x, w),
            ...(callee ? { callee } : {}),
            ...(evidence ? { evidence } : {}),
            ...(caption ? { caption } : {}),
            ...(x.origin !== undefined ? { origin: assertOneOf(x.origin, ORIGINS, `${w}.origin`) } : {}),
            ...(x.certainty !== undefined
                ? { certainty: assertOneOf(x.certainty, CERTAINTIES, `${w}.certainty`) }
                : {}),
            ...(x.bidirectional !== undefined
                ? { bidirectional: assertBoolean(x.bidirectional, `${w}.bidirectional`) }
                : {}),
        };
    });
    const label = assertOptionalString(o.label, `${where}.label`);
    const narrative = assertOptionalString(o.narrative, `${where}.narrative`);
    const witnessLinks = parseAnchors(o.witnessLinks, `${where}.witnessLinks`);
    const anchors = parseAnchors(o.anchors, `${where}.anchors`);
    return {
        ...(label ? { label } : {}),
        ...(narrative ? { narrative } : {}),
        ...(witnessLinks ? { witnessLinks } : {}),
        ...(anchors ? { anchors } : {}),
        boxes,
        arrows,
    };
}

// @topic schema-validation
export function parseAuthoredFlows(raw: string | Buffer, sourcePath?: string): AuthoredFlowsDocument {
    const bytes = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.byteLength;
    if (bytes > FLOWS_MAX_INPUT_BYTES) {
        throw new Error(`Flows file exceeds 1 MiB limit (${bytes} bytes)`);
    }
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const root = asObject(parse(text, { schema: 'core', maxAliasCount: 0, prettyErrors: true }), 'flows file');
    const schemaVersion = posInt(root.schemaVersion, 'flows.schemaVersion');
    if (schemaVersion !== undefined && schemaVersion !== 1) {
        throw new Error(`Unsupported flows schemaVersion: ${schemaVersion}`);
    }
    if (!Array.isArray(root.flows)) throw new Error('flows.flows must be an array');
    const flows: AuthoredFlowSpec[] = root.flows.map((f, i) => {
        const w = `flows[${i}]`;
        const o = asObject(f, w);
        const question = assertOptionalString(o.question, `${w}.question`);
        const concern = assertOptionalString(o.concern, `${w}.concern`);
        return {
            id: assertNonEmptyString(o.id, `${w}.id`),
            title: assertNonEmptyString(o.title, `${w}.title`),
            ...(question ? { question } : {}),
            ...(concern ? { concern } : {}),
            before: parseLane(o.before, `${w}.before`),
            after: parseLane(o.after, `${w}.after`),
        };
    });
    const title = assertOptionalString(root.title, 'flows.title');
    const summary = assertOptionalString(root.summary, 'flows.summary');
    return {
        ...(schemaVersion !== undefined ? { schemaVersion } : {}),
        ...(sourcePath ? { sourcePath } : {}),
        baseRevision: assertNonEmptyString(root.baseRevision, 'flows.baseRevision'),
        headRevision: assertNonEmptyString(root.headRevision, 'flows.headRevision'),
        fingerprint: assertNonEmptyString(root.fingerprint, 'flows.fingerprint'),
        ...(title ? { title } : {}),
        ...(summary ? { summary } : {}),
        flows,
    };
}
