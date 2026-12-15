#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertOutsideRepo, cleanToken, tryParseJsonBlock } from './common.mjs';
import { runIsolatedPrompt } from './run.mjs';

export function perturbFacts(facts, kind = 'delete_hottest', options = {}) {
    const cloned = structuredClone(facts);
    if (kind === 'delete_hottest') {
        if (Array.isArray(cloned.routes) && cloned.routes.length > 0) {
            let maxIdx = 0;
            for (let i = 1; i < cloned.routes.length; i++) {
                if ((cloned.routes[i].time_ms ?? 0) > (cloned.routes[maxIdx].time_ms ?? 0)) maxIdx = i;
            }
            const [removed] = cloned.routes.splice(maxIdx, 1);
            return {
                perturbedFacts: cloned,
                spec: {
                    kind: 'delete_hottest',
                    expectedChange: 'deleted',
                    affectedEntities: [removed.caller, removed.callee].filter(Boolean),
                    route: { caller: removed.caller, callee: removed.callee },
                    description: `Deleted hottest route ${removed.caller} -> ${removed.callee}`,
                },
            };
        }
        const items = cloned.folders ?? cloned.allFolders ?? [];
        if (items.length > 0) {
            const scoreKey = ['self_ms', 'totalChanged', 'totalUnits', 'value'].find((k) => k in items[0]) ?? 'value';
            let maxIdx = 0;
            for (let i = 1; i < items.length; i++) {
                if ((items[i][scoreKey] ?? 0) > (items[maxIdx][scoreKey] ?? 0)) maxIdx = i;
            }
            const [removed] = items.splice(maxIdx, 1);
            const name = removed.folder ?? removed.label ?? removed.name;
            return {
                perturbedFacts: cloned,
                spec: {
                    kind: 'delete_hottest',
                    expectedChange: 'deleted',
                    affectedEntities: [name].filter(Boolean),
                    description: `Deleted hottest item ${name}`,
                },
            };
        }
        throw new Error('Cannot delete_hottest: no routes or folders found in facts');
    }

    if (kind === 'swap_weights') {
        const targetList =
            Array.isArray(cloned.routes) && cloned.routes.length >= 2
                ? cloned.routes
                : (cloned.folders ?? cloned.allFolders ?? []);
        if (targetList.length < 2) {
            throw new Error('Cannot swap_weights: need at least 2 items');
        }
        const field =
            options.field ??
            ['time_ms', 'self_ms', 'totalChanged', 'totalUnits', 'value'].find((k) => k in targetList[0]);
        if (!field) throw new Error('Cannot swap_weights: no numeric weight field found');
        const ranked = targetList
            .map((item, idx) => ({ item, idx, val: Number(item[field] ?? 0) }))
            .sort((a, b) => b.val - a.val);
        const i = options.indexA ?? ranked[0].idx;
        const j = options.indexB ?? ranked[1].idx;
        const tmp = targetList[i][field];
        targetList[i][field] = targetList[j][field];
        targetList[j][field] = tmp;

        const nameOf = (x) => (x.caller && x.callee ? [x.caller, x.callee] : [x.folder ?? x.label ?? x.name ?? x.id]);
        const affectedEntities = [...new Set([...nameOf(targetList[i]), ...nameOf(targetList[j])].filter(Boolean))];
        return {
            perturbedFacts: cloned,
            spec: {
                kind: 'swap_weights',
                expectedChange: 'swapped',
                affectedEntities,
                description: `Swapped ${field} between ${affectedEntities.join(' and ')}`,
            },
        };
    }

    throw new Error(`Unknown perturbation kind: ${kind}`);
}

export function checkImageDiff(beforePath, afterPath) {
    const bufA = fs.readFileSync(path.resolve(beforePath));
    const bufB = fs.readFileSync(path.resolve(afterPath));
    return {
        beforeBytes: bufA.length,
        afterBytes: bufB.length,
        renderChanged: !bufA.equals(bufB),
    };
}

function normalizeChangeKind(raw) {
    const k = String(raw ?? '').toLowerCase();
    if (/\bnone\b|\bno change\b|\bsame\b|\bidentical\b|unchang/.test(k)) return 'none';
    if (/delet|remov|drop|miss|gone/.test(k)) return 'deleted';
    if (/swap|switch|exchang|revers|reorder/.test(k)) return 'swapped';
    if (/chang|modif|increas|decreas|shift/.test(k)) return 'changed';
    return 'unknown';
}

export function parsePerturbationResponse(text) {
    const raw = String(text ?? '').trim();
    const parsed = tryParseJsonBlock(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const changedVal = parsed.changed;
        return {
            changed: typeof changedVal === 'boolean' ? changedVal : /^(yes|true|1)$/i.test(String(changedVal ?? '')),
            kind: normalizeChangeKind(parsed.kind ?? parsed.change ?? ''),
            entities: Array.isArray(parsed.entities) ? parsed.entities.map(String) : [],
            summary: String(parsed.summary ?? ''),
        };
    }

    let changed = null;
    let kind = '';
    let entities = [];
    for (const line of raw.split(/\r?\n/)) {
        const cm = /^CHANGED:\s*(.+)$/i.exec(line.trim());
        if (cm) changed = /^(yes|true)/i.test(cm[1].trim());
        const km = /^KIND:\s*(.+)$/i.exec(line.trim());
        if (km) kind = normalizeChangeKind(km[1].trim());
        const em = /^ENTITIES:\s*(.+)$/i.exec(line.trim());
        if (em) {
            entities = em[1]
                .split(/\s*(?:,|->|→)\s*/)
                .map((s) => s.trim())
                .filter(Boolean);
        }
    }
    if (changed === null) {
        changed = !/\bno change\b|\bidentical\b|\bunchanged\b/i.test(raw) && raw.length > 0;
    }
    if (!kind) kind = normalizeChangeKind(raw);
    return { changed, kind, entities, summary: raw };
}

export function scorePerturbation({ readerText, spec, renderChanged = true }) {
    const parsed = parsePerturbationResponse(readerText);
    const expectedEntities = (spec.affectedEntities ?? []).filter(Boolean);
    const stripSrc = !expectedEntities.some((e) => e.startsWith('src/'));
    const normExp = expectedEntities.map((e) => cleanToken(e, { stripSrc }));
    const haystack = [
        ...parsed.entities.map((e) => cleanToken(e, { stripSrc })),
        ...String(parsed.summary ?? '')
            .split(/[\s,;()]+/)
            .map((t) => cleanToken(t, { stripSrc }))
            .filter(Boolean),
    ];
    const haySet = new Set(haystack);

    const matchedEntities = normExp.filter((e) => haySet.has(e) || haystack.some((h) => h.includes(e)));
    const entityMatch = normExp.length > 0 && matchedEntities.length === normExp.length;

    const expectedKind = normalizeChangeKind(spec.expectedChange ?? spec.kind);
    const kindMatch = parsed.kind === expectedKind || (expectedKind === 'changed' && parsed.changed);

    const detected = Boolean(parsed.changed);
    const score =
        renderChanged && detected
            ? 0.4 +
              (entityMatch ? 0.4 : (0.4 * matchedEntities.length) / Math.max(1, normExp.length)) +
              (kindMatch ? 0.2 : 0)
            : 0;

    return {
        renderChanged,
        detected,
        kindMatch,
        entityMatch,
        matchedEntities,
        expectedEntities: normExp,
        score: Math.round(score * 1000) / 1000,
        pass: Boolean(renderChanged && detected && entityMatch && kindMatch),
    };
}

export function buildPerturbationPrompt(workDir, runner = 'claude') {
    const tool = runner === 'claude' ? 'the Read tool' : 'read_file';
    const beforeImg = path.join(workDir, 'before.png');
    const afterImg = path.join(workDir, 'after.png');
    return [
        `Compare ${beforeImg} and ${afterImg} using ${tool}.`,
        'Respond in JSON only: {"changed": true|false, "kind": "deleted"|"swapped"|"changed"|"none", "entities": ["..."], "summary": "..."}.',
        'Name every route endpoint, folder, or item whose presence, size, colour, or rank changed between before and after.',
    ].join(' ');
}

export async function runPerturbationTest({
    beforeImage,
    afterImage,
    spec,
    specPath,
    outFile,
    runner = 'claude',
    model = 'claude-haiku-5-5',
    timeoutMs,
    agyBin,
    claudeBin,
    spawnImpl,
}) {
    const resolvedSpec = spec ?? JSON.parse(fs.readFileSync(path.resolve(specPath), 'utf8'));
    const diff = checkImageDiff(beforeImage, afterImage);
    let scored;
    let rec = null;

    if (!diff.renderChanged) {
        scored = {
            renderChanged: false,
            detected: false,
            kindMatch: false,
            entityMatch: false,
            matchedEntities: [],
            expectedEntities: resolvedSpec.affectedEntities ?? [],
            score: 0,
            pass: false,
        };
    } else {
        const res = await runIsolatedPrompt({
            cell: `perturb-${resolvedSpec.kind ?? 'case'}`,
            runner,
            model,
            prompt: buildPerturbationPrompt,
            files: {
                'before.png': path.resolve(beforeImage),
                'after.png': path.resolve(afterImage),
            },
            timeoutMs,
            agyBin,
            claudeBin,
            spawnImpl,
        });
        rec = res.rec;
        scored = scorePerturbation({
            readerText: rec.answer,
            spec: resolvedSpec,
            renderChanged: diff.renderChanged,
        });
    }

    const result = {
        kind: resolvedSpec.kind,
        beforeImage: path.resolve(beforeImage),
        afterImage: path.resolve(afterImage),
        runner: rec?.runner ?? runner,
        model: rec?.model ?? model,
        total_tokens: rec?.total_tokens ?? 0,
        wall_seconds: rec?.wall_seconds ?? 0,
        ...diff,
        ...scored,
    };
    if (outFile) {
        const out = assertOutsideRepo(outFile, 'perturbation output file');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    }
    return result;
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            before: { type: 'string' },
            after: { type: 'string' },
            spec: { type: 'string' },
            out: { type: 'string' },
            runner: { type: 'string' },
            model: { type: 'string' },
        },
    });
    const res = await runPerturbationTest({
        beforeImage: values.before,
        afterImage: values.after,
        specPath: values.spec,
        outFile: values.out,
        runner: values.runner ?? 'claude',
        model: values.model ?? (values.runner === 'gemini' ? 'gemini-4-hydrogen-medium' : 'claude-haiku-5-5'),
    });
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.pass ? 0 : 1;
}
