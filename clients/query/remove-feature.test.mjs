import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeFeatureRemoval, formatFeatureRemoval } from './remove-feature.mjs';
import {
    build,
    buildPrimaryFixture,
    declItem,
    fileItem,
    linkItem,
    tagItem,
    withFakeBinary,
} from './remove-feature.test-helpers.mjs';

test('classifies tagged ownership, exclusive transitive helpers, shared deps, external callers, untagged neighbors, and gaps', async (t) => {
    const data = buildPrimaryFixture();

    const { dir, binary } = await withFakeBinary(t, data);
    await writeFile(
        join(dir, 'skill-tree.yaml'),
        'id: skill-tree\ntitle: Skill tree\nstatus: done\ndescription: Skill tree UI\n',
    );
    const report = await analyzeFeatureRemoval({ repo: dir, head: 'HEAD' }, 'skill-tree', {
        binary,
        build,
        mapDir: '.',
    });

    assert.equal(report.mapEntry?.id, 'skill-tree');
    assert.deepEqual(report.tagged.ownedFiles, ['src/feat/panel.ts']);
    assert.deepEqual(report.tagged.partiallyTaggedFiles, ['src/feat/calc.ts']);
    assert.deepEqual(
        report.tagged.files.map((f) => [f.file, f.fileLevel, f.taggedCount]),
        [
            ['src/feat/calc.ts', false, 1],
            ['src/feat/panel.ts', true, 1],
        ],
    );
    assert.equal(report.tagged.declarations.length, 1);
    assert.equal(report.tagged.declarations[0].symbol, 'calcBonus');

    assert.deepEqual(
        report.onlyObservedUsers.map((u) => u.file),
        ['src/feat/helper-a.ts', 'src/feat/helper-b.ts'],
    );
    assert.ok(report.onlyObservedUsers.every((u) => u.note === 'only observed users'));
    assert.deepEqual(
        report.excludedEntryPoints.map((e) => e.file),
        ['src/main.ts'],
    );

    assert.deepEqual(
        report.sharedWithOthers.dependencies.map((d) => d.file),
        ['src/shared/tagged-other.ts', 'src/shared/util.ts'],
    );
    assert.deepEqual(report.sharedWithOthers.dependencies[0].otherFeatures, ['billing']);
    assert.deepEqual(report.sharedWithOthers.dependencies[1].usedByOthers, ['src/other/other.ts']);
    assert.deepEqual(report.sharedWithOthers.externalCallers, [
        { file: 'src/other/caller.ts', importsFeatureFiles: ['src/feat/calc.ts'] },
    ]);

    assert.deepEqual(report.untaggedInArea.areas, ['src/feat']);
    assert.deepEqual(report.untaggedInArea.files, [
        'src/feat/helper-a.ts',
        'src/feat/helper-b.ts',
        'src/feat/untagged-neighbor.ts',
    ]);
    assert.ok(
        report.untaggedInArea.declarations.some((d) => d.file === 'src/feat/calc.ts' && d.symbol === 'internalNote'),
    );
    assert.ok(
        report.untaggedInArea.declarations.some(
            (d) => d.file === 'src/feat/untagged-neighbor.ts' && d.symbol === 'neighborFn',
        ),
    );

    assert.equal(report.unresolvedLinks.inFeatureArea.length, 1);
    assert.equal(report.unresolvedLinks.inFeatureArea[0].location.file, 'src/feat/panel.ts');
    assert.equal(report.unresolvedLinks.otherCount, 1);
    assert.match(report.caveat, /Runtime registration/);
    assert.match(report.caveat, /never a guarantee that code is safe to delete/);

    const formatted = formatFeatureRemoval(report);
    assert.match(formatted, /only observed users/);
    assert.match(formatted, /src\/feat\/helper-a\.ts/);
    assert.match(formatted, /src\/shared\/util\.ts/);
    assert.match(formatted, /src\/other\/caller\.ts/);
    assert.match(formatted, /src\/feat\/untagged-neighbor\.ts/);
    assert.match(formatted, /Unresolved in feature area: 1; elsewhere: 1/);
    assert.match(formatted, /Runtime registration/);
    assert.equal(/\(safe to delete\)/i.test(formatted), false);
});

test('handles cycles, nested entry points, unattached rows, same-line exports, partial helpers, and neighbor decls', async (t) => {
    const data = {
        tags: {
            items: [
                tagItem('src/feat/root.ts', 1, 'skill-tree', 'file', undefined, 1, 'typescript'),
                tagItem(
                    'src/feat/orphan-comment.ts',
                    2,
                    'skill-tree',
                    'unattached',
                    undefined,
                    2,
                    'typescript',
                    undefined,
                    '',
                ),
                tagItem('src/other/orphan-comment.ts', 3, 'billing', 'unattached', undefined, 3, 'typescript'),
                tagItem('src/feat/pair.ts', 4, 'skill-tree', 'declaration', 'alpha', 5, 'typescript', true),
                tagItem('src/feat/mixed-other.ts', 2, 'billing', 'declaration', 'billedFn', 3, 'typescript', true),
            ],
        },
        files: {
            items: [
                'src/feat/root.ts',
                'src/feat/cycle-a.ts',
                'src/feat/cycle-b.ts',
                'src/feat/ext-cycle-a.ts',
                'src/feat/ext-cycle-b.ts',
                'src/feat/orphan-comment.ts',
                'src/other/orphan-comment.ts',
                'src/feat/pair.ts',
                'src/feat/partial-helper.ts',
                'src/feat/mixed-other.ts',
                'packages/ui/src/index.ts',
                'packages/ui/src/after-entry.ts',
                'src/other/outside.ts',
            ].map(fileItem),
        },
        links: {
            items: [
                linkItem('src/feat/root.ts', 'src/feat/cycle-a.ts'),
                linkItem('src/feat/cycle-a.ts', 'src/feat/cycle-b.ts'),
                linkItem('src/feat/cycle-b.ts', 'src/feat/cycle-a.ts'),
                linkItem('src/feat/root.ts', 'src/feat/ext-cycle-a.ts'),
                linkItem('src/feat/ext-cycle-a.ts', 'src/feat/ext-cycle-b.ts'),
                linkItem('src/feat/ext-cycle-b.ts', 'src/feat/ext-cycle-a.ts'),
                linkItem('src/other/outside.ts', 'src/feat/ext-cycle-b.ts'),
                linkItem('src/feat/root.ts', 'packages/ui/src/index.ts'),
                linkItem('packages/ui/src/index.ts', 'packages/ui/src/after-entry.ts'),
                linkItem('src/feat/pair.ts', 'src/feat/partial-helper.ts'),
            ],
        },
        decls: {
            items: [
                declItem('src/feat/pair.ts', 5, 'alpha', true),
                declItem('src/feat/pair.ts', 5, 'beta', true),
                declItem('src/feat/mixed-other.ts', 3, 'billedFn', true),
                declItem('src/feat/mixed-other.ts', 10, 'untaggedNeighborInOther', true),
            ],
        },
        exports: { items: [] },
    };

    const { dir, binary } = await withFakeBinary(t, data);
    const report = await analyzeFeatureRemoval({ repo: dir, head: 'HEAD' }, 'skill-tree', {
        binary,
        build,
    });

    assert.deepEqual(report.tagged.ownedFiles, ['src/feat/root.ts']);
    assert.deepEqual(report.tagged.partiallyTaggedFiles, ['src/feat/pair.ts']);
    assert.deepEqual(report.tagged.unattached, [
        { file: 'src/feat/orphan-comment.ts', tagLine: 2, language: 'typescript' },
    ]);
    assert.equal(
        report.tagged.files.some((f) => f.file === 'src/feat/orphan-comment.ts'),
        false,
    );
    assert.equal(
        report.tagged.declarations.some((d) => d.file === 'src/feat/orphan-comment.ts'),
        false,
    );

    assert.deepEqual(
        report.onlyObservedUsers.map((u) => u.file),
        ['src/feat/cycle-a.ts', 'src/feat/cycle-b.ts'],
    );
    assert.deepEqual(
        report.excludedEntryPoints.map((e) => e.file),
        ['packages/ui/src/index.ts'],
    );

    assert.deepEqual(
        report.uncertainPartialDependencies.map((u) => ({ file: u.file, by: u.importedByPartialFiles })),
        [{ file: 'src/feat/partial-helper.ts', by: ['src/feat/pair.ts'] }],
    );

    assert.ok(report.untaggedInArea.declarations.some((d) => d.file === 'src/feat/pair.ts' && d.symbol === 'beta'));
    assert.ok(
        report.untaggedInArea.declarations.some(
            (d) => d.file === 'src/feat/mixed-other.ts' && d.symbol === 'untaggedNeighborInOther',
        ),
    );
    assert.equal(
        report.untaggedInArea.declarations.some((d) => d.symbol === 'billedFn'),
        false,
    );

    const formatted = formatFeatureRemoval(report);
    assert.match(formatted, /Uncertain partial dependencies:/);
    assert.match(formatted, /src\/feat\/partial-helper\.ts/);
    assert.match(formatted, /Partially tagged files \(1\): src\/feat\/pair\.ts/);
    assert.match(formatted, /Unattached matching @feature tags \(1\):\n- src\/feat\/orphan-comment\.ts:2/);
    assert.doesNotMatch(formatted, /No attached placement carrying @feature skill-tree/);
    assert.match(
        formatted,
        /Check the relevant tsconfig if you expected these TypeScript tags to attach to declarations\./,
    );
});

test('missing feature with zero tags reports cleanly and keeps limits explicit', async (t) => {
    const data = {
        tags: { items: [], limits: [{ kind: 'not-collected', detail: 'uncaptured file src/x.ts' }] },
        files: { items: [fileItem('src/app.ts')] },
        links: { items: [] },
        decls: { items: [] },
        exports: { items: [] },
    };
    const { dir, binary } = await withFakeBinary(t, data);
    const report = await analyzeFeatureRemoval({ repo: dir, head: 'HEAD' }, 'missing-feature', {
        binary,
        build,
    });

    assert.equal(report.mapEntry, null);
    assert.deepEqual(report.tagged, {
        files: [],
        declarations: [],
        unattached: [],
        ownedFiles: [],
        partiallyTaggedFiles: [],
    });
    assert.deepEqual(report.onlyObservedUsers, []);
    assert.deepEqual(report.uncertainPartialDependencies, []);
    assert.equal(report.limits.length, 1);
    assert.match(report.caveat, /Runtime registration/);

    const formatted = formatFeatureRemoval(report);
    assert.match(formatted, /No placement carrying @feature missing-feature was observed in captured code\./);
    assert.doesNotMatch(formatted, /Unattached matching @feature tags/);
    assert.doesNotMatch(formatted, /no such code exists/i);
    assert.match(formatted, /uncaptured file src\/x\.ts/);
    assert.match(formatted, /Total limits: 1/);
});

test('partial-file import of an entry point lands in excludedEntryPoints', async (t) => {
    const data = {
        tags: { items: [tagItem('src/feat/part.ts', 2, 'skill-tree', 'declaration', 'partFn', 3, 'typescript', true)] },
        files: { items: ['src/feat/part.ts', 'packages/ui/src/index.ts'].map(fileItem) },
        links: { items: [linkItem('src/feat/part.ts', 'packages/ui/src/index.ts')] },
        decls: {
            items: [
                declItem('src/feat/part.ts', 3, 'partFn', true),
                declItem('src/feat/part.ts', 10, 'otherFn', false),
            ],
        },
        exports: { items: [] },
    };
    const { dir, binary } = await withFakeBinary(t, data);
    const report = await analyzeFeatureRemoval({ repo: dir, head: 'HEAD' }, 'skill-tree', {
        binary,
        build,
    });
    assert.deepEqual(report.tagged.ownedFiles, []);
    assert.deepEqual(report.tagged.partiallyTaggedFiles, ['src/feat/part.ts']);
    assert.deepEqual(
        report.excludedEntryPoints.map((e) => e.file),
        ['packages/ui/src/index.ts'],
    );
    assert.deepEqual(report.excludedEntryPoints[0].importedBy, ['src/feat/part.ts']);
});

test('reports callers of untagged area files, unread files, mod.rs scope, file-level + @topic ownership, and grouped output', async (t) => {
    const data = {
        tags: {
            items: [
                tagItem('crates/demo/src/widgets/mod.rs', 1, 'widget-board', 'file', undefined, 1, 'rust'),
                tagItem('src/widgets/panel.ts', 1, 'widget-board', 'file', undefined, 1, 'typescript'),
                {
                    id: 'code-tag:src/widgets/panel.ts:3:topic:layout',
                    kind: 'extension',
                    provider: 'code-tags',
                    subkind: 'code-tag',
                    name: 'renderBoard',
                    location: { file: 'src/widgets/panel.ts', line: 4, column: 1 },
                    attrs: {
                        dimension: 'topic',
                        value: 'layout',
                        targetKind: 'declaration',
                        language: 'typescript',
                        tagLine: 3,
                        symbol: 'renderBoard',
                        exported: true,
                        joinKey: 'decl:src/widgets/panel.ts:renderBoard',
                    },
                },
            ],
            limits: [
                {
                    kind: 'not-collected',
                    detail: 'Uncaptured source file crates/demo/src/widgets/unreadable.rs (not-selected); code tags were not read.',
                },
                ...Array.from({ length: 6 }, (_, i) => ({
                    kind: 'not-collected',
                    detail: `Uncaptured source file crates/other/src/file${i}.rs (not-selected); code tags were not read.`,
                })),
            ],
        },
        files: {
            items: [
                'crates/demo/src/widgets/mod.rs',
                'crates/demo/src/widgets/encode.rs',
                'crates/demo/src/widgets/model.rs',
                'crates/demo/src/widgets/unreadable.rs',
                'crates/demo-cli/src/commands/widgets.rs',
                'src/widgets/panel.ts',
                'src/widgets/helper.ts',
            ].map(fileItem),
        },
        links: {
            items: [
                linkItem('crates/demo-cli/src/commands/widgets.rs', 'crates/demo/src/widgets/encode.rs'),
                linkItem('crates/demo-cli/src/commands/widgets.rs', 'crates/demo/src/widgets/model.rs'),
                linkItem('src/widgets/panel.ts', 'src/widgets/helper.ts'),
            ],
            limits: [
                {
                    kind: 'parse-error',
                    detail: 'syntax error in crates/demo/src/widgets/unreadable.rs',
                    location: { file: 'crates/demo/src/widgets/unreadable.rs', line: 1, column: 1 },
                },
            ],
        },
        decls: {
            items: [
                declItem('src/widgets/panel.ts', 4, 'renderBoard', true),
                declItem('crates/demo/src/widgets/encode.rs', 10, 'encodeBoard', true),
                declItem('crates/demo/src/widgets/encode.rs', 25, 'encodeHeader', false),
                declItem('crates/demo/src/widgets/model.rs', 5, 'BoardState', true),
            ],
        },
        exports: { items: [] },
    };

    const { dir, binary } = await withFakeBinary(t, data);
    const report = await analyzeFeatureRemoval({ repo: dir, head: 'HEAD' }, 'widget-board', {
        binary,
        build,
    });

    // Requirement 4: file-level @feature + declaration-level @topic stays owned, not partial.
    assert.deepEqual(report.tagged.ownedFiles, ['crates/demo/src/widgets/mod.rs', 'src/widgets/panel.ts']);
    assert.deepEqual(report.tagged.partiallyTaggedFiles, []);
    assert.equal(
        report.untaggedInArea.declarations.some((d) => d.file === 'src/widgets/panel.ts'),
        false,
    );

    // Requirement 2: mod.rs file-level tag covers only this file.
    const modEntry = report.tagged.files.find((f) => f.file === 'crates/demo/src/widgets/mod.rs');
    assert.equal(modEntry?.coversOnlyThisFile, true);
    const panelEntry = report.tagged.files.find((f) => f.file === 'src/widgets/panel.ts');
    assert.equal(panelEntry?.coversOnlyThisFile, undefined);

    // Requirement 1: callers of untagged files in area & unread files are reported separately.
    assert.deepEqual(report.sharedWithOthers.externalCallers, []);
    assert.deepEqual(report.sharedWithOthers.untaggedAreaCallers, [
        {
            file: 'crates/demo-cli/src/commands/widgets.rs',
            importsUntaggedFiles: ['crates/demo/src/widgets/encode.rs', 'crates/demo/src/widgets/model.rs'],
        },
    ]);
    assert.deepEqual(report.untaggedInArea.unreadFiles, [
        { file: 'crates/demo/src/widgets/unreadable.rs', kinds: ['not-collected', 'parse-error'] },
    ]);

    // Default formatted output: never bare "none", names mod.rs scope, package.json caveat, groups decls & limits.
    const summary = formatFeatureRemoval(report);
    assert.doesNotMatch(summary, /External callers:\n- none\n/);
    assert.match(summary, /none for tagged files/);
    assert.match(summary, /crates\/demo-cli\/src\/commands\/widgets\.rs/);
    assert.match(summary, /crates\/demo\/src\/widgets\/encode\.rs/);
    assert.match(summary, /crates\/demo\/src\/widgets\/unreadable\.rs/);
    assert.match(summary, /covers only this file/);
    assert.match(summary, /package\.json/i);
    assert.match(summary, /crates\/demo\/src\/widgets\/encode\.rs \(2 decls\)/);
    assert.doesNotMatch(summary, /encodeHeader/);
    assert.match(summary, /By kind: not-collected: 7, parse-error: 1/);
    assert.doesNotMatch(summary, /crates\/other\/src\/file0\.rs/);

    // Details mode restores individual declarations and limits.
    const detailed = formatFeatureRemoval(report, { details: true });
    assert.match(detailed, /encodeHeader/);
    assert.match(detailed, /crates\/other\/src\/file0\.rs/);
});
