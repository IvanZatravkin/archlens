// @feature decision-and-execution-analysis

import type { DeclRef, NativeCompilerNode, QuerySession } from '../core/engine-contract';
import type { Location } from '../core/model';
import type { Expression } from './model';

type Compiler = QuerySession['ast'];
type Node = NativeCompilerNode;

// @topic decision-gate-extraction
export interface ExpressionReaderOptions {
    readonly session: QuerySession;
    readonly bindingDefaults: ReadonlySet<number>;
    readonly written: ReadonlySet<number>;
    readonly functionBody?: Node;
    readonly access: (node: Node) => { position: number; path: string[]; optional: boolean } | undefined;
    readonly refs: (node: Node) => string[];
    readonly location: (node: Node) => Location;
    readonly relative: (path: string) => string | undefined;
    readonly text: (node: Node) => string;
    readonly syntacticDiagnostics: ReadonlySet<string>;
}

function isFunctionBodyBoundary(ts: Compiler, node: Node): boolean {
    return (
        ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isConstructorDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node)
    );
}

function unwrap(ts: Compiler, expression: Node): Node {
    while (
        ts.isParenthesizedExpression(expression) ||
        ts.isAsExpression(expression) ||
        ts.isTypeAssertion(expression) ||
        ts.isNonNullExpression(expression) ||
        ts.isSatisfiesExpression(expression)
    )
        expression = expression.expression;
    return expression;
}

// @topic decision-gate-extraction
/** A selected signature can be borrowed from either branch of a conditional initializer. */
export function matchesDecisionTarget(session: QuerySession, target: DeclRef, call: Node, body: Node): boolean {
    const ts = session.ast;
    const matches = (node: Node) => {
        const ref = session.declarationAt(node);
        return ref?.file === target.file && ref.kind === target.kind && ref.start === target.start;
    };
    const owner =
        ts.isConstructorDeclaration(body) || ts.isArrowFunction(body) || ts.isFunctionExpression(body)
            ? body.parent
            : body;
    if (matches(body) || matches(owner)) return true;
    if (target.kind !== 'variable' || !(ts.isCallExpression(call) || ts.isNewExpression(call))) return false;

    // Follow only immutable aliases. Overload declarations can share one executable body.
    const seen = new Set<Node>();
    let operand = unwrap(ts, call.expression);
    while (!seen.has(operand)) {
        if (!ts.isIdentifier(operand) && !ts.isPropertyAccessExpression(operand)) return false;
        const [raw] = session.symbols([ts.isPropertyAccessExpression(operand) ? operand.name : operand]);
        const [symbol] = raw ? session.aliases([raw]) : [];
        if (!symbol) return false;
        const [declarations] = session.symbolDeclarations([symbol]);
        if (!declarations || declarations.includes(undefined)) return false;
        if (seen.size && (declarations.includes(body) || declarations.includes(owner)))
            return declarations.every(
                (node) =>
                    node === body ||
                    node === owner ||
                    (node && (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && !node.body),
            );
        const [alias] = declarations;
        if (
            declarations.length !== 1 ||
            !alias ||
            (!seen.size && !matches(alias)) ||
            !ts.isVariableDeclaration(alias) ||
            !ts.isVariableDeclarationList(alias.parent) ||
            !(alias.parent.flags & ts.NodeFlags.Const) ||
            !alias.initializer
        )
            return false;
        seen.add(operand);
        operand = unwrap(ts, alias.initializer);
    }
    return false;
}

// @topic decision-gate-extraction
export function createExpressionReader(options: ExpressionReaderOptions) {
    const { session } = options;
    const ts = session.ast;

    function valueSymbol(node: Node) {
        return node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? session.shorthands([node.parent])[0]
            : session.symbols([node])[0];
    }

    function read(raw: Node, depth = 0): Expression {
        const expression = unwrap(ts, raw),
            common = { text: options.text(raw), refs: options.refs(raw), location: options.location(raw) },
            unknown = (reason: string): Expression => ({ ...common, kind: 'unknown', reason });
        const source = raw.getSourceFile();
        const relativePath =
            session.pathOf(source) ?? (session.isDependency(source) ? undefined : options.relative(source.fileName));

        if (relativePath !== undefined && options.syntacticDiagnostics.has(relativePath))
            return unknown('Syntactic diagnostics in this source file; expression interpretation disabled.');
        if (depth > 18) return unknown('Expression depth exceeds the bounded evaluator.');

        const access = options.access(expression);
        if (access) {
            if (options.bindingDefaults.has(access.position))
                return unknown('Destructuring defaults/rest are not evaluated.');
            if (options.written.has(access.position))
                return unknown(
                    'This parameter or one of its properties is assigned in the body; value propagation is disabled.',
                );
            if (access.optional && access.path.length > 1)
                return unknown('Multi-step optional access is not evaluated.');
            if (access.path.length && options.functionBody) {
                let priorCall = false;
                function scan(node: Node) {
                    if (node !== options.functionBody && isFunctionBodyBoundary(ts, node)) return;
                    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.end <= raw.getStart())
                        priorCall = true;
                    if (!priorCall) node.forEachChild(scan);
                }
                scan(options.functionBody);
                if (priorCall) return unknown('Property read follows a call; alias/getter effects are not modeled.');
            }
            return {
                ...common,
                kind: 'input',
                parameter: access.position,
                path: access.path,
                optionalAccess: access.optional,
            };
        }

        if (expression.kind === ts.SyntaxKind.TrueKeyword || expression.kind === ts.SyntaxKind.FalseKeyword)
            return { ...common, kind: 'literal', value: expression.kind === ts.SyntaxKind.TrueKeyword };
        if (expression.kind === ts.SyntaxKind.NullKeyword) return { ...common, kind: 'literal', value: null };
        if (ts.isStringLiteralLikeNode(expression)) return { ...common, kind: 'literal', value: expression.text };
        if (ts.isNumericLiteral(expression))
            return Number.isFinite(Number(expression.text))
                ? { ...common, kind: 'literal', value: Number(expression.text) }
                : unknown('Non-finite numeric literal is outside the serializable evaluator.');

        if (ts.isIdentifier(expression) && expression.text === 'undefined') {
            const symbol = valueSymbol(expression);
            const declarations = symbol ? (session.symbolDeclarations([symbol])[0] ?? []) : [];
            // A missing declaration handle cannot prove that `undefined` is unshadowed; installed dependencies stay external.
            if (
                declarations.every((declaration) => {
                    if (declaration === undefined) return false;
                    const declSource = declaration.getSourceFile();
                    return (
                        session.pathOf(declSource) === undefined &&
                        (session.isDependency(declSource) || options.relative(declSource.fileName) === undefined)
                    );
                })
            )
                return { ...common, kind: 'undefined' };
        }
        if (ts.isConditionalExpression(expression))
            return {
                ...common,
                kind: 'conditional',
                operands: [
                    read(expression.condition, depth + 1),
                    read(expression.whenTrue, depth + 1),
                    read(expression.whenFalse, depth + 1),
                ],
            };
        if (ts.isBinaryExpression(expression)) {
            const operator = ts.tokenToString(expression.operatorToken.kind) ?? '';
            if (['&&', '||', '??', '===', '!==', '<', '<=', '>', '>='].includes(operator))
                return {
                    ...common,
                    kind: 'binary',
                    op: operator,
                    operands: [read(expression.left, depth + 1), read(expression.right, depth + 1)],
                };
        }
        if (
            ts.isPrefixUnaryExpression(expression) &&
            (expression.operator === ts.SyntaxKind.ExclamationToken ||
                expression.operator === ts.SyntaxKind.MinusToken ||
                expression.operator === ts.SyntaxKind.PlusToken)
        )
            return {
                ...common,
                kind: 'unary',
                op: ts.tokenToString(expression.operator)!,
                operands: [read(expression.operand, depth + 1)],
            };
        if (ts.isObjectLiteralExpression(expression)) {
            const fields: Record<string, Expression> = Object.create(null);
            // Accessors/spreads/computed keys and __proto__ setters can overwrite values; preserve presence without guessing fields.
            if (
                expression.properties.length > 64 ||
                expression.properties.some(
                    (property) =>
                        (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) ||
                        (property.name && ts.isComputedPropertyName(property.name)) ||
                        (ts.isPropertyAssignment(property) &&
                            (ts.isIdentifier(property.name) || ts.isStringLiteralLikeNode(property.name)) &&
                            property.name.text === '__proto__'),
                )
            )
                return {
                    ...common,
                    kind: 'object',
                    reason: 'Object presence known; spread/accessor/computed members not evaluated.',
                };
            for (const property of expression.properties) {
                if (ts.isPropertyAssignment(property))
                    fields[
                        ts.isIdentifier(property.name) ||
                        ts.isStringLiteralLikeNode(property.name) ||
                        ts.isNumericLiteral(property.name)
                            ? property.name.text
                            : property.name.getText()
                    ] = read(property.initializer, depth + 1);
                else if (ts.isShorthandPropertyAssignment(property) && ts.isIdentifier(property.name))
                    fields[property.name.text] = read(property.name, depth + 1);
            }
            return { ...common, kind: 'object', fields };
        }
        if (ts.isArrayLiteralExpression(expression))
            return { ...common, kind: 'array', reason: 'Only array presence is modeled, not its members.' };
        if (ts.isIdentifier(expression)) {
            const symbol = valueSymbol(expression);
            const [declaration] = symbol ? session.valueDeclarations([symbol]) : [];
            if (
                declaration &&
                ts.isVariableDeclaration(declaration) &&
                declaration.initializer &&
                ts.isVariableDeclarationList(declaration.parent) &&
                declaration.parent.flags & ts.NodeFlags.Const
            )
                return {
                    ...common,
                    refs: [...new Set([...common.refs, ...options.refs(declaration.initializer)])].sort(),
                    kind: 'unknown',
                    reason: 'Local alias is not value-propagated; inspect its declaration.',
                };
        }
        return unknown(
            ts.isCallExpression(expression) || ts.isNewExpression(expression)
                ? 'Call/constructor results are not executed or inferred.'
                : 'Expression is outside the bounded literal/input evaluator.',
        );
    }

    return read;
}
