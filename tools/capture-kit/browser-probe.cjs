'use strict';

// Browser CPU profile (100 us) + V8 precise call counts via Chrome DevTools Protocol.
// Based on a sample game project's battle-profile-probe/probe.cjs.
// Projects copy and run this script on their own checkout; ArchLens analysis never runs it.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { copyBundlesWithMaps, readGitState, writeInputsManifest, writeRuntimeManifest } = require('./manifest.cjs');

const MIME = {
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.css': 'text/css',
    '.webp': 'image/webp',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
    '.map': 'application/json',
};

function serveStaticDir(dir) {
    return new Promise((resolve) => {
        const srv = http
            .createServer((req, res) => {
                const rel = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '') || 'index.html';
                const resolved = path.resolve(dir, rel);
                if (
                    !resolved.startsWith(path.resolve(dir)) ||
                    !fs.existsSync(resolved) ||
                    fs.statSync(resolved).isDirectory()
                ) {
                    res.writeHead(404);
                    return res.end();
                }
                res.writeHead(200, { 'Content-Type': MIME[path.extname(resolved)] || 'application/octet-stream' });
                fs.createReadStream(resolved).pipe(res);
            })
            .listen(0, '127.0.0.1', () => {
                resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/index.html` });
            });
    });
}

function resolveChromium(repoDir, playwrightHint) {
    const candidates = playwrightHint
        ? [path.resolve(playwrightHint)]
        : [
              path.join(repoDir, 'node_modules/@playwright/test'),
              path.join(repoDir, 'node_modules/playwright'),
              'playwright',
          ];
    for (const c of candidates) {
        try {
            const mod = require(c);
            if (mod && mod.chromium) return mod.chromium;
        } catch {
            // Try next candidate.
        }
    }
    throw new Error('Could not resolve Playwright chromium. Pass --playwright <path> or install playwright.');
}

async function main() {
    const { values: v } = parseArgs({
        options: {
            repo: { type: 'string' },
            out: { type: 'string' },
            dist: { type: 'string' },
            'bundle-dir': { type: 'string' },
            url: { type: 'string' },
            scenario: { type: 'string' },
            window: { type: 'string' },
            playwright: { type: 'string' },
            'source-root': { type: 'string' },
            xvfb: { type: 'boolean' },
            help: { type: 'boolean' },
        },
    });

    if (v.help) {
        console.log(
            [
                'Usage: node browser-probe.cjs --repo <dir> --out <dir> (--dist <dir> | --url <httpUrl>) [options]',
                '  --bundle-dir <dir>    Directory of built .js and .js.map files (defaults to --dist)',
                '  --scenario <file.cjs> Module exporting async setup(page, ctx) and/or window(page, ctx)',
                '  --window <sec>        Fallback timed window in seconds (default 20)',
                '  --source-root <str>   Source root marker to record in runtime.json',
                '  --xvfb                Re-exec under xvfb-run (auto on Linux when DISPLAY is unset)',
            ].join('\n'),
        );
        return;
    }

    if (!v.out) throw new Error('--out is required.');
    if (!v.dist && !v.url) throw new Error('Provide --dist <dir> or --url <httpUrl>.');

    const needsXvfb = process.platform === 'linux' && !process.env.ARCHLENS_XVFB && (v.xvfb || !process.env.DISPLAY);
    if (needsXvfb) {
        execFileSync(
            'xvfb-run',
            ['-a', '-s', '-screen 0 1600x900x24', process.execPath, __filename, ...process.argv.slice(2)],
            { env: { ...process.env, ARCHLENS_XVFB: '1' }, stdio: 'inherit' },
        );
        return;
    }

    const repoDir = path.resolve(v.repo || '.');
    const outDir = path.resolve(v.out);
    const windowSec = Number(v.window || 20);
    fs.mkdirSync(outDir, { recursive: true });

    const git = readGitState(repoDir);
    if (git.dirty) {
        console.warn('Warning: repository has uncommitted changes; captured files may not match git HEAD.');
    }

    const bundleDir = path.resolve(v['bundle-dir'] || v.dist || '');
    const bundles = v['bundle-dir'] || v.dist ? copyBundlesWithMaps(bundleDir, outDir) : [];

    const scenario = v.scenario ? require(path.resolve(v.scenario)) : {};
    const chromium = resolveChromium(repoDir, v.playwright);
    const served = v.dist ? await serveStaticDir(path.resolve(v.dist)) : null;
    const targetUrl = v.url || served.url;

    const browser = await chromium.launch({
        channel: 'chrome',
        headless: false,
        args: [
            '--use-angle=vulkan',
            '--ignore-gpu-blocklist',
            '--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE',
            '--autoplay-policy=no-user-gesture-required',
        ],
    });

    try {
        const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
        await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });

        await page.goto(targetUrl);
        if (typeof scenario.setup === 'function') {
            await scenario.setup(page, { url: targetUrl, repoDir });
        }

        // One reset at window start so call counts cover the measured window only.
        await cdp.send('Profiler.takePreciseCoverage');
        await cdp.send('Profiler.start');
        if (typeof scenario.window === 'function') {
            await scenario.window(page, { windowSec, repoDir });
        } else if (typeof scenario === 'function') {
            await scenario(page, { windowSec, repoDir });
        } else {
            await page.waitForTimeout(windowSec * 1000);
        }
        const { profile } = await cdp.send('Profiler.stop');
        const { result: coverage } = await cdp.send('Profiler.takePreciseCoverage');
        await cdp.send('Profiler.stopPreciseCoverage');

        const cpuProfilePath = 'profile.cpuprofile';
        const coveragePath = 'coverage.json';
        fs.writeFileSync(path.join(outDir, cpuProfilePath), JSON.stringify(profile));
        fs.writeFileSync(path.join(outDir, coveragePath), JSON.stringify({ result: coverage }));

        const toolVersions = {
            node: process.versions.node,
            chrome: browser.version(),
        };
        const command = ['node', path.basename(__filename), ...process.argv.slice(2)].join(' ');
        writeRuntimeManifest(outDir, {
            revision: git.revision,
            cpuProfilePath,
            coveragePath,
            bundles,
            sourceRoot: v['source-root'] || path.basename(repoDir),
            command,
            toolVersions,
        });
        writeInputsManifest(outDir, [{ kind: 'runtime', path: 'runtime.json' }], {
            revision: git.revision,
            command,
            toolVersions,
        });

        await context.close();
    } finally {
        if (served) served.srv.close();
        await browser.close();
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
});
