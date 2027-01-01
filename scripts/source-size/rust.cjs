'use strict';

const { Language, Parser } = require('web-tree-sitter');
const { rustParserWasmPath } = require('arch-engine/rust');
const { TS7_DATA_PATH } = require('./limits.cjs');

const COMMENTS = new Set(['line_comment', 'block_comment']);

function syntaxFailure(root, file) {
    if (root.hasError) throw new Error(file + ': Rust syntax parse failed');
}

function codeLines(source, root) {
    const masked = source.split('');
    const stack = [root];
    while (stack.length) {
        const node = stack.pop();
        if (COMMENTS.has(node.type)) {
            for (let i = node.startIndex; i < node.endIndex; i++) {
                if (masked[i] !== '\n') masked[i] = ' ';
            }
        } else {
            stack.push(...node.namedChildren);
        }
    }
    return masked
        .join('')
        .split('\n')
        .filter((line) => line.trim()).length;
}

function includeString(node) {
    if (node?.type !== 'macro_invocation') return false;
    const [name, tokens] = node.namedChildren;
    if (name?.text !== 'include_str' || tokens?.type !== 'token_tree') return false;
    return tokens.namedChildren.length === 1 && tokens.namedChildren[0].type === 'string_literal';
}

function isTs7DataTable(root) {
    const items = root.namedChildren.filter((node) => !COMMENTS.has(node.type));
    if (items.length !== 1 || items[0].type !== 'const_item') return false;
    const declaration = items[0];
    if (declaration.childForFieldName('name')?.text !== 'TS7_LIB_FILES') return false;
    const value = declaration.childForFieldName('value');
    const array = value?.namedChildren.find((node) => node.type === 'array_expression');
    if (value?.type !== 'reference_expression' || !array || !array.namedChildren.length) return false;
    return array.namedChildren.every((tuple) => {
        if (tuple.type !== 'tuple_expression' || tuple.namedChildren.length !== 2) return false;
        return tuple.namedChildren[0].type === 'string_literal' && includeString(tuple.namedChildren[1]);
    });
}

async function createRustCounter() {
    await Parser.init();
    const parser = new Parser();
    parser.setLanguage(await Language.load(rustParserWasmPath()));
    return {
        count(source, file) {
            const tree = parser.parse(source);
            try {
                syntaxFailure(tree.rootNode, file);
                return {
                    lines: codeLines(source, tree.rootNode),
                    ...(file === TS7_DATA_PATH ? { dataOnly: isTs7DataTable(tree.rootNode) } : {}),
                };
            } finally {
                tree.delete();
            }
        },
        close() {
            parser.delete();
        },
    };
}

module.exports = { createRustCounter, isTs7DataTable };
