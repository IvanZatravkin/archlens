#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertOutsideRepo } from './common.mjs';

export const DEFAULT_THRESHOLDS = {
    agent: {
        minAccuracyDelta: 0,
        minTokenSavingsPct: 10,
        maxSpeedRegressionPct: 0,
        altSpeedGainPct: 30,
        altMaxTokenIncreasePct: 10,
    },
    people: {
        maxBlockingDefects: 0,
        minPictureAloneAccuracy: 0.8,
        minJudgeCalibrationAgreement: 0.75,
        minCalibrationPairs: 15,
    },
    roundCap: 3,
};

function mergeThresholds(custom = {}) {
    return {
        agent: { ...DEFAULT_THRESHOLDS.agent, ...(custom.agent ?? {}) },
        people: { ...DEFAULT_THRESHOLDS.people, ...(custom.people ?? {}) },
        roundCap: custom.roundCap ?? DEFAULT_THRESHOLDS.roundCap,
    };
}

function ratio(num, den) {
    return den > 0 ? num / den : null;
}

function evaluateAgentRound(round, thresholds, preferredRival) {
    const arms = round.arms ?? {};
    const rivalArm =
        (round.rivalArm && arms[round.rivalArm] ? round.rivalArm : null) ??
        (preferredRival && arms[preferredRival] ? preferredRival : null) ??
        ['RJ', 'RF', 'R', 'raw'].find((k) => Boolean(arms[k]));
    const candidateArm =
        (round.candidateArm && arms[round.candidateArm] ? round.candidateArm : null) ??
        Object.keys(arms).find((k) => k !== rivalArm && k !== 'empty');

    const cand = candidateArm ? arms[candidateArm] : null;
    const rival = rivalArm ? arms[rivalArm] : null;
    if (!cand || !rival) {
        return {
            round: round.round ?? 1,
            reader: round.reader ?? null,
            candidateArm: candidateArm ?? null,
            rivalArm: rivalArm ?? null,
            evaluated: false,
            candidateAccuracy: null,
            rivalAccuracy: null,
            accuracyOk: null,
            candidateNetTokens: null,
            rivalNetTokens: null,
            vsRivalTokensPct: null,
            candidateWallSeconds: null,
            rivalWallSeconds: null,
            speedGainPct: null,
            tokenWin: false,
            speedWin: false,
            passed: false,
            reason: 'missing-candidate-or-rival',
        };
    }

    const candAcc = ratio(
        cand.score ?? (cand.fuzzy ?? 0) + (cand.exact ?? 0),
        cand.scoreMax ?? (cand.fuzzyMax ?? 0) + (cand.exactMax ?? 0),
    );
    const rivalAcc = ratio(
        rival.score ?? (rival.fuzzy ?? 0) + (rival.exact ?? 0),
        rival.scoreMax ?? (rival.fuzzyMax ?? 0) + (rival.exactMax ?? 0),
    );
    const accuracyDelta = candAcc !== null && rivalAcc !== null ? candAcc - rivalAcc : null;
    const accuracyOk = accuracyDelta !== null && accuracyDelta >= thresholds.agent.minAccuracyDelta - 1e-9;

    const vsRivalTokensPct = rival.net_tokens > 0 ? 100 * (cand.net_tokens / rival.net_tokens - 1) : null;
    const speedGainPct = rival.wall_seconds > 0 ? 100 * (1 - cand.wall_seconds / rival.wall_seconds) : null;

    const tokenWin =
        vsRivalTokensPct !== null &&
        speedGainPct !== null &&
        vsRivalTokensPct <= -thresholds.agent.minTokenSavingsPct + 1e-9 &&
        speedGainPct >= -thresholds.agent.maxSpeedRegressionPct - 1e-9;
    const speedWin =
        vsRivalTokensPct !== null &&
        speedGainPct !== null &&
        speedGainPct >= thresholds.agent.altSpeedGainPct - 1e-9 &&
        vsRivalTokensPct <= thresholds.agent.altMaxTokenIncreasePct + 1e-9;

    return {
        round: round.round ?? 1,
        reader: round.reader ?? null,
        candidateArm,
        rivalArm,
        evaluated: true,
        candidateAccuracy: candAcc !== null ? Math.round(candAcc * 1000) / 1000 : null,
        rivalAccuracy: rivalAcc !== null ? Math.round(rivalAcc * 1000) / 1000 : null,
        accuracyOk,
        candidateNetTokens: cand.net_tokens,
        rivalNetTokens: rival.net_tokens,
        vsRivalTokensPct: vsRivalTokensPct !== null ? Math.round(vsRivalTokensPct * 10) / 10 : null,
        candidateWallSeconds: cand.wall_seconds,
        rivalWallSeconds: rival.wall_seconds,
        speedGainPct: speedGainPct !== null ? Math.round(speedGainPct * 10) / 10 : null,
        tokenWin,
        speedWin,
        passed: Boolean(accuracyOk && (tokenWin || speedWin)),
    };
}

function evaluateAgentProgress(input, thresholds) {
    const roundsInput = Array.isArray(input.rounds) ? input.rounds : [];
    const roundsUsed = roundsInput.length,
        roundCap = thresholds.roundCap,
        roundCapExceeded = roundsUsed >= roundCap;

    const agentRounds = roundsInput.map((r, i) =>
        evaluateAgentRound({ round: r.round ?? i + 1, ...r }, thresholds, input.rivalArm),
    );
    const latestAgent = agentRounds.at(-1) ?? null, anyAgentPassed = Boolean(latestAgent?.passed);

    const splits = Array.isArray(input.readerSplits) ? input.readerSplits : [];
    const splitMismatch = splits.length > 1 && new Set(splits.map((s) => Boolean(s.passed))).size > 1;

    let agentDecision;
    if (!agentRounds.length || !latestAgent?.evaluated) agentDecision = 'research';
    else if (anyAgentPassed && !splitMismatch) agentDecision = 'ship';
    else if (anyAgentPassed && splitMismatch) agentDecision = 'research';
    else if (roundsUsed >= roundCap) agentDecision = input.agentFallbackDecision ?? 'drop';
    else agentDecision = 'research';

    return {
        roundsUsed,
        roundCap,
        roundCapExceeded,
        agentSurface: {
            decision: agentDecision,
            latest: latestAgent,
            rounds: agentRounds,
            readerSplits: splits,
            splitMismatch,
        },
    };
}

function evaluatePeopleProgress(input, thresholds, roundsUsed, roundCap) {
    const hardGates = input.hardGates ?? {},
        gateEntries = Object.entries(hardGates);
    const failedHardGates = gateEntries.filter(([, g]) => g?.pass === false).map(([k]) => k);
    const missingHardGates = gateEntries.filter(([, g]) => g?.pass !== true && g?.pass !== false).map(([k]) => k);
    const hardGatesPassed = !gateEntries.length || missingHardGates.length ? null : failedHardGates.length === 0;
    const evaluatedHardGates = Object.fromEntries(
        gateEntries.map(([name, gate]) => [
            name,
            { ...gate, status: gate?.pass === true ? 'PASS' : gate?.pass === false ? 'FAIL' : 'MISSING' },
        ]),
    );

    const vision = input.visionJudge ?? null,
        calibration = vision?.calibration ?? null,
        critique = vision?.critique ?? null;
    const openDefects = (input.openDefects ?? critique?.defects ?? []).filter((d) => !d.resolved);
    const blockingDefects = openDefects.filter((d) => d.severity === 'blocking').length;
    const critiqueComplete = critique?.evidenceComplete === true && critique?.validationVersion === 1;
    const critiqueStatus =
        !critique || !critiqueComplete
            ? 'MISSING'
            : blockingDefects > thresholds.people.maxBlockingDefects
              ? 'BLOCKED'
              : 'PASS';
    const noBlockingDefects = critiqueStatus === 'MISSING' ? null : critiqueStatus === 'PASS';

    const picAlone = input.pictureAlone ?? null;
    const picAloneAcc =
        picAlone && picAlone.total > 0 ? picAlone.correct / picAlone.total : (picAlone?.accuracy ?? null);
    const picAlonePassed =
        picAloneAcc !== null ? picAloneAcc >= thresholds.people.minPictureAloneAccuracy - 1e-9 : null;

    const ownerStatus = input.ownerSample?.status ?? 'pending';
    const peopleChecksReady = hardGatesPassed === true && noBlockingDefects && picAlonePassed === true;

    let peopleDecision;
    if (ownerStatus === 'approved') peopleDecision = 'ship';
    else if (ownerStatus === 'dropped') peopleDecision = 'drop';
    else if (ownerStatus === 'rework') peopleDecision = 'rework';
    else if (
        failedHardGates.length > 0 ||
        missingHardGates.length > 0 ||
        noBlockingDefects === false ||
        picAlonePassed === false
    ) {
        peopleDecision = roundsUsed >= roundCap ? 'drop' : 'research';
    } else if (peopleChecksReady) {
        peopleDecision = 'pending-owner';
    } else {
        peopleDecision = 'research';
    }

    return {
        peopleDecision, vision, calibration, critique,
        openDefects, blockingDefects, critiqueComplete,
        peopleSurface() {
            return {
                decision: peopleDecision, hardGates: evaluatedHardGates,
                failedHardGates, missingHardGates, hardGatesPassed,
                pictureAlone: picAlone
                    ? { ...picAlone, accuracy: picAloneAcc, passed: picAlonePassed }
                    : null,
                qualityMeasures: input.peopleQuality ?? null, ownerSample: input.ownerSample ?? { status: 'pending' },
                noBlockingDefects, blockingDefects, critiqueStatus,
            };
        },
    };
}

function summarizeVisionJudges(vision, calibration, critique) {
    const judgeFamilies = new Set(
        [
            vision?.judgeFamily,
            calibration?.judgeFamily,
            critique?.judgeFamily,
            ...(Array.isArray(vision?.judges) ? vision.judges.map((j) => j.judgeFamily) : []),
        ].filter(Boolean),
    );
    const soleFamily = judgeFamilies.size === 1 ? [...judgeFamilies][0] : null;
    let sameFamilyLabel = null;
    if (vision?.sameFamilyJudging === false) sameFamilyLabel = null;
    else if (typeof vision?.sameFamilyJudging === 'string' && vision.sameFamilyJudging.trim()) {
        const s = vision.sameFamilyJudging.trim();
        sameFamilyLabel = s.startsWith('same-family judging') ? s : `same-family judging (${s})`;
    } else if (soleFamily || vision?.sameFamilyJudging === true) sameFamilyLabel = soleFamily ? `same-family judging (${soleFamily})` : 'same-family judging';

    return { judgeFamilies, sameFamilyLabel };
}

export function evaluateScorecard(input) {
    const thresholds = mergeThresholds(input.thresholds);
    const agent = evaluateAgentProgress(input, thresholds);
    const people = evaluatePeopleProgress(input, thresholds, agent.roundsUsed, agent.roundCap);
    const overallDecision =
        input.decision ??
        (agent.agentSurface.decision === 'ship' &&
        (people.peopleDecision === 'ship' || people.peopleDecision === 'pending-owner')
            ? people.peopleDecision === 'ship'
                ? 'ship'
                : 'ship-agent-pending-owner'
            : agent.agentSurface.decision === 'ship'
              ? 'ship-agent-only'
              : people.peopleDecision === 'ship'
                ? 'ship-people-only'
                : people.peopleDecision === 'pending-owner'
                  ? 'pending-owner'
                  : agent.roundsUsed >= agent.roundCap &&
                    agent.agentSurface.decision === 'drop' &&
                    people.peopleDecision === 'drop'
                    ? 'drop'
                    : 'research');
    const visionSummary = summarizeVisionJudges(people.vision, people.calibration, people.critique);

    return {
        view: input.view,
        title: input.title ?? input.view,
        generatedAt: input.generatedAt ?? new Date().toISOString(),
        thresholds,
        ...agent,
        peopleSurface: people.peopleSurface(),
        visionJudge: people.vision
            ? {
                  calibrated: Boolean(people.calibration?.canRank), agreement: people.calibration?.agreement ?? null,
                  uncertainty: people.calibration?.uncertainty ?? null,
                  floor: people.calibration?.floor ?? thresholds.people.minJudgeCalibrationAgreement,
                  underpowered: people.calibration?.underpowered ?? null,
                  judgeFamilies: [...visionSummary.judgeFamilies], sameFamilyJudging: visionSummary.sameFamilyLabel,
                  critiqueScore: people.critique?.overallScore ?? null,
                  critiqueEvidenceComplete: people.critique ? people.critiqueComplete : null,
                  blockingDefects: people.blockingDefects, passedCritique: people.critique?.passedCritique ?? null,
              }
            : null,
        realTaskEval: input.realTaskEval ?? null,
        openDefects: people.openDefects,
        changes: Array.isArray(input.changes) ? input.changes : [],
        pictures: Array.isArray(input.pictures) ? input.pictures : [],
        decision: overallDecision,
    };
}

function escapeHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function renderScorecardHtml(sc) {
    const picHtml = sc.pictures.length
        ? `<section class="pictures">${sc.pictures
              .map(
                  (p) =>
                      `<figure><img src="${escapeHtml(p.src ?? p.path)}" alt="${escapeHtml(p.caption ?? sc.view)}" /><figcaption>${escapeHtml(p.caption ?? '')}</figcaption></figure>`,
              )
              .join('')}</section>`
        : '';

    const roundRows = sc.agentSurface.rounds
        .map(
            (r) =>
                `<tr><td>${escapeHtml(r.round)}</td><td>${escapeHtml(r.candidateArm ?? '—')} vs ${escapeHtml(r.rivalArm ?? '—')}</td><td>${r.candidateAccuracy ?? '—'} / ${r.rivalAccuracy ?? '—'}</td><td>${r.vsRivalTokensPct != null && Number.isFinite(r.vsRivalTokensPct) ? `${r.vsRivalTokensPct > 0 ? '+' : ''}${r.vsRivalTokensPct}%` : '—'}</td><td>${r.speedGainPct != null && Number.isFinite(r.speedGainPct) ? `${r.speedGainPct}%` : '—'}</td><td>${r.evaluated === false ? 'UNEVALUATED' : r.passed ? 'PASS' : 'FAIL'}</td></tr>`,
        )
        .join('');

    const defectRows = sc.openDefects.length
        ? sc.openDefects
              .map(
                  (d) =>
                      `<tr><td>${escapeHtml(d.severity)}</td><td>${escapeHtml(d.category)}</td><td>${escapeHtml(d.description)}</td><td>${escapeHtml(d.location ?? '—')}</td></tr>`,
              )
              .join('')
        : '<tr><td colspan="4">None</td></tr>';

    const changeRows = sc.changes.length
        ? sc.changes
              .map(
                  (c) =>
                      `<tr><td>${escapeHtml(c.round ?? '—')}</td><td>${escapeHtml(c.kind ?? 'change')}</td><td>${escapeHtml(c.description)}</td><td>${escapeHtml(c.reason ?? '')}</td><td>${c.reScored ? 'yes' : 'no'}</td></tr>`,
              )
              .join('')
        : '<tr><td colspan="5">None logged</td></tr>';

    const gateRows = Object.entries(sc.peopleSurface.hardGates)
        .map(
            ([name, g]) =>
                `<tr><td>${escapeHtml(name)}</td><td>${g?.status ?? 'MISSING'}</td><td>${escapeHtml(g?.summary ?? '')}</td></tr>`,
        )
        .join('');

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Scorecard: ${escapeHtml(sc.view)}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 1080px; margin: 24px auto; padding: 0 16px; color: #1e293b; background: #f8fafc; }
  header { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 2px solid #cbd5e1; padding-bottom: 12px; margin-bottom: 16px; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-weight: 600; font-size: 13px; background: #e2e8f0; }
  .pictures { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; margin: 16px 0; }
  figure { margin: 0; background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px; }
  figure img { max-width: 100%; height: auto; display: block; }
  figcaption { font-size: 13px; color: #475569; margin-top: 6px; }
  details { background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px 16px; margin-top: 16px; }
  summary { cursor: pointer; font-weight: 600; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-top: 12px; }
  .card { border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px; background: #fff; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 14px; }
  th, td { text-align: left; border-bottom: 1px solid #e2e8f0; padding: 6px 8px; }
  th { background: #f1f5f9; }
</style>
</head>
<body>
<header>
  <div><h1>${escapeHtml(sc.title)} (${escapeHtml(sc.view)})</h1><p>Rounds used: ${sc.roundsUsed} / ${sc.roundCap}${sc.visionJudge?.sameFamilyJudging ? ` · ${escapeHtml(sc.visionJudge.sameFamilyJudging)}` : ''}</p></div>
  <span class="badge">Decision: ${escapeHtml(sc.decision)}</span>
</header>
${picHtml}
<details open>
  <summary>Scorecard details (agent surface, people surface, thresholds, rounds, defects, changes)</summary>
  <div class="grid">
    <div class="card">
      <h2>Agent surface: ${escapeHtml(sc.agentSurface.decision)}</h2>
      <p>Thresholds: accuracy delta &ge; ${sc.thresholds.agent.minAccuracyDelta}; token savings &ge; ${sc.thresholds.agent.minTokenSavingsPct}% (no worse speed), or speed gain &ge; ${sc.thresholds.agent.altSpeedGainPct}% (tokens &le; +${sc.thresholds.agent.altMaxTokenIncreasePct}%).</p>
    </div>
    <div class="card">
      <h2>People surface: ${escapeHtml(sc.peopleSurface.decision)}</h2>
      <p>Thresholds: blocking defects &le; ${sc.thresholds.people.maxBlockingDefects}; picture-alone &ge; ${Math.round(sc.thresholds.people.minPictureAloneAccuracy * 100)}%; judge floor &ge; ${Math.round(sc.thresholds.people.minJudgeCalibrationAgreement * 100)}%.</p>
      <p>Picture-alone: ${sc.peopleSurface.pictureAlone?.accuracy != null ? `${Math.round(sc.peopleSurface.pictureAlone.accuracy * 100)}%` : 'not run'} · Owner sample: ${escapeHtml(sc.peopleSurface.ownerSample.status)}</p>
      <p>Critique evidence: ${escapeHtml(sc.peopleSurface.critiqueStatus)}</p>
      ${sc.visionJudge ? `<p>Vision judge: calibrated=${sc.visionJudge.calibrated ? 'yes' : 'no'}, agreement=${sc.visionJudge.agreement ?? '—'}${sc.visionJudge.uncertainty ? ` (95% CI ${sc.visionJudge.uncertainty.low}–${sc.visionJudge.uncertainty.high})` : ''}</p>` : ''}
    </div>
  </div>
  <h3>Reader rounds</h3>
  <table><thead><tr><th>Round</th><th>Arms</th><th>Accuracy (cand / rival)</th><th>Net tokens vs rival</th><th>Speed gain</th><th>Pass</th></tr></thead><tbody>${roundRows || '<tr><td colspan="6">None</td></tr>'}</tbody></table>
  ${gateRows ? `<h3>Hard gates</h3><table><thead><tr><th>Gate</th><th>Status</th><th>Summary</th></tr></thead><tbody>${gateRows}</tbody></table>` : ''}
  <h3>Open defects (${sc.openDefects.length})</h3>
  <table><thead><tr><th>Severity</th><th>Category</th><th>Description</th><th>Location</th></tr></thead><tbody>${defectRows}</tbody></table>
  <h3>Logged changes (${sc.changes.length})</h3>
  <table><thead><tr><th>Round</th><th>Kind</th><th>Description</th><th>Reason</th><th>Re-scored</th></tr></thead><tbody>${changeRows}</tbody></table>
</details>
</body>
</html>
`;
}

export function writeScorecard({ input, jsonOut, htmlOut }) {
    const scorecard = evaluateScorecard(input);
    const html = renderScorecardHtml(scorecard);
    if (jsonOut) {
        const out = assertOutsideRepo(jsonOut, 'scorecard JSON output');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify(scorecard, null, 2) + '\n');
    }
    if (htmlOut) {
        const out = assertOutsideRepo(htmlOut, 'scorecard HTML output');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, html);
    }
    return { scorecard, html };
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            input: { type: 'string' },
            'json-out': { type: 'string' },
            'html-out': { type: 'string' },
        },
    });
    const input = JSON.parse(fs.readFileSync(path.resolve(values.input), 'utf8'));
    const res = writeScorecard({
        input,
        jsonOut: values['json-out'],
        htmlOut: values['html-out'],
    });
    console.log(
        `Scorecard ${res.scorecard.view}: decision=${res.scorecard.decision} (agent=${res.scorecard.agentSurface.decision}, people=${res.scorecard.peopleSurface.decision})`,
    );
}
