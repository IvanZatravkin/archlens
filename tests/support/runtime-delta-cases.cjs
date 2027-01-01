const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { encodeRuntimeDeltaText } = require('../../dist/pictures/encode');
const { readReviewReport } = require('../../dist/review/stored');

function assertAncestryWarnings(
    tmpDir,
    repoDir,
    headRev,
    headManifest,
    sideRev,
    baseFiles,
    reviewCli,
    writeExactProfile,
) {
    // Not-ancestor base + differing scenario warning via review CLI
    const sideDir = path.join(tmpDir, 'prof-side');
    const sideManifest = writeExactProfile(
        sideDir,
        sideRev,
        `node probe.cjs --out ${sideDir} --scenario idle`,
        {
            attack: { relPath: 'src/state/combat/attack.ts', code: baseFiles['src/state/combat/attack.ts'] },
            vec: { relPath: 'src/engine/math/vec.ts', code: baseFiles['src/engine/math/vec.ts'] },
            draw: {
                relPath: 'src/engine/render/draw.ts',
                code: 'export function paintFrame(n: number): number {\n    return n * 3;\n}\n',
            },
        },
        {
            combatRender: [
                ['attack', 'paintFrame(2)'],
                ['draw', 'return n * 3'],
            ],
        },
        ['combatRender', 'combatRender'],
        [10_000, 10_000],
    );
    const warnOut = path.join(tmpDir, 'review-warn');
    const warnRes = spawnSync(
        process.execPath,
        [
            reviewCli,
            '--repo',
            repoDir,
            '--base',
            sideRev,
            '--head',
            headRev,
            '--inputs',
            headManifest,
            '--inputs-base',
            sideManifest,
            '--out',
            warnOut,
        ],
        { encoding: 'utf8' },
    );
    assert.equal(warnRes.status, 0, warnRes.stderr);
    const warnReport = readReviewReport(warnOut).data;
    assert.equal(warnReport.runtimeDelta.ancestry, 'not-ancestor');
    assert.equal(warnReport.runtimeDelta.scenario, 'mismatch');
    assert.equal(warnReport.runtimeDelta.warnings.length, 2);
    const warnTxt = encodeRuntimeDeltaText(warnReport.runtimeDelta);
    assert(warnTxt.toLowerCase().includes('not an ancestor'));
    assert(warnTxt.toLowerCase().includes('scenario differs'));
    return warnReport;
}

module.exports = { assertAncestryWarnings };
