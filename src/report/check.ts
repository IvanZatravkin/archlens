// @feature checked-change-reports

import { isSecretEnvFile } from '../core/env-file';
import { isSourceFile } from 'arch-engine/core';
import { readLimits, type Engine } from 'arch-engine/engine';
import type { ConnectorResult, GatesFacts, TestResultsFacts } from '../connectors/model';
import { resolveLocation, resolveSymbolNode, sideNode } from '../review/anchors';
import { asMeasuredList, type FlowSide } from '../review/model';
import {
    buildBoxScopes,
    buildCallSideIndex,
    checkPictureArrowCall,
    checkPictureArrowRender,
    checkPictureArrowReturn,
    collectOmittedCallLinks,
    type CallSideIndex,
} from './call-check';
import { checkPictureArrowChannel } from './channel-check';
import { canonicalizeArrowEndpoints, isVerifiedProof, normalizePortId, worstProof } from './contract-proof';
import { checkCrates } from './crates';
import {
    withReportEngines,
    type ReportEngines,
    resolveQueryAnchor,
    type ReportCheckOptions,
    type ResolvedQueryEntity,
} from './engine-anchor';
import { presence, splitSymbolRef } from './engine-symbol';
import { checkFrame, type FrameCheckState } from './frame';
import { checkGpuFlow } from './gpu-flow';
import { checkReportContracts } from './port-check';
import { maskNonCode, selectLines } from './anchor-select';
import {
    checkScopedPairs,
    scopedReturnChecker,
    type TsAssignabilityCheck,
    type TsReturnReceiptChecker,
} from './ts-assignability';
import {
    anchoredProcedure,
    changedLines,
    deletionPoints,
    inContext,
    lineLimit,
    type ReportFacts,
    type SideFacts,
} from './facts';
import {
    ARROW_KINDS,
    MARKERS,
    OUTCOME_SOURCES,
    PROOF_DISPLAY,
    REPORT_FORMAT,
    type ArrowFlowCheck,
    type ArrowProofLevel,
    type ArrowProofModel,
    type OutcomeSideState,
    type OutcomeSource,
    type PortModel,
    TIMING_UNITS,
    type ReportAnchorSpec,
    type ReportDocument,
    type ReportElementSpec,
    type ReportFinding,
    type ReportOmittedLink,
    type ReportOutcomesSpec,
    type ReportPictureSpec,
    type ReportPortSpec,
    type ReportTimingsSpec,
    type ReportTypeModel,
    type ResolvedAnchor,
} from './model';

/** Free text is allowed only in caption fields; every other key must be an anchor or structure field. */
const CAPTION = {
    report: ['title', 'lead', 'note'],
    lane: ['label', 'caption'],
    picture: ['title', 'empty', 'laneEmpty'],
    box: ['title', 'sub', 'panel'],
    arrow: ['label', 'panel', 'convert'],
    type: ['label', 'caption'],
    port: ['caption'],
    term: ['term', 'text'],
    timings: ['title', 'caption', 'axisLabel'],
    timingSide: ['label', 'run'],
    timingTrack: ['label'],
    outcomes: ['title', 'caption'],
} as const;
const STRUCT = {
    report: [
        'format',
        'baseRevision',
        'headRevision',
        'revision',
        'fingerprint',
        'types',
        'lanes',
        'pictures',
        'terms',
        'also',
        'timings',
        'outcomes',
        'crates',
        'frame',
    ],
    lane: ['id', 'context', 'anchor'],
    picture: ['id', 'side', 'level', 'overview', 'bundle', 'boxes', 'arrows'],
    box: ['id', 'lane', 'row', 'anchors', 'marker', 'moved', 'inputs', 'outputs', 'zoom'],
    arrow: [
        'id',
        'from',
        'to',
        'fromPort',
        'toPort',
        'group',
        'kind',
        'channel',
        'message',
        'anchors',
        'marker',
        'moved',
        'backward',
    ],
    type: ['kind', 'definition', 'anchor', 'anchors'],
    port: [
        'id',
        'name',
        'type',
        'typeRef',
        'mode',
        'slot',
        'version',
        'sourceTag',
        'toTag',
        'message',
        'anchor',
        'anchors',
    ],
    term: [],
    timings: ['unit', 'ticks', 'base', 'head', 'tracks'],
    timingSide: ['source'],
    timingTrack: ['id', 'lane', 'pid', 'tid', 'thread_name'],
    outcomes: ['sources', 'suites', 'gates'],
} as const;
const FORBIDDEN_TIMING_KEYS = new Set([
    'width',
    'w',
    'start',
    'ts',
    'end',
    'duration',
    'dur',
    'spans',
    'bars',
    'x',
    'y',
    'value',
    'pct',
    'percent',
]);
const FORBIDDEN_OUTCOME_KEYS = new Set([
    'passed',
    'failed',
    'skipped',
    'status',
    'before',
    'after',
    'change',
    'verdict',
    'result',
    'results',
    'pass',
    'fail',
    'rows',
    'score',
    'ok',
]);
type Kind = keyof typeof CAPTION;
const ANCHOR_KEYS = ['at', 'file', 'lines', 'match', 'query', 'quote', 'symbol', 'within'];

export type Message = SideFacts['messages'][number];
// @topic report-claim-checking
export interface ExtractedOutcomeItem {
    id: string;
    label: string;
    state: OutcomeSideState;
    detail?: string;
}
// @topic report-claim-checking
export interface OutcomeEntry<F = unknown> {
    item: ExtractedOutcomeItem;
    res: ConnectorResult<F>;
    suiteKey: string;
    sourceLabel: string;
}
// @topic report-claim-checking
export interface PairedOutcomeEntry<F = unknown> {
    id: string;
    before?: OutcomeEntry<F>;
    after?: OutcomeEntry<F>;
}
const CONTRACT_TYPE_KINDS = new Set(['ts', 'wgsl', 'rust', 'message', 'authored']);
const STRUCTURAL_CONTRACT_MSG_RE =
    /(?:must be a mapping|is not a declared picture|requires a nonempty name|^duplicate (?:input|output) port id )/;

// @topic report-claim-checking
export interface CheckedPictureInfo {
    arrowProofs: Map<ReportElementSpec, ArrowProofModel>;
    omittedLinks: ReportOmittedLink[];
    omittedNotes: string[];
}

// @topic report-claim-checking
/** Checker output the model builder reuses, so resolution happens once. */
export interface CheckState {
    doc: ReportDocument;
    findings: ReportFinding[];
    faultFindings: Set<ReportFinding>;
    lanes: Map<string, ResolvedAnchor | undefined>;
    elements: Map<ReportElementSpec, { anchors: ResolvedAnchor[]; message?: Message }>;
    types: ReportTypeModel[];
    boxPorts: Map<ReportElementSpec, { inputs: PortModel[]; outputs: PortModel[] }>;
    contractAnchors: Map<object, ResolvedAnchor[]>;
    pictures: Map<ReportPictureSpec, CheckedPictureInfo>;
    outcomes: Map<OutcomeSource, PairedOutcomeEntry[]>;
    frame?: FrameCheckState;
    uncovered: string[];
}

// @topic report-claim-checking
export function sourcePathOf<F>(res: ConnectorResult<F>): string | undefined {
    const facts = res.facts as { sourcePath?: string } | null;
    return res.checks.inputs[0]?.path ?? facts?.sourcePath;
}

// @topic report-claim-checking
export function suiteBasename(sourcePath: string | undefined): string {
    if (!sourcePath) return '';
    return sourcePath.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() ?? '';
}

// @topic report-claim-checking
export function explicitSuiteOf<F>(res: ConnectorResult<F>): string | undefined {
    return res.checks.inputs[0]?.suite;
}

// @topic report-claim-checking
/**
 * Explicit suite ids key a kind's sources only when both sides set them; otherwise every source keys by basename.
 * `usesExplicitSuites` and `suiteKeyOf` are shared with resolution so both sides of a pairing agree on the key.
 */
export function usesExplicitSuites<F>(baseResults: ConnectorResult<F>[], headResults: ConnectorResult<F>[]): boolean {
    return (
        baseResults.some((r) => explicitSuiteOf(r) !== undefined) &&
        headResults.some((r) => explicitSuiteOf(r) !== undefined)
    );
}

// @topic report-claim-checking
export function suiteKeyOf<F>(res: ConnectorResult<F>, explicit: boolean): string {
    return explicit ? (explicitSuiteOf(res) ?? '') : suiteBasename(sourcePathOf(res));
}

function extractTestSuiteItems(facts: TestResultsFacts): ExtractedOutcomeItem[] {
    return facts.suites.map((s) => {
        const state: OutcomeSideState =
            s.status === 'passed' ? 'pass' : s.status === 'failed' ? 'fail' : 'not-measured';
        const parts = [`${s.passedTests}/${s.totalTests} passed`];
        if (s.failedTests) parts.push(`${s.failedTests} failed`);
        if (s.skippedTests) parts.push(`${s.skippedTests} skipped`);
        return {
            id: s.file,
            label: s.file,
            state,
            detail: parts.join(', '),
        };
    });
}

function extractGateItems(facts: GatesFacts): ExtractedOutcomeItem[] {
    return facts.gates.map((g) => ({
        id: g.id,
        label: g.label && g.label !== g.id ? `${g.label} (${g.id})` : (g.label ?? g.id),
        state: g.passed ? 'pass' : 'fail',
        ...(g.detail ? { detail: g.detail } : {}),
    }));
}

function suiteKeysOf<F>(results: ConnectorResult<F>[], explicit: boolean): Set<string> {
    const keys = new Set<string>();
    for (const res of results) {
        const key = suiteKeyOf(res, explicit);
        if (key) keys.add(key);
    }
    return keys;
}

function collectOutcomeSide<F>(
    results: ConnectorResult<F>[],
    extract: (facts: F) => ExtractedOutcomeItem[],
    featuredSet: Set<string> | undefined,
    explicit: boolean,
): OutcomeEntry<F>[] {
    const out: OutcomeEntry<F>[] = [];
    for (const res of results) {
        if (!res.facts) continue;
        const src = sourcePathOf(res);
        const suiteKey = suiteKeyOf(res, explicit);
        const sourceLabel = src && src.trim() ? src : '<unspecified source>';
        for (const item of extract(res.facts)) {
            if (featuredSet && !featuredSet.has(item.id)) continue;
            out.push({ item, res, suiteKey, sourceLabel });
        }
    }
    return out;
}

function pairOutcomeSource<F>(
    kind: OutcomeSource,
    baseResults: ConnectorResult<F>[],
    headResults: ConnectorResult<F>[],
    extract: (facts: F) => ExtractedOutcomeItem[],
    featuredIds: readonly string[] | undefined,
    fail: (what: string, message: string) => void,
): PairedOutcomeEntry<F>[] {
    const featuredSet = featuredIds ? new Set(featuredIds) : undefined;
    const explicit = usesExplicitSuites(baseResults, headResults);
    const suiteMismatch = explicitSuiteMismatch(kind, baseResults, headResults);
    if (suiteMismatch) fail('outcomes', suiteMismatch);
    const baseEntries = collectOutcomeSide(baseResults, extract, featuredSet, explicit);
    const headEntries = collectOutcomeSide(headResults, extract, featuredSet, explicit);

    const invalidIds = new Set<string>();
    for (const [sideLabel, list] of [
        ['base', baseEntries],
        ['head', headEntries],
    ] as const) {
        const bySuiteAndId = new Map<string, OutcomeEntry<F>[]>();
        for (const entry of list) {
            const key = `${entry.suiteKey}\0${entry.item.id}`;
            const group = bySuiteAndId.get(key) ?? [];
            group.push(entry);
            bySuiteAndId.set(key, group);
        }
        for (const group of bySuiteAndId.values()) {
            if (group.length < 2) continue;
            const { item, suiteKey } = group[0]!;
            invalidIds.add(item.id);
            const uniqueSources = [...new Set(group.map((e) => e.sourceLabel))];
            if (uniqueSources.length > 1) {
                fail(
                    'outcomes',
                    `ambiguous ${kind} id "${item.id}" at ${sideLabel}: appears in multiple sources sharing suite key "${suiteKey}" (${uniqueSources.join(', ')})`,
                );
            } else {
                fail(
                    'outcomes',
                    `ambiguous ${kind} id "${item.id}" at ${sideLabel}: appears ${group.length} times in ${uniqueSources[0]}`,
                );
            }
        }
    }

    const baseById = new Map<string, OutcomeEntry<F>[]>();
    for (const e of baseEntries) {
        const list = baseById.get(e.item.id) ?? [];
        list.push(e);
        baseById.set(e.item.id, list);
    }
    const headById = new Map<string, OutcomeEntry<F>[]>();
    for (const e of headEntries) {
        const list = headById.get(e.item.id) ?? [];
        list.push(e);
        headById.set(e.item.id, list);
    }

    const baseSuiteKeys = suiteKeysOf(baseResults, explicit);
    const headSuiteKeys = suiteKeysOf(headResults, explicit);
    const hasSingleFileSide = baseResults.length <= 1 || headResults.length <= 1;
    // Explicit suites are declared identities: a differing suite is a different suite, never a rename.
    const canPairUniqueCrossSuite = (b: OutcomeEntry<F>, h: OutcomeEntry<F>): boolean =>
        b.suiteKey === h.suiteKey ||
        (!explicit && hasSingleFileSide && !headSuiteKeys.has(b.suiteKey) && !baseSuiteKeys.has(h.suiteKey));

    const matchedHead = new Set<OutcomeEntry<F>>();
    const headMatchForBase = new Map<OutcomeEntry<F>, OutcomeEntry<F>>();
    const allIds = new Set([...baseById.keys(), ...headById.keys()]);

    for (const id of allIds) {
        if (invalidIds.has(id)) continue;
        const bList = baseById.get(id) ?? [];
        const hList = headById.get(id) ?? [];
        if (bList.length <= 1 && hList.length <= 1) {
            // Pair unique ids across differing suite keys only when at least one side has a single file and neither key exists on the opposite side.
            if (bList[0] && hList[0] && canPairUniqueCrossSuite(bList[0], hList[0])) {
                headMatchForBase.set(bList[0], hList[0]);
                matchedHead.add(hList[0]);
            }
            continue;
        }
        const headBySuite = new Map<string, OutcomeEntry<F>>();
        for (const h of hList) {
            if (h.suiteKey) headBySuite.set(h.suiteKey, h);
        }
        const unmatchedBase: OutcomeEntry<F>[] = [];
        for (const b of bList) {
            const h = b.suiteKey ? headBySuite.get(b.suiteKey) : undefined;
            if (h) {
                headMatchForBase.set(b, h);
                matchedHead.add(h);
            } else {
                unmatchedBase.push(b);
            }
        }
        const unmatchedHead = hList.filter((h) => !matchedHead.has(h));
        // Explicit suites are identities: an unmatched suite on either side is a one-sided row, not an ambiguity.
        if (!explicit && unmatchedBase.length > 0 && unmatchedHead.length > 0) {
            invalidIds.add(id);
            const baseSources = unmatchedBase.map((e) => e.sourceLabel).join(', ');
            const headSources = unmatchedHead.map((e) => e.sourceLabel).join(', ');
            fail(
                'outcomes',
                `ambiguous ${kind} id "${id}": cannot match suite keys across base (${baseSources}) and head (${headSources})`,
            );
        }
    }

    const rawPairs: PairedOutcomeEntry<F>[] = [];
    for (const b of baseEntries) {
        if (invalidIds.has(b.item.id)) continue;
        const h = headMatchForBase.get(b);
        rawPairs.push({ id: b.item.id, before: b, ...(h ? { after: h } : {}) });
    }
    for (const h of headEntries) {
        if (invalidIds.has(h.item.id) || matchedHead.has(h)) continue;
        rawPairs.push({ id: h.item.id, after: h });
    }

    if (featuredIds === undefined) return rawPairs;
    const ordered: PairedOutcomeEntry<F>[] = [];
    for (const id of featuredIds) {
        const matching = rawPairs.filter((p) => p.id === id);
        if (matching.length) ordered.push(...matching);
        else ordered.push({ id });
    }
    return ordered;
}

/** Explicit suite ids on one side only: the sides cannot be keyed the same way, so the check fails and names both. */
function explicitSuiteMismatch<F>(
    kind: OutcomeSource,
    baseResults: ConnectorResult<F>[],
    headResults: ConnectorResult<F>[],
): string | undefined {
    if (!baseResults.length || !headResults.length) return undefined;
    const baseSuited = baseResults.filter((r) => explicitSuiteOf(r) !== undefined);
    const headSuited = headResults.filter((r) => explicitSuiteOf(r) !== undefined);
    if (!baseSuited.length === !headSuited.length) return undefined;
    const [suitedSide, suited, unsuitedSide, unsuited] = baseSuited.length
        ? ['base', baseSuited, 'head', headResults.filter((r) => explicitSuiteOf(r) === undefined)]
        : ['head', headSuited, 'base', baseResults.filter((r) => explicitSuiteOf(r) === undefined)];
    const describe = (results: ConnectorResult<F>[]) =>
        results
            .map((r) => {
                const id = explicitSuiteOf(r);
                return `${sourcePathOf(r)?.trim() || '<unspecified source>'}${id ? ` (suite "${id}")` : ''}`;
            })
            .join(', ');
    return `${kind} inputs set "suite" at ${suitedSide} (${describe(suited)}) but not at ${unsuitedSide} (${describe(unsuited)}); set "suite" on every ${kind} input on both sides, or on neither`;
}

const rangeLabel = (r: ResolvedAnchor) =>
    `${r.file}:${r.line === r.endLine ? r.line : `${r.line}-${r.endLine}`}@${r.side}`;

// @topic report-claim-checking
export function checkReport(rawDoc: ReportDocument, f: ReportFacts, options?: ReportCheckOptions): CheckState {
    const canonical = canonicalizeArrowEndpoints(rawDoc);
    return withReportEngines(canonical.doc, f.data, options, (engines) => checkInScope(canonical, f, options, engines));
}

function checkInScope(
    { doc, problems: endpointProblems }: ReturnType<typeof canonicalizeArrowEndpoints>,
    f: ReportFacts,
    options: ReportCheckOptions | undefined,
    { engineFor, queryFor }: ReportEngines,
): CheckState {
    const findings: ReportFinding[] = [];
    const faultFindings = new Set<ReportFinding>();
    const pass = (what: string, message: string) => findings.push({ level: 'pass', what, message });
    const fail = (what: string, message: string) => findings.push({ level: 'fail', what, message });
    const faultFail = (what: string, message: string) => {
        const finding: ReportFinding = { level: 'fail', what, message };
        findings.push(finding);
        faultFindings.add(finding);
    };
    const warn = (what: string, message: string) => findings.push({ level: 'warn', what, message });
    const markUnknown = (what: string, message: string) => findings.push({ level: 'unknown', what, message });
    const state: CheckState = {
        doc,
        findings,
        faultFindings,
        lanes: new Map(),
        elements: new Map(),
        types: [],
        boxPorts: new Map(),
        contractAnchors: new Map(),
        pictures: new Map(),
        outcomes: new Map(),
        uncovered: [],
    };
    const review = f.data.review;

    const expected = {
        baseRevision: review.base.revision || 'directory',
        headRevision: review.head.revision || 'directory',
        fingerprint: review.fingerprint,
    };
    if (doc.format !== REPORT_FORMAT) fail('report', `format must be ${REPORT_FORMAT}`);
    const single = doc.revision !== undefined;
    if (single) {
        if (doc.baseRevision !== undefined || doc.headRevision !== undefined) {
            fail('report', 'revision replaces baseRevision and headRevision; declare one binding, not both');
            return state;
        }
        if (expected.baseRevision !== expected.headRevision) {
            fail(
                'report',
                `single-revision report needs a review of one revision, but this review compares base ${expected.baseRevision.slice(0, 9)} with head ${expected.headRevision.slice(0, 9)}; run it without --base, or with --base set to the head revision`,
            );
            return state;
        }
    }
    // A single-revision report binds to its revision, and to a fingerprint only when it declares one.
    const declared: Record<string, string | undefined> = single
        ? { revision: doc.revision, ...(doc.fingerprint !== undefined ? { fingerprint: doc.fingerprint } : {}) }
        : { baseRevision: doc.baseRevision, headRevision: doc.headRevision, fingerprint: doc.fingerprint };
    const actual: Record<string, string | undefined> = single
        ? { revision: expected.headRevision, fingerprint: expected.fingerprint }
        : {
              baseRevision: expected.baseRevision,
              headRevision: expected.headRevision,
              fingerprint: expected.fingerprint,
          };
    const mismatch = Object.keys(declared).filter((k) => declared[k] !== actual[k]);
    if (mismatch.length) {
        const declaredMismatches = mismatch.map((k) =>
            k === 'fingerprint' && declared.fingerprint === undefined
                ? 'missing fingerprint (copy it from line 3 of facts output)'
                : `${k} ${declared[k]}`,
        );
        fail(
            'report',
            `bound to ${declaredMismatches.join(', ')} but the review is ${mismatch.map((k) => `${k} ${actual[k]}`).join(', ')}`,
        );
        return state;
    }
    pass(
        'report',
        single
            ? `bound to revision ${expected.headRevision.slice(0, 9)}${declared.fingerprint !== undefined ? ', fingerprint matches' : ''}`
            : `bound to ${expected.baseRevision.slice(0, 9)}..${expected.headRevision.slice(0, 9)}, fingerprint matches`,
    );

    const keys = (kind: Kind, obj: object | undefined, what: string) => {
        for (const k of Object.keys(obj ?? {})) {
            if ((CAPTION[kind] as readonly string[]).includes(k) || (STRUCT[kind] as readonly string[]).includes(k))
                continue;
            if (kind.startsWith('timing') && FORBIDDEN_TIMING_KEYS.has(k)) {
                fail(
                    what,
                    `key "${k}" is forbidden in timings: widths, start times, and durations are never authored; they come from measured spans`,
                );
                continue;
            }
            if (kind === 'outcomes' && FORBIDDEN_OUTCOME_KEYS.has(k)) {
                fail(
                    what,
                    `key "${k}" is forbidden in outcomes: pass/fail values are never authored; they come from measured test-results and gates`,
                );
                continue;
            }
            fail(
                what,
                `key "${k}" is neither an anchor/structure field nor a caption; free text is allowed only in ${CAPTION[kind].join(', ')}`,
            );
        }
    };
    keys('report', doc, 'report');

    const nodes = review.nodes;
    const inventoryCache: Partial<Record<FlowSide, Set<string>>> = {};
    const sideInventory = (side: FlowSide): Set<string> => {
        if (inventoryCache[side] === undefined) {
            const paths = new Set<string>(review[side].inventory);
            for (const artifact of f.data.artifacts ?? []) {
                const entry = side === 'head' ? artifact.after : artifact.before;
                if (entry) paths.add(entry.path);
            }
            inventoryCache[side] = paths;
        }
        return inventoryCache[side]!;
    };
    const queryEntities = new WeakMap<ResolvedAnchor, ResolvedQueryEntity>();
    const resolve = (anc: ReportAnchorSpec | undefined, what: string): ResolvedAnchor | undefined => {
        if (!anc || typeof anc !== 'object') return void fail(what, 'anchor missing');
        const extra = Object.keys(anc).filter((k) => !ANCHOR_KEYS.includes(k));
        if (extra.length) fail(what, `anchor has unknown keys ${extra.join(', ')}`);
        const side = anc.at ?? (single ? 'head' : undefined);
        if (side !== 'base' && side !== 'head') return void fail(what, `anchor.at must be base or head (got ${side})`);
        const m = anc.lines === undefined ? undefined : String(anc.lines).match(/^(\d+)(?:-(\d+))?$/);
        if (anc.lines !== undefined && !m) return void fail(what, `lines "${anc.lines}" is not N or N-M`);
        let range = m ? [Number(m[1]), Number(m[2] ?? m[1])] : undefined;
        let file = anc.file;
        let symbol: string | undefined;
        let queryEntity: ResolvedQueryEntity | undefined;
        if (anc.query !== undefined) {
            if (
                anc.file !== undefined ||
                anc.lines !== undefined ||
                anc.symbol !== undefined ||
                anc.within !== undefined ||
                anc.match !== undefined
            )
                return void fail(
                    what,
                    'query selects file and lines itself: do not combine it with file, lines, symbol, within, or match',
                );
            const engine = engineFor(side);
            if (!engine) {
                return void fail(what, `no engine provider is available at ${side} for query anchor`);
            }
            const res = resolveQueryAnchor(engine, anc.query);
            if (!res.ok) return void fail(what, res.message);
            file = res.file;
            range = [res.line, res.endLine];
            queryEntity = res.entity;
        }
        if (anc.within !== undefined || anc.match !== undefined) {
            if (anc.lines !== undefined || anc.symbol)
                return void fail(
                    what,
                    'within and match select the lines themselves: give file with them, not lines or symbol',
                );
            if (!anc.file) return void fail(what, 'within and match need file');
            const src = f.lines(side, anc.file);
            if (!src) return void fail(what, `${anc.file} does not exist at ${side}`);
            const sel = selectLines(anc.file, src.join('\n'), { within: anc.within, match: anc.match });
            if (!sel.ok) return void fail(what, sel.reason);
            range = [sel.startLine, sel.endLine];
        }
        if (anc.symbol) {
            const r = resolveSymbolNode(nodes, side, anc.symbol, anc.file);
            if (r.ok) {
                const s = sideNode(r.node, side)!;
                if (file && file !== s.file) return void fail(what, `symbol is in ${s.file}, not ${file}`);
                file = s.file;
                symbol = r.node.id;
                const [a, b] = [s.location.line, s.location.endLine];
                if (range && (range[0]! < a || range[1]! > b))
                    return void fail(what, `lines ${anc.lines} are outside ${anc.symbol} (${a}-${b}) at ${side}`);
                range ??= [a, b];
            } else {
                if (r.kind === 'ambiguous') {
                    return void markUnknown(what, `symbol ${anc.symbol} at ${side}: ${r.reason}`);
                }
                const ref = splitSymbolRef(anc.symbol);
                const targetFile = ref?.file ?? anc.file;
                if (!targetFile || isSourceFile(targetFile)) {
                    return void fail(what, `symbol ${anc.symbol} does not exist at ${side}: ${r.reason}`);
                }
                if (file && file !== targetFile) return void fail(what, `symbol is in ${targetFile}, not ${file}`);
                const hasFileOnSide = f.lines(side, targetFile) !== undefined || sideInventory(side).has(targetFile);
                if (!hasFileOnSide) {
                    return void fail(
                        what,
                        `symbol ${anc.symbol} does not exist at ${side}: ${targetFile} does not exist at ${side}`,
                    );
                }
                const qualifiedName = ref ? ref.qualifiedName : anc.symbol;
                const sym = presence(engineFor(side), targetFile, qualifiedName);
                if (sym.state === 'found') {
                    file = sym.entity.location.file;
                    symbol = `${file}#${qualifiedName}`;
                    const a = sym.entity.location.line;
                    const b = sym.entity.location.endLine ?? a;
                    if (range && (range[0]! < a || range[1]! > b))
                        return void fail(what, `lines ${anc.lines} are outside ${anc.symbol} (${a}-${b}) at ${side}`);
                    range ??= [a, b];
                } else if (sym.state === 'unknown') {
                    return void markUnknown(what, `symbol ${anc.symbol} at ${side}: ${sym.reason}`);
                } else {
                    return void fail(what, `symbol ${anc.symbol} does not exist at ${side}`);
                }
            }
        }
        if (!file || !range) return void fail(what, 'anchor needs symbol, or file + lines');
        const src = f.lines(side, file);
        if (!src) return void fail(what, `${file} does not exist at ${side}`);
        const loc = resolveLocation(f.data, side, file, range[0], range[1]);
        if (!loc.ok || range[1]! > src.length)
            return void fail(
                what,
                `${file}:${anc.lines ?? range.join('-')} is not a real range at ${side} (file has ${src.length} lines)`,
            );
        if (
            anc.quote !== undefined &&
            !src
                .slice(range[0]! - 1, range[1])
                .join('\n')
                .includes(anc.quote)
        )
            return void fail(what, `quote "${anc.quote}" is not in ${file}:${range.join('-')} at ${side}`);
        const resolved: ResolvedAnchor = {
            side,
            file,
            line: range[0]!,
            endLine: range[1]!,
            ...(symbol ? { symbol } : {}),
            ...(anc.quote ? { quote: anc.quote } : {}),
        };
        if (queryEntity) queryEntities.set(resolved, queryEntity);
        return resolved;
    };

    const touches = (r: ResolvedAnchor) => {
        const ch = changedLines(f, r.side, r.file);
        if (ch === 'unknown') return { r, any: false, all: false, unknown: true };
        const pts = r.side === 'head' ? deletionPoints(f, r.file) : new Set<number>();
        const lines = Array.from({ length: r.endLine - r.line + 1 }, (_, i) => r.line + i);
        const hit = ch === 'all' ? lines : lines.filter((i) => ch.has(i) || pts.has(i));
        return { r, any: hit.length > 0, all: ch === 'all' || lines.every((i) => ch.has(i)), unknown: false };
    };
    const baseFileOf = (file: string) => f.byHead.get(file)?.previousPath ?? file;
    const reached = (r: ResolvedAnchor, alias: string) =>
        inContext(f, r.side, alias, r.file, anchoredProcedure(f, r.side, r));
    const reachedAtBase = (r: ResolvedAnchor, alias: string) => {
        if (r.side === 'base') return reached(r, alias);
        const file = baseFileOf(r.file);
        if (r.symbol) {
            const qualifiedName = splitSymbolRef(r.symbol)?.qualifiedName ?? r.symbol;
            const baseSymbol = `${file}#${qualifiedName}`;
            const found = resolveSymbolNode(nodes, 'base', baseSymbol);
            if (found.ok) {
                const s = sideNode(found.node, 'base')!;
                return inContext(
                    f,
                    'base',
                    alias,
                    s.file,
                    anchoredProcedure(f, 'base', {
                        file: s.file,
                        line: s.location.line,
                        endLine: s.location.endLine,
                        symbol: found.node.id,
                        ...(r.quote ? { quote: r.quote } : {}),
                    }),
                );
            }
            if (!isSourceFile(file)) {
                const sym = presence(engineFor('base'), file, qualifiedName);
                if (sym.state !== 'found') return false;
                return inContext(
                    f,
                    'base',
                    alias,
                    file,
                    anchoredProcedure(f, 'base', {
                        file,
                        line: sym.entity.location.line,
                        endLine: sym.entity.location.endLine ?? sym.entity.location.line,
                        symbol: baseSymbol,
                        ...(r.quote ? { quote: r.quote } : {}),
                    }),
                );
            }
            return false;
        }
        if (r.quote) {
            const source = f.lines('base', file)?.join('\n');
            if (source === undefined) return false;
            const at = source.indexOf(r.quote);
            if (at < 0) return false;
            if (source.indexOf(r.quote, at + 1) >= 0) return inContext(f, 'base', alias, file);
            return reached(
                {
                    side: 'base',
                    file,
                    line: source.slice(0, at).split('\n').length,
                    endLine: source.slice(0, at + r.quote.length).split('\n').length,
                    quote: r.quote,
                },
                alias,
            );
        }
        if (!f.byHead.has(r.file)) return reached({ ...r, side: 'base' }, alias);
        return inContext(f, 'base', alias, file);
    };
    // added vs modified: did the anchored symbol, or without a symbol the file, exist at base?
    type BaseExistence =
        | { readonly state: 'existed' }
        | { readonly state: 'absent' }
        | { readonly state: 'unknown'; readonly reason: string };
    const symbolStateAtBase = (file: string, qualifiedName: string): BaseExistence => {
        if (f.lines('base', file) === undefined && !sideInventory('base').has(file)) return { state: 'absent' };
        const baseNode = resolveSymbolNode(nodes, 'base', qualifiedName, file);
        if (baseNode.ok) return { state: 'existed' };
        if (baseNode.kind === 'ambiguous') return { state: 'unknown', reason: baseNode.reason };
        const sym = presence(engineFor('base'), file, qualifiedName);
        if (sym.state === 'found') return { state: 'existed' };
        if (sym.state === 'absent') return { state: 'absent' };
        return { state: 'unknown', reason: sym.reason };
    };
    const existedAtBase = (r: ResolvedAnchor): BaseExistence => {
        if (r.side === 'base') return { state: 'existed' };
        if (f.byHead.get(r.file)?.status === 'added') return { state: 'absent' };
        if (r.symbol) {
            const baseFile = baseFileOf(r.file);
            const qualifiedName = splitSymbolRef(r.symbol)?.qualifiedName ?? r.symbol;
            return symbolStateAtBase(baseFile, qualifiedName);
        }
        return { state: 'existed' };
    };
    const hasCleanRustModule = (eng: Engine | undefined, file: string): boolean => {
        if (!eng) return false;
        const hasMod = eng.graph.entities('module').some((m) => m.provider === 'rust' && m.location.file === file);
        if (!hasMod) return false;
        return !readLimits(eng, 'rust').some(
            (l) =>
                (l.kind === 'not-collected' || l.kind === 'parse-error') &&
                (!l.location?.file || l.location.file === file || l.targetFile === file),
        );
    };
    const enclosingHeadDeclarations = (r: ResolvedAnchor): Array<{ id: string; label: string; existed: boolean }> => {
        const baseFile = baseFileOf(r.file);
        const queryEnt = queryEntities.get(r);
        if (queryEnt && (queryEnt.kind === 'declaration' || queryEnt.kind === 'member')) {
            const key = queryEnt.qualifiedName ?? queryEnt.name ?? '';
            if (r.file.endsWith('.rs')) {
                const baseEng = engineFor('base');
                if (!hasCleanRustModule(baseEng, baseFile)) return [];
                const baseEnts = baseEng!.graph.entities(queryEnt.kind).filter((e) => e.location.file === baseFile);
                return [
                    {
                        id: `${r.file}#${queryEnt.subkind}:${key}`,
                        label: key || r.file,
                        existed:
                            key === '' ||
                            baseEnts.some((d) => d.subkind === queryEnt.subkind && (d.qualifiedName ?? d.name) === key),
                    },
                ];
            }
            if (key === '') {
                return [{ id: `${r.file}#${queryEnt.subkind}`, label: r.file, existed: true }];
            }
            const headMatch = nodes.find((n) => {
                const s = sideNode(n, 'head');
                return Boolean(
                    s &&
                    s.kind !== 'file' &&
                    s.file === r.file &&
                    (s.qualifiedName === key || n.id === `${r.file}#${queryEnt.subkind}:${key}`),
                );
            });
            if (headMatch) {
                const baseExisted =
                    resolveSymbolNode(nodes, 'base', baseFile + headMatch.id.slice(headMatch.id.indexOf('#'))).ok ||
                    nodes.some((n) => {
                        const s = sideNode(n, 'base');
                        return Boolean(
                            s &&
                            s.kind !== 'file' &&
                            s.file === baseFile &&
                            (s.qualifiedName === key ||
                                (queryEnt.kind === 'member' &&
                                    (n.id === `${baseFile}#method:${key}` ||
                                        n.id === `${baseFile}#property:${key}` ||
                                        n.id === `${baseFile}#constructor:${key}`))),
                        );
                    });
                return [
                    {
                        id: headMatch.id,
                        label: key,
                        existed: baseExisted,
                    },
                ];
            }
        }
        const tsEnclosing = nodes
            .map((node) => ({ node, s: sideNode(node, 'head') }))
            .filter((entry): entry is { node: (typeof nodes)[number]; s: NonNullable<ReturnType<typeof sideNode>> } =>
                Boolean(
                    entry.s &&
                    entry.s.kind !== 'file' &&
                    entry.s.file === r.file &&
                    entry.s.location.line <= r.line &&
                    entry.s.location.endLine >= r.endLine,
                ),
            );
        if (tsEnclosing.length) {
            const minSpan = Math.min(...tsEnclosing.map(({ s }) => s.location.endLine - s.location.line));
            return tsEnclosing
                .filter(({ s }) => s.location.endLine - s.location.line === minSpan)
                .map(({ node, s }) => ({
                    id: node.id,
                    label: s.name || node.id,
                    existed: resolveSymbolNode(nodes, 'base', baseFile + node.id.slice(node.id.indexOf('#'))).ok,
                }));
        }
        if (r.file.endsWith('.rs') && (options?.rustParser || options?.engines?.head)) {
            const headEng = engineFor('head');
            if (!hasCleanRustModule(headEng, r.file)) return [];
            const rsEnclosing = [
                ...(headEng?.graph.entities('declaration') ?? []),
                ...(headEng?.graph.entities('member') ?? []),
            ].filter(
                (d) =>
                    d.location.file === r.file &&
                    d.location.line <= r.line &&
                    (d.location.endLine ?? d.location.line) >= r.endLine,
            );
            if (rsEnclosing.length) {
                const minSpan = Math.min(
                    ...rsEnclosing.map((d) => (d.location.endLine ?? d.location.line) - d.location.line),
                );
                const baseEng = engineFor('base');
                if (!hasCleanRustModule(baseEng, baseFile)) return [];
                const baseEnts = [
                    ...baseEng!.graph.entities('declaration'),
                    ...baseEng!.graph.entities('member'),
                ].filter((d) => d.location.file === baseFile);
                return rsEnclosing
                    .filter((d) => (d.location.endLine ?? d.location.line) - d.location.line === minSpan)
                    .map((d) => {
                        const key = d.qualifiedName ?? d.name ?? '';
                        return {
                            id: `${r.file}#${d.subkind}:${key}`,
                            label: key || d.id,
                            existed:
                                key === '' ||
                                baseEnts.some(
                                    (bd) =>
                                        bd.kind === d.kind &&
                                        bd.subkind === d.subkind &&
                                        (bd.qualifiedName ?? bd.name) === key,
                                ),
                        };
                    });
            }
        }
        return [];
    };

    // A new enclosing declaration can make a line or query anchor `added` inside an existing file.
    const existedAtBaseForAdded = (r: ResolvedAnchor): BaseExistence => {
        const fileState = existedAtBase(r);
        if (fileState.state !== 'existed' || r.symbol) return fileState;
        const queryEnt = queryEntities.get(r);
        const queryName = queryEnt?.qualifiedName ?? queryEnt?.name;
        if (queryEnt && (queryEnt.kind === 'declaration' || queryEnt.kind === 'member') && queryName) {
            return symbolStateAtBase(baseFileOf(r.file), queryName);
        }
        const decls = enclosingHeadDeclarations(r);
        if (decls.length) return decls.some((d) => d.existed) ? { state: 'existed' } : { state: 'absent' };
        return fileState;
    };
    const whatExisted = (r: ResolvedAnchor) => {
        if (r.symbol) return r.symbol;
        const decls = enclosingHeadDeclarations(r);
        return decls[0]?.label ?? r.file;
    };
    const classifyBaseStates = (entries: readonly { r: ResolvedAnchor }[], forAdded = false) => {
        const absent: ResolvedAnchor[] = [];
        const existed: ResolvedAnchor[] = [];
        const unknownReasons: string[] = [];
        for (const { r } of entries) {
            const res = forAdded ? existedAtBaseForAdded(r) : existedAtBase(r);
            if (res.state === 'absent') absent.push(r);
            else if (res.state === 'existed') existed.push(r);
            else unknownReasons.push(`${whatExisted(r)}: ${res.reason}`);
        }
        return { absent, existed, unknownReasons };
    };

    // a file:line quoted in free text must exist
    const captionRefs = (text: unknown, side: FlowSide, what: string) => {
        for (const m of String(text).matchAll(/([\w./-]+\.[a-z]{1,5}):(\d+)(?:-(\d+))?/g)) {
            const src = f.lines(side, m[1]!) ?? f.lines(side === 'head' ? 'base' : 'head', m[1]!);
            if (!src) fail(what, `caption names ${m[1]}, which exists at neither revision`);
            else if (Number(m[3] ?? m[2]) > src.length) fail(what, `caption quotes ${m[0]}, past the end of the file`);
        }
    };
    const captionsOf = (kind: Kind, o: object, side: FlowSide, what: string) => {
        for (const k of CAPTION[kind]) {
            const v = (o as Record<string, unknown>)[k];
            if (v === undefined) continue;
            const texts = v && typeof v === 'object' && !Array.isArray(v) ? Object.values(v) : [v].flat();
            texts.forEach((t) => captionRefs(t, side, what));
        }
    };
    const lanes = new Map((doc.lanes ?? []).map((l) => [l.id, l]));
    for (const l of doc.lanes ?? []) {
        const what = `lane ${l.id}`;
        keys('lane', l, what);
        if (l.context && !f.side.base.aliases.has(l.context) && !f.side.head.aliases.has(l.context))
            fail(what, `context "${l.context}" is not an execution context of the review`);
        const r = l.anchor ? resolve(l.anchor, what) : undefined;
        captionsOf('lane', l, r?.side ?? 'head', what);
        state.lanes.set(l.id, r);
        if (!l.anchor) fail(what, 'unanchored: a lane needs an anchor at the code that creates it');
        else if (r)
            pass(
                what,
                `anchored at ${rangeLabel(r)}${l.context ? `, context ${l.context}` : ', no execution context (authored lane)'}`,
            );
    }

    captionsOf('report', doc, 'head', 'report');
    for (const t of doc.terms ?? []) {
        const tw = `term ${t.term}`;
        keys('term', t, tw);
        captionsOf('term', t, 'head', tw);
    }

    const covered = new Set<string>();
    const picById = new Map((doc.pictures ?? []).map((p) => [p.id, p]));
    const anchorsMap = new Map<object, ResolvedAnchor[]>();

    if (doc.types !== undefined) {
        if (!isPlainObject(doc.types)) {
            fail('types', 'types must be a mapping');
        } else {
            for (const [typeId, rawSpec] of Object.entries(doc.types)) {
                if (!isPlainObject(rawSpec)) continue;
                const tw = `type ${typeId}`;
                keys('type', rawSpec, tw);
                captionsOf('type', rawSpec, 'head', tw);
                if (rawSpec.kind !== undefined && !CONTRACT_TYPE_KINDS.has(String(rawSpec.kind))) {
                    fail(
                        tw,
                        `kind must be one of ${[...CONTRACT_TYPE_KINDS].join(', ')} (got ${String(rawSpec.kind)})`,
                    );
                }
                if (rawSpec.anchors !== undefined && !Array.isArray(rawSpec.anchors)) {
                    fail(tw, 'anchors must be an array');
                }
            }
        }
    }

    for (const problem of endpointProblems) fail(problem.what, problem.message);
    for (const pic of doc.pictures ?? []) checkPicture(pic);

    const indexCache: Partial<Record<FlowSide, CallSideIndex | null>> = {};
    const callIndexFor = (side: FlowSide): CallSideIndex | undefined => {
        if (indexCache[side] === undefined) {
            const eng = engineFor(side);
            indexCache[side] = eng ? buildCallSideIndex(eng, side) : null;
        }
        return indexCache[side] ?? undefined;
    };

    const contractEngines: Partial<Record<FlowSide, Engine>> = {};
    for (const pic of doc.pictures ?? []) {
        if (pic.side === 'base' || pic.side === 'head') {
            const eng = engineFor(pic.side);
            if (eng) contractEngines[pic.side] = eng;
        }
    }
    if (isPlainObject(doc.types)) {
        for (const rawSpec of Object.values(doc.types)) {
            if (!isPlainObject(rawSpec)) continue;
            const rawAnchors = [
                ...(rawSpec.anchor ? [rawSpec.anchor] : []),
                ...(Array.isArray(rawSpec.anchors) ? rawSpec.anchors : []),
            ];
            for (const anc of rawAnchors) {
                if (!isPlainObject(anc)) continue;
                const side = anc.at ?? (single ? 'head' : undefined);
                if ((side === 'base' || side === 'head') && contractEngines[side] === undefined) {
                    const eng = engineFor(side);
                    if (eng) contractEngines[side] = eng;
                }
            }
        }
    }

    const checkTsPairs = (side: FlowSide, checks: readonly TsAssignabilityCheck[]) =>
        checkScopedPairs(queryFor(side), checks);
    const tsReturnCheckers: Partial<Record<FlowSide, TsReturnReceiptChecker>> = {};
    const tsReturnCheckerFor = (side: FlowSide): TsReturnReceiptChecker => {
        if (!tsReturnCheckers[side]) {
            tsReturnCheckers[side] = scopedReturnChecker(queryFor(side));
        }
        return tsReturnCheckers[side]!;
    };

    const contractFail = (what: string, message: string) => {
        if (STRUCTURAL_CONTRACT_MSG_RE.test(message)) fail(what, message);
        else faultFail(what, message);
    };
    const contractOut = checkReportContracts(doc, f, {
        engines: contractEngines,
        anchors: anchorsMap,
        resolveAnchor: resolve,
        checkTsPairs,
        fail: contractFail,
        warn,
        pass,
    });
    state.types = contractOut.types;
    state.boxPorts = contractOut.boxPorts;
    state.contractAnchors = contractOut.anchors;
    for (const rs of contractOut.anchors.values()) {
        for (const r of rs) {
            covered.add(r.side === 'head' ? r.file : (f.byBase.get(r.file)?.file ?? r.file));
        }
    }

    // Check frame before pictures so GPU wire flow can read resolved step anchors without re-resolving them.
    if (doc.frame !== undefined) {
        state.frame = checkFrame(doc.frame, f, resolve, covered, fail, pass, captionRefs, {
            getEngine: engineFor,
            fault: faultFail,
        });
    }

    for (const pic of doc.pictures ?? []) {
        if (pic.side !== 'base' && pic.side !== 'head') continue;
        checkPictureCallAndOmitted(pic);
    }

    if (doc.timings !== undefined) checkTimings(doc.timings);
    if (doc.outcomes !== undefined) checkOutcomes(doc.outcomes);
    if (doc.crates !== undefined) checkCrates(doc.crates, f.data, fail, pass, warn, captionRefs);

    function isPlainObject(v: unknown): v is Record<string, unknown> {
        return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
    }

    function isTrackId(v: unknown): v is number | string {
        return (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim().length > 0);
    }

    function checkTimings(t: ReportTimingsSpec) {
        if (!isPlainObject(t)) return void fail('timings', 'timings must be a mapping');
        keys('timings', t, 'timings');
        captionsOf('timings', t, 'head', 'timings');
        if (t.unit !== undefined && !(TIMING_UNITS as readonly string[]).includes(t.unit)) {
            fail('timings', `unit must be one of ${TIMING_UNITS.join(', ')}`);
        }
        if (t.ticks !== undefined) {
            if (!Array.isArray(t.ticks) || t.ticks.length < 2) {
                fail('timings', 'ticks must be an array of at least 2 numbers starting at 0');
            } else if (!t.ticks.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
                fail('timings', 'ticks must contain finite non-negative numbers');
            } else if (t.ticks[0] !== 0) {
                fail('timings', 'ticks must start at 0');
            } else if (t.ticks.some((v, i) => i > 0 && v <= t.ticks![i - 1]!)) {
                fail('timings', 'ticks must be strictly increasing');
            }
        }
        for (const side of ['base', 'head'] as const) {
            const sideSpec = t[side];
            if (sideSpec === undefined) continue;
            const what = `timings.${side}`;
            if (!isPlainObject(sideSpec)) {
                fail(what, `${what} must be a mapping`);
                continue;
            }
            keys('timingSide', sideSpec, what);
            captionsOf('timingSide', sideSpec, side, what);
            if (sideSpec.source !== undefined) {
                if (typeof sideSpec.source !== 'string' || !sideSpec.source.trim()) {
                    fail(what, 'source must be a nonempty string');
                } else {
                    const res = f.data.spans?.[side];
                    const actual = res?.checks.inputs[0]?.path ?? res?.facts?.sourcePath;
                    if (actual && actual !== sideSpec.source) {
                        fail(what, `source "${sideSpec.source}" does not match bundle spans path "${actual}"`);
                    }
                }
            }
        }
        if (!Array.isArray(t.tracks) || !t.tracks.length) {
            return void fail('timings', 'tracks must be a nonempty list');
        }
        const trackIds = new Set<string>();
        let trackOk = true;
        for (const [i, tr] of t.tracks.entries()) {
            const labelId = isPlainObject(tr) && typeof tr.id === 'string' && tr.id.trim() ? tr.id : String(i);
            const what = `timings.tracks[${labelId}]`;
            if (!isPlainObject(tr)) {
                fail(what, 'track must be a mapping');
                trackOk = false;
                continue;
            }
            keys('timingTrack', tr, what);
            captionsOf('timingTrack', tr, 'head', what);
            if (typeof tr.id !== 'string' || !tr.id.trim()) {
                fail(what, 'track id must be a nonempty string');
                trackOk = false;
            } else if (trackIds.has(tr.id)) {
                fail(what, `duplicate track id "${tr.id}"`);
                trackOk = false;
            } else {
                trackIds.add(tr.id);
            }
            if (tr.lane !== undefined && (typeof tr.lane !== 'string' || !lanes.has(tr.lane))) {
                fail(what, `lane "${String(tr.lane)}" is not declared`);
                trackOk = false;
            }
            const hasThreadName = tr.thread_name !== undefined;
            const hasPid = tr.pid !== undefined;
            const hasTid = tr.tid !== undefined;
            if (hasThreadName && (typeof tr.thread_name !== 'string' || !tr.thread_name.trim())) {
                fail(what, 'thread_name must be a nonempty string');
                trackOk = false;
            }
            if (hasPid && !isTrackId(tr.pid)) {
                fail(what, 'pid must be a finite number or nonempty string');
                trackOk = false;
            }
            if (hasTid && !isTrackId(tr.tid)) {
                fail(what, 'tid must be a finite number or nonempty string');
                trackOk = false;
            }
            if (hasTid && !hasPid && !hasThreadName) {
                fail(what, 'tid requires pid or thread_name');
                trackOk = false;
            }
            if (!hasThreadName && !hasPid) {
                fail(what, 'track needs thread_name or pid/tid mapping');
                trackOk = false;
            }
        }
        if (trackOk && !findings.some((x) => x.level === 'fail' && x.what.startsWith('timings'))) {
            pass('timings', `${t.tracks.length} timing track${t.tracks.length === 1 ? '' : 's'} declared`);
        }
    }

    function checkOutcomes(o: ReportOutcomesSpec) {
        if (!isPlainObject(o)) return void fail('outcomes', 'outcomes must be a mapping');
        keys('outcomes', o, 'outcomes');
        captionsOf('outcomes', o, 'head', 'outcomes');
        if (!Array.isArray(o.sources) || !o.sources.length) {
            return void fail('outcomes', `sources must be a nonempty list of ${OUTCOME_SOURCES.join(' and/or ')}`);
        }
        const selected = new Set<OutcomeSource>();
        for (const src of o.sources) {
            if (typeof src !== 'string' || !(OUTCOME_SOURCES as readonly string[]).includes(src)) {
                fail('outcomes', `sources entries must be one of ${OUTCOME_SOURCES.join(', ')} (got ${String(src)})`);
                continue;
            }
            if (selected.has(src as OutcomeSource)) {
                fail('outcomes', `duplicate source "${src}" in outcomes.sources`);
                continue;
            }
            selected.add(src as OutcomeSource);
        }

        const checkFeaturedIds = (
            field: 'suites' | 'gates',
            requiredSource: OutcomeSource,
            rawIds: string[] | undefined,
            knownIds: Set<string>,
            hasAnyFacts: boolean,
        ) => {
            if (rawIds === undefined) return;
            if (!selected.has(requiredSource)) {
                fail('outcomes', `${field} requires "${requiredSource}" in outcomes.sources`);
                return;
            }
            if (!Array.isArray(rawIds)) {
                fail('outcomes', `${field} must be an array of nonempty strings`);
                return;
            }
            const seenIds = new Set<string>();
            for (const id of rawIds) {
                if (typeof id !== 'string' || !id.trim()) {
                    fail('outcomes', `${field} entries must be nonempty strings`);
                    continue;
                }
                if (seenIds.has(id)) {
                    fail('outcomes', `duplicate id "${id}" in outcomes.${field}`);
                    continue;
                }
                seenIds.add(id);
                if (hasAnyFacts && !knownIds.has(id)) {
                    fail(
                        'outcomes',
                        `${field === 'suites' ? 'suite' : 'gate'} "${id}" not found in base or head ${requiredSource}`,
                    );
                }
            }
        };

        const baseTestResults = asMeasuredList(f.data.testResults?.base);
        const headTestResults = asMeasuredList(f.data.testResults?.head);
        const testResultsList = [...baseTestResults, ...headTestResults];
        const hasTestFacts = testResultsList.some((r) => r.facts !== null);
        const knownSuites = new Set(testResultsList.flatMap((r) => r.facts?.suites.map((s) => s.file) ?? []));
        checkFeaturedIds('suites', 'test-results', o.suites, knownSuites, hasTestFacts);

        const baseGates = asMeasuredList(f.data.gates?.base);
        const headGates = asMeasuredList(f.data.gates?.head);
        const gatesList = [...baseGates, ...headGates];
        const hasGateFacts = gatesList.some((r) => r.facts !== null);
        const knownGates = new Set(gatesList.flatMap((r) => r.facts?.gates.map((g) => g.id) ?? []));
        checkFeaturedIds('gates', 'gates', o.gates, knownGates, hasGateFacts);

        const validFeatured = (raw: string[] | undefined) =>
            Array.isArray(raw)
                ? raw.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
                : undefined;
        if (selected.has('test-results')) {
            state.outcomes.set(
                'test-results',
                pairOutcomeSource(
                    'test-results',
                    baseTestResults,
                    headTestResults,
                    extractTestSuiteItems,
                    validFeatured(o.suites),
                    fail,
                ),
            );
        }
        if (selected.has('gates')) {
            state.outcomes.set(
                'gates',
                pairOutcomeSource('gates', baseGates, headGates, extractGateItems, validFeatured(o.gates), fail),
            );
        }

        if (!findings.some((x) => x.level === 'fail' && x.what === 'outcomes')) {
            pass('outcomes', `outcomes bound to ${[...selected].join(' + ')}`);
        }
    }

    function checkMessageForArrow(
        msgId: string,
        arrowKind: ReportElementSpec['kind'],
        fromCtx: string | undefined,
        toCtx: string | undefined,
        side: FlowSide,
    ): { msg?: Message; errors: string[] } {
        const msg = f.side[side].messages.find((m) => m.alias === msgId);
        if (!msg) return { errors: [`message ${msgId} does not exist at ${side}`] };
        const errors: string[] = [];
        if (arrowKind !== 'message' && arrowKind !== 'transfer')
            errors.push(`${arrowKind} arrow cannot name message ${msgId}`);
        else if (msg.movement.includes('transfer') !== (arrowKind === 'transfer'))
            errors.push(`arrow kind ${arrowKind} but the review's movement is ${msg.movement}`);
        if (msg.from !== fromCtx || msg.to !== toCtx)
            errors.push(`message ${msgId} goes ${msg.from} -> ${msg.to}, arrow goes ${fromCtx} -> ${toCtx}`);
        return { msg, errors };
    }

    function checkPicture(pic: ReportPictureSpec) {
        const pw = `picture ${pic.id}`;
        keys('picture', pic, pw);
        captionsOf('picture', pic, pic.side, pw);
        if (pic.side !== 'base' && pic.side !== 'head') return void fail(pw, 'side must be base or head');
        if (pic.level !== undefined && pic.level !== 'overview' && pic.level !== 'detail') {
            fail(pw, `level must be overview or detail (got ${String(pic.level)})`);
        }
        if (pic.bundle !== undefined && typeof pic.bundle !== 'boolean' && pic.bundle !== 'auto') {
            fail(pw, 'bundle must be boolean or "auto"');
        }
        if (pic.overview !== undefined) {
            if (typeof pic.overview !== 'string' || !pic.overview.trim()) {
                fail(pw, 'overview must be a picture id');
            } else {
                const target = picById.get(pic.overview);
                if (target && target.level !== 'overview') {
                    fail(pw, `overview "${pic.overview}" must reference a picture with level "overview"`);
                }
            }
        }
        if (pic.empty !== undefined && typeof pic.empty !== 'string')
            fail(pw, 'empty must be one caption; use laneEmpty: { <lane id>: caption } for a single lane');
        if (pic.laneEmpty != null && (typeof pic.laneEmpty !== 'object' || Array.isArray(pic.laneEmpty)))
            fail(pw, 'laneEmpty must map lane ids to captions');
        else
            for (const [id, t] of Object.entries(pic.laneEmpty ?? {})) {
                if (!lanes.has(id)) fail(pw, `laneEmpty names lane "${id}", which is not declared`);
                if (typeof t !== 'string') fail(pw, `laneEmpty.${id} must be one caption`);
            }
        const boxes = new Map((pic.boxes ?? []).map((b) => [b.id, b]));
        const elems = [
            ...(pic.boxes ?? []).map((b) => ['box', b] as const),
            ...(pic.arrows ?? []).map((a) => ['arrow', a] as const),
        ];
        const seen = new Set<string>();
        for (const [kind, el] of elems) {
            const what = `${pic.id}/${kind} ${el.id}`;
            if (seen.has(el.id)) fail(what, `duplicate id ${el.id} in picture ${pic.id}`);
            seen.add(el.id);
            keys(kind, el, what);
            captionsOf(kind, el, pic.side, what);
            const anchors = [...(el.anchors ?? [])];
            let msg: Message | undefined;
            if (kind === 'arrow') {
                const A = boxes.get(el.from!),
                    B = boxes.get(el.to!);
                if (!A || !B) {
                    fail(what, `from/to must name boxes of picture ${pic.id}`);
                    continue;
                }
                if (!(ARROW_KINDS as readonly string[]).includes(el.kind!))
                    fail(what, `kind must be one of ${ARROW_KINDS.join(', ')}`);
                if (el.kind === 'channel' && !el.channel) fail(what, 'channel arrow requires channel id');
                if (el.channel !== undefined && el.kind !== 'channel') {
                    fail(what, 'only channel arrows may name a channel id');
                }
                if (el.channel !== undefined && el.message !== undefined) {
                    fail(what, 'channel arrows cannot also name a message id');
                }
                if (el.channel !== undefined && !options?.channels?.some((channel) => channel.id === el.channel)) {
                    fail(what, `channel ${el.channel} is not declared in --config`);
                }
                if (el.fromPort !== undefined && typeof el.fromPort !== 'string') {
                    fail(what, 'fromPort must be a port id string');
                }
                if (el.toPort !== undefined && typeof el.toPort !== 'string') {
                    fail(what, 'toPort must be a port id string');
                }
                if (el.group !== undefined && typeof el.group !== 'string') {
                    fail(what, 'group must be a string');
                }
                if (el.backward !== undefined && typeof el.backward !== 'boolean') {
                    fail(what, 'backward must be a boolean');
                } else if (el.kind === 'return' && el.backward === true) {
                    fail(what, 'return arrows draw as wires and cannot set backward: true');
                }
                if (el.convert !== undefined && typeof el.convert !== 'string') {
                    fail(what, 'convert must be a string');
                }
                const ca = lanes.get(A.lane!)?.context,
                    cb = lanes.get(B.lane!)?.context;
                if (el.message) {
                    const checked = checkMessageForArrow(el.message, el.kind, ca, cb, pic.side);
                    msg = checked.msg;
                    for (const err of checked.errors) fail(what, err);
                    if (msg) {
                        for (const end of [msg.send, msg.receive])
                            if (end) anchors.push({ at: pic.side, file: end.file, lines: String(end.line) });
                    }
                } else if (el.kind === 'message' || el.kind === 'transfer') {
                    const outPortHasMsg =
                        el.fromPort !== undefined &&
                        (A.outputs ?? []).some((p) => normalizePortId(p) === el.fromPort && p.message !== undefined);
                    const inPortHasMsg =
                        el.toPort !== undefined &&
                        (B.inputs ?? []).some((p) => normalizePortId(p) === el.toPort && p.message !== undefined);
                    if (!outPortHasMsg && !inPortHasMsg) {
                        warn(what, 'names no message; the review did not confirm this channel');
                    }
                }
            } else {
                if (!lanes.has(el.lane!)) {
                    fail(what, `lane "${el.lane}" is not declared`);
                    continue;
                }
                if (el.row !== undefined && !(Number.isInteger(el.row) && el.row >= 0)) {
                    fail(what, 'row must be a non-negative integer');
                    continue;
                }
                if (el.zoom !== undefined) {
                    if (typeof el.zoom !== 'string' || !el.zoom.trim()) {
                        fail(what, 'zoom must be a picture id');
                    } else {
                        const target = picById.get(el.zoom);
                        if (target && target.level !== 'detail') {
                            fail(what, `zoom "${el.zoom}" must reference a picture with level "detail"`);
                        }
                    }
                }
                for (const dir of ['inputs', 'outputs'] as const) {
                    const portList = el[dir];
                    if (portList === undefined) continue;
                    if (!Array.isArray(portList)) {
                        fail(what, `${dir} must be an array`);
                        continue;
                    }
                    for (const [idx, port] of portList.entries()) {
                        if (!isPlainObject(port)) {
                            fail(`${what}.${dir}[${idx}]`, 'port must be a mapping');
                            continue;
                        }
                        const portLabel =
                            typeof (port as unknown as ReportPortSpec).name === 'string' &&
                            (port as unknown as ReportPortSpec).name.trim()
                                ? normalizePortId(port as unknown as ReportPortSpec)
                                : String(idx);
                        const pwhat = `${what}.${dir}[${portLabel}]`;
                        keys('port', port, pwhat);
                        captionsOf('port', port, pic.side, pwhat);
                        if (port.anchors !== undefined && !Array.isArray(port.anchors)) {
                            fail(pwhat, 'anchors must be an array');
                        }
                    }
                }
            }
            const portWired = kind === 'arrow' && (el.fromPort !== undefined || el.toPort !== undefined);
            if (!anchors.length && !portWired) {
                fail(what, 'unanchored: needs anchors (or, for arrows, a message)');
                continue;
            }
            const rs = anchors.map((x, i) => resolve(x, `${what} anchor ${i + 1}`));
            const validResolved = rs.filter((r): r is ResolvedAnchor => Boolean(r));
            anchorsMap.set(el, validResolved);
            if (rs.some((r) => !r)) continue;
            const resolved = validResolved;
            state.elements.set(el, { anchors: resolved, ...(msg ? { message: msg } : {}) });
            for (const r of resolved) covered.add(r.side === 'head' ? r.file : (f.byBase.get(r.file)?.file ?? r.file));
            if (resolved.length && !resolved.some((r) => r.side === pic.side))
                fail(what, `no anchor at the picture's revision (${pic.side})`);
            if (kind === 'box') {
                const ctx = lanes.get(el.lane!)!.context;
                if (ctx)
                    for (const r of resolved.filter((x) => x.side === pic.side))
                        if (!reached(r, ctx)) fail(what, `${r.file} is not reached by context ${ctx} at ${r.side}`);
            }
            checkMarker(kind, el, resolved, kind === 'arrow' && el.kind === 'channel' ? `${what} marker` : what, boxes);
        }
    }

    function checkPictureCallAndOmitted(pic: ReportPictureSpec) {
        const index = callIndexFor(pic.side);
        const arrowProofs = new Map<ReportElementSpec, ArrowProofModel>();
        let omittedLinks: ReportOmittedLink[] = [];
        const omittedNotes: string[] = [];
        const boxById = new Map((pic.boxes ?? []).map((b) => [b.id, b]));
        const frame =
            doc.frame && state.frame && state.frame.side === pic.side
                ? { spec: doc.frame, state: state.frame }
                : undefined;
        const sideAnchorsOf = (list: readonly ResolvedAnchor[] | undefined): ResolvedAnchor[] =>
            (list ?? []).filter((a) => a.side === pic.side);
        const portOrBoxAnchors = (portSpec: ReportPortSpec | undefined, box: ReportElementSpec): ResolvedAnchor[] => {
            const portAnchors = portSpec ? sideAnchorsOf(state.contractAnchors.get(portSpec)) : [];
            if (portAnchors.length > 0) return portAnchors;
            return sideAnchorsOf(state.elements.get(box)?.anchors ?? anchorsMap.get(box));
        };
        const hostText = (a: ResolvedAnchor): string =>
            maskNonCode((f.lines(pic.side, a.file) ?? []).slice(a.line - 1, a.endLine).join('\n'), 'rust');
        const runGpuFlow = (
            arrow: ReportElementSpec,
            fromBox: ReportElementSpec,
            toBox: ReportElementSpec,
            outPort: PortModel | undefined,
            inPort: PortModel,
            arrowAnchors: readonly ResolvedAnchor[],
        ): ArrowFlowCheck => {
            const outPortSpec = outPort
                ? (fromBox.outputs ?? []).find((s) => normalizePortId(s) === arrow.fromPort)
                : undefined;
            const inPortSpec = (toBox.inputs ?? []).find((s) => normalizePortId(s) === arrow.toPort);
            const resolvedSlot = contractOut.resolvedSlots.get(inPort);
            return checkGpuFlow({
                ...(outPort ? { outPort } : {}),
                outAnchors: outPort ? portOrBoxAnchors(outPortSpec, fromBox) : [],
                inPort,
                ...(resolvedSlot ? { resolvedSlot } : {}),
                inAnchors: portOrBoxAnchors(inPortSpec, toBox),
                hostAnchors: sideAnchorsOf(arrowAnchors),
                hostText,
                ...(frame ? { frame } : {}),
            });
        };

        const scopes = index
            ? buildBoxScopes(
                  pic,
                  new Map(
                      (pic.boxes ?? []).map((box) => [
                          box.id,
                          state.elements.get(box)?.anchors ?? anchorsMap.get(box) ?? [],
                      ]),
                  ),
                  index,
              )
            : undefined;
        if (scopes) findings.push(...scopes.findings);

        const runCallOrReturn = (
            arrow: ReportElementSpec,
            fromBoxId: string,
            toBoxId: string,
            arrowAnchors: ResolvedAnchor[],
        ) =>
            arrow.kind === 'return'
                ? checkPictureArrowReturn(
                      arrow,
                      fromBoxId,
                      toBoxId,
                      arrowAnchors,
                      index!,
                      scopes!,
                      tsReturnCheckerFor(pic.side),
                  )
                : checkPictureArrowCall(arrow, fromBoxId, toBoxId, arrowAnchors, index!, scopes!, f.side[pic.side]);

        const drawnArrowPairs = new Set<string>();
        for (const arrow of pic.arrows ?? []) {
            const fromBox = arrow.from ? boxById.get(arrow.from) : undefined;
            const toBox = arrow.to ? boxById.get(arrow.to) : undefined;
            if (!fromBox || !toBox) continue;
            drawnArrowPairs.add(`${fromBox.id}\0${toBox.id}`);
            const arrowAnchors = state.elements.get(arrow)?.anchors ?? anchorsMap.get(arrow) ?? [];
            const wiring = contractOut.arrowWiring.get(arrow);
            const elemMsg = state.elements.get(arrow)?.message;
            const fromCtx = lanes.get(fromBox.lane!)?.context;
            const toCtx = lanes.get(toBox.lane!)?.context;
            const resolvedMsgCheck =
                arrow.message === undefined && wiring?.messageId !== undefined
                    ? checkMessageForArrow(wiring.messageId, arrow.kind, fromCtx, toCtx, pic.side)
                    : undefined;
            const msgFailed =
                (arrow.message !== undefined &&
                    (!elemMsg ||
                        elemMsg.movement.includes('transfer') !== (arrow.kind === 'transfer') ||
                        elemMsg.from !== fromCtx ||
                        elemMsg.to !== toCtx)) ||
                (resolvedMsgCheck !== undefined && resolvedMsgCheck.errors.length > 0);
            const msgFailureDetail =
                resolvedMsgCheck && resolvedMsgCheck.errors.length > 0
                    ? resolvedMsgCheck.errors.join('; ')
                    : 'arrow message check failed';
            const channelCfg =
                arrow.kind === 'channel'
                    ? options?.channels?.find((channel) => channel.id === arrow.channel)
                    : undefined;
            if (arrow.kind === 'channel' && (!arrow.channel || arrow.message !== undefined || !channelCfg)) {
                const what = `${pic.id}/arrow ${arrow.id}`;
                const structuralFinding = findings.find((finding) => finding.level === 'fail' && finding.what === what);
                arrowProofs.set(arrow, {
                    proof: 'fault',
                    proofDetail: structuralFinding?.message ?? 'invalid channel arrow',
                });
                continue;
            }
            const outPort =
                arrow.fromPort !== undefined
                    ? state.boxPorts.get(fromBox)?.outputs.find((p) => p.id === arrow.fromPort)
                    : undefined;
            const inPort =
                arrow.toPort !== undefined
                    ? state.boxPorts.get(toBox)?.inputs.find((p) => p.id === arrow.toPort)
                    : undefined;

            if (outPort && inPort && wiring?.typeCheck) {
                const what = `${pic.id}/arrow ${arrow.id}`;
                const typeCheck = wiring.typeCheck;
                let flowCheck: ArrowFlowCheck;
                let matchedSites: number | undefined;
                let suppressFlowFinding = false;
                let corroboration: ArrowProofModel['corroboration'];

                if (arrow.kind === 'gpu') {
                    flowCheck = runGpuFlow(arrow, fromBox, toBox, outPort, inPort, arrowAnchors);
                } else if (arrow.kind === 'message' || arrow.kind === 'transfer') {
                    if (msgFailed) {
                        flowCheck = { proof: 'fault', detail: msgFailureDetail };
                        suppressFlowFinding = arrow.message !== undefined;
                    } else if (elemMsg) {
                        flowCheck = {
                            proof: 'verified-message',
                            detail: `${PROOF_DISPLAY['verified-message'].label}: ${elemMsg.alias} (${elemMsg.movement})`,
                        };
                        matchedSites = 1;
                    } else if (!arrow.message && wiring.proof === 'verified-message' && resolvedMsgCheck?.msg) {
                        const portMsg = resolvedMsgCheck.msg;
                        flowCheck = {
                            proof: 'verified-message',
                            detail: `${PROOF_DISPLAY['verified-message'].label}: ${portMsg.alias} (${portMsg.movement})`,
                        };
                        matchedSites = 1;
                    } else {
                        flowCheck = {
                            proof: 'not-checked',
                            reason: 'unbacked',
                            detail: `${PROOF_DISPLAY['not-checked'].label}: unbacked ${arrow.kind} arrow`,
                        };
                    }
                } else if (arrow.kind === 'call' || arrow.kind === 'return') {
                    if (index && scopes) {
                        const res = runCallOrReturn(arrow, fromBox.id, toBox.id, arrowAnchors);
                        flowCheck = {
                            proof: res.proof.proof,
                            detail: res.proof.proofDetail,
                            ...(res.proof.reason !== undefined ? { reason: res.proof.reason } : {}),
                        };
                        matchedSites = res.proof.matchedSites;
                    } else {
                        flowCheck = {
                            proof: 'not-checked',
                            reason: 'no-provider',
                            detail: `${PROOF_DISPLAY['not-checked'].label}: no code analysis engine at ${pic.side}`,
                        };
                    }
                } else if (arrow.kind === 'render') {
                    if (index && scopes) {
                        const res = checkPictureArrowRender(arrow, fromBox.id, toBox.id, arrowAnchors, index, scopes);
                        flowCheck = {
                            proof: res.proof.proof,
                            detail: res.proof.proofDetail,
                            ...(res.proof.reason !== undefined ? { reason: res.proof.reason } : {}),
                        };
                        matchedSites = res.proof.matchedSites;
                    } else {
                        flowCheck = {
                            proof: 'not-checked',
                            reason: 'no-provider',
                            detail: `${PROOF_DISPLAY['not-checked'].label}: no code analysis engine at ${pic.side}`,
                        };
                    }
                } else if (arrow.kind === 'channel' && channelCfg) {
                    if (index && scopes) {
                        const res = checkPictureArrowChannel(
                            channelCfg,
                            fromBox.id,
                            toBox.id,
                            arrowAnchors,
                            index,
                            scopes,
                        );
                        flowCheck = {
                            proof: res.proof.proof,
                            detail: res.proof.proofDetail,
                            ...(res.proof.reason !== undefined ? { reason: res.proof.reason } : {}),
                        };
                        corroboration = res.proof.corroboration;
                    } else {
                        flowCheck = {
                            proof: 'not-checked',
                            reason: 'no-provider',
                            detail: `${PROOF_DISPLAY['not-checked'].label}: no code analysis engine at ${pic.side}`,
                        };
                    }
                } else {
                    flowCheck = {
                        proof: 'not-checked',
                        reason: 'unbacked',
                        detail: `${PROOF_DISPLAY['not-checked'].label}: unbacked ${arrow.kind ?? 'non-call'} arrow`,
                    };
                }

                const finalProof: ArrowProofLevel =
                    typeCheck.proof === 'fault' || flowCheck.proof === 'fault'
                        ? 'fault'
                        : worstProof([typeCheck.proof, flowCheck.proof]);
                const typeVerified = isVerifiedProof(typeCheck.proof);
                const detail =
                    typeVerified && flowCheck.proof === 'not-checked'
                        ? `types match, flow not checked: ${flowCheck.detail}`
                        : `${typeCheck.detail}; ${flowCheck.detail}`;
                const reason =
                    finalProof === 'not-checked' && flowCheck.proof === 'not-checked' ? flowCheck.reason : undefined;

                arrowProofs.set(arrow, {
                    proof: finalProof,
                    proofDetail: detail,
                    ...(reason !== undefined ? { reason } : {}),
                    ...(matchedSites !== undefined ? { matchedSites } : {}),
                    typeCheck,
                    flowCheck,
                    ...(corroboration ? { corroboration } : {}),
                });

                // Type faults were already emitted by port-check; only emit flow faults here to avoid duplicate fails.
                if (flowCheck.proof === 'fault') {
                    if (!suppressFlowFinding) faultFail(what, flowCheck.detail);
                } else if (finalProof === 'not-checked') {
                    warn(what, detail);
                } else if (isVerifiedProof(finalProof)) {
                    pass(what, detail);
                }
                continue;
            }

            if (msgFailed) {
                arrowProofs.set(arrow, { proof: 'fault', proofDetail: msgFailureDetail });
                if (arrow.message === undefined && resolvedMsgCheck && resolvedMsgCheck.errors.length > 0) {
                    faultFail(`${pic.id}/arrow ${arrow.id}`, msgFailureDetail);
                }
                continue;
            }
            if (wiring?.proof === 'fault') {
                arrowProofs.set(arrow, { proof: 'fault', proofDetail: wiring.proofDetail });
                continue;
            }
            const endpointCheck =
                wiring && !wiring.typeCheck ? { proof: wiring.proof, detail: wiring.proofDetail } : undefined;
            if (arrow.kind === 'gpu' && inPort) {
                const what = `${pic.id}/arrow ${arrow.id}`;
                const flowCheck = runGpuFlow(arrow, fromBox, toBox, outPort, inPort, arrowAnchors);
                const reason = flowCheck.proof === 'not-checked' ? flowCheck.reason : undefined;
                arrowProofs.set(arrow, {
                    proof: flowCheck.proof,
                    proofDetail: flowCheck.detail,
                    ...(reason !== undefined ? { reason } : {}),
                    flowCheck,
                    ...(endpointCheck ? { endpointCheck } : {}),
                });
                if (flowCheck.proof === 'fault') {
                    faultFail(what, flowCheck.detail);
                } else if (flowCheck.proof === 'not-checked') {
                    warn(what, flowCheck.detail);
                } else if (isVerifiedProof(flowCheck.proof)) {
                    pass(what, flowCheck.detail);
                }
                continue;
            }
            if (arrow.kind === 'gpu' && outPort && !inPort) {
                const what = `${pic.id}/arrow ${arrow.id}`;
                const detail = 'consumer input port not named';
                arrowProofs.set(arrow, {
                    proof: 'not-checked',
                    reason: 'no-consumer-slot',
                    proofDetail: detail,
                    ...(endpointCheck ? { endpointCheck } : {}),
                });
                warn(what, detail);
                continue;
            }

            if (!index || !scopes) {
                if (
                    wiring?.proof === 'verified-message' &&
                    !arrow.message &&
                    resolvedMsgCheck?.msg &&
                    (arrow.kind === 'message' || arrow.kind === 'transfer')
                ) {
                    const detail = `${PROOF_DISPLAY['verified-message'].label}: ${resolvedMsgCheck.msg.alias} (${resolvedMsgCheck.msg.movement})`;
                    arrowProofs.set(arrow, {
                        proof: 'verified-message',
                        proofDetail: detail,
                        matchedSites: 1,
                        ...(endpointCheck ? { endpointCheck } : {}),
                    });
                    pass(`${pic.id}/arrow ${arrow.id}`, detail);
                } else if (elemMsg && (arrow.kind === 'message' || arrow.kind === 'transfer')) {
                    const detail = `${PROOF_DISPLAY['verified-message'].label}: ${elemMsg.alias} (${elemMsg.movement})`;
                    arrowProofs.set(arrow, {
                        proof: 'verified-message',
                        proofDetail: detail,
                        matchedSites: 1,
                        ...(endpointCheck ? { endpointCheck } : {}),
                    });
                    pass(`${pic.id}/arrow ${arrow.id}`, detail);
                } else if (
                    (arrow.kind === 'message' || arrow.kind === 'transfer') &&
                    !arrow.message &&
                    wiring?.messageId !== undefined &&
                    wiring.proof === 'not-checked'
                ) {
                    arrowProofs.set(arrow, {
                        proof: 'not-checked',
                        proofDetail: wiring.proofDetail,
                        reason: 'unbacked',
                        ...(endpointCheck ? { endpointCheck } : {}),
                    });
                    warn(`${pic.id}/arrow ${arrow.id}`, wiring.proofDetail);
                } else {
                    const detail = `${PROOF_DISPLAY['not-checked'].label}: no code analysis engine at ${pic.side}`;
                    arrowProofs.set(arrow, {
                        proof: 'not-checked',
                        proofDetail: detail,
                        reason: 'no-provider',
                        ...(endpointCheck ? { endpointCheck } : {}),
                    });
                    if (
                        arrow.kind === 'call' ||
                        arrow.kind === 'gpu' ||
                        arrow.kind === 'return' ||
                        arrow.kind === 'render' ||
                        arrow.kind === 'channel'
                    ) {
                        warn(`${pic.id}/arrow ${arrow.id}`, detail);
                    }
                }
                continue;
            }

            if (arrow.kind === 'render') {
                const renderRes = checkPictureArrowRender(arrow, fromBox.id, toBox.id, arrowAnchors, index, scopes);
                arrowProofs.set(arrow, {
                    ...renderRes.proof,
                    ...(endpointCheck ? { endpointCheck } : {}),
                });
                const what = `${pic.id}/arrow ${arrow.id}`;
                if (renderRes.findingLevel === 'fail') faultFail(what, renderRes.findingMessage);
                else if (renderRes.findingLevel === 'warn') warn(what, renderRes.findingMessage);
                else pass(what, renderRes.findingMessage);
                continue;
            }

            if (arrow.kind === 'channel' && channelCfg) {
                const channelRes = checkPictureArrowChannel(
                    channelCfg,
                    fromBox.id,
                    toBox.id,
                    arrowAnchors,
                    index,
                    scopes,
                );
                arrowProofs.set(arrow, {
                    ...channelRes.proof,
                    ...(endpointCheck ? { endpointCheck } : {}),
                });
                const what = `${pic.id}/arrow ${arrow.id}`;
                if (channelRes.findingLevel === 'fail') faultFail(what, channelRes.findingMessage);
                else warn(what, channelRes.findingMessage);
                continue;
            }

            if (
                (arrow.kind === 'message' || arrow.kind === 'transfer') &&
                !arrow.message &&
                wiring?.proof === 'verified-message' &&
                resolvedMsgCheck?.msg
            ) {
                const detail = `${PROOF_DISPLAY['verified-message'].label}: ${resolvedMsgCheck.msg.alias} (${resolvedMsgCheck.msg.movement})`;
                arrowProofs.set(arrow, {
                    proof: 'verified-message',
                    proofDetail: detail,
                    matchedSites: 1,
                    ...(endpointCheck ? { endpointCheck } : {}),
                });
                pass(`${pic.id}/arrow ${arrow.id}`, detail);
                continue;
            }
            if (
                (arrow.kind === 'message' || arrow.kind === 'transfer') &&
                !arrow.message &&
                wiring?.messageId !== undefined &&
                wiring.proof === 'not-checked'
            ) {
                arrowProofs.set(arrow, {
                    proof: 'not-checked',
                    proofDetail: wiring.proofDetail,
                    reason: 'unbacked',
                    ...(endpointCheck ? { endpointCheck } : {}),
                });
                warn(`${pic.id}/arrow ${arrow.id}`, wiring.proofDetail);
                continue;
            }

            const callRes = runCallOrReturn(arrow, fromBox.id, toBox.id, arrowAnchors);
            arrowProofs.set(arrow, {
                ...callRes.proof,
                ...(endpointCheck ? { endpointCheck } : {}),
            });
            const alreadyWarnedUnbackedMsg =
                (arrow.kind === 'message' || arrow.kind === 'transfer') &&
                !arrow.message &&
                callRes.proof.reason === 'unbacked';
            if (!alreadyWarnedUnbackedMsg) {
                const what = `${pic.id}/arrow ${arrow.id}`;
                if (callRes.findingLevel === 'fail') faultFail(what, callRes.findingMessage);
                else if (callRes.findingLevel === 'warn') warn(what, callRes.findingMessage);
                else pass(what, callRes.findingMessage);
            }
        }

        if (!index || !scopes) {
            if ((pic.boxes?.length ?? 0) >= 2) {
                omittedNotes.push(`omitted links not checked: no code analysis engine available at ${pic.side}`);
            }
            state.pictures.set(pic, { arrowProofs, omittedLinks, omittedNotes });
            return;
        }

        omittedLinks = collectOmittedCallLinks(pic, drawnArrowPairs, index, scopes, f);
        for (const link of omittedLinks) {
            const samples = link.samples.map((s) => `${s.file}:${s.line}`).join(', ');
            warn(
                `picture ${pic.id}`,
                `omitted call link ${link.from} -> ${link.to} (${link.sites} site${link.sites === 1 ? '' : 's'}${link.changed ? `, ${link.changedSites} changed` : ''}; ${samples})`,
            );
        }

        const tsNotCollected = (index.limitsByProvider.get('typescript') ?? []).find(
            (l) => l.kind === 'not-collected' && !l.location?.file,
        );
        if (tsNotCollected) {
            omittedNotes.push(`omitted TS links not checked: ${tsNotCollected.detail}`);
        }
        const boxFiles = [...scopes.boxes.values()].flatMap((s) => [...s.files]);
        if (boxFiles.some((fp) => fp.endsWith('.py'))) {
            omittedNotes.push('Rust/Python call links are not indexed for omitted links');
        } else if (boxFiles.some((fp) => fp.endsWith('.rs'))) {
            omittedNotes.push('Rust call targets are not statically resolved for omitted links');
        }
        if (boxFiles.some((fp) => fp.endsWith('.wgsl'))) {
            omittedNotes.push('WGSL call links are not statically indexed for omitted links');
        }
        if (scopes.overlappingBoxes.size > 0) {
            omittedNotes.push(
                `overlapping box claims excluded from omitted links: ${[...scopes.overlappingBoxes].join(', ')}`,
            );
        }

        state.pictures.set(pic, { arrowProofs, omittedLinks, omittedNotes });
    }

    function checkMarker(
        kind: 'box' | 'arrow',
        el: ReportElementSpec,
        rs: ResolvedAnchor[],
        what: string,
        boxes: Map<string, ReportElementSpec>,
    ) {
        const t = rs.map(touches);
        const unknown = t.filter((x) => x.unknown);
        if (unknown.length) {
            const files = new Set(unknown.map((x) => (x.r.side === 'head' ? f.byHead : f.byBase).get(x.r.file)));
            return void fail(what, [...files].map(lineLimit).join('; '));
        }
        const m = el.marker;
        if (m !== undefined && !(MARKERS as readonly string[]).includes(m))
            return void fail(what, `marker must be ${MARKERS.join('/')} or absent`);
        if (m !== 'moved' && el.moved) fail(what, 'moved: given without marker moved');
        const heads = t.filter((x) => x.r.side === 'head');
        const labels = (xs: typeof t) => xs.map((x) => rangeLabel(x.r)).join(', ');
        if (m === undefined) {
            let hit = t.filter((x) => x.any);
            if (kind === 'arrow') {
                // an unmarked arrow may run through changed code that a marked endpoint box already shows
                const ends = [boxes.get(el.from!), boxes.get(el.to!)]
                    .filter((b) => b?.marker)
                    .flatMap((b) => state.elements.get(b!)?.anchors ?? []);
                hit = hit.filter(
                    (x) =>
                        !ends.some(
                            (e) =>
                                e.side === x.r.side &&
                                e.file === x.r.file &&
                                e.line <= x.r.line &&
                                x.r.endLine <= e.endLine,
                        ),
                );
            }
            if (hit.length) fail(what, `unmarked, but anchored code changed: ${labels(hit)}`);
            else if (t.some((x) => x.any))
                pass(what, `unmarked; its changed lines are shown by a marked endpoint box (${labels(t)})`);
            else pass(what, `unmarked; anchors unchanged (${labels(t)})`);
        } else if (m === 'added') {
            const bad = heads.filter((x) => !x.all);
            if (!heads.length) fail(what, 'added needs at least one head anchor');
            else if (bad.length) fail(what, `added, but these head lines are not all new: ${labels(bad)}`);
            else {
                const { absent, existed, unknownReasons } = classifyBaseStates(heads, true);
                if (existed.length === heads.length)
                    fail(
                        what,
                        `added, but every anchored symbol or file existed at base (${heads.map((x) => whatExisted(x.r)).join(', ')}): use modified`,
                    );
                else if (unknownReasons.length > 0) {
                    if (
                        heads.some(
                            ({ r }) =>
                                r.file.endsWith('.rs') && !hasCleanRustModule(engineFor('base'), baseFileOf(r.file)),
                        )
                    ) {
                        fail(what, 'added, but base Rust facts are unavailable; use modified');
                    }
                    markUnknown(what, `cannot verify added at base (${unknownReasons.join('; ')})`);
                } else
                    pass(
                        what,
                        `added: ${[...new Set(absent.map((r) => whatExisted(r)))].join(', ')} new at head; ${labels(heads)} all new lines`,
                    );
            }
        } else if (m === 'modified') {
            const { absent, unknownReasons } = classifyBaseStates(heads);
            if (absent.length)
                fail(
                    what,
                    `modified, but ${[...new Set(absent.map((r) => whatExisted(r)))].join(', ')} did not exist at base: use added`,
                );
            else if (unknownReasons.length)
                markUnknown(what, `cannot verify modified at base (${unknownReasons.join('; ')})`);
            else if (!t.some((x) => x.any)) fail(what, `modified, but no anchored line changed (${labels(t)})`);
            else pass(what, `modified: ${labels(t.filter((x) => x.any))} changed in code that existed at base`);
        } else {
            const from = lanes.get(el.moved?.from ?? '')?.context,
                to = lanes.get(el.moved?.to ?? '')?.context;
            if (!from || !to || from === to)
                return void fail(what, 'moved needs moved.from and moved.to naming two lanes with different contexts');
            const b = t.filter((x) => x.r.side === 'base' && reached(x.r, from));
            const h = t.filter((x) => x.r.side === 'head' && reached(x.r, to));
            if (!b.length) fail(what, `moved: no base anchor in code reached by ${from} at base`);
            else if (!h.length) fail(what, `moved: no head anchor in code reached by ${to} at head`);
            else if (!t.some((x) => x.any) && h.every((x) => reachedAtBase(x.r, to)))
                fail(what, 'moved: neither the code nor its context membership changed');
            else pass(what, `moved ${from} -> ${to}: ${labels(b)} -> ${labels(h)}`);
        }
    }

    if (options?.strict) {
        for (const pic of doc.pictures ?? []) {
            for (const arrow of pic.arrows ?? []) {
                const proof = state.pictures.get(pic)?.arrowProofs.get(arrow);
                const level = proof?.proof ?? 'authored';
                const what = `${pic.id}/arrow ${arrow.id}`;
                if (level === 'fault') {
                    if (!findings.some((finding) => finding.level === 'fail' && finding.what === what)) {
                        faultFail(what, proof?.proofDetail ?? 'fault arrow');
                    }
                } else if (level === 'not-checked' || level === 'authored') {
                    const message = proof?.proofDetail ?? 'authored arrow without code proof';
                    const warning = findings.find(
                        (finding) => finding.level === 'warn' && finding.what === what && finding.message === message,
                    );
                    if (warning) warning.level = 'unknown';
                    else findings.push({ level: 'unknown', what, message });
                }
            }
        }
    }

    if (doc.also !== undefined) {
        if (!doc.also || typeof doc.also !== 'object' || Array.isArray(doc.also)) {
            fail('also', 'also must be a mapping of <file>: <summary>');
        } else {
            for (const [file, summary] of Object.entries(doc.also)) {
                if (typeof summary !== 'string') fail(`also ${file}`, 'also summary must be a string');
                else if (!f.byHead.has(file) && !f.byBase.has(file)) fail(`also ${file}`, 'not a changed file');
                else {
                    captionRefs(summary, f.byHead.has(file) ? 'head' : 'base', `also ${file}`);
                    if (covered.has(file))
                        warn(`also ${file}`, 'has an anchored element; it will not appear in the also-changed line');
                }
            }
        }
    }
    const excluded = f.changed.filter((c) => c.excluded === true && !isSecretEnvFile(c.file));
    if (excluded.length) {
        warn(
            'files',
            `${excluded.length} changed file${excluded.length === 1 ? '' : 's'} excluded by config: ${excluded.map((c) => c.file).join(', ')}`,
        );
    }
    for (const c of f.changed) {
        if (c.binary === true || (c.excluded === true && !isSecretEnvFile(c.file))) continue;
        const limit = lineLimit(c);
        if (limit) warn(`file ${c.file}`, limit);
    }
    state.uncovered = f.changed.filter((c) => !covered.has(c.file)).map((c) => c.file);
    pass('also', `${state.uncovered.length} changed files without an anchored element go to the also-changed line`);
    return state;
}
