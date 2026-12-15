#!/usr/bin/env node
/** Optional loopback-only preview for browsers that restrict file-origin storage. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { values } = parseArgs({
    options: { dir: { type: 'string' }, port: { type: 'string' }, file: { type: 'string' } },
});
const root = path.resolve(values.dir || 'archlens-review');
const port = Number(values.port || 7311);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Port must be an integer between 1024 and 65535');
const entry = values.file || 'review.html';
if (!['atlas.html', 'review.html'].includes(entry)) throw new Error('--file must be atlas.html or review.html');
if (!fs.existsSync(path.join(root, entry)) || !fs.lstatSync(path.join(root, entry)).isFile())
    throw new Error('No regular ' + entry + ' in ' + root);
const stem = entry.slice(0, -5);
const routes = new Map([
    ['/', [entry, 'text/html']],
    ['/' + entry, [entry, 'text/html']],
    ['/' + stem + '.json', [stem + '.json', 'application/json']],
]);
if (stem === 'review') routes.set('/review.md', ['review.md', 'text/plain']);
const server = http.createServer((req, res) => {
    // Host validation prevents DNS rebinding; no directory traversal or listing.
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) {
        res.writeHead(403);
        res.end('Forbidden host');
        return;
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end();
        return;
    }
    const route = routes.get((req.url || '/').split('?')[0]);
    if (!route) {
        res.writeHead(404);
        res.end('Not found');
        return;
    }
    const filename = path.join(root, route[0]);
    if (!fs.existsSync(filename) || !fs.lstatSync(filename).isFile()) {
        res.writeHead(404);
        res.end('Not found');
        return;
    }
    res.writeHead(200, {
        'Content-Type': route[1] + '; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    const stream = fs.createReadStream(filename);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
});
server.on('error', (error) => {
    console.error('Preview: ' + error.message);
    process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () =>
    console.log(`ArchLens local preview: http://127.0.0.1:${port}/ (Ctrl+C to stop)`),
);
