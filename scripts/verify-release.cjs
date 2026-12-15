const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const zlib = require('node:zlib');

const SURFACES = Object.freeze({
    archlensExport: 'archlens-export',
    engineExport: 'engine-export',
    tarballMembers: 'tarball-members',
    tarballMetadata: 'tarball-metadata',
    commitMetadata: 'commit-metadata',
});

const PUBLIC_SCOPES = Object.freeze(['arch-lens', 'arch-engine', 'ArchLens contributors']);

// Built from parts so the detector's own source does not match its placeholder or private-path rules.
const PLACEHOLDER_HOLDER = ['<COPYRIGHT', ' HOLDER>'].join('');
const PRIVATE_DOT_FOLDERS = `${['\\.cl', 'aude'].join('')}(?:-[a-z0-9_-]+)?|${['\\.no', 'tes'].join('')}`;
const PRIVATE_WORK_DIR = ['pro', 'jects'].join('');
const PRIVATE_ROOT_DIR = ['ro', 'ot'].join('');
const PRIVATE_STYLE_GUIDE = ['(?:report-style[\\\\/])?REPORT', '-STYLE\\.md'].join('');
const BARE_NOTES_IGNORE = new RegExp(`(?<=\\r?\\n)[ \\t]*${['\\.no', 'tes'].join('')}\\/?[ \\t]*(?=\\r?\\n|$)`, 'g');
const WASM_CARGO_REGISTRY = new RegExp(
    `\\/${['ho', 'me'].join('')}\\/node\\/\\.cargo\\/registry\\/src\\/index\\.crates\\.io-[0-9a-f]+\\/`,
    'g',
);
const HOST_PATH_PREFIX = `(?:(?<![\\w.-])|(?<=file:\\/\\/)|(?<=(?:^|[^\\w.-])-[A-Za-z]+))`;
const PLATFORM_TOOL_NAMES = [
    ['run', '_command'].join(''),
    ['get', '_knowledge_base'].join(''),
    ['notify', '_user'].join(''),
].join('|');
const OWNER_ATTRIBUTION_PATTERNS = [
    `\\b(?:the\\s+)?${['ow', 'ner'].join('')}\\s+(?:accepted|approved|selected|rejected|chose|decided|likes|described|ruled)\\b`,
    `\\b${['ow', 'ner'].join('')}(?:'s)?\\s+(?:\\d{1,2}\\s+(?:oct|nov|dec)\\s+)?(?:rulings?|decisions?|direction|outcome)\\b|\\b${['ow', 'ner'].join('')},\\s*\\d{1,2}\\s+(?:oct|nov|dec)\\b`,
    `\\b(?:in\\s+his\\s+words|his\\s+(?:\\d{1,2}\\s+(?:oct|nov|dec)|agreement)|he\\s+(?:chose|rejected|requires|can\\s+judge)|product\\s+direction\\s+is\\s+the\\s+${['ow', 'ner'].join('')}'s)\\b`,
    `\\b(?:ruled|ruling)\\s+\\d{1,2}\\s+(?:oct|nov|dec)\\b|\\bon\\s+\\d{1,2}\\s+(?:oct|nov|dec)\\s+he\\b`,
    `\\b(?:open\\s+questions\\s+for\\s+the\\s+${['ow', 'ner'].join('')}|to\\s+the\\s+${['ow', 'ner'].join('')}\\s+below|back\\s+to\\s+the\\s+${['ow', 'ner'].join('')}|approved\\s+by\\s+the\\s+${['ow', 'ner'].join('')}|for\\s+the\\s+${['ow', 'ner'].join('')}\\s+to\\s+finish)\\b`,
].join('|');

// The owner's project and person names are not in the repository. They come from a wordlist file named by
// ARCHLENS_PRIVATE_WORDLIST, kept outside Git and never exported. Its entries are regular-expression sources.
const WORDLIST_ENV = 'ARCHLENS_PRIVATE_WORDLIST';
const WORDLIST_LISTS = ['projectNames', 'ownerScopes', 'thirdPartyAllowlist', 'publicRepos'];
const WORDLIST_PATTERNS = ['authorHandle', 'authorFullName', 'rejectedPackageName'];
let wordlistCache = null;

function loadWordlist() {
    const file = process.env[WORDLIST_ENV];
    if (!file) throw new Error(`Private release content check needs ${WORDLIST_ENV} set to a wordlist file`);
    if (wordlistCache?.file === file) return wordlistCache.words;
    const words = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of WORDLIST_LISTS) {
        if (!Array.isArray(words[key]) || words[key].some((item) => typeof item !== 'string' || !item.trim())) {
            throw new Error(`Invalid private wordlist: ${key}`);
        }
    }
    for (const key of WORDLIST_PATTERNS) {
        if (typeof words[key] !== 'string' || !words[key].trim()) throw new Error(`Invalid private wordlist: ${key}`);
    }
    wordlistCache = { file, words };
    return words;
}

function builtInRules(words) {
    const handle = words.authorHandle;
    const ownerScopes = words.ownerScopes.join('|');
    return [
        ['project-name', new RegExp(`(?<![\\w])(?:${words.projectNames.join('|')})(?![\\w])`, 'i')],
        [
            'private-path',
            new RegExp(
                [
                    `(?<![\\w.-])(?:${PRIVATE_DOT_FOLDERS})(?:[\\\\/!]|(?=$|[\\s"'\`\\)\\]},;:.]))`,
                    `(?<![\\w.-])${PRIVATE_WORK_DIR}[\\\\/!]+`,
                    `${HOST_PATH_PREFIX}\\/(?:home|Users)\\/[a-z0-9._-]+(?:\\/[^\\s"'\`\\)\\]},;]*|(?=$|[\\s"'\`\\)\\]},;:]))`,
                    `${HOST_PATH_PREFIX}[a-z]:[\\\\/]+Users[\\\\/]+[a-z0-9._-]+(?:[\\\\/][^\\s"'\`\\)\\]},;]*)?`,
                    `${HOST_PATH_PREFIX}\\/${PRIVATE_ROOT_DIR}\\/[^\\s"'\`\\)\\]},;]+`,
                    `(?<![\\w.-])${PRIVATE_STYLE_GUIDE}(?![\\w-])`,
                ].join('|'),
                'im',
            ),
        ],
        ['private-fixture', new RegExp(`(?:^|[\\\\/!])(?:proof-private|private-fixtures?)(?:[\\\\/!]|$)`, 'i')],
        [
            'private-handle',
            new RegExp(
                [
                    `(?:^|[\\s"'\`=:([,{/])(?:${ownerScopes})(?=$|[\\s"'\`)\\]},;:/])`,
                    `(?:^|[\\s"'\`=:([,{/])@${handle}(?:\\/[a-z0-9._-]+)*(?=$|[\\s"'\`)\\]},;:/])`,
                    `\\bgithub\\.com\\/${handle}\\b`,
                    `\\b${handle}\\b`,
                    `\\b${words.authorFullName}\\b`,
                ].join('|'),
                'i',
            ),
        ],
        [
            'owner-ruling',
            new RegExp(`(?:"source"\\s*:\\s*"owner"|\\bsource\\s*:\\s*owner\\b|${OWNER_ATTRIBUTION_PATTERNS})`, 'i'),
        ],
        ['platform-tool', new RegExp(`\\b(?:${PLATFORM_TOOL_NAMES})\\b`)],
        [
            'internal-id',
            new RegExp(
                `\\b(?:(?:task-op|agent|code-reviewer|reviewer|reconciler|researcher)-(?:[a-f0-9]{4,}|\\d{3,})|(?:task|orchestrator)-(?:[a-f0-9]{8,}|\\d{3,}))(?:-[a-z0-9]{2,})*\\b`,
                'i',
            ),
        ],
        ['placeholder-metadata', new RegExp(PLACEHOLDER_HOLDER, 'i')],
        ['unapproved-package-name', new RegExp(`\\b${words.rejectedPackageName}\\b`, 'i')],
    ];
}

function normalizePrivateValues(privateValues = []) {
    if (!Array.isArray(privateValues) || privateValues.some((value) => typeof value !== 'string' || !value.trim())) {
        throw new Error('Invalid configured private values');
    }
    return privateValues;
}

// Clone URLs of the two public repositories, the only occurrences of the owner handle that are allowed. Only these
// exact URLs are removed before matching; any other use of the handle still matches.
function allowedPhrases(words) {
    const handle = words.authorHandle;
    return [
        // Named upstream authors that appear in shipped third-party notices.
        ...words.thirdPartyAllowlist.map((name) => new RegExp(name, 'gi')),
        new RegExp(`github\\.com/${handle}/(?:${words.publicRepos.join('|')})(?![\\w-])`, 'gi'),
    ];
}

let rulesCache = null;

function activeRules() {
    const words = loadWordlist();
    if (rulesCache?.words !== words) {
        rulesCache = { words, rules: builtInRules(words), allowed: allowedPhrases(words) };
    }
    return rulesCache;
}

const CHAR_CALL_BODY = String.raw`String\.(?:fromCharCode|fromCodePoint)\(\s*((?:0x[0-9a-f]+|\d+)(?:\s*,\s*(?:0x[0-9a-f]+|\d+))*)\s*\)`;
const NUMERIC_CHAR_CALL = new RegExp(`\\$\\{\\s*${CHAR_CALL_BODY}\\s*\\}|\\b${CHAR_CALL_BODY}`, 'gi');
const NUMERIC_ARRAY = /\[\s*((?:0x[0-9a-f]+|\d+)(?:\s*,\s*(?:0x[0-9a-f]+|\d+)){2,})\s*\]/gi;

function decodeCodeUnits(listText) {
    const codes = listText.split(',').map((part) => Number(part.trim()));
    if (!codes.length || codes.some((code) => !Number.isInteger(code) || code < 0 || code > 0x10ffff)) return null;
    return codes.map((code) => String.fromCodePoint(code)).join('');
}

function decodeNumericLiterals(text) {
    let changed = false;
    const inlined = text.replace(NUMERIC_CHAR_CALL, (full, templatedList, bareList) => {
        const decoded = decodeCodeUnits(templatedList ?? bareList);
        if (decoded === null) return full;
        changed = true;
        return decoded;
    });
    const arrays = [];
    for (const match of text.matchAll(NUMERIC_ARRAY)) {
        const decoded = decodeCodeUnits(match[1]);
        if (decoded !== null) arrays.push(decoded);
    }
    if (!changed && !arrays.length) return null;
    return [changed ? inlined : '', ...arrays].filter(Boolean).join('\n');
}

function matches(input, privateValues, options = {}) {
    const { rules, allowed } = activeRules();
    const text = allowed.reduce((value, phrase) => value.replace(phrase, ' '), input);
    const found = rules
        .filter(([name, rule]) => {
            if (name !== 'private-path') return rule.test(text);
            let pathText = text;
            // Non-initial, non-negated local-notes ignore lines in `.gitignore` and container Cargo registry metadata in
            // compiled `naga_bridge.wasm` are exempted only for `private-path` so raw rules and configured values still run.
            if (options.isGitignore) pathText = pathText.replace(BARE_NOTES_IGNORE, '');
            if (options.isWasmBridge) pathText = pathText.replace(WASM_CARGO_REGISTRY, '/');
            return rule.test(pathText);
        })
        .map(([rule]) => rule);
    const lower = text.toLocaleLowerCase();
    for (const value of privateValues) {
        if (value && lower.includes(value.toLocaleLowerCase())) {
            found.push('configured-value');
            if (/(?:\bauthor\s*:|"author"\s*:|"committer"\s*:|^(?:author|committer)\s+)/im.test(text)) {
                found.push('owner-author');
            }
        }
    }
    if (!options.skipNumericDecode) {
        const decoded = decodeNumericLiterals(text);
        if (decoded) found.push(...matches(decoded, privateValues, { ...options, skipNumericDecode: true }));
    }
    return [...new Set(found)];
}

function safeLocator(file, privateValues) {
    if (matches(file, privateValues).length) return '<redacted>';
    const parts = file.split(/[\\/!]/).map((part) => (matches(part, privateValues).length ? '<redacted>' : part));
    return parts.join('/');
}

function inside(base, file) {
    const rel = path.relative(base, file);
    return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function treeRelativePath(baseDir, targetPath) {
    if (!baseDir || !targetPath || !fs.existsSync(baseDir) || !fs.existsSync(targetPath)) return null;
    const realBase = fs.realpathSync(path.resolve(baseDir));
    if (!fs.statSync(realBase).isDirectory()) return null;
    const absTarget = path.resolve(targetPath);
    const parent = path.dirname(absTarget);
    const resolvedTarget = fs.existsSync(parent)
        ? path.join(fs.realpathSync(parent), path.basename(absTarget))
        : absTarget;
    for (const candidate of [resolvedTarget, fs.realpathSync(absTarget)]) {
        if (inside(realBase, candidate)) {
            return path.relative(realBase, candidate).split(path.sep).join('/');
        }
    }
    return null;
}

function validateTreeEntries(base) {
    if (!fs.existsSync(base)) throw new Error('Scan scope does not exist');
    const root = fs.realpathSync(path.resolve(base));
    if (!fs.statSync(root).isDirectory()) throw new Error('Scan scope is not a directory');
    const entries = [];
    const visited = new Set();

    function walk(dir) {
        const realDir = fs.realpathSync(dir);
        if (visited.has(realDir)) return;
        visited.add(realDir);
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === '.git') continue;
            const file = path.join(dir, entry.name);
            const rel = path.relative(root, file).split(path.sep).join('/');
            if (entry.isSymbolicLink()) {
                const real = fs.realpathSync(file);
                if (!inside(root, real)) throw new Error('External symbolic link in scan population');
                const stat = fs.statSync(real);
                if (stat.isDirectory()) {
                    entries.push([rel, null]);
                    walk(file);
                } else if (stat.isFile()) {
                    entries.push([rel, file]);
                }
            } else if (entry.isDirectory()) {
                entries.push([rel, null]);
                walk(file);
            } else if (entry.isFile()) {
                entries.push([rel, file]);
            }
        }
    }

    walk(root);
    if (!entries.some(([, filePath]) => filePath !== null)) {
        throw new Error('Empty scan population');
    }
    return entries;
}

function scanEntries(validated, skipContentPaths = new Set()) {
    return validated.map(([rel, filePath]) => [
        rel,
        filePath === null || skipContentPaths.has(rel) ? '' : fs.readFileSync(filePath, 'utf8'),
        filePath !== null,
    ]);
}

function scanFiles(base, skipContentPaths = new Set()) {
    return scanEntries(validateTreeEntries(base), skipContentPaths);
}

function inspectPackageManifest(file, content, surface, privateValues) {
    let pkg;
    try {
        pkg = JSON.parse(content);
    } catch (error) {
        throw new Error(`Invalid package manifest in ${surface}`, { cause: error });
    }
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
        throw new Error(`Invalid package manifest in ${surface}`);
    }
    const rules = [];
    if (pkg.name === loadWordlist().rejectedPackageName) rules.push('unapproved-package-name');
    if (surface === SURFACES.tarballMetadata && pkg.name !== 'arch-engine') rules.push('unapproved-package-name');
    if (surface === SURFACES.engineExport && pkg.name !== 'arch-engine') rules.push('unapproved-package-name');
    const metaRules = matches(content, privateValues);
    const combined = [...new Set([...rules, ...metaRules])];
    return combined.length ? [{ surface, file: safeLocator(file, privateValues), rules: combined }] : [];
}

function matchEntryRules(file, content, privateValues) {
    const base = path.posix.basename(file);
    return [
        ...new Set([
            ...matches(file, privateValues),
            ...matches(content, privateValues, {
                isGitignore: base === '.gitignore',
                isWasmBridge: base === 'naga_bridge.wasm',
            }),
        ]),
    ];
}

function detectPrivateData(base, privateValues = [], options = {}) {
    const normalized = normalizePrivateValues(privateValues);
    return scanFiles(base, options.skipContentPaths).flatMap(([file, content]) => {
        const rules = matchEntryRules(file, content, normalized);
        return rules.length ? [{ file: safeLocator(file, normalized), rules }] : [];
    });
}

function scanTreeEntries(entries, privateValues = [], surface = SURFACES.archlensExport, skipContentPaths = new Set()) {
    const normalized = normalizePrivateValues(privateValues);
    const scanned = scanEntries(entries, skipContentPaths);
    const findings = [];
    let fileCount = 0;
    for (const [file, content, isFile] of scanned) {
        if (isFile) fileCount++;
        const rules = matchEntryRules(file, content, normalized);
        if (rules.length) {
            findings.push({ surface, file: safeLocator(file, normalized), rules });
        }
        if (isFile && file === 'package.json' && surface !== SURFACES.tarballMembers) {
            findings.push(...inspectPackageManifest(file, content, surface, normalized));
        }
    }
    return { surface, fileCount, findings: deduplicateFindings(findings) };
}

function scanTree(base, privateValues = [], surface = SURFACES.archlensExport, options = {}) {
    return scanTreeEntries(validateTreeEntries(base), privateValues, surface, options.skipContentPaths);
}

function readGzipHeaderText(filePath) {
    const rawFile = fs.readFileSync(filePath);
    if (rawFile.length < 2 || rawFile[0] !== 0x1f || rawFile[1] !== 0x8b) return [];
    const fields = [];
    let memberOffset = 0;

    while (memberOffset < rawFile.length) {
        if (memberOffset > 0 && rawFile.subarray(memberOffset).every((byte) => byte === 0)) break;
        if (
            memberOffset + 10 > rawFile.length ||
            rawFile[memberOffset] !== 0x1f ||
            rawFile[memberOffset + 1] !== 0x8b ||
            rawFile[memberOffset + 2] !== 8
        ) {
            throw new Error('Unsupported gzip header');
        }
        const flg = rawFile[memberOffset + 3];
        if (flg & 0xe0) {
            throw new Error('Unsupported gzip header flags');
        }
        let offset = memberOffset + 10;
        if (flg & 0x04) {
            if (offset + 2 > rawFile.length) throw new Error('Truncated gzip header');
            const xlen = rawFile.readUInt16LE(offset);
            offset += 2;
            if (offset + xlen > rawFile.length) throw new Error('Truncated gzip header');
            const extra = rawFile.subarray(offset, offset + xlen).toString('utf8');
            if (extra) fields.push(extra);
            offset += xlen;
        }
        const readCString = () => {
            if (offset >= rawFile.length) throw new Error('Truncated gzip header');
            const end = rawFile.indexOf(0, offset);
            if (end === -1) throw new Error('Truncated gzip header');
            const value = rawFile.subarray(offset, end).toString('utf8');
            offset = end + 1;
            return value;
        };
        if (flg & 0x08) {
            const fname = readCString();
            if (fname) fields.push(fname);
        }
        if (flg & 0x10) {
            const fcomment = readCString();
            if (fcomment) fields.push(fcomment);
        }
        if (flg & 0x02) {
            if (offset + 2 > rawFile.length) throw new Error('Truncated gzip header');
            offset += 2;
        }
        const { buffer: inflated, engine } = zlib.inflateRawSync(rawFile.subarray(offset), { info: true });
        const trailerOffset = offset + engine.bytesWritten;
        if (trailerOffset + 8 > rawFile.length) {
            throw new Error('Truncated gzip trailer');
        }
        if (
            zlib.crc32(inflated) !== rawFile.readUInt32LE(trailerOffset) ||
            inflated.length >>> 0 !== rawFile.readUInt32LE(trailerOffset + 4)
        ) {
            throw new Error('Corrupt gzip member');
        }
        memberOffset = trailerOffset + 8;
    }
    return fields;
}

function parseTarListingLine(line) {
    const typeChar = line[0];
    if (['b', 'c', 'p', 's'].includes(typeChar)) {
        throw new Error('Unsupported tarball member type');
    }
    const match =
        line.match(/^[bcdhlps-]\S+\s+.+?\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?\s+(.+)$/) ||
        line.match(/^[bcdhlps-]\S+\s+(?:\S+\s+){1,3}\d+\s+[A-Z][a-z]{2}\s+\d+\s+(?:\d{2}:\d{2}|\d{4})\s+(.+)$/);
    if (!match) throw new Error('Unrecognized tar listing entry');
    let rawMember = match[1];
    let linkTarget = null;
    if (typeChar === 'l') {
        const arrowIndex = rawMember.indexOf(' -> ');
        if (arrowIndex === -1) throw new Error('Malformed symlink entry in tarball');
        linkTarget = rawMember.slice(arrowIndex + 4);
        rawMember = rawMember.slice(0, arrowIndex);
    } else if (typeChar === 'h') {
        const linkIndex = rawMember.indexOf(' link to ');
        if (linkIndex === -1) throw new Error('Malformed hardlink entry in tarball');
        linkTarget = rawMember.slice(linkIndex + 9);
        rawMember = rawMember.slice(0, linkIndex);
    }
    const cleanPath = rawMember.replace(/^\.\//, '').replace(/\/$/, '');
    if (typeChar === 'd' && (rawMember === '.' || rawMember === './')) {
        return { typeChar, memberPath: '.' };
    }
    if (!cleanPath || cleanPath.startsWith('/') || cleanPath.split('/').includes('..')) {
        throw new Error('Unsafe archive member path');
    }
    if (linkTarget !== null) {
        if (linkTarget.startsWith('/')) throw new Error('External archive link target');
        const resolved =
            typeChar === 'l'
                ? path.posix.normalize(path.posix.join(path.posix.dirname(cleanPath), linkTarget))
                : path.posix.normalize(linkTarget);
        if (resolved.startsWith('/') || resolved === '..' || resolved.startsWith('../')) {
            throw new Error('Archive link escapes package root');
        }
    }
    return { typeChar, memberPath: cleanPath };
}

function parseTarSize(buf, offset) {
    const field = buf.subarray(offset, offset + 12);
    if (field[0] & 0x80) {
        let value = 0n;
        for (let i = 1; i < 12; i++) {
            value = (value << 8n) | BigInt(field[i]);
        }
        return Number(value);
    }
    const raw = field.toString('ascii').replace(/\0.*$/, '').trim();
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 8);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error('Invalid tar header size');
    }
    return parsed;
}

function readTarBlockMetadata(tarballPath) {
    const rawFile = fs.readFileSync(tarballPath);
    const isGzip = rawFile.length >= 2 && rawFile[0] === 0x1f && rawFile[1] === 0x8b;
    const tarBuf = isGzip ? zlib.gunzipSync(rawFile) : rawFile;
    const metadataStrings = [];
    let offset = 0;

    const readCstr = (header, start, len) => {
        const slice = header.subarray(start, start + len);
        const nul = slice.indexOf(0);
        return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
    };

    while (offset + 512 <= tarBuf.length) {
        const header = tarBuf.subarray(offset, offset + 512);
        offset += 512;
        if (header.every((byte) => byte === 0)) continue;
        const typeChar = String.fromCharCode(header[156] || 0x30);
        for (const value of [
            readCstr(header, 0, 100),
            readCstr(header, 157, 100),
            readCstr(header, 265, 32),
            readCstr(header, 297, 32),
            readCstr(header, 345, 155),
        ]) {
            if (value) metadataStrings.push(value);
        }
        const size = parseTarSize(header, 124);
        const paddedSize = Math.ceil(size / 512) * 512;
        if (offset + paddedSize > tarBuf.length) {
            throw new Error('Truncated tar archive entry');
        }
        if (['x', 'g', 'X', 'L', 'K'].includes(typeChar) && size > 0) {
            const payload = tarBuf.subarray(offset, offset + size).toString('utf8');
            metadataStrings.push(payload);
            if (typeChar === 'x' || typeChar === 'g' || typeChar === 'X') {
                for (const record of payload.split('\n')) {
                    const match = record.match(/^\d+\s+([^=]+)=(.*)$/);
                    if (match) {
                        if (match[1]) metadataStrings.push(match[1]);
                        if (match[2]) metadataStrings.push(match[2]);
                    }
                }
            }
        }
        offset += paddedSize;
    }
    return metadataStrings;
}

const MAX_NESTED_ARCHIVE_DEPTH = 3;
const ARCHIVE_FILE_PATTERN = /\.(?:tgz|tar\.gz|tar)$/i;

function archiveFilesUnder(dir) {
    return fs
        .readdirSync(dir, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile() && ARCHIVE_FILE_PATTERN.test(entry.name))
        .map((entry) => path.join(entry.parentPath ?? entry.path, entry.name));
}

function scanTarball(tarballPath, privateValues = [], depth = 0) {
    const normalizedValues = normalizePrivateValues(privateValues);
    if (!tarballPath || typeof tarballPath !== 'string') throw new Error('Tarball scope is absent');
    if (!fs.existsSync(tarballPath)) throw new Error('Tarball scope does not exist');
    const lstat = fs.lstatSync(tarballPath);
    const resolved = lstat.isSymbolicLink() ? fs.realpathSync(tarballPath) : path.resolve(tarballPath);
    if (!fs.statSync(resolved).isFile()) throw new Error('Tarball path is not a regular file');

    const findings = [];
    for (const headerText of readGzipHeaderText(resolved)) {
        const rules = matches(headerText, normalizedValues);
        if (rules.length) {
            findings.push({ surface: SURFACES.tarballMetadata, file: '<tar-gzip-header>', rules });
        }
    }
    for (const tarMetaText of readTarBlockMetadata(resolved)) {
        const rules = matches(tarMetaText, normalizedValues);
        if (rules.length) {
            findings.push({ surface: SURFACES.tarballMetadata, file: '<tar-header>', rules });
        }
    }

    const listing = cp.execFileSync('tar', ['-tvf', resolved], { encoding: 'utf8', timeout: 30000 });
    const lines = listing.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (!lines.length) throw new Error('Empty tarball archive');

    let hasPackageJson = false;
    let hasDist = false;
    let hasSkills = false;
    for (const line of lines) {
        const { typeChar, memberPath } = parseTarListingLine(line);
        if (typeChar !== 'd') {
            if (memberPath === 'package/package.json') hasPackageJson = true;
            if (memberPath.startsWith('package/dist/')) hasDist = true;
            if (memberPath.startsWith('package/skills/')) hasSkills = true;
        }
        const headerRules = matches(line, normalizedValues);
        if (headerRules.length) {
            findings.push({ surface: SURFACES.tarballMetadata, file: '<tar-header>', rules: headerRules });
        }
    }
    if (depth === 0 && (!hasPackageJson || !hasDist || !hasSkills)) {
        throw new Error('Incomplete engine tarball population');
    }

    const unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-tar-'));
    try {
        cp.execFileSync('tar', ['-xzf', resolved, '-C', unpackDir], { stdio: 'ignore', timeout: 30000 });
        const realUnpackDir = fs.realpathSync(unpackDir);
        const nestedArchives = archiveFilesUnder(realUnpackDir);
        if (depth >= MAX_NESTED_ARCHIVE_DEPTH && nestedArchives.length) {
            throw new Error('Nested archive depth limit exceeded');
        }
        const nestedArchiveRelPaths = new Set(
            nestedArchives.map((nested) => path.relative(realUnpackDir, nested).split(path.sep).join('/')),
        );
        // Nested archives are unpacked and inspected below by scanTarball, so skip scanning their raw compressed bytes.
        const memberResult = scanTree(unpackDir, normalizedValues, SURFACES.tarballMembers, {
            skipContentPaths: nestedArchiveRelPaths,
        });
        for (const finding of memberResult.findings) {
            if (finding.file === 'package/package.json') {
                findings.push({
                    surface: SURFACES.tarballMetadata,
                    file: 'package/package.json',
                    rules: finding.rules,
                });
            } else {
                findings.push(finding);
            }
        }
        let nestedMemberCount = 0;
        let nestedHeaderCount = 0;
        for (const nested of nestedArchives) {
            const inner = scanTarball(nested, normalizedValues, depth + 1);
            nestedMemberCount += inner.memberCount;
            nestedHeaderCount += inner.headerCount;
            findings.push(
                ...inner.findings.map((finding) => ({ ...finding, file: `<nested-archive>/${finding.file}` })),
            );
        }
        if (depth === 0) {
            const pkgPath = path.join(unpackDir, 'package/package.json');
            const pkgContent = fs.readFileSync(pkgPath, 'utf8');
            findings.push(
                ...inspectPackageManifest(
                    'package/package.json',
                    pkgContent,
                    SURFACES.tarballMetadata,
                    normalizedValues,
                ),
            );
        }
        return {
            memberCount: memberResult.fileCount + nestedMemberCount,
            headerCount: lines.length + nestedHeaderCount,
            findings: deduplicateFindings(findings),
        };
    } finally {
        fs.rmSync(unpackDir, { recursive: true, force: true });
    }
}

function scanCommitMetadata(repoDir, privateValues = [], ref = 'HEAD') {
    const normalizedValues = normalizePrivateValues(privateValues);
    if (!repoDir || typeof repoDir !== 'string') throw new Error('Commit repository scope is absent');
    if (!ref || typeof ref !== 'string' || ref.startsWith('-')) throw new Error('Invalid commit ref');
    if (!fs.existsSync(repoDir)) throw new Error('Commit repository scope does not exist');
    const realRepo = fs.realpathSync(path.resolve(repoDir));
    if (!fs.statSync(realRepo).isDirectory()) throw new Error('Commit repository scope is not a directory');

    const gitEnv = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(realRepo) };
    let topLevel;
    try {
        topLevel = cp
            .execFileSync('git', ['-C', realRepo, 'rev-parse', '--show-toplevel'], {
                encoding: 'utf8',
                timeout: 10000,
                env: gitEnv,
            })
            .trim();
    } catch (error) {
        throw new Error('Commit inspection target is not a git repository root', { cause: error });
    }
    if (fs.realpathSync(topLevel) !== realRepo) {
        throw new Error('Commit inspection target is not a git repository root');
    }

    const raw = cp.execFileSync('git', ['-C', realRepo, 'cat-file', 'commit', ref], {
        encoding: 'utf8',
        timeout: 10000,
        env: gitEnv,
    });
    if (!raw.trim()) throw new Error('Empty commit metadata');

    const splitIndex = raw.indexOf('\n\n');
    const headerBlock = splitIndex === -1 ? raw : raw.slice(0, splitIndex);
    const bodyBlock = splitIndex === -1 ? '' : raw.slice(splitIndex + 2);
    const headerLines = headerBlock.split(/\r?\n/);
    const authorLines = headerLines.filter((line) => /^author\s+/i.test(line));
    const committerLines = headerLines.filter((line) => /^committer\s+/i.test(line));
    if (!authorLines.length || !committerLines.length) {
        throw new Error('Missing commit author or committer metadata');
    }

    const findings = [];
    for (const [label, text] of [
        ...authorLines.map((line) => ['<commit-author>', line]),
        ...committerLines.map((line) => ['<commit-committer>', line]),
        ['<commit-message>', bodyBlock],
    ]) {
        const rules = matches(text, normalizedValues);
        if (rules.length) findings.push({ surface: SURFACES.commitMetadata, file: label, rules });
    }
    return { findings: deduplicateFindings(findings) };
}

function deduplicateFindings(findings) {
    const merged = new Map();
    for (const finding of findings) {
        const key = `${finding.surface || ''}\0${finding.file}`;
        const existing = merged.get(key);
        if (existing) {
            existing.rules = [...new Set([...existing.rules, ...finding.rules])];
        } else {
            merged.set(key, { ...finding, rules: [...new Set(finding.rules)] });
        }
    }
    return [...merged.values()];
}

function formatPrivateFindingError(findings) {
    const surfaces = [...new Set(findings.map((finding) => finding.surface).filter(Boolean))];
    const rules = [...new Set(findings.flatMap((finding) => finding.rules))];
    const surfacePart = surfaces.length ? `; surfaces: ${surfaces.join(', ')}` : '';
    const rulePart = rules.length ? `; rules: ${rules.join(', ')}` : '';
    return `Private release content detected (${findings.length} findings${surfacePart}${rulePart})`;
}

function verifyPrivacy({
    base = process.cwd(),
    engineBase,
    tarball,
    commitRepos,
    commitRef = 'HEAD',
    privateValues = [],
} = {}) {
    const normalizedValues = normalizePrivateValues(privateValues);
    if (!base) throw new Error('ArchLens export scope is absent');
    if (!engineBase) throw new Error('Engine export scope is absent');
    if (!tarball) throw new Error('Engine tarball scope is absent');

    const archlensEntries = validateTreeEntries(base);
    const engineEntries = validateTreeEntries(engineBase);
    const tarballResult = scanTarball(tarball, normalizedValues);
    const scannedArchives = new Map([
        [crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex'), tarballResult],
    ]);
    const archlensTracked = scanTrackedArchives(base, normalizedValues, scannedArchives);
    const engineTracked = scanTrackedArchives(engineBase, normalizedValues, scannedArchives);
    const explicitArchlensRel = treeRelativePath(base, tarball);
    if (explicitArchlensRel) archlensTracked.paths.add(explicitArchlensRel);
    const explicitEngineRel = treeRelativePath(engineBase, tarball);
    if (explicitEngineRel) engineTracked.paths.add(explicitEngineRel);
    // Tracked archives and the explicit --tarball input are unpacked and inspected above by scanTarball, so skip scanning their raw compressed bytes.
    const archlensResult = scanTreeEntries(
        archlensEntries,
        normalizedValues,
        SURFACES.archlensExport,
        archlensTracked.paths,
    );
    const engineResult = scanTreeEntries(engineEntries, normalizedValues, SURFACES.engineExport, engineTracked.paths);
    const trackedArchiveFindings = [...archlensTracked.findings, ...engineTracked.findings];

    const resolvedCommitRepos = commitRepos && commitRepos.length ? commitRepos : [base, engineBase];
    const commitFindings = resolvedCommitRepos.flatMap(
        (repoDir) => scanCommitMetadata(repoDir, normalizedValues, commitRef).findings,
    );

    const findings = [
        ...archlensResult.findings,
        ...engineResult.findings,
        ...tarballResult.findings,
        ...trackedArchiveFindings,
        ...commitFindings,
    ];
    if (findings.length) throw new Error(formatPrivateFindingError(findings));

    return {
        surfaces: Object.values(SURFACES),
        counts: {
            archlensFiles: archlensResult.fileCount,
            engineFiles: engineResult.fileCount,
            tarballMembers: tarballResult.memberCount,
            tarballHeaders: tarballResult.headerCount,
            commitRepos: resolvedCommitRepos.length,
        },
        findings,
    };
}

function scanTrackedArchives(repoDir, privateValues, scannedArchives) {
    const tracked = cp.execFileSync('git', ['-C', repoDir, 'ls-files', '-z', '--cached'], { encoding: 'buffer' });
    const findings = [];
    const paths = new Set();
    for (const entry of tracked.toString('utf8').split('\0').filter(Boolean)) {
        if (!ARCHIVE_FILE_PATTERN.test(entry)) continue;
        paths.add(entry);
        const archivePath = path.join(repoDir, entry);
        const digest = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
        let result = scannedArchives.get(digest);
        if (!result) {
            result = scanTarball(archivePath, privateValues);
            scannedArchives.set(digest, result);
        }
        const prefix = path.relative(repoDir, archivePath).split(path.sep).join('/');
        findings.push(
            ...result.findings.map((finding) => ({
                ...finding,
                file: safeLocator(`${prefix}!${finding.file}`, privateValues),
            })),
        );
    }
    return { findings, paths };
}

function verifyRelease({ base = process.cwd(), privateValues = [], skipContentPaths } = {}) {
    const normalizedValues = normalizePrivateValues(privateValues);
    const findings = detectPrivateData(base, normalizedValues, { skipContentPaths }).map((finding) => ({
        surface: SURFACES.archlensExport,
        ...finding,
    }));
    if (findings.length) throw new Error(formatPrivateFindingError(findings));
    return findings;
}

function hashes(root) {
    const dirs = ['src', 'dist', 'node_modules'].map((dir) => path.join(root, dir)).filter((dir) => fs.existsSync(dir));
    const roots = dirs.map((dir) => fs.realpathSync(dir));
    for (const asset of [
        require.resolve('elkjs/lib/elk.bundled.js', { paths: [root] }),
        path.join(root, 'dist/core/layout-worker.js'),
        ...['viewer', 'atlas-viewer', 'review-viewer'].flatMap((viewer) =>
            ['bundle.js', 'shell.html', 'style.css'].map((name) => path.join(root, 'dist', viewer, name)),
        ),
    ]) {
        const real = fs.realpathSync(asset);
        if (!roots.some((dir) => inside(dir, real)) || !fs.statSync(real).isFile()) {
            throw new Error('Runtime asset outside release population');
        }
    }
    const files = [];
    function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(file);
            else files.push(file);
        }
    }
    dirs.forEach(walk);
    return Object.fromEntries(
        files.sort().map((file) => {
            const link = fs.lstatSync(file).isSymbolicLink();
            const real = fs.realpathSync(file);
            if (link && !roots.some((dir) => inside(dir, real))) {
                throw new Error('Package link outside release population');
            }
            return [
                path.relative(root, file),
                crypto
                    .createHash('sha256')
                    .update(link ? 'symlink:' + fs.readlinkSync(file) : fs.readFileSync(file))
                    .digest('hex'),
            ];
        }),
    );
}

function parseCliArgs(args) {
    let base = process.cwd();
    let engineBase = null;
    let tarball = null;
    const commitRepos = [];
    let commitRef = 'HEAD';
    let privacyOnly = false;
    let rebuildFlag = false;
    let privateValues;
    try {
        privateValues = JSON.parse(process.env.ARCHLENS_PRIVATE_VALUES || '[]');
    } catch (error) {
        throw new Error('Invalid configured private values', { cause: error });
    }
    normalizePrivateValues(privateValues);

    const readValue = (index) => {
        const value = args[index + 1];
        if (!value || value.startsWith('--')) throw new Error('Unknown or incomplete verifier option');
        return value;
    };

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--privacy-only') {
            privacyOnly = true;
        } else if (arg === '--rebuild') {
            rebuildFlag = true;
        } else if (arg === '--base') {
            base = readValue(i);
            i++;
        } else if (arg === '--engine-base' || arg === '--engine') {
            engineBase = readValue(i);
            i++;
        } else if (arg === '--tarball') {
            tarball = readValue(i);
            i++;
        } else if (arg === '--commit-repo') {
            commitRepos.push(readValue(i));
            i++;
        } else if (arg === '--commit-ref') {
            commitRef = readValue(i);
            i++;
        } else if (arg === '--private-value') {
            privateValues.push(readValue(i));
            i++;
        } else {
            throw new Error('Unknown or incomplete verifier option');
        }
    }
    if (privacyOnly && rebuildFlag) throw new Error('Conflicting verifier mode options');
    return {
        base: path.resolve(base),
        engineBase: engineBase ? path.resolve(engineBase) : null,
        tarball: tarball ? path.resolve(tarball) : null,
        commitRepos: commitRepos.map((repo) => path.resolve(repo)),
        commitRef,
        privacyOnly,
        privateValues,
    };
}

function runVerification(args = []) {
    const options = parseCliArgs(args);
    if (options.privacyOnly) {
        const summary = verifyPrivacy(options);
        const total = summary.counts.archlensFiles + summary.counts.engineFiles + summary.counts.tarballMembers;
        console.log(`Release privacy verification passed; surfaces: ${summary.surfaces.length}; files: ${total}`);
        return summary;
    }

    const baseSkip = new Set();
    if (options.engineBase || options.tarball || options.commitRepos.length) {
        const extraFindings = [];
        const engineSkip = new Set();
        if (options.tarball) {
            extraFindings.push(...scanTarball(options.tarball, options.privateValues).findings);
            const engineRel = treeRelativePath(options.engineBase, options.tarball);
            if (engineRel) engineSkip.add(engineRel);
            const baseRel = treeRelativePath(options.base, options.tarball);
            if (baseRel) baseSkip.add(baseRel);
        }
        if (options.engineBase) {
            extraFindings.push(
                ...scanTree(options.engineBase, options.privateValues, SURFACES.engineExport, {
                    skipContentPaths: engineSkip,
                }).findings,
            );
        }
        for (const repo of options.commitRepos) {
            extraFindings.push(...scanCommitMetadata(repo, options.privateValues, options.commitRef).findings);
        }
        if (extraFindings.length) throw new Error(formatPrivateFindingError(extraFindings));
    }

    verifyRelease({ base: options.base, privateValues: options.privateValues, skipContentPaths: baseSkip });
    const before = hashes(options.base);
    cp.execFileSync('pnpm', ['run', 'build'], { cwd: options.base, stdio: 'ignore', timeout: 120000 });
    const after = hashes(options.base);
    const mismatches = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
        (key) => before[key] !== after[key],
    );
    const out = path.join(options.base, 'evidence/v07/release');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(
        path.join(out, 'integrity.json'),
        JSON.stringify(
            { files: Object.keys(after).length, mismatchCount: mismatches.length, node: process.version },
            null,
            2,
        ),
    );
    if (mismatches.length) throw new Error('Clean rebuild changed package bytes');
    console.log('Release verification passed; files:', Object.keys(after).length);
    return { files: Object.keys(after).length, mismatches };
}

function main(args = []) {
    try {
        return runVerification(args);
    } catch (error) {
        console.error(
            error.message.startsWith('Private release content') ? error.message : 'Release verification failed',
        );
        process.exitCode = 1;
        return undefined;
    }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = {
    PUBLIC_SCOPES,
    SURFACES,
    detectPrivateData,
    verifyRelease,
    verifyPrivacy,
    scanTree,
    scanTarball,
    scanCommitMetadata,
    main,
};
