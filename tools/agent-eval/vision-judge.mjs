#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertOutsideRepo } from './common.mjs';
import { calibrateJudge, inferJudgeFamily, judgePairBlind } from './calibration.mjs';
import { critiqueImage } from './critique.mjs';

export { DEFAULT_RUBRIC, buildCritiquePrompt, parseCritiqueResponse } from './critique.mjs';
export { wilsonInterval } from './calibration.mjs';
export { critiqueImage, calibrateJudge, inferJudgeFamily };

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
