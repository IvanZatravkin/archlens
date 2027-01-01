'use strict';

function rustSource(lines) {
    const body = Array.from(
        { length: lines - 2 },
        (_, index) => '    const ITEM_' + index + ': usize = ' + index + ';',
    );
    return 'macro_rules! items { () => {\n' + body.join('\n') + '\n} }\n';
}

function scriptSource(lines, statement = 'const item_') {
    return (
        '// ignored comment\n' +
        Array.from({ length: lines }, (_, index) => statement + index + ' = ' + index + ';').join('\n')
    );
}

function pythonSource(lines) {
    return (
        '# ignored comment\n' + Array.from({ length: lines }, (_, index) => 'item_' + index + ' = ' + index).join('\n')
    );
}

function shellSource(lines) {
    return '# ignored comment\n' + Array.from({ length: lines }, (_, index) => 'echo item_' + index).join('\n');
}

module.exports = { pythonSource, rustSource, scriptSource, shellSource };
