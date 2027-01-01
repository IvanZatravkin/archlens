const crypto = require('node:crypto');

const fs = require('node:fs');

const path = require('node:path');

const RUST_NOTICE_NAMES =
    /^(?:license|licence|copying|notices?|copyright|authors?|unlicense|third[._-]party[._-](?:license|licence|notices?))(?:[._-].*)?$/i;
const RUST_NON_LICENSE_NAMES =
    /^(?:copyright|notices?|authors?|third[._-]party[._-](?:license|licence|notices?))(?:[._-].*)?$/i;
const RUST_LICENSE_DIRS = new Set(['licenses', 'licences']);
const RUST_NESTED_SKIP_DIRS = new Set(['tests', 'benches', 'examples', 'target']);

// Crates listed in Rust 1.100.1's COPYRIGHT-library.html with no <pre> notice block upstream.
// All are non-linux-x64 targets (SGX, VEX, WASI, WASM, WIT) not linked into the Linux x64 binary.
const STD_NO_NOTICE_NON_LINUX = new Set([
    'fortanix-sgx-abi-0.6.1',
    'vex-sdk-0.27.1',
    'wasip1-1.0.0',
    'wasip2-1.0.2+wasi-0.2.9',
    'wasip3-0.4.0+wasi-0.3.0-rc-2026-01-06',
    'wasm-encoder-0.244.0',
    'wasm-metadata-0.244.0',
    'wasmparser-0.235.0',
    'wasmparser-0.244.0',
    'wasmprinter-0.235.0',
    'wit-component-0.244.0',
    'wit-parser-0.244.0',
]);

const UPSTREAM_RUST_LICENSES_DIR = 'third-party-licenses';

const PLACEHOLDER_TEXT = new RegExp(
    `<${['COPYRIGHT', 'HOLDER'].join('\\s+')}>|<${['PACKAGE', 'NAME'].join('\\s+')}>|<${['REPO', 'URL'].join('\\s+')}>`,
);

function fail(message) {
    throw new Error(message);
}

function read(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (error) {
        throw new Error(`Cannot read ${file}: ${error.message}`, { cause: error });
    }
}

function noticeText(content) {
    return content
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n')
        .trim();
}

function parseStalePackagesEnv(raw) {
    if (!raw || !raw.trim()) return [];
    const trimmed = raw.trim();
    const values = trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split(',');
    if (!Array.isArray(values) || values.some((item) => typeof item !== 'string' || !item.trim())) {
        fail('Invalid ARCHLENS_STALE_PACKAGES: expected non-empty strings');
    }
    return values.map((item) => item.trim());
}

function wordlistStaleMatchers(wordlistPath) {
    if (!wordlistPath || !wordlistPath.trim()) return [];
    const words = JSON.parse(read(wordlistPath));
    const matchers = [];
    if (typeof words.authorHandle === 'string' && words.authorHandle.trim()) {
        matchers.push(new RegExp(`@${words.authorHandle}/`, 'i'));
    }
    if (Array.isArray(words.ownerScopes) && words.ownerScopes.length) {
        const scopes = words.ownerScopes.filter((item) => typeof item === 'string' && item.trim());
        if (scopes.length) {
            matchers.push(new RegExp(`(?:^|[\\s"'\`=:([,{/])(?:${scopes.join('|')})(?=$|[\\s"'\`)\\]},;:/])`, 'i'));
        }
    }
    if (typeof words.rejectedPackageName === 'string' && words.rejectedPackageName.trim()) {
        matchers.push(new RegExp(`\\b${words.rejectedPackageName}\\b`, 'i'));
    }
    return matchers;
}

function resolveStaleMatchers(staleIdentifiers, env = process.env) {
    if (staleIdentifiers !== undefined) {
        if (!Array.isArray(staleIdentifiers)) fail('Invalid staleIdentifiers: expected an array');
        return staleIdentifiers.map((item) => {
            if (item instanceof RegExp) return item;
            if (typeof item === 'string' && item.trim()) return item.trim();
            fail('Invalid staleIdentifiers entry');
        });
    }
    return [
        ...parseStalePackagesEnv(env.ARCHLENS_STALE_PACKAGES),
        ...wordlistStaleMatchers(env.ARCHLENS_PRIVATE_WORDLIST),
    ];
}

function assertPublicText(text, label, staleMatchers = resolveStaleMatchers()) {
    if (
        staleMatchers.some((matcher) =>
            matcher instanceof RegExp ? matcher.test(text) : text.toLowerCase().includes(matcher.toLowerCase()),
        )
    ) {
        fail(`Stale private package reference in ${label}`);
    }
    if (PLACEHOLDER_TEXT.test(text)) {
        fail(`Unresolved template placeholder in ${label}`);
    }
}

function compareBytes(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function isActualLicenseFile(relPath) {
    const base = path.posix.basename(relPath);
    return !RUST_NON_LICENSE_NAMES.test(base);
}

function loadUpstreamRustManifest(root) {
    const baseDir = path.join(root, UPSTREAM_RUST_LICENSES_DIR);
    const manifestPath = path.join(baseDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) fail(`Missing upstream license manifest at ${manifestPath}`);
    const manifest = JSON.parse(read(manifestPath));
    if (!Array.isArray(manifest?.entries)) fail(`Invalid upstream license manifest at ${manifestPath}`);
    return { baseDir, manifestPath, manifest };
}

function verifyManifestFile(baseDir, label, item, staleMatchers) {
    if (!item?.name || !item?.path || !/^[0-9a-f]{64}$/.test(item?.sha256 ?? '')) {
        throw new Error(`${label} has invalid file metadata for ${item?.name ?? '(unnamed)'}`);
    }
    const resolved = path.resolve(baseDir, item.path);
    const rel = path.relative(baseDir, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`${label} path escapes ${UPSTREAM_RUST_LICENSES_DIR}: ${item.path}`);
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error(`${label} missing upstream file ${item.path}`);
    }
    const bytes = fs.readFileSync(resolved);
    const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actualSha !== item.sha256) {
        throw new Error(`${label} checksum mismatch for ${item.path}: expected ${item.sha256}, got ${actualSha}`);
    }
    const content = noticeText(bytes.toString('utf8'));
    if (!content) throw new Error(`${label} empty upstream file ${item.path}`);
    assertPublicText(content, `${label} (${item.name})`, staleMatchers);
    return { content, sha256: item.sha256 };
}

function loadUpstreamRustNotices(root, lockEntries, staleMatchers, { requireManifest = true } = {}) {
    const baseDir = path.join(root, UPSTREAM_RUST_LICENSES_DIR);
    const manifestPath = path.join(baseDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
        if (requireManifest) fail(`Missing upstream license manifest at ${manifestPath}`);
        return new Map();
    }
    const manifest = JSON.parse(read(manifestPath));
    if (!Array.isArray(manifest?.entries)) fail(`Invalid upstream license manifest at ${manifestPath}`);
    const byId = new Map();
    const errors = [];
    for (const entry of manifest.entries) {
        const id = `${entry?.name}@${entry?.version}`;
        if (!entry?.name || !entry?.version || !entry?.commit || !Array.isArray(entry.files) || !entry.files.length) {
            errors.push(`invalid entry ${id}`);
            continue;
        }
        if (byId.has(id)) {
            errors.push(`duplicate entry ${id}`);
            continue;
        }
        if (!lockEntries.has(id)) {
            errors.push(`${id} is not present in Cargo.lock`);
            continue;
        }
        const notices = [];
        for (const item of entry.files) {
            if (!item?.source || !item.source.includes(entry.commit)) {
                errors.push(
                    `${id} source URL does not contain commit ${entry.commit} for ${item?.name ?? '(unnamed)'}`,
                );
                continue;
            }
            try {
                const { content, sha256 } = verifyManifestFile(baseDir, `upstream:${id}`, item, staleMatchers);
                notices.push({
                    name: `${item.name} (upstream commit ${entry.commit.slice(0, 12)}, sha256:${sha256.slice(0, 12)})`,
                    baseName: item.name,
                    content,
                    source: item.source,
                    sha256,
                    isLicenseFile: isActualLicenseFile(item.name),
                });
            } catch (error) {
                errors.push(error.message);
            }
        }
        byId.set(id, { commit: entry.commit, additional: Boolean(entry.additional), notices });
    }
    if (errors.length) fail(`Upstream Rust license manifest errors: ${errors.join('; ')}`);
    return byId;
}

function decodeHtmlEntities(text) {
    return text
        .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function splitCrateId(crateId) {
    const match = crateId.match(/^(.+)-(\d+\.\d+\.\d+.*)$/);
    return match ? { name: match[1], version: match[2] } : { name: crateId, version: '' };
}

function parseRustCopyrightLibrary(copyrightHtml, copyrightLibPath) {
    const inStart = copyrightHtml.indexOf('id="in-tree-files"');
    const outStart = copyrightHtml.indexOf('id="out-of-tree-dependencies"');
    if (inStart < 0 || outStart < 0 || outStart <= inStart) {
        fail(`Missing in-tree-files or out-of-tree-dependencies section in ${copyrightLibPath}`);
    }
    const inTreeEntries = [];
    for (const block of copyrightHtml
        .slice(inStart, outStart)
        .split(/<div\s+style="border:/i)
        .slice(1)) {
        const file = decodeHtmlEntities(
            block.match(/<b>File\/Directory:<\/b>\s*<code>([^<]+)<\/code>/i)?.[1] ?? '',
        ).trim();
        const license = decodeHtmlEntities(block.match(/<b>License:<\/b>\s*([^<]+)<\/p>/i)?.[1] ?? '').trim();
        const ownSection = block.slice(
            0,
            block.indexOf('<b>Exceptions:</b>') >= 0 ? block.indexOf('<b>Exceptions:</b>') : block.length,
        );
        const copyrights = [...ownSection.matchAll(/<b>Copyright:<\/b>\s*([\s\S]*?)<\/p>/gi)].map((match) =>
            decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ''))
                .replace(/\s+/g, ' ')
                .trim(),
        );
        if (file && license && copyrights.length) {
            inTreeEntries.push({ file, license, copyrights });
        }
    }
    if (!inTreeEntries.length) fail(`No in-tree copyright entries found in ${copyrightLibPath}`);

    const outBlocks = copyrightHtml
        .slice(outStart)
        .split(/<h3[^>]*>/i)
        .slice(1);
    const outDeps = [];
    const missingNotice = [];
    const uniqueTextIds = new Map();
    const sharedTexts = [];

    for (const block of outBlocks) {
        const rawTitle = decodeHtmlEntities(block.split('</h3>')[0].replace(/<[^>]+>/g, ''))
            .replace(/^📦\s*/, '')
            .trim();
        if (!rawTitle) continue;
        const { name, version } = splitCrateId(rawTitle);
        const license = decodeHtmlEntities(block.match(/<b>License:<\/b>\s*([^<]+)<\/p>/i)?.[1] ?? '').trim();
        const pres = [
            ...block.matchAll(/<details>\s*<summary><code>([^<]+)<\/code><\/summary>\s*<pre>([\s\S]*?)<\/pre>/gi),
        ];
        if (!pres.length) {
            if (STD_NO_NOTICE_NON_LINUX.has(rawTitle)) {
                outDeps.push({ id: rawTitle, name, version, license, refs: [], omittedNonLinux: true });
                continue;
            }
            missingNotice.push(`${rawTitle}${license ? ` (${license})` : ''}`);
            continue;
        }
        const refs = [];
        for (const pre of pres) {
            const fileName = decodeHtmlEntities(pre[1]).trim();
            const text = noticeText(decodeHtmlEntities(pre[2]));
            if (!text) continue;
            const sha = crypto.createHash('sha256').update(text).digest('hex');
            let refId = uniqueTextIds.get(sha);
            if (!refId) {
                refId = `text-${String(sharedTexts.length + 1).padStart(2, '0')}`;
                uniqueTextIds.set(sha, refId);
                sharedTexts.push({ id: refId, sha, text });
            }
            refs.push(`${fileName} -> ${refId}`);
        }
        if (!refs.length) {
            missingNotice.push(`${rawTitle}${license ? ` (${license})` : ''}`);
            continue;
        }
        outDeps.push({ id: rawTitle, name, version, license, refs, omittedNonLinux: false });
    }
    if (missingNotice.length) {
        fail(`Rust COPYRIGHT-library.html lists libraries without a license text: ${missingNotice.join(', ')}`);
    }
    if (!outDeps.length) fail(`No out-of-tree dependencies found in ${copyrightLibPath}`);
    outDeps.sort((a, b) => compareBytes(a.id, b.id));
    return { inTreeEntries, outDeps, sharedTexts };
}

function hashFilesDeterministically(files) {
    const hash = crypto.createHash('sha256');
    for (const [name, content] of files) {
        hash.update(name);
        hash.update('\0');
        hash.update(content);
        hash.update('\0');
    }
    return `sha256-${hash.digest('hex')}`;
}

module.exports = {
    RUST_LICENSE_DIRS,
    RUST_NESTED_SKIP_DIRS,
    RUST_NOTICE_NAMES,
    RUST_NON_LICENSE_NAMES,
    UPSTREAM_RUST_LICENSES_DIR,
    assertPublicText,
    compareBytes,
    fail,
    hashFilesDeterministically,
    isActualLicenseFile,
    loadUpstreamRustManifest,
    loadUpstreamRustNotices,
    noticeText,
    parseRustCopyrightLibrary,
    read,
    resolveStaleMatchers,
    verifyManifestFile,
};
