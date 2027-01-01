const assert = require('node:assert/strict');
const { buildViews, snapshotFromText } = require('../../dist/review/build');
const {
    buildCoChangeFacts,
    buildCoverageFacts,
    buildLinkChangesFacts,
    buildQuietChangesFacts,
    folderOf,
    optimalLeafOrderCluster,
} = require('../../dist/pictures/facts');
const { encodeCoChangeCards, encodeCoChangeText } = require('../../dist/pictures/encode');
const { renderCoChangeMatrix } = require('../../dist/pictures/render');
const { readPngDimensions, verifyCoChange } = require('../../dist/pictures/verify');
const { renderSvgToPng } = require('../../dist/cli/pictures');

const baseFiles = {
    'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
    'docs/readme.md': '# Ignored non-code artifact\n',
    'src/generated/out.ts': 'export const generatedValue = 1;\n',
    'src/engine/core.ts': [
        'export interface TickContext { frame: number; }',
        'export function runEngine(frame: number): number {',
        '    return frame + 1;',
        '}',
        'export function legacyHelper(): number {',
        '    return 1;',
        '}',
    ].join('\n'),
    'src/state/store.ts': [
        "import { runEngine } from '../engine/core';",
        'export const world = { hp: 100, ticks: 0 };',
        'export function applyDamage(this: { hp?: number }, amount = 1): number {',
        '    world.ticks = runEngine(world.ticks);',
        '    return world.hp;',
        '}',
    ].join('\n'),
    'src/ui/panel.ts': [
        "import { applyDamage } from '../state/store';",
        "import { legacyHelper } from '../engine/core';",
        'export function renderPanel(): number {',
        '    return applyDamage(2) + legacyHelper();',
        '}',
    ].join('\n'),
    'src/i18n/locale.ts': ['export function formatLabel(key: string): string {', '    return key;', '}'].join('\n'),
    'src/ui/panel.test.ts': [
        "import { applyDamage } from '../state/store';",
        'export function testPanel(): number {',
        '    return applyDamage(5);',
        '}',
    ].join('\n'),
};

const headFiles = {
    'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
    'docs/readme.md': '# Updated non-code artifact\n',
    'src/generated/out.ts': 'export const generatedValue = 2;\n',
    'src/engine/core.ts': [
        "import { renderPanel } from '../ui/panel';",
        'export interface TickContext { frame: number; fast?: boolean; }',
        'export function runEngine(frame: number, fast = false): number {',
        '    if (fast) {',
        '        return renderPanel();',
        '    }',
        '    return frame + 1;',
        '}',
    ].join('\n'),
    'src/state/store.ts': [
        "import { runEngine } from '../engine/core';",
        "import type { PanelProps } from '../ui/panel';",
        'export const world = { hp: 100, ticks: 0, lastMode: 0 as PanelProps | number };',
        'export function applyDamage(this: { hp?: number }, amount = 2): number {',
        '    if (amount <= 0) {',
        "        throw new Error('non-positive amount');",
        '    }',
        '    this.hp = amount;',
        '    world.ticks = runEngine(world.ticks, amount > 10);',
        '    return world.hp;',
        '}',
    ].join('\n'),
    'src/ui/panel.ts': [
        "import { applyDamage, world } from '../state/store';",
        'export type PanelProps = number;',
        'export function renderPanel(): number {',
        '    return applyDamage(2) + world.hp;',
        '}',
    ].join('\n'),
    'src/i18n/locale.ts': [
        "import { applyDamage } from '../state/store';",
        "export function formatLabel(key = 'default'): string {",
        '    if (!key) {',
        '        return String(applyDamage(1));',
        '    }',
        '    return key;',
        '}',
    ].join('\n'),
    'src/ui/panel.test.ts': [
        "import { applyDamage } from '../state/store';",
        'export function testPanel(): number {',
        '    return applyDamage(5);',
        '}',
    ].join('\n'),
};

let cachedReport;
function getReport() {
    if (!cachedReport) {
        const baseSnap = snapshotFromText(baseFiles, 'base');
        const headSnap = snapshotFromText(headFiles, 'head');
        cachedReport = buildViews(baseSnap, headSnap);
    }
    return cachedReport;
}

function registerInitialFacts(test) {
    test('view facts extract link-changes and quiet-changes using ArchLens tags and moduleRoots', () => {
        const report = getReport();
        assert.equal(folderOf('packages/alpha/src/core/engine.ts', { moduleRoots: ['packages/alpha'] }), 'core');
        assert.equal(folderOf('src/state/store.ts', report), 'state');

        const rv1 = buildLinkChangesFacts(report);
        const folderLabels = rv1.folders.map((f) => f.label).sort();
        assert.deepEqual(folderLabels, ['engine', 'i18n', 'state', 'ui']);
        assert(!folderLabels.some((l) => l.includes('generated') || l.includes('docs')));
        assert(!rv1.edges.some((e) => e.file.endsWith('.test.ts') || e.file.includes('generated')));

        const uiToEngine = rv1.pairs.find((p) => p.src === 'ui' && p.dst === 'engine');
        assert(uiToEngine, 'expected removed runtime link ui -> engine');
        assert.equal(uiToEngine.removedRuntime, uiToEngine.removed);
        assert(uiToEngine.removed > 0 && uiToEngine.added === 0);

        const stateToUi = rv1.pairs.find((p) => p.src === 'state' && p.dst === 'ui');
        assert(stateToUi, 'expected added type-only link state -> ui');
        assert(stateToUi.addedType > 0 && stateToUi.addedRuntime === 0);
        assert.equal(stateToUi.coral, false);

        const engineToUi = rv1.pairs.find((p) => p.src === 'engine' && p.dst === 'ui');
        assert(engineToUi, 'expected added upward/cycle runtime link engine -> ui');
        assert(engineToUi.addedRuntime > 0);
        assert.equal(engineToUi.upward, true);
        assert.equal(engineToUi.newCycle, true);
        assert.equal(engineToUi.coral, true);

        const rv2 = buildQuietChangesFacts(report);
        assert.equal(rv2.decisionsPresent, true);
        const applyUnit = rv2.units.find((u) => u.name === 'applyDamage');
        assert(applyUnit, 'expected applyDamage in quiet-changes units');
        assert.equal(applyUnit.folder, 'state');
        assert.equal(applyUnit.changeClass, 'quiet');
        assert.equal(applyUnit.apiChanged, false);
        assert.equal(applyUnit.decisionChanged, true);
        assert(applyUnit.gatesAdded >= 1);
        assert(applyUnit.throwsChanged >= 1);
        assert(applyUnit.writesChanged >= 1);
        assert(applyUnit.defaultsChanged >= 1);
        assert(applyUnit.unchangedCallers >= 1);
        assert(applyUnit.testCallers >= 1);

        const runEngineUnit = rv2.units.find((u) => u.name === 'runEngine');
        assert(runEngineUnit, 'expected runEngine in quiet-changes units');
        assert.equal(runEngineUnit.folder, 'engine');
        assert.equal(runEngineUnit.changeClass, 'both');
        assert.equal(runEngineUnit.apiChanged, true);
        assert.equal(runEngineUnit.decisionChanged, true);

        const legacyUnit = rv2.units.find((u) => u.name === 'legacyHelper');
        assert(legacyUnit, 'expected removed export legacyHelper in quiet-changes units');
        assert.equal(legacyUnit.changeClass, 'contract');
        assert.equal(legacyUnit.removedExport, true);
    });
}

function registerFolderFacts(test) {
    test('folderOf resolves shortest unique labels across colliding module roots everywhere in src/pictures', () => {
        const collidingSnap = snapshotFromText(
            {
                'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
                'packages/alpha/package.json': '{"name":"@scope/alpha"}',
                'packages/beta/package.json': '{"name":"@scope/beta"}',
                'services/alpha/package.json': '{"name":"@srv/alpha"}',
                'eslint.config.ts': 'export const rootCfg = 1;\n',
                'src/index.ts': 'export const srcRoot = 2;\n',
                'state/legacy.ts': 'export const rootState = 3;\n',
                'src/state/store.ts': 'export const srcState = 4;\n',
                'packages/alpha/src/core/engine.ts': 'export const aCore = 5;\n',
                'packages/beta/src/core/engine.ts': 'export const bCore = 6;\n',
                'packages/alpha/src/shared/onlyAlpha.ts': 'export const aShared = 7;\n',
                'packages/alpha/src/net/http.ts': 'export const pkgAlphaNet = 8;\n',
                'services/alpha/src/net/http.ts': 'export const srvAlphaNet = 9;\n',
            },
            'head',
        );
        const collidingReport = buildViews(collidingSnap, collidingSnap);

        assert.equal(folderOf('eslint.config.ts', collidingReport), '(root)');
        assert.equal(folderOf('src/index.ts', collidingReport), 'src');
        assert.equal(folderOf('state/legacy.ts', collidingReport), 'state');
        assert.equal(folderOf('src/state/store.ts', collidingReport), 'src/state');
        assert.equal(folderOf('packages/alpha/src/shared/onlyAlpha.ts', collidingReport), 'shared');
        assert.equal(folderOf('packages/alpha/src/core/engine.ts', collidingReport), 'alpha/core');
        assert.equal(folderOf('packages/beta/src/core/engine.ts', collidingReport), 'beta/core');
        assert.equal(folderOf('packages/alpha/src/net/http.ts', collidingReport), 'packages/alpha/net');
        assert.equal(folderOf('services/alpha/src/net/http.ts', collidingReport), 'services/alpha/net');

        const covFacts = buildCoverageFacts(collidingReport);
        const covLabels = covFacts.rows.map((r) => r.label);
        assert.equal(new Set(covLabels).size, covLabels.length);
        assert(covLabels.includes('(root)') && covLabels.includes('src'));
        assert(covLabels.includes('state') && covLabels.includes('src/state'));
        assert(covLabels.includes('alpha/core') && covLabels.includes('beta/core'));
        assert(covLabels.includes('shared'));
    });
}

function registerCluster(test) {
    test('optimalLeafOrderCluster orders leaves to minimize adjacent Jaccard distance and cuts clusters at 0.8', () => {
        // Cluster 1: A (0) and B (1) merge at 0.2. Cluster 2: C (2) and D (3) merge at 0.3.
        // B (1) and C (2) are close (0.4), while A (0) and D (3) are far (0.95).
        // Without leaf flipping, merging (A, B) with (C, D) could place A adjacent to C or B adjacent to D;
        // Bar-Joseph OLO must orient the leaves as [A, B, C, D] (or its exact reverse [D, C, B, A])
        // so B and C sit adjacent across the merge boundary (internal sum = 0.2 + 0.4 + 0.3 = 0.9).
        const items = ['A', 'B', 'C', 'D', 'E'];
        const dist = [
            [0.0, 0.2, 0.9, 0.95, 0.95],
            [0.2, 0.0, 0.4, 0.85, 0.95],
            [0.9, 0.4, 0.0, 0.3, 0.9],
            [0.95, 0.85, 0.3, 0.0, 0.88],
            [0.95, 0.95, 0.9, 0.88, 0.0],
        ];
        const { ordered, clusters } = optimalLeafOrderCluster(items, dist, 0.8);
        const abcd = ordered.filter((x) => x !== 'E');
        assert(
            JSON.stringify(abcd) === JSON.stringify(['A', 'B', 'C', 'D']) ||
                JSON.stringify(abcd) === JSON.stringify(['D', 'C', 'B', 'A']),
            `expected OLO to place B and C adjacent, got ${ordered.join(', ')}`,
        );
        // Merge({A,B}, {C,D}) has UPGMA distance (0.9 + 0.95 + 0.4 + 0.85) / 4 = 0.775 <= 0.8,
        // while E merges at > 0.8, so {A,B,C,D} forms one 4-folder cluster and E is unclustered.
        assert.equal(clusters.length, 1);
        assert.equal(clusters[0].folders.length, 4);
        assert(!clusters[0].folders.includes('E'));
    });
}

function registerCoChange(test) {
    test('co-change matrix facts, history guard, coral unlinked pairs, and card-to-picture parity', () => {
        const baseReport = getReport();
        assert.throws(() => buildCoChangeFacts(baseReport), /no history section; rerun archlens-review with --history/);

        // Construct commits where state and i18n co-change 6 times (linked at head -> runtimeLink=true, coral=false),
        // state and ui co-change 6 times (type-only state->ui plus runtime ui->state -> runtimeLink=true, coral=false),
        // engine and i18n co-change 6 times (no runtime edge between engine and i18n at head -> runtimeLink=false, coral=true),
        // and a transient production file state/spike.ts (colliding with src/state/store.ts) appears mid-history.
        const events = [];
        for (let k = 0; k < 2; k++) {
            events.push({
                id: `commit-${k}`,
                order: k,
                subject: `shared change ${k}`,
                broad: false,
                files: [
                    { path: 'src/engine/core.ts', status: 'modified', added: 2, removed: 1 },
                    { path: 'src/i18n/locale.ts', status: 'modified', added: 1, removed: 1 },
                    { path: 'src/state/store.ts', status: 'modified', added: 2, removed: 1 },
                ],
            });
        }
        events.push({
            id: 'commit-transient',
            order: 2,
            subject: 'transient root state spike',
            broad: false,
            files: [
                { path: 'state/spike.ts', status: 'added', added: 10, removed: 0 },
                { path: 'src/i18n/locale.ts', status: 'modified', added: 1, removed: 0 },
            ],
        });
        for (let k = 2; k < 6; k++) {
            events.push({
                id: `commit-${k}`,
                order: k + 1,
                subject: `shared change ${k}`,
                broad: false,
                files: [
                    { path: 'src/engine/core.ts', status: 'modified', added: 2, removed: 1 },
                    { path: 'src/i18n/locale.ts', status: 'modified', added: 1, removed: 1 },
                    { path: 'src/state/store.ts', status: 'modified', added: 2, removed: 1 },
                ],
            });
        }
        events.push({
            id: 'commit-6',
            order: 7,
            subject: 'ui touch',
            broad: false,
            files: [{ path: 'src/ui/panel.ts', status: 'modified', added: 1, removed: 0 }],
        });

        const reportWithHistory = {
            ...baseReport,
            history: {
                base: 'base',
                head: 'head',
                events,
            },
        };

        const labelBefore = folderOf('src/state/store.ts', reportWithHistory);
        assert.equal(labelBefore, 'src/state');
        assert.equal(folderOf('state/spike.ts', reportWithHistory), 'state');

        const v1 = buildCoChangeFacts(reportWithHistory);
        assert.equal(folderOf('src/state/store.ts', reportWithHistory), labelBefore);
        // Calling folderOf on an ad-hoc path not in the report must not mutate already-resolved labels.
        assert.equal(folderOf('ui/adHocUnseen.ts', reportWithHistory), 'ui');
        assert.equal(folderOf('src/ui/panel.ts', reportWithHistory), 'ui');

        assert.equal(v1.commitsCount, 8);
        assert.equal(v1.clusters.length, 1);
        assert.deepEqual(v1.clusters[0].folders.slice().sort(), ['engine', 'i18n', 'src/state']);

        const engineI18n = v1.pairs.find((p) => p.a === 'engine' && p.b === 'i18n');
        assert(engineI18n, 'expected engine-i18n co-change pair');
        assert.equal(engineI18n.cochange, 6);
        assert.equal(engineI18n.runtimeLink, false);
        assert.equal(engineI18n.coral, true);

        const i18nState = v1.pairs.find((p) => p.a === 'i18n' && p.b === 'src/state');
        assert(i18nState, 'expected i18n-src/state co-change pair');
        assert.equal(i18nState.cochange, 6);
        assert.equal(i18nState.runtimeLink, true);
        assert.equal(i18nState.coral, false);

        const v1Text = encodeCoChangeText(v1);
        const v1Cards = encodeCoChangeCards(v1);
        const v1Render = renderCoChangeMatrix(v1);
        const v1Png = renderSvgToPng(v1Render.svg);
        verifyCoChange(v1, v1Text, v1Cards, v1Render, readPngDimensions(v1Png));
    });
}

module.exports = {
    getReport,
    registerInitialFacts,
    registerFolderFacts,
    registerCluster,
    registerCoChange,
};
