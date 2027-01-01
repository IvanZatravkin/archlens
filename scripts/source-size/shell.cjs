'use strict';

function mark(state, text, line = state.line) {
    if (String(text).trim()) state.rows.add(line);
}

function fail(state, message) {
    throw new Error(state.file + ':' + state.line + ': unsupported shell syntax: ' + message);
}

function delimiter(state, start) {
    const source = state.source;
    let index = start;
    let value = '';
    while (/\s/.test(source[index] ?? '') && source[index] !== '\n') index++;
    while (index < source.length && !/[\s;&|<>]/.test(source[index])) {
        const character = source[index];
        if (character === "'" || character === '"') {
            const end = source.indexOf(character, index + 1);
            if (end < 0) fail(state, 'unterminated here-document delimiter');
            value += source.slice(index + 1, end);
            index = end + 1;
        } else if (character === '\\') {
            if (index + 1 >= source.length) fail(state, 'unfinished delimiter escape');
            value += source[index + 1];
            index += 2;
        } else if (character === '$' || character === String.fromCharCode(96)) {
            fail(state, 'expanded here-document delimiter');
        } else {
            value += character;
            index++;
        }
    }
    if (!value) fail(state, 'missing here-document delimiter');
    return { value, index };
}

function consumeHeredocs(state, cursor) {
    const source = state.source;
    for (const item of state.heredocs.splice(0)) {
        let found = false;
        while (cursor <= source.length) {
            const end = source.indexOf('\n', cursor);
            const stop = end < 0 ? source.length : end;
            const body = source.slice(cursor, stop);
            const terminator = item.stripTabs ? body.replace(/^\t+/, '') : body;
            mark(state, body);
            if (terminator === item.value) {
                found = true;
                cursor = end < 0 ? source.length : end + 1;
                state.line += end < 0 ? 0 : 1;
                break;
            }
            if (end < 0) break;
            cursor = end + 1;
            state.line++;
        }
        if (!found) fail(state, 'missing here-document terminator ' + item.value);
    }
    return cursor;
}

function consumeArithmetic(state) {
    const end = state.source.indexOf('))', state.index + 3);
    if (end < 0) fail(state, 'unterminated arithmetic expansion');
    const text = state.source.slice(state.index, end + 2);
    text.split('\n').forEach((part, offset) => mark(state, part, state.line + offset));
    state.line += text.split('\n').length - 1;
    state.index = end + 2;
    state.word = true;
}

function scanQuoted(state, character, next) {
    if (state.quote === "'") {
        mark(state, character);
        if (character === "'") state.quote = '';
        if (character === '\n') state.line++;
        state.index++;
        return true;
    }
    if (state.quote !== '"') return false;
    if (character === '$' && next === '(') {
        if (state.source[state.index + 2] === '(') consumeArithmetic(state);
        else {
            mark(state, '$');
            mark(state, '(');
            state.substitutions.push({ type: 'paren', quote: '"', depth: 0 });
            state.quote = '';
            state.index += 2;
            state.word = false;
        }
        return true;
    }
    if (character === String.fromCharCode(96)) {
        mark(state, character);
        state.substitutions.push({ type: 'backtick', quote: '"' });
        state.quote = '';
        state.index++;
        state.word = false;
        return true;
    }
    mark(state, character);
    if (character === '\\' && next) {
        mark(state, next);
        if (next === '\n') state.line++;
        state.index += 2;
        return true;
    }
    if (character === '"') state.quote = '';
    if (character === '\n') state.line++;
    state.index++;
    return true;
}

function scanStep(state) {
    const source = state.source;
    const character = source[state.index];
    const next = source[state.index + 1];
    if (scanQuoted(state, character, next)) return;
    if (character === '\\') {
        state.rows.add(state.line);
        if (next === '\n') {
            state.index += 2;
            state.line++;
        } else if (next) {
            state.word = true;
            state.index += 2;
        } else fail(state, 'unfinished escape');
        return;
    }
    if (character === "'" || character === '"') {
        mark(state, character);
        state.quote = character;
        state.word = true;
        state.index++;
        return;
    }
    const top = state.substitutions.at(-1);
    if (character === String.fromCharCode(96) && top?.type === 'backtick') {
        mark(state, character);
        state.quote = state.substitutions.pop().quote;
        state.word = true;
        state.index++;
        return;
    }
    if (character === String.fromCharCode(96)) {
        mark(state, character);
        state.substitutions.push({ type: 'backtick', quote: '' });
        state.word = false;
        state.index++;
        return;
    }
    if (character === '$' && next === '(') {
        if (source[state.index + 2] === '(') {
            consumeArithmetic(state);
            return;
        }
        mark(state, '$');
        mark(state, '(');
        state.substitutions.push({ type: 'paren', quote: '', depth: 0 });
        state.index += 2;
        state.word = false;
        return;
    }
    if (character === '(' && top?.type === 'paren') {
        top.depth++;
        mark(state, character);
        state.word = false;
        state.index++;
        return;
    }
    if (character === ')' && top?.type === 'paren') {
        mark(state, character);
        if (top.depth) top.depth--;
        else state.quote = state.substitutions.pop().quote;
        state.word = false;
        state.index++;
        return;
    }
    if ((character === '<' && next === '(') || (character === '>' && next === '(')) {
        fail(state, 'process substitution');
    }
    if (character === '<' && next === '<') {
        scanHereDocument(state);
        return;
    }
    if (character === '#' && !state.word) {
        while (state.index < source.length && source[state.index] !== '\n') state.index++;
        return;
    }
    if (character === '\n') {
        state.index++;
        state.line++;
        state.word = false;
        if (state.heredocs.length) state.index = consumeHeredocs(state, state.index);
        return;
    }
    if (/\s/.test(character)) {
        state.word = false;
        state.index++;
        return;
    }
    if (';&|(){}'.includes(character) || '<>'.includes(character)) {
        mark(state, character);
        state.word = false;
        state.index++;
        return;
    }
    mark(state, character);
    state.word = true;
    state.index++;
}

function scanHereDocument(state) {
    const source = state.source;
    if (source[state.index + 2] === '<') fail(state, 'here-string');
    const stripTabs = source[state.index + 2] === '-';
    const start = state.index + (stripTabs ? 3 : 2);
    const item = delimiter(state, start);
    mark(state, '<<');
    if (stripTabs) mark(state, '-');
    mark(state, source.slice(start, item.index));
    state.heredocs.push({ value: item.value, stripTabs });
    state.index = item.index;
    state.word = true;
}

function countShell(source, file) {
    const state = {
        file,
        source,
        rows: new Set(),
        heredocs: [],
        substitutions: [],
        index: 0,
        line: 1,
        word: false,
        quote: '',
    };
    while (state.index < source.length) scanStep(state);
    if (state.quote) fail(state, 'unterminated quote');
    if (state.substitutions.length) fail(state, 'unterminated substitution');
    if (state.heredocs.length) fail(state, 'here-document has no command newline');
    return { lines: state.rows.size, functions: [] };
}

module.exports = { countShell };
