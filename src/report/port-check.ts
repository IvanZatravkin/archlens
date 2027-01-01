// @feature checked-change-reports

import { readLimits, type Engine, type Entity } from 'arch-engine/engine';
import {
    wgslFactsKey,
    type WgslFileFact,
    type WgslIrBindingFact,
    type WgslIrEntryAccessMode,
    type WgslIrEntryPointFact,
    type WgslIrStructFact,
    type WgslPosition,
} from 'arch-engine/wgsl';
import { FRAME_ACCESS_MODES } from '../connectors/model';
import type { FileInfo, SourceNode } from '../core/model';
import { resolveLocation, resolveSymbolNode, sideNode } from '../review/anchors';
import type { FlowSide } from '../review/model';
import { selectLines } from './anchor-select';
import {
    isVerifiedProof,
    nagaModeCompatibility,
    normalizePortId,
    parseSignatureArity,
    parseWgslSlot,
    type WgslSlotInfo,
    wgslTextureScalar,
    worstProof,
} from './contract-proof';
import { resolveQueryAnchor } from './engine-anchor';
import type { ReportFacts } from './facts';
import { resolveReferencedPortDefinitions, typesMatchSemantically } from './port-types';
import { signaturesName, unshownPortDetail } from './port-signature';
import type { TsAssignabilityCheck, TsAssignabilityOutcome } from './ts-assignability';
import type {
    ArrowProofLevel,
    ArrowTypeCheck,
    ContractTypeKind,
    PortModel,
    PortProofLevel,
    ReportAnchorSpec,
    ReportDocument,
    ReportElementSpec,
    ReportFinding,
    ReportPictureSpec,
    ReportPortSpec,
    ReportTypeModel,
    ReportTypeSpec,
    ResolvedAnchor,
} from './model';

// @topic report-claim-checking
export interface PortCheckOptions {
    engines?: Partial<Record<FlowSide, Engine>>;
    anchors?: Map<object, ResolvedAnchor[]>;
    resolveAnchor?: (anc: ReportAnchorSpec, what: string) => ResolvedAnchor | undefined;
    checkTsPairs?: (side: FlowSide, checks: readonly TsAssignabilityCheck[]) => readonly TsAssignabilityOutcome[];
    fail?: (what: string, msg: string) => void;
    warn?: (what: string, msg: string) => void;
    pass?: (what: string, msg: string) => void;
}

// @topic report-claim-checking
export interface PortCheckOutput {
    types: ReportTypeModel[];
    boxPorts: Map<ReportElementSpec, { inputs: PortModel[]; outputs: PortModel[] }>;
    arrowWiring: Map<
        ReportElementSpec,
        { proof: ArrowProofLevel; proofDetail: string; typeCheck?: ArrowTypeCheck; messageId?: string }
    >;
    resolvedSlots: Map<PortModel, WgslSlotInfo>;
    anchors: Map<object, ResolvedAnchor[]>;
    findings: ReportFinding[];
}

type TypeSource =
    | { kind: 'ts'; file: string; line: number; endLine: number; name: string }
    | { kind: 'wgsl-binding'; fact: WgslIrBindingFact }
    | { kind: 'wgsl-entry'; fact: WgslIrEntryPointFact }
    | { kind: 'rust' };

interface ExtractedWgslFile {
    filePath: string;
    clean: boolean;
    limitReason?: string;
    bindings: readonly WgslIrBindingFact[];
    structs: readonly WgslIrStructFact[];
    entryPoints: readonly WgslIrEntryPointFact[];
    functions: readonly {
        name: string;
        stage: string | null;
        start?: WgslPosition;
        end?: WgslPosition;
    }[];
}

const TS_JS_RE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;
const UNWIRED_PORT_MSG = 'unwired port: no wire in this picture and no sourceTag/toTag/message boundary';

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function collectRawAnchors(spec: { anchor?: ReportAnchorSpec; anchors?: ReportAnchorSpec[] }): ReportAnchorSpec[] {
    const out: ReportAnchorSpec[] = [];
    if (spec.anchor !== undefined) out.push(spec.anchor);
    if (spec.anchors !== undefined) out.push(...spec.anchors);
    return out;
}

function aritiesContradict(
    authoredSig: string | undefined,
    derivedSig: string | undefined,
): { min: number; max: number; authored: { min: number; max: number } } | undefined {
    if (!authoredSig || !derivedSig) return undefined;
    const derived = parseSignatureArity(derivedSig);
    const authored = parseSignatureArity(authoredSig);
    if (!derived || !authored) return undefined;
    if (authored.max < derived.min || authored.min > derived.max) {
        return { min: derived.min, max: derived.max, authored };
    }
    return undefined;
}

function formatArityRange(arity: { min: number; max: number }): string {
    if (arity.max === Infinity) return `${arity.min}+`;
    return arity.min === arity.max ? String(arity.min) : `${arity.min}..${arity.max}`;
}

function fallbackResolveAnchor(
    doc: ReportDocument,
    f: ReportFacts,
    engines: Partial<Record<FlowSide, Engine>> | undefined,
    anc: ReportAnchorSpec,
    what: string,
    fail: (w: string, msg: string) => void,
): ResolvedAnchor | undefined {
    if (!anc || typeof anc !== 'object') {
        fail(what, 'anchor missing');
        return undefined;
    }
    const single = doc.revision !== undefined;
    const side = anc.at ?? (single ? 'head' : undefined);
    if (side !== 'base' && side !== 'head') {
        fail(what, `anchor.at must be base or head (got ${String(side)})`);
        return undefined;
    }
    const lineMatch = anc.lines === undefined ? undefined : String(anc.lines).match(/^(\d+)(?:-(\d+))?$/);
    if (anc.lines !== undefined && !lineMatch) {
        fail(what, `lines "${anc.lines}" is not N or N-M`);
        return undefined;
    }
    let range: [number, number] | undefined = lineMatch
        ? [Number(lineMatch[1]), Number(lineMatch[2] ?? lineMatch[1])]
        : undefined;
    let file = anc.file;
    let symbol: string | undefined;

    if (anc.query !== undefined) {
        if (
            anc.file !== undefined ||
            anc.lines !== undefined ||
            anc.symbol !== undefined ||
            anc.within !== undefined ||
            anc.match !== undefined
        ) {
            fail(
                what,
                'query selects file and lines itself: do not combine it with file, lines, symbol, within, or match',
            );
            return undefined;
        }
        const engine = engines?.[side];
        if (!engine) {
            fail(what, `no engine provider is available at ${side} for query anchor`);
            return undefined;
        }
        const res = resolveQueryAnchor(engine, anc.query);
        if (!res.ok) {
            fail(what, res.message);
            return undefined;
        }
        file = res.file;
        range = [res.line, res.endLine];
    }

    if (anc.within !== undefined || anc.match !== undefined) {
        if (anc.lines !== undefined || anc.symbol) {
            fail(what, 'within and match select the lines themselves: give file with them, not lines or symbol');
            return undefined;
        }
        if (!anc.file) {
            fail(what, 'within and match need file');
            return undefined;
        }
        const src = f.lines(side, anc.file);
        if (!src) {
            fail(what, `${anc.file} does not exist at ${side}`);
            return undefined;
        }
        const sel = selectLines(anc.file, src.join('\n'), { within: anc.within, match: anc.match });
        if (!sel.ok) {
            fail(what, sel.reason);
            return undefined;
        }
        range = [sel.startLine, sel.endLine];
    }

    if (anc.symbol) {
        const res = resolveSymbolNode(f.data.review.nodes, side, anc.symbol, anc.file);
        if (!res.ok) {
            fail(what, `symbol ${anc.symbol} does not exist at ${side}: ${res.reason}`);
            return undefined;
        }
        const s = sideNode(res.node, side)!;
        if (file && file !== s.file) {
            fail(what, `symbol is in ${s.file}, not ${file}`);
            return undefined;
        }
        file = s.file;
        symbol = res.node.id;
        const [a, b] = [s.location.line, s.location.endLine];
        if (range && (range[0] < a || range[1] > b)) {
            fail(what, `lines ${anc.lines} are outside ${anc.symbol} (${a}-${b}) at ${side}`);
            return undefined;
        }
        range ??= [a, b];
    }

    if (!file || !range) {
        fail(what, 'anchor needs symbol, or file + lines');
        return undefined;
    }
    const src = f.lines(side, file);
    if (!src) {
        fail(what, `${file} does not exist at ${side}`);
        return undefined;
    }
    const loc = resolveLocation(f.data, side, file, range[0], range[1]);
    if (!loc.ok || range[1] > src.length) {
        fail(
            what,
            `${file}:${anc.lines ?? range.join('-')} is not a real range at ${side} (file has ${src.length} lines)`,
        );
        return undefined;
    }
    if (
        anc.quote !== undefined &&
        !src
            .slice(range[0] - 1, range[1])
            .join('\n')
            .includes(anc.quote)
    ) {
        fail(what, `quote "${anc.quote}" is not in ${file}:${range.join('-')} at ${side}`);
        return undefined;
    }
    return {
        side,
        file,
        line: range[0],
        endLine: range[1],
        ...(symbol ? { symbol } : {}),
        ...(anc.quote ? { quote: anc.quote } : {}),
    };
}

function extractWgslFile(fact: WgslFileFact): ExtractedWgslFile {
    if (fact.irOnly) {
        const hasContracts =
            fact.irOnly.bindings !== undefined ||
            fact.irOnly.structs !== undefined ||
            fact.irOnly.entryPoints !== undefined;
        return {
            filePath: fact.filePath,
            clean: !fact.irOnly.error && hasContracts,
            ...(fact.irOnly.error
                ? { limitReason: fact.irOnly.error }
                : !hasContracts
                  ? { limitReason: fact.irOnly.unavailable || 'Naga IR contracts unavailable' }
                  : {}),
            bindings: fact.irOnly.bindings ?? [],
            structs: fact.irOnly.structs ?? [],
            entryPoints: fact.irOnly.entryPoints ?? [],
            functions: fact.irOnly.functions.map((fn) => ({
                name: fn.name,
                stage: fn.stage,
                start: fn.start,
                end: fn.end,
            })),
        };
    }
    const hasContracts = fact.bindings !== undefined || fact.structs !== undefined || fact.entryPoints !== undefined;
    const limitReason =
        fact.irError ??
        fact.error ??
        fact.unavailable ??
        (fact.gap ? `unsupported WGSL composition (${fact.gap.family})` : undefined) ??
        (!hasContracts ? 'Naga IR contracts unavailable' : undefined);
    return {
        filePath: fact.filePath,
        clean: limitReason === undefined,
        ...(limitReason ? { limitReason } : {}),
        bindings: fact.bindings ?? [],
        structs: fact.structs ?? [],
        entryPoints: fact.entryPoints ?? [],
        functions: fact.functions.map((fn) => ({
            name: fn.name,
            stage: fn.stage ?? null,
            start: fn.start,
            end: fn.end,
        })),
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

function wgslFunctionSignatureFromSource(
    f: ReportFacts,
    side: FlowSide,
    file: string,
    fnName: string,
    anchorLine: number,
    anchorEndLine: number,
): string | undefined {
    const lines = f.lines(side, file);
    if (!lines) return undefined;
    const startIdx = Math.max(0, anchorLine - 1);
    const endIdx = Math.min(lines.length, Math.max(anchorEndLine, anchorLine + 12));
    const snippet = lines
        .slice(startIdx, endIdx)
        .join('\n')
        .replace(/\/\/[^\n]*/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, ' ');
    const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`\\bfn\\s+${escaped}\\s*\\(`).exec(snippet);
    if (!match) return undefined;
    const tail = snippet.slice(match.index);
    const brace = tail.indexOf('{');
    return (brace === -1 ? tail : tail.slice(0, brace)).replace(/\s+/g, ' ').trim();
}

function inferTypeKind(anchors: readonly ResolvedAnchor[]): ContractTypeKind {
    for (const r of anchors) {
        if (r.file.endsWith('.wgsl')) return 'wgsl';
        if (r.file.endsWith('.rs')) return 'rust';
        if (TS_JS_RE.test(r.file)) return 'ts';
    }
    return 'authored';
}

function isWgslSource(
    source: TypeSource | undefined,
): source is Extract<TypeSource, { kind: 'wgsl-binding' | 'wgsl-entry' }> {
    return source?.kind === 'wgsl-binding' || source?.kind === 'wgsl-entry';
}

function isTextureBinding(source: TypeSource): source is { kind: 'wgsl-binding'; fact: WgslIrBindingFact } {
    return (
        source.kind === 'wgsl-binding' &&
        (source.fact.resourceClass === 'sampled-texture' || source.fact.resourceClass === 'storage-texture')
    );
}

function isSamplerBinding(source: TypeSource): source is { kind: 'wgsl-binding'; fact: WgslIrBindingFact } {
    return source.kind === 'wgsl-binding' && source.fact.resourceClass === 'sampler';
}

function fragmentOutputType(ep: WgslIrEntryPointFact): string | undefined {
    if (ep.stage !== 'fragment' || ep.outputs.length === 0) return undefined;
    const locOutputs = ep.outputs.filter((o) => o.binding !== null && /location\(\s*\d+\s*\)/i.test(o.binding));
    const chosen =
        locOutputs.find((o) => o.binding !== null && /location\(\s*0\s*\)/i.test(o.binding)) ??
        (locOutputs.length === 1 ? locOutputs[0] : undefined) ??
        (ep.outputs.length === 1 ? ep.outputs[0] : undefined);
    return chosen?.wgslType;
}

function wgslFragmentScalar(wgslType: string): 'f32' | 'u32' | 'i32' | undefined {
    const match = /^(?:vec[234]\s*<\s*(f32|f16|u32|i32)\s*>|(f32|f16|u32|i32))$/.exec(wgslType.trim());
    const scalar = match?.[1] ?? match?.[2];
    if (!scalar) return undefined;
    return scalar === 'f16' ? 'f32' : (scalar as 'f32' | 'u32' | 'i32');
}

function evaluateWgslPair(
    outSource: Extract<TypeSource, { kind: 'wgsl-binding' | 'wgsl-entry' }>,
    inSource: Extract<TypeSource, { kind: 'wgsl-binding' | 'wgsl-entry' }>,
    defaultOutType: string | undefined,
    defaultInType: string | undefined,
): ArrowTypeCheck {
    if (
        (isSamplerBinding(outSource) && isTextureBinding(inSource)) ||
        (isTextureBinding(outSource) && isSamplerBinding(inSource))
    ) {
        return {
            proof: 'fault',
            detail: `WGSL resource mismatch: ${outSource.fact.wgslType} (${outSource.fact.resourceClass}) into ${inSource.fact.wgslType} (${inSource.fact.resourceClass})`,
            outType: outSource.fact.wgslType,
            inType: inSource.fact.wgslType,
        };
    }

    if (isTextureBinding(inSource)) {
        const inScalar = wgslTextureScalar(inSource.fact.wgslType);
        if (outSource.kind === 'wgsl-entry' && outSource.fact.stage === 'fragment') {
            const fragType = fragmentOutputType(outSource.fact);
            const outScalar = fragType !== undefined ? wgslFragmentScalar(fragType) : undefined;
            if (fragType !== undefined && outScalar !== undefined && inScalar !== null) {
                if (outScalar === inScalar) {
                    return {
                        proof: 'ir-wgsl',
                        detail: `WGSL fragment output ${fragType} matches ${inSource.fact.wgslType} (${outScalar})`,
                        outType: fragType,
                        inType: inSource.fact.wgslType,
                    };
                }
                return {
                    proof: 'fault',
                    detail: `WGSL scalar mismatch: fragment output ${fragType} (${outScalar}) into ${inSource.fact.wgslType} (${inScalar})`,
                    outType: fragType,
                    inType: inSource.fact.wgslType,
                };
            }
        } else if (isTextureBinding(outSource)) {
            const outScalar = wgslTextureScalar(outSource.fact.wgslType);
            if (outScalar !== null && inScalar !== null) {
                if (outScalar === inScalar) {
                    return {
                        proof: 'ir-wgsl',
                        detail: `WGSL texture ${outSource.fact.wgslType} matches ${inSource.fact.wgslType} (${outScalar})`,
                        outType: outSource.fact.wgslType,
                        inType: inSource.fact.wgslType,
                    };
                }
                return {
                    proof: 'fault',
                    detail: `WGSL scalar mismatch: ${outSource.fact.wgslType} (${outScalar}) into ${inSource.fact.wgslType} (${inScalar})`,
                    outType: outSource.fact.wgslType,
                    inType: inSource.fact.wgslType,
                };
            }
        }
    }

    return {
        proof: 'not-checked',
        detail: 'WGSL port pair not checked by Naga texture/sampler rules',
        ...(defaultOutType !== undefined ? { outType: defaultOutType } : {}),
        ...(defaultInType !== undefined ? { inType: defaultInType } : {}),
    };
}

function sourceLanguage(source: TypeSource | undefined, port: PortModel): string | undefined {
    if (source?.kind === 'ts') return 'ts';
    if (source?.kind === 'wgsl-binding' || source?.kind === 'wgsl-entry') return 'wgsl';
    if (source?.kind === 'rust') return 'rust';
    if (port.messageId !== undefined) return 'message';
    return undefined;
}

function formatEntryPointDerivedType(ep: WgslIrEntryPointFact): string {
    const params = ep.inputs.map((io) => (io.name ? `${io.name}: ${io.wgslType}` : io.wgslType)).join(', ');
    const ret =
        ep.outputs.length === 0
            ? 'void'
            : ep.outputs.length === 1
              ? ep.outputs[0]!.wgslType
              : `(${ep.outputs.map((o) => o.wgslType).join(', ')})`;
    return `@${ep.stage} (${params}) -> ${ret}`;
}

function tsFileInfoForSide(f: ReportFacts, side: FlowSide): Map<string, FileInfo> {
    const map = new Map<string, FileInfo>();
    for (const fd of f.data.review.files) {
        const info = side === 'head' ? fd.after : fd.before;
        if (!info) continue;
        map.set(info.path, info);
    }
    return map;
}

function tsFileIsClean(f: ReportFacts, side: FlowSide, file: string, fileInfo: FileInfo | undefined): boolean {
    if (!fileInfo) return false;
    if (f.data.review.sources[side][file] === undefined) return false;
    return !f.data.review[side].diagnostics.some((d) => d.startsWith(`${file}:`));
}

// @topic report-claim-checking
/**
 * Verifies module contract types (`doc.types`), box `inputs`/`outputs` ports, and arrow `fromPort`/`toPort` wiring
 * against TypeScript exports/nodes, Worker messages, WGSL Naga IR, and Rust syntactic signatures.
 */
export function checkReportContracts(doc: ReportDocument, f: ReportFacts, opts?: PortCheckOptions): PortCheckOutput {
    const findings: ReportFinding[] = [];
    const emit = (level: ReportFinding['level'], what: string, msg: string) => {
        findings.push({ level, what, message: msg });
        if (level === 'fail') opts?.fail?.(what, msg);
        else if (level === 'warn') opts?.warn?.(what, msg);
        else opts?.pass?.(what, msg);
    };
    const fail = (what: string, msg: string) => emit('fail', what, msg);
    const warn = (what: string, msg: string) => emit('warn', what, msg);
    const pass = (what: string, msg: string) => emit('pass', what, msg);

    const anchorsMap = new Map<object, ResolvedAnchor[]>();
    const resolveSpecAnchors = (
        spec: { anchor?: ReportAnchorSpec; anchors?: ReportAnchorSpec[] },
        what: string,
    ): ResolvedAnchor[] => {
        const cached = opts?.anchors?.get(spec);
        if (cached) {
            anchorsMap.set(spec, cached);
            return cached;
        }
        const raw = collectRawAnchors(spec);
        const resolved: ResolvedAnchor[] = [];
        for (const [idx, anc] of raw.entries()) {
            const label = `${what} anchor ${idx + 1}`;
            const r = opts?.resolveAnchor
                ? opts.resolveAnchor(anc, label)
                : fallbackResolveAnchor(doc, f, opts?.engines, anc, label, fail);
            if (r) resolved.push(r);
        }
        anchorsMap.set(spec, resolved);
        return resolved;
    };

    const wgslBySide = new Map<FlowSide, { files: Map<string, ExtractedWgslFile>; unavailable?: string }>();
    const getWgslSide = (side: FlowSide) => {
        if (wgslBySide.has(side)) return wgslBySide.get(side)!;
        const engine = opts?.engines?.[side];
        if (!engine) {
            const empty = { files: new Map<string, ExtractedWgslFile>(), unavailable: `no WGSL engine at ${side}` };
            wgslBySide.set(side, empty);
            return empty;
        }
        const limits = readLimits(engine, 'wgsl');
        const unavail = limits.find((l) => l.kind === 'not-collected' && !l.location?.file);
        const factsList = engine.facts(wgslFactsKey);
        const files = new Map<string, ExtractedWgslFile>();
        for (const factBundle of factsList) {
            for (const ff of factBundle.files) {
                files.set(ff.filePath, extractWgslFile(ff));
            }
        }
        const entry = {
            files,
            ...(unavail
                ? { unavailable: unavail.detail }
                : files.size === 0
                  ? { unavailable: 'no WGSL facts collected' }
                  : {}),
        };
        wgslBySide.set(side, entry);
        return entry;
    };

    const rustBySide = new Map<
        FlowSide,
        { declsByFile: Map<string, Entity[]>; unavailable?: string; parseErrorFiles: Set<string> }
    >();
    const getRustSide = (side: FlowSide) => {
        if (rustBySide.has(side)) return rustBySide.get(side)!;
        const engine = opts?.engines?.[side];
        if (!engine) {
            const empty = {
                declsByFile: new Map<string, Entity[]>(),
                unavailable: `no Rust engine at ${side}`,
                parseErrorFiles: new Set<string>(),
            };
            rustBySide.set(side, empty);
            return empty;
        }
        const limits = readLimits(engine, 'rust');
        const unavail = limits.find((l) => l.kind === 'not-collected' && !l.location?.file);
        const parseErrorFiles = new Set<string>();
        for (const l of limits) {
            if ((l.kind === 'parse-error' || l.kind === 'not-collected') && l.location?.file) {
                parseErrorFiles.add(l.location.file);
            }
        }
        const declsByFile = new Map<string, Entity[]>();
        for (const ent of engine.graph.entities('declaration')) {
            if (ent.provider !== 'rust') continue;
            const list = declsByFile.get(ent.location.file) ?? [];
            list.push(ent);
            declsByFile.set(ent.location.file, list);
        }
        const entry = {
            declsByFile,
            parseErrorFiles,
            ...(unavail ? { unavailable: unavail.detail } : {}),
        };
        rustBySide.set(side, entry);
        return entry;
    };

    const tsFilesBySide: Record<FlowSide, Map<string, FileInfo>> = {
        base: tsFileInfoForSide(f, 'base'),
        head: tsFileInfoForSide(f, 'head'),
    };
    const nodesById = new Map(f.data.review.nodes.map((n) => [n.id, n]));
    const nodesBySideFile = new Map<string, SourceNode[]>();
    for (const side of ['base', 'head'] as const) {
        for (const nd of f.data.review.nodes) {
            const s = sideNode(nd, side);
            if (!s || s.kind === 'file') continue;
            const key = `${side}\0${s.file}`;
            const list = nodesBySideFile.get(key) ?? [];
            list.push(s);
            nodesBySideFile.set(key, list);
        }
    }

    const compareAuthoredVsDerived = (
        what: string,
        authoredText: string | undefined,
        derivedText: string,
        verifiedProof: PortProofLevel,
        verifiedDetail: string,
    ): { proof: PortProofLevel; proofDetail: string; diverged: boolean } => {
        if (authoredText === undefined) {
            return { proof: verifiedProof, proofDetail: verifiedDetail, diverged: false };
        }
        const arityMismatch = aritiesContradict(authoredText, derivedText);
        if (arityMismatch) {
            const msg = `parameter arity ${formatArityRange(arityMismatch.authored)} contradicts derived signature arity ${formatArityRange(arityMismatch)} (${derivedText})`;
            fail(what, msg);
            return { proof: 'fault', proofDetail: msg, diverged: false };
        }
        if (!typesMatchSemantically(authoredText, derivedText)) {
            const detail = 'authored type text differs from derived signature; both shown';
            warn(what, `${detail} (authored: ${authoredText}; derived: ${derivedText})`);
            return { proof: 'not-checked', proofDetail: detail, diverged: true };
        }
        return { proof: verifiedProof, proofDetail: verifiedDetail, diverged: false };
    };

    // 1. Verify doc.types
    const typeModels: ReportTypeModel[] = [];
    const typeModelById = new Map<string, ReportTypeModel>();
    const typeSourcesByTypeId = new Map<string, Partial<Record<FlowSide, TypeSource>>>();
    const setTypeSource = (typeId: string, side: FlowSide, source: TypeSource) => {
        const existing = typeSourcesByTypeId.get(typeId) ?? {};
        existing[side] = source;
        typeSourcesByTypeId.set(typeId, existing);
    };

    for (const [typeId, rawSpec] of Object.entries(doc.types ?? {})) {
        const what = `type ${typeId}`;
        if (!isPlainObject(rawSpec)) {
            fail(what, 'type definition must be a mapping');
            continue;
        }
        const spec = rawSpec as ReportTypeSpec;
        const label = spec.label ?? typeId;
        const panelId = `type-${typeId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const resolvedAnchors = resolveSpecAnchors(spec, what);
        const kind: ContractTypeKind = spec.kind ?? inferTypeKind(resolvedAnchors);

        let proof: PortProofLevel = 'authored';
        let proofDetail = 'authored type definition (no anchor)';
        let definition = spec.definition ?? label;
        let authoredDefinition: string | undefined;

        if (resolvedAnchors.length > 0) {
            const r = resolvedAnchors[0]!;
            if (kind === 'wgsl' || r.file.endsWith('.wgsl')) {
                const wgslSide = getWgslSide(r.side);
                const targetName = spec.label ?? typeId;
                const wf = r.file.endsWith('.wgsl')
                    ? wgslSide.files.get(r.file)
                    : [...wgslSide.files.values()].find(
                          (entry) => entry.clean && entry.structs.some((st) => st.name === targetName),
                      );
                if (!wf || !wf.clean) {
                    proof = 'not-checked';
                    proofDetail = wf?.limitReason ?? wgslSide.unavailable ?? `Naga WGSL IR unavailable for ${r.file}`;
                    warn(what, proofDetail);
                } else {
                    const byOverlap = r.file.endsWith('.wgsl')
                        ? wf.structs.find((st) => spanOverlaps(st.start, st.end, r.line, r.endLine))
                        : undefined;
                    const byName = wf.structs.find((st) => st.name === targetName);
                    const matchedStruct = byName ?? byOverlap;
                    if (matchedStruct) {
                        if (byOverlap && !byName && spec.label && byOverlap.name !== spec.label) {
                            proof = 'fault';
                            proofDetail = `WGSL struct at ${r.file}:${r.line} is "${byOverlap.name}", not "${spec.label}"`;
                            fail(what, proofDetail);
                        } else {
                            const derivedDef = `struct ${matchedStruct.name} { ${matchedStruct.fields.map((fld) => `${fld.name}: ${fld.wgslType}`).join('; ')} }`;
                            definition = derivedDef;
                            const cmp = compareAuthoredVsDerived(
                                what,
                                spec.definition,
                                derivedDef,
                                'ir-wgsl',
                                `verified WGSL struct ${matchedStruct.name} via Naga IR`,
                            );
                            proof = cmp.proof;
                            proofDetail = cmp.proofDetail;
                            if (cmp.diverged) authoredDefinition = spec.definition;
                        }
                    } else {
                        const matchedBinding = wf.bindings.find((b) => spanOverlaps(b.start, b.end, r.line, r.endLine));
                        if (matchedBinding) {
                            const derivedDef =
                                matchedBinding.structName && matchedBinding.wgslType !== matchedBinding.structName
                                    ? `${matchedBinding.wgslType} (${matchedBinding.structName})`
                                    : matchedBinding.wgslType;
                            definition = derivedDef;
                            const cmp = compareAuthoredVsDerived(
                                what,
                                spec.definition,
                                derivedDef,
                                'ir-wgsl',
                                `verified WGSL binding type via Naga IR`,
                            );
                            proof = cmp.proof;
                            proofDetail = cmp.proofDetail;
                            if (cmp.diverged) authoredDefinition = spec.definition;
                            if (cmp.proof !== 'fault') {
                                setTypeSource(typeId, r.side, { kind: 'wgsl-binding', fact: matchedBinding });
                            }
                        } else {
                            proof = 'not-checked';
                            proofDetail = `no WGSL struct or binding matched at ${r.file}:${r.line}`;
                            warn(what, proofDetail);
                        }
                    }
                }
            } else if (kind === 'ts' || TS_JS_RE.test(r.file)) {
                const fileInfo = tsFilesBySide[r.side].get(r.file);
                const symDelta = r.symbol ? nodesById.get(r.symbol) : undefined;
                const symNode = symDelta ? sideNode(symDelta, r.side) : undefined;
                const fileNodes = nodesBySideFile.get(`${r.side}\0${r.file}`) ?? [];
                const lineNode =
                    symNode ??
                    fileNodes.find(
                        (n) => n.location.line <= r.line && n.location.endLine >= r.endLine && n.name === label,
                    ) ??
                    fileNodes.find((n) => n.location.line === r.line && n.location.endLine === r.endLine);
                const exportSig =
                    fileInfo && Object.hasOwn(fileInfo.exports, label) ? fileInfo.exports[label] : undefined;
                if (exportSig === null) {
                    proof = 'not-checked';
                    proofDetail = `TS signature unavailable for "${label}"`;
                    warn(what, proofDetail);
                } else {
                    const derivedDef = (typeof exportSig === 'string' && exportSig) || lineNode?.signature || undefined;
                    if (!derivedDef) {
                        proof = 'not-checked';
                        proofDetail = `no TS signature extracted at ${r.file}:${r.line}`;
                        warn(what, proofDetail);
                    } else {
                        definition = derivedDef;
                        const cmp = compareAuthoredVsDerived(
                            what,
                            spec.definition,
                            derivedDef,
                            'verified-ts',
                            `verified TS type/signature in ${r.file}`,
                        );
                        proof = cmp.proof;
                        proofDetail = cmp.proofDetail;
                        if (cmp.diverged) authoredDefinition = spec.definition;
                        if (cmp.proof !== 'fault') {
                            const tsName =
                                typeof exportSig === 'string' && exportSig ? label : (lineNode?.name ?? label);
                            setTypeSource(typeId, r.side, {
                                kind: 'ts',
                                file: r.file,
                                line: lineNode?.location.line ?? r.line,
                                endLine: lineNode?.location.endLine ?? r.endLine,
                                name: tsName,
                            });
                            for (const extra of resolvedAnchors.slice(1)) {
                                if (!TS_JS_RE.test(extra.file) || typeSourcesByTypeId.get(typeId)?.[extra.side]) {
                                    continue;
                                }
                                setTypeSource(typeId, extra.side, {
                                    kind: 'ts',
                                    file: extra.file,
                                    line: extra.line,
                                    endLine: extra.endLine,
                                    name: tsName,
                                });
                            }
                        }
                    }
                }
            } else if (kind === 'rust' || r.file.endsWith('.rs')) {
                const rustSide = getRustSide(r.side);
                if (rustSide.unavailable || rustSide.parseErrorFiles.has(r.file)) {
                    proof = 'not-checked';
                    proofDetail = rustSide.unavailable ?? `Rust parse limit in ${r.file}`;
                    warn(what, proofDetail);
                } else {
                    const decls = rustSide.declsByFile.get(r.file) ?? [];
                    const decl = decls.find(
                        (d) => d.location.line <= r.endLine && (d.location.endLine ?? d.location.line) >= r.line,
                    );
                    const rawSig = typeof decl?.attrs?.signature === 'string' ? decl.attrs.signature : undefined;
                    if (rawSig) {
                        definition = rawSig;
                        const cmp = compareAuthoredVsDerived(
                            what,
                            spec.definition,
                            rawSig,
                            'syntactic-rust',
                            `verified Rust signature in ${r.file}`,
                        );
                        proof = cmp.proof;
                        proofDetail = cmp.proofDetail;
                        if (cmp.diverged) authoredDefinition = spec.definition;
                        if (cmp.proof !== 'fault') {
                            setTypeSource(typeId, r.side, { kind: 'rust' });
                        }
                    } else {
                        proof = 'not-checked';
                        proofDetail = `no Rust signature at ${r.file}:${r.line}`;
                        warn(what, proofDetail);
                    }
                }
            }
        }

        if (proof === 'ir-wgsl' || proof === 'verified-ts' || proof === 'syntactic-rust') {
            pass(what, proofDetail);
        }

        const model: ReportTypeModel = {
            id: typeId,
            label,
            kind,
            proof,
            proofDetail,
            definition,
            ...(authoredDefinition !== undefined ? { authoredDefinition } : {}),
            ...(spec.caption ? { caption: spec.caption } : {}),
            panelId,
        };
        typeModels.push(model);
        typeModelById.set(typeId, model);
    }

    // 2. Verify box inputs/outputs and arrow port wiring per picture
    const boxPorts = new Map<ReportElementSpec, { inputs: PortModel[]; outputs: PortModel[] }>();
    const arrowWiring = new Map<
        ReportElementSpec,
        { proof: ArrowProofLevel; proofDetail: string; typeCheck?: ArrowTypeCheck; messageId?: string }
    >();
    const resolvedSlotBySpec = new Map<ReportPortSpec, WgslSlotInfo>();
    const resolvedSlots = new Map<PortModel, WgslSlotInfo>();
    const typeSources = new Map<PortModel, TypeSource>();
    const laneById = new Map((doc.lanes ?? []).map((l) => [l.id, l]));
    const pictureIds = new Set((doc.pictures ?? []).map((p) => p.id));

    const verifyPortCore = (
        pic: ReportPictureSpec,
        box: ReportElementSpec,
        direction: 'input' | 'output',
        spec: ReportPortSpec,
        boxAnchors: readonly ResolvedAnchor[],
        arrowsForPort: readonly ReportElementSpec[],
        recordSource: (source: TypeSource) => void,
        typeBacked: (type: ReportTypeModel) => void,
    ): PortModel => {
        const portId = normalizePortId(spec);
        const what = `${pic.id}/box ${box.id}.${direction}s[${portId}]`;
        const panelId = `${pic.id}-${box.id}-${direction === 'input' ? 'in' : 'out'}-${portId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

        const resolvedPortAnchors = resolveSpecAnchors(spec, what);
        const sidePortAnchors = resolvedPortAnchors.filter((a) => a.side === pic.side);
        const sideBoxAnchors = boxAnchors.filter((a) => a.side === pic.side);

        const authoredType = spec.type;

        const referencedType = spec.typeRef !== undefined ? typeModelById.get(spec.typeRef) : undefined;
        if (spec.typeRef !== undefined && !referencedType) {
            const msg = `typeRef "${spec.typeRef}" is not declared in report types`;
            fail(what, msg);
            return buildPortModel(spec, portId, direction, panelId, 'fault', msg, authoredType, undefined);
        }

        if (spec.mode !== undefined && !(FRAME_ACCESS_MODES as readonly string[]).includes(spec.mode)) {
            const msg = `mode "${String(spec.mode)}" must be one of ${FRAME_ACCESS_MODES.join(', ')}`;
            fail(what, msg);
            return buildPortModel(spec, portId, direction, panelId, 'fault', msg, authoredType, undefined);
        }

        // Branch 1: Worker message (`port.message`)
        if (spec.message !== undefined) {
            const msg = f.side[pic.side].messages.find((m) => m.alias === spec.message);
            if (!msg) {
                const detail = `message ${spec.message} does not exist at ${pic.side}`;
                fail(what, detail);
                return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
            }
            const boxContext = box.lane ? laneById.get(box.lane)?.context : undefined;
            if (boxContext) {
                if (direction === 'output' && msg.from && msg.from !== boxContext) {
                    const detail = `message ${spec.message} sends from ${msg.from}, not ${boxContext}`;
                    fail(what, detail);
                    return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
                }
                if (direction === 'input' && msg.to && msg.to !== boxContext) {
                    const detail = `message ${spec.message} delivers to ${msg.to}, not ${boxContext}`;
                    fail(what, detail);
                    return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
                }
            }
            const isTransfer = msg.movement === 'transfer-request' || (msg.transfer?.length ?? 0) > 0;
            for (const arr of arrowsForPort) {
                if (arr.kind === 'transfer' && !isTransfer) {
                    const detail = `transfer arrow contradicts message ${spec.message} (${msg.movement}, no transfer list)`;
                    fail(what, detail);
                    return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
                }
                if (arr.kind === 'message' && msg.movement === 'transfer-request') {
                    const detail = `message arrow contradicts transfer-request message ${spec.message}`;
                    fail(what, detail);
                    return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
                }
            }
            const typeOrDef = [spec.type, referencedType?.definition].filter(Boolean).join(' ');
            if (/\bstructured[- ]clone\b/i.test(typeOrDef) && isTransfer) {
                const detail = `authored structured-clone claim contradicts message ${spec.message} transfer (${msg.transfer?.join(', ') ?? msg.movement})`;
                fail(what, detail);
                return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
            }
            if (/\btransfer(?:red|-request)?\b/i.test(typeOrDef) && msg.movement === 'structured-clone-request') {
                const detail = `authored transfer claim contradicts message ${spec.message} (${msg.movement})`;
                fail(what, detail);
                return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
            }
            const derivedType =
                msg.payload !== undefined || msg.transfer?.length
                    ? msg.transfer?.length
                        ? `${msg.payload ?? msg.movement} [transfer: ${msg.transfer.join(', ')}]`
                        : `${msg.payload} (${msg.movement})`
                    : msg.movement;
            const detail = `verified against ${spec.message} (${msg.movement})`;
            pass(what, detail);
            return buildPortModel(
                spec,
                portId,
                direction,
                panelId,
                'verified-message',
                detail,
                authoredType,
                derivedType,
                authoredType ?? derivedType,
            );
        }

        // Determine WGSL / Rust / TS backing
        const slotParsed = parseWgslSlot(spec.slot ?? '');
        const fallbackSlot = parseWgslSlot(`${spec.name} ${spec.type ?? ''}`);
        const slotInfo = {
            group: slotParsed.group ?? fallbackSlot.group,
            binding: slotParsed.binding ?? fallbackSlot.binding,
            stage: slotParsed.stage ?? fallbackSlot.stage,
        };
        const hasWgslSlot =
            slotInfo.group !== undefined || slotInfo.binding !== undefined || slotInfo.stage !== undefined;
        const portWgslAnchors = sidePortAnchors.filter((a) => a.file.endsWith('.wgsl'));
        const boxWgslAnchors = sideBoxAnchors.filter((a) => a.file.endsWith('.wgsl'));
        const portRustAnchors = sidePortAnchors.filter((a) => a.file.endsWith('.rs'));
        const portTsAnchors = sidePortAnchors.filter((a) => TS_JS_RE.test(a.file));
        const boxTsAnchors = sideBoxAnchors.filter((a) => TS_JS_RE.test(a.file));

        // Branch 2: WGSL port
        if (
            portWgslAnchors.length > 0 ||
            hasWgslSlot ||
            (boxWgslAnchors.length > 0 && spec.mode !== undefined) ||
            (sidePortAnchors.length === 0 && referencedType?.kind === 'wgsl' && boxWgslAnchors.length > 0)
        ) {
            const wgslSide = getWgslSide(pic.side);
            const candidateFiles = [
                ...new Set(
                    (portWgslAnchors.length > 0
                        ? portWgslAnchors
                        : boxWgslAnchors.length > 0
                          ? boxWgslAnchors
                          : []
                    ).map((a) => a.file),
                ),
            ];
            const searchFiles: ExtractedWgslFile[] =
                candidateFiles.length > 0
                    ? candidateFiles
                          .map((fp) => wgslSide.files.get(fp))
                          .filter((x): x is ExtractedWgslFile => x !== undefined)
                    : [...wgslSide.files.values()];

            if (searchFiles.length === 0) {
                const detail = wgslSide.unavailable ?? 'WGSL Naga IR unavailable for port check';
                warn(what, detail);
                return buildPortModel(spec, portId, direction, panelId, 'not-checked', detail, authoredType, undefined);
            }

            const dirtyFile = searchFiles.find((wf) => !wf.clean);
            if (dirtyFile) {
                const detail = dirtyFile.limitReason ?? `Naga IR unavailable for ${dirtyFile.filePath}`;
                warn(what, detail);
                return buildPortModel(spec, portId, direction, panelId, 'not-checked', detail, authoredType, undefined);
            }

            const primaryAnchor = portWgslAnchors[0];

            // 2a. Binding slot check
            if (slotInfo.group !== undefined || slotInfo.binding !== undefined) {
                const allBindings = searchFiles.flatMap((wf) => wf.bindings.map((b) => ({ wf, b })));
                const matched = allBindings.find(
                    ({ b }) =>
                        (slotInfo.group === undefined || b.group === slotInfo.group) &&
                        (slotInfo.binding === undefined || b.binding === slotInfo.binding) &&
                        (slotInfo.group !== undefined && slotInfo.binding !== undefined ? true : b.name === spec.name),
                );
                if (!matched) {
                    const byName = allBindings.find(({ b }) => b.name === spec.name);
                    const detail = byName
                        ? `WGSL binding "${spec.name}" is at @group(${byName.b.group}) @binding(${byName.b.binding}), contradicting ${spec.slot ?? spec.name}`
                        : `WGSL slot ${spec.slot ?? spec.name} not found in Naga IR bindings`;
                    fail(what, detail);
                    return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
                }

                const { wf, b } = matched;
                resolvedSlotBySpec.set(spec, { group: b.group, binding: b.binding });
                const nameIsSlotOnly =
                    parseWgslSlot(spec.name).group !== undefined || parseWgslSlot(spec.name).binding !== undefined;
                const anchorOverlapsBinding =
                    primaryAnchor !== undefined &&
                    primaryAnchor.file === wf.filePath &&
                    spanOverlaps(b.start, b.end, primaryAnchor.line, primaryAnchor.endLine);
                const nameBelongsToOtherBinding = allBindings.some(
                    ({ b: other }) => other !== b && other.name === spec.name,
                );
                if (
                    !nameIsSlotOnly &&
                    b.name !== null &&
                    spec.name !== b.name &&
                    spec.name !== b.structName &&
                    (anchorOverlapsBinding || nameBelongsToOtherBinding)
                ) {
                    const detail = `WGSL binding at @group(${b.group}) @binding(${b.binding}) is named "${b.name}", contradicting "${spec.name}"`;
                    fail(what, detail);
                    return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
                }

                if (slotInfo.stage !== undefined) {
                    const hasAnyEntrySpan = wf.entryPoints.some((ep) => ep.start !== undefined);
                    const fileText = hasAnyEntrySpan ? undefined : f.lines(pic.side, wf.filePath)?.join('\n');
                    const isLocalEp = (ep: WgslIrEntryPointFact) => {
                        if (ep.start !== undefined) return true;
                        if (hasAnyEntrySpan) return false;
                        if (fileText === undefined) return true;
                        const esc = ep.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        return new RegExp(`\\bfn\\s+${esc}\\b`).test(fileText);
                    };
                    const stageEps = wf.entryPoints.filter(
                        (ep) => ep.stage === slotInfo.stage && (isLocalEp(ep) || ep.name === spec.name),
                    );
                    if (stageEps.length === 0) {
                        const detail = `WGSL stage @${slotInfo.stage} does not exist in ${wf.filePath}`;
                        fail(what, detail);
                        return buildPortModel(
                            spec,
                            portId,
                            direction,
                            panelId,
                            'fault',
                            detail,
                            authoredType,
                            undefined,
                        );
                    }
                }

                let entryAccess: WgslIrEntryAccessMode | undefined;
                if (slotInfo.stage !== undefined) {
                    const stageEp =
                        wf.entryPoints.find(
                            (ep) =>
                                ep.stage === slotInfo.stage &&
                                ep.start !== undefined &&
                                ep.accesses.some((a) => a.group === b.group && a.binding === b.binding),
                        ) ??
                        wf.entryPoints.find(
                            (ep) =>
                                ep.stage === slotInfo.stage &&
                                ep.accesses.some((a) => a.group === b.group && a.binding === b.binding),
                        );
                    entryAccess = stageEp?.accesses.find((a) => a.group === b.group && a.binding === b.binding)?.access;
                }

                if (spec.mode !== undefined) {
                    const compatibility = nagaModeCompatibility(
                        b.resourceClass,
                        b.storageAccess,
                        entryAccess,
                        spec.mode,
                    );
                    if (compatibility === 'contradiction') {
                        const detail = `port mode "${spec.mode}" contradicts Naga ${b.resourceClass} (${b.storageAccess ?? entryAccess ?? 'read'}) at @group(${b.group}) @binding(${b.binding})`;
                        fail(what, detail);
                        return buildPortModel(
                            spec,
                            portId,
                            direction,
                            panelId,
                            'fault',
                            detail,
                            authoredType,
                            undefined,
                        );
                    }
                    if (compatibility === 'unsupported') {
                        const detail = `port mode "${spec.mode}" is unsupported by Naga ${b.resourceClass} at @group(${b.group}) @binding(${b.binding})`;
                        warn(what, detail);
                        return buildPortModel(
                            spec,
                            portId,
                            direction,
                            panelId,
                            'not-checked',
                            detail,
                            authoredType,
                            undefined,
                        );
                    }
                }

                const derivedType =
                    b.structName && b.wgslType !== b.structName ? `${b.wgslType} (${b.structName})` : b.wgslType;
                const cmp = compareAuthoredVsDerived(
                    what,
                    spec.type,
                    derivedType,
                    'ir-wgsl',
                    `verified WGSL @group(${b.group}) @binding(${b.binding}) via Naga IR`,
                );
                if (cmp.proof === 'ir-wgsl') pass(what, cmp.proofDetail);
                if (cmp.proof !== 'fault') recordSource({ kind: 'wgsl-binding', fact: b });
                return buildPortModel(
                    spec,
                    portId,
                    direction,
                    panelId,
                    cmp.proof,
                    cmp.proofDetail,
                    authoredType,
                    derivedType,
                );
            }

            // 2b. WGSL entry point / stage / function port
            const allEps = searchFiles.flatMap((wf) => wf.entryPoints.map((ep) => ({ wf, ep })));
            const isLocalEpInFile = (wf: ExtractedWgslFile, ep: WgslIrEntryPointFact): boolean => {
                if (ep.start !== undefined) return true;
                if (wf.entryPoints.some((x) => x.start !== undefined)) return false;
                const fileText = f.lines(pic.side, wf.filePath)?.join('\n');
                if (fileText === undefined) return true;
                const esc = ep.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                return new RegExp(`\\bfn\\s+${esc}\\b`).test(fileText);
            };
            const matchedEp =
                allEps.find(({ ep }) => ep.name === spec.name) ??
                (primaryAnchor
                    ? allEps.find(
                          ({ wf, ep }) =>
                              wf.filePath === primaryAnchor.file &&
                              spanOverlaps(ep.start, ep.end, primaryAnchor.line, primaryAnchor.endLine),
                      )
                    : undefined) ??
                (slotInfo.stage !== undefined
                    ? allEps.find(
                          ({ wf, ep }) =>
                              ep.stage === slotInfo.stage &&
                              isLocalEpInFile(wf, ep) &&
                              parseWgslSlot(spec.name).stage === slotInfo.stage,
                      )
                    : undefined);

            if (matchedEp) {
                const { wf, ep } = matchedEp;
                if (slotInfo.stage !== undefined && ep.stage !== slotInfo.stage) {
                    const detail = `WGSL entry point "${ep.name}" has stage @${ep.stage}, contradicting @${slotInfo.stage}`;
                    fail(what, detail);
                    return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
                }
                if (
                    parseWgslSlot(spec.name).stage === undefined &&
                    spec.name !== ep.name &&
                    primaryAnchor !== undefined
                ) {
                    const detail = `WGSL entry point at ${wf.filePath}:${primaryAnchor.line} is "${ep.name}", contradicting "${spec.name}"`;
                    fail(what, detail);
                    return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
                }
                const headerRange = ep.start
                    ? { start: ep.start.line, end: ep.end?.line ?? ep.start.line }
                    : primaryAnchor
                      ? { start: primaryAnchor.line, end: primaryAnchor.endLine }
                      : { start: 1, end: Number.MAX_SAFE_INTEGER };
                const sourceHeader = wgslFunctionSignatureFromSource(
                    f,
                    pic.side,
                    wf.filePath,
                    ep.name,
                    headerRange.start,
                    headerRange.end,
                );
                const derivedType = sourceHeader ?? formatEntryPointDerivedType(ep);
                const cmp = compareAuthoredVsDerived(
                    what,
                    spec.type,
                    derivedType,
                    'ir-wgsl',
                    `verified WGSL @${ep.stage} entry "${ep.name}" via Naga IR`,
                );
                if (cmp.proof === 'ir-wgsl') pass(what, cmp.proofDetail);
                if (cmp.proof !== 'fault') recordSource({ kind: 'wgsl-entry', fact: ep });
                return buildPortModel(
                    spec,
                    portId,
                    direction,
                    panelId,
                    cmp.proof,
                    cmp.proofDetail,
                    authoredType,
                    derivedType,
                );
            }

            if (slotInfo.stage !== undefined) {
                const detail = `WGSL stage @${slotInfo.stage}${parseWgslSlot(spec.name).stage ? '' : ` for "${spec.name}"`} not found in Naga IR entry points`;
                fail(what, detail);
                return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
            }

            if (primaryAnchor) {
                const wf = wgslSide.files.get(primaryAnchor.file);
                const fn = wf?.functions.find(
                    (x) =>
                        x.name === spec.name || spanOverlaps(x.start, x.end, primaryAnchor.line, primaryAnchor.endLine),
                );
                if (fn) {
                    if (
                        fn.name !== spec.name &&
                        spanOverlaps(fn.start, fn.end, primaryAnchor.line, primaryAnchor.endLine)
                    ) {
                        const detail = `WGSL function at ${primaryAnchor.file}:${primaryAnchor.line} is "${fn.name}", contradicting "${spec.name}"`;
                        fail(what, detail);
                        return buildPortModel(
                            spec,
                            portId,
                            direction,
                            panelId,
                            'fault',
                            detail,
                            authoredType,
                            undefined,
                        );
                    }
                    const header = wgslFunctionSignatureFromSource(
                        f,
                        pic.side,
                        primaryAnchor.file,
                        fn.name,
                        fn.start?.line ?? primaryAnchor.line,
                        fn.end?.line ?? primaryAnchor.endLine,
                    );
                    if (header) {
                        const cmp = compareAuthoredVsDerived(
                            what,
                            spec.type,
                            header,
                            'ir-wgsl',
                            `verified WGSL fn "${fn.name}" via Naga IR`,
                        );
                        if (cmp.proof === 'ir-wgsl') pass(what, cmp.proofDetail);
                        return buildPortModel(
                            spec,
                            portId,
                            direction,
                            panelId,
                            cmp.proof,
                            cmp.proofDetail,
                            authoredType,
                            header,
                        );
                    }
                }
                const bindingOverlap = wf?.bindings.find((b) =>
                    spanOverlaps(b.start, b.end, primaryAnchor.line, primaryAnchor.endLine),
                );
                if (bindingOverlap) {
                    resolvedSlotBySpec.set(spec, { group: bindingOverlap.group, binding: bindingOverlap.binding });
                    if (spec.mode !== undefined) {
                        const compatibility = nagaModeCompatibility(
                            bindingOverlap.resourceClass,
                            bindingOverlap.storageAccess,
                            undefined,
                            spec.mode,
                        );
                        if (compatibility === 'contradiction') {
                            const detail = `port mode "${spec.mode}" contradicts Naga ${bindingOverlap.resourceClass} at @group(${bindingOverlap.group}) @binding(${bindingOverlap.binding})`;
                            fail(what, detail);
                            return buildPortModel(
                                spec,
                                portId,
                                direction,
                                panelId,
                                'fault',
                                detail,
                                authoredType,
                                undefined,
                            );
                        }
                        if (compatibility === 'unsupported') {
                            const detail = `port mode "${spec.mode}" is unsupported by Naga ${bindingOverlap.resourceClass} at @group(${bindingOverlap.group}) @binding(${bindingOverlap.binding})`;
                            warn(what, detail);
                            return buildPortModel(
                                spec,
                                portId,
                                direction,
                                panelId,
                                'not-checked',
                                detail,
                                authoredType,
                                undefined,
                            );
                        }
                    }
                    const derivedType = bindingOverlap.wgslType;
                    const cmp = compareAuthoredVsDerived(
                        what,
                        spec.type,
                        derivedType,
                        'ir-wgsl',
                        `verified WGSL binding at @group(${bindingOverlap.group}) @binding(${bindingOverlap.binding}) via Naga IR`,
                    );
                    if (cmp.proof === 'ir-wgsl') pass(what, cmp.proofDetail);
                    if (cmp.proof !== 'fault') recordSource({ kind: 'wgsl-binding', fact: bindingOverlap });
                    return buildPortModel(
                        spec,
                        portId,
                        direction,
                        panelId,
                        cmp.proof,
                        cmp.proofDetail,
                        authoredType,
                        derivedType,
                    );
                }
            }

            const detail = 'no WGSL binding or entry point matched port';
            warn(what, detail);
            return buildPortModel(spec, portId, direction, panelId, 'not-checked', detail, authoredType, undefined);
        }

        // Branch 3: Rust port
        if (portRustAnchors.length > 0) {
            const r = portRustAnchors[0]!;
            const rustSide = getRustSide(pic.side);
            if (rustSide.unavailable || rustSide.parseErrorFiles.has(r.file)) {
                const detail = rustSide.unavailable ?? `Rust parse limit in ${r.file}`;
                warn(what, detail);
                return buildPortModel(spec, portId, direction, panelId, 'not-checked', detail, authoredType, undefined);
            }
            const decls = (rustSide.declsByFile.get(r.file) ?? []).filter(
                (d) =>
                    d.location.line <= r.endLine &&
                    (d.location.endLine ?? d.location.line) >= r.line &&
                    d.subkind === 'function',
            );
            decls.sort(
                (a, b) =>
                    (a.location.endLine ?? a.location.line) -
                    a.location.line -
                    ((b.location.endLine ?? b.location.line) - b.location.line),
            );
            const decl = decls.find((d) => d.name === spec.name || d.qualifiedName === spec.name) ?? decls[0];
            const declNameMatches = decl && (decl.name === spec.name || decl.qualifiedName === spec.name);
            const skipRustFnForTypeRef =
                referencedType !== undefined && (!decl || (Boolean(decl.name) && !declNameMatches));
            if (!skipRustFnForTypeRef) {
                if (!decl) {
                    const detail = `no Rust fn declaration found at ${r.file}:${r.line}`;
                    warn(what, detail);
                    return buildPortModel(
                        spec,
                        portId,
                        direction,
                        panelId,
                        'not-checked',
                        detail,
                        authoredType,
                        undefined,
                    );
                }
                if (decl.name && !declNameMatches) {
                    if (r.line === decl.location.line || Boolean(r.symbol)) {
                        const detail = `Rust fn at ${r.file}:${decl.location.line} is "${decl.name}", contradicting "${spec.name}"`;
                        fail(what, detail);
                        return buildPortModel(
                            spec,
                            portId,
                            direction,
                            panelId,
                            'fault',
                            detail,
                            authoredType,
                            undefined,
                        );
                    }
                    if (direction === 'output') {
                        const detail = `no Rust fn named "${spec.name}" at ${r.file}:${r.line}`;
                        warn(what, detail);
                        return buildPortModel(
                            spec,
                            portId,
                            direction,
                            panelId,
                            'not-checked',
                            detail,
                            authoredType,
                            undefined,
                        );
                    }
                }
                const rawSig = typeof decl.attrs?.signature === 'string' ? decl.attrs.signature : undefined;
                if (!rawSig) {
                    const detail = `Rust signature unavailable for ${decl.name ?? spec.name}`;
                    warn(what, detail);
                    return buildPortModel(
                        spec,
                        portId,
                        direction,
                        panelId,
                        'not-checked',
                        detail,
                        authoredType,
                        undefined,
                    );
                }
                const cmp = compareAuthoredVsDerived(
                    what,
                    spec.type,
                    rawSig,
                    'syntactic-rust',
                    `verified Rust fn "${decl.name ?? spec.name}" signature`,
                );
                if (cmp.proof === 'syntactic-rust') pass(what, cmp.proofDetail);
                if (cmp.proof !== 'fault') recordSource({ kind: 'rust' });
                return buildPortModel(
                    spec,
                    portId,
                    direction,
                    panelId,
                    cmp.proof,
                    cmp.proofDetail,
                    authoredType,
                    rawSig,
                );
            }
        }

        // Branch 4: TypeScript port (explicit TS anchor, OR output port without typeRef on a TS-anchored box)
        const referencedSource =
            spec.typeRef !== undefined ? typeSourcesByTypeId.get(spec.typeRef)?.[pic.side] : undefined;
        const referencedTsSource = referencedSource?.kind === 'ts' ? referencedSource : undefined;
        const tsAnchor =
            portTsAnchors[0] ?? (direction === 'output' && referencedType === undefined ? boxTsAnchors[0] : undefined);
        if (tsAnchor) {
            const file = tsAnchor.file;
            const fileInfo = tsFilesBySide[pic.side].get(file);
            const clean = tsFileIsClean(f, pic.side, file, fileInfo);
            const isExportChecked =
                (direction === 'output' && !portTsAnchors[0] && referencedType === undefined) ||
                Boolean(portTsAnchors[0]?.symbol);
            const symDelta = portTsAnchors[0]?.symbol ? nodesById.get(portTsAnchors[0].symbol) : undefined;
            const symNode = symDelta ? sideNode(symDelta, pic.side) : undefined;

            const fileNodes = nodesBySideFile.get(`${pic.side}\0${file}`) ?? [];
            const lineNode =
                symNode ??
                (portTsAnchors[0]
                    ? (fileNodes.find(
                          (n) =>
                              n.location.line <= portTsAnchors[0]!.endLine &&
                              n.location.endLine >= portTsAnchors[0]!.line &&
                              (n.name === spec.name || n.qualifiedName === spec.name),
                      ) ??
                      fileNodes.find(
                          (n) =>
                              n.location.line === portTsAnchors[0]!.line &&
                              n.location.endLine === portTsAnchors[0]!.endLine,
                      ))
                    : fileNodes.find((n) => n.exported && (n.name === spec.name || n.qualifiedName === spec.name)));

            const hasExport = fileInfo ? Object.hasOwn(fileInfo.exports, spec.name) : false;

            if (symNode && symNode.kind !== 'file') {
                const nameMatchesExportAlias = hasExport && symNode.exported;
                const nameMatchesType = spec.type === symNode.name;
                if (
                    spec.name !== symNode.name &&
                    spec.name !== symNode.qualifiedName &&
                    !nameMatchesExportAlias &&
                    !nameMatchesType
                ) {
                    const detail = `TS symbol at ${symNode.file}:${symNode.location.line} is "${symNode.name}", contradicting "${spec.name}"`;
                    fail(what, detail);
                    return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
                }
            }

            const requiresModuleExport =
                (direction === 'output' && !portTsAnchors[0] && referencedType === undefined) ||
                Boolean(symNode?.exported);
            if (requiresModuleExport && clean && fileInfo) {
                const matchesSymExport = Boolean(symNode?.exported && Object.hasOwn(fileInfo.exports, symNode.name));
                if (!hasExport && !matchesSymExport) {
                    const detail = `export "${spec.name}" does not exist in ${file} at ${pic.side}`;
                    fail(what, detail);
                    return buildPortModel(spec, portId, direction, panelId, 'fault', detail, authoredType, undefined);
                }
            }

            let derivedType: string | undefined;
            let derivedFromExport = false;
            if (hasExport && fileInfo) {
                const expSig = fileInfo.exports[spec.name];
                if (expSig === null) {
                    const detail = `TS export signature unavailable for "${spec.name}" in ${file}`;
                    warn(what, detail);
                    return buildPortModel(
                        spec,
                        portId,
                        direction,
                        panelId,
                        'not-checked',
                        detail,
                        authoredType,
                        undefined,
                    );
                }
                if (typeof expSig === 'string' && expSig.length > 0) {
                    derivedType = expSig;
                    derivedFromExport = true;
                }
            }

            if (derivedType === undefined && lineNode) {
                if (lineNode.signatureEvidence?.some((ev) => ev.status === 'unavailable') && !lineNode.signature) {
                    const detail = `TS signature unavailable for "${lineNode.name}"`;
                    warn(what, detail);
                    return buildPortModel(
                        spec,
                        portId,
                        direction,
                        panelId,
                        'not-checked',
                        detail,
                        authoredType,
                        undefined,
                    );
                }
                if (lineNode.signature) {
                    derivedType = lineNode.signature;
                }
            }

            if (derivedType === undefined) {
                if (!clean && isExportChecked) {
                    const detail = `TS file ${file} was not cleanly collected`;
                    warn(what, detail);
                    return buildPortModel(
                        spec,
                        portId,
                        direction,
                        panelId,
                        'not-checked',
                        detail,
                        authoredType,
                        undefined,
                    );
                }
                if (portTsAnchors[0] && !referencedType && !(requiresModuleExport && hasExport)) {
                    const detail = `anchored TS lines in ${file} have no single declaration signature`;
                    warn(what, detail);
                    return buildPortModel(
                        spec,
                        portId,
                        direction,
                        panelId,
                        'not-checked',
                        detail,
                        authoredType,
                        undefined,
                    );
                }
                if (hasExport && fileInfo?.exports[spec.name] === '') {
                    const detail = `export "${spec.name}" exists in ${file}`;
                    pass(what, detail);
                    recordSource(
                        referencedTsSource ?? {
                            kind: 'ts',
                            file,
                            line: lineNode?.location.line ?? tsAnchor.line,
                            endLine: lineNode?.location.endLine ?? tsAnchor.endLine,
                            name: spec.name,
                        },
                    );
                    return buildPortModel(
                        spec,
                        portId,
                        direction,
                        panelId,
                        'verified-ts',
                        detail,
                        authoredType,
                        undefined,
                    );
                }
            }

            if (derivedType !== undefined) {
                const cmp = compareAuthoredVsDerived(
                    what,
                    spec.type,
                    derivedType,
                    'verified-ts',
                    `verified TS export/declaration "${spec.name}" in ${file}`,
                );
                if (cmp.proof === 'verified-ts') pass(what, cmp.proofDetail);
                if (cmp.proof !== 'fault') {
                    const tsSource: TypeSource | undefined =
                        referencedTsSource ??
                        (derivedFromExport
                            ? {
                                  kind: 'ts',
                                  file,
                                  line: lineNode?.location.line ?? tsAnchor.line,
                                  endLine: lineNode?.location.endLine ?? tsAnchor.endLine,
                                  name: spec.name,
                              }
                            : lineNode
                              ? {
                                    kind: 'ts',
                                    file,
                                    line: lineNode.location.line,
                                    endLine: lineNode.location.endLine,
                                    name: lineNode.name,
                                }
                              : undefined);
                    if (tsSource) recordSource(tsSource);
                }
                return buildPortModel(
                    spec,
                    portId,
                    direction,
                    panelId,
                    cmp.proof,
                    cmp.proofDetail,
                    authoredType,
                    derivedType,
                );
            }
        }

        // Branch 5: Unanchored port (with optional typeRef validation)
        if (referencedType) {
            typeBacked(referencedType);
            if (referencedType.proof === 'fault') {
                return buildPortModel(
                    spec,
                    portId,
                    direction,
                    panelId,
                    'fault',
                    `referenced type "${referencedType.id}" failed verification`,
                    authoredType,
                    referencedType.definition,
                );
            }
            if (spec.type !== undefined) {
                const cmp = compareAuthoredVsDerived(
                    what,
                    spec.type,
                    referencedType.definition,
                    referencedType.proof,
                    `matched declared type "${referencedType.id}"`,
                );
                if (cmp.proof !== 'fault' && referencedSource) recordSource(referencedSource);
                return buildPortModel(
                    spec,
                    portId,
                    direction,
                    panelId,
                    cmp.proof,
                    cmp.proofDetail,
                    authoredType,
                    referencedType.definition,
                );
            }
            if (referencedSource) recordSource(referencedSource);
            return buildPortModel(
                spec,
                portId,
                direction,
                panelId,
                referencedType.proof,
                referencedType.proofDetail,
                authoredType,
                undefined,
                referencedType.label,
            );
        }

        return buildPortModel(
            spec,
            portId,
            direction,
            panelId,
            'authored',
            'authored port (no verification anchor)',
            authoredType,
            undefined,
        );
    };

    const verifyPort = (
        pic: ReportPictureSpec,
        box: ReportElementSpec,
        direction: 'input' | 'output',
        spec: ReportPortSpec,
        boxAnchors: readonly ResolvedAnchor[],
        arrowsForPort: readonly ReportElementSpec[],
    ): PortModel => {
        let source: TypeSource | undefined;
        let onlyType: ReportTypeModel | undefined;
        const model = verifyPortCore(
            pic,
            box,
            direction,
            spec,
            boxAnchors,
            arrowsForPort,
            (s) => {
                source = s;
            },
            (type) => {
                onlyType = type;
            },
        );
        const wiring: NonNullable<PortModel['wiring']> =
            arrowsForPort.length > 0
                ? 'wired'
                : spec.sourceTag?.trim() || spec.toTag?.trim() || spec.message?.trim()
                  ? 'boundary'
                  : 'unwired';
        if (wiring === 'unwired') {
            warn(`${pic.id}/box ${box.id}.${direction}s[${model.id}]`, UNWIRED_PORT_MSG);
        }
        const wgslSide = opts?.engines?.[pic.side] ? getWgslSide(pic.side) : wgslBySide.get(pic.side);
        const resolvedDefinitions = resolveReferencedPortDefinitions({
            spec,
            authoredType: model.authoredType,
            derivedType: model.derivedType,
            referencedType: spec.typeRef !== undefined ? typeModelById.get(spec.typeRef) : undefined,
            side: pic.side,
            boxAnchors: boxAnchors.filter((a) => a.side === pic.side),
            portAnchors: (anchorsMap.get(spec) ?? []).filter((a) => a.side === pic.side),
            wgslFiles: wgslSide?.files,
            f,
            engines: opts?.engines,
            typeModels,
        });
        // Register TypeSource on the final PortModel instance because spreading creates a new object key.
        const finalModel: PortModel = {
            ...model,
            wiring,
            ...(resolvedDefinitions.length > 0 ? { resolvedDefinitions } : {}),
        };
        if (source) typeSources.set(finalModel, source);
        if (
            onlyType &&
            isVerifiedProof(finalModel.proof) &&
            !signaturesName(boxSignatures(pic.side, boxAnchors), direction, onlyType)
        ) {
            unshownPorts.push({ model: finalModel, what: `${pic.id}/box ${box.id}.${direction}s[${model.id}]` });
        }
        return finalModel;
    };

    /** The signatures of the functions the box's anchors point into. */
    const boxSignatures = (side: FlowSide, anchors: readonly ResolvedAnchor[]): string[] =>
        anchors
            .filter((a) => a.side === side)
            .flatMap((a) => {
                const overlaps = (line: number, endLine: number) => line <= a.endLine && endLine >= a.line;
                if (a.file.endsWith('.rs')) {
                    return (getRustSide(side).declsByFile.get(a.file) ?? [])
                        .filter(
                            (d) =>
                                d.subkind === 'function' &&
                                overlaps(d.location.line, d.location.endLine ?? d.location.line),
                        )
                        .map((d) => String(d.attrs?.signature ?? ''));
                }
                const delta = a.symbol ? nodesById.get(a.symbol) : undefined;
                const symbol = delta ? sideNode(delta, side) : undefined;
                const nodes = a.symbol
                    ? symbol
                        ? [symbol]
                        : []
                    : (nodesBySideFile.get(`${side}\0${a.file}`) ?? []).filter((n) =>
                          overlaps(n.location.line, n.location.endLine),
                      );
                return nodes.filter((n) => n.callable).map((n) => n.signature);
            });
    /** Ports whose only evidence is that their type exists. Applied after the wires are judged, which compare types. */
    const unshownPorts: Array<{ model: PortModel; what: string }> = [];

    interface PendingPortPair {
        key: string;
        side: FlowSide;
        what: string;
        arr: ReportElementSpec;
        fromBox: ReportElementSpec;
        toBox: ReportElementSpec;
        outPort: PortModel;
        inPort: PortModel;
        resolvedMessageId?: string;
    }

    const pendingPairs: PendingPortPair[] = [];
    const tsChecksBySide: Record<FlowSide, TsAssignabilityCheck[]> = { base: [], head: [] };

    for (const [picIdx, pic] of (doc.pictures ?? []).entries()) {
        if (pic.side !== 'base' && pic.side !== 'head') continue;
        if (pic.overview !== undefined && !pictureIds.has(pic.overview)) {
            fail(`picture ${pic.id}`, `overview "${pic.overview}" is not a declared picture`);
        }

        const boxes = pic.boxes ?? [];
        const arrows = pic.arrows ?? [];
        const boxById = new Map(boxes.map((b) => [b.id, b]));

        // Map ports to arrows that reference them so message ports can validate arrow.kind
        const arrowsByBoxPort = new Map<string, ReportElementSpec[]>();
        for (const arr of arrows) {
            if (arr.from && arr.fromPort) {
                const key = `${arr.from}\0out\0${arr.fromPort}`;
                const list = arrowsByBoxPort.get(key) ?? [];
                list.push(arr);
                arrowsByBoxPort.set(key, list);
            }
            if (arr.to && arr.toPort) {
                const key = `${arr.to}\0in\0${arr.toPort}`;
                const list = arrowsByBoxPort.get(key) ?? [];
                list.push(arr);
                arrowsByBoxPort.set(key, list);
            }
        }

        for (const box of boxes) {
            if (box.zoom !== undefined && !pictureIds.has(box.zoom)) {
                fail(`${pic.id}/box ${box.id}`, `zoom "${box.zoom}" is not a declared picture`);
            }
            const hasPorts = Boolean(box.inputs?.length || box.outputs?.length);
            if (!hasPorts) continue;

            const boxAnchors = opts?.anchors?.get(box) ?? resolveSpecAnchors(box, `${pic.id}/box ${box.id}`);
            const checkDirection = (specs: readonly ReportPortSpec[] | undefined, direction: 'input' | 'output') => {
                const models: PortModel[] = [];
                const seenIds = new Set<string>();
                for (const spec of specs ?? []) {
                    if (!spec || typeof spec.name !== 'string' || !spec.name.trim()) {
                        fail(`${pic.id}/box ${box.id}`, `${direction} port requires a nonempty name`);
                        continue;
                    }
                    const pid = normalizePortId(spec);
                    if (seenIds.has(pid)) {
                        fail(`${pic.id}/box ${box.id}`, `duplicate ${direction} port id "${pid}"`);
                        continue;
                    }
                    seenIds.add(pid);
                    const connected =
                        arrowsByBoxPort.get(`${box.id}\0${direction === 'input' ? 'in' : 'out'}\0${pid}`) ?? [];
                    const model = verifyPort(pic, box, direction, spec, boxAnchors, connected);
                    const resolvedSlot = resolvedSlotBySpec.get(spec);
                    if (resolvedSlot) resolvedSlots.set(model, resolvedSlot);
                    models.push(model);
                }
                return models;
            };

            boxPorts.set(box, {
                inputs: checkDirection(box.inputs, 'input'),
                outputs: checkDirection(box.outputs, 'output'),
            });
        }

        for (const [arrIdx, arr] of arrows.entries()) {
            if (arr.fromPort === undefined && arr.toPort === undefined) continue;
            const what = `${pic.id}/arrow ${arr.id}`;
            const fromBox = arr.from ? boxById.get(arr.from) : undefined;
            const toBox = arr.to ? boxById.get(arr.to) : undefined;
            if (!fromBox || !toBox) continue;

            const fromOutputs = boxPorts.get(fromBox)?.outputs ?? [];
            const toInputs = boxPorts.get(toBox)?.inputs ?? [];
            const outPort = arr.fromPort !== undefined ? fromOutputs.find((p) => p.id === arr.fromPort) : undefined;
            const inPort = arr.toPort !== undefined ? toInputs.find((p) => p.id === arr.toPort) : undefined;

            if (arr.fromPort !== undefined && !outPort) {
                const detail = `fromPort "${arr.fromPort}" does not exist on box "${fromBox.id}" outputs`;
                fail(what, detail);
                arrowWiring.set(arr, { proof: 'fault', proofDetail: detail });
                continue;
            }
            if (arr.toPort !== undefined && !inPort) {
                const detail = `toPort "${arr.toPort}" does not exist on box "${toBox.id}" inputs`;
                fail(what, detail);
                arrowWiring.set(arr, { proof: 'fault', proofDetail: detail });
                continue;
            }
            const messageIds = [arr.message, outPort?.messageId, inPort?.messageId].filter(
                (message): message is string => message !== undefined,
            );
            if (new Set(messageIds).size > 1) {
                const detail =
                    arr.message !== undefined && outPort?.messageId !== undefined && arr.message !== outPort.messageId
                        ? `arrow message "${arr.message}" contradicts output port message "${outPort.messageId}"`
                        : arr.message !== undefined &&
                            inPort?.messageId !== undefined &&
                            arr.message !== inPort.messageId
                          ? `arrow message "${arr.message}" contradicts input port message "${inPort.messageId}"`
                          : `output port message "${outPort?.messageId}" contradicts input port message "${inPort?.messageId}"`;
                fail(what, detail);
                arrowWiring.set(arr, {
                    proof: 'fault',
                    proofDetail: detail,
                    ...(outPort && inPort
                        ? {
                              typeCheck: {
                                  proof: 'fault',
                                  detail,
                                  ...(outPort.displayType !== undefined ? { outType: outPort.displayType } : {}),
                                  ...(inPort.displayType !== undefined ? { inType: inPort.displayType } : {}),
                              },
                          }
                        : {}),
                });
                continue;
            }
            const resolvedMessageId = messageIds[0];

            // Half-addressed arrows carry no type mapping; only validate the addressed endpoint.
            if (!outPort || !inPort) {
                const portProofs = [outPort?.proof, inPort?.proof].filter((p): p is PortProofLevel => p !== undefined);
                const combinedProof = portProofs.length ? worstProof(portProofs) : 'authored';
                const hasMessageProof = combinedProof === 'verified-message';
                const proof = hasMessageProof ? 'not-checked' : combinedProof;
                const portSummary = [
                    outPort ? `${fromBox.id}.${outPort.id}` : undefined,
                    inPort ? `${toBox.id}.${inPort.id}` : undefined,
                ]
                    .filter(Boolean)
                    .join(' -> ');
                const detail = hasMessageProof
                    ? `message ID resolved but the opposite port is missing (${portSummary})`
                    : `port wiring matched (${portSummary})`;
                if (isVerifiedProof(proof)) {
                    pass(what, detail);
                }
                arrowWiring.set(arr, {
                    proof,
                    proofDetail: detail,
                    ...(resolvedMessageId !== undefined ? { messageId: resolvedMessageId } : {}),
                });
                continue;
            }

            const key = `${picIdx}:${pic.id}\0${arrIdx}:${arr.id}`;
            pendingPairs.push({
                key,
                side: pic.side,
                what,
                arr,
                fromBox,
                toBox,
                outPort,
                inPort,
                ...(resolvedMessageId !== undefined ? { resolvedMessageId } : {}),
            });

            const settledBeforeTs =
                outPort.proof === 'fault' ||
                inPort.proof === 'fault' ||
                (typeof arr.convert === 'string' && arr.convert.trim().length > 0) ||
                (outPort.messageId !== undefined && outPort.messageId === inPort.messageId) ||
                (outPort.typeRef !== undefined && inPort.typeRef !== undefined && outPort.typeRef === inPort.typeRef);
            const outSource = typeSources.get(outPort);
            const inSource = typeSources.get(inPort);
            if (!settledBeforeTs && outSource?.kind === 'ts' && inSource?.kind === 'ts') {
                tsChecksBySide[pic.side].push({
                    key,
                    source: {
                        file: outSource.file,
                        line: outSource.line,
                        endLine: outSource.endLine,
                        name: outSource.name,
                    },
                    target: {
                        file: inSource.file,
                        line: inSource.line,
                        endLine: inSource.endLine,
                        name: inSource.name,
                    },
                });
            }
        }
    }

    const tsOutcomeByKey = new Map<string, TsAssignabilityOutcome>();
    if (opts?.checkTsPairs) {
        for (const side of ['base', 'head'] as const) {
            const sideChecks = tsChecksBySide[side];
            if (sideChecks.length === 0) continue;
            for (const outcome of opts.checkTsPairs(side, sideChecks)) {
                tsOutcomeByKey.set(outcome.key, outcome);
            }
        }
    }

    const evaluatePortPair = (pair: PendingPortPair): ArrowTypeCheck => {
        const { fromBox, toBox, arr, outPort, inPort, resolvedMessageId } = pair;
        const defaultOutType = outPort.displayType;
        const defaultInType = inPort.displayType;
        const withDefaultTypes = (
            proof: PortProofLevel,
            detail: string,
            extra?: { convert?: string },
        ): ArrowTypeCheck => ({
            proof,
            detail,
            ...(defaultOutType !== undefined ? { outType: defaultOutType } : {}),
            ...(defaultInType !== undefined ? { inType: defaultInType } : {}),
            ...(extra?.convert !== undefined ? { convert: extra.convert } : {}),
        });
        const portSummary = `${fromBox.id}.${outPort.id} -> ${toBox.id}.${inPort.id}`;

        if (outPort.proof === 'fault' || inPort.proof === 'fault') {
            const failedEnd =
                outPort.proof === 'fault' && inPort.proof === 'fault'
                    ? `both ${fromBox.id}.${outPort.id} and ${toBox.id}.${inPort.id}`
                    : outPort.proof === 'fault'
                      ? `${fromBox.id}.${outPort.id}`
                      : `${toBox.id}.${inPort.id}`;
            return withDefaultTypes('fault', `endpoint port verification failed (${failedEnd})`);
        }

        const convert = typeof arr.convert === 'string' ? arr.convert.trim() : '';
        if (convert.length > 0) {
            return withDefaultTypes('authored', `authored conversion: ${convert}`, { convert });
        }

        if (outPort.messageId !== undefined && outPort.messageId === inPort.messageId) {
            return withDefaultTypes(
                worstProof([outPort.proof, inPort.proof]),
                `message channel matched (${resolvedMessageId}: ${portSummary})`,
            );
        }

        if (outPort.typeRef !== undefined && inPort.typeRef !== undefined && outPort.typeRef === inPort.typeRef) {
            if (outPort.proof === 'verified-message' || inPort.proof === 'verified-message') {
                return withDefaultTypes(
                    'not-checked',
                    `message proof requires matching IDs on both endpoints (${portSummary})`,
                );
            }
            return withDefaultTypes(
                worstProof([outPort.proof, inPort.proof]),
                `port typeRef matched (${outPort.typeRef}: ${portSummary})`,
            );
        }

        const outSource = typeSources.get(outPort);
        const inSource = typeSources.get(inPort);

        if (outSource?.kind === 'ts' && inSource?.kind === 'ts') {
            if (!opts?.checkTsPairs) {
                return withDefaultTypes('not-checked', 'TypeScript assignability checker unavailable');
            }
            const tsOutcome = tsOutcomeByKey.get(pair.key);
            if (!tsOutcome) {
                return withDefaultTypes('not-checked', 'TypeScript assignability check returned no outcome');
            }
            if (tsOutcome.status === 'not-checked') {
                return withDefaultTypes('not-checked', `TypeScript assignability: ${tsOutcome.detail}`);
            }
            if (tsOutcome.status === 'assignable') {
                return {
                    proof: 'verified-ts',
                    detail: tsOutcome.identical
                        ? `verified (TypeScript): identical type ${tsOutcome.sourceType}`
                        : `verified (TypeScript): ${tsOutcome.sourceType} is assignable to ${tsOutcome.targetType}`,
                    outType: tsOutcome.sourceType,
                    inType: tsOutcome.targetType,
                };
            }
            return {
                proof: 'fault',
                detail: `TypeScript type mismatch: ${tsOutcome.sourceType} is not assignable to ${tsOutcome.targetType}`,
                outType: tsOutcome.sourceType,
                inType: tsOutcome.targetType,
            };
        }

        if (isWgslSource(outSource) && isWgslSource(inSource)) {
            return evaluateWgslPair(outSource, inSource, defaultOutType, defaultInType);
        }

        if (outSource?.kind === 'rust' && inSource?.kind === 'rust') {
            const outRustType =
                outPort.derivedType ??
                (outPort.typeRef !== undefined ? typeModelById.get(outPort.typeRef)?.definition : undefined);
            const inRustType =
                inPort.derivedType ??
                (inPort.typeRef !== undefined ? typeModelById.get(inPort.typeRef)?.definition : undefined);
            if (
                outRustType !== undefined &&
                inRustType !== undefined &&
                typesMatchSemantically(outRustType, inRustType)
            ) {
                return withDefaultTypes('syntactic-rust', `syntactic (Rust): signatures match (${portSummary})`);
            }
            return withDefaultTypes(
                'not-checked',
                outRustType === undefined || inRustType === undefined
                    ? 'Rust signature missing on one or both ports'
                    : 'Rust syntactic signatures differ (not a compiler proof)',
            );
        }

        if (outPort.typeRef !== undefined && inPort.typeRef !== undefined && outPort.typeRef !== inPort.typeRef) {
            return withDefaultTypes(
                'fault',
                `port typeRef mismatch: ${fromBox.id}.${outPort.id} (${outPort.typeRef}) -> ${toBox.id}.${inPort.id} (${inPort.typeRef})`,
            );
        }

        if (
            !outSource &&
            !inSource &&
            outPort.proof === 'authored' &&
            inPort.proof === 'authored' &&
            defaultOutType !== undefined &&
            defaultInType !== undefined
        ) {
            if (typesMatchSemantically(defaultOutType, defaultInType)) {
                return withDefaultTypes('authored', `authored port types match (${portSummary})`);
            }
            return withDefaultTypes(
                'not-checked',
                `authored port types differ (${defaultOutType} -> ${defaultInType})`,
            );
        }

        const outLang = sourceLanguage(outSource, outPort);
        const inLang = sourceLanguage(inSource, inPort);
        const detail =
            outLang && inLang && outLang !== inLang
                ? `cross-language boundary (${outLang} -> ${inLang}); types not checked`
                : defaultOutType === undefined || defaultInType === undefined
                  ? 'port type missing on one or both endpoints'
                  : outLang !== inLang
                    ? `only one endpoint has a verified ${outLang ?? inLang} type source; types not checked`
                    : 'port types not checked';
        return withDefaultTypes('not-checked', detail);
    };

    for (const pair of pendingPairs) {
        const typeCheck = evaluatePortPair(pair);
        if (typeCheck.proof === 'fault') {
            fail(pair.what, typeCheck.detail);
        } else if (isVerifiedProof(typeCheck.proof)) {
            pass(pair.what, typeCheck.detail);
        }
        arrowWiring.set(pair.arr, {
            proof: typeCheck.proof,
            proofDetail: typeCheck.detail,
            typeCheck,
            ...(pair.resolvedMessageId !== undefined ? { messageId: pair.resolvedMessageId } : {}),
        });
    }

    for (const { model, what } of unshownPorts) {
        model.proof = 'not-checked';
        model.proofDetail = unshownPortDetail(model.direction);
        warn(what, model.proofDetail);
    }

    return {
        types: typeModels,
        boxPorts,
        arrowWiring,
        resolvedSlots,
        anchors: anchorsMap,
        findings,
    };
}

function buildPortModel(
    spec: ReportPortSpec,
    id: string,
    direction: 'input' | 'output',
    panelId: string,
    proof: PortProofLevel,
    proofDetail: string,
    authoredType: string | undefined,
    derivedType: string | undefined,
    explicitDisplayType?: string,
): PortModel {
    const displayType = explicitDisplayType ?? derivedType ?? authoredType;
    return {
        id,
        direction,
        name: spec.name,
        ...(displayType !== undefined ? { displayType } : {}),
        ...(authoredType !== undefined ? { authoredType } : {}),
        ...(derivedType !== undefined ? { derivedType } : {}),
        ...(spec.typeRef !== undefined ? { typeRef: spec.typeRef } : {}),
        ...(spec.mode !== undefined ? { mode: spec.mode } : {}),
        ...(spec.slot !== undefined ? { slot: spec.slot } : {}),
        ...(spec.version !== undefined ? { version: spec.version } : {}),
        ...(spec.sourceTag !== undefined ? { sourceTag: spec.sourceTag } : {}),
        ...(spec.toTag !== undefined ? { toTag: spec.toTag } : {}),
        ...(spec.message !== undefined ? { messageId: spec.message } : {}),
        proof,
        proofDetail,
        panelId,
    };
}
