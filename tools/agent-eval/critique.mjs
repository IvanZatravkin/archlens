import fs from 'node:fs';
import path from 'node:path';
import { assertOutsideRepo, tryParseJsonBlock } from './common.mjs';
import { runIsolatedPrompt } from './run.mjs';
import { inferJudgeFamily } from './calibration.mjs';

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
