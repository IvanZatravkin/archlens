import fs from 'node:fs';
import path from 'node:path';
import { assertOutsideRepo, matchWeight, parseIdSelector, parseWeightSpec } from './common.mjs';
import { buildSpecFromFields } from './question-spec.mjs';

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
