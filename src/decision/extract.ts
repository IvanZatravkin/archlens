import type { QueryContext, TypeScriptCollection } from 'arch-engine/querying';
import type { Location } from '../core/model';
import type { FlowSnapshot, FlowFunction, Input, Gate, GuardRef, Operation } from './model';
import { idOf } from '../core/project-declarations';
import { createExpressionReader } from './compiler-expressions';
import {
    bothArmsExit,
    branchPath,
    compilerGate,
    continuationAfterIf,
    GATE_LIMIT_MESSAGE,
    MAX_DECISION_GATES,
    retainedGuards,
    statementExits,
} from './compiler-guards';
import {
    appendOperation,
    collectParameterWrites,
    createTryRegionFactory,
    deferredCallbacks,
    operationDisplayText,
    rootDecisionRegion,
    terminalKind,
    writtenDeclarationId,
    type DecisionRegion,
} from './compiler-operations';

type Node = Parameters<TypeScriptCollection['positionOf']>[0];
type Compiler = NonNullable<TypeScriptCollection['compiler']>;
type Project = NonNullable<QueryContext['project']>;
type Checker = ReturnType<Project['getTypeChecker']>['compilerObject'];
type NativeSymbol = NonNullable<ReturnType<Checker['getSymbolAtLocation']>>;
type CallLike = Parameters<Checker['getResolvedSignature']>[0];
type FunctionLike = NonNullable<ReturnType<typeof bodyFunction>>;

function text(n: Node): string {
    return n.getText(n.getSourceFile());
}
function unique(xs: string[]): string[] {
    return [...new Set(xs)].sort();
}
function isFunctionLikeDeclaration(ts: Compiler, n: Node): boolean {
    return (
        ts.isFunctionDeclaration(n) ||
        ts.isMethodDeclaration(n) ||
        ts.isConstructorDeclaration(n) ||
        ts.isGetAccessorDeclaration(n) ||
        ts.isSetAccessorDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n)
    );
}
function bodyFunction(ts: Compiler, n: Node) {
    if (
        ts.isFunctionDeclaration(n) ||
        ts.isMethodDeclaration(n) ||
        ts.isConstructorDeclaration(n) ||
        ts.isArrowFunction(n) ||
        ts.isFunctionExpression(n) ||
        ts.isGetAccessorDeclaration(n) ||
        ts.isSetAccessorDeclaration(n)
    )
        return n.body ? n : undefined;
    if (
        (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) &&
        n.initializer &&
        (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
    )
        return n.initializer;
    return undefined;
}
function unwrap(ts: Compiler, e: Node): Node {
    while (
        ts.isParenthesizedExpression(e) ||
        ts.isAsExpression(e) ||
        ts.isTypeAssertionExpression(e) ||
        ts.isNonNullExpression(e) ||
        ts.isSatisfiesExpression(e)
    )
        e = e.expression;
    return e;
}
/** Collect decisions from the compiler and identities owned by the TypeScript provider. */
export function extractDecisions(ctx: QueryContext): FlowSnapshot {
    const rawCollection = ctx.typescript;
    if (!ctx.project || !rawCollection)
        throw new Error('Decision collection requires the TypeScript provider context.');
    const collection: TypeScriptCollection = rawCollection;
    const ts = collection.compiler;
    if (!ts) throw new Error('Decision collection requires the Engine compiler API.');
    const checker = ctx.project.getTypeChecker().compilerObject,
        result: FlowSnapshot = { functions: Object.create(null), calls: [] },
        definitions = new Map<Node, string>(),
        named = new Map<string, { qualifiedName: string }>(),
        functions = new Map<string, { node: Node; fn: FunctionLike }>(),
        parseErrors = new Set(collection.syntacticDiagnostics.map((path) => collection.relative(path) ?? path)),
        location = (node: Node): Location => collection.positionOf(node),
        sources = collection.tree.modules
            .map((module) => collection.sourceFor(module.filePath))
            .filter((source): source is NonNullable<typeof source> => !!source);
    for (const source of sources) {
        function visit(node: Node) {
            const declaration = collection.declarationAt(node);
            if (declaration) {
                const id = idOf(declaration);
                definitions.set(node, id);
                named.set(id, declaration);
                const fn = bodyFunction(ts, node);
                if (fn) {
                    definitions.set(fn, id);
                    functions.set(id, { node, fn });
                }
            }
            node.forEachChild(visit);
        }
        visit(source);
    }
    function resolveCall(n: CallLike): string | undefined {
        const decl = checker.getResolvedSignature(n)?.declaration;
        if (decl) {
            const direct = definitions.get(decl);
            if (direct && functions.has(direct)) return direct;
            if (ts.isArrowFunction(decl) || ts.isFunctionExpression(decl)) {
                const parent = definitions.get(decl.parent);
                if (parent && functions.has(parent)) return parent;
            }
        }
        // Do not equate a class name with an implicit/inherited constructor implementation.
        return undefined;
    }
    function context(fn?: FunctionLike) {
        const bindings = new Map<NativeSymbol, { position: number; path: string[]; display: string }>();
        const byDeclaration = new Map<Node, { position: number; path: string[]; display: string }>();
        const inputs: Input[] = [];
        (fn?.parameters ?? []).forEach((p, i) => {
            const rootName = ts.isIdentifier(p.name) ? p.name.text : `argument${i + 1}`;
            function bind(name: Node, path: string[]) {
                if (ts.isIdentifier(name)) {
                    const s = checker.getSymbolAtLocation(name);
                    const binding = { position: i, path, display: rootName };
                    if (s) bindings.set(s, binding);
                    byDeclaration.set(name.parent, binding);
                } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
                    for (const [j, e] of name.elements.entries())
                        if (ts.isBindingElement(e) && e.name && !e.dotDotDotToken) {
                            let key: string;
                            if (e.propertyName) {
                                if (
                                    ts.isIdentifier(e.propertyName) ||
                                    ts.isStringLiteralLike(e.propertyName) ||
                                    ts.isNumericLiteral(e.propertyName)
                                )
                                    key = e.propertyName.text;
                                else if (
                                    ts.isComputedPropertyName(e.propertyName) &&
                                    (ts.isStringLiteralLike(e.propertyName.expression) ||
                                        ts.isNumericLiteral(e.propertyName.expression))
                                )
                                    key = e.propertyName.expression.text;
                                else continue;
                            } else {
                                key =
                                    ts.isObjectBindingPattern(name) && ts.isIdentifier(e.name)
                                        ? e.name.text
                                        : String(j);
                            }
                            bind(e.name, [...path, key]);
                        }
                }
            }
            bind(p.name, []);
            inputs.push({
                origin: 'parameter',
                key: `${i}`,
                name: rootName,
                position: i,
                path: [],
                type: p.type?.getText() ?? '(inferred)',
                optional: !!p.questionToken || !!p.initializer,
                rest: !!p.dotDotDotToken,
                location: location(p),
            });
            if (p.type && ts.isTypeLiteralNode(p.type)) {
                function fields(t: Node, path: string[], depth: number) {
                    if (depth > 2 || !ts.isTypeLiteralNode(t)) return;
                    for (const m of t.members)
                        if (
                            ts.isPropertySignature(m) &&
                            m.name &&
                            (ts.isIdentifier(m.name) || ts.isStringLiteralLike(m.name) || ts.isNumericLiteral(m.name))
                        ) {
                            const next = [...path, m.name.text];
                            inputs.push({
                                origin: 'declared-property',
                                key: [i, ...next].join('.'),
                                name: [rootName, ...next].join('.'),
                                position: i,
                                path: next,
                                type: m.type?.getText() ?? '(inferred)',
                                optional: !!m.questionToken,
                                rest: false,
                                location: location(m),
                            });
                            if (m.type && ts.isTypeLiteralNode(m.type)) fields(m.type, next, depth + 1);
                        }
                }
                fields(p.type, [], 0);
            }
        });
        function access(e: Node): { position: number; path: string[]; optional: boolean } | undefined {
            e = unwrap(ts, e);
            if (ts.isIdentifier(e)) {
                const symbol =
                        e.parent && ts.isShorthandPropertyAssignment(e.parent) && e.parent.name === e
                            ? checker.getShorthandAssignmentValueSymbol(e.parent)
                            : checker.getSymbolAtLocation(e),
                    b =
                        symbol &&
                        (bindings.get(symbol) ?? symbol.declarations?.map((d) => byDeclaration.get(d)).find(Boolean));
                return b ? { ...b, optional: false } : undefined;
            }
            if (ts.isPropertyAccessExpression(e)) {
                const base = access(e.expression);
                if (base)
                    return {
                        position: base.position,
                        path: [...base.path, e.name.text],
                        optional: base.optional || !!e.questionDotToken,
                    };
            }
            if (
                ts.isElementAccessExpression(e) &&
                e.argumentExpression &&
                (ts.isStringLiteralLike(e.argumentExpression) || ts.isNumericLiteral(e.argumentExpression))
            ) {
                const base = access(e.expression);
                if (base)
                    return {
                        position: base.position,
                        path: [...base.path, e.argumentExpression.text],
                        optional: base.optional || !!e.questionDotToken,
                    };
            }
            return undefined;
        }
        const bindingDefault = new Set<number>();
        (fn?.parameters ?? []).forEach((p, i) => {
            if (!ts.isIdentifier(p.name)) {
                function visit(n: Node) {
                    if (ts.isBindingElement(n) && (n.initializer || n.dotDotDotToken)) bindingDefault.add(i);
                    n.forEachChild(visit);
                }
                visit(p.name);
            }
        });
        const positionForSymbol = (symbol: NativeSymbol): number | undefined =>
            (bindings.get(symbol) ?? symbol.declarations?.map((d) => byDeclaration.get(d)).find(Boolean))?.position;
        const written = fn?.body
            ? collectParameterWrites({
                  compiler: ts,
                  checker,
                  body: fn.body,
                  access,
                  positionForSymbol,
              })
            : new Set<number>();
        function refs(n: Node): string[] {
            const found: string[] = [];
            function visit(x: Node) {
                if (x !== n && (isFunctionLikeDeclaration(ts, x) || ts.isClassLike(x))) return;
                if (ts.isExpression(x)) {
                    const a = access(x);
                    if (a) {
                        found.push([a.position, ...a.path].join('.'));
                        return;
                    }
                }
                x.forEachChild(visit);
            }
            visit(n);
            return unique(found);
        }
        const expression = createExpressionReader({
            compiler: ts,
            checker,
            bindingDefaults: bindingDefault,
            written,
            functionBody: fn?.body,
            access,
            refs,
            location,
            relative: collection.relative,
            text,
            syntacticDiagnostics: parseErrors,
        });
        (fn?.parameters ?? []).forEach((p, i) => {
            if (p.initializer) inputs.find((x) => x.key === String(i))!.defaultValue = expression(p.initializer);
        });
        return { expression, refs, inputs };
    }
    for (const [id, { node, fn }] of functions) {
        const c = context(fn),
            limits = new Set<string>();
        const unit: FlowFunction = {
            id,
            name: named.get(id)?.qualifiedName ?? id,
            location: location(node),
            inputs: c.inputs,
            gates: [],
            operations: [],
            limits: [],
        };
        const nextTryRegion = createTryRegionFactory();
        function gate(
            kind: Gate['kind'],
            condition: Node,
            guards: GuardRef[],
            regionState: DecisionRegion,
            purpose: Gate['purpose'] = 'operations',
            op?: string,
            statementLoc?: Location,
        ): Gate | undefined {
            if (unit.gates.length >= MAX_DECISION_GATES) {
                limits.add(GATE_LIMIT_MESSAGE);
                return undefined;
            }
            let expr = c.expression(condition);
            if (op === '??')
                expr = {
                    kind: 'unary',
                    op: 'nullish',
                    operands: [expr],
                    text: `${text(condition)} is null or undefined`,
                    refs: expr.refs,
                    location: location(condition),
                };
            return compilerGate(
                unit.gates,
                kind,
                purpose,
                expr,
                location(condition),
                retainedGuards(unit.gates, guards),
                regionState.region,
                statementLoc,
                limits,
                regionState.lexicalRegionId,
            );
        }
        function operation(
            n: Node,
            kind: Operation['kind'],
            label: string,
            guards: GuardRef[],
            regionState: DecisionRegion,
            expr?: Node,
            terminal?: Operation['terminal'],
        ) {
            const callbacks = deferredCallbacks(ts, n, text, location);
            const value = expr && unwrap(ts, expr);
            const targetId =
                value && (ts.isCallExpression(value) || ts.isNewExpression(value)) ? resolveCall(value) : undefined;
            const writtenSymbolId = writtenDeclarationId(ts, checker, n, (d) => definitions.get(d));
            const sourceText = text(n);
            const added = appendOperation(
                unit.operations,
                {
                    writtenSymbolId,
                    kind,
                    label,
                    text: sourceText,
                    displayText: operationDisplayText(ts, n, sourceText),
                    location: location(n),
                    guards: retainedGuards(unit.gates, guards),
                    region: regionState.region,
                    lexicalRegionId: regionState.lexicalRegionId,
                    refs: c.refs(n),
                    targetId,
                    callbacks,
                    terminal,
                },
                limits,
            );
            if (!added) return;
            if (callbacks.length)
                limits.add('Callback bodies are deferred/unmodeled, not immediate operations of this function.');
        }
        function expressionOperations(
            e: Node,
            whole: Node,
            guards: GuardRef[],
            regionState: DecisionRegion,
            target?: string,
            isReturn = false,
        ) {
            e = unwrap(ts, e);
            if (ts.isConditionalExpression(e)) {
                const g = gate('conditional', e.condition, guards, regionState, 'value');
                if (!g) return;
                for (const [arm, expr] of [
                    ['true', e.whenTrue],
                    ['false', e.whenFalse],
                ] as const)
                    expressionOperations(
                        expr,
                        expr,
                        branchPath(guards, g, arm),
                        regionState,
                        target ?? (isReturn ? 'return value' : 'value'),
                        isReturn,
                    );
                return;
            }
            if (
                ts.isBinaryExpression(e) &&
                (e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
                    e.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
                    e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
            ) {
                const op = ts.tokenToString(e.operatorToken.kind)!,
                    g = gate('short-circuit', e.left, guards, regionState, 'value', op);
                if (!g) return;
                const arm = op === '||' ? 'false' : 'true';
                expressionOperations(e.right, e.right, branchPath(guards, g, arm), regionState, target, isReturn);
                operation(
                    e.left,
                    isReturn ? 'return' : 'value',
                    `${isReturn ? 'Return ' : 'Retain '}${text(e.left)}`,
                    branchPath(guards, g, arm === 'true' ? 'false' : 'true'),
                    regionState,
                    undefined,
                    terminalKind(isReturn, false),
                );
                return;
            }
            if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
                expressionOperations(e.right, whole, guards, regionState, text(e.left));
                return;
            }
            const prefix = isReturn ? 'Return ' : target ? `${target} ← ` : '';
            const terminal = terminalKind(isReturn, false);
            if (ts.isNewExpression(e))
                operation(whole, 'construct', `${prefix}new ${text(e.expression)}`, guards, regionState, e, terminal);
            else if (ts.isCallExpression(e))
                operation(whole, 'call', `${prefix}${text(e.expression)}(…)`, guards, regionState, e, terminal);
            else
                operation(
                    whole,
                    isReturn ? 'return' : target ? 'write' : 'value',
                    prefix + (text(e).length > 90 ? text(e).slice(0, 87) + '…' : text(e)),
                    guards,
                    regionState,
                    e,
                    terminal,
                );
            // An argument's ternary selects a value; it does NOT gate the enclosing call.
            function nested(x: Node) {
                if (x !== e && isFunctionLikeDeclaration(ts, x)) return;
                if (x !== e && ts.isConditionalExpression(x)) {
                    const parent = x.parent;
                    const pos =
                        ts.isCallExpression(parent) || ts.isNewExpression(parent)
                            ? (parent.arguments?.indexOf(x) ?? -1) + 1
                            : 0;
                    expressionOperations(
                        x,
                        x,
                        guards,
                        regionState,
                        pos && (ts.isCallExpression(parent) || ts.isNewExpression(parent))
                            ? `argument ${pos} of ${text(parent.expression)}`
                            : 'selected value',
                    );
                    return;
                }
                x.forEachChild(nested);
            }
            nested(e);
        }
        function statement(s: Node, guards: GuardRef[] = [], regionState: DecisionRegion = rootDecisionRegion()) {
            if (unit.gates.length >= MAX_DECISION_GATES) {
                limits.add(GATE_LIMIT_MESSAGE);
                return;
            }
            if (ts.isBlock(s)) {
                let current = [...guards];
                for (const x of s.statements) {
                    const before = unit.gates.length;
                    statement(x, current, regionState);
                    if (ts.isIfStatement(x)) {
                        const yes = statementExits(ts, x.thenStatement);
                        const no = x.elseStatement ? statementExits(ts, x.elseStatement) : false;
                        const next = continuationAfterIf(unit.gates, before, yes, no, current);
                        if (next) current = next;
                        if (unit.gates[before] && bothArmsExit(yes, no)) {
                            limits.add('Statements after an unconditional exit are not expanded.');
                            break;
                        }
                    } else if (statementExits(ts, x)) break;
                }
                return;
            }
            if (ts.isIfStatement(s)) {
                const g = gate('if', s.expression, guards, regionState, 'operations', undefined, location(s));
                if (!g) return;
                statement(s.thenStatement, branchPath(guards, g, 'true'), regionState);
                if (s.elseStatement) statement(s.elseStatement, branchPath(guards, g, 'false'), regionState);
                return;
            }
            if (ts.isVariableStatement(s)) {
                for (const d of s.declarationList.declarations)
                    if (d.initializer) expressionOperations(d.initializer, d, guards, regionState, text(d.name));
                return;
            }
            if (ts.isExpressionStatement(s)) {
                expressionOperations(s.expression, s, guards, regionState);
                return;
            }
            if (ts.isReturnStatement(s)) {
                if (s.expression) expressionOperations(s.expression, s, guards, regionState, undefined, true);
                else operation(s, 'return', 'Return', guards, regionState, undefined, terminalKind(true, false));
                return;
            }
            if (ts.isThrowStatement(s)) {
                operation(
                    s,
                    'throw',
                    `Throw ${text(s.expression)}`,
                    guards,
                    regionState,
                    s.expression,
                    terminalKind(false, true),
                );
                return;
            }
            if (ts.isTryStatement(s)) {
                const regions = nextTryRegion(regionState);
                limits.add('Exception/catch/finally paths are lexical regions, not a solved control-flow graph.');
                statement(s.tryBlock, guards, regions.try);
                if (s.catchClause) statement(s.catchClause.block, guards, regions.catch);
                if (s.finallyBlock) statement(s.finallyBlock, guards, regions.finally);
                return;
            }
            if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) {
                limits.add(
                    'Nested declarations are not executed as body operations; separately indexed when supported.',
                );
                return;
            }
            if (ts.isEmptyStatement(s)) return;
            operation(s, 'opaque', `${ts.SyntaxKind[s.kind]} · inspect source`, guards, regionState);
            limits.add('Loops, switches and other opaque statement blocks are not expanded in this view.');
        }
        if (fn.body && ts.isBlock(fn.body)) statement(fn.body);
        else if (fn.body) expressionOperations(fn.body, fn.body, [], rootDecisionRegion(), undefined, true);
        const reads = unique([
            ...unit.gates.flatMap((g) => g.condition.refs),
            ...unit.operations.flatMap((o) => o.refs),
        ]);
        for (const key of reads)
            if (!unit.inputs.some((i) => i.key === key)) {
                const [index, ...path] = key.split('.'),
                    root = unit.inputs.find((i) => i.key === index);
                if (root)
                    unit.inputs.push({
                        ...root,
                        origin: 'observed-property',
                        key,
                        name: [root.name, ...path].join('.'),
                        path,
                        type: '(property read; declaration not expanded)',
                        optional: false,
                        defaultValue: undefined,
                    });
            }
        const fnPath = fn.getSourceFile().fileName;
        if (parseErrors.has(collection.relative(fnPath) ?? fnPath))
            limits.add(
                'Source has syntactic diagnostics; extracted structure is partial and expression evaluation is disabled.',
            );
        if (fn.parameters.some((p) => !ts.isIdentifier(p.name)))
            limits.add(
                'Destructured bindings are mapped to argument paths; binding defaults/rest semantics are not evaluated.',
            );
        unit.limits = [...limits];
        result.functions[id] = unit;
    }
    // Capture all resolved call sites, including calls inside callbacks, with explicit deferred status.
    for (const source of sources) {
        function visit(
            n: Node,
            ownerId = `${collection.pathOf(source) ?? source.fileName}#file`,
            fn?: FunctionLike,
            nested = 0,
        ) {
            const defined = definitions.get(n);
            if (defined && functions.has(defined)) {
                ownerId = defined;
                fn = functions.get(defined)!.fn;
                nested = 0;
            } else if (isFunctionLikeDeclaration(ts, n) && n !== fn) nested++;
            if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
                const targetId = resolveCall(n);
                if (targetId) {
                    const args = [...(n.arguments ?? [])],
                        c = context(fn),
                        siteLocation = location(n),
                        spreadFrom = args.findIndex((a) => ts.isSpreadElement(a));
                    result.calls.push({
                        id: `${siteLocation.file}:${siteLocation.start}`,
                        ownerId,
                        targetId,
                        location: siteLocation,
                        text: text(n),
                        args: args.map((a) => c.expression(a)),
                        spreadFrom: spreadFrom < 0 ? undefined : spreadFrom,
                        deferred: nested > 0,
                    });
                }
            }
            n.forEachChild((child) => visit(child, ownerId, fn, nested));
        }
        visit(source);
    }
    return result;
}
