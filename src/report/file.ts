// @feature checked-change-reports

import { parse } from 'yaml';
import type { ReportDocument } from './model';

export const REPORT_MAX_INPUT_BYTES = 1024 * 1024;

// @topic [yaml-parsing, report-claim-checking]
/**
 * Parses a `*.report.yaml` text. Only the YAML shape is checked here; every rule about fields, anchors
 * and markers is a checker finding, so an agent sees all problems at once.
 */
export function parseReportFile(text: string): ReportDocument {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > REPORT_MAX_INPUT_BYTES) throw new Error(`Report file exceeds 1 MiB limit (${bytes} bytes)`);
    const root: unknown = parse(text, { schema: 'core', maxAliasCount: 0, prettyErrors: true });
    if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('report file must be a YAML mapping');
    return root as ReportDocument;
}
