'use strict';

const path = require('node:path');
const ts = { ...require('typescript/ast'), ...require('typescript/ast/is') };
const { API } = require('typescript/sync');

const TRIVIA = new Set([
    ts.SyntaxKind.WhitespaceTrivia,
    ts.SyntaxKind.NewLineTrivia,
    ts.SyntaxKind.SingleLineCommentTrivia,
    ts.SyntaxKind.MultiLineCommentTrivia,
    ts.SyntaxKind.ShebangTrivia,
    ts.SyntaxKind.ConflictMarkerTrivia,
]);

function lineStarts(source) {
    const starts = [0];
    for (let index = source.indexOf('\n'); index >= 0; index = source.indexOf('\n', index + 1)) {
        starts.push(index + 1);
    }
    return starts;
}

function lineAt(starts, position) {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
        const middle = (low + high) >> 1;
        if (starts[middle] <= position) low = middle;
        else high = middle;
    }
    return low + 1;
}

function syntaxError(sourceFile, file, starts) {
    const issue = sourceFile.parseDiagnostics?.[0] ?? sourceFile.getParseDiagnostics?.()[0];
    if (!issue) return;
    throw new Error(
        file +
            ':' +
            lineAt(starts, issue.start ?? 0) +
            ': TypeScript syntax parse failed: ' +
            String(issue.messageText),
    );
}

function syntaxFailure(node, file, starts) {
    const malformed =
        node.kind === ts.SyntaxKind.MissingDeclaration || Boolean(node.flags & ts.NodeFlags.ThisNodeHasError);
    if (malformed) {
        throw new Error(file + ':' + lineAt(starts, node.pos ?? 0) + ': TypeScript syntax parse failed');
    }
}

function countTypeScript(sourceFile, source, file) {
    const starts = lineStarts(source);
    syntaxError(sourceFile, file, starts);
    const rows = new Set();
    const functions = [];
    function visit(node) {
        if (ts.isJSDoc(node) || TRIVIA.has(node.kind) || node.kind === ts.SyntaxKind.EndOfFileToken) return;
        syntaxFailure(node, file, starts);
        if (ts.isFunctionLikeDeclaration(node) && node.body) {
            functions.push({ node, start: node.getStart(sourceFile), end: node.end });
        }
        if (node.kind <= ts.SyntaxKind.LastToken) {
            const start = node.getStart(sourceFile);
            const pieces = source.slice(start, node.end).split('\n');
            pieces.forEach((piece, offset) => {
                if (piece.trim()) rows.add(lineAt(starts, start) + offset);
            });
            return;
        }
        for (const child of node.getChildren(sourceFile)) visit(child);
    }
    visit(sourceFile);
    return {
        lines: rows.size,
        functions: functions.map(({ node, start, end }) => {
            const first = lineAt(starts, start);
            const last = lineAt(starts, Math.max(start, end - 1));
            return {
                name: node.name?.getText(sourceFile) ?? '<anonymous>',
                line: first,
                lines: [...rows].filter((row) => row >= first && row <= last).length,
            };
        }),
    };
}

function createTypeScriptCounter() {
    const api = new API();
    return {
        count(source, file) {
            const filename = path.resolve(path.extname(file) ? file : file + '.js');
            const lease = api.createSourceFile(filename, source);
            try {
                return countTypeScript(lease.sourceFile, source, file);
            } finally {
                lease.dispose();
            }
        },
        close() {
            api.close();
        },
    };
}

module.exports = { countTypeScript, createTypeScriptCounter };
