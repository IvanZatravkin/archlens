// @feature checked-change-reports

import { parseWgslSlot, wgslTextureScalar, type WgslSlotInfo } from './contract-proof';
import type { FrameCheckState } from './frame';
import type { ArrowFlowCheck, PortModel, ReportFrameAccessSpec, ReportFrameSpec, ResolvedAnchor } from './model';

// @topic report-claim-checking
export interface GpuFlowInput {
    /** Producer port anchors, else the producer box anchors, on the picture side. */
    outPort?: PortModel;
    outAnchors: readonly ResolvedAnchor[];
    inPort: PortModel;
    resolvedSlot?: WgslSlotInfo;
    inAnchors: readonly ResolvedAnchor[];
    /** Arrow anchors on the picture side; the host code that binds the consumer slot. */
    hostAnchors: readonly ResolvedAnchor[];
    /** Masked Rust text of an anchor's lines. */
    hostText: (anchor: ResolvedAnchor) => string;
    /** Present only when the frame is on the picture side. */
    frame?: { spec: ReportFrameSpec; state: FrameCheckState };
}

/** `binding:` covers struct literals; `*_entry(N, …)` covers this crate's helper that wraps one. */
const BINDING_PATTERNS = [/\bbinding\s*:\s*(\d+)/g, /\b\w+_entry\s*\(\s*(\d+)\s*[,)]/g];
const GROUP_PATTERN = /\bset_bind_group\s*\(\s*(\d+)/g;
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;

interface HostSite {
    kind: 'binding' | 'group';
    index: number;
    /** Newlines before the match in the scanned text; the file line is the anchor line plus this. */
    offset: number;
}

interface HostHit {
    kind: 'binding' | 'group';
    index: number;
    site: string;
}

function rustHostSites(maskedRust: string): HostSite[] {
    const sites: HostSite[] = [];
    const scan = (kind: HostSite['kind'], patterns: readonly RegExp[]) => {
        for (const pattern of patterns) {
            for (const match of maskedRust.matchAll(pattern)) {
                const offset = maskedRust.slice(0, match.index!).split('\n').length - 1;
                sites.push({ kind, index: Number(match[1]), offset });
            }
        }
    };
    scan('binding', BINDING_PATTERNS);
    scan('group', [GROUP_PATTERN]);
    return sites.sort((a, b) => a.offset - b.offset);
}

// @topic [report-claim-checking, wgsl-shader-analysis]
/**
 * Flow verdict for a `gpu` arrow: the Rust host must bind the consumer slot, and the frame must link both ends
 * to one resource. Each rule returns at its first match.
 */
export function checkGpuFlow(input: GpuFlowInput): ArrowFlowCheck {
    const rustAnchors = input.hostAnchors.filter((a) => a.file.endsWith('.rs'));
    if (!rustAnchors.length) {
        const scriptOnly = input.hostAnchors.length > 0 && input.hostAnchors.every((a) => SCRIPT_FILE.test(a.file));
        return scriptOnly
            ? unchecked(
                  'host-binding-unsupported',
                  'host binding is in TypeScript or JavaScript, which this flow check does not read',
              )
            : unchecked('no-host-binding', 'no Rust host binding anchor on this arrow');
    }

    const slot = input.resolvedSlot ?? parseWgslSlot(input.inPort.slot ?? '');
    if (slot.binding === undefined) {
        return unchecked('no-consumer-slot', `consumer ${input.inPort.name} has no @binding slot`);
    }

    const hits = rustAnchors.flatMap((anchor) =>
        rustHostSites(input.hostText(anchor)).map((s): HostHit => ({
            kind: s.kind,
            index: s.index,
            site: `${anchor.file}:${anchor.line + s.offset}`,
        })),
    );
    const bindings = firstHits(hits, 'binding');
    if (bindings.length === 0) {
        return unchecked('no-binding-index', 'host lines bind no @binding index');
    }
    if (bindings.length > 1) {
        return unchecked('ambiguous-host-binding', `host anchor covers several bindings: ${describe(bindings)}`);
    }
    const binding = bindings[0]!;
    if (binding.index !== slot.binding) {
        return {
            proof: 'fault',
            detail: `host binding at ${binding.site} binds @binding(${binding.index}); consumer ${input.inPort.name} is ${slotText(slot)}`,
            hostSite: binding.site,
        };
    }

    // A host line that sets two bind groups cannot be tied to one slot, so it is reported rather than guessed.
    const groups = firstHits(hits, 'group');
    if (groups.length > 1) {
        return unchecked('ambiguous-host-binding', `host lines set several bind groups: ${describe(groups)}`);
    }
    const group = groups[0];
    if (group && slot.group !== undefined && group.index !== slot.group) {
        return {
            proof: 'fault',
            detail: `host bind group at ${group.site} binds @group(${group.index}); consumer ${input.inPort.name} is ${slotText(slot)}`,
            hostSite: group.site,
        };
    }

    if (!input.outPort) {
        return {
            proof: 'not-checked',
            reason: 'no-frame-identity',
            detail: `consumer slot bound at ${binding.site}; producer output port not named`,
            hostSite: binding.site,
        };
    }

    if (!input.frame) {
        return unchecked('no-frame-identity', `consumer slot bound at ${binding.site}; producer resource not linked`);
    }
    const { spec, state } = input.frame;
    const usable = (access: ReportFrameAccessSpec) => state.accesses.get(access)?.proof !== 'fault';
    const stepsTouching = (targets: readonly ResolvedAnchor[]) =>
        spec.steps.filter((step) =>
            (state.stepAnchors.get(step) ?? []).some((a) => targets.some((t) => overlaps(a, t))),
        );

    const outResources = unique(
        stepsTouching(input.outAnchors).flatMap((step) => (step.writes ?? []).filter(usable).map((w) => w.resource)),
    );
    if (outResources.length !== 1) {
        return unchecked(
            'flow-unresolved',
            `producer ${input.outPort.name} does not resolve to one frame resource (${outResources.join(', ') || 'none'})`,
        );
    }
    const outResource = outResources[0]!;

    const matchesSlot = (access: ReportFrameAccessSpec) => {
        const s = parseWgslSlot(access.slot ?? '');
        return s.group === slot.group && s.binding === slot.binding;
    };
    const readsOf = (steps: ReportFrameSpec['steps'], accept: (r: ReportFrameAccessSpec) => boolean) =>
        steps.flatMap((step) =>
            (step.reads ?? [])
                .filter((r) => usable(r) && matchesSlot(r) && accept(r))
                .map((r) => ({ step: step.id, resource: r.resource })),
        );
    let reads = readsOf(stepsTouching(input.hostAnchors), () => true);
    if (reads.length === 0) {
        const inFiles = new Set(input.inAnchors.map((i) => i.file));
        reads = readsOf(spec.steps, (r) => (state.accesses.get(r)?.anchors ?? []).some((a) => inFiles.has(a.file)));
    }
    const inResources = unique(reads.map((r) => r.resource));
    if (inResources.length !== 1) {
        return unchecked(
            'flow-unresolved',
            `consumer slot ${slotText(slot)} does not resolve to one frame resource (${inResources.join(', ') || 'none'})`,
        );
    }
    const read = reads[0]!;

    if (outResource !== read.resource) {
        return {
            proof: 'fault',
            detail: `producer writes ${outResource}, consumer slot reads ${read.resource} (step ${read.step})`,
            hostSite: binding.site,
        };
    }

    const format = spec.resources.find((r) => r.id === outResource)?.format;
    const producerClass = formatClass(format);
    const consumerType = input.inPort.derivedType ?? input.inPort.displayType ?? input.inPort.authoredType ?? '';
    const consumerScalar = wgslTextureScalar(consumerType);
    if (producerClass && consumerScalar && producerClass !== consumerScalar) {
        return {
            proof: 'fault',
            detail: `frame resource ${outResource} (${format}) is ${producerClass}; consumer ${input.inPort.name} reads texture_*<${consumerScalar}>`,
            resource: outResource,
            hostSite: binding.site,
        };
    }

    return {
        proof: 'syntactic-rust',
        detail: `syntactic (Rust): host binding at ${binding.site} binds @binding(${binding.index}); frame resource ${outResource} (${format ?? 'format not authored'})`,
        resource: outResource,
        hostSite: binding.site,
    };
}

function unchecked(reason: string, detail: string): ArrowFlowCheck {
    return { proof: 'not-checked', reason, detail };
}

/** Two anchors overlap when they name the same file and share a line; the frame checks compare by lines, not by spans. */
function overlaps(a: ResolvedAnchor, b: ResolvedAnchor): boolean {
    return a.file === b.file && a.line <= b.endLine && b.line <= a.endLine;
}

/** The first site of each distinct index, so one value bound on several lines counts once. */
function firstHits(hits: readonly HostHit[], kind: HostHit['kind']): HostHit[] {
    const seen = new Map<number, HostHit>();
    for (const hit of hits) if (hit.kind === kind && !seen.has(hit.index)) seen.set(hit.index, hit);
    return [...seen.values()];
}

function describe(hits: readonly HostHit[]): string {
    return hits.map((h) => `@${h.kind}(${h.index}) at ${h.site}`).join(', ');
}

function slotText(slot: WgslSlotInfo): string {
    return `${slot.group === undefined ? '' : `@group(${slot.group}) `}@binding(${slot.binding})`;
}

/** Scalar class a frame format stores; formats outside these families are not classed, so they cannot conflict. */
function formatClass(format: string | undefined): 'f32' | 'u32' | 'i32' | undefined {
    if (!format) return undefined;
    if (/(Float|Unorm|Snorm)/.test(format)) return 'f32';
    if (/Uint/.test(format)) return 'u32';
    if (/Sint/.test(format)) return 'i32';
    return undefined;
}

function unique<T>(values: readonly T[]): T[] {
    return [...new Set(values)];
}
