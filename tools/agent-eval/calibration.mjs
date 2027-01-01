import fs from 'node:fs';
import path from 'node:path';
import { assertOutsideRepo, tryParseJsonBlock } from './common.mjs';
import { runIsolatedPrompt } from './run.mjs';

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

export async function judgePairBlind({ imageA, imageB, note, runner, model, timeoutMs, agyBin, claudeBin, spawnImpl }) {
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
