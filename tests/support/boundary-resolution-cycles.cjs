'use strict';

const fs = require('node:fs');
const path = require('node:path');

module.exports = function registerResolutionCycleCases(test, fixture) {
    const { assert, inventoryFindings, pictureCycleFindings, picturesCycleFixture } = fixture;
    return {
        topLevelCycleBaselines: () => {
            test('top-level cycle baselines allow unchanged edges and block new or stale edges', async () => {
                const baseline = [
                    { crate: 'pictures', from: 'a', to: 'b', exampleSite: 'pictures/src/a.rs:1' },
                    { crate: 'pictures', from: 'b', to: 'a', exampleSite: 'pictures/src/b.rs:1' },
                ];
                assert.equal(await pictureCycleFindings(picturesCycleFixture(), baseline), '');

                const converted = await pictureCycleFindings(picturesCycleFixture(), baseline, new Set(['a']));
                assert.match(converted, /converted-family cycle edge a -> b cannot be frozen/);

                const newCycle = await pictureCycleFindings(picturesCycleFixture(true), baseline);
                assert.match(newCycle, /unlisted production module cycle edge d -> c/);

                const stale = await pictureCycleFindings(picturesCycleFixture(), [
                    ...baseline,
                    { crate: 'pictures', from: 'c', to: 'd', exampleSite: 'pictures/src/c.rs:1' },
                ]);
                assert.match(stale, /stale frozen production module cycle edge c -> d/);
            });
        },
        pictureCycleInventoryRetired: () => {
            test('retired picture cycle rows leave live cycle detection blocking', async () => {
                const inventoryFile = path.resolve(__dirname, '../../scripts/rust-boundaries/inventory.json');
                const inventory = JSON.parse(fs.readFileSync(inventoryFile, 'utf8'));
                assert.equal(Object.prototype.hasOwnProperty.call(inventory, 'preexistingCycleEdges'), false);
                for (const key of [
                    'productionFileLines',
                    'fileSlackLines',
                    'oversizedFiles',
                    'exceptionalFiles',
                    'preexistingCycleEdges',
                ]) {
                    const policy =
                        key === 'preexistingCycleEdges'
                            ? 'detected module cycles are blocking'
                            : 'Rust file sizes use the shared scripts/source-size counter';
                    assert.equal(
                        inventoryFindings({ [key]: null }),
                        'scripts/rust-boundaries/inventory.json: remove retired ' + key + '; ' + policy,
                    );
                }
                const liveCycle = await pictureCycleFindings(picturesCycleFixture(true));
                assert.match(liveCycle, /production module cycle c -> d -> c/);
            });
        },
        namedModuleReexportCycle: () => {
            test('a module re-export keeps its cycle edge at the named public surface', async () => {
                const preexistingCycleEdges = [
                    { crate: 'pictures', from: 'render', to: 'facts', exampleSite: 'pictures/src/render.rs:1' },
                    { crate: 'pictures', from: 'facts', to: 'views', exampleSite: 'pictures/src/facts.rs:1' },
                    { crate: 'pictures', from: 'views', to: 'render', exampleSite: 'pictures/src/views.rs:1' },
                ];
                const result = await pictureCycleFindings(
                    {
                        'pictures/src/lib.rs': 'pub mod render; pub mod facts; pub mod views;',
                        'pictures/src/render.rs': 'use crate::facts::CoverageSource; pub struct RenderedPicture;',
                        'pictures/src/facts.rs': 'pub use crate::views::types as CoverageSource;',
                        'pictures/src/views.rs':
                            'pub mod types { pub struct CoverageSource; } use crate::render::RenderedPicture;',
                    },
                    preexistingCycleEdges,
                );
                assert.equal(result, '');
            });
        },
    };
};
