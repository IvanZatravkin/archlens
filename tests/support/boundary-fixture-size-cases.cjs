'use strict';

function sourceWithCodeLines(lines) {
    return [
        ...Array.from({ length: lines - 2 }, (_, index) => 'pub struct Row' + index + ';'),
        '#[cfg(test)] mod checks { fn check() {} }',
        '#[cfg(all(unix, test))] mod fixtures;',
    ].join('\n');
}

function registerSizeFixtureCases(test, fixture) {
    const { assert, findings } = fixture;
    return {
        productionFileRows: () => {
            test('production file rows count comments and exclude only cfg(test) rows', async (t) => {
                const over = await findings(t, { 'engine/src/facts.rs': sourceWithCodeLines(401) });
                assert.match(over, /facts\.rs: 401 code lines \(limit 400\)/);
                assert.equal(await findings(t, { 'engine/src/facts.rs': sourceWithCodeLines(400) }), '');
            });
        },
        inventorySummary: () => {
            test('inventory summary mode reports file counts and issues separately from blocking checks', async (t) => {
                const result = await findings(
                    t,
                    { 'engine/src/facts.rs': sourceWithCodeLines(401) },
                    { inventory: true },
                );
                assert.equal(result.errors, '');
                assert.equal(
                    result.summary.files.find((row) => row.path === 'crates/archlens-engine/src/facts.rs').codeLines,
                    401,
                );
                assert.equal(result.summary.fileCounts.overLimit, 1);
                assert.deepEqual(result.summary.issues, []);
            });
        },
        nestedFunctions: () => {
            test('inventory summary includes long nested functions Clippy sees', async (t) => {
                const source = [
                    'pub fn outer() {',
                    '    fn visit() {',
                    ...Array.from({ length: 121 }, () => '        let value = 0;'),
                    '    }',
                    '} ',
                ].join('\n');
                const result = await findings(t, { 'engine/src/facts.rs': source }, { inventory: true });
                const nested = result.summary.astLongFunctionCandidates.find(
                    (candidate) =>
                        candidate.path === 'crates/archlens-engine/src/facts.rs' && candidate.item === 'facts::visit',
                );
                assert.ok(nested);
                assert.ok(nested.astBodyLines > 120);
            });
        },
    };
}

module.exports = registerSizeFixtureCases;
