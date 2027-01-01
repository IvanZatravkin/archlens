import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeFeatureRemoval, formatFeatureRemoval } from './remove-feature.mjs';
import { build, fileItem, tagItem, withFakeBinary } from './remove-feature.test-helpers.mjs';

test('reports only matching unattached feature tags before the no attached placement conclusion', async (t) => {
    const data = {
        tags: {
            items: [
                tagItem('src/feat/orphan-comment.rs', 7, 'skill-tree', 'unattached', undefined, 7, 'rust'),
                tagItem('src/other/orphan-comment.ts', 11, 'billing', 'unattached', undefined, 11, 'typescript'),
            ],
        },
        files: { items: ['src/feat/orphan-comment.rs', 'src/other/orphan-comment.ts'].map(fileItem) },
        links: { items: [] },
        decls: { items: [] },
        exports: { items: [] },
    };
    const { dir, binary } = await withFakeBinary(t, data);
    const report = await analyzeFeatureRemoval({ repo: dir, head: 'HEAD' }, 'skill-tree', {
        binary,
        build,
    });

    assert.deepEqual(report.tagged.files, []);
    assert.deepEqual(report.tagged.declarations, []);
    assert.deepEqual(report.tagged.unattached, [{ file: 'src/feat/orphan-comment.rs', tagLine: 7, language: 'rust' }]);
    assert.deepEqual(report.tagged.ownedFiles, []);
    assert.deepEqual(report.onlyObservedUsers, []);
    assert.deepEqual(report.sharedWithOthers.dependencies, []);
    assert.deepEqual(report.untaggedInArea.files, []);

    const formatted = formatFeatureRemoval(report);
    const evidenceIndex = formatted.indexOf('- src/feat/orphan-comment.rs:7');
    const absenceIndex = formatted.indexOf('No attached placement carrying @feature skill-tree');
    assert.match(formatted, /Unattached matching @feature tags \(1\):/);
    assert.doesNotMatch(formatted, /Check the relevant tsconfig/);
    assert.doesNotMatch(formatted, /src\/other\/orphan-comment\.ts/);
    assert.ok(evidenceIndex >= 0 && evidenceIndex < absenceIndex);
});
