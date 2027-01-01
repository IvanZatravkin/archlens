'use strict';

const { checkLintSuppressions } = require('../../scripts/rust-boundaries/source-shape.cjs');
const { withRustSources } = require('../../scripts/rust-boundaries/syntax.cjs');

module.exports = function registerSourceSuppressionTests(test, fixture) {
    const { assert, emptyInventory, validateInventory } = fixture;

    async function sourceErrors(entries, check) {
        const files = new Map(Object.entries(entries));
        const errors = [];
        await withRustSources(files, (read) =>
            check(files, read, (file, message) => errors.push(file + ': ' + message)),
        );
        return errors.join('\n');
    }

    test('lint allowances need specific reasons and size suppressions are rejected', async () => {
        const allowed = await sourceErrors(
            {
                'engine/src/lib.rs': [
                    '#[cfg_attr(feature = "parser", allow(unused_imports, reason = "Parser hooks are absent without this feature"))]',
                    'use crate::parser;',
                ].join('\n'),
            },
            (files, read, fail) => checkLintSuppressions(files, read, fail),
        );
        assert.equal(allowed, '');

        const rejected = await sourceErrors(
            {
                'engine/src/lib.rs': [
                    '#[allow(unused_imports, reason = "needed")] use crate::optional;',
                    '#[allow(clippy::too_many_arguments, reason = "keeps a legacy signature")] fn call() {}',
                    '#[allow(clippy::too_many_lines, reason = "formerly accepted allow")] fn allowed_size() {}',
                    '#[expect(clippy::too_many_lines, reason = "formerly accepted expect")] fn expected_size() {}',
                    '#[cfg_attr(feature = "legacy", allow(clippy::too_many_lines, reason = "formerly conditional"))] fn conditional_size() {}',
                ].join('\n'),
            },
            (files, read, fail) => checkLintSuppressions(files, read, fail),
        );
        assert.match(rejected, /add a specific lint reason or remove the suppression/);
        assert.match(rejected, /remove size-related lint suppression and split the responsibility or signature/);
        assert.equal(
            (rejected.match(/remove size-related lint suppression and split the responsibility or signature/g) ?? [])
                .length,
            4,
        );
    });

    test('validateInventory rejects every too-many-lines text and parsed suppression', () => {
        const file = 'crates/archlens-engine/src/lib.rs';
        const reason = 'The visitor keeps one traversal state across nested declarations';
        const inventory = {
            ...emptyInventory,
            longFunctions: [
                {
                    path: file,
                    item: 'visit',
                    reportedLines: 121,
                    featureScopes: ['default'],
                    reason,
                    originalLocation: 'engine/src/lib.rs',
                },
            ],
        };
        const longFunction = { path: 'engine/src/lib.rs', item: 'visit' };
        const suppression = {
            path: file,
            item: 'visit',
            text: '#[expect(clippy::too_many_lines, reason = "' + reason + '")]',
            attributeKind: 'attribute_item',
            itemKind: 'function_item',
            reason,
            line: 1,
        };
        const findings = (candidateInventory, candidateSuppression) => {
            const errors = [];
            validateInventory(candidateInventory, new Map(), [longFunction], [candidateSuppression], (error) =>
                errors.push(error),
            );
            return errors.join('\n');
        };
        const retiredDiagnostic = /remove retired longFunctions/;
        const sizeDiagnostic = /remove size-related lint suppression and split the responsibility or signature/;
        const textAllow = {
            ...suppression,
            text: '#[allow(clippy::too_many_lines, reason = "' + reason + '")] ',
        };
        const parsedExpect = { ...suppression, directive: 'expect', lints: ['clippy::too_many_lines'] };
        const parsedAllow = { ...textAllow, directive: 'allow', lints: ['clippy::too_many_lines'] };

        assert.equal(Object.prototype.hasOwnProperty.call(emptyInventory, 'longFunctions'), false);
        assert.match(findings({ ...emptyInventory, longFunctions: [] }, suppression), retiredDiagnostic);
        for (const candidate of [suppression, textAllow, parsedExpect, parsedAllow]) {
            const rejected = findings(inventory, candidate);
            assert.match(rejected, retiredDiagnostic);
            assert.match(rejected, sizeDiagnostic);
        }
        assert.match(findings(inventory, { ...parsedExpect, reason: 'different justification' }), sizeDiagnostic);
    });
};
