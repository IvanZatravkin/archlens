// @feature decision-and-execution-analysis

import type { NativeCompilerNode, QuerySession } from '../core/engine-contract';
import type { Location } from '../core/model';
import type { GuardRef, Operation } from './model';

export type OperationCompiler = QuerySession['ast'];
export type OperationNode = NativeCompilerNode;
export type OperationSymbol = NonNullable<ReturnType<QuerySession['symbols']>[number]>;

export const MAX_DECISION_OPERATIONS = 240;
export const OPERATION_LIMIT_MESSAGE =
    'Only the first 240 operation blocks are expanded; full declaration source remains available.';
export const ROOT_LEXICAL_REGION_ID = '';

// @topic decision-gate-extraction
export interface OperationInput {
    readonly kind: Operation['kind'];
    readonly label: string;
    readonly text: string;
    readonly displayText?: string;
    readonly location: Location;
    readonly guards: readonly GuardRef[];
    readonly region: readonly string[];
    readonly lexicalRegionId?: string;
    readonly refs: readonly string[];
    readonly targetId?: string;
    readonly writtenSymbolId?: string;
    readonly callbacks: Operation['callbacks'];
    readonly terminal?: Operation['terminal'];
}

// @topic decision-gate-extraction
export interface DecisionRegion {
    readonly region: string[];
    readonly lexicalRegionId: string;
}

// @topic decision-gate-extraction
export interface ParameterWriteTarget {
    readonly position: number;
}

// @topic decision-gate-extraction
export interface ParameterWriteOptions {
    readonly compiler: OperationCompiler;
    readonly session: QuerySession;
    readonly body: OperationNode;
    readonly access: (node: OperationNode) => ParameterWriteTarget | undefined;
    readonly positionForSymbol?: (symbol: OperationSymbol) => number | undefined;
}

// @topic decision-gate-extraction
/** Keep operation IDs local to the function and preserve the producer's source evidence. */
export function compilerOperation(index: number, input: OperationInput): Operation {
    return {
        ...input,
        id: `o${index}`,
        guards: [...input.guards],
        region: [...input.region],
        refs: [...input.refs],
        ...(input.lexicalRegionId !== undefined ? { lexicalRegionId: input.lexicalRegionId } : {}),
    };
}

// @topic decision-gate-extraction
/** Append an operation up to the per-function expansion cap, recording a limit when truncated. */
export function appendOperation(operations: Operation[], input: OperationInput, limits: Set<string>): boolean {
    if (operations.length >= MAX_DECISION_OPERATIONS) {
        limits.add(OPERATION_LIMIT_MESSAGE);
        return false;
    }
    operations.push(compilerOperation(operations.length, input));
    return true;
}

// @topic decision-gate-extraction
/** Try/catch/finally paths are labeled lexical regions, not a control-flow graph. */
export function tryRegions(region: readonly string[]): { try: string[]; catch: string[]; finally: string[] } {
    return {
        try: [...region, 'try'],
        catch: [...region, 'catch'],
        finally: [...region, 'finally'],
    };
}

// @topic decision-gate-extraction
/** Return the root lexical region outside all try/catch/finally blocks. */
export function rootDecisionRegion(): DecisionRegion {
    return { region: [], lexicalRegionId: ROOT_LEXICAL_REGION_ID };
}

// @topic decision-gate-extraction
/** Resolve a stable lexical region ID from an operation's explicit ID or legacy label path. */
export function lexicalRegionId(input: {
    readonly lexicalRegionId?: string;
    readonly region: readonly string[];
}): string {
    if (input.lexicalRegionId !== undefined) return input.lexicalRegionId;
    return input.region.length ? input.region.join('/') : ROOT_LEXICAL_REGION_ID;
}

function isRegionArray(value: DecisionRegion | readonly string[]): value is readonly string[] {
    return Array.isArray(value);
}

// @topic decision-gate-extraction
/** Allocate distinct lexical region IDs for sibling and nested try/catch/finally blocks within a function. */
export function createTryRegionFactory(): (parent?: DecisionRegion | readonly string[]) => {
    try: DecisionRegion;
    catch: DecisionRegion;
    finally: DecisionRegion;
} {
    let nextTryIndex = 0;
    return (parent = rootDecisionRegion()) => {
        const index = nextTryIndex++;
        const parentRegion = isRegionArray(parent) ? parent : parent.region;
        const parentId = isRegionArray(parent)
            ? parent.length
                ? parent.join('/')
                : ROOT_LEXICAL_REGION_ID
            : parent.lexicalRegionId;
        const prefix = parentId && parentId !== ROOT_LEXICAL_REGION_ID ? `${parentId}/` : '';
        return {
            try: { region: [...parentRegion, 'try'], lexicalRegionId: `${prefix}try:${index}` },
            catch: { region: [...parentRegion, 'catch'], lexicalRegionId: `${prefix}catch:${index}` },
            finally: { region: [...parentRegion, 'finally'], lexicalRegionId: `${prefix}finally:${index}` },
        };
    };
}

// @topic decision-gate-extraction
/** Assignments, updates and deletes invalidate values read from that parameter root. */
export function invalidatedInputs<T extends { position: number }>(writes: Iterable<T>): Set<number> {
    return new Set([...writes].map(({ position }) => position));
}

function unwrapExpression(compiler: OperationCompiler, node: OperationNode): OperationNode {
    while (
        compiler.isParenthesizedExpression(node) ||
        compiler.isAsExpression(node) ||
        compiler.isTypeAssertion(node) ||
        compiler.isNonNullExpression(node) ||
        compiler.isSatisfiesExpression(node)
    ) {
        node = node.expression;
    }
    return node;
}

function isFunctionLikeNode(compiler: OperationCompiler, node: OperationNode): boolean {
    return (
        compiler.isFunctionDeclaration(node) ||
        compiler.isMethodDeclaration(node) ||
        compiler.isConstructorDeclaration(node) ||
        compiler.isGetAccessorDeclaration(node) ||
        compiler.isSetAccessorDeclaration(node) ||
        compiler.isFunctionExpression(node) ||
        compiler.isArrowFunction(node)
    );
}

// @topic decision-gate-extraction
/**
 * Collect parameter positions written in a function body, including destructuring, dynamic member writes,
 * and function-scoped `var` loop/body redeclarations while leaving `let`/`const`/`using` block shadows intact.
 */
export function collectParameterWrites(options: ParameterWriteOptions): Set<number> {
    const { compiler, session, body, access, positionForSymbol } = options;
    const writes: ParameterWriteTarget[] = [];
    const blockScoped =
        compiler.NodeFlags.Let | compiler.NodeFlags.Const | compiler.NodeFlags.Using | compiler.NodeFlags.AwaitUsing;

    function recordBindingTarget(name: OperationNode): void {
        if (compiler.isIdentifier(name)) {
            const target = access(name);
            if (target) {
                writes.push({ position: target.position });
                return;
            }
            if (positionForSymbol) {
                const [symbol] = session.symbols([name]);
                const position = symbol ? positionForSymbol(symbol) : undefined;
                if (position !== undefined) writes.push({ position });
            }
            return;
        }
        if (compiler.isObjectBindingPattern(name) || compiler.isArrayBindingPattern(name)) {
            for (const element of name.elements) {
                if (compiler.isBindingElement(element) && element.name) recordBindingTarget(element.name);
            }
        }
    }

    function recordExpressionTarget(raw: OperationNode): void {
        const node = unwrapExpression(compiler, raw);
        if (compiler.isObjectLiteralExpression(node)) {
            for (const property of node.properties) {
                if (compiler.isShorthandPropertyAssignment(property)) {
                    const [symbol] = session.shorthands([property]);
                    const position = symbol && positionForSymbol ? positionForSymbol(symbol) : undefined;
                    if (position !== undefined) writes.push({ position });
                    else {
                        const target = access(property.name);
                        if (target) writes.push({ position: target.position });
                    }
                } else if (compiler.isPropertyAssignment(property)) {
                    recordExpressionTarget(property.initializer);
                } else if (compiler.isSpreadAssignment(property)) {
                    recordExpressionTarget(property.expression);
                }
            }
            return;
        }
        if (compiler.isArrayLiteralExpression(node)) {
            for (const element of node.elements) {
                if (compiler.isSpreadElement(element)) recordExpressionTarget(element.expression);
                else if (!compiler.isOmittedExpression(element)) recordExpressionTarget(element);
            }
            return;
        }
        const target = access(node);
        if (target) writes.push({ position: target.position });
        else if (compiler.isPropertyAccessExpression(node) || compiler.isElementAccessExpression(node)) {
            recordExpressionTarget(node.expression);
        }
    }

    function visit(node: OperationNode, inNestedScope: boolean): void {
        const nested =
            inNestedScope ||
            (node !== body && (isFunctionLikeNode(compiler, node) || compiler.isClassStaticBlockDeclaration(node)));
        if (compiler.isBinaryExpression(node) && compiler.isAssignmentOperator(node.operatorToken.kind)) {
            recordExpressionTarget(node.left);
        } else if (
            (compiler.isPrefixUnaryExpression(node) || compiler.isPostfixUnaryExpression(node)) &&
            (node.operator === compiler.SyntaxKind.PlusPlusToken ||
                node.operator === compiler.SyntaxKind.MinusMinusToken)
        ) {
            recordExpressionTarget(node.operand);
        } else if (compiler.isDeleteExpression(node)) {
            recordExpressionTarget(node.expression);
        } else if (compiler.isForOfStatement(node) || compiler.isForInStatement(node)) {
            if (compiler.isExpression(node.initializer)) {
                recordExpressionTarget(node.initializer);
            } else if (
                !nested &&
                compiler.isVariableDeclarationList(node.initializer) &&
                !(node.initializer.flags & blockScoped)
            ) {
                for (const declaration of node.initializer.declarations) recordBindingTarget(declaration.name);
            }
        } else if (!nested && compiler.isVariableDeclarationList(node) && !(node.flags & blockScoped)) {
            const parent = node.parent;
            if (!parent || (!compiler.isForOfStatement(parent) && !compiler.isForInStatement(parent))) {
                for (const declaration of node.declarations) {
                    if (declaration.initializer) recordBindingTarget(declaration.name);
                }
            }
        }
        node.forEachChild((child) => visit(child, nested));
    }

    visit(body, false);
    return invalidatedInputs(writes);
}

// @topic decision-gate-extraction
/** A property write has a target only when the checker resolved a single declaration identity. */
export function resolvedWriteTarget<T>(
    isSimpleAssignment: boolean,
    declarationIds: readonly (T | undefined)[],
): T | undefined {
    if (!isSimpleAssignment) return;
    const unique = new Set(declarationIds.filter((id): id is T => id !== undefined));
    return unique.size === 1 ? [...unique][0] : undefined;
}

/**
 * Only module-level and namespace variables are graph declarations. A function-, block- or loop-scoped variable
 * has no declaration entity, so a write to it has no target.
 */
function isLocalVariableDeclaration(compiler: OperationCompiler, declaration: OperationNode): boolean {
    if (!compiler.isVariableDeclaration(declaration)) return false;
    const statement = declaration.parent.parent;
    if (!compiler.isVariableStatement(statement)) return true;
    const scope = statement.parent;
    return !(compiler.isSourceFile(scope) || compiler.isModuleBlock(scope));
}

// @topic decision-gate-extraction
/** Resolve the target declaration ID for a simple assignment, leaving unresolved, partial, local or compound writes absent. */
export function writtenDeclarationId(
    compiler: OperationCompiler,
    session: QuerySession,
    node: OperationNode,
    resolveDeclarationId: (declaration: OperationNode) => string | undefined,
): string | undefined {
    const assigned = compiler.isExpressionStatement(node) ? node.expression : node;
    if (!compiler.isBinaryExpression(assigned)) return undefined;
    const isSimple = assigned.operatorToken.kind === compiler.SyntaxKind.EqualsToken;
    if (!isSimple) return undefined;
    const target = compiler.isPropertyAccessExpression(assigned.left) ? assigned.left.name : assigned.left;
    const [symbol] = session.symbols([target]);
    const declarations = symbol ? (session.symbolDeclarations([symbol])[0] ?? []) : [];
    if (declarations.some((declaration) => declaration === undefined)) return undefined;
    return resolvedWriteTarget(
        isSimple,
        declarations.map((declaration) =>
            declaration && !isLocalVariableDeclaration(compiler, declaration)
                ? resolveDeclarationId(declaration)
                : undefined,
        ),
    );
}

// @topic decision-gate-extraction
/** Keep the source call as an operation while marking a returned call terminal. */
export function terminalKind(returned: boolean, thrown: boolean): Operation['terminal'] {
    if (returned) return 'return';
    if (thrown) return 'throw';
    return;
}

// @topic decision-gate-extraction
/** Retain the declaration keyword prefix for variable declarations whose getText() omits it. */
export function operationDisplayText(compiler: OperationCompiler, node: OperationNode, sourceText: string): string {
    if (!compiler.isVariableDeclaration(node) || !compiler.isVariableDeclarationList(node.parent)) {
        return sourceText;
    }
    const { flags } = node.parent;
    const prefix =
        (flags & compiler.NodeFlags.AwaitUsing) === compiler.NodeFlags.AwaitUsing
            ? 'await using '
            : flags & compiler.NodeFlags.Using
              ? 'using '
              : flags & compiler.NodeFlags.Const
                ? 'const '
                : flags & compiler.NodeFlags.Let
                  ? 'let '
                  : 'var ';
    return prefix + sourceText;
}

// @topic decision-gate-extraction
/** Collect immediate nested callback functions without descending into their bodies. */
export function deferredCallbacks(
    compiler: OperationCompiler,
    node: OperationNode,
    textOf: (node: OperationNode) => string,
    locationOf: (node: OperationNode) => Location,
): Operation['callbacks'] {
    const callbacks: Operation['callbacks'] = [];
    function visit(current: OperationNode): void {
        if (current !== node && isFunctionLikeNode(compiler, current)) {
            callbacks.push({ text: textOf(current), location: locationOf(current) });
            return;
        }
        current.forEachChild(visit);
    }
    visit(node);
    return callbacks;
}
