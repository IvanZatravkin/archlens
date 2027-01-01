'use strict';

module.exports = function registerResolutionMacroCases(test, fixture) {
    const { assert, pictureCycleFindings } = fixture;
    return {
        itemMacros: () => {
            test('item macros resolve missing names only when their tokens cannot hide modules or re-exports', async () => {
                const macroCycle = await pictureCycleFindings({
                    'pictures/src/lib.rs': 'pub mod a; pub mod b;',
                    'pictures/src/a.rs':
                        'macro_rules! generated { ($name:ident) => { pub enum $name { Variant } }; } generated!(Made); pub fn back(_: crate::b::Back) {}',
                    'pictures/src/b.rs': 'pub struct Back; pub fn made(_: crate::a::Made::Variant) {}',
                });
                assert.match(macroCycle, /production module cycle a -> b -> a/);
                assert.doesNotMatch(macroCycle, /no declaration here/);

                const withoutMacro = await pictureCycleFindings({
                    'pictures/src/lib.rs': 'pub mod a; pub mod b;',
                    'pictures/src/a.rs': '',
                    'pictures/src/b.rs': 'pub fn made(_: crate::a::Made) {}',
                });
                assert.match(withoutMacro, /no declaration here/);

                const hiddenReexport = await pictureCycleFindings({
                    'pictures/src/lib.rs': 'pub mod a; pub mod b;',
                    'pictures/src/a.rs':
                        'macro_rules! generated { () => { pub use crate::b::Back as Made; }; } generated!();',
                    'pictures/src/b.rs': 'pub struct Back; pub fn made(_: crate::a::Made) {}',
                });
                assert.match(hiddenReexport, /no declaration here/);

                const hiddenModule = await pictureCycleFindings({
                    'pictures/src/lib.rs': 'pub mod a; pub mod b;',
                    'pictures/src/a.rs':
                        'macro_rules! generated { ($name:ident) => { mod $name; }; } generated!(Made);',
                    'pictures/src/b.rs': 'pub fn made(_: crate::a::Made::Variant) {}',
                });
                assert.match(hiddenModule, /no declaration here/);

                const preludeType = await pictureCycleFindings({
                    'pictures/src/lib.rs': 'pub mod a; pub use a::*; pub mod b;',
                    'pictures/src/a.rs':
                        'macro_rules! generated { ($name:ident) => { pub struct $name; }; } generated!(Made);',
                    'pictures/src/b.rs': 'fn read() { let _ = f64::from_bits(0); }',
                });
                assert.equal(preludeType, '');
            });
        },
    };
};
