// @feature checked-change-reports

import { readLimits, type Engine } from 'arch-engine/engine';
import {
    wgslFactsKey,
    type WgslFileFact,
    type WgslIrBindingFact,
    type WgslIrEntryAccessMode,
    type WgslIrEntryPointFact,
    type WgslPosition,
} from 'arch-engine/wgsl';
import {
    FRAME_ACCESS_MODES,
    FRAME_LOAD_OPS,
    FRAME_STEP_KINDS,
    FRAME_STORE_OPS,
    type ConnectorResult,
    type FrameAccessMode,
    type GpuFrameFacts,
    type GpuFramePassFact,
    type GpuFrameScenario,
    type RevisionCheck,
} from '../connectors/model';
import type { FrameCallShapeConfig } from '../core/model';
import { asMeasuredList, type FlowSide } from '../review/model';
import { FRAME_READ_MODES, FRAME_WRITE_MODES, nagaModeCompatibility, parseWgslSlot } from './contract-proof';
import type { ReportFacts } from './facts';
import type {
    CodeSnippet,
    ExploreItem,
    FrameAccessModel,
    FrameGpuRun,
    FrameHazard,
    FrameProofLevel,
    FrameResourceVersionNode,
    FrameStepMeasurement,
    FrameStepModel,
    ReportAnchorSpec,
    ReportFrame,
    ReportFrameAccessSpec,
    ReportFrameCoalescesSpec,
    ReportFrameResourceSpec,
    ReportFrameSpec,
    ReportFrameStepSpec,
    ReportPanel,
    ResolvedAnchor,
} from './model';

type Report = (what: string, message: string) => void;
type CaptionCheck = (text: unknown, side: FlowSide, what: string) => void;
type AnchorResolver = (anc: ReportAnchorSpec | undefined, what: string) => ResolvedAnchor | undefined;
type SnippetFn = (
    side: FlowSide,
    file: string,
    line: number,
    endLine: number,
    focus?: [number, number],
    quote?: string,
) => CodeSnippet;
type ExploreFn = (rs: ResolvedAnchor[]) => ExploreItem[];

const DEFAULT_VERSION = 'v0';
const SEEDED_VERSIONS = new Set([DEFAULT_VERSION, 'in', 'prior-frame']);

const KEYS = {
    frame: ['title', 'caption', 'side', 'source', 'resources', 'steps'],
    resource: ['id', 'title', 'format', 'size', 'seeded', 'caption', 'anchor', 'anchors'],
    step: ['id', 'title', 'kind', 'guard', 'pass', 'coalesces', 'caption', 'anchor', 'anchors', 'reads', 'writes'],
    access: ['resource', 'mode', 'loadOp', 'storeOp', 'slot', 'version', 'caption', 'anchor', 'anchors'],
    coalesces: ['anchor', 'anchors', 'caption'],
} as const;

const BUILTIN_CALL_SHAPES: Record<FrameAccessMode, readonly string[]> = {
    'clear-write': [
        'LoadOp::Clear',
        'loadOp: "clear"',
        "loadOp: 'clear'",
        'clearValue',
        'begin_render_pass',
        'beginRenderPass',
    ],
    'load-write': ['LoadOp::Load', 'loadOp: "load"', "loadOp: 'load'", 'begin_render_pass', 'beginRenderPass'],
    'storage-write': [
        'textureStore',
        'StorageTextureAccess::WriteOnly',
        'StorageTextureAccess::ReadWrite',
        'write_only',
        'read_write',
    ],
    'cpu-upload': [
        'write_texture',
        'writeTexture',
        'write_buffer',
        'writeBuffer',
        'copy_buffer_to_texture',
        'copyBufferToTexture',
    ],
    sample: [
        'textureSample',
        'textureSampleLevel',
        'textureSampleBias',
        'textureSampleGrad',
        'textureSampleCompare',
        'textureLoad',
        'TextureSampleType',
        'create_bind_group',
        'createBindGroup',
        'BindGroupEntry',
        'BindingResource::TextureView',
    ],
    'storage-read': [
        'textureLoad',
        'StorageTextureAccess::ReadOnly',
        'StorageTextureAccess::ReadWrite',
        'read_only',
        'read_write',
    ],
    'blit-read': [
        'copy_texture_to_texture',
        'copyTextureToTexture',
        'copy_texture_to_buffer',
        'copyTextureToBuffer',
        'textureSample',
        'textureLoad',
    ],
};

const COALESCING_TOKENS = ['while ', 'while(', 'for ', 'begin_render_pass', 'beginRenderPass'] as const;

// @topic report-claim-checking
export interface FrameCheckOptions {
    getEngine?: (side: FlowSide) => Engine | undefined;
    fault?: Report;
}

// @topic report-claim-checking
export interface CheckedAccessInfo {
    proof: FrameProofLevel;
    proofDetail: string;
    anchors: ResolvedAnchor[];
    conflicts?: string[];
}

interface ExtractedWgslFrameFile {
    filePath: string;
    clean: boolean;
    bindings: readonly WgslIrBindingFact[];
    entryPoints: readonly WgslIrEntryPointFact[];
}

interface LoadedWgslFrameSide {
    files: Map<string, ExtractedWgslFrameFile>;
    unavailable?: string;
}

function extractWgslFrameFile(fact: WgslFileFact): ExtractedWgslFrameFile {
    if (fact.irOnly) {
        const hasContracts =
            fact.irOnly.bindings !== undefined ||
            fact.irOnly.structs !== undefined ||
            fact.irOnly.entryPoints !== undefined;
        return {
            filePath: fact.filePath,
            clean: !fact.irOnly.error && hasContracts,
            bindings: fact.irOnly.bindings ?? [],
            entryPoints: fact.irOnly.entryPoints ?? [],
        };
    }
    const hasContracts = fact.bindings !== undefined || fact.structs !== undefined || fact.entryPoints !== undefined;
    const hasLimit =
        fact.irError !== undefined ||
        fact.error !== undefined ||
        fact.unavailable !== undefined ||
        fact.gap !== undefined ||
        !hasContracts;
    return {
        filePath: fact.filePath,
        clean: !hasLimit,
        bindings: fact.bindings ?? [],
        entryPoints: fact.entryPoints ?? [],
    };
}

function spanOverlaps(
    start: WgslPosition | undefined,
    end: WgslPosition | undefined,
    line: number,
    endLine: number,
): boolean {
    if (!start) return false;
    const sLine = start.line;
    const eLine = end?.line ?? sLine;
    return sLine <= endLine && eLine >= line;
}

function loadWgslFrameSide(engine: Engine | undefined): LoadedWgslFrameSide | undefined {
    if (!engine) return undefined;
    const limits = readLimits(engine, 'wgsl');
    const unavail = limits.find((l) => l.kind === 'not-collected' && !l.location?.file);
    const factsList = engine.facts(wgslFactsKey);
    const files = new Map<string, ExtractedWgslFrameFile>();
    for (const bundle of factsList) {
        for (const ff of bundle.files) {
            files.set(ff.filePath, extractWgslFrameFile(ff));
        }
    }
    if (files.size === 0) {
        return { files, unavailable: unavail?.detail ?? 'no WGSL facts collected' };
    }
    return { files };
}

function checkFrameAccessWgsl(
    acc: ReportFrameAccessSpec,
    anchors: readonly ResolvedAnchor[],
    stepAnchors: readonly ResolvedAnchor[],
    getWgslSide: () => LoadedWgslFrameSide | undefined,
): { status: 'ir-wgsl' | 'fault' | 'unsupported'; detail: string } | undefined {
    const accWgslFiles = [...new Set(anchors.filter((a) => a.file.endsWith('.wgsl')).map((a) => a.file))];
    const stepWgslFiles = [...new Set(stepAnchors.filter((a) => a.file.endsWith('.wgsl')).map((a) => a.file))];
    const slotInfo = parseWgslSlot(acc.slot ?? '');
    const hasBindingSlot = slotInfo.group !== undefined || slotInfo.binding !== undefined;
    if (accWgslFiles.length === 0 && !(stepWgslFiles.length > 0 && hasBindingSlot)) {
        return undefined;
    }

    const wgslSide = getWgslSide();
    if (!wgslSide || wgslSide.unavailable) return undefined;

    const candidatePaths = accWgslFiles.length > 0 ? accWgslFiles : stepWgslFiles;
    const candidateFiles: ExtractedWgslFrameFile[] = [];
    for (const fp of candidatePaths) {
        const wf = wgslSide.files.get(fp);
        if (!wf || !wf.clean) return undefined;
        candidateFiles.push(wf);
    }

    const findEntryAccess = (
        wf: ExtractedWgslFrameFile,
        group: number,
        binding: number,
    ): WgslIrEntryAccessMode | undefined => {
        const allStageEps =
            slotInfo.stage !== undefined
                ? wf.entryPoints.filter((ep) => ep.stage === slotInfo.stage)
                : wf.entryPoints.filter((ep) =>
                      stepAnchors.some(
                          (a) => a.file === wf.filePath && spanOverlaps(ep.start, ep.end, a.line, a.endLine),
                      ),
                  );
        const localStageEps = allStageEps.filter((ep) => ep.start !== undefined);
        const stageEps = localStageEps.length > 0 ? localStageEps : allStageEps;
        const searchEps = stageEps.length > 0 ? stageEps : wf.entryPoints;
        for (const ep of searchEps) {
            const hit = ep.accesses.find((a) => a.group === group && a.binding === binding);
            if (hit) return hit.access;
        }
        return undefined;
    };

    if (hasBindingSlot) {
        const allBindings = candidateFiles.flatMap((wf) => wf.bindings.map((b) => ({ wf, b })));
        const matches = allBindings.filter(
            ({ b }) =>
                (slotInfo.group === undefined || b.group === slotInfo.group) &&
                (slotInfo.binding === undefined || b.binding === slotInfo.binding),
        );
        if (matches.length === 0) {
            return {
                status: 'fault',
                detail: `WGSL slot ${acc.slot} not found in Naga IR bindings (${candidatePaths.join(', ')})`,
            };
        }
        const matched =
            matches.find(({ b }) => b.name === acc.resource) ??
            matches.find(({ wf, b }) =>
                anchors.some((a) => a.file === wf.filePath && spanOverlaps(b.start, b.end, a.line, a.endLine)),
            ) ??
            matches[0]!;
        const { wf, b } = matched;
        const entryAccess = findEntryAccess(wf, b.group, b.binding);
        const compatibility = nagaModeCompatibility(b.resourceClass, b.storageAccess, entryAccess, acc.mode);
        if (compatibility === 'contradiction') {
            return {
                status: 'fault',
                detail: `frame access mode "${acc.mode}" contradicts Naga ${b.resourceClass} (${b.storageAccess ?? entryAccess ?? 'read'}) at @group(${b.group}) @binding(${b.binding})`,
            };
        }
        if (compatibility === 'unsupported') {
            return {
                status: 'unsupported',
                detail: `frame access mode "${acc.mode}" is unsupported by Naga ${b.resourceClass} at @group(${b.group}) @binding(${b.binding})`,
            };
        }
        return {
            status: 'ir-wgsl',
            detail: `verified WGSL @group(${b.group}) @binding(${b.binding}) via Naga IR`,
        };
    }

    // No explicit @group/@binding slot: check binding or entry point overlap on `.wgsl` anchors.
    for (const anchor of anchors) {
        if (!anchor.file.endsWith('.wgsl')) continue;
        const wf = wgslSide.files.get(anchor.file);
        if (!wf) continue;
        const b = wf.bindings.find((x) => spanOverlaps(x.start, x.end, anchor.line, anchor.endLine));
        if (b) {
            const entryAccess = findEntryAccess(wf, b.group, b.binding);
            const compatibility = nagaModeCompatibility(b.resourceClass, b.storageAccess, entryAccess, acc.mode);
            if (compatibility === 'contradiction') {
                return {
                    status: 'fault',
                    detail: `frame access mode "${acc.mode}" contradicts Naga ${b.resourceClass} (${b.storageAccess ?? entryAccess ?? 'read'}) at @group(${b.group}) @binding(${b.binding})`,
                };
            }
            if (compatibility === 'unsupported') {
                return {
                    status: 'unsupported',
                    detail: `frame access mode "${acc.mode}" is unsupported by Naga ${b.resourceClass} at @group(${b.group}) @binding(${b.binding})`,
                };
            }
            return {
                status: 'ir-wgsl',
                detail: `verified WGSL @group(${b.group}) @binding(${b.binding}) via Naga IR`,
            };
        }
        const ep = wf.entryPoints.find((x) => spanOverlaps(x.start, x.end, anchor.line, anchor.endLine));
        if (ep && ep.accesses.length > 0) {
            let hasCompatible = false;
            let allContradict = true;
            let hasUnsupported = false;
            for (const access of ep.accesses) {
                const binding = wf.bindings.find((x) => x.group === access.group && x.binding === access.binding);
                if (!binding) {
                    allContradict = false;
                    continue;
                }
                const compatibility = nagaModeCompatibility(
                    binding.resourceClass,
                    binding.storageAccess,
                    access.access,
                    acc.mode,
                );
                if (compatibility === 'compatible') hasCompatible = true;
                if (compatibility !== 'contradiction') allContradict = false;
                if (compatibility === 'unsupported') hasUnsupported = true;
            }
            if (hasCompatible) {
                return {
                    status: 'ir-wgsl',
                    detail: `verified WGSL entry "${ep.name}" access (${acc.mode}) via Naga IR`,
                };
            }
            if (allContradict) {
                return {
                    status: 'fault',
                    detail:
                        acc.mode === 'storage-write'
                            ? `frame access mode "${acc.mode}" contradicts read-only WGSL bindings in entry "${ep.name}"`
                            : `frame access mode "${acc.mode}" contradicts WGSL bindings in entry "${ep.name}"`,
                };
            }
            if (hasUnsupported) {
                return {
                    status: 'unsupported',
                    detail: `frame access mode "${acc.mode}" is unsupported by WGSL bindings in entry "${ep.name}"`,
                };
            }
        }
    }

    return undefined;
}

// @topic report-claim-checking
export interface FrameCheckState {
    side: FlowSide;
    resourceAnchors: Map<ReportFrameResourceSpec, ResolvedAnchor[]>;
    stepAnchors: Map<ReportFrameStepSpec, ResolvedAnchor[]>;
    coalesceAnchors: Map<
        ReportFrameStepSpec,
        { anchors: ResolvedAnchor[]; proof: FrameProofLevel; proofDetail: string }
    >;
    accesses: Map<ReportFrameAccessSpec, CheckedAccessInfo>;
    hazards: FrameHazard[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function collectAnchors(spec: { anchor?: ReportAnchorSpec; anchors?: ReportAnchorSpec[] }): ReportAnchorSpec[] {
    const out: ReportAnchorSpec[] = [];
    if (spec.anchor !== undefined) out.push(spec.anchor);
    if (spec.anchors !== undefined) out.push(...spec.anchors);
    return out;
}

function snippetTextForAnchors(f: ReportFacts, anchors: readonly ResolvedAnchor[]): string {
    return anchors
        .map((r) => {
            const lines = f.lines(r.side, r.file);
            return lines ? lines.slice(r.line - 1, r.endLine).join('\n') : '';
        })
        .join('\n');
}

function matchesConfigRule(rule: FrameCallShapeConfig, text: string): boolean {
    if (rule.match === 'regex') {
        return new RegExp(rule.pattern).test(text);
    }
    return text.includes(rule.pattern);
}

/** A config rule or built-in wgpu/WGSL token found on anchored lines, or undefined when neither occurs there. */
function anchoredCallShapeMatch(text: string, customRules: readonly FrameCallShapeConfig[]): string | undefined {
    const config = customRules.find((r) => matchesConfigRule(r, text));
    if (config) return `config pattern "${config.label ?? config.pattern}"`;
    const token = Object.values(BUILTIN_CALL_SHAPES)
        .flat()
        .find((t) => text.includes(t));
    return token ? `wgpu/WGSL token "${token}"` : undefined;
}

/** Coalescing is measured only when the GPU encoded fewer passes than it recorded ops. */
function coalescingMeasured(pass: { recordedOps?: number; encodedPasses?: number }): boolean {
    return pass.recordedOps !== undefined && pass.encodedPasses !== undefined && pass.encodedPasses < pass.recordedOps;
}

function gpuSourcePath(res: ConnectorResult<GpuFrameFacts>): string | undefined {
    return res.checks.inputs[0]?.path ?? res.facts?.sourcePath;
}

/** The gpu-frame inputs a frame may draw from: all of the side's inputs, or only the one `source` names. */
function gpuResultsFor(f: ReportFacts, side: FlowSide, source: unknown): ConnectorResult<GpuFrameFacts>[] {
    const all = asMeasuredList(f.data.gpuFrame?.[side]);
    return typeof source === 'string' && source.trim() ? all.filter((r) => gpuSourcePath(r) === source) : all;
}

function checkAnchoredCallShape(
    access: ReportFrameAccessSpec,
    direction: 'read' | 'write',
    text: string,
    customRules: readonly FrameCallShapeConfig[],
): { matched?: string; contradiction?: string } {
    const hasClear = text.includes('LoadOp::Clear') || /loadOp\s*:\s*['"]clear['"]/.test(text);
    const hasLoad = text.includes('LoadOp::Load') || /loadOp\s*:\s*['"]load['"]/.test(text);
    if ((access.mode === 'clear-write' || access.loadOp === 'clear') && hasLoad && !hasClear) {
        return { contradiction: 'anchored code uses LoadOp::Load, contradicting clear' };
    }
    if ((access.mode === 'load-write' || access.loadOp === 'load') && hasClear && !hasLoad) {
        return { contradiction: 'anchored code uses LoadOp::Clear, contradicting load' };
    }

    for (const rule of customRules) {
        if (rule.mode !== undefined && rule.mode !== access.mode) continue;
        if (rule.direction !== undefined && rule.direction !== direction) continue;
        if (rule.loadOp !== undefined && rule.loadOp !== access.loadOp) continue;
        if (matchesConfigRule(rule, text)) {
            return { matched: `config pattern "${rule.label ?? rule.pattern}"` };
        }
    }

    for (const token of BUILTIN_CALL_SHAPES[access.mode]) {
        if (text.includes(token)) {
            return { matched: `wgpu/WGSL token "${token}"` };
        }
    }
    return {};
}

// @topic report-claim-checking
export function formatScenarioSummary(scenario: GpuFrameScenario): string {
    const entries = Object.entries(scenario);
    if (!entries.length) return 'unspecified';
    const w = scenario.width;
    const h = scenario.height;
    const parts: string[] = [];
    for (const [k, v] of entries) {
        if ((k === 'width' || k === 'height') && typeof w === 'number' && typeof h === 'number') {
            if (k === 'width') parts.push(`${w}x${h}`);
            continue;
        }
        parts.push(`${k}=${String(v)}`);
    }
    return parts.join(' ');
}

function revisionDetailOf(rev: RevisionCheck | undefined): string {
    if (!rev) return 'no gpu-frame input';
    if (rev.status === 'matched') return rev.actualRevision?.slice(0, 9) ?? 'matched';
    if (rev.status === 'mismatch') {
        return `${rev.actualRevision ?? 'unknown'} does not match capture ${rev.expectedSide ?? 'head'} ${rev.expectedRevision?.slice(0, 9) ?? 'unknown'}`;
    }
    if (rev.status === 'unchecked') return `${rev.actualRevision ?? 'input'} (capture revision unavailable)`;
    return `no revision recorded (expected ${rev.expectedRevision?.slice(0, 9) ?? 'unknown'})`;
}

function formatPassCountWords(recordedOps: number | undefined, encodedPasses: number | undefined): string {
    const rec = recordedOps !== undefined ? `${recordedOps} records` : 'unmeasured records';
    const enc =
        encodedPasses !== undefined
            ? `${encodedPasses} GPU ${encodedPasses === 1 ? 'pass' : 'passes'}`
            : 'unmeasured GPU passes';
    return `${rec} → ${enc}`;
}

// @topic report-claim-checking
export function checkFrame(
    spec: ReportFrameSpec,
    f: ReportFacts,
    resolve: AnchorResolver,
    covered: Set<string>,
    reportFail: Report,
    pass: Report,
    captionRefs: CaptionCheck,
    frameOpts?: FrameCheckOptions,
): FrameCheckState | undefined {
    let failures = 0;
    const fail: Report = (w, m) => {
        failures++;
        reportFail(w, m);
    };
    const faultFail: Report = (w, m) => {
        failures++;
        (frameOpts?.fault ?? reportFail)(w, m);
    };
    const state: FrameCheckState = {
        side: 'head',
        resourceAnchors: new Map(),
        stepAnchors: new Map(),
        coalesceAnchors: new Map(),
        accesses: new Map(),
        hazards: [],
    };
    if (!isPlainObject(spec)) {
        fail('frame', 'frame must be a mapping');
        return undefined;
    }
    for (const k of Object.keys(spec)) {
        if (!(KEYS.frame as readonly string[]).includes(k)) {
            fail('frame', `key "${k}" is not a frame field`);
        }
    }
    const side: FlowSide = spec.side === 'base' ? 'base' : 'head';
    if (spec.side !== undefined && spec.side !== 'base' && spec.side !== 'head') {
        fail('frame', `side must be base or head (got ${String(spec.side)})`);
    }
    state.side = side;

    if (spec.title !== undefined) captionRefs(spec.title, side, 'frame');
    if (spec.caption !== undefined) captionRefs(spec.caption, side, 'frame');

    const gpuResults = gpuResultsFor(f, side, spec.source);
    if (spec.source !== undefined) {
        if (typeof spec.source !== 'string' || !spec.source.trim()) {
            fail('frame', 'source must be a nonempty string');
        } else {
            const actualPaths = asMeasuredList(f.data.gpuFrame?.[side])
                .map(gpuSourcePath)
                .filter((p): p is string => Boolean(p));
            if (actualPaths.length && !actualPaths.includes(spec.source)) {
                fail(
                    'frame',
                    `source "${spec.source}" does not match bundle gpu-frame path (${actualPaths.join(', ')})`,
                );
            }
        }
    }

    const customRules = f.data.frameConfig?.callShapes ?? [];
    const resolveAll = (rawAnchors: ReportAnchorSpec[], what: string): ResolvedAnchor[] => {
        const resolved: ResolvedAnchor[] = [];
        for (const [i, anc] of rawAnchors.entries()) {
            const r = resolve(anc, `${what} anchor ${i + 1}`);
            if (r) {
                resolved.push(r);
                covered.add(r.side === 'head' ? r.file : (f.byBase.get(r.file)?.file ?? r.file));
            }
        }
        return resolved;
    };

    const resources = new Map<string, ReportFrameResourceSpec>();
    if (!Array.isArray(spec.resources) || !spec.resources.length) {
        fail('frame', 'resources must be a nonempty list');
    } else {
        for (const [i, res] of spec.resources.entries()) {
            const labelId = isPlainObject(res) && typeof res.id === 'string' && res.id.trim() ? res.id : String(i);
            const what = `frame.resources[${labelId}]`;
            if (!isPlainObject(res)) {
                fail(what, 'resource must be a mapping');
                continue;
            }
            for (const k of Object.keys(res)) {
                if (!(KEYS.resource as readonly string[]).includes(k)) {
                    fail(what, `key "${k}" is not a frame resource field`);
                }
            }
            if (typeof res.id !== 'string' || !res.id.trim()) {
                fail(what, 'resource id must be a nonempty string');
                continue;
            }
            if (resources.has(res.id)) {
                fail(what, `duplicate resource id "${res.id}"`);
                continue;
            }
            if (res.title !== undefined) captionRefs(res.title, side, what);
            if (res.caption !== undefined) captionRefs(res.caption, side, what);
            if (res.seeded !== undefined && typeof res.seeded !== 'boolean' && typeof res.seeded !== 'string') {
                fail(what, 'seeded must be a boolean or initial version string');
            }
            const rawAnchors = collectAnchors(res);
            state.resourceAnchors.set(res, resolveAll(rawAnchors, what));
            resources.set(res.id, res);
        }
    }

    if (!Array.isArray(spec.steps) || !spec.steps.length) {
        fail('frame', 'steps must be a nonempty list');
        return state;
    }

    const gpuPassesById = new Map<string, Array<{ res: ConnectorResult<GpuFrameFacts>; pass: GpuFramePassFact }>>();
    for (const res of gpuResults) {
        if (!res.facts) continue;
        for (const p of res.facts.passes) {
            const list = gpuPassesById.get(p.id) ?? [];
            list.push({ res, pass: p });
            gpuPassesById.set(p.id, list);
        }
    }

    const produced = new Map<string, Set<string>>();
    for (const [id, res] of resources) {
        const seeded = new Set<string>();
        if (res.seeded === true) {
            for (const v of SEEDED_VERSIONS) seeded.add(v);
        } else if (typeof res.seeded === 'string' && res.seeded.trim()) {
            seeded.add(res.seeded);
        }
        produced.set(id, seeded);
    }

    const stepIds = new Set<string>();
    let callShapeCount = 0;
    let irWgslCount = 0;
    let authoredAccessCount = 0;
    let measuredAccessCount = 0;
    let wgslSideCache: LoadedWgslFrameSide | null | undefined;
    const getWgslSide = (): LoadedWgslFrameSide | undefined => {
        if (wgslSideCache === undefined) {
            wgslSideCache = loadWgslFrameSide(frameOpts?.getEngine?.(side)) ?? null;
        }
        return wgslSideCache ?? undefined;
    };

    for (const [i, step] of spec.steps.entries()) {
        const labelId = isPlainObject(step) && typeof step.id === 'string' && step.id.trim() ? step.id : String(i);
        const what = `frame.steps[${labelId}]`;
        if (!isPlainObject(step)) {
            fail(what, 'step must be a mapping');
            continue;
        }
        for (const k of Object.keys(step)) {
            if (!(KEYS.step as readonly string[]).includes(k)) {
                fail(what, `key "${k}" is not a frame step field`);
            }
        }
        if (typeof step.id !== 'string' || !step.id.trim()) {
            fail(what, 'step id must be a nonempty string');
            continue;
        }
        if (stepIds.has(step.id)) {
            fail(what, `duplicate step id "${step.id}"`);
            continue;
        }
        stepIds.add(step.id);

        if (!(FRAME_STEP_KINDS as readonly string[]).includes(step.kind)) {
            fail(what, `kind must be one of ${FRAME_STEP_KINDS.join(', ')}`);
        }
        if (step.title !== undefined) captionRefs(step.title, side, what);
        if (step.caption !== undefined) captionRefs(step.caption, side, what);
        if (step.guard !== undefined) captionRefs(step.guard, side, what);

        let resolvedStep: ResolvedAnchor[] = [];
        const rawStepAnchors = collectAnchors(step);
        if (!rawStepAnchors.length) {
            fail(what, 'unanchored: frame step requires anchor or anchors');
        } else {
            resolvedStep = resolveAll(rawStepAnchors, what);
            state.stepAnchors.set(step, resolvedStep);
            if (resolvedStep.length && !resolvedStep.some((r) => r.side === side)) {
                fail(what, `no anchor at frame side (${side})`);
            }
        }

        const matchedGpu = gpuPassesById.get(step.pass ?? step.id) ?? [];

        if (step.coalesces !== undefined) {
            if (typeof step.coalesces === 'boolean') {
                if (step.coalesces) {
                    const hasMeasured = matchedGpu.some((m) => coalescingMeasured(m.pass));
                    state.coalesceAnchors.set(step, {
                        anchors: [],
                        proof: hasMeasured ? 'measured' : 'authored',
                        proofDetail: hasMeasured
                            ? 'observed in gpu-frame pass counts'
                            : 'authored coalescing claim (no gpu-frame pass count)',
                    });
                }
            } else if (isPlainObject(step.coalesces)) {
                const coal = step.coalesces as ReportFrameCoalescesSpec;
                for (const k of Object.keys(coal)) {
                    if (!(KEYS.coalesces as readonly string[]).includes(k)) {
                        fail(what, `coalesces key "${k}" is not a coalesces field`);
                    }
                }
                if (coal.caption !== undefined) captionRefs(coal.caption, side, `${what}.coalesces`);
                const cAnchors = resolveAll(collectAnchors(coal), `${what}.coalesces`);
                const hasMeasured = matchedGpu.some((m) => coalescingMeasured(m.pass));
                let proof: FrameProofLevel = hasMeasured ? 'measured' : 'authored';
                let proofDetail = hasMeasured ? 'observed in gpu-frame pass counts' : 'authored coalescing claim';
                if (!hasMeasured && cAnchors.length) {
                    // Config rules name access modes, and a coalescing claim has none, so only the built-in loop and pass tokens count.
                    const cText = snippetTextForAnchors(f, cAnchors);
                    const builtinHit = COALESCING_TOKENS.find((t) => cText.includes(t));
                    if (builtinHit) {
                        proof = 'call-shape';
                        proofDetail = `matched wgpu/loop token "${builtinHit}"`;
                    }
                }
                state.coalesceAnchors.set(step, { anchors: cAnchors, proof, proofDetail });
            } else {
                fail(what, 'coalesces must be boolean or a mapping');
            }
        }

        const checkAccessList = (
            list: ReportFrameAccessSpec[] | undefined,
            direction: 'read' | 'write',
        ): ReportFrameAccessSpec[] => {
            if (list === undefined) return [];
            if (!Array.isArray(list)) {
                fail(what, `${direction}s must be an array`);
                return [];
            }
            const valid: ReportFrameAccessSpec[] = [];
            for (const [idx, acc] of list.entries()) {
                const awhat = `${what}.${direction}s[${idx}]`;
                if (!isPlainObject(acc)) {
                    fail(awhat, 'access must be a mapping');
                    continue;
                }
                for (const k of Object.keys(acc)) {
                    if (!(KEYS.access as readonly string[]).includes(k)) {
                        fail(awhat, `key "${k}" is not a frame access field`);
                    }
                }
                if (typeof acc.resource !== 'string' || !resources.has(acc.resource)) {
                    fail(awhat, `resource "${String(acc.resource)}" is not declared in frame.resources`);
                    continue;
                }
                if (!(FRAME_ACCESS_MODES as readonly string[]).includes(acc.mode)) {
                    fail(awhat, `mode must be one of ${FRAME_ACCESS_MODES.join(', ')}`);
                    continue;
                }
                if (direction === 'read' && !FRAME_READ_MODES.has(acc.mode)) {
                    fail(awhat, `read access cannot use write mode "${acc.mode}"`);
                    continue;
                }
                if (direction === 'write' && !FRAME_WRITE_MODES.has(acc.mode)) {
                    fail(awhat, `write access cannot use read mode "${acc.mode}"`);
                    continue;
                }
                if (acc.loadOp !== undefined) {
                    if (!(FRAME_LOAD_OPS as readonly string[]).includes(acc.loadOp)) {
                        fail(awhat, `loadOp must be one of ${FRAME_LOAD_OPS.join(', ')}`);
                    } else if (acc.mode === 'clear-write' && acc.loadOp === 'load') {
                        fail(awhat, 'clear-write contradicts loadOp "load"');
                    } else if (acc.mode === 'load-write' && acc.loadOp === 'clear') {
                        fail(awhat, 'load-write contradicts loadOp "clear"');
                    }
                }
                if (acc.storeOp !== undefined && !(FRAME_STORE_OPS as readonly string[]).includes(acc.storeOp)) {
                    fail(awhat, `storeOp must be one of ${FRAME_STORE_OPS.join(', ')}`);
                }
                if (acc.caption !== undefined) captionRefs(acc.caption, side, awhat);

                const anchors = resolveAll(collectAnchors(acc), awhat);
                let proof: FrameProofLevel = 'authored';
                let proofDetail = anchors.length
                    ? 'anchored line exists; no call-shape pattern matched'
                    : 'authored in report YAML (no call-site anchor)';

                const ver = acc.version ?? DEFAULT_VERSION;
                const observedInTrace = matchedGpu.some(
                    (m) =>
                        m.res.facts?.measured.resourceAccesses &&
                        m.pass.accesses?.some(
                            (ga) =>
                                ga.resource === acc.resource &&
                                ga.mode === acc.mode &&
                                (ga.version ?? DEFAULT_VERSION) === ver &&
                                (ga.slot === undefined || acc.slot === undefined || ga.slot === acc.slot),
                        ),
                );
                const wgslCheck = checkFrameAccessWgsl(acc, anchors, resolvedStep, getWgslSide);
                if (wgslCheck?.status === 'fault') {
                    proof = 'fault';
                    proofDetail = wgslCheck.detail;
                    faultFail(awhat, wgslCheck.detail);
                } else if (wgslCheck?.status === 'unsupported') {
                    proof = 'authored';
                    proofDetail = wgslCheck.detail;
                    authoredAccessCount++;
                } else if (observedInTrace) {
                    proof = 'measured';
                    proofDetail = 'observed in gpu-frame resourceAccesses';
                    measuredAccessCount++;
                } else if (wgslCheck?.status === 'ir-wgsl') {
                    proof = 'ir-wgsl';
                    proofDetail = wgslCheck.detail;
                    irWgslCount++;
                } else if (anchors.length) {
                    const text = snippetTextForAnchors(f, anchors);
                    const check = checkAnchoredCallShape(acc, direction, text, customRules);
                    if (check.contradiction) {
                        proof = 'fault';
                        proofDetail = check.contradiction;
                        faultFail(awhat, check.contradiction);
                    } else if (check.matched) {
                        proof = 'call-shape';
                        proofDetail = `matched ${check.matched} (aliasing not resolved)`;
                        callShapeCount++;
                    } else {
                        authoredAccessCount++;
                    }
                } else {
                    authoredAccessCount++;
                }
                state.accesses.set(acc, { proof, proofDetail, anchors });
                valid.push(acc);
            }
            return valid;
        };

        const reads = checkAccessList(step.reads, 'read');
        const writes = checkAccessList(step.writes, 'write');

        for (const m of matchedGpu) {
            if (!m.pass.loadOp) continue;
            for (const w of writes) {
                // A clear-write or load-write implies its loadOp when the YAML omits one.
                const implied =
                    w.loadOp ?? (w.mode === 'clear-write' ? 'clear' : w.mode === 'load-write' ? 'load' : undefined);
                if (implied && implied !== m.pass.loadOp) {
                    const message = `write loadOp "${implied}" contradicts gpu-frame loadOp "${m.pass.loadOp}" (${m.res.checks.inputs[0]?.path ?? m.pass.id})`;
                    faultFail(what, message);
                    const access = state.accesses.get(w)!;
                    const conflicts = [...(access.conflicts ?? []), message];
                    state.accesses.set(w, { ...access, proof: 'fault', proofDetail: conflicts.join('; '), conflicts });
                }
            }
        }

        // YAML consistency check (order & versions over the authored YAML only, not a proof about source code).
        for (const r of reads) {
            const rVer = r.version ?? DEFAULT_VERSION;
            if (!produced.get(r.resource)?.has(rVer)) {
                const message = `YAML consistency (not code proof): step "${step.id}" reads "${r.resource}@${rVer}" before any earlier step produces it`;
                state.hazards.push({
                    kind: 'unproduced-version',
                    stepId: step.id,
                    resource: r.resource,
                    version: rVer,
                    proof: 'consistency',
                    message,
                });
                faultFail(what, message);
            }
            for (const w of writes) {
                const wVer = w.version ?? DEFAULT_VERSION;
                if (r.resource === w.resource && rVer === wVer) {
                    const message = `YAML consistency (not code proof): step "${step.id}" both reads (${r.mode}) and writes (${w.mode}) "${r.resource}@${wVer}" in the same pass`;
                    state.hazards.push({
                        kind: 'same-pass-read-write',
                        stepId: step.id,
                        resource: r.resource,
                        version: rVer,
                        proof: 'consistency',
                        message,
                    });
                    faultFail(what, message);
                }
            }
        }
        for (const w of writes) {
            produced.get(w.resource)?.add(w.version ?? DEFAULT_VERSION);
        }
    }

    if (failures === 0) {
        const revNotices = gpuResults
            .filter((r) => r.checks.revision.status !== 'matched')
            .map((r) => `! ${r.checks.inputs[0]?.path ?? 'gpu-frame'} (${r.checks.revision.status})`);
        pass(
            'frame',
            `${spec.steps.length} steps, ${resources.size} resources checked (access proofs: ${callShapeCount} call-shape, ${irWgslCount ? `${irWgslCount} ir-wgsl, ` : ''}${measuredAccessCount} measured, ${authoredAccessCount} authored; YAML consistency: 0 hazards${revNotices.length ? `; ${revNotices.join(', ')}` : ''})`,
        );
    }
    return state;
}

// @topic report-claim-checking
export function resolveFrame(
    spec: ReportFrameSpec,
    checked: FrameCheckState,
    f: ReportFacts,
    panels: ReportPanel[],
    snippet: SnippetFn,
    explore: ExploreFn,
): ReportFrame {
    const side = checked.side;
    const gpuResults = gpuResultsFor(f, side, spec.source);
    const customRules = f.data.frameConfig?.callShapes ?? [];
    const stepPassKeys = new Set(spec.steps.map((s) => s.pass ?? s.id));

    const gpuRuns: FrameGpuRun[] = gpuResults.map((res) => {
        const sourcePath = res.checks.inputs[0]?.path ?? res.facts?.sourcePath;
        const revStatus = res.checks.revision.status;
        const revDetail = revisionDetailOf(res.checks.revision);
        if (!res.facts) {
            const missingReason =
                res.statusLines.find((l) => l.startsWith('Missing input:')) ??
                res.checks.missingInputs[0]?.impact ??
                'gpu-frame input unavailable';
            return {
                ...(sourcePath ? { sourcePath } : {}),
                backend: 'unknown',
                scope: 'partial',
                scenario: {},
                measured: { passCounts: false, timestamps: false, resourceAccesses: false },
                revisionStatus: revStatus,
                revisionDetail: revDetail,
                missingReason,
                unmatchedPasses: [],
            };
        }
        const unmatchedPasses = res.facts.passes.filter((p) => !stepPassKeys.has(p.id)).map((p) => p.id);
        return {
            ...(sourcePath ? { sourcePath } : {}),
            backend: res.facts.backend,
            scope: res.facts.scope,
            scenario: res.facts.scenario,
            measured: res.facts.measured,
            revisionStatus: revStatus,
            revisionDetail: revDetail,
            ...(res.facts.command ? { command: res.facts.command } : {}),
            unmatchedPasses,
        };
    });

    const resSpecById = new Map(spec.resources.map((r) => [r.id, r]));
    const hazardNodes = new Set(checked.hazards.map((h) => `${h.resource}@${h.version}`));
    const hazardByStep = new Map<string, FrameHazard[]>();
    for (const h of checked.hazards) {
        hazardByStep.set(h.stepId, [...(hazardByStep.get(h.stepId) ?? []), h]);
    }

    const resVersionNodes = new Map<string, FrameResourceVersionNode>();
    const ensureResVersion = (resourceId: string, version: string): FrameResourceVersionNode => {
        const key = `${resourceId}@${version}`;
        const existing = resVersionNodes.get(key);
        if (existing) return existing;
        const rSpec = resSpecById.get(resourceId)!;
        const title = rSpec.title ?? rSpec.id;
        const subParts = [rSpec.format, rSpec.size, rSpec.seeded ? 'seeded' : undefined].filter(Boolean);
        const panelId = `frame-res-${key.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const rAnchors = checked.resourceAnchors.get(rSpec) ?? [];
        const isSeeded = Boolean(rSpec.seeded);
        const rMatch = rAnchors.length
            ? anchoredCallShapeMatch(snippetTextForAnchors(f, rAnchors), customRules)
            : undefined;
        const proof: FrameProofLevel = rMatch ? 'call-shape' : 'authored';
        const proofDetail = rMatch
            ? `matched ${rMatch}`
            : rAnchors.length
              ? 'anchored resource declaration; no call-shape pattern matched'
              : 'authored resource declaration';
        panels.push({
            id: panelId,
            kind: 'frame',
            title: `${title} (${version})`,
            ...(rSpec.caption ? { authored: rSpec.caption } : {}),
            frame: {
                role: 'resource',
                proof,
                proofDetail,
                resource: resourceId,
                version,
                ...(rSpec.format ? { format: rSpec.format } : {}),
                ...(rSpec.size ? { size: rSpec.size } : {}),
                ...(isSeeded ? { seeded: true } : {}),
            },
            code: rAnchors.map((r) => snippet(r.side, r.file, r.line, r.endLine, undefined, r.quote)),
            explore: explore(rAnchors),
        });
        const node: FrameResourceVersionNode = {
            id: key,
            resource: resourceId,
            version,
            title: `${title}@${version}`,
            ...(subParts.length ? { sub: subParts.join(' · ') } : {}),
            ...(isSeeded ? { seeded: true } : {}),
            ...(hazardNodes.has(key) ? { hazard: true } : {}),
            panelId,
        };
        resVersionNodes.set(key, node);
        return node;
    };

    const steps: FrameStepModel[] = spec.steps.map((step, order) => {
        const passKey = step.pass ?? step.id;
        const measurements: FrameStepMeasurement[] = [];
        for (const res of gpuResults) {
            if (!res.facts) continue;
            const sourcePath = res.checks.inputs[0]?.path ?? res.facts.sourcePath;
            const scenarioLabel = formatScenarioSummary(res.facts.scenario);
            const revStatus = res.checks.revision.status;
            const revDetail = revisionDetailOf(res.checks.revision);
            for (const p of res.facts.passes) {
                if (p.id !== passKey) continue;
                measurements.push({
                    ...(sourcePath ? { sourcePath } : {}),
                    scenarioLabel,
                    scope: res.facts.scope,
                    revisionStatus: revStatus,
                    revisionDetail: revDetail,
                    ...(p.recordedOps !== undefined ? { recordedOps: p.recordedOps } : {}),
                    ...(p.encodedPasses !== undefined ? { encodedPasses: p.encodedPasses } : {}),
                    ...(p.durationUs !== undefined ? { durationUs: p.durationUs } : {}),
                    ...(p.executed !== undefined ? { executed: p.executed } : {}),
                    ...(p.loadOp !== undefined ? { loadOp: p.loadOp } : {}),
                    ...(p.storeOp !== undefined ? { storeOp: p.storeOp } : {}),
                });
            }
        }

        const mapAccess = (acc: ReportFrameAccessSpec, direction: 'read' | 'write', idx: number): FrameAccessModel => {
            const version = acc.version ?? DEFAULT_VERSION;
            ensureResVersion(acc.resource, version);
            const info = checked.accesses.get(acc) ?? {
                proof: 'authored' as const,
                proofDetail: 'authored in report YAML',
                anchors: [],
            };
            const rSpec = resSpecById.get(acc.resource)!;
            const resourceTitle = rSpec.title ?? rSpec.id;
            const panelId = `frame-acc-${step.id}-${direction[0]}-${idx}`.replace(/[^a-zA-Z0-9_-]/g, '_');
            const relatedHazards = checked.hazards.filter(
                (h) => h.stepId === step.id && h.resource === acc.resource && h.version === version,
            );
            const accessHazard =
                Boolean(info.conflicts?.length) ||
                relatedHazards.some((h) => h.kind === 'same-pass-read-write' || direction === 'read');
            const hazardDetail = [...(info.conflicts ?? []), ...relatedHazards.map((h) => h.message)].join('; ');
            panels.push({
                id: panelId,
                kind: 'frame',
                title: `${step.title ?? step.id}: ${direction} ${resourceTitle}@${version}`,
                ...(acc.caption ? { authored: acc.caption } : {}),
                frame: {
                    role: 'access',
                    proof: info.proof,
                    proofDetail: info.proofDetail,
                    direction,
                    mode: acc.mode,
                    resource: acc.resource,
                    version,
                    ...(acc.loadOp ? { loadOp: acc.loadOp } : {}),
                    ...(acc.storeOp ? { storeOp: acc.storeOp } : {}),
                    ...(acc.slot ? { slot: acc.slot } : {}),
                    ...(accessHazard ? { hazard: hazardDetail } : {}),
                },
                code: info.anchors.map((r) => snippet(r.side, r.file, r.line, r.endLine, undefined, r.quote)),
                explore: explore(info.anchors),
            });
            return {
                id: `${step.id}-${direction}-${idx}`,
                direction,
                resource: acc.resource,
                resourceTitle,
                mode: acc.mode,
                version,
                ...(acc.loadOp ? { loadOp: acc.loadOp } : {}),
                ...(acc.storeOp ? { storeOp: acc.storeOp } : {}),
                ...(acc.slot ? { slot: acc.slot } : {}),
                proof: info.proof,
                proofDetail: info.proofDetail,
                ...(acc.caption ? { caption: acc.caption } : {}),
                ...(accessHazard ? { hazard: true } : {}),
                panelId,
            };
        };

        const reads = (step.reads ?? []).map((r, idx) => mapAccess(r, 'read', idx));
        const writes = (step.writes ?? []).map((w, idx) => mapAccess(w, 'write', idx));
        const stepAnchors = checked.stepAnchors.get(step) ?? [];
        const coalInfo = checked.coalesceAnchors.get(step);
        const allAnchors = [...stepAnchors, ...(coalInfo?.anchors ?? [])];

        let coalesces: FrameStepModel['coalesces'];
        if (coalInfo) {
            const coalCaption = isPlainObject(step.coalesces)
                ? (step.coalesces as ReportFrameCoalescesSpec).caption
                : undefined;
            const measuredLabel = measurements
                .map((m) => `${m.scenarioLabel}: ${formatPassCountWords(m.recordedOps, m.encodedPasses)}`)
                .join('; ');
            coalesces = {
                proof: coalInfo.proof,
                proofDetail: measuredLabel || coalInfo.proofDetail,
                ...(coalCaption ? { caption: coalCaption } : {}),
            };
        } else if (measurements.length) {
            const first = measurements[0]!;
            const measured = first.recordedOps !== undefined || first.encodedPasses !== undefined;
            coalesces = {
                proof: measured ? 'measured' : 'authored',
                proofDetail: measurements
                    .map((m) => `${m.scenarioLabel}: ${formatPassCountWords(m.recordedOps, m.encodedPasses)}`)
                    .join('; '),
            };
        }

        const stepHazards = hazardByStep.get(step.id) ?? [];
        const stepMatch = stepAnchors.length
            ? anchoredCallShapeMatch(snippetTextForAnchors(f, stepAnchors), customRules)
            : undefined;
        const stepProof: FrameProofLevel = measurements.some(
            (m) => m.recordedOps !== undefined && m.encodedPasses !== undefined,
        )
            ? 'measured'
            : stepMatch
              ? 'call-shape'
              : 'authored';
        const stepProofDetail = measurements.length
            ? measurements
                  .map((m) => `${m.scenarioLabel}: ${formatPassCountWords(m.recordedOps, m.encodedPasses)}`)
                  .join('; ')
            : stepMatch
              ? `matched ${stepMatch}`
              : stepAnchors.length
                ? 'anchored pass entry; no call-shape pattern matched'
                : 'authored pass step';

        const panelId = `frame-step-${step.id}`.replace(/[^a-zA-Z0-9_-]/g, '_');
        const worstRev = measurements.find((m) => m.revisionStatus !== 'matched') ?? measurements[0];
        panels.push({
            id: panelId,
            kind: 'frame',
            title: `${order + 1}. ${step.title ?? step.id}`,
            ...(step.caption ? { authored: step.caption } : {}),
            frame: {
                role: 'step',
                proof: stepProof,
                proofDetail: stepProofDetail,
                kind: step.kind,
                ...(step.guard ? { guard: step.guard } : {}),
                ...(coalesces ? { coalesces } : {}),
                ...(measurements.length ? { measurements } : {}),
                ...(worstRev
                    ? { revisionStatus: worstRev.revisionStatus, revisionDetail: worstRev.revisionDetail }
                    : {}),
                ...(stepHazards.length ? { hazard: stepHazards.map((h) => h.message).join('; ') } : {}),
            },
            code: allAnchors.map((r) => snippet(r.side, r.file, r.line, r.endLine, undefined, r.quote)),
            explore: explore(allAnchors),
        });

        return {
            id: step.id,
            order,
            title: step.title ?? step.id,
            kind: step.kind,
            ...(step.guard ? { guard: step.guard } : {}),
            ...(coalesces ? { coalesces } : {}),
            measurements,
            reads,
            writes,
            ...(step.caption ? { caption: step.caption } : {}),
            ...(stepHazards.length ? { hazard: true } : {}),
            panelId,
        };
    });

    return {
        title: spec.title ?? 'Frame graph',
        ...(spec.caption ? { caption: spec.caption } : {}),
        side,
        gpuRuns,
        resources: [...resVersionNodes.values()],
        steps,
        hazards: checked.hazards,
    };
}
