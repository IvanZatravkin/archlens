'use strict';

module.exports = function registerOwnerInventoryTests(test, fixture) {
    const { assert, findings, inventoryFindings } = fixture;
    return {
        frozenInventory: () => {
            test('mounted Rust files pass at 400 code lines and fail at 401', async (t) => {
                const source = (lines) =>
                    [
                        '// Comment lines do not use the code-line allowance.',
                        ...Array.from({ length: lines }, (_, index) => `const VALUE_${index}: usize = ${index};`),
                    ].join('\n');
                const root = 'engine/src/lib.rs';
                const file = 'engine/src/boundary_size.rs';
                const mounted = { [root]: 'pub mod facts; mod boundary_size;' };
                assert.equal(await findings(t, { ...mounted, [file]: source(400) }), '');
                const rejected = await findings(t, { ...mounted, [file]: source(401) });
                assert.match(rejected, /crates\/archlens-engine\/src\/boundary_size\.rs: 401 code lines \(limit 400\)/);
            });
        },
        exceptionalFiles: () => {
            test('retired Rust size and cycle allowance fields fail closed', () => {
                const staleFields = {
                    productionFileLines: 600,
                    fileSlackLines: 8,
                    oversizedFiles: [],
                    exceptionalFiles: [],
                    preexistingCycleEdges: [],
                    longFunctions: [],
                };
                for (const [field, value] of Object.entries(staleFields)) {
                    assert.match(inventoryFindings({ [field]: value }), new RegExp('remove retired ' + field));
                }
            });
        },
        longFunctionExpectations: () => {
            test('too-many-lines suppressions stay blocked with former inventory matches', () => {
                const file = 'crates/archlens-analysis/src/lib.rs';
                const row = {
                    path: file,
                    item: 'Engine::evaluate',
                    reportedLines: 121,
                    featureScopes: ['workspace'],
                    reason: 'The visitor preserves ordered evaluation.',
                    originalLocation: 'execution.rs:121',
                };
                const fn = { path: file, item: row.item, lines: 121 };
                const local = {
                    path: file,
                    item: row.item,
                    text: '#[expect(clippy::too_many_lines, reason = "The visitor preserves ordered evaluation.")] ',
                    attributeKind: 'attribute_item',
                    itemKind: 'function_item',
                    reason: row.reason,
                    line: 9,
                };
                const sizeDiagnostic = /remove size-related lint suppression and split the responsibility or signature/;
                assert.match(
                    inventoryFindings({ longFunctions: [] }, {}, [fn], [local]),
                    /remove retired longFunctions/,
                );
                assert.match(
                    inventoryFindings({ longFunctions: [row] }, {}, [fn], [local]),
                    /remove retired longFunctions/,
                );
                assert.match(inventoryFindings({ longFunctions: [row] }, {}, [fn], [local]), sizeDiagnostic);
                assert.match(inventoryFindings({ longFunctions: [row] }, {}, [fn], []), /remove retired longFunctions/);
                assert.match(
                    inventoryFindings(
                        {},
                        {},
                        [fn],
                        [{ ...local, attributeKind: 'inner_attribute_item', itemKind: 'source_file' }],
                    ),
                    sizeDiagnostic,
                );
                assert.match(
                    inventoryFindings(
                        {},
                        {},
                        [fn],
                        [{ ...local, text: '#![allow(clippy::all)]', attributeKind: 'inner_attribute_item' }],
                    ),
                    /remove blanket lint allowances and expectations/,
                );
                assert.match(
                    inventoryFindings(
                        {},
                        {},
                        [fn],
                        [{ ...local, text: '#![allow(/* ) */ warnings)]', attributeKind: 'inner_attribute_item' }],
                    ),
                    /remove blanket lint allowances and expectations/,
                );
                assert.match(
                    inventoryFindings({}, {}, [fn], [{ ...local, text: '#[allow(/* ) */ clippy::too_many_lines)]' }]),
                    sizeDiagnostic,
                );
                const mismatchedReason = inventoryFindings(
                    { longFunctions: [row] },
                    {},
                    [fn],
                    [
                        {
                            ...local,
                            text: '#[expect(clippy::too_many_lines, reason = "Preserves warnings order.")]',
                            reason: 'Preserves warnings order.',
                        },
                    ],
                );
                assert.match(mismatchedReason, /remove retired longFunctions/);
                assert.match(mismatchedReason, sizeDiagnostic);
            });
        },
    };
};
