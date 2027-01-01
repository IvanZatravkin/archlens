const { compareBytes, fail } = require('./rust-text.cjs');

const LICENSE_TEXT_CHECKS = new Map([
    ['MIT', (name, text) => /\bmit\b/i.test(name) || /permission is hereby granted,\s*free of charge/i.test(text)],
    ['MIT-0', (name, text) => /\bmit[-_]?0\b/i.test(name) || /mit no attribution/i.test(text)],
    [
        'Apache-2.0',
        (name, text) => /\bapache\b/i.test(name) || (/apache license/i.test(text) && /version 2\.0/i.test(text)),
    ],
    [
        'Apache-2.0 WITH LLVM-exception',
        (name, text) =>
            (/\bapache\b/i.test(name) || (/apache license/i.test(text) && /version 2\.0/i.test(text))) &&
            (/\bllvm\b/i.test(name) || /llvm exception/i.test(text)),
    ],
    [
        'BSD-2-Clause',
        (name, text) => /\bbsd\b/i.test(name) || /redistribution and use in source and binary forms/i.test(text),
    ],
    [
        'BSD-3-Clause',
        (name, text) => /\bbsd\b/i.test(name) || /redistribution and use in source and binary forms/i.test(text),
    ],
    [
        '0BSD',
        (name, text) =>
            /\b0bsd\b/i.test(name) ||
            /permission to use,\s*copy,\s*modify,\s*and\/or distribute this software for any purpose/i.test(text),
    ],
    [
        'ISC',
        (name, text) =>
            /\bisc\b/i.test(name) ||
            /permission to use,\s*copy,\s*modify,\s*and(?:\/or)? distribute this software for any purpose/i.test(text),
    ],
    ['Zlib', (name, text) => /\bzlib\b/i.test(name) || /this software is provided 'as-is'/i.test(text)],
    ['Unicode-3.0', (name, text) => /\bunicode\b/i.test(name) || (/unicode/i.test(text) && /data files/i.test(text))],
    [
        'Unicode-DFS-2016',
        (name, text) => /\bunicode\b/i.test(name) || (/unicode/i.test(text) && /data files/i.test(text)),
    ],
    ['CC0-1.0', (name, text) => /\bcc0\b/i.test(name) || /cc0 1\.0|creative commons zero/i.test(text)],
    [
        'Unlicense',
        (name, text) =>
            /\bunlicense\b/i.test(name) || /free and unencumbered software released into the public domain/i.test(text),
    ],
    ['BSL-1.0', (name, text) => /\bbsl\b/i.test(name) || /boost software license/i.test(text)],
]);

const PERMITTED_CRATE_LICENSES = new Set([
    'MIT',
    'MIT-0',
    'Apache-2.0',
    'Apache-2.0 WITH LLVM-exception',
    'BSD-2-Clause',
    'BSD-3-Clause',
    '0BSD',
    'ISC',
    'Zlib',
    'Unicode-3.0',
    'Unicode-DFS-2016',
    'CC0-1.0',
    'Unlicense',
    'BSL-1.0',
]);
const LICENSE_CHOICE_ORDER = new Map([
    ['MIT', 0],
    ['Apache-2.0', 1],
    ['Apache-2.0 WITH LLVM-exception', 2],
    ['MIT-0', 3],
]);
// Private package identifiers are never embedded here; supply them via ARCHLENS_STALE_PACKAGES or ARCHLENS_PRIVATE_WORDLIST.

function tokenizeSpdx(expression) {
    const tokens = [];
    let i = 0;
    while (i < expression.length) {
        const ch = expression[i];
        if (/\s/.test(ch)) {
            i += 1;
        } else if (ch === '(' || ch === ')') {
            tokens.push({ type: ch, value: ch });
            i += 1;
        } else if (ch === '/') {
            tokens.push({ type: 'OR', value: '/' });
            i += 1;
        } else {
            const start = i;
            while (i < expression.length && !/[\s()/]/.test(expression[i])) i += 1;
            const value = expression.slice(start, i);
            if (!/^[A-Za-z0-9.+-]+$/.test(value)) {
                fail(`Invalid token "${value}" in SPDX license expression "${expression}"`);
            }
            if (value === 'AND' || value === 'OR' || value === 'WITH') {
                tokens.push({ type: value, value });
            } else {
                tokens.push({ type: 'ID', value });
            }
        }
    }
    return tokens;
}

function licenseRank(selected) {
    let worst = 0;
    for (const id of selected) {
        const rank = LICENSE_CHOICE_ORDER.get(id) ?? 4;
        if (rank > worst) worst = rank;
    }
    return worst;
}

function evaluateSpdxExpression(expression, permitted = PERMITTED_CRATE_LICENSES) {
    if (typeof expression !== 'string' || !expression.trim()) {
        return {
            ok: false,
            error: 'missing or empty license expression',
            unpermitted: [],
            selected: [],
            hasChoice: false,
        };
    }
    let tokens;
    try {
        tokens = tokenizeSpdx(expression.trim());
    } catch (error) {
        return { ok: false, error: error.message, unpermitted: [], selected: [], hasChoice: false };
    }
    let pos = 0;
    let hasChoice = false;
    const unpermitted = new Set();

    function peek() {
        return tokens[pos] ?? null;
    }

    function parseOr() {
        let best = parseAnd();
        while (peek()?.type === 'OR') {
            hasChoice = true;
            pos += 1;
            const right = parseAnd();
            if (!best) best = right;
            else if (right) {
                const bestRank = licenseRank(best);
                const rightRank = licenseRank(right);
                if (rightRank < bestRank || (rightRank === bestRank && right.length < best.length)) {
                    best = right;
                }
            }
        }
        return best;
    }

    function parseAnd() {
        let left = parsePrimary();
        while (peek()?.type === 'AND') {
            pos += 1;
            const right = parsePrimary();
            left = left && right ? [...new Set([...left, ...right])] : null;
        }
        return left;
    }

    function parsePrimary() {
        const token = peek();
        if (!token) fail(`Unexpected end of SPDX license expression "${expression}"`);
        if (token.type === '(') {
            pos += 1;
            const value = parseOr();
            if (peek()?.type !== ')') fail(`Unclosed "(" in SPDX license expression "${expression}"`);
            pos += 1;
            return value;
        }
        if (token.type !== 'ID') {
            fail(`Unexpected "${token.value}" in SPDX license expression "${expression}"`);
        }
        pos += 1;
        let id = token.value;
        if (peek()?.type === 'WITH') {
            pos += 1;
            const exception = peek();
            if (exception?.type !== 'ID') {
                fail(`Expected exception identifier after WITH in "${expression}"`);
            }
            pos += 1;
            id = `${id} WITH ${exception.value}`;
        }
        if (!permitted.has(id)) {
            unpermitted.add(id);
            return null;
        }
        return [id];
    }

    try {
        const selected = parseOr();
        if (pos !== tokens.length) {
            return {
                ok: false,
                error: `unexpected "${tokens[pos].value}" in SPDX license expression "${expression}"`,
                unpermitted: [...unpermitted].sort(compareBytes),
                selected: [],
                hasChoice,
            };
        }
        const ok = selected !== null;
        return {
            ok,
            error: ok ? null : `disallowed license "${expression}"`,
            unpermitted: [...unpermitted].sort(compareBytes),
            selected: ok ? selected : [],
            hasChoice,
        };
    } catch (error) {
        return {
            ok: false,
            error: error.message,
            unpermitted: [...unpermitted].sort(compareBytes),
            selected: [],
            hasChoice,
        };
    }
}

function verifySelectedLicenseTexts(selectedIds, notices) {
    const licenseNotices = notices.filter((notice) => notice.isLicenseFile);
    const missing = [];
    for (const id of selectedIds) {
        const matcher = LICENSE_TEXT_CHECKS.get(id);
        const satisfied = matcher
            ? licenseNotices.some((notice) => matcher(notice.baseName, notice.content))
            : licenseNotices.length > 0;
        if (!satisfied) missing.push(id);
    }
    return missing;
}

module.exports = { LICENSE_TEXT_CHECKS, PERMITTED_CRATE_LICENSES, evaluateSpdxExpression, verifySelectedLicenseTexts };
