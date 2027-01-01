const fs = require('node:fs');
const path = require('node:path');

const BINARY_EXT_PATTERN = /\.(?:node|so|dylib|dll|exe|wasm|bin|ttf|otf|png|jpg|jpeg|webp)$/i;
const MAX_BINARY_SCAN_BYTES = 256 * 1024 * 1024;
// Control characters (including NUL) become newlines so word/path terminators match inside binary strings.
// oxlint-disable-next-line no-control-regex
const BINARY_CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g;
const MIN_ELF_TERM_LEN = 4;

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

// Clone URLs of the two public repositories are the only allowed occurrences of the owner handle, and a copyright line
// the only one of the author's name. Only these exact phrases are removed before matching.
function allowedPhrases(words) {
    const handle = words.authorHandle;
    return [
        // Named upstream authors that appear in shipped third-party notices.
        ...words.thirdPartyAllowlist.map((name) => new RegExp(name, 'gi')),
        new RegExp(`github\\.com/${handle}/(?:${words.publicRepos.join('|')})(?![\\w-])`, 'gi'),
        // The licence holder, in a copyright line only. The name anywhere else still matches.
        new RegExp(`(?:Copyright \\(c\\) \\d{4} |"copyrightHolder": ")(?:${words.authorFullName})(?![\\w-])`, 'g'),
    ];
}

let rulesCache = null;

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function activeRules() {
    const words = loadWordlist();
    if (rulesCache?.words !== words) {
        const longProjectNames = words.projectNames.filter((name) => name.length >= MIN_ELF_TERM_LEN);
        const elfProjectNameRule = longProjectNames.length
            ? new RegExp(`(?<![\\w])(?:${longProjectNames.join('|')})(?![\\w])`, 'i')
            : null;
        rulesCache = {
            words,
            rules: builtInRules(words),
            elfProjectNameRule,
            allowed: allowedPhrases(words),
        };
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
    const { rules, elfProjectNameRule, allowed } = activeRules();
    const text = allowed.reduce((value, phrase) => value.replace(phrase, ' '), input);
    const found = rules
        .filter(([name, rule]) => {
            // Known gap: names shorter than 4 chars are ignored in ELF binaries because machine code in .text
            // matches short tokens by chance. Everywhere else they are checked as whole words.
            if (name === 'project-name' && options.isElf) {
                return elfProjectNameRule ? elfProjectNameRule.test(text) : false;
            }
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
        if (!value) continue;
        let hit;
        if (value.length < MIN_ELF_TERM_LEN) {
            // Same ELF short-term gap as `project-name` above.
            if (options.isElf) continue;
            hit = options.isBinary
                ? new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(value)}(?![\\p{L}\\p{N}_])`, 'iu').test(text)
                : lower.includes(value.toLocaleLowerCase());
        } else {
            hit = lower.includes(value.toLocaleLowerCase());
        }
        if (hit) {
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

function isBinaryFile(filePath, relPath) {
    if (BINARY_EXT_PATTERN.test(relPath)) return true;
    const fd = fs.openSync(filePath, 'r');
    try {
        const probe = Buffer.allocUnsafe(8192);
        const bytesRead = fs.readSync(fd, probe, 0, probe.length, 0);
        const slice = probe.subarray(0, bytesRead);
        if (bytesRead >= 4 && slice[0] === 0x7f && slice[1] === 0x45 && slice[2] === 0x4c && slice[3] === 0x46) {
            return true;
        }
        return slice.includes(0);
    } finally {
        fs.closeSync(fd);
    }
}

function isElfBuffer(buf) {
    return buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
}

function matchBinaryFileRules(filePath, relPath, privateValues) {
    const found = new Set(matches(relPath, privateValues));
    const size = fs.statSync(filePath).size;
    if (size > MAX_BINARY_SCAN_BYTES) {
        throw new Error(
            `Binary file exceeds ${MAX_BINARY_SCAN_BYTES} byte scan limit: ${safeLocator(relPath, privateValues)}`,
        );
    }
    const buf = fs.readFileSync(filePath);
    const options = {
        isWasmBridge: path.posix.basename(relPath) === 'naga_bridge.wasm',
        isElf: isElfBuffer(buf),
        isBinary: true,
    };
    const views = [buf.toString('utf8')];
    for (const align of [0, 1]) {
        const usable = buf.length - align;
        if (usable < 2) continue;
        const end = align + usable - (usable % 2);
        views.push(buf.subarray(align, end).toString('utf16le'));
    }
    for (const raw of views) {
        const normalized = raw.replace(BINARY_CONTROL_CHARS, '\n');
        for (const rule of matches(normalized, privateValues, options)) found.add(rule);
    }
    return [...found];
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

module.exports = {
    deduplicateFindings,
    formatPrivateFindingError,
    isBinaryFile,
    loadWordlist,
    matchBinaryFileRules,
    matchEntryRules,
    matches,
    normalizePrivateValues,
    safeLocator,
};
