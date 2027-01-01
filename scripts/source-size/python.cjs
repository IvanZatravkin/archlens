'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const COUNTER = path.join(__dirname, 'count-python.py');

function countPython(source, file) {
    try {
        const output = execFileSync('python3', [COUNTER, file], {
            encoding: 'utf8',
            input: source,
            maxBuffer: 16 * 1024 * 1024,
        });
        return JSON.parse(output);
    } catch (error) {
        const detail = String(error.stderr || error.message).trim();
        throw new Error(detail.includes(file) ? detail : file + ': ' + detail, { cause: error });
    }
}

module.exports = { countPython };
