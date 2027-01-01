'use strict';

const FILE_LIMIT = 400;
const FUNCTION_LIMIT = 120;
const TS7_DATA_PATH = 'crates/archlens-tsrs/src/ts7_libs/files.rs';

function fileFinding(file, lines, language) {
    if (lines <= FILE_LIMIT) return undefined;
    const correction =
        language === 'rust'
            ? 'move one decision with its inputs and tests into a child.'
            : 'extract the operation or fixture the entry calls.';
    return file + ': ' + lines + ' code lines (limit ' + FILE_LIMIT + '); ' + correction;
}

function functionFinding(file, fn) {
    if (fn.lines <= FUNCTION_LIMIT) return undefined;
    return (
        file +
        ':' +
        fn.name +
        ' at line ' +
        fn.line +
        ': ' +
        fn.lines +
        ' code lines (limit ' +
        FUNCTION_LIMIT +
        '); name the phase or split setup from assertions.'
    );
}

module.exports = { FILE_LIMIT, FUNCTION_LIMIT, TS7_DATA_PATH, fileFinding, functionFinding };
