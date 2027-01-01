// @feature workspace-review-viewer

/**
 * Node host for the folder-tree review report (docs/review-tree-report.md): writes and reads `<out>/report/`
 * one record at a time, so no stage holds the whole review as one string.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { PageTooLargeError, reviewPageFits } from '../core/html-export';
import { renderReviewViews } from './report';
import { partitionReview, reviewComposer, type RepositoryData, type StoredRecord } from './tree';
import type { ReviewViewsData } from './model';

const FORMAT = 'archlens-review-tree/1';
const CHUNK = 4 * 1024 * 1024;
// @topic review-tree-partitioning
/** A review read back from its folder tree. `digest` is the report identity; `jsonChars` bounds its embedded JSON. */
export interface StoredReview {
    data: ReviewViewsData;
    digest: string;
    jsonChars: number;
}
interface Manifest {
    path: string;
    digest: string;
    records: number;
    children: { name: string; digest: string }[];
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
/** Length of this JSON once escaped by safeJson for embedding in HTML. */
const htmlChars = (json: string) => json.length + 5 * (json.match(/[<>&\u2028\u2029]/g)?.length ?? 0);
const parentOf = (folder: string) => folder.slice(0, Math.max(0, folder.lastIndexOf('/')));
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object';

// @topic review-tree-partitioning
export function oldFormatError(file: string): Error {
    return new Error(
        `${file} is a single-file ArchLens review, the format before folder-tree reports. Run archlens-review again to regenerate it.`,
    );
}

function recordLine(r: StoredRecord, folder: string): string {
    let v: string;
    try {
        v = JSON.stringify(r.v);
    } catch (error) {
        throw new Error(`Cannot store ${r.f} item ${r.i} of folder "${folder}": ${String(error)}`, { cause: error });
    }
    const side = r.s ? `,"s":"${r.s}"` : '';
    const key = r.k === undefined ? '' : `,"k":${JSON.stringify(r.k)}`;
    return `{"f":${JSON.stringify(r.f)}${side}${key},"i":${r.i},"v":${v}}`;
}

// @topic review-tree-partitioning
/**
 * Write `<out>/report/` (and history.json, and review.html when it fits one browser string), never overwriting.
 * `replace` removes an earlier report first; only fixture scripts that regenerate their own output use it.
 */
export function writeReviewReport(
    out: string,
    data: ReviewViewsData,
    options: { replace?: boolean; stringLimit?: number; skipHtml?: boolean } = {},
): StoredReview & { htmlRefused?: string } {
    fs.mkdirSync(out, { recursive: true });
    if (options.replace)
        for (const name of ['report', 'history.json', 'review.html'])
            fs.rmSync(path.join(out, name), { recursive: true, force: true });
    const root = path.join(out, 'report');
    const { repository, folders } = partitionReview(data);
    for (const folder of [...folders.keys()])
        for (let p = parentOf(folder); p && !folders.has(p); p = parentOf(p)) folders.set(p, []);
    // Sorted paths put each parent before its children. Non-recursive mkdir fails on any collision.
    const paths = [...folders.keys()].sort();
    for (const folder of paths) fs.mkdirSync(path.join(root, folder));
    let jsonChars = 0;
    const parts = new Map<string, string>();
    for (const folder of paths) {
        const fd = fs.openSync(path.join(root, folder, 'items.ndjson'), 'wx');
        const hash = createHash('sha256');
        let chunk = '';
        const flush = () => {
            fs.writeSync(fd, chunk);
            hash.update(chunk);
            chunk = '';
        };
        try {
            for (const record of folders.get(folder) ?? []) {
                const line = recordLine(record, folder);
                jsonChars += htmlChars(line);
                chunk += line + '\n';
                if (chunk.length > CHUNK) flush();
            }
            flush();
        } finally {
            fs.closeSync(fd);
        }
        parts.set(folder, hash.digest('hex'));
    }
    let history: string | undefined;
    if (data.history) {
        const text = JSON.stringify(data.history);
        fs.writeFileSync(path.join(out, 'history.json'), text, { flag: 'wx' });
        jsonChars += htmlChars(text);
        history = sha256(text);
    }
    const children = new Map<string, string[]>();
    for (const p of paths) if (p) children.set(parentOf(p), [...(children.get(parentOf(p)) ?? []), p]);
    const digests = new Map<string, string>();
    for (const folder of [...paths].reverse()) {
        const manifest: Manifest = {
            path: folder,
            digest: parts.get(folder) ?? '',
            records: folders.get(folder)?.length ?? 0,
            children: (children.get(folder) ?? []).map((p) => ({
                name: p.slice(folder ? folder.length + 1 : 0),
                digest: digests.get(p) ?? '',
            })),
        };
        const text = JSON.stringify(folder ? manifest : { format: FORMAT, ...manifest, repository, history });
        if (!folder) jsonChars += htmlChars(text);
        fs.writeFileSync(path.join(root, folder, 'folder.json'), text, { flag: 'wx' });
        digests.set(folder, sha256(text));
    }
    const stored = { data, digest: digests.get('') ?? '', jsonChars };
    if (options.skipHtml) return stored;
    const htmlRefused = writeReviewHtml(out, stored, { stringLimit: options.stringLimit });
    return { ...stored, ...(htmlRefused ? { htmlRefused } : {}) };
}

// @topic review-tree-partitioning
/** Write review.html when the whole page fits one engine string. Returns why it was not written, if it was not. */
export function writeReviewHtml(
    out: string,
    review: StoredReview,
    options: { stringLimit?: number; overwrite?: boolean } = {},
): string | undefined {
    const refusal = `review.html not written: this review is ${Math.ceil(review.jsonChars / 2 ** 20)} MB of data, more than a browser can hold in one string. Open it with \`archlens-serve --report ${out}\`.`;
    const page = { modelDigest: review.digest, stringLimit: options.stringLimit };
    if (!reviewPageFits(review.jsonChars, page)) return refusal;
    let html: string;
    try {
        html = renderReviewViews(review.data, page);
    } catch (error) {
        if (error instanceof PageTooLargeError) return refusal;
        throw error;
    }
    fs.writeFileSync(path.join(out, 'review.html'), html, { flag: options.overwrite ? 'w' : 'wx' });
    return undefined;
}

function readLines(file: string, each: (line: string) => void): string {
    const fd = fs.openSync(file, 'r');
    const hash = createHash('sha256');
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.alloc(CHUNK);
    let rest = '';
    try {
        for (let n = fs.readSync(fd, buffer); n > 0; n = fs.readSync(fd, buffer)) {
            hash.update(buffer.subarray(0, n));
            const lines = (rest + decoder.write(buffer.subarray(0, n))).split('\n');
            rest = lines.pop() ?? '';
            lines.forEach(each);
        }
    } finally {
        fs.closeSync(fd);
    }
    rest += decoder.end();
    if (rest) each(rest);
    return hash.digest('hex');
}

/** A manifest whose child names are single path segments, so reading never leaves the report. */
function validManifest(m: Partial<Manifest> | null): m is Manifest {
    return (
        typeof m?.digest === 'string' &&
        Number.isSafeInteger(m.records) &&
        Array.isArray(m.children) &&
        m.children.every((c) => typeof c?.digest === 'string' && /^[^/\\]+$/.test(c.name) && !/^\.\.?$/.test(c.name))
    );
}

// @topic review-tree-partitioning
/** Read and verify a folder-tree report written by writeReviewReport, given its `--out` directory or its report/ folder. */
export function readReviewReport(given: string): StoredReview {
    if (!fs.statSync(given).isDirectory()) throw oldFormatError(given);
    const inside = fs.existsSync(path.join(given, 'folder.json'));
    const dir = inside ? path.dirname(given) : given;
    const root = path.join(dir, 'report');
    if (inside && path.resolve(root) !== path.resolve(given))
        throw new Error(
            `${given} is one folder of a review report; pass the directory archlens-review wrote (its --out).`,
        );
    if (!fs.existsSync(path.join(root, 'folder.json'))) throw oldFormatError(given);
    const changed = (folder: string, cause?: unknown) =>
        new Error(
            `Review report folder "${folder || '.'}" in ${dir} does not match its digest: it was changed or is incomplete. Run archlens-review again to regenerate it.`,
            { cause },
        );
    const text = fs.readFileSync(path.join(root, 'folder.json'), 'utf8');
    const top = JSON.parse(text) as { format?: unknown; repository?: RepositoryData; history?: unknown } | null;
    if (top?.format !== FORMAT || !isObject(top.repository)) throw oldFormatError(given);
    const composer = reviewComposer(top.repository);
    let jsonChars = htmlChars(text);
    const visit = (folder: string, bytes: string, expected?: string) => {
        const manifest = JSON.parse(bytes) as Partial<Manifest> | null;
        if ((expected !== undefined && sha256(bytes) !== expected) || !validManifest(manifest)) throw changed(folder);
        let records = 0;
        const digest = readLines(path.join(root, folder, 'items.ndjson'), (line) => {
            try {
                composer.add(JSON.parse(line) as StoredRecord);
            } catch (error) {
                throw changed(folder, error);
            }
            jsonChars += htmlChars(line);
            records++;
        });
        if (digest !== manifest.digest || records !== manifest.records) throw changed(folder);
        for (const child of manifest.children) {
            const sub = folder ? `${folder}/${child.name}` : child.name;
            visit(sub, fs.readFileSync(path.join(root, sub, 'folder.json'), 'utf8'), child.digest);
        }
    };
    visit('', text);
    const data = composer.finish();
    if (typeof top.history === 'string') {
        const history = fs.readFileSync(path.join(dir, 'history.json'), 'utf8');
        if (sha256(history) !== top.history) throw changed('history.json');
        data.history = JSON.parse(history) as ReviewViewsData['history'];
        jsonChars += htmlChars(history);
    }
    return { data, digest: sha256(text), jsonChars };
}
