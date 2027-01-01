// @feature workspace-review-viewer

/** Read-only loopback transport. No arbitrary file paths, target execution, or remote URLs. */
import { createServer, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReviewViewsData } from '../review/model';
import { partitionReview } from '../review/tree';
import type { StoredReview } from '../review/stored';
import type { DecisionData, FlowSnapshot } from '../decision/model';
import { renderReviewViews } from '../review/report';
// @topic review-tree-partitioning
/** What the served browser holds: everything except source text and decision flows, which load on request. */
export function slimReport(data: ReviewViewsData): ReviewViewsData {
    return {
        ...data,
        initialFunction: undefined,
        decisions: undefined,
        workspace: { ...data.workspace, lazy: true },
        review: { ...data.review, sources: { base: {}, head: {} } },
    };
}
// @topic review-tree-partitioning
export function flowSlice(data: ReviewViewsData, id: string): DecisionData {
    const side = (s: 'base' | 'head'): FlowSnapshot => {
        const snapshot = data.decisions?.[s];
        if (!snapshot) return { functions: {}, calls: [] };
        const calls = snapshot.calls.filter((c) => c.targetId === id);
        const ids = new Set([id, ...calls.map((c) => c.ownerId)]);
        const functions = Object.fromEntries(
            [...ids]
                .filter((k) => snapshot.functions[k])
                .map((k) => {
                    const fn = snapshot.functions[k]!;
                    // Caller contracts support argument interpretation; their operations hydrate separately.
                    return [k, k === id ? fn : { ...fn, operations: [], gates: [] }];
                }),
        );
        return { functions, calls };
    };
    return { schemaVersion: 1, base: side('base'), head: side('head') };
}
// @topic review-tree-partitioning
export async function serveReview(
    { data, digest }: Pick<StoredReview, 'data' | 'digest'>,
    port = 0,
): Promise<{ server: Server; url: string }> {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port must be 0..65535');
    // The page embeds only repository-level data; the browser composes the rest from /api/records.
    const { repository, folders } = partitionReview(slimReport(data));
    const html = renderReviewViews({ ...repository, history: data.history }, { modelDigest: digest, localApi: true });
    let expectedHost = '';
    const knownNodes = new Set(data.review.nodes.map((n) => n.id));
    const server = createServer((req, res) => {
        const fail = (status: number, message: string) => {
            res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(message);
        };
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (req.headers.host !== expectedHost) {
            fail(403, 'Invalid local Host');
            return;
        }
        if (
            (req.headers.origin && req.headers.origin !== `http://${expectedHost}`) ||
            req.headers['sec-fetch-site'] === 'cross-site'
        ) {
            fail(403, 'Cross-origin access rejected');
            return;
        }
        if (!['GET', 'HEAD'].includes(req.method ?? '')) {
            res.setHeader('Allow', 'GET, HEAD');
            fail(405, 'Read-only server');
            return;
        }
        if ((req.url?.length ?? 0) > 8192) {
            fail(414, 'URL too long');
            return;
        }
        let url: URL;
        try {
            url = new URL(req.url ?? '/', `http://${expectedHost}`);
        } catch {
            fail(400, 'Malformed URL');
            return;
        }
        const send = (value: unknown) => {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(req.method === 'HEAD' ? undefined : JSON.stringify(value));
        };
        if (url.pathname === '/' && !url.search) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(req.method === 'HEAD' ? undefined : html);
            return;
        }
        if (!url.pathname.startsWith('/api/')) {
            fail(404, 'Not found');
            return;
        }
        if (
            req.headers['x-archlens-review-digest'] !== digest ||
            url.searchParams.get('fingerprint') !== data.review.fingerprint
        ) {
            fail(409, 'Comparison changed; reload the workspace');
            return;
        }
        if (url.pathname === '/api/source') {
            const side = url.searchParams.get('side'),
                file = url.searchParams.get('file');
            if ((side !== 'base' && side !== 'head') || !file) {
                fail(400, 'Invalid source selection');
                return;
            }
            if (!Object.hasOwn(data.review.sources[side], file)) {
                fail(404, 'Source not captured');
                return;
            }
            send({ text: data.review.sources[side][file] });
            return;
        }
        if (url.pathname === '/api/records') {
            res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
            if (req.method === 'HEAD') {
                res.end();
                return;
            }
            // One record per line, in chunks written as the socket drains, so no string grows with the review.
            const chunks = function* () {
                let chunk = '';
                for (const records of folders.values())
                    for (const r of records) {
                        chunk += JSON.stringify(r) + '\n';
                        if (chunk.length > 1 << 20) {
                            yield chunk;
                            chunk = '';
                        }
                    }
                yield chunk;
            };
            // A closed page ends the stream early; pipeline has already destroyed both ends.
            pipeline(Readable.from(chunks()), res).catch(() => undefined);
            return;
        }
        if (url.pathname === '/api/flow') {
            const id = url.searchParams.get('id');
            if (!id || !knownNodes.has(id)) {
                fail(404, 'Unknown declaration');
                return;
            }
            send(flowSlice(data, id));
            return;
        }
        fail(404, 'Not found');
    });
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    server.keepAliveTimeout = 5000;
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
            const a = server.address();
            if (!a || typeof a === 'string') {
                reject(new Error('No local server address'));
                return;
            }
            expectedHost = `127.0.0.1:${a.port}`;
            resolve();
        });
    });
    return { server, url: `http://${expectedHost}/` };
}
