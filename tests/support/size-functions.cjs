'use strict';

function scriptFunction(lines) {
    const body = Array.from({ length: lines - 3 }, (_, index) => '    const value_' + index + ' = ' + index + ';');
    return 'const callback = (value) => {\n    // ignored comment\n' + body.join('\n') + '\n    return value;\n};\n';
}

function pythonFunction(lines) {
    const body = Array.from({ length: lines - 3 }, (_, index) => '    value_' + index + ' = ' + index);
    return (
        'def callback(value):\n    """counted docstring"""\n    # ignored comment\n' +
        body.join('\n') +
        '\n    return value\n'
    );
}

module.exports = { pythonFunction, scriptFunction };
