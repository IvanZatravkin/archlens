// @feature authored-module-diagrams

import { readLinks } from '../diagram/links';
import type { LinksFile, LinksSource } from '../diagram/model';
import { slash } from '../core/util';
import {
    buildConnectorResult,
    buildContentCheck,
    byteSizeOfRaw,
    capturedPathSet,
    checkRevision,
    DEFAULT_MAX_INPUT_BYTES,
    makeFailedConnectorResult,
    normalizeSlash,
    notAvailableContentCheck,
    type CaptureContext,
} from './checks';
import type { ConnectorChecks, ConnectorResult } from './model';

// @topic mermaid-diagram-checking
export interface AuthoredDiagramInputFacts {
    schemaVersion: 1;
    linksSource: LinksSource;
    parsed: LinksFile;
}

// @topic mermaid-diagram-checking
export interface AuthoredDiagramRawInput {
    path?: string;
    raw: string | Buffer;
    origin?: 'capture' | 'local';
    revision?: string;
}

const FATAL_LINK_PROBLEMS = ['Not valid YAML:', 'Not read:', 'A links file must be a YAML mapping'];

function isGlobPattern(p: string): boolean {
    return /[*?[\]{}!]/.test(p);
}

function checkDiagramContent(parsed: LinksFile, context?: CaptureContext): ConnectorChecks['content'] {
    const known = capturedPathSet(context);
    if (!known.size) return notAvailableContentCheck();

    const targets = new Set<string>();
    if (parsed.diagram && !isGlobPattern(parsed.diagram)) {
        targets.add(normalizeSlash(parsed.diagram).replace(/^\.\//, ''));
    }
    for (const box of parsed.boxes) {
        for (const f of box.files) {
            if (!isGlobPattern(f)) {
                targets.add(normalizeSlash(f).replace(/^\.\//, ''));
            }
        }
    }
    if (!targets.size) return notAvailableContentCheck();

    let matchedFiles = 0;
    const missingFromCapture: string[] = [];
    for (const target of targets) {
        if (known.has(target)) matchedFiles++;
        else missingFromCapture.push(target);
    }
    return buildContentCheck({
        kind: 'path-and-line-bounds',
        matchedFiles,
        mappedFiles: targets.size,
        missingFromCapture,
    });
}

// @topic mermaid-diagram-checking
export function parseAuthoredDiagram(
    input: AuthoredDiagramRawInput | string | Buffer,
    context?: CaptureContext,
): ConnectorResult<AuthoredDiagramInputFacts> {
    const normalized: AuthoredDiagramRawInput =
        typeof input === 'string' || Buffer.isBuffer(input) ? { raw: input } : input;
    const bytes = byteSizeOfRaw(normalized.raw);
    const cap = context?.maxFileBytes ?? DEFAULT_MAX_INPUT_BYTES;
    const sourcePath = normalized.path ? slash(normalized.path) : 'diagram.links.yaml';

    if (bytes > cap) {
        return makeFailedConnectorResult({
            connectorId: 'authored-diagrams',
            kind: 'authored-diagrams',
            path: sourcePath,
            presence: 'present',
            schema: 'too-large',
            reason: 'too-large',
            impact: 'Linked diagram checks omit this links file.',
            detail: `Links file (${bytes} bytes) exceeds ${cap} byte cap.`,
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    const text = typeof normalized.raw === 'string' ? normalized.raw : normalized.raw.toString('utf8');
    const parsed = readLinks(text);
    const fatal = parsed.problems.find((p) => FATAL_LINK_PROBLEMS.some((prefix) => p.startsWith(prefix)));
    if (fatal) {
        return makeFailedConnectorResult({
            connectorId: 'authored-diagrams',
            kind: 'authored-diagrams',
            path: sourcePath,
            presence: 'present',
            schema: 'unknown-format',
            reason: 'unknown-format',
            impact: 'Linked diagram checks omit this links file.',
            detail: fatal,
            bytes,
            expectedRevision: context?.headRevision,
            actualRevision: normalized.revision,
            expectedSide: context?.revisionSide,
        });
    }

    const origin = normalized.origin ?? 'local';
    const facts: AuthoredDiagramInputFacts = {
        schemaVersion: 1,
        linksSource: { path: sourcePath, text, origin },
        parsed,
    };
    const checks: ConnectorChecks = {
        revision: checkRevision(context?.headRevision, normalized.revision, context?.revisionSide),
        content: checkDiagramContent(parsed, context),
        presence: 'present',
        schema: 'accepted',
        inputs: [
            {
                kind: 'authored-diagrams',
                path: sourcePath,
                presence: 'present',
                schema: 'accepted',
                bytes,
            },
        ],
        missingInputs: [],
    };
    return buildConnectorResult('authored-diagrams', facts, checks);
}

export const authoredDiagramsConnector = {
    id: 'authored-diagrams',
    version: 1 as const,
    kinds: ['authored-diagrams', 'links-yaml'] as const,
    parse: parseAuthoredDiagram,
};
