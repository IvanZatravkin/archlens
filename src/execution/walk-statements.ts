// @feature decision-and-execution-analysis

import type { NativeCompilerNode as CompilerNode } from '../core/engine-contract';
import type { BindingNameNode, ExecutionCompiler, ExpressionNode, Invocation, ValueState } from './value-state';

// @topic points-to-execution
export interface StatementWalker {
    values: ValueState;
    compiler: ExecutionCompiler;
    key(...parts: (string | number)[]): string;
    evaluate(expression: ExpressionNode | undefined, invocation: Invocation): Set<string>;
    bind(name: BindingNameNode, incoming: Set<string>, invocation: Invocation): void;
}

// @topic points-to-execution
/** Walks local normal flow; exception and loop feasibility remain opaque. */
export function walkStatement(node: CompilerNode, invocation: Invocation, state: StatementWalker): boolean {
    const { compiler } = state;
    if (compiler.isFunctionLike(node)) return true;
    if (compiler.isClassLikeDeclaration(node)) {
        for (const member of node.members) {
            if (
                compiler.isPropertyDeclaration(member) &&
                member.initializer &&
                member.modifiers?.some((modifier) => modifier.kind === compiler.SyntaxKind.StaticKeyword)
            ) {
                state.evaluate(member.initializer, invocation);
            }
            if (compiler.isClassStaticBlockDeclaration(member)) walkStatement(member.body, invocation, state);
        }
        return true;
    }
    if (compiler.isBlock(node) || compiler.isSourceFile(node)) {
        for (const statement of node.statements) {
            if (!walkStatement(statement, invocation, state)) return false;
        }
        return true;
    }
    if (compiler.isIfStatement(node)) {
        state.evaluate(node.expression, invocation);
        const condition = unwrap(node.expression, compiler);
        if (condition.kind === compiler.SyntaxKind.TrueKeyword) {
            return walkStatement(node.thenStatement, invocation, state);
        }
        if (condition.kind === compiler.SyntaxKind.FalseKeyword) {
            return node.elseStatement ? walkStatement(node.elseStatement, invocation, state) : true;
        }
        const thenContinues = walkStatement(node.thenStatement, invocation, state);
        const elseContinues = node.elseStatement ? walkStatement(node.elseStatement, invocation, state) : true;
        return thenContinues || elseContinues;
    }
    if (compiler.isVariableDeclaration(node)) {
        state.bind(node.name, state.evaluate(node.initializer, invocation), invocation);
        return true;
    }
    if (compiler.isReturnStatement(node)) {
        state.values.addSet(
            state.values.returns,
            state.key(invocation.context, invocation.procedure),
            state.evaluate(node.expression, invocation),
        );
        return false;
    }
    if (compiler.isThrowStatement(node)) {
        state.evaluate(node.expression, invocation);
        return false;
    }
    if (compiler.isExpression(node)) {
        state.evaluate(node, invocation);
        return true;
    }
    // Keep callback void so forEachChild visits every sibling branch (e.g. try/catch/finally or multi-declarator statements).
    node.forEachChild((child) => {
        walkStatement(child, invocation, state);
    });
    return true;
}

function unwrap(expression: ExpressionNode, compiler: ExecutionCompiler): ExpressionNode {
    let node = expression;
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
