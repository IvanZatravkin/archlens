// @feature code-tags-and-map-linking

// The registered tags closest to a word that is not one of them.

const SUFFIXES = ['tion', 'ing', 'ed', 'es', 'er', 's'];
const STOP_WORDS = new Set([
    'a',
    'an',
    'the',
    'of',
    'in',
    'on',
    'to',
    'for',
    'and',
    'or',
    'by',
    'with',
    'from',
    'is',
    'are',
    'be',
    'as',
    'at',
]);

const normalize = (value) =>
    String(value ?? '')
        .toLowerCase()
        .trim();
const splitTokens = (value) =>
    normalize(value)
        .split(/[-_\s/]+|[^a-z0-9]+/)
        .filter(Boolean);
const countShared = (a, b) => [...a].reduce((n, s) => n + (b.has(s) ? 1 : 0), 0);

function stem(word) {
    const suffix = SUFFIXES.find((s) => word.endsWith(s) && word.length - s.length >= 3);
    const trimmed = suffix ? word.slice(0, -suffix.length) : word;
    // Collapse silent trailing "e" so "escape" and "escaping" share a stem.
    return trimmed.endsWith('e') && trimmed.length > 3 ? trimmed.slice(0, -1) : trimmed;
}

function levenshtein(a, b) {
    if (a === b || !a.length || !b.length) return a === b ? 0 : a.length || b.length;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const curr = [i];
        for (let j = 1; j <= b.length; j++) {
            curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        prev = curr;
    }
    return prev[b.length];
}

function scoreCandidateText(normQuery, normSlug, qSet, text, isAlias) {
    const normCand = normalize(text);
    const candSlug = normCand.replace(/[\s_]+/g, '-');
    if (normCand === normQuery || candSlug === normSlug) {
        return { score: 1.0, matchReason: isAlias ? 'alias' : 'exact' };
    }
    const cSet = new Set(splitTokens(text).map(stem));
    const shared = qSet.size && cSet.size ? countShared(qSet, cSet) : 0;
    if (shared > 0) {
        const ratio = shared / Math.max(qSet.size, cSet.size);
        const score = shared === qSet.size ? (shared === cSet.size ? 0.95 : 0.85 + 0.08 * ratio) : 0.55 + 0.25 * ratio;
        return { score, matchReason: 'stem' };
    }
    const [minLen, maxLen] = [Math.min(normSlug.length, candSlug.length), Math.max(normSlug.length, candSlug.length)];
    if (minLen >= 3) {
        if (candSlug.startsWith(normSlug) || normSlug.startsWith(candSlug)) {
            return { score: 0.85 + 0.05 * (minLen / maxLen), matchReason: 'prefix' };
        }
        if (candSlug.includes(normSlug) || normSlug.includes(candSlug)) {
            return { score: 0.7 + 0.1 * (minLen / maxLen), matchReason: 'substring' };
        }
    }
    const sim = maxLen > 0 ? 1 - levenshtein(normSlug, candSlug) / maxLen : 0;
    return sim >= 0.45 ? { score: sim * 0.8, matchReason: 'similar' } : null;
}

function scoreEntry(normQuery, normSlug, qSet, entry) {
    const hits = [entry.id, ...(entry.aliases ?? [])].map((text, idx) =>
        scoreCandidateText(normQuery, normSlug, qSet, text, idx > 0),
    );
    const descText = [entry.title, entry.description].filter(Boolean).join(' ');
    if (qSet.size && descText) {
        const descStems = new Set(
            splitTokens(descText)
                .filter((t) => !STOP_WORDS.has(t))
                .map(stem),
        );
        const overlap = countShared(qSet, descStems);
        if (overlap > 0) hits.push({ score: 0.65 * (overlap / qSet.size), matchReason: 'description' });
    }
    return hits.reduce((best, hit) => (hit && (!best || hit.score > best.score) ? hit : best), null);
}

// @topic code-tag-registry
export function suggestNearestTags(registry, dimension, wishedWord, options = {}) {
    const dimDef = registry?.dimensions?.[dimension];
    const normQuery = normalize(wishedWord);
    if (!dimDef || !normQuery) return [];
    const normSlug = normQuery.replace(/[\s_]+/g, '-');
    const qSet = new Set(splitTokens(normQuery).map(stem));
    return dimDef.entries
        .map((entry) => ({ entry, hit: scoreEntry(normQuery, normSlug, qSet, entry) }))
        .filter(({ hit }) => hit && hit.score >= 0.25)
        .map(({ entry, hit }) => ({
            id: entry.id,
            dimension,
            description: entry.description || entry.title || '',
            matchReason: hit.matchReason,
            score: Number(hit.score.toFixed(4)),
        }))
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
        .slice(0, Math.max(0, options.limit ?? 5));
}
