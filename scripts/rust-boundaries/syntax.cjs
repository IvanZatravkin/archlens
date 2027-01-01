'use strict';

const { Language, Parser } = require('web-tree-sitter');
const { rustParserWasmPath } = require('arch-engine/rust');
const { extractPathAttribute, parseLintAttribute, stripAttributeComments } = require('./attributes.cjs');
const { collectNestedConstImpls, declaration, declarationTypes, itemName, visibility } = require('./declarations.cjs');

function testOnly(attribute) {
    const text = attribute.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|\s/g, '');
    if (/^#!?\[test\]$/.test(text)) return true;
    const condition = /^#!?\[cfg\((.*)\)\]$/.exec(text)?.[1];
    if (!condition?.includes('test')) return false;
    const tokens = condition.match(/"[^"]*"|[(),]|[^"(),]+/g);
    let i = 0;
    function value() {
        const predicate = tokens[i++];
        if (tokens[i] !== '(') {
            while (tokens[i] && !/^[,)]$/.test(tokens[i])) i++;
            return predicate === 'test' ? false : undefined;
        }
        i++;
        const args = [];
        while (tokens[i] && tokens[i] !== ')') {
            args.push(value());
            if (tokens[i] === ',') i++;
        }
        i++;
        if (predicate === 'not') return args[0] === undefined ? undefined : !args[0];
        if (predicate === 'all') return args.includes(false) ? false : args.includes(undefined) ? undefined : true;
        if (predicate === 'any') return args.includes(true) ? true : args.includes(undefined) ? undefined : false;
    }
    return value() === false;
}

const blank = (text) => text.replace(/[^\n]/g, ' ');
const trivia = new Set(['attribute_item', 'line_comment', 'block_comment']);

function physicalLineCount(source, excluded = []) {
    if (!source.length) return 0;
    let count = 0;
    let start = 0;
    while (start < source.length) {
        const newline = source.indexOf('\n', start);
        const end = newline === -1 ? source.length : newline;
        const row = source.slice(start, end);
        const covered = excluded.some((span) => span.start <= start && span.end >= end);
        let remaining = '';
        let cursor = start;
        for (const span of excluded) {
            const left = Math.max(start, span.start);
            const right = Math.min(end, span.end);
            if (right <= left) continue;
            remaining += source.slice(cursor, left);
            cursor = Math.max(cursor, right);
        }
        remaining += source.slice(cursor, end);
        if ((!covered && !row.trim()) || remaining.trim()) count++;
        start = newline === -1 ? source.length : newline + 1;
    }
    return count;
}

function excludedTestSpans(root) {
    const spans = [];
    for (const attr of root.descendantsOfType(['attribute_item', 'inner_attribute_item'])) {
        if (!testOnly(attr.text)) continue;
        if (attr.type === 'inner_attribute_item') {
            spans.push({ start: attr.startIndex, end: attr.parent.endIndex });
            continue;
        }
        let start = attr.startIndex;
        for (let prev = attr.previousNamedSibling; prev && trivia.has(prev.type); prev = prev.previousNamedSibling) {
            if (prev.type === 'attribute_item') start = prev.startIndex;
        }
        let item = attr.nextNamedSibling;
        while (item && trivia.has(item.type)) item = item.nextNamedSibling;
        if (item) spans.push({ start, end: item.endIndex });
    }
    return spans.sort((left, right) => left.start - right.start);
}

function mount(node) {
    const name = itemName(node);
    let path;
    for (let attr = node.previousNamedSibling; attr && trivia.has(attr.type); attr = attr.previousNamedSibling) {
        if (attr.type === 'attribute_item') path ??= extractPathAttribute(attr.text);
    }
    return {
        name,
        path,
        visibility: visibility(node),
        line: node.startPosition.row + 1,
        bodyStart: node.childForFieldName('body')?.startIndex,
        bodyEnd: node.childForFieldName('body')?.endIndex,
        bodyNode: node.childForFieldName('body'),
    };
}

function isRelevantLint(lint) {
    return (
        lint === 'warnings' ||
        lint === 'clippy::too_many_lines' ||
        lint === 'clippy::all' ||
        lint === 'clippy::pedantic' ||
        lint === 'clippy::restriction'
    );
}

function collectSuppressions(root, source, excluded) {
    const inTestSpan = (node) => excluded.some((span) => span.start <= node.startIndex && span.end >= node.endIndex);
    const suppressions = [];
    for (const attribute of root.descendantsOfType(['attribute_item', 'inner_attribute_item'])) {
        const calls = parseLintAttribute(attribute.text).filter((call) => call.lints.some(isRelevantLint));
        if (!calls.length) continue;
        let item = attribute.type === 'inner_attribute_item' ? attribute.parent : attribute.nextNamedSibling;
        while (item && trivia.has(item.type)) item = item.nextNamedSibling;
        let impl = item?.parent;
        while (impl && impl.type !== 'impl_item') impl = impl.parent;
        for (const call of calls) {
            suppressions.push({
                text: attribute.text,
                directive: call.directive,
                lints: call.lints,
                attributeKind: attribute.type,
                itemKind: item?.type,
                itemName: item && itemName(item),
                implType: impl?.childForFieldName('type')?.text,
                implTrait: impl?.childForFieldName('trait')?.text,
                reason: call.reason,
                start: attribute.startIndex,
                end: item?.endIndex ?? attribute.endIndex,
                line: source.slice(0, attribute.startIndex).split('\n').length,
                testOnly: item ? inTestSpan(item) : false,
            });
        }
    }
    return { inTestSpan, suppressions };
}

function maskSource(root, source, excluded) {
    const parts = [];
    const macros = [];
    let offset = 0;
    for (const node of root.descendantsOfType([
        ...trivia,
        'inner_attribute_item',
        'char_literal',
        'string_literal',
        'raw_string_literal',
        'mod_item',
        'macro_definition',
    ])) {
        const start = node.startIndex;
        if (start < offset || node.type === 'mod_item') continue;
        let end = node.endIndex;
        if (node.type === 'macro_definition') {
            macros.push({ name: node.childForFieldName('name').text, start, end });
            continue;
        }
        if (node.type === 'string_literal' && /^"[\w.-]+"$/.test(node.text)) continue;
        const excludedSpan = excluded.find((span) => span.start === start);
        if (excludedSpan) end = excludedSpan.end;
        parts.push(source.slice(offset, start), blank(source.slice(start, end)));
        offset = end;
    }
    return { code: parts.join('') + source.slice(offset), macros };
}

function buildScope(context, start, end, scopeNode) {
    const { code, modules, excluded, source, suppressions, inTestSpan, root } = context;
    const children = [];
    const testOnlyChildren = [];
    const pieces = [];
    let cursor = start;
    for (const child of modules) {
        const parent = child.node.parent;
        if (
            !scopeNode ||
            parent?.startIndex !== scopeNode.startIndex ||
            parent?.endIndex !== scopeNode.endIndex ||
            child.start < cursor ||
            child.start >= end
        )
            continue;
        const body =
            child.bodyStart === undefined
                ? undefined
                : buildScope(context, child.bodyStart + 1, child.bodyEnd - 1, child.bodyNode);
        const mountFact = {
            name: child.name,
            path: child.path,
            visibility: child.visibility,
            line: child.line,
            body,
            testOnly: child.testOnly,
        };
        (child.testOnly ? testOnlyChildren : children).push(mountFact);
        pieces.push(code.slice(cursor, child.start), blank(code.slice(child.start, child.end)));
        cursor = child.end;
    }
    const direct = scopeNode?.namedChildren ?? [];
    const declarations = direct
        .filter((node) => declarationTypes.has(node.type))
        .map((node) => declaration(node, excluded, source, physicalLineCount, trivia));
    const itemMacroCalls = direct
        .filter(
            (node) =>
                node.type === 'macro_invocation' ||
                (node.type === 'expression_statement' &&
                    node.namedChildren.some((child) => child.type === 'macro_invocation')),
        )
        .map((node) => node.text);
    for (const node of direct) {
        if (node.type !== 'const_item' && node.type !== 'static_item') continue;
        const value = node.childForFieldName('value');
        if (value) collectNestedConstImpls(value, excluded, source, declarations, physicalLineCount, trivia);
    }
    const uses = scopeNodes(root, 'use_declaration', start, end).map((node) => ({
        text: node.text,
        visibility: visibility(node),
        start: node.startIndex,
        end: node.endIndex,
        line: source.slice(0, node.startIndex).split('\n').length,
        testOnly: inTestSpan(node),
    }));
    const paths = scopeNodes(root, ['scoped_identifier', 'scoped_type_identifier', 'generic_type'], start, end).map(
        (node) => ({
            kind: node.type,
            text: node.text,
            start: node.startIndex,
            end: node.endIndex,
            line: source.slice(0, node.startIndex).split('\n').length,
            testOnly: inTestSpan(node),
        }),
    );
    return {
        children,
        testOnlyChildren,
        declarations,
        itemMacroCalls,
        uses,
        paths,
        suppressions: suppressions.filter((item) => item.start >= start && item.end <= end),
        start,
        end,
        code: pieces.join('') + code.slice(cursor, end),
        line: source.slice(0, start).split('\n').length,
    };
}

function scopeNodes(root, type, start, end) {
    return root.descendantsOfType(type).filter((node) => node.startIndex >= start && node.endIndex <= end);
}

function describe(root, source) {
    const excluded = excludedTestSpans(root);
    const { inTestSpan, suppressions } = collectSuppressions(root, source, excluded);
    const modules = root.descendantsOfType('mod_item').map((node) => ({
        ...mount(node),
        node,
        start: node.startIndex,
        end: node.endIndex,
        testOnly: inTestSpan(node),
    }));
    const { code, macros } = maskSource(root, source, excluded);
    const scope = buildScope({ root, code, modules, excluded, source, suppressions, inTestSpan }, 0, code.length, root);
    return {
        code,
        scope,
        macros,
        physicalLines: physicalLineCount(source, excluded),
        excludedTestSpans: excluded,
        declarations: scope.declarations,
        uses: scope.uses,
        paths: scope.paths,
        attributes: root.descendantsOfType(['attribute_item', 'inner_attribute_item']).map((node) => ({
            text: node.text,
            line: node.startPosition.row + 1,
        })),
        suppressions,
        moduleNames: modules.map((mod) => mod.name).filter(Boolean),
        productionModuleNames: modules
            .filter((mod) => !mod.testOnly)
            .map((mod) => mod.name)
            .filter(Boolean),
    };
}

async function withRustSources(files, check) {
    await Parser.init();
    const language = await Language.load(rustParserWasmPath());
    const parser = new Parser();
    const cache = new Map();
    try {
        parser.setLanguage(language);
        return check((file) => {
            if (!cache.has(file)) {
                const source = files.get(file);
                const tree = parser.parse(source);
                try {
                    cache.set(file, describe(tree.rootNode, source));
                } finally {
                    tree.delete();
                }
            }
            return cache.get(file);
        });
    } finally {
        parser.delete();
    }
}

module.exports = { withRustSources, blank, physicalLineCount, parseLintAttribute, stripAttributeComments };
