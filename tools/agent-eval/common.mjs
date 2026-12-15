import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = fs.realpathSync(path.resolve(import.meta.dirname, '../..'));

export function assertOutsideRepo(targetPath, label = 'path') {
    if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.trim().startsWith('-')) {
        throw new Error(`Missing or invalid ${label}: ${targetPath}`);
    }
    let cur = path.resolve(targetPath.trim());
    const tail = [];
    while (!fs.existsSync(cur) && path.dirname(cur) !== cur) {
        tail.unshift(path.basename(cur));
        cur = path.dirname(cur);
    }
    const resolved = path.join(fs.existsSync(cur) ? fs.realpathSync(cur) : cur, ...tail);
    let dir = resolved;
    while (true) {
        if (dir === REPO_ROOT || fs.existsSync(path.join(dir, '.git'))) {
            throw new Error(`Refusing ${label} inside repository: ${targetPath}`);
        }
        if (path.dirname(dir) === dir) return resolved;
        dir = path.dirname(dir);
    }
}

export function median(vals) {
    if (!vals.length) return 0;
    const s = [...vals].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function stripLinks(line) {
    const noCit = String(line ?? '').replace(/\((?:from|see|source)(?:[^()]|\([^)]*\))*\)/gi, '');
    const stripped = noCit.replace(/\[[^\]]*\]\([^)]*\)/g, '');
    return stripped.replace(/[{},\s]/g, '').length > 0 ? stripped : noCit.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
}

export function parseAnswers(text) {
    const out = {};
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const m = /^\s*\**Q?(\d+[ab]?)[.):]\**\s*(.*)/.exec(line);
        if (m && !(m[1] in out)) out[m[1]] = stripLinks(m[2]).trim();
    }
    return out;
}

export function cleanToken(raw, { stripSrc = false } = {}) {
    let t = String(raw ?? '')
        .trim()
        .replace(/^[`"']+|[`"']+$/g, '')
        .replace(/\/+$/, '')
        .trim();
    if (!t) return '';
    if (stripSrc && t.startsWith('src/') && t.length > 4) {
        t = t.slice(4);
    }
    return t;
}

export function splitDelimitedItems(raw) {
    return String(raw ?? '')
        .split(/\s*,\s*|\s+\band\b\s+/i)
        .map((s) => s.trim())
        .filter(Boolean);
}

/**
 * Extracts identifier/path tokens from free-form answer text without any per-round vocabulary.
 * Drops space-containing parenthetical prose like "(not cards/ui.txt)" while preserving "(root)" and "(files)".
 */
export function extractAnswerTokens(text, { stripSrc = false, keepFileArtifacts = false } = {}) {
    const cleaned = String(text ?? '')
        .replace(/\([^()]*\s[^()]*\)/g, ' ')
        .trim();
    if (!cleaned || /^(?:unknown|n\/a|none)$/i.test(cleaned)) return [];

    const braceMatch = /\{([^{}]+)\}/.exec(cleaned);
    const bracketMatch = /\[([^[\]]+)\]/.exec(cleaned);
    let rawItems;
    if (braceMatch) {
        rawItems = splitDelimitedItems(braceMatch[1]);
    } else if (bracketMatch) {
        rawItems = splitDelimitedItems(bracketMatch[1]);
    } else if (/[,;]|\s+(?:->|→|>)\s+/.test(cleaned)) {
        rawItems = cleaned
            .split(/\s*(?:,|;|->|→|>)\s*/)
            .map((s) => s.trim())
            .filter(Boolean);
    } else {
        const rx = /\(root\)|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.()-]+)*/g;
        const matches = cleaned.match(rx) ?? [];
        const stop = new Set(['in', 'folder', 'folders', 'and', 'or', 'the', 'is', 'are', 'from', 'see', 'to', 'of']);
        rawItems = matches.filter((m) => !stop.has(m.toLowerCase()));
    }

    const out = [];
    for (const item of rawItems) {
        const tok = cleanToken(item, { stripSrc });
        if (!tok) continue;
        if (!keepFileArtifacts && /^(?:cards\/|materials\/)|(?:\.txt|\.png|\.md)$/i.test(tok)) continue;
        out.push(tok);
    }
    return out;
}

export function parseIdSelector(spec) {
    if (!spec) return null;
    if (spec instanceof Set) return spec;
    const items = Array.isArray(spec) ? spec : String(spec).split(',');
    const set = new Set();
    for (const raw of items) {
        const part = String(raw).trim();
        if (!part) continue;
        const range = /^(\d+)-(\d+)$/.exec(part);
        if (range) {
            const lo = Number.parseInt(range[1], 10);
            const hi = Number.parseInt(range[2], 10);
            for (let i = Math.min(lo, hi); i <= Math.max(lo, hi); i++) set.add(String(i));
        } else {
            set.add(part.replace(/^Q/i, ''));
        }
    }
    return set;
}

export function parseWeightSpec(spec) {
    if (!spec) return null;
    if (typeof spec === 'object' && !Array.isArray(spec)) return spec;
    const map = {};
    for (const part of String(spec).split(',')) {
        const [k, v] = part.split('=').map((s) => s.trim());
        if (k && v !== undefined && Number.isFinite(Number(v))) {
            map[k.replace(/^Q/i, '')] = Number(v);
        }
    }
    return map;
}

export function matchWeight(id, weightsMap) {
    if (!weightsMap) return null;
    if (id in weightsMap) return weightsMap[id];
    for (const [pat, val] of Object.entries(weightsMap)) {
        if (pat.startsWith('*') && id.endsWith(pat.slice(1))) return val;
    }
    return null;
}

/**
 * Parses a JSON object or array from model output that may include markdown fences or surrounding prose.
 * Returns null instead of throwing on malformed JSON or brace-containing prose.
 */
export function tryParseJsonBlock(text) {
    const raw = String(text ?? '').trim();
    if (!raw) return null;
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
    const candidate = fence ? fence[1].trim() : raw;
    try {
        return JSON.parse(candidate);
    } catch {
        // Scan balanced {...} or [...] spans so prose with stray braces does not throw.
        for (let i = 0; i < candidate.length; i++) {
            const open = candidate[i];
            if (open !== '{' && open !== '[') continue;
            const close = open === '{' ? '}' : ']';
            let depth = 0;
            let inStr = false;
            let escaped = false;
            for (let j = i; j < candidate.length; j++) {
                const ch = candidate[j];
                if (inStr) {
                    if (escaped) escaped = false;
                    else if (ch === '\\') escaped = true;
                    else if (ch === '"') inStr = false;
                    continue;
                }
                if (ch === '"') inStr = true;
                else if (ch === open) depth++;
                else if (ch === close) {
                    depth--;
                    if (depth === 0) {
                        try {
                            return JSON.parse(candidate.slice(i, j + 1));
                        } catch {
                            break;
                        }
                    }
                }
            }
        }
        return null;
    }
}
