#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertOutsideRepo, cleanToken, tryParseJsonBlock } from './common.mjs';
import { runIsolatedPrompt } from './run.mjs';

function normPath(p, stripSrc) {
    return cleanToken(String(p ?? ''), { stripSrc });
}

export function extractCanonicalClaims(facts) {
    if (Array.isArray(facts?.claims) && facts.claims.length) {
        return facts.claims.map((c, idx) => ({ id: c.id ?? `claim-${idx + 1}`, ...c }));
    }
    const claims = [];
    const routes = Array.isArray(facts?.routes) ? facts.routes : [];
    for (const r of routes) {
        claims.push({
            id: `route:${r.caller}->${r.callee}`,
            kind: 'route',
            caller: r.caller,
            callee: r.callee,
            no_import: Boolean(r.no_import),
            time_ms: r.time_ms ?? null,
        });
    }
    if (routes.length) {
        const sortedRoutes = [...routes].sort((a, b) => (b.time_ms ?? 0) - (a.time_ms ?? 0));
        const top = sortedRoutes[0];
        claims.push({
            id: `hottest_route:${top.caller}->${top.callee}`,
            kind: 'hottest_route',
            caller: top.caller,
            callee: top.callee,
        });
    }
    const folders = Array.isArray(facts?.folders) ? facts.folders : [];
    const leafFolders = folders.filter(
        (f) => f.self_ms != null && !folders.some((other) => other.parent === (f.folder ?? f.label)),
    );
    const rankedFolders = (leafFolders.length ? leafFolders : folders)
        .filter((f) => typeof (f.self_ms ?? f.totalChanged ?? f.totalUnits) === 'number')
        .sort((a, b) => (b.self_ms ?? b.totalChanged ?? b.totalUnits) - (a.self_ms ?? a.totalChanged ?? a.totalUnits));
    if (rankedFolders.length) {
        const hot = rankedFolders[0];
        claims.push({
            id: `hot_place:${hot.folder ?? hot.label}`,
            kind: 'hot_place',
            subject: hot.folder ?? hot.label,
        });
    }
    return claims;
}

export function parseReaderClaims(text) {
    const parsedJson = tryParseJsonBlock(text);
    if (parsedJson) {
        const list = Array.isArray(parsedJson) ? parsedJson : (parsedJson.claims ?? []);
        return list.map((c) => ({
            raw: JSON.stringify(c),
            kind: String(c.kind ?? 'entity').toLowerCase(),
            caller: c.caller ?? c.from ?? null,
            callee: c.callee ?? c.to ?? null,
            subject: c.subject ?? c.folder ?? c.entity ?? null,
            no_import: c.no_import ?? c.noImport ?? null,
            a: c.a ?? null,
            b: c.b ?? null,
            rel: c.rel ?? null,
        }));
    }

    const claims = [];
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
        const line = rawLine.trim().replace(/^[-*•]\s*/, '');
        if (!line) continue;
        const routeM =
            /^(?:\[(?:route|link)\]|route:|link:)?\s*([A-Za-z0-9_./()-]+)\s*(?:->|→)\s*([A-Za-z0-9_./()-]+)(?:\s*\(([^)]*)\))?/i.exec(
                line,
            );
        if (routeM) {
            const attrs = routeM[3] ?? '';
            const hasNoImp = /\bno[_ -]?import\b/i.test(attrs)
                ? !/\bno[_ -]?import\s*=\s*(?:0|false)\b/i.test(attrs)
                : null;
            const kind = /\bhottest\b/i.test(line) ? 'hottest_route' : 'route';
            claims.push({
                raw: line,
                kind,
                caller: routeM[1],
                callee: routeM[2],
                no_import: hasNoImp,
            });
            continue;
        }
        const hotM = /^(?:\[(?:hot|hot_place)\]|hot(?:_place)?:|hottest:)\s*([A-Za-z0-9_./()-]+)/i.exec(line);
        if (hotM) {
            claims.push({ raw: line, kind: 'hot_place', subject: hotM[1] });
            continue;
        }
        const entM = /^(?:\[entity\]|entity:|folder:|claim:)\s*([A-Za-z0-9_./()-]+)/i.exec(line);
        if (entM) {
            claims.push({ raw: line, kind: 'entity', subject: entM[1] });
        }
    }
    return claims;
}

function buildFolderScoreMap(facts) {
    const map = new Map();
    for (const f of facts?.folders ?? facts?.allFolders ?? []) {
        const name = f.folder ?? f.label;
        const val = f.self_ms ?? f.totalChanged ?? f.totalUnits;
        if (name && typeof val === 'number') map.set(name, val);
    }
    return map;
}

export function scoreClaims({ readerText, facts, minPrecision = 0.8, minRecall = 0.5 }) {
    const expected = extractCanonicalClaims(facts);
    const readerClaims = parseReaderClaims(readerText);
    const stripSrc = !expected.some((c) =>
        [c.caller, c.callee, c.subject, c.a, c.b].some((v) => typeof v === 'string' && v.startsWith('src/')),
    );
    const knownEntities = new Set(
        expected.flatMap((c) =>
            [c.caller, c.callee, c.subject, c.a, c.b].filter(Boolean).map((x) => normPath(x, stripSrc)),
        ),
    );
    for (const f of facts?.folders ?? facts?.allFolders ?? []) {
        const lbl = f.folder ?? f.label;
        if (lbl) knownEntities.add(normPath(lbl, stripSrc));
    }
    const folderScores = buildFolderScoreMap(facts);

    const matchedIds = new Set();
    const falseClaims = [];
    let trueCount = 0;

    for (const rc of readerClaims) {
        if (rc.kind === 'route' || rc.kind === 'hottest_route') {
            const rcCaller = normPath(rc.caller, stripSrc);
            const rcCallee = normPath(rc.callee, stripSrc);
            const candidates = expected.filter(
                (c) =>
                    c.kind === rc.kind &&
                    normPath(c.caller, stripSrc) === rcCaller &&
                    normPath(c.callee, stripSrc) === rcCallee,
            );
            if (candidates.length) {
                const match = candidates[0];
                if (
                    rc.no_import != null &&
                    match.no_import != null &&
                    Boolean(rc.no_import) !== Boolean(match.no_import)
                ) {
                    falseClaims.push({ claim: rc.raw, reason: 'wrong-no-import-flag' });
                } else {
                    trueCount++;
                    matchedIds.add(match.id);
                }
            } else {
                const reversed = expected.some(
                    (c) =>
                        (c.kind === 'route' || c.kind === 'hottest_route') &&
                        normPath(c.caller, stripSrc) === rcCallee &&
                        normPath(c.callee, stripSrc) === rcCaller,
                );
                falseClaims.push({
                    claim: rc.raw,
                    reason: reversed
                        ? 'reversed-direction'
                        : rc.kind === 'hottest_route'
                          ? 'wrong-hottest-route'
                          : 'nonexistent-route',
                });
            }
        } else if (rc.kind === 'hot_place') {
            const subj = normPath(rc.subject, stripSrc);
            const match = expected.find((c) => c.kind === 'hot_place' && normPath(c.subject, stripSrc) === subj);
            if (match) {
                trueCount++;
                matchedIds.add(match.id);
            } else {
                falseClaims.push({ claim: rc.raw, reason: 'wrong-hot-place' });
            }
        } else if (rc.kind === 'comparison' && rc.a && rc.b) {
            const aVal = folderScores.get(rc.a) ?? folderScores.get(`src/${rc.a}`);
            const bVal = folderScores.get(rc.b) ?? folderScores.get(`src/${rc.b}`);
            const relOk =
                aVal != null &&
                bVal != null &&
                ((rc.rel === 'larger' && aVal > bVal) || (rc.rel === 'smaller' && aVal < bVal));
            if (relOk) {
                trueCount++;
                const match = expected.find((c) => c.kind === 'comparison' && c.a === rc.a && c.b === rc.b);
                if (match) matchedIds.add(match.id);
            } else {
                falseClaims.push({ claim: rc.raw, reason: 'false-comparison' });
            }
        } else if (rc.subject) {
            const subj = normPath(rc.subject, stripSrc);
            const match = expected.find((c) => normPath(c.subject, stripSrc) === subj);
            if (match) {
                trueCount++;
                matchedIds.add(match.id);
            } else if (knownEntities.has(subj)) {
                trueCount++;
            } else {
                falseClaims.push({ claim: rc.raw, reason: 'unknown-entity' });
            }
        } else {
            falseClaims.push({ claim: rc.raw, reason: 'unmatched-claim' });
        }
    }

    const totalExpected = expected.length;
    const totalClaimed = readerClaims.length;
    const recall = totalExpected ? matchedIds.size / totalExpected : 0;
    const precision = totalClaimed ? trueCount / totalClaimed : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    const pass = totalClaimed > 0 && precision >= minPrecision && recall >= minRecall;

    return {
        totalExpected,
        totalClaimed,
        trueClaims: trueCount,
        falseClaimsCount: falseClaims.length,
        falseClaims,
        matchedExpectedCount: matchedIds.size,
        recall,
        precision,
        f1,
        thresholds: { minPrecision, minRecall },
        pass,
    };
}

export function buildClaimsPrompt(workDir, runner = 'claude') {
    const tool = runner === 'claude' ? 'the Read tool' : 'read_file';
    const imgPath = path.join(workDir, 'material.png');
    return [
        `Inspect ${imgPath} using ${tool}.`,
        'List everything the picture clearly shows as atomic claims in JSON: {"claims": [...]}.',
        'Use claim objects: {"kind":"route","caller":"...","callee":"...","no_import":true|false}, {"kind":"hottest_route","caller":"...","callee":"..."}, {"kind":"hot_place","subject":"..."}, or {"kind":"entity","subject":"..."}.',
        'Report only what you can read directly from the image. Do not guess hidden details. Output JSON only.',
    ].join(' ');
}

export async function runClaimsTest({
    imagePath,
    factsPath,
    facts,
    outFile,
    runner = 'claude',
    model = 'claude-haiku-5-5',
    minPrecision = 0.8,
    minRecall = 0.5,
    timeoutMs,
    agyBin,
    claudeBin,
    spawnImpl,
}) {
    const resolvedFacts = facts ?? JSON.parse(fs.readFileSync(path.resolve(factsPath), 'utf8'));
    const { rec } = await runIsolatedPrompt({
        cell: `claims-${path.basename(imagePath, '.png')}`,
        runner,
        model,
        prompt: buildClaimsPrompt,
        files: { 'material.png': path.resolve(imagePath) },
        timeoutMs,
        agyBin,
        claudeBin,
        spawnImpl,
    });
    const scored = scoreClaims({
        readerText: rec.answer,
        facts: resolvedFacts,
        minPrecision,
        minRecall,
    });
    const result = {
        image: path.resolve(imagePath),
        runner: rec.runner,
        model: rec.model,
        total_tokens: rec.total_tokens,
        wall_seconds: rec.wall_seconds,
        ...scored,
    };
    if (outFile) {
        const out = assertOutsideRepo(outFile, 'claims output file');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    }
    return result;
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            image: { type: 'string' },
            facts: { type: 'string' },
            out: { type: 'string' },
            runner: { type: 'string' },
            model: { type: 'string' },
            'min-precision': { type: 'string' },
            'min-recall': { type: 'string' },
        },
    });
    const res = await runClaimsTest({
        imagePath: values.image,
        factsPath: values.facts,
        outFile: values.out,
        runner: values.runner ?? 'claude',
        model: values.model ?? (values.runner === 'gemini' ? 'gemini-4-hydrogen-medium' : 'claude-haiku-5-5'),
        minPrecision: values['min-precision'] !== undefined ? Number(values['min-precision']) : 0.8,
        minRecall: values['min-recall'] !== undefined ? Number(values['min-recall']) : 0.5,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.pass ? 0 : 1;
}
