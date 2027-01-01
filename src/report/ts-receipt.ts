// @feature checked-change-reports

import type { CompilerNode, CompilerType, QuerySession, Source } from '../core/engine-contract';
import { storedReviewSnapshot } from '../core/engine-snapshot';
import type { FlowSide, ReviewViewsData } from '../review/model';
import { withReportCompiler, type ReportQuery } from './ts-scope';
import { typeUncertainty } from './ts-type-walk';

// @topic ts-compiler-adapter
export interface TsReturnReceiptTarget {
    readonly file: string;
    readonly line: number;
    readonly column: number;
    readonly endLine?: number;
    readonly endColumn?: number;
    readonly kind?: 'calls' | 'constructs';
}

// @topic ts-compiler-adapter
export type TsReturnReceiptOutcome =
    | {
          readonly status: 'received';
          readonly returnType: string;
      }
    | {
          readonly status: 'not-received' | 'void-return';
          readonly detail: string;
          readonly returnType?: string;
      }
    | {
          readonly status: 'not-checked';
          readonly reason:
              | 'no-tsconfig'
              | 'compiler-unavailable'
              | 'call-not-found'
              | 'ambiguous-call'
              | 'unresolved-type'
              | 'unresolved-import';
          readonly detail: string;
      };

// @topic ts-compiler-adapter
export type TsReturnReceiptChecker = (targets: readonly TsReturnReceiptTarget[]) => TsReturnReceiptOutcome[];

function wrapper(ast: QuerySession['ast'], parent: CompilerNode): boolean {
    return (
        ast.isParenthesizedExpression(parent) ||
        ast.isAsExpression(parent) ||
        ast.isTypeAssertion(parent) ||
        ast.isNonNullExpression(parent) ||
        ast.isSatisfiesExpression(parent)
    );
}

function received(ast: QuerySession['ast'], node: CompilerNode): boolean {
    const k = ast.SyntaxKind;
    for (let parent = node.parent; parent; node = parent, parent = parent.parent) {
        if (wrapper(ast, parent) || ast.isAwaitExpression(parent)) continue;
        if (ast.isExpressionStatement(parent) || ast.isVoidExpression(parent)) return false;
        if (ast.isConditionalExpression(parent)) {
            if (parent.condition === node) return true;
            if (parent.whenTrue === node || parent.whenFalse === node) continue;
            return false;
        }
        if (ast.isForStatement(parent)) return parent.condition === node;
        if (ast.isBinaryExpression(parent)) {
            const op = parent.operatorToken.kind;
            if (op === k.CommaToken) {
                if (parent.right === node) continue;
                return false;
            }
            if (op === k.AmpersandAmpersandToken || op === k.BarBarToken || op === k.QuestionQuestionToken) continue;
            return !ast.isAssignmentOperator(op) || parent.right === node;
        }
        if (ast.isVariableDeclaration(parent)) return parent.initializer === node;
        if (ast.isArrowFunction(parent)) return parent.body === node;
        if (ast.isPropertyAccessExpression(parent)) return parent.expression === node;
        if (ast.isElementAccessExpression(parent))
            return parent.expression === node || parent.argumentExpression === node;
        return new Set<number>([
            k.ReturnStatement,
            k.ThrowStatement,
            k.YieldExpression,
            k.PropertyAssignment,
            k.ShorthandPropertyAssignment,
            k.ArrayLiteralExpression,
            k.SpreadElement,
            k.SpreadAssignment,
            k.CallExpression,
            k.NewExpression,
            k.TaggedTemplateExpression,
            k.Decorator,
            k.TemplateSpan,
            k.PrefixUnaryExpression,
            k.PostfixUnaryExpression,
            k.TypeOfExpression,
            k.IfStatement,
            k.WhileStatement,
            k.DoStatement,
            k.SwitchStatement,
            k.CaseClause,
            k.ForOfStatement,
            k.ForInStatement,
            k.JsxExpression,
            k.JsxAttribute,
            k.JsxSpreadAttribute,
            k.Parameter,
            k.PropertyDeclaration,
            k.BindingElement,
            k.EnumMember,
            k.ComputedPropertyName,
            k.ExportAssignment,
        ]).has(parent.kind);
    }
    return false;
}

function indexCalls(session: QuerySession, source: Source) {
    const calls = new Map<string, CompilerNode[]>();
    function walk(node: CompilerNode): void {
        if (session.ast.isCallExpression(node) || session.ast.isNewExpression(node)) {
            const { line, column } = session.positionOf(node);
            const key = `${node.kind}:${line}:${column}`;
            const group = calls.get(key) ?? [];
            group.push(node);
            calls.set(key, group);
        }
        node.forEachChild(walk);
    }
    walk(source);
    return calls;
}

function inspectType(session: QuerySession, type: CompilerType, node: CompilerNode): TsReturnReceiptOutcome | string {
    const group = session.typeGroups([type])[0]!;
    if (group.isAny || group.isError) {
        return {
            status: 'not-checked',
            reason: 'unresolved-type',
            detail: 'TypeScript resolved call return type to any',
        };
    }
    const text = session.formatTypeAt([[type, node]])[0]!;
    if (group.isVoid || group.isNever) {
        return { status: 'void-return', detail: `anchored call returns ${text}, not a data value`, returnType: text };
    }
    return text;
}

function receipt(session: QuerySession, call: CompilerNode): TsReturnReceiptOutcome {
    const a = session.ast;
    let type = session.types([call])[0]!;
    let text = inspectType(session, type, call);
    if (typeof text !== 'string') return text;

    // Keep carrying the raw type through casts so assertions cannot disguise Promise<void> or Promise<any>.
    let cast = false;
    for (let parent = call.parent; parent; parent = parent.parent) {
        if (wrapper(a, parent)) {
            if (a.isNonNullExpression(parent)) type = session.nonNullableTypes([type])[0]!;
            if (a.isAsExpression(parent) || a.isTypeAssertion(parent)) cast = true;
            continue;
        }
        if (!a.isAwaitExpression(parent)) break;
        const awaited = session.awaitedTypes([type])[0];
        if (!awaited && cast) {
            return {
                status: 'not-checked',
                reason: 'unresolved-type',
                detail: 'TypeScript could not resolve awaited return type across cast',
            };
        }
        type = awaited ?? session.types([parent])[0]!;
        text = inspectType(session, type, parent);
        if (typeof text !== 'string') return text;
    }
    if (!received(a, call)) {
        return {
            status: 'not-received',
            detail: 'anchored call return value is not received at call site',
            returnType: text,
        };
    }
    const signature = session.resolvedSignatures([call])[0];
    const decl = signature && session.signatureDeclarations([signature])[0];
    if (!decl)
        return {
            status: 'not-checked',
            reason: 'unresolved-type',
            detail: 'TypeScript could not resolve the call signature declaration',
        };
    const unresolved = typeUncertainty(session, [
        { type, decl, file: call.getSourceFile() },
        { type, decl, file: decl.getSourceFile() },
    ]);
    return unresolved ?? { status: 'received', returnType: text };
}

// @topic ts-compiler-adapter
export function scopedReturnChecker(query: ReportQuery): TsReturnReceiptChecker {
    const indexes = new Map<Source, ReturnType<typeof indexCalls>>();
    return (targets) => {
        if (!targets.length) return [];
        const context = query();
        if ('status' in context) return targets.map(() => context);
        const { session } = context;
        const k = session.ast.SyntaxKind;
        return targets.map((target): TsReturnReceiptOutcome => {
            const source = session.sourceFor(target.file);
            if (!source)
                return {
                    status: 'not-checked',
                    reason: 'call-not-found',
                    detail: `source file ${target.file} unavailable in TypeScript project`,
                };
            const calls = indexes.get(source) ?? indexCalls(session, source);
            indexes.set(source, calls);
            const kind = target.kind === 'constructs' ? k.NewExpression : k.CallExpression;
            const matches = (calls.get(`${kind}:${target.line}:${target.column}`) ?? []).filter((node) => {
                const end = session.positionOf(node);
                return (
                    (target.endLine === undefined || target.endLine === end.endLine) &&
                    (target.endColumn === undefined || target.endColumn === end.endColumn)
                );
            });
            const at = `${target.file}:${target.line}:${target.column}`;
            if (!matches.length)
                return {
                    status: 'not-checked',
                    reason: 'call-not-found',
                    detail: `call expression not found at ${at}`,
                };
            if (matches.length > 1)
                return {
                    status: 'not-checked',
                    reason: 'ambiguous-call',
                    detail: `multiple call expressions match ${at}`,
                };
            return receipt(session, matches[0]!);
        });
    };
}

// @topic ts-compiler-adapter
/** Standalone batches never retain compiler handles beyond the request. */
export function createTsReturnReceiptChecker(
    data: ReviewViewsData,
    side: FlowSide,
    options?: { readonly tsconfig?: string },
): TsReturnReceiptChecker {
    return (targets) =>
        targets.length
            ? withReportCompiler(storedReviewSnapshot(data, side, { label: side }), side, options, ({ query }) =>
                  scopedReturnChecker(query)(targets),
              )
            : [];
}
