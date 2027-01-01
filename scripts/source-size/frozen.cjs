'use strict';

const fs = require('node:fs');
const path = require('node:path');

function validateFrozenPaths(paths) {
    if (!Array.isArray(paths)) throw new Error('frozen paths must be an array');
    const seen = new Set();
    let prior = '';
    for (const item of paths) {
        if (
            typeof item !== 'string' ||
            !item ||
            item.startsWith('/') ||
            item.includes('\\') ||
            item.split('/').some((part) => !part || part === '.' || part === '..') ||
            /[?*{}[\]]/.test(item)
        ) {
            throw new Error('invalid frozen source path: ' + JSON.stringify(item));
        }
        if (seen.has(item)) throw new Error('duplicate frozen source path: ' + item);
        if (prior && item.localeCompare(prior) < 0) throw new Error('frozen source paths must be sorted');
        seen.add(item);
        prior = item;
    }
    return seen;
}

function loadFrozen(root) {
    const file = path.join(root, 'scripts/source-size/frozen.json');
    let data;
    try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        throw new Error(file + ': cannot read frozen paths: ' + error.message, { cause: error });
    }
    if (!data || Object.keys(data).length !== 1 || !Object.hasOwn(data, 'paths')) {
        throw new Error(file + ': expected only a paths array');
    }
    return validateFrozenPaths(data.paths);
}

module.exports = { loadFrozen, validateFrozenPaths };
