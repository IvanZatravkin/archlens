// @feature authored-module-diagrams

import { parseDocument } from 'yaml';
import type { ArrowKind, BoxClaim, LinksFile } from './model';

const kinds: ArrowKind[] = ['uses', 'types', 'extends', 'creates', 'message'];
const keys = ['diagram', 'block', 'moduleScope', 'boxes', 'arrows'];
const premiseKeys = ['foldHelpers', 'helperFolds', 'workerCopies'];
const boxKeys = ['files', 'symbols', 'packages', 'note'];
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function strings(value: unknown, where: string, problems: string[]): string[] {
    if (value === undefined || value === null) return [];
    const list = typeof value === 'string' ? [value] : value;
    if (Array.isArray(list) && list.every((p) => typeof p === 'string' && p.trim() && p.length <= 500)) return list;
    problems.push(`${where} must be a string or a list of nonempty strings (at most 500 characters)`);
    return [];
}

// @topic [mermaid-diagram-checking, yaml-parsing]
/** Links files are authored claims in the analysed repository: anything malformed is reported, never thrown. */
export function readLinks(text: string): LinksFile {
    const links: LinksFile = { scope: [], boxes: [], arrows: [], problems: [] },
        problems = links.problems;
    let data: unknown;
    try {
        const document = parseDocument(text, { schema: 'core' });
        if (document.errors.length) {
            problems.push('Not valid YAML: ' + document.errors[0]!.message.split('\n')[0]);
            return links;
        }
        data = document.toJS({ maxAliasCount: 0 });
    } catch (error) {
        problems.push('Not read: ' + (error instanceof Error ? error.message : String(error)));
        return links;
    }
    if (!record(data)) {
        problems.push('A links file must be a YAML mapping');
        return links;
    }
    for (const key of Object.keys(data))
        if (premiseKeys.includes(key))
            problems.push(`${key} ignored: premises are read only from the reviewer's trusted configuration`);
        else if (!keys.includes(key)) problems.push(`Unknown key ${key} ignored`);
    if (typeof data.diagram === 'string' && data.diagram.trim()) links.diagram = data.diagram;
    else problems.push('diagram must name the Markdown document holding the Mermaid block');
    if (data.block !== undefined)
        if (Number.isSafeInteger(data.block) && (data.block as number) > 0) links.block = data.block as number;
        else problems.push('block must be a positive integer');
    links.scope = strings(data.moduleScope, 'moduleScope', problems);
    if (data.boxes !== undefined && !record(data.boxes)) problems.push('boxes must be a mapping from diagram box id');
    for (const [id, raw] of Object.entries(record(data.boxes) ? data.boxes : {})) {
        const box: BoxClaim = { id, files: [], symbols: [], packages: [] };
        links.boxes.push(box);
        if (raw === null) continue;
        if (!record(raw)) {
            problems.push(`boxes.${id} must be a mapping`);
            continue;
        }
        for (const key of Object.keys(raw))
            if (!boxKeys.includes(key)) problems.push(`Unknown key boxes.${id}.${key} ignored`);
        box.files = strings(raw.files, `boxes.${id}.files`, problems);
        box.symbols = strings(raw.symbols, `boxes.${id}.symbols`, problems);
        box.packages = strings(raw.packages, `boxes.${id}.packages`, problems);
        if (typeof raw.note === 'string') box.note = raw.note;
        else if (raw.note !== undefined) problems.push(`boxes.${id}.note must be text`);
    }
    if (data.arrows !== undefined && !record(data.arrows))
        problems.push('arrows must be a mapping like "A -> B": uses');
    for (const [key, raw] of Object.entries(record(data.arrows) ? data.arrows : {})) {
        const ends = /^\s*([\w./]+)\s*-{1,2}>\s*([\w./]+)\s*$/.exec(key);
        const claim = record(raw) ? raw : { kind: raw };
        const purpose = typeof claim.purpose === 'string' && claim.purpose.trim() ? claim.purpose : undefined;
        const kind = claim.kind === undefined && purpose ? 'purpose' : kinds.find((k) => k === claim.kind);
        if (!ends || !kind || Object.keys(claim).some((k) => k !== 'kind' && k !== 'purpose')) {
            problems.push(
                `arrows.${key} ignored: write "A -> B": ${kinds.join('|')}, or "A -> B": { purpose: text }, optionally with kind`,
            );
            continue;
        }
        if (claim.purpose !== undefined && !purpose) problems.push(`arrows.${key}.purpose must be nonempty text`);
        links.arrows.push({ from: ends[1]!, to: ends[2]!, kind, purpose });
    }
    return links;
}
