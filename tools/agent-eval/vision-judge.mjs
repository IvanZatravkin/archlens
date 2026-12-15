#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertOutsideRepo, tryParseJsonBlock } from './common.mjs';
import { runIsolatedPrompt } from './run.mjs';

export const DEFAULT_RUBRIC = {
    version: 1,
    axes: [
        {
            id: 'orientation',
            name: 'Orientation',
            description:
                'Can a first-time reader see where the flow starts, what the centre is, and what the view shows in one glance?',
        },
        {
            id: 'legibility',
            name: 'Legibility & Labels',
            description:
                'Are labels readable, inside their slices/canvas, unclipped, and free of overlapping text or marks?',
        },
        {
            id: 'encoding_direction',
            name: 'Encoding & Direction',
            description:
                'Are colours/strokes unambiguous without double-meaning encodings, with clear direction arrowheads and accurate legend swatches?',
        },
        {
            id: 'omission',
            name: 'Omission & Coverage',
            description:
                'Are important routes, hot items, and endpoints visibly drawn and named rather than omitted or folded away?',
        },
        {
            id: 'aesthetics',
            name: 'Pleasantness & Density',
            description: 'Are layout balance, colour restraint, typography, and visual density clean and readable?',
        },
    ],
    severities: {
        blocking:
            'Unreadable/overlapping labels, clipped shapes, misleading legend, missing direction, or major omissions.',
        major: 'Noticeable crowding, partial truncation, or weak hierarchy that slows reading.',
        minor: 'Small cosmetic polish issue that does not block comprehension.',
    },
};

export function inferJudgeFamily(runner = 'claude', model = '') {
    const m = String(model ?? '').toLowerCase();
    if (
        runner === 'claude' ||
        m.includes('claude') ||
        m.includes('haiku') ||
        m.includes('sonnet') ||
        m.includes('opus')
    ) {
        return 'claude';
    }
    if (runner === 'gemini' || m.includes('gemini')) return 'gemini';
    return runner || 'unknown';
}

export function wilsonInterval(successes, total, z = 1.96) {
    if (!total) return { low: 0, high: 0 };
    const p = successes / total;
    const z2 = z * z;
    const denom = 1 + z2 / total;
    const center = (p + z2 / (2 * total)) / denom;
    const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
    return {
        low: Math.max(0, Math.round((center - half) * 1000) / 1000),
        high: Math.min(1, Math.round((center + half) * 1000) / 1000),
    };
}

export function parseCritiqueResponse(text, rubric = DEFAULT_RUBRIC) {
    const rawParsed = tryParseJsonBlock(text);
    const parseError = rawParsed === null || typeof rawParsed !== 'object' || Array.isArray(rawParsed);
    const parsed = !parseError ? rawParsed : {};
    const defectRecordsValid =
        Array.isArray(parsed.defects) &&
        parsed.defects.every(
            (d) =>
                d &&
                typeof d === 'object' &&
                !Array.isArray(d) &&
                typeof d.severity === 'string' &&
                ['blocking', 'major', 'minor'].includes(d.severity.toLowerCase()) &&
                typeof d.category === 'string' &&
                Boolean(d.category.trim()) &&
                typeof d.description === 'string' &&
                Boolean(d.description.trim()) &&
                (d.location == null || typeof d.location === 'string'),
        );
    const defects = Array.isArray(parsed.defects)
        ? parsed.defects.map((d) => ({
              severity: ['blocking', 'major', 'minor'].includes(String(d?.severity).toLowerCase())
                  ? String(d.severity).toLowerCase()
                  : 'major',
              category: String(d?.category ?? 'general'),
              description: String(d?.description ?? ''),
              location: d?.location ? String(d.location) : null,
          }))
        : [];
    const rubricScores = parsed.rubric_scores ?? parsed.rubricScores ?? {};
    const axisValues = Object.values(rubricScores).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const computedScore = axisValues.length
        ? Math.round((axisValues.reduce((a, b) => a + b, 0) / (axisValues.length * 5)) * 100)
        : null;
    const overallScore =
        typeof parsed.overall_score === 'number'
            ? parsed.overall_score
            : typeof parsed.score === 'number'
              ? parsed.score
              : (computedScore ?? 0);

    const blockingDefects = defects.filter((d) => d.severity === 'blocking').length;
    const majorDefects = defects.filter((d) => d.severity === 'major').length;
    const minorDefects = defects.filter((d) => d.severity === 'minor').length;
    const evidenceComplete =
        !parseError &&
        typeof (parsed.first_impression ?? parsed.firstImpression) === 'string' &&
        Boolean((parsed.first_impression ?? parsed.firstImpression).trim()) &&
        typeof (parsed.hottest_item ?? parsed.hottestItem) === 'string' &&
        Boolean((parsed.hottest_item ?? parsed.hottestItem).trim()) &&
        defectRecordsValid &&
        rubric.axes.every(
            (axis) =>
                Number.isFinite(rubricScores[axis.id]) && rubricScores[axis.id] >= 0 && rubricScores[axis.id] <= 5,
        );

    return {
        firstImpression: String(parsed.first_impression ?? parsed.firstImpression ?? ''),
        hottestItem: String(parsed.hottest_item ?? parsed.hottestItem ?? ''),
        defects,
        blockingDefects,
        majorDefects,
        minorDefects,
        rubricScores,
        overallScore,
        parseError,
        evidenceComplete,
        passedCritique: evidenceComplete && blockingDefects === 0,
        validationVersion: 1,
    };
}

export function buildCritiquePrompt(workDir, runner = 'claude', rubric = DEFAULT_RUBRIC, contextHint = '') {
    const tool = runner === 'claude' ? 'the Read tool' : 'read_file';
    const imgPath = path.join(workDir, 'screenshot.png');
    const axesText = rubric.axes.map((a) => `- ${a.id}: ${a.description}`).join('\n');
    return [
        `Inspect the screenshot at ${imgPath} using ${tool}.`,
        'Critique it strictly against this rubric (score each axis 0-5, and list every visual defect with severity blocking|major|minor):',
        axesText,
        contextHint ? `Context to check against omission:\n${contextHint}` : '',
        'Respond in JSON only:',
        '{"first_impression":"...","hottest_item":"...","defects":[{"severity":"blocking|major|minor","category":"...","description":"...","location":"..."}],"rubric_scores":{"orientation":0,"legibility":0,"encoding_direction":0,"omission":0,"aesthetics":0},"overall_score":0}',
    ]
        .filter(Boolean)
        .join('\n');
}

export async function critiqueImage({
    imagePath,
    rubricPath,
    rubric,
    factsPath,
    outFile,
    runner = 'claude',
    model = 'claude-sonnet-4-5',
    timeoutMs,
    agyBin,
    claudeBin,
    spawnImpl,
}) {
    const activeRubric =
        rubric ?? (rubricPath ? JSON.parse(fs.readFileSync(path.resolve(rubricPath), 'utf8')) : DEFAULT_RUBRIC);
    let contextHint = '';
    if (factsPath && fs.existsSync(factsPath)) {
        const facts = JSON.parse(fs.readFileSync(path.resolve(factsPath), 'utf8'));
        const routes = (facts.routes ?? []).slice(0, 10).map((r) => `${r.caller}->${r.callee}`);
        if (routes.length) contextHint = `Expected key routes include: ${routes.join(', ')}`;
    }
    const { rec } = await runIsolatedPrompt({
        cell: `critique-${path.basename(imagePath, '.png')}`,
        runner,
        model,
        prompt: (workDir, r) => buildCritiquePrompt(workDir, r, activeRubric, contextHint),
        files: { 'screenshot.png': path.resolve(imagePath) },
        timeoutMs,
        agyBin,
        claudeBin,
        spawnImpl,
    });
    const parsed = parseCritiqueResponse(rec.answer, activeRubric);
    const result = {
        image: path.resolve(imagePath),
        runner: rec.runner,
        model: rec.model,
        judgeFamily: inferJudgeFamily(rec.runner, rec.model),
        total_tokens: rec.total_tokens,
        wall_seconds: rec.wall_seconds,
        ...parsed,
    };
    if (outFile) {
        const out = assertOutsideRepo(outFile, 'critique output file');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    }
    return result;
}

function buildPairwisePrompt(workDir, runner = 'claude', note = '') {
    const tool = runner === 'claude' ? 'the Read tool' : 'read_file';
    const left = path.join(workDir, 'left.png');
    const right = path.join(workDir, 'right.png');
    return [
        `Compare ${left} (LEFT) and ${right} (RIGHT) using ${tool}.`,
        'Which diagram is clearer, faster to orient, better labelled, and more pleasant to read for a software engineer?',
        note ? `Evaluation focus: ${note}` : '',
        'Respond in JSON only: {"winner":"LEFT"|"RIGHT","reason":"..."}',
    ]
        .filter(Boolean)
        .join('\n');
}

function parsePairwiseChoice(text) {
    const parsed = tryParseJsonBlock(text);
    const raw = String(parsed?.winner ?? text ?? '')
        .trim()
        .toUpperCase();
    if (/\bLEFT\b|\bA\b/.test(raw) && !/\bRIGHT\b|\bB\b/.test(raw)) return 'LEFT';
    if (/\bRIGHT\b|\bB\b/.test(raw) && !/\bLEFT\b|\bA\b/.test(raw)) return 'RIGHT';
    return null;
}

async function judgePairBlind({ imageA, imageB, note, runner, model, timeoutMs, agyBin, claudeBin, spawnImpl }) {
    const first = await runIsolatedPrompt({
        cell: 'pair-ab',
        runner,
        model,
        prompt: (wd, r) => buildPairwisePrompt(wd, r, note),
        files: { 'left.png': path.resolve(imageA), 'right.png': path.resolve(imageB) },
        timeoutMs,
        agyBin,
        claudeBin,
        spawnImpl,
    });
    const second = await runIsolatedPrompt({
        cell: 'pair-ba',
        runner,
        model,
        prompt: (wd, r) => buildPairwisePrompt(wd, r, note),
        files: { 'left.png': path.resolve(imageB), 'right.png': path.resolve(imageA) },
        timeoutMs,
        agyBin,
        claudeBin,
        spawnImpl,
    });
    const pick1 = parsePairwiseChoice(first.rec.answer);
    const pick2 = parsePairwiseChoice(second.rec.answer);
    const mapped1 = pick1 === 'LEFT' ? 'A' : pick1 === 'RIGHT' ? 'B' : null;
    const mapped2 = pick2 === 'LEFT' ? 'B' : pick2 === 'RIGHT' ? 'A' : null;
    const consistent = mapped1 !== null && mapped1 === mapped2;
    return {
        winner: consistent ? mapped1 : null,
        flipped: !consistent,
        passAB: mapped1,
        passBA: mapped2,
        tokens: (first.rec.total_tokens ?? 0) + (second.rec.total_tokens ?? 0),
    };
}

export async function calibrateJudge({
    goldSetPath,
    goldSet,
    floor = 0.75,
    minPairs = 15,
    outFile,
    runner = 'claude',
    model = 'claude-sonnet-4-5',
    timeoutMs,
    agyBin,
    claudeBin,
    spawnImpl,
}) {
    const resolvedGold = goldSet ?? JSON.parse(fs.readFileSync(path.resolve(goldSetPath), 'utf8'));
    const allPairs = Array.isArray(resolvedGold.pairs) ? resolvedGold.pairs : [];
    const pairOutcomes = [];

    for (const pair of allPairs) {
        const res = await judgePairBlind({
            imageA: pair.imageA,
            imageB: pair.imageB,
            note: pair.question ?? pair.note ?? '',
            runner,
            model,
            timeoutMs,
            agyBin,
            claudeBin,
            spawnImpl,
        });
        const expected = String(pair.winner ?? '').toUpperCase();
        const agreed = !res.flipped && res.winner === expected;
        pairOutcomes.push({
            id: pair.id,
            source: pair.source ?? 'owner',
            expected,
            predicted: res.winner,
            flipped: res.flipped,
            agreed,
            tokens: res.tokens,
        });
    }

    const ownerPairs = pairOutcomes.filter((p) => p.source === 'owner');
    const workerPairs = pairOutcomes.filter((p) => p.source !== 'owner');
    const ownerTotal = ownerPairs.length;
    const ownerAgreed = ownerPairs.filter((p) => p.agreed).length;
    const ownerFlipped = ownerPairs.filter((p) => p.flipped).length;
    const agreement = ownerTotal ? ownerAgreed / ownerTotal : 0;
    const uncertainty = wilsonInterval(ownerAgreed, ownerTotal);
    const canRank = ownerTotal > 0 && agreement >= floor;
    const underpowered = ownerTotal < minPairs;

    const result = {
        runner,
        model,
        judgeFamily: inferJudgeFamily(runner, model),
        floor,
        minPairs,
        ownerTotal,
        ownerAgreed,
        ownerFlipped,
        agreement: Math.round(agreement * 1000) / 1000,
        uncertainty,
        underpowered,
        canRank,
        workerTotal: workerPairs.length,
        workerAgreed: workerPairs.filter((p) => p.agreed).length,
        pairs: pairOutcomes,
    };

    if (outFile) {
        const out = assertOutsideRepo(outFile, 'calibration output file');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    }
    return result;
}

export async function rankCandidates({
    candidates,
    calibration,
    calibrationPath,
    floor = 0.75,
    outFile,
    runner = 'claude',
    model = 'claude-sonnet-4-5',
    timeoutMs,
    agyBin,
    claudeBin,
    spawnImpl,
}) {
    const cal =
        calibration ?? (calibrationPath ? JSON.parse(fs.readFileSync(path.resolve(calibrationPath), 'utf8')) : null);
    const agreement = cal?.agreement ?? 0;
    const judgeFamily = inferJudgeFamily(runner, model);
    const judgeMatchesCalibration = cal?.runner === runner && cal?.model === model;

    if (!cal || !cal.canRank || agreement < floor || !judgeMatchesCalibration) {
        const blocked = {
            ranked: false,
            reason: cal && !judgeMatchesCalibration ? 'calibration-judge-mismatch' : 'below-calibration-floor',
            agreement,
            floor,
            runner,
            model,
            judgeFamily,
            standings: [],
            comparisons: [],
        };
        if (outFile) {
            const out = assertOutsideRepo(outFile, 'rank output file');
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, JSON.stringify(blocked, null, 2) + '\n');
        }
        return blocked;
    }

    if (!Array.isArray(candidates) || candidates.length < 3) {
        return {
            ranked: false,
            reason: 'fewer-than-3-candidates',
            count: candidates?.length ?? 0,
            agreement,
            floor,
            judgeFamily,
            standings: [],
            comparisons: [],
        };
    }

    const wins = new Map(candidates.map((c) => [c.id, 0]));
    const comparisons = [];
    for (let i = 0; i < candidates.length; i++) {
        for (let j = i + 1; j < candidates.length; j++) {
            const a = candidates[i];
            const b = candidates[j];
            const res = await judgePairBlind({
                imageA: a.image,
                imageB: b.image,
                runner,
                model,
                timeoutMs,
                agyBin,
                claudeBin,
                spawnImpl,
            });
            const winnerId = res.winner === 'A' ? a.id : res.winner === 'B' ? b.id : null;
            if (winnerId) wins.set(winnerId, (wins.get(winnerId) ?? 0) + 1);
            comparisons.push({
                a: a.id,
                b: b.id,
                winner: winnerId,
                flipped: res.flipped,
            });
        }
    }

    const standings = candidates
        .map((c) => ({ id: c.id, image: c.image, wins: wins.get(c.id) ?? 0 }))
        .sort((x, y) => y.wins - x.wins || x.id.localeCompare(y.id));

    const result = {
        ranked: true,
        agreement,
        floor,
        runner,
        model,
        judgeFamily,
        sameFamilyJudging: cal.runner === runner && cal.model === model,
        standings,
        comparisons,
    };
    if (outFile) {
        const out = assertOutsideRepo(outFile, 'rank output file');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    }
    return result;
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            mode: { type: 'string' },
            image: { type: 'string' },
            rubric: { type: 'string' },
            facts: { type: 'string' },
            gold: { type: 'string' },
            calibration: { type: 'string' },
            candidates: { type: 'string' },
            floor: { type: 'string' },
            out: { type: 'string' },
            runner: { type: 'string' },
            model: { type: 'string' },
        },
    });
    const mode = values.mode ?? 'critique';
    const runner = values.runner ?? 'claude';
    const model = values.model ?? (runner === 'gemini' ? 'gemini-4-hydrogen-medium' : 'claude-sonnet-4-5');
    const floor = values.floor !== undefined ? Number(values.floor) : 0.75;

    let res;
    if (mode === 'calibrate') {
        res = await calibrateJudge({ goldSetPath: values.gold, floor, outFile: values.out, runner, model });
    } else if (mode === 'rank') {
        const candidates = JSON.parse(fs.readFileSync(path.resolve(values.candidates), 'utf8'));
        res = await rankCandidates({
            candidates,
            calibrationPath: values.calibration,
            floor,
            outFile: values.out,
            runner,
            model,
        });
    } else {
        res = await critiqueImage({
            imagePath: values.image,
            rubricPath: values.rubric,
            factsPath: values.facts,
            outFile: values.out,
            runner,
            model,
        });
    }
    console.log(JSON.stringify(res, null, 2));
}
