import { cleanToken, matchWeight, parseIdSelector, parseWeightSpec, splitDelimitedItems } from './common.mjs';

const MONTH_RE = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/i;

export function extractOrderedTokens(text, { stripSrc = false } = {}) {
    const cleaned = String(text ?? '')
        .replace(/\([^()]*\s[^()]*\)/g, ' ')
        .trim();
    if (!cleaned || /^(?:unknown|n\/a|none)$/i.test(cleaned)) return [];

    const bracketMatch = /\[([^[\]]+)\]/.exec(cleaned) ?? /\{([^{}]+)\}/.exec(cleaned);
    let rawItems;
    if (bracketMatch) {
        rawItems = bracketMatch[1]
            .split(/\s*(?:,|;|->|→|>)\s*/)
            .map((s) => s.trim())
            .filter(Boolean);
    } else if (/(?:^|\s)\d+[.)]\s+/.test(cleaned)) {
        rawItems = cleaned
            .split(/(?:^|\s)\d+[.)]\s+/)
            .map((s) => s.trim())
            .filter(Boolean);
    } else if (/[,;]|->|→|>/.test(cleaned)) {
        rawItems = cleaned
            .split(/\s*(?:,|;|->|→|>)\s*/)
            .map((s) => s.trim())
            .filter(Boolean);
    } else {
        rawItems = cleaned.split(/\s+/).filter(Boolean);
    }

    return rawItems
        .map((item) => cleanToken(item, { stripSrc }))
        .filter((tok) => tok && !/^(?:cards\/|materials\/)|(?:\.txt|\.png|\.md)$/i.test(tok));
}

export function parseNumberValue(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    const s = String(raw ?? '')
        .replace(/(?<=\d)[,\s](?=\d{3}\b)/g, '')
        .trim();
    const m = /-?\d+(?:\.\d+)?/.exec(s);
    return m ? Number(m[0]) : null;
}

export function inferQuestionSpec(rawExpected, id = '', defaults = {}) {
    const exp = String(rawExpected ?? '').trim();
    const exactSet = parseIdSelector(defaults.exact);
    const weightsMap = parseWeightSpec(defaults.weights);
    const surface = exactSet?.has(id) ? 'exact' : (defaults.surface ?? 'fuzzy');
    const weight = matchWeight(id, weightsMap) ?? defaults.weight ?? 1.0;
    const defaultTol = Number.isFinite(defaults.tolerance) ? defaults.tolerance : 0;
    const base = { id, surface, weight };

    const numTol = /^(-?\d+(?:\.\d+)?)\s*±\s*(\d+(?:\.\d+)?)(%)?$/.exec(exp);
    if (numTol) {
        return {
            ...base,
            type: 'number',
            expected: Number(numTol[1]),
            tolerance: Number(numTol[2]) / (numTol[3] ? 100 : 1),
            toleranceMode: numTol[3] ? 'rel' : 'abs',
        };
    }
    if (/^-?\d+(?:\.\d+)?$/.test(exp)) {
        return {
            ...base,
            type: 'number',
            expected: Number(exp),
            tolerance: defaultTol,
            toleranceMode: 'abs',
        };
    }
    if (/^(yes|no)$/i.test(exp)) {
        return { ...base, type: 'enum', expected: exp.toLowerCase(), choices: ['yes', 'no'], caseInsensitive: true };
    }
    if (/^[A-F]$/.test(exp)) {
        return {
            ...base,
            type: 'enum',
            expected: exp,
            choices: ['A', 'B', 'C', 'D', 'E', 'F'],
            caseInsensitive: false,
        };
    }
    if (MONTH_RE.test(exp)) {
        return {
            ...base,
            type: 'enum',
            expected: exp,
            choices: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
            caseInsensitive: true,
        };
    }
    const anyM = /^ANY\w*\{(.*)\}\s*k=(\d+)$/.exec(exp);
    if (anyM) {
        return {
            ...base,
            type: 'set',
            expected: splitDelimitedItems(anyM[1]).map((t) => cleanToken(t)),
            k: Number.parseInt(anyM[2], 10),
            partial: true,
        };
    }
    if (exp.startsWith('{') && exp.endsWith('}')) {
        return {
            ...base,
            type: 'set',
            expected: splitDelimitedItems(exp.slice(1, -1)).map((t) => cleanToken(t)),
            k: null,
            partial: true,
        };
    }
    if (exp.startsWith('[') && exp.endsWith(']')) {
        return {
            ...base,
            type: 'ranked_list',
            expected: exp
                .slice(1, -1)
                .split(/\s*(?:,|;|->|→|>)\s*/)
                .map((t) => cleanToken(t))
                .filter(Boolean),
            rankMode: 'exact',
        };
    }
    return { ...base, type: 'set', expected: [cleanToken(exp)], k: null, partial: false };
}

export function buildSpecFromFields(id, fields, defaults) {
    const inferred = inferQuestionSpec(fields.ans, id, defaults);
    const type = fields.type ?? inferred.type;
    const exactSet = parseIdSelector(defaults.exact);
    const weightsMap = parseWeightSpec(defaults.weights);
    const surface = fields.surface ?? (exactSet?.has(id) ? 'exact' : (defaults.surface ?? inferred.surface));
    const weight = fields.weight ?? matchWeight(id, weightsMap) ?? defaults.weight ?? inferred.weight;

    if (type === 'number') {
        const expected = typeof fields.expected === 'number' ? fields.expected : parseNumberValue(fields.ans);
        return {
            id,
            type: 'number',
            expected,
            tolerance: fields.tolerance ?? inferred.tolerance ?? defaults.tolerance ?? 0,
            toleranceMode: fields.toleranceMode ?? inferred.toleranceMode ?? 'abs',
            surface,
            weight,
            derive: fields.derive ?? null,
        };
    }
    if (type === 'enum') {
        return {
            id,
            type: 'enum',
            expected: String(fields.expected ?? fields.ans ?? '').trim(),
            choices: fields.choices ?? inferred.choices ?? null,
            caseInsensitive: fields.caseInsensitive ?? inferred.caseInsensitive ?? true,
            surface,
            weight,
            derive: fields.derive ?? null,
        };
    }
    if (type === 'ranked_list') {
        const expected = Array.isArray(fields.expected)
            ? fields.expected.map((t) => cleanToken(t))
            : extractOrderedTokens(fields.ans);
        return {
            id,
            type: 'ranked_list',
            expected,
            rankMode: fields.rankMode ?? inferred.rankMode ?? 'exact',
            surface,
            weight,
            derive: fields.derive ?? null,
        };
    }
    const anyMatch = /^ANY\w*\{(.*)\}\s*k=(\d+)$/.exec(String(fields.ans ?? '').trim());
    const expected = Array.isArray(fields.expected)
        ? fields.expected.map((t) => cleanToken(t))
        : anyMatch
          ? splitDelimitedItems(anyMatch[1]).map((t) => cleanToken(t))
          : fields.type === 'set'
            ? splitDelimitedItems(String(fields.ans ?? '').replace(/^\{|\}$/g, '')).map((t) => cleanToken(t))
            : inferred.type === 'set'
              ? inferred.expected
              : splitDelimitedItems(String(fields.ans ?? '').replace(/^\{|\}$/g, '')).map((t) => cleanToken(t));
    const defaultPartial =
        fields.type === 'set' || Array.isArray(fields.expected) ? expected.length > 1 : inferred.partial;
    return {
        id,
        type: 'set',
        expected,
        k: fields.k ?? (anyMatch ? Number.parseInt(anyMatch[2], 10) : inferred.k) ?? null,
        partial: fields.partial ?? defaultPartial,
        surface,
        weight,
        derive: fields.derive ?? null,
    };
}
