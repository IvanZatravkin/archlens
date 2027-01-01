// @feature checked-change-reports

import type { ChannelConfig, ChannelEndpointConfig } from '../core/model';
import { matches } from '../core/util';
import {
    locationOwnedByScope,
    spanEndLine,
    spansOverlapLines,
    type ArrowCallCheckResult,
    type BoxScope,
    type BoxScopeResult,
    type CallSideIndex,
} from './call-check';
import { PROOF_DISPLAY, type ArrowProofModel, type ResolvedAnchor } from './model';

// @topic report-claim-checking
export type ChannelCheckResult = ArrowCallCheckResult & {
    readonly proof: ArrowProofModel & { readonly proof: 'not-checked' | 'fault' };
    readonly findingLevel: 'warn' | 'fail';
};

type BoundEndpoint = {
    readonly bound: true;
    readonly keys: ReadonlySet<string>;
    readonly locations: readonly { readonly file: string; readonly line: number }[];
};

type UnboundEndpoint = {
    readonly bound: false;
    readonly reason:
        | 'out-of-scope'
        | 'no-channel-provider'
        | 'limit'
        | 'dynamic-callee'
        | 'no-channel-site'
        | 'dynamic-key'
        | 'pattern-key';
    readonly detail: string;
};

type EndpointBinding = BoundEndpoint | UnboundEndpoint;

const TS_SOURCE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;

function notChecked(reason: NonNullable<ArrowProofModel['reason']>, detail: string): ChannelCheckResult {
    const message = `${PROOF_DISPLAY['not-checked'].label}: ${detail}`;
    return {
        proof: { proof: 'not-checked', proofDetail: message, reason },
        findingLevel: 'warn',
        findingMessage: message,
    };
}

function fault(detail: string): ChannelCheckResult {
    const message = `${PROOF_DISPLAY.fault.label}: ${detail}`;
    return {
        proof: { proof: 'fault', proofDetail: message },
        findingLevel: 'fail',
        findingMessage: message,
    };
}

function scopeContainsAnchor(anchor: ResolvedAnchor, scope: BoxScope | undefined): boolean {
    return scope !== undefined && locationOwnedByScope(anchor.file, anchor.line, anchor.endLine, scope);
}

function anchorLimit(file: string, index: CallSideIndex): string | undefined {
    if (!index.modulesByFile.has(file)) return `${file} has no TypeScript module`;
    if (index.uncapturedFiles.has(file)) return `${file} was not captured`;

    const fileLimit = (index.limitsByFile.get(file) ?? []).find(
        (limit) => limit.kind === 'parse-error' || (limit.kind === 'not-collected' && limit.provider === 'typescript'),
    );
    if (fileLimit) return fileLimit.detail;

    const providerLimit = (index.limitsByProvider.get('typescript') ?? []).find(
        (limit) =>
            !limit.location?.file &&
            !limit.targetFile &&
            (limit.kind === 'parse-error' || limit.kind === 'not-collected'),
    );
    return providerLimit?.detail;
}

function calleeName(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;
    const callee = text.trim().replace(/\?\./g, '.').split('.').at(-1)?.trim();
    if (!callee || text.includes('[') || text.includes(']') || !/^[A-Za-z_$][\w$]*$/.test(callee)) return undefined;
    return callee;
}

function bindEndpoint(
    endpoint: ChannelEndpointConfig,
    anchors: readonly ResolvedAnchor[],
    index: CallSideIndex,
    role: 'send' | 'receive',
): EndpointBinding {
    for (const anchor of anchors) {
        if (!TS_SOURCE.test(anchor.file) || /\.d\.ts$/i.test(anchor.file)) {
            return {
                bound: false,
                reason: 'no-channel-provider',
                detail: `${anchor.file} has no TypeScript channel provider`,
            };
        }
        const limit = anchorLimit(anchor.file, index);
        if (limit) return { bound: false, reason: 'limit', detail: limit };
    }

    const calls = new Map<
        string,
        { readonly id: string; readonly location: { readonly file: string; readonly line: number } }
    >();
    for (const anchor of anchors) {
        for (const site of index.sitesByFile.get(anchor.file) ?? []) {
            if (
                (site.subkind !== 'call' && site.subkind !== 'construct') ||
                site.provider !== 'typescript' ||
                !spansOverlapLines(site.location.line, spanEndLine(site.location), anchor.line, anchor.endLine)
            ) {
                continue;
            }
            const name = calleeName(site.text);
            if (!name) {
                return {
                    bound: false,
                    reason: 'dynamic-callee',
                    detail: `${anchor.file}:${site.location.line} has a dynamic callee`,
                };
            }
            if (name === endpoint.call) {
                if (!matches(site.location.file, endpoint.scope)) {
                    return {
                        bound: false,
                        reason: 'out-of-scope',
                        detail: `${site.location.file}:${site.location.line} is outside declared ${role}.scope`,
                    };
                }
                calls.set(site.id, site);
            }
        }
    }

    if (calls.size === 0) {
        return {
            bound: false,
            reason: 'no-channel-site',
            detail: `no ${endpoint.call} call site in the anchored ${role} scope`,
        };
    }

    const keys = new Set<string>();
    const locations = new Map<string, { file: string; line: number }>();
    for (const callSite of calls.values()) {
        const literals = (index.sitesByFile.get(callSite.location.file) ?? []).filter(
            (site) =>
                site.subkind === 'literal' &&
                site.attrs?.call === callSite.id &&
                site.attrs?.argument === endpoint.keyArg &&
                (endpoint.keyProp === undefined
                    ? site.attrs?.property === undefined
                    : site.attrs?.property === endpoint.keyProp),
        );
        const literal = literals[0];
        if (literals.length !== 1 || typeof literal?.text !== 'string') {
            return {
                bound: false,
                reason: 'dynamic-key',
                detail: `${callSite.location.file}:${callSite.location.line} does not have exactly one literal channel key`,
            };
        }

        const key = literal.text;
        if (role === 'receive' && /[:{*(]/.test(key)) {
            return {
                bound: false,
                reason: 'pattern-key',
                detail: `${callSite.location.file}:${callSite.location.line} uses pattern key ${JSON.stringify(key)}`,
            };
        }
        keys.add(key);
        locations.set(`${callSite.location.file}\0${callSite.location.line}`, {
            file: callSite.location.file,
            line: callSite.location.line,
        });
    }

    return {
        bound: true,
        keys,
        locations: [...locations.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    };
}

function formatKeys(keys: ReadonlySet<string>): string {
    return [...keys]
        .sort()
        .map((key) => JSON.stringify(key))
        .join(', ');
}

function formatLocations(locations: readonly { readonly file: string; readonly line: number }[]): string {
    return locations
        .map(({ file, line }) => `${file}:${line}`)
        .sort()
        .join(', ');
}

// @topic report-claim-checking
export function checkPictureArrowChannel(
    channel: ChannelConfig,
    fromBoxId: string,
    toBoxId: string,
    arrowAnchors: readonly ResolvedAnchor[],
    index: CallSideIndex,
    scopes: BoxScopeResult,
): ChannelCheckResult {
    const fromScope = scopes.boxes.get(fromBoxId);
    const toScope = scopes.boxes.get(toBoxId);
    if (
        scopes.overlappingBoxes.has(fromBoxId) ||
        scopes.overlappingBoxes.has(toBoxId) ||
        fromScope?.overlapping ||
        toScope?.overlapping
    ) {
        return notChecked('ambiguous-scope', `channel ${channel.id} has overlapping box scope`);
    }

    const sideAnchors = arrowAnchors.filter((anchor) => anchor.side === index.side);
    const sendAnchors = sideAnchors.filter((anchor) => scopeContainsAnchor(anchor, fromScope));
    const receiveAnchors = sideAnchors.filter((anchor) => scopeContainsAnchor(anchor, toScope));

    if (sendAnchors.length === 0 || receiveAnchors.length === 0) {
        return notChecked('unanchored', `channel ${channel.id} has no anchors for both endpoints`);
    }

    const send = bindEndpoint(channel.send, sendAnchors, index, 'send');
    const receive = bindEndpoint(channel.receive, receiveAnchors, index, 'receive');
    if (!send.bound) {
        return send.reason === 'out-of-scope'
            ? fault(`channel ${channel.id}: send ${send.detail}`)
            : notChecked(send.reason, `channel ${channel.id}: ${send.detail}`);
    }
    if (!receive.bound) {
        return receive.reason === 'out-of-scope'
            ? fault(`channel ${channel.id}: receive ${receive.detail}`)
            : notChecked(receive.reason, `channel ${channel.id}: ${receive.detail}`);
    }

    const sharedKeys = [...send.keys].filter((key) => receive.keys.has(key)).sort();
    if (sharedKeys.length === 0) {
        return fault(
            `channel ${channel.id}: sender sends ${formatKeys(send.keys)} (${formatLocations(send.locations)}); receiver registers only ${formatKeys(receive.keys)} (${formatLocations(receive.locations)})`,
        );
    }

    const detail = `channel ${channel.id} pattern match ${sharedKeys
        .map((key) => JSON.stringify(key))
        .join(
            ', ',
        )} (send ${formatLocations(send.locations)}, receive ${formatLocations(receive.locations)}); a pattern match does not prove one runtime connection`;
    const proofDetail = `${PROOF_DISPLAY['not-checked'].label}: ${detail}`;
    return {
        proof: {
            proof: 'not-checked',
            proofDetail,
            reason: 'channel-pattern',
            corroboration: {
                channel: channel.id,
                keys: sharedKeys,
                send: send.locations.map(({ file, line }) => ({ file, line })),
                receive: receive.locations.map(({ file, line }) => ({ file, line })),
            },
        },
        findingLevel: 'warn',
        findingMessage: proofDetail,
    };
}
