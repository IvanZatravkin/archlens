'use strict';

const { validateTs7Data } = require('../../scripts/rust-boundaries/source-shape.cjs');
const { withRustSources } = require('../../scripts/rust-boundaries/syntax.cjs');
const { gate } = require('../../scripts/check-source-size.cjs');
const { createRustCounter } = require('../../scripts/source-size/rust.cjs');
const { FILE_LIMIT, TS7_DATA_PATH } = require('../../scripts/source-size/limits.cjs');

module.exports = function registerSourceTs7Tests(test, fixture, ts7DataSource) {
    const { assert } = fixture;

    async function sourceErrors(entries, check) {
        const files = new Map(Object.entries(entries));
        const errors = [];
        await withRustSources(files, (read) =>
            check(files, read, (file, message) => errors.push(file + ': ' + message)),
        );
        return errors.join('\n');
    }

    test('TS7 data stays a data-only declaration at its designated path', async () => {
        const file = 'tsrs/src/ts7_libs/files.rs';
        const source = ts7DataSource();
        assert.ok(source.split('\n').filter((line) => line.trim()).length > FILE_LIMIT);
        const valid = await sourceErrors({ [file]: source }, (files, read, fail) => validateTs7Data(files, read, fail));
        assert.equal(valid, '');

        const wrongPath = await sourceErrors({ 'tsrs/src/ts7_libs/moved.rs': source }, (files, read, fail) =>
            validateTs7Data(files, read, fail),
        );
        assert.match(wrongPath, /move the TS7_LIB_FILES data declaration to tsrs\/src\/ts7_libs\/files\.rs/);

        const extraItem = await sourceErrors({ [file]: source + '\npub fn load() {}\n' }, (files, read, fail) =>
            validateTs7Data(files, read, fail),
        );
        assert.match(extraItem, /keep only the TS7_LIB_FILES data declaration in this file/);
    });

    test('TS7 data exemption is necessary only while its legal table exceeds the syntax line limit', async () => {
        const sourceFile = 'tsrs/src/ts7_libs/files.rs';
        const compactSource = ts7DataSource(true);
        const compactShape = await sourceErrors({ [sourceFile]: compactSource }, (files, read, fail) =>
            validateTs7Data(files, read, fail),
        );
        assert.equal(compactShape, '');

        const rust = await createRustCounter();
        try {
            const dataFile = TS7_DATA_PATH;
            const active = rust.count(ts7DataSource(), dataFile);
            const compact = rust.count(compactSource, dataFile);
            assert.equal(active.dataOnly, true);
            assert.ok(active.lines > FILE_LIMIT);
            assert.equal(compact.dataOnly, true);
            assert.ok(compact.lines <= FILE_LIMIT);

            const ordinaryFile = { path: 'crates/archlens-engine/src/small.rs', lines: 1 };
            assert.deepEqual(
                gate([{ path: dataFile, lines: active.lines }, ordinaryFile], {
                    path: dataFile,
                    status: 'active',
                    lines: active.lines,
                }),
                [],
            );
            const stale = gate([{ path: dataFile, lines: compact.lines }, ordinaryFile], {
                path: dataFile,
                status: compact.lines <= FILE_LIMIT ? 'stale' : 'active',
                lines: compact.lines,
            });
            assert.equal(stale.length, 1);
            assert.equal(
                stale[0],
                dataFile +
                    ': data-only exception is stale; it must remain over ' +
                    FILE_LIMIT +
                    ' lines and contain only the ordered include_str! table.',
            );
        } finally {
            rust.close();
        }
    });
};
