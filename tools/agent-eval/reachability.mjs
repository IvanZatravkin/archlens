#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertOutsideRepo, cleanToken } from './common.mjs';
import { loadKeyFile, scoreAnswer } from './grade.mjs';
import { discoverCellViews, discoverTextArms as discoverBuiltTextArms, resolveQuestionSpecs } from './cells.mjs';

function readTextFilesRecursive(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...readTextFilesRecursive(full));
        else if (entry.isFile() && /\.(txt|md|tsv|csv)$/i.test(entry.name)) {
            out.push({ name: entry.name, text: fs.readFileSync(full, 'utf8') });
        }
    }
    return out;
}

export function discoverTextArms(roundDir, view) {
    return discoverBuiltTextArms(roundDir, view).map(({ arm, file, cardsDir }) => ({ arm, files: [file], cardsDir }));
}

export function parseTextArmMaterial(armSpec) {
    const chunks = [];
    for (const f of armSpec.files ?? []) {
        if (fs.existsSync(f)) chunks.push({ name: path.basename(f), text: fs.readFileSync(f, 'utf8') });
    }
    if (armSpec.cardsDir && fs.existsSync(armSpec.cardsDir)) {
        chunks.push(...readTextFilesRecursive(armSpec.cardsDir));
    }
    const fullText = chunks.map((c) => c.text).join('\n');
    const tables = parseStructuredTables(fullText);
    const tokens = buildTokenSet(fullText);
    const numbers = buildNumberSet(fullText);
    return { fullText, tables, tokens, numbers };
}

function buildTokenSet(text) {
    const tokens = new Set();
    const rx = /\(root\)|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.()-]+)*/g;
    for (const m of text.matchAll(rx)) {
        const tok = cleanToken(m[0]);
        if (!tok) continue;
        tokens.add(tok);
        if (tok.startsWith('src/') && tok.length > 4) tokens.add(tok.slice(4));
        else if (tok !== '(root)') tokens.add(`src/${tok}`);
    }
    return tokens;
}

function buildNumberSet(text) {
    const nums = new Set();
    const cleaned = text.replace(/(?<=\d),(?=\d{3}\b)/g, '');
    for (const m of cleaned.matchAll(/-?\d+(?:\.\d+)?/g)) {
        nums.add(Number(m[0]));
    }
    return nums;
}

export function parseStructuredTables(text) {
    const tables = {};
    let currentSection = 'default';
    let currentHeaders = null;

    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('#')) {
            const secHdr = /^#\s*([a-zA-Z0-9_ -]+):\s*(.+)$/.exec(line);
            if (secHdr) {
                const secName = secHdr[1].trim().toLowerCase().replace(/\s+/g, '_');
                const cols = secHdr[2]
                    .split(',')
                    .map((c) => c.trim().split(/[\s(]/)[0])
                    .filter(Boolean);
                tables[secName] = tables[secName] ?? [];
                if (cols.length) currentHeaders = { secName, cols };
            }
            continue;
        }
        const sec = /^\[([^\]]+)\]$/.exec(line);
        if (sec) {
            currentSection = sec[1].trim().toLowerCase().replace(/\s+/g, '_');
            tables[currentSection] = tables[currentSection] ?? [];
            continue;
        }
        const cols = line.split('\t').map((c) => c.trim());
        if (cols.length >= 2) {
            const row = {};
            const hdr = currentHeaders?.secName === currentSection ? currentHeaders.cols : null;
            cols.forEach((val, idx) => {
                const num = /^-?\d+(?:\.\d+)?$/.test(val) ? Number(val) : val;
                row[`c${idx}`] = num;
                if (hdr?.[idx]) row[hdr[idx]] = num;
            });
            if (typeof cols[0] === 'string' && cols[0].includes('→')) {
                const [caller, callee] = cols[0].split(/\s*→\s*/);
                row.caller = caller;
                row.callee = callee;
            }
            tables[currentSection] = tables[currentSection] ?? [];
            tables[currentSection].push(row);
        }
    }
    return tables;
}

function matchesFilter(row, where) {
    if (!where) return true;
    for (const [k, cond] of Object.entries(where)) {
        const val = row[k];
        if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
            if ('eq' in cond && val !== cond.eq) return false;
            if ('neq' in cond && val === cond.neq) return false;
            if ('gt' in cond && !(Number(val) > cond.gt)) return false;
            if ('gte' in cond && !(Number(val) >= cond.gte)) return false;
            if ('lt' in cond && !(Number(val) < cond.lt)) return false;
            if ('lte' in cond && !(Number(val) <= cond.lte)) return false;
            if ('startsWith' in cond && !String(val ?? '').startsWith(cond.startsWith)) return false;
            if ('in' in cond && !cond.in.includes(val)) return false;
        } else if (val !== cond) {
            return false;
        }
    }
    return true;
}

export function evaluateDerive(derive, material) {
    const rows = material.tables[derive.table ?? 'default'];
    if (!rows) return { ok: false, reason: 'missing-table' };
    const filtered = rows.filter((r) => matchesFilter(r, derive.where));
    if (!filtered.length && !derive.allowEmpty) return { ok: false, reason: 'empty-filtered-rows' };

    const op = derive.op;
    if (op === 'count') return { ok: true, value: String(filtered.length) };
    if (op === 'sum') {
        const total = filtered.reduce((acc, r) => acc + Number(r[derive.field] ?? 0), 0);
        return { ok: true, value: String(derive.round ? Math.round(total) : total) };
    }
    if (op === 'max' || op === 'min') {
        const vals = filtered.map((r) => Number(r[derive.field]));
        const res = op === 'max' ? Math.max(...vals) : Math.min(...vals);
        return { ok: true, value: String(derive.round ? Math.round(res) : res) };
    }
    if (op === 'argmax' || op === 'argmin' || op === 'topk') {
        const grouped = new Map();
        for (const r of filtered) {
            const key = derive.groupBy ? String(r[derive.groupBy]) : String(r[derive.select]);
            const inc = derive.agg === 'count' ? 1 : Number(r[derive.field] ?? 0);
            grouped.set(key, (grouped.get(key) ?? 0) + inc);
        }
        const sorted = [...grouped.entries()].sort((a, b) => (op === 'argmin' ? a[1] - b[1] : b[1] - a[1]));
        if (!sorted.length) return { ok: false, reason: 'empty-group' };
        if (op === 'topk') {
            const k = derive.k ?? sorted.length;
            const items = sorted.slice(0, k).map(([id]) => id);
            return { ok: true, value: derive.ordered ? `[${items.join(', ')}]` : `{${items.join(', ')}}` };
        }
        return { ok: true, value: sorted[0][0] };
    }
    if (op === 'compare') {
        const sumSide = (w) =>
            rows.filter((r) => matchesFilter(r, w)).reduce((acc, r) => acc + Number(r[derive.field] ?? 1), 0);
        const a = sumSide(derive.a);
        const b = sumSide(derive.b);
        return { ok: true, value: a >= b ? (derive.aLabel ?? 'a') : (derive.bLabel ?? 'b') };
    }
    return { ok: false, reason: 'unsupported-derive-op' };
}

function checkQuestionReachability(spec, material, strictDerive = false) {
    if (spec.derive) {
        const derived = evaluateDerive(spec.derive, material);
        if (!derived.ok) {
            return { reachable: false, status: 'unreachable', method: 'derive', reason: derived.reason };
        }
        const score = scoreAnswer(spec, derived.value);
        if (score === 1) {
            return { reachable: true, status: 'proved', method: 'derive', reason: null };
        }
        return { reachable: false, status: 'unreachable', method: 'derive', reason: 'derivation-mismatch' };
    }

    if (spec.type === 'set' || spec.type === 'ranked_list') {
        const items = (Array.isArray(spec.expected) ? spec.expected : [String(spec.expected)]).filter(Boolean);
        const stripSrc = !items.some((x) => x.startsWith('src/'));
        const presentCount = items.filter((item) => {
            const norm = cleanToken(item, { stripSrc });
            return material.tokens.has(norm) || material.tokens.has(item);
        }).length;
        if (spec.k != null) {
            const ok = presentCount >= spec.k;
            return {
                reachable: ok,
                status: ok ? 'token-present' : 'unreachable',
                method: 'token-lookup',
                reason: ok ? null : 'insufficient-allowed-tokens',
            };
        }
        const ok = items.length > 0 && presentCount === items.length;
        return {
            reachable: ok,
            status: ok ? 'token-present' : 'unreachable',
            method: 'token-lookup',
            reason: ok ? null : 'missing-identifier',
        };
    }

    if (spec.type === 'number') {
        const tol = spec.tolerance ?? 0;
        const limit = spec.toleranceMode === 'rel' ? Math.abs(spec.expected) * tol : tol;
        const found = [...material.numbers].some((n) => Math.abs(n - spec.expected) <= limit + 1e-12);
        if (found) {
            return { reachable: true, status: 'literal-present', method: 'number-lookup', reason: null };
        }
        return {
            reachable: !strictDerive,
            status: strictDerive ? 'unreachable' : 'unverified-computed',
            method: 'number-lookup',
            reason: 'not-literal-no-derive',
        };
    }

    return {
        reachable: !strictDerive,
        status: strictDerive ? 'unreachable' : 'enum-needs-derive',
        method: 'enum-check',
        reason: strictDerive ? 'missing-derive-spec' : null,
    };
}

export function checkReachability({ roundDir, keysDir, views, arms: armFilter, strictDerive = false }) {
    const resolvedKeys = assertOutsideRepo(keysDir, 'keys directory');
    const resolvedRound = path.resolve(roundDir);
    const availableViews = discoverCellViews(resolvedRound);
    const viewList = views?.length ? views : availableViews;
    const specs = resolveQuestionSpecs(resolvedRound, views);
    const resolvedViews = new Set(specs.map((spec) => spec.view || 'default'));
    const missingViews = viewList.filter((view) => !resolvedViews.has(view));

    const results = missingViews.map((view) => ({
        view,
        arm: null,
        question: null,
        type: null,
        reachable: false,
        status: 'unreachable',
        method: 'cell-check',
        reason: 'no-reader-cell',
    }));
    for (const spec of specs) {
        const view = spec.view || 'default';
        const { questions } = loadKeyFile(resolvedKeys, view);
        if (!Object.keys(questions).length) {
            results.push({
                view,
                arm: null,
                question: null,
                type: null,
                reachable: false,
                status: 'unreachable',
                method: 'key-check',
                reason: 'no-questions',
            });
            continue;
        }
        const discovered = discoverTextArms(resolvedRound, spec.materialView).filter(
            (a) => !armFilter?.length || armFilter.includes(a.arm),
        );
        if (!discovered.length) {
            throw new Error(`No text arms found for view "${view}" in ${resolvedRound}`);
        }
        for (const armSpec of discovered) {
            const material = parseTextArmMaterial(armSpec);
            for (const [qId, spec] of Object.entries(questions)) {
                const verdict = checkQuestionReachability(spec, material, strictDerive);
                results.push({
                    view,
                    arm: armSpec.arm,
                    question: qId,
                    type: spec.type,
                    ...verdict,
                });
            }
        }
    }
    const unreachable = results.filter((r) => !r.reachable);
    const unverified = results.filter((r) => r.status === 'unverified-computed' || r.status === 'enum-needs-derive');
    return {
        ok: results.length > 0 && unreachable.length === 0,
        checked: results.length,
        unreachableCount: unreachable.length,
        unverifiedCount: unverified.length,
        results,
    };
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            round: { type: 'string' },
            keys: { type: 'string' },
            views: { type: 'string' },
            arms: { type: 'string' },
            'strict-derive': { type: 'boolean' },
            json: { type: 'boolean' },
        },
    });
    const res = checkReachability({
        roundDir: values.round ?? process.cwd(),
        keysDir: values.keys,
        views: values.views?.split(',').filter(Boolean),
        arms: values.arms?.split(',').filter(Boolean),
        strictDerive: Boolean(values['strict-derive']),
    });
    if (values.json) {
        console.log(JSON.stringify(res, null, 2));
    } else {
        console.log(
            `Reachability: ${res.ok ? 'PASS' : 'FAIL'} (${res.checked} checks, ${res.unreachableCount} unreachable, ${res.unverifiedCount} unverified)`,
        );
        for (const r of res.results.filter((x) => !x.reachable)) {
            console.log(`  FAIL ${r.view}/${r.arm} Q${r.question} (${r.type}): ${r.reason}`);
        }
    }
    process.exitCode = res.ok ? 0 : 1;
}
