'use strict';

module.exports = function registerBoundaryCycleTests(test, fixture) {
    const { assert, modules, pictureCycleFindings, withRustSources } = fixture;
    const { checkBoundaryNotices } = require('../../scripts/rust-boundaries/notices.cjs');

    async function noticeMessages(fileSources) {
        const files = new Map(Object.entries(fileSources));
        const messages = [];
        await withRustSources(files, (read) => {
            const tree = modules(
                'pictures',
                files,
                read,
                { views: { entries: [] }, formats: { entries: [] } },
                () => {},
                [{ file: 'pictures/src/lib.rs' }],
            );
            checkBoundaryNotices(tree, (message) => messages.push(message));
        });
        return messages.join('\n');
    }

    test('resolved re-export back edges form a production cycle', async () => {
        const cycle = await pictureCycleFindings({
            'pictures/src/lib.rs': 'pub mod api; pub mod model;',
            'pictures/src/api.rs': 'pub use crate::model::Record;',
            'pictures/src/model.rs': 'use crate::api::Record; pub struct Record;',
        });
        assert.match(cycle, /production module cycle api -> model -> api/);
    });

    test('mounted modules without a resolved back edge remain acyclic', async () => {
        const result = await pictureCycleFindings({
            'pictures/src/lib.rs': 'pub mod api; pub mod model;',
            'pictures/src/api.rs': 'pub use crate::model::Record;',
            'pictures/src/model.rs': 'pub struct Record;',
        });
        assert.equal(result, '');
    });

    test('identical nonempty resolved sibling importers produce an advisory with locations', async () => {
        const result = await noticeMessages({
            'pictures/src/lib.rs': 'mod reader; mod model; mod store; mod unused;',
            'pictures/src/reader.rs': 'use crate::model::Record; use crate::store::Store;',
            'pictures/src/model.rs': 'pub struct Record;',
            'pictures/src/store.rs': 'pub struct Store;',
            'pictures/src/unused.rs': 'pub struct Unused;',
        });
        assert.match(result, /model and .*store share the same nonempty resolved importer set/);
        assert.match(result, /pictures\/src\/lib\.rs:1/);
        assert.match(result, /pictures\/src\/reader\.rs:1/);
        assert.match(result, /which decision can change independently/);
    });

    test('different or empty resolved sibling importer sets produce no sibling advisory', async () => {
        const result = await noticeMessages({
            'pictures/src/lib.rs': 'mod reader; mod writer; mod model; mod store; mod unused;',
            'pictures/src/reader.rs': 'use crate::model::Record;',
            'pictures/src/writer.rs': 'use crate::store::Store;',
            'pictures/src/model.rs': 'pub struct Record;',
            'pictures/src/store.rs': 'pub struct Store;',
            'pictures/src/unused.rs': 'pub struct Unused;',
        });
        assert.equal(result, '');
    });

    test('types dominated by one-call forwarding methods produce an advisory', async () => {
        const result = await noticeMessages({
            'pictures/src/lib.rs': 'mod facade;',
            'pictures/src/facade.rs': [
                'struct Inner;',
                'pub struct Facade { inner: Inner }',
                'impl Facade {',
                'pub fn read(&self, value: usize) -> usize { /* () and {} are comments */ (self.inner).read(((value))) }',
                'pub fn write(&self, value: usize) { self.inner.write(/* ; and () */ ((value))); }',
                '}',
            ].join('\n'),
        });
        assert.match(result, /type facade::Facade has 2 of 2 non-test methods as one-call forwards/);
        assert.match(result, /pictures\/src\/facade\.rs:/);
        assert.match(result, /which operations can change independently/);
    });

    test('tuple constructors and nested argument calls are not one-call forwarding', async () => {
        const result = await noticeMessages({
            'pictures/src/lib.rs': 'mod facade;',
            'pictures/src/facade.rs': [
                'struct Inner(usize);',
                'pub struct Constructor;',
                'impl Constructor {',
                'pub fn make(&self, value: usize) -> Inner { Inner(/* () */ value) }',
                '}',
                'pub struct Nested { inner: Inner }',
                'impl Nested {',
                'pub fn call(&self, value: usize) { self.inner.call(((make_value(value)))); }',
                '}',
            ].join('\n'),
        });
        assert.equal(result, '');
    });

    test('types without a dominant set of one-call forwards produce no type advisory', async () => {
        const result = await noticeMessages({
            'pictures/src/lib.rs': 'mod facade;',
            'pictures/src/facade.rs': [
                'struct Inner;',
                'pub struct Mixed { inner: Inner }',
                'impl Mixed {',
                'pub fn forward(&self) { self.inner.forward(); }',
                'pub fn compute(&self) { let value = 1; self.inner.compute(value); }',
                'pub fn combine(&self) { self.inner.first(); self.inner.second(); }',
                '}',
            ].join('\n'),
        });
        assert.equal(result, '');
    });
};
