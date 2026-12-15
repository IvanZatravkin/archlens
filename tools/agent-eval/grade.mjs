#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
    assertOutsideRepo,
    cleanToken,
    extractAnswerTokens,
    matchWeight,
    median,
    parseAnswers,
    parseIdSelector,
    parseWeightSpec,
    splitDelimitedItems,
    stripLinks,
} from './common.mjs';

export { assertOutsideRepo, median, parseAnswers, stripLinks };

const MONTH_RE = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/i;

function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractOrderedTokens(text, { stripSrc = false } = {}) {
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

function parseNumberValue(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    const s = String(raw ?? '')
        .replace(/(?<=\d)[,\s](?=\d{3}\b)/g, '')
        .trim();
    const m = /-?\d+(?:\.\d+)?/.exec(s);
    return m ? Number(m[0]) : null;
}

function kendallScore(expList, gotList) {
    if (!expList.length || gotList.length !== expList.length) return 0;
    const expSet = new Set(expList);
    if (gotList.some((x) => !expSet.has(x)) || new Set(gotList).size !== expList.length) return 0;
    if (expList.length === 1) return Number(gotList[0] === expList[0]);
    const rank = new Map(expList.map((v, i) => [v, i]));
    let concordant = 0;
    let total = 0;
    for (let i = 0; i < gotList.length; i++) {
        for (let j = i + 1; j < gotList.length; j++) {
            total++;
            if (rank.get(gotList[i]) < rank.get(gotList[j])) concordant++;
        }
    }
    return total ? concordant / total : 1;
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

function parseTagOptions(tagStr, id, defaults) {
    const exactSet = parseIdSelector(defaults.exact);
    const weightsMap = parseWeightSpec(defaults.weights);
    const opts = {
        surface: exactSet?.has(id) ? 'exact' : (defaults.surface ?? 'fuzzy'),
        weight: matchWeight(id, weightsMap) ?? defaults.weight ?? 1.0,
        tolerance: Number.isFinite(defaults.tolerance) ? defaults.tolerance : 0,
        toleranceMode: 'abs',
    };
    if (!tagStr) return opts;
    for (const raw of tagStr.split(',')) {
        const part = raw.trim();
        if (!part) continue;
        if (part === 'fuzzy' || part === 'exact') {
            opts.surface = part;
        } else if (/^w\s*=\s*[\d.]+$/i.test(part)) {
            opts.weight = Number(part.split('=')[1]);
        } else if (/^number(?:\s*±\s*[\d.]+%?)?$/i.test(part)) {
            opts.type = 'number';
            const tm = /±\s*([\d.]+)(%)?/.exec(part);
            if (tm) {
                opts.tolerance = Number(tm[1]) / (tm[2] ? 100 : 1);
                opts.toleranceMode = tm[2] ? 'rel' : 'abs';
            }
        } else if (/^set(?:\((exact|partial)\))?$/i.test(part)) {
            opts.type = 'set';
            const m = /\((exact|partial)\)/i.exec(part);
            if (m) opts.partial = m[1].toLowerCase() === 'partial';
        } else if (/^ranked_list(?:\((exact|positional|kendall)\))?$/i.test(part)) {
            opts.type = 'ranked_list';
            const m = /\((exact|positional|kendall)\)/i.exec(part);
            if (m) opts.rankMode = m[1].toLowerCase();
        } else if (/^enum(?:\(([^)]+)\))?$/i.test(part)) {
            opts.type = 'enum';
            const m = /\(([^)]+)\)/.exec(part);
            if (m)
                opts.choices = m[1]
                    .split(/[|/]/)
                    .map((c) => c.trim())
                    .filter(Boolean);
        }
    }
    return opts;
}

function buildSpecFromFields(id, fields, defaults) {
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

export function loadKey(text) {
    const out = {};
    let q = null;
    for (const raw of String(text).split(/\r?\n/)) {
        const line = raw.trim();
        const k = /^Q(\d+[ab]?)(?:\s*\[[^\]]*\])?:\s*(.+)$/.exec(line);
        if (k && !(k[1] in out)) {
            out[k[1]] = { ans: k[2].trim() };
            q = null;
            continue;
        }
        const m = /^##+\s*Q(\d+[ab]?)\b/.exec(line);
        if (m) {
            q = m[1];
            out[q] = out[q] ?? {};
        } else if (q && /^(?:\*\*)?Answer:(?:\*\*)?\s*(.+)$/i.test(line)) {
            out[q].ans = line.replace(/^(?:\*\*)?Answer:(?:\*\*)?\s*/i, '').trim();
        }
    }
    return out;
}

export function parseTypedKey(text, defaults = {}, format = 'md') {
    const trimmed = String(text ?? '').trim();
    if (format === 'json' || trimmed.startsWith('{') || trimmed.startsWith('[')) {
        const parsed = JSON.parse(trimmed);
        const meta = Array.isArray(parsed) ? {} : (parsed.meta ?? {});
        const mergedDefaults = {
            ...defaults,
            exact: defaults.exact ?? meta.exact,
            weights: defaults.weights ?? meta.weights,
            tolerance: defaults.tolerance ?? meta.tolerance,
            ref: defaults.ref ?? meta.refArm ?? meta.ref,
        };
        const rawEntries = Array.isArray(parsed)
            ? parsed.map((q) => [String(q.id), q])
            : Object.entries(parsed.questions ?? parsed);
        const questions = {};
        for (const [rawId, spec] of rawEntries) {
            if (rawId === 'meta') continue;
            const id = rawId.replace(/^Q/i, '');
            const ans = Array.isArray(spec.expected)
                ? spec.expected.join(', ')
                : String(spec.expected ?? spec.ans ?? '');
            questions[id] = buildSpecFromFields(id, { ...spec, ans }, mergedDefaults);
        }
        return { meta, questions };
    }

    const meta = {};
    const rawMap = {};
    let q = null;
    for (const raw of String(text).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (!q && !Object.keys(rawMap).length) {
            const hm = /^(Exact|Weights|Tolerance|Ref):\s*(.+)$/i.exec(line);
            if (hm) {
                const keyName = hm[1].toLowerCase();
                meta[keyName] = keyName === 'tolerance' ? Number(hm[2]) : hm[2].trim();
                continue;
            }
        }
        const inline = /^Q(\d+[ab]?)(?:\s*\[([^\]]+)\])?:\s*(.+)$/.exec(line);
        if (inline && !(inline[1] in rawMap)) {
            const id = inline[1];
            const tagOpts = parseTagOptions(inline[2], id, { ...meta, ...defaults });
            rawMap[id] = { ...tagOpts, ans: inline[3].trim() };
            q = null;
            continue;
        }
        const heading = /^##+\s*Q(\d+[ab]?)\b/.exec(line);
        if (heading) {
            q = heading[1];
            rawMap[q] = rawMap[q] ?? {};
            continue;
        }
        if (q) {
            const field =
                /^(?:\*\*)?(Type|Surface|Weight|Tolerance|Choices|Mode|Derive|Answer):(?:\*\*)?\s*(.+)$/i.exec(line);
            if (field) {
                const kName = field[1].toLowerCase();
                const val = field[2].trim();
                if (kName === 'answer') rawMap[q].ans = val;
                else if (kName === 'type') rawMap[q].type = val.toLowerCase();
                else if (kName === 'surface') rawMap[q].surface = val.toLowerCase();
                else if (kName === 'weight') rawMap[q].weight = Number(val);
                else if (kName === 'tolerance') {
                    const tm = /^([\d.]+)(%)?$/.exec(val);
                    if (tm) {
                        rawMap[q].tolerance = Number(tm[1]) / (tm[2] ? 100 : 1);
                        rawMap[q].toleranceMode = tm[2] ? 'rel' : 'abs';
                    }
                } else if (kName === 'choices') {
                    rawMap[q].choices = val.split(/\s*[,|/]\s*/).filter(Boolean);
                } else if (kName === 'mode') {
                    rawMap[q].rankMode = val.toLowerCase();
                } else if (kName === 'derive') {
                    rawMap[q].derive = JSON.parse(val);
                }
            }
        }
    }

    const mergedDefaults = {
        ...defaults,
        exact: defaults.exact ?? meta.exact,
        weights: defaults.weights ?? meta.weights,
        tolerance: defaults.tolerance ?? meta.tolerance,
    };
    const questions = {};
    for (const [id, fields] of Object.entries(rawMap)) {
        if (fields.ans === undefined && fields.expected === undefined) continue;
        questions[id] = buildSpecFromFields(id, fields, mergedDefaults);
    }
    return { meta, questions };
}

export function loadKeyFile(keysDir, view, defaults = {}) {
    const dir = assertOutsideRepo(keysDir, 'keys directory');
    const candidates = [
        `key-${view}.json`,
        `${view}.json`,
        'key.json',
        'keys.json',
        `key-${view}.md`,
        `${view}.md`,
        'key.md',
        'keys.md',
    ];
    const file = candidates.map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));
    if (!file) throw new Error(`Missing key file for view "${view}" in ${dir}`);
    const format = file.endsWith('.json') ? 'json' : 'md';
    return parseTypedKey(fs.readFileSync(file, 'utf8'), defaults, format);
}

export function scoreAnswer(specOrString, gotText, options = {}) {
    if (specOrString == null || typeof gotText !== 'string') return null;
    const spec = typeof specOrString === 'string' ? inferQuestionSpec(specOrString, '', options) : specOrString;
    const g = stripLinks(gotText).trim();
    if (!g || /^(?:unknown|n\/a|none)$/i.test(g)) return null;

    if (spec.type === 'number') {
        const gotNum = parseNumberValue(g);
        if (gotNum === null || !Number.isFinite(spec.expected)) return null;
        const tol = spec.tolerance ?? options.tolerance ?? 0;
        const diff = Math.abs(gotNum - spec.expected);
        const limit = spec.toleranceMode === 'rel' ? Math.abs(spec.expected) * tol : tol;
        return Number(diff <= limit + 1e-12);
    }

    if (spec.type === 'enum') {
        const ci = spec.caseInsensitive ?? true;
        const norm = (s) => (ci ? s.toLowerCase() : s).trim().replace(/[.,;:]+$/, '');
        const expNorm = norm(String(spec.expected));
        if (Array.isArray(spec.choices) && spec.choices.length > 0) {
            const matched = [];
            for (const c of spec.choices) {
                const boundary =
                    c.length === 1
                        ? new RegExp(`(?<![A-Za-z0-9_/.-])${escapeRegex(c)}(?![A-Za-z0-9_/.-])`, ci ? 'i' : '')
                        : new RegExp(`(?<![\\w/.-])${escapeRegex(c)}(?![\\w/.-])`, ci ? 'i' : '');
                if (boundary.test(g)) matched.push(norm(c));
            }
            const uniq = [...new Set(matched)];
            if (!uniq.length) return null;
            if (uniq.length > 1) return 0;
            return Number(uniq[0] === expNorm);
        }
        const gClean = norm(g.replace(/^[`"']+|[`"']+$/g, ''));
        if (!gClean) return null;
        if (gClean === expNorm) return 1;
        if (/^[A-Za-z0-9_-]+$/.test(gClean)) return 0;
        const wordRx = new RegExp(`(?<![\\w/.-])${escapeRegex(expNorm)}(?![\\w/.-])`, ci ? 'i' : '');
        return wordRx.test(gClean) ? 1 : 0;
    }

    const expectedItems = (Array.isArray(spec.expected) ? spec.expected : [String(spec.expected)]).filter(Boolean);
    const stripSrc = !expectedItems.some((x) => x.startsWith('src/'));

    if (spec.type === 'ranked_list') {
        const gotList = extractOrderedTokens(g, { stripSrc });
        if (!gotList.length) return null;
        const expList = expectedItems.map((t) => cleanToken(t, { stripSrc }));
        const mode = spec.rankMode ?? 'exact';
        if (mode === 'positional') {
            const denom = Math.max(gotList.length, expList.length);
            let hits = 0;
            for (let i = 0; i < Math.min(gotList.length, expList.length); i++) {
                if (gotList[i] === expList[i]) hits++;
            }
            return denom ? hits / denom : 0;
        }
        if (mode === 'kendall') return kendallScore(expList, gotList);
        return Number(gotList.length === expList.length && gotList.every((v, i) => v === expList[i]));
    }

    const gotTokens = extractAnswerTokens(g, { stripSrc });
    if (!gotTokens.length) return null;
    const gotSet = new Set(gotTokens);
    const wantSet = new Set(expectedItems.map((t) => cleanToken(t, { stripSrc })));

    if (spec.k != null) {
        const hits = [...gotSet].filter((x) => wantSet.has(x)).length;
        const wrong = gotSet.size - hits + Math.max(0, spec.k - hits);
        if (spec.partial) return wrong === 0 ? 1.0 : wrong === 1 ? 0.5 : 0.0;
        return Number(wrong === 0);
    }

    const wrong = [...gotSet].filter((x) => !wantSet.has(x)).length + [...wantSet].filter((x) => !gotSet.has(x)).length;
    if (spec.partial) return wrong === 0 ? 1.0 : wrong === 1 ? 0.5 : 0.0;
    return Number(wrong === 0);
}

function parseStem(stem) {
    const p = stem.split('-');
    const raw =
        p.length >= 3 && /^r\d+$/.test(p.at(-1))
            ? { h: p[0], arm: p.slice(1, -1).join('-') }
            : p.length === 2 && /^r\d+$/.test(p[1])
              ? { h: 'default', arm: p[0] }
              : p.length >= 2
                ? { h: p[0], arm: p.slice(1).join('-') }
                : { h: 'default', arm: stem };
    return { h: raw.h, arm: raw.arm === 'E' ? 'empty' : raw.arm };
}

function loadRoundConfig(roundDir) {
    const cfgPath = path.join(roundDir, 'round.json');
    if (!fs.existsSync(cfgPath)) return {};
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
}

export function gradeRound({ roundDir, runsDir, keysDir, outFile, exact, weights, tolerance, ref }) {
    const resolvedKeys = assertOutsideRepo(keysDir, 'keys directory');
    const resolvedRound = path.resolve(roundDir);
    const resolvedRuns = path.resolve(runsDir ?? path.join(resolvedRound, 'runs'));
    const roundCfg = loadRoundConfig(resolvedRound);
    const keyDefaults = {
        exact: exact ?? roundCfg.exact,
        weights: weights ?? roundCfg.weights,
        tolerance: tolerance ?? roundCfg.tolerance,
        ref: ref ?? roundCfg.refArm ?? roundCfg.ref,
    };

    const files = fs
        .readdirSync(resolvedRuns)
        .filter((f) => f.endsWith('.json') && f !== 'scores.json')
        .sort();
    const keys = new Map();
    const rows = [];
    const unparsed = [];
    let resolvedRef = keyDefaults.ref ?? null;

    for (const file of files) {
        const cell = path.basename(file, '.json');
        const { h, arm } = parseStem(cell);
        const d = JSON.parse(fs.readFileSync(path.join(resolvedRuns, file), 'utf8'));
        const u = d.usage ?? {};
        const input =
            d.input_tokens ??
            (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        const output = d.output_tokens ?? (u.output_tokens || 0);
        const thinking = d.thinking_tokens ?? u.thinking_tokens ?? u.output_tokens_details?.thinking_tokens ?? 0;
        const total = d.total_tokens ?? u.total_tokens ?? input + output;
        const ms = d.wall_seconds != null ? 1000 * d.wall_seconds : (d.duration_ms ?? 1000 * (d.duration_seconds || 0));
        const rec = {
            cell,
            h,
            arm,
            cost: d.cost_usd ?? d.total_cost_usd ?? null,
            ms,
            input,
            output,
            thinking,
            total,
            net_tokens: null,
            status: d.status ?? 'SUCCESS',
            fuzzy: null,
            exact: null,
            score: null,
        };
        if (arm !== 'empty') {
            if (!keys.has(h)) {
                const loaded = loadKeyFile(resolvedKeys, h, keyDefaults);
                keys.set(h, loaded);
                if (!resolvedRef && loaded.meta?.ref) resolvedRef = loaded.meta.ref;
                if (!resolvedRef && loaded.meta?.refArm) resolvedRef = loaded.meta.refArm;
            }
            const { questions } = keys.get(h);
            const ans = parseAnswers(d.answer ?? d.result ?? '');
            let fz = 0;
            let ex = 0;
            for (const [q, spec] of Object.entries(questions)) {
                const s = q in ans ? scoreAnswer(spec, ans[q]) : null;
                if (s === null) unparsed.push({ cell, question: q, got: (ans[q] ?? '<missing>').slice(0, 120) });
                const pts = spec.weight * (s ?? 0);
                if (spec.surface === 'exact') ex += pts;
                else fz += pts;
            }
            rec.fuzzy = fz;
            rec.exact = ex;
            rec.score = fz + ex;
        }
        rows.push(rec);
    }

    const summary = {};
    let refLabel = resolvedRef ?? 'R';
    for (const h of new Set(rows.map((r) => r.h))) {
        const emp = rows.filter((r) => r.h === h && r.arm === 'empty');
        const baseTok = emp.length ? median(emp.map((r) => r.total)) : 0;
        for (const r of rows.filter((x) => x.h === h)) r.net_tokens = r.arm === 'empty' ? 0 : r.total - baseTok;
        const qList = Object.values(keys.get(h)?.questions ?? {});
        const fzMax = qList.filter((q) => q.surface !== 'exact').reduce((a, q) => a + q.weight, 0);
        const exMax = qList.filter((q) => q.surface === 'exact').reduce((a, q) => a + q.weight, 0);
        const viewSumm = {};
        for (const arm of new Set(rows.filter((r) => r.h === h && r.arm !== 'empty').map((r) => r.arm))) {
            const cs = rows.filter((r) => r.h === h && r.arm === arm);
            const rawTot = median(cs.map((r) => r.total));
            const fuzzy = cs.reduce((a, r) => a + (r.fuzzy ?? 0), 0);
            const exactSum = cs.reduce((a, r) => a + (r.exact ?? 0), 0);
            viewSumm[arm] = {
                n: cs.length,
                score: fuzzy + exactSum,
                scoreMax: (fzMax + exMax) * cs.length,
                fuzzy,
                fuzzyMax: fzMax * cs.length,
                exact: exactSum,
                exactMax: exMax * cs.length,
                raw_tokens: rawTot,
                baseline_tokens: baseTok,
                baseline_missing: emp.length === 0,
                net_tokens: rawTot - baseTok,
                vs_R_pct: null,
                vs_R: '—',
                ref_arm: null,
                wall_seconds: median(cs.map((r) => r.ms)) / 1000,
            };
        }
        const chosenRefName =
            (resolvedRef && viewSumm[resolvedRef] ? resolvedRef : null) ??
            ['RF', 'RJ', 'R', 'raw'].find((name) => Boolean(viewSumm[name]));
        const refEntry = chosenRefName ? viewSumm[chosenRefName] : null;
        if (chosenRefName) refLabel = chosenRefName;
        for (const [arm, x] of Object.entries(viewSumm)) {
            x.ref_arm = chosenRefName ?? null;
            if (refEntry && refEntry.net_tokens > 0 && arm !== chosenRefName) {
                x.vs_R_pct = 100 * (x.net_tokens / refEntry.net_tokens - 1);
                const pct = Math.round(x.vs_R_pct);
                x.vs_R = `${pct >= 0 ? '+' : ''}${pct}%`;
            }
        }
        summary[h] = viewSumm;
    }

    const tableLines = [
        `| View | Arm | Fuzzy | Exact | Net tokens | vs ${refLabel} | Wall time |`,
        '|---|---|---|---|---|---|---|',
    ];
    for (const [h, viewSumm] of Object.entries(summary)) {
        for (const [arm, x] of Object.entries(viewSumm)) {
            tableLines.push(
                `| ${h} | ${arm} | ${x.fuzzy}/${x.fuzzyMax} | ${x.exact}/${x.exactMax} | ${Math.round(x.net_tokens).toLocaleString('en-US')} | ${x.vs_R} | ${x.wall_seconds.toFixed(1)} s |`,
            );
        }
    }

    if (outFile) {
        const out = assertOutsideRepo(outFile, 'scores output file');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify(rows, null, 1) + '\n');
    }
    return { rows, summary, unparsed, refArm: refLabel, table: tableLines.join('\n') };
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            round: { type: 'string' },
            runs: { type: 'string' },
            keys: { type: 'string' },
            out: { type: 'string' },
            'summary-out': { type: 'string' },
            exact: { type: 'string' },
            weights: { type: 'string' },
            tolerance: { type: 'string' },
            ref: { type: 'string' },
        },
    });
    const roundDir = values.round ?? process.cwd();
    const runsDir = values.runs ?? path.join(roundDir, 'runs');
    const res = gradeRound({
        roundDir,
        runsDir,
        keysDir: values.keys,
        outFile: values.out ?? path.join(runsDir, 'scores.json'),
        exact: values.exact,
        weights: values.weights,
        tolerance: values.tolerance !== undefined ? Number(values.tolerance) : undefined,
        ref: values.ref,
    });
    if (values['summary-out']) {
        const summaryOut = assertOutsideRepo(values['summary-out'], 'summary output file');
        fs.mkdirSync(path.dirname(summaryOut), { recursive: true });
        fs.writeFileSync(summaryOut, JSON.stringify({ refArm: res.refArm, summary: res.summary }, null, 2) + '\n');
    }
    console.log(res.table);
    console.log(`UNPARSED: ${res.unparsed.length}`);
    for (const u of res.unparsed) console.log(`  ${u.cell} q${u.question} ${JSON.stringify(u.got)}`);
}
