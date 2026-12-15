import type { QueryContext, TypeScriptCollection } from 'arch-engine/querying';
import type { Location } from '../core/model';
import type { Expression } from './model';

type Project = NonNullable<QueryContext['project']>;
type Checker = ReturnType<Project['getTypeChecker']>['compilerObject'];
type Compiler = NonNullable<TypeScriptCollection['compiler']>;
type Node = Parameters<TypeScriptCollection['positionOf']>[0];

export interface ExpressionReaderOptions {
    readonly compiler: Compiler;
    readonly checker: Checker;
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

export function createExpressionReader(options: ExpressionReaderOptions) {
    const { compiler: ts, checker } = options;

    function valueSymbol(node: Node) {
        return node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? checker.getShorthandAssignmentValueSymbol(node.parent)
            : checker.getSymbolAtLocation(node);
    }

    function unwrap(expression: Node): Node {
        while (
            ts.isParenthesizedExpression(expression) ||
            ts.isAsExpression(expression) ||
            ts.isTypeAssertionExpression(expression) ||
            ts.isNonNullExpression(expression) ||
            ts.isSatisfiesExpression(expression)
        )
            expression = expression.expression;
        return expression;
    }

    function read(raw: Node, depth = 0): Expression {
        const expression = unwrap(raw),
            common = { text: options.text(raw), refs: options.refs(raw), location: options.location(raw) },
            unknown = (reason: string): Expression => ({ ...common, kind: 'unknown', reason });
        const sourcePath = raw.getSourceFile().fileName;

        if (options.syntacticDiagnostics.has(options.relative(sourcePath) ?? sourcePath))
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
        if (ts.isStringLiteralLike(expression)) return { ...common, kind: 'literal', value: expression.text };
        if (ts.isNumericLiteral(expression))
            return Number.isFinite(Number(expression.text))
                ? { ...common, kind: 'literal', value: Number(expression.text) }
                : unknown('Non-finite numeric literal is outside the serializable evaluator.');

        if (ts.isIdentifier(expression) && expression.text === 'undefined') {
            const symbol = valueSymbol(expression);
            if (!symbol?.declarations?.some((declaration) => options.relative(declaration.getSourceFile().fileName)))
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
                            (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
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
                        ts.isStringLiteralLike(property.name) ||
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
            const declaration = valueSymbol(expression)?.valueDeclaration;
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
