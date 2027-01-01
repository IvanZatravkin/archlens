'use strict';

function cleanName(name) {
    return name?.replace(/^r#/, '');
}

function pathParts(value) {
    if (typeof value !== 'string') return [];
    const stripped = value.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').trim();
    let text = '';
    let depth = 0;
    for (const char of stripped) {
        if (char === '<') depth++;
        if (!depth) text += char;
        if (char === '>' && depth) depth--;
    }
    text = text.trim();
    while (text.startsWith('(') && text.endsWith(')')) {
        let parenDepth = 0;
        let wrapsWhole = true;
        let hasTopComma = false;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (ch === '(') parenDepth++;
            else if (ch === ')') parenDepth--;
            else if (ch === ',' && parenDepth === 1) hasTopComma = true;
            if (parenDepth === 0 && i < text.length - 1) {
                wrapsWhole = false;
                break;
            }
        }
        if (!wrapsWhole || hasTopComma) break;
        text = text.slice(1, -1).trim();
    }
    if (!text || text.startsWith('<') || text.startsWith('(') || text.startsWith('[') || text.includes(',')) return [];
    text = text
        .replace(/r#(?=\w)/g, '')
        .replace(/\s/g, '')
        .replace(/:::+/g, '::');
    if (!text || text.startsWith('<')) return [];
    return text.split('::').filter(Boolean);
}

function parseUseTree(text) {
    const clause = /\buse\b([\s\S]*?);?$/.exec(text)?.[1] ?? '';
    const tokens = clause.match(/(?:r#)?[A-Za-z_]\w*|::|[{},*]/g) ?? [];
    const entries = [];
    let index = 0;

    function emit(parts, alias, glob) {
        const names = [...parts];
        if (names.at(-1) === 'self') names.pop();
        if (!names.length) return;
        entries.push({
            parts: names,
            name: cleanName(alias) ?? cleanName(names.at(-1)),
            glob,
        });
    }

    function list(prefix = []) {
        while (index < tokens.length) {
            if (tokens[index] === '}') {
                index++;
                return;
            }
            if (tokens[index] === ',') {
                index++;
                continue;
            }
            const parts = [...prefix];
            let alias;
            let glob = false;
            let group = false;
            while (index < tokens.length) {
                const token = tokens[index];
                if (/^(?:r#)?[A-Za-z_]\w*$/.test(token)) {
                    index++;
                    if (cleanName(token) === 'as') {
                        alias = tokens[index++];
                        break;
                    }
                    parts.push(cleanName(token));
                    continue;
                }
                if (token === '::') {
                    index++;
                    if (tokens[index] === '{') {
                        index++;
                        list(parts);
                        group = true;
                        break;
                    }
                    if (tokens[index] === '*') {
                        index++;
                        glob = true;
                        break;
                    }
                    continue;
                }
                if (token === '{') {
                    index++;
                    list(parts);
                    group = true;
                }
                break;
            }
            if (!group) emit(parts, alias, glob);
            while (index < tokens.length && tokens[index] !== ',' && tokens[index] !== '}') index++;
            if (tokens[index] === ',') index++;
            else if (tokens[index] === '}') {
                index++;
                return;
            }
        }
    }

    list();
    return entries;
}

module.exports = { cleanName, parseUseTree, pathParts };
