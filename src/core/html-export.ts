// @feature local-source-review

import fs from 'node:fs';
import path from 'node:path';
import { constants } from 'node:buffer';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const viewers = {
    legacy: {
        directory: 'viewer',
        title: 'ArchLens · local architecture review',
        dataId: 'report-data',
    },
    atlas: {
        directory: 'atlas-viewer',
        title: 'ArchLens 0.2.1 · code atlas',
        dataId: 'atlas-data',
    },
    review: {
        directory: 'review-viewer',
        title: 'ArchLens 0.8 · system changes',
        dataId: 'review-data',
    },
};

// @topic html-script-escaping
/** Defend the HTML parser as well as JavaScript parsing. Source is always rendered as text. */
export function safeJson(value: unknown): string {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

interface PageOptions {
    localApi?: boolean;
    modelDigest?: string;
    /** The longest string allowed; defaults to the engine's own limit. */
    stringLimit?: number;
}
/** A page, or the JSON it embeds, longer than one engine string allows. */
export class PageTooLargeError extends Error {}

// Keep complete evidence without transporting large repeated source as HTML text.
// The stored report and explicit uncompressed exports retain the original format.
const compressedFor = (viewer: keyof typeof viewers, jsonChars: number) =>
    viewer === 'review' && jsonChars > 12 * 1024 * 1024 && process.env.ARCHLENS_UNCOMPRESSED !== '1';

/** The page text before and after its embedded data. */
function pageAround(viewer: keyof typeof viewers, compressed: boolean, options: PageOptions): [string, string] {
    const profile = viewers[viewer];
    const dir = path.resolve(__dirname, '..', profile.directory);
    const bundle = fs.readFileSync(path.join(dir, 'bundle.js'), 'utf8');
    const css = fs.readFileSync(path.join(dir, 'style.css'), 'utf8');
    const shell = fs.readFileSync(path.join(dir, 'shell.html'), 'utf8');
    const elk = viewer === 'legacy' ? '' : fs.readFileSync(require.resolve('elkjs/lib/elk.bundled.js'), 'utf8');
    const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
    const script = compressed
        ? `(async()=>{try {const node=document.getElementById('review-data'); const bytes=Uint8Array.from(atob(JSON.parse(node.textContent)),c=>c.charCodeAt(0)); node.textContent=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text(); node.dataset.encoding='json'; ${bundle}
} catch(e) {const out=document.getElementById('workspace');out.textContent='Unable to open this compressed report. Use a recent Chromium browser, or regenerate with ARCHLENS_UNCOMPRESSED=1. '+String(e);out.setAttribute('role','alert');}})();`
        : bundle;
    // Hash the final executable bytes, including any decompression bootstrap.
    const digest = createHash('sha256').update(script).digest('base64');
    const workers = viewer !== 'legacy';
    const policy = `default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'; ${workers ? 'worker-src blob:; child-src blob:; ' : ''}connect-src ${viewer === 'review' && options.localApi ? "'self'" : "'none'"}; img-src data: blob:; font-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'`;
    // The model half is the stored report's root digest, so every page of one review shares it.
    const identity =
        options.modelDigest !== undefined
            ? `<script type="application/json" id="report-identity">${safeJson({
                  model: options.modelDigest,
                  renderer: sha256(safeJson([script, css, shell, elk, policy, profile.title])),
              })}</script>`
            : '';
    const encoding = viewer === 'review' ? ` data-encoding="${compressed ? 'gzip' : 'json'}"` : '';
    const engine = workers ? `<script type="application/json" id="elk-source">${safeJson(elk)}</script>` : '';
    return [
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${profile.title}</title><style>${css}</style></head><body>${shell}<script type="application/json" id="${profile.dataId}"${encoding}>`,
        `</script>${identity}${engine}<script>${script}</script></body></html>`,
    ];
}

/**
 * Whether a review page embedding `jsonChars` of escaped JSON fits one engine string. A compressed page's size is
 * known only once its data is compressed, so renderReportHtml confirms it with PageTooLargeError.
 */
export function reviewPageFits(jsonChars: number, options: PageOptions = {}): boolean {
    const limit = options.stringLimit ?? constants.MAX_STRING_LENGTH;
    if (jsonChars >= limit) return false;
    if (compressedFor('review', jsonChars)) return true;
    const [before, after] = pageAround('review', false, options);
    return before.length + jsonChars + after.length < limit;
}

/** Embed only ArchLens-owned browser assets; captured source remains inert JSON. */
export function renderReportHtml(viewer: keyof typeof viewers, data: unknown, options: PageOptions = {}): string {
    const json = safeJson(data);
    const compressed = compressedFor(viewer, json.length);
    const zipped = compressed ? gzipSync(Buffer.from(json, 'utf8'), { level: 6 }) : undefined;
    const [before, after] = pageAround(viewer, compressed, options);
    // Measured before the base64 string exists: base64 is 4 characters per 3 bytes, plus the JSON quotes.
    const payloadLength = zipped ? 4 * Math.ceil(zipped.length / 3) + 2 : json.length;
    const size = before.length + payloadLength + after.length;
    if (size >= (options.stringLimit ?? constants.MAX_STRING_LENGTH))
        throw new PageTooLargeError(`The ${viewer} page would be ${size} characters, longer than one string allows.`);
    return before + (zipped ? JSON.stringify(zipped.toString('base64')) : json) + after;
}
