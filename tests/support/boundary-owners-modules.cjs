'use strict';

module.exports = function registerOwnerModuleTests(test, fixture) {
    const { assert, familyFindings } = fixture;
    return {
        familyEntryPaths: () => {
            test('family entry paths stop at child modules while named exports and owner-local child use pass', async () => {
                const entry = [{ file: 'analysis/src/execution.rs' }];
                const base = {
                    'analysis/src/lib.rs': 'mod execution;',
                    'analysis/src/execution.rs': 'mod a; mod b;',
                    'analysis/src/execution/a.rs': 'use super::b::named; fn call() { named(); super::b::entry(); }',
                    'analysis/src/execution/b.rs':
                        'mod private_child; pub(super) fn entry() {} pub(super) use self::private_child::item as named; fn own() { private_child::item(); }',
                    'analysis/src/execution/b/private_child.rs': 'pub(super) fn item() {}',
                };
                const accepted = await familyFindings(base, entry);
                assert.equal(accepted.errors, '');

                const sameNameShadow = await familyFindings(
                    {
                        ...base,
                        'analysis/src/execution/b.rs':
                            'mod html; pub(super) use html::html; fn own() { html::html(); }',
                        'analysis/src/execution/b/html.rs': 'pub(super) fn html() {} pub(super) fn hidden() {}',
                        'analysis/src/execution/a.rs': 'use super::b::html; fn call() { html(); }',
                    },
                    entry,
                );
                assert.equal(sameNameShadow.errors, '');

                const bypasses = [
                    'use super::b::private_child::item as bypass;',
                    'use super::b::{private_child::item as bypass};',
                    'use crate::execution::b::private_child::item as bypass;',
                    'use super::b::*; use private_child::item as bypass;',
                    'fn local() { use super::b; b::private_child::item(); }',
                ];
                for (const statement of bypasses) {
                    const blocked = await familyFindings(
                        { ...base, 'analysis/src/execution/a.rs': statement + ' fn call() { let _ = bypass; }' },
                        entry,
                    );
                    assert.match(blocked.errors, /not visible|glob path reaches a child module/);
                }

                const moduleReexport = await familyFindings(
                    {
                        ...base,
                        'analysis/src/execution/b.rs': 'mod private_child; pub(super) use private_child as child_api;',
                    },
                    entry,
                );
                assert.match(moduleReexport.errors, /re-export of child module child_api/);

                const globReexport = await familyFindings(
                    {
                        ...base,
                        'analysis/src/execution/b.rs': 'mod private_child; pub(super) use private_child::*;',
                        'analysis/src/execution/b/private_child.rs': 'pub fn item() {}',
                    },
                    entry,
                );
                assert.match(globReexport.errors, /glob re-export of child module private_child/);

                const widenedWithoutCaller = await familyFindings(
                    {
                        ...base,
                        'analysis/src/execution/a.rs': '',
                        'analysis/src/execution/b.rs': 'pub(super) mod private_child;',
                    },
                    entry,
                );
                assert.match(
                    widenedWithoutCaller.errors,
                    /converted child execution::b::private_child is mounted pub\(super\)/,
                );
            });
        },
        convertedSiblingCycles: () => {
            test('converted sibling cycles fail with both sites and one-way references remain valid', async () => {
                const entry = [{ file: 'analysis/src/execution.rs' }];
                const base = {
                    'analysis/src/lib.rs': 'mod execution;',
                    'analysis/src/execution.rs': 'mod a; mod b; mod c;',
                    'analysis/src/execution/a.rs': 'use super::b::run; pub(super) fn enter() { run(); }',
                    'analysis/src/execution/b.rs': 'use super::a::enter; pub(super) fn run() { enter(); }',
                    'analysis/src/execution/c.rs': '',
                };
                const cycle = await familyFindings(base, entry);
                assert.match(cycle.errors, /execution production module cycle a -> b -> a/);
                assert.match(cycle.errors, /execution\/a\.rs:1.*execution\/b\.rs:1/);

                const namedReexportCycle = await familyFindings(
                    {
                        ...base,
                        'analysis/src/execution.rs': 'mod a; mod b; mod c; pub(super) use b::run;',
                        'analysis/src/execution/a.rs': 'use super::run; pub(super) fn enter() { run(); }',
                    },
                    entry,
                );
                assert.match(namedReexportCycle.errors, /execution production module cycle a -> b -> a/);

                const oneWay = await familyFindings(
                    {
                        ...base,
                        'analysis/src/execution/b.rs': 'pub(super) fn run() {}',
                        'analysis/src/execution/c.rs': 'use super::b::run; fn call() { run(); }',
                    },
                    entry,
                );
                assert.equal(oneWay.errors, '');
            });
        },
    };
};
