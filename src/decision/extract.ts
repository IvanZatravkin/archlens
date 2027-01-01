// @feature decision-and-execution-analysis

import type { NativeCompilerNode, QueryContext, QuerySession } from '../core/engine-contract';
import type { Location } from '../core/model';
import type { FlowSnapshot, FlowFunction, Input, Gate, GuardRef, Operation } from './model';
import { idOf } from '../core/project-declarations';
import { createExpressionReader, matchesDecisionTarget } from './compiler-expressions';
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

type Node = NativeCompilerNode;
type Compiler = QuerySession['ast'];
type NativeSymbol = NonNullable<ReturnType<QuerySession['symbols']>[number]>;
type CallLike = Node;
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
        ts.isTypeAssertion(e) ||
        ts.isNonNullExpression(e) ||
        ts.isSatisfiesExpression(e)
    )
        e = e.expression;
    return e;
}
// @topic decision-gate-extraction
/** Collect decisions from the compiler and identities owned by the TypeScript provider. */
export function extractDecisions(ctx: QueryContext): FlowSnapshot {
    if (!ctx.typescript || !ctx.session)
        throw new Error('Decision collection requires the TypeScript provider context.');
    const collection = ctx.typescript;
    const session = ctx.session;
    if (collection.session !== session)
        throw new Error('Decision collection requires the active TypeScript query session.');
    const ts = session.ast,
        result: FlowSnapshot = { functions: Object.create(null), calls: [] },
        definitions = new Map<Node, string>(),
        named = new Map<string, { qualifiedName: string }>(),
        functions = new Map<string, { node: Node; fn: FunctionLike }>(),
        parseErrors = new Set(collection.syntacticDiagnostics.map((path) => collection.relative(path) ?? path)),
        location = (node: Node): Location => collection.positionOf(node),
        sources = collection.tree.modules
            .map((module) => collection.sourceFor(module.filePath))
            .filter((source): source is NonNullable<typeof source> => !!source),
        symbolSites = collection.tree.typescriptEvidence?.symbolSites,
        callSites = symbolSites
            ? new Map(
                  symbolSites
                      .filter((site) => site.kind === 'call' || site.kind === 'construct')
                      .map((site) => [`${site.span.file}\0${site.span.start}\0${site.span.end}\0${site.kind}`, site]),
              )
            : undefined;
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
    function declarationTarget(decl: Node | undefined): string | undefined {
        if (!decl) return undefined;
        const direct = definitions.get(decl);
        if (direct && functions.has(direct)) return direct;
        if (ts.isArrowFunction(decl) || ts.isFunctionExpression(decl)) {
            const parent = definitions.get(decl.parent);
            if (parent && functions.has(parent)) return parent;
        }
        // Do not equate a class name with an implicit/inherited constructor implementation.
        return undefined;
    }
    function resolveCall(n: CallLike): string | undefined {
        if (!callSites) return undefined;
        const span = location(n);
        const kind = ts.isNewExpression(n) ? 'construct' : 'call';
        const site = callSites.get(`${span.file}\0${span.start}\0${span.end}\0${kind}`);
        if (!site?.target || site.reason !== undefined || site.candidates !== undefined) return undefined;
        const [signature] = session.resolvedSignatures([n]);
        const [decl] = signature ? session.signatureDeclarations([signature]) : [];
        const candidate = declarationTarget(decl);
        if (!candidate) return undefined;
        const body = functions.get(candidate)?.fn;
        return body && matchesDecisionTarget(session, site.target, n, body) ? candidate : undefined;
    }
    function context(fn?: FunctionLike) {
        const bindings = new Map<NativeSymbol, { position: number; path: string[]; display: string }>();
        const byDeclaration = new Map<Node, { position: number; path: string[]; display: string }>();
        const inputs: Input[] = [];
        (fn?.parameters ?? []).forEach((p, i) => {
            const rootName = ts.isIdentifier(p.name) ? p.name.text : `argument${i + 1}`;
            function bind(name: Node, path: string[]) {
                if (ts.isIdentifier(name)) {
                    const [s] = session.symbols([name]);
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
                                    ts.isStringLiteralLikeNode(e.propertyName) ||
                                    ts.isNumericLiteral(e.propertyName)
                                )
                                    key = e.propertyName.text;
                                else if (
                                    ts.isComputedPropertyName(e.propertyName) &&
                                    (ts.isStringLiteralLikeNode(e.propertyName.expression) ||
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
                            ts.isPropertySignatureDeclaration(m) &&
                            m.name &&
                            (ts.isIdentifier(m.name) ||
                                ts.isStringLiteralLikeNode(m.name) ||
                                ts.isNumericLiteral(m.name))
                        ) {
                            const next = [...path, m.name.text];
                            inputs.push({
                                origin: 'declared-property',
                                key: [i, ...next].join('.'),
                                name: [rootName, ...next].join('.'),
                                position: i,
                                path: next,
                                type: m.type?.getText() ?? '(inferred)',
                                optional: m.postfixToken?.kind === ts.SyntaxKind.QuestionToken,
                                rest: false,
                                location: location(m),
                            });
                            if (m.type && ts.isTypeLiteralNode(m.type)) fields(m.type, next, depth + 1);
                        }
                }
                fields(p.type, [], 0);
            }
        });
        function bindingForSymbol(symbol: NativeSymbol | undefined) {
            if (!symbol) return undefined;
            const direct = bindings.get(symbol);
            if (direct) return direct;
            const declarations = session.symbolDeclarations([symbol])[0] ?? [];
            if (declarations.some((declaration) => declaration === undefined)) return undefined;
            for (const declaration of declarations) {
                const match = declaration ? byDeclaration.get(declaration) : undefined;
                if (match) return match;
            }
            return undefined;
        }
        function access(e: Node): { position: number; path: string[]; optional: boolean } | undefined {
            e = unwrap(ts, e);
            if (ts.isIdentifier(e)) {
                const [symbol] =
                        e.parent && ts.isShorthandPropertyAssignment(e.parent) && e.parent.name === e
                            ? session.shorthands([e.parent])
                            : session.symbols([e]),
                    b = bindingForSymbol(symbol);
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
                (ts.isStringLiteralLikeNode(e.argumentExpression) || ts.isNumericLiteral(e.argumentExpression))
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
        const positionForSymbol = (symbol: NativeSymbol): number | undefined => bindingForSymbol(symbol)?.position;
        const written = fn?.body
            ? collectParameterWrites({
                  compiler: ts,
                  session,
                  body: fn.body,
                  access,
                  positionForSymbol,
              })
            : new Set<number>();
        function refs(n: Node): string[] {
            const found: string[] = [];
            function visit(x: Node) {
                if (x !== n && (isFunctionLikeDeclaration(ts, x) || ts.isClassLikeDeclaration(x))) return;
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
            session,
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
    function primeDecisionSession() {
        interface FnPrime {
            readonly bindings: Set<NativeSymbol>;
            readonly decls: Set<Node>;
            readonly roots: Node[];
        }
        const present = <T>(v: T | undefined): v is T => v !== undefined;
        const addAccess = (node: Node, syms: Set<Node>, shorts: Set<Node>) => {
            if (node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node)
                shorts.add(node.parent);
            else syms.add(node);
        };
        const accessRoot = (raw: Node): Node | undefined => {
            let cur = unwrap(ts, raw);
            while (true) {
                if (ts.isIdentifier(cur)) return cur;
                if (ts.isPropertyAccessExpression(cur)) cur = unwrap(ts, cur.expression);
                else if (
                    ts.isElementAccessExpression(cur) &&
                    cur.argumentExpression &&
                    (ts.isStringLiteralLikeNode(cur.argumentExpression) || ts.isNumericLiteral(cur.argumentExpression))
                )
                    cur = unwrap(ts, cur.expression);
                else return undefined;
            }
        };
        const visitBind = (name: Node, onIdent: (id: Node) => void) => {
            if (ts.isIdentifier(name)) return onIdent(name);
            if (!ts.isObjectBindingPattern(name) && !ts.isArrayBindingPattern(name)) return;
            for (const e of name.elements) {
                if (!ts.isBindingElement(e) || !e.name || e.dotDotDotToken) continue;
                const p = e.propertyName;
                if (
                    !p ||
                    ts.isIdentifier(p) ||
                    ts.isStringLiteralLikeNode(p) ||
                    ts.isNumericLiteral(p) ||
                    (ts.isComputedPropertyName(p) &&
                        (ts.isStringLiteralLikeNode(p.expression) || ts.isNumericLiteral(p.expression)))
                )
                    visitBind(e.name, onIdent);
            }
        };
        const matchesDecl = (node: Node, target: NonNullable<NonNullable<typeof symbolSites>[number]['target']>) => {
            const ref = session.declarationAt(node);
            return !!ref && ref.file === target.file && ref.kind === target.kind && ref.start === target.start;
        };
        // Wave 1: call signatures, alias chains for matchesDecisionTarget, and resolved call arguments.
        const extraArgsByFn = new Map<FunctionLike | undefined, Node[]>();
        if (callSites) {
            const candidates: Array<{
                call: Node;
                fn: FunctionLike | undefined;
                target: NonNullable<NonNullable<typeof symbolSites>[number]['target']>;
            }> = [];
            for (const source of sources) {
                const visitCalls = (n: Node, fn?: FunctionLike) => {
                    const defined = definitions.get(n);
                    if (defined && functions.has(defined)) fn = functions.get(defined)!.fn;
                    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
                        const span = location(n);
                        const kind = ts.isNewExpression(n) ? 'construct' : 'call';
                        const site = callSites.get(`${span.file}\0${span.start}\0${span.end}\0${kind}`);
                        if (site?.target && site.reason === undefined && site.candidates === undefined)
                            candidates.push({ call: n, fn, target: site.target });
                    }
                    n.forEachChild((child) => visitCalls(child, fn));
                };
                visitCalls(source);
            }
            const callNodes = candidates.map((c) => c.call);
            const sigs = callNodes.length ? session.resolvedSignatures(callNodes) : [];
            const presentSigs = sigs.filter(present);
            const sigDecls = presentSigs.length ? session.signatureDeclarations(presentSigs) : [];
            const declBySig = new Map<NonNullable<(typeof sigs)[number]>, Node | undefined>();
            presentSigs.forEach((sig, i) => declBySig.set(sig, sigDecls[i]));
            const aliasSeen = new Set<Node>();
            const aliasPending: Node[] = [];
            candidates.forEach(({ call, target }, i) => {
                if (!ts.isCallExpression(call) && !ts.isNewExpression(call)) return;
                const sig = sigs[i];
                const cand = declarationTarget(sig ? declBySig.get(sig) : undefined);
                const body = cand ? functions.get(cand)?.fn : undefined;
                if (!body || target.kind !== 'variable') return;
                const owner =
                    ts.isConstructorDeclaration(body) || ts.isArrowFunction(body) || ts.isFunctionExpression(body)
                        ? body.parent
                        : body;
                if (matchesDecl(body, target) || matchesDecl(owner, target)) return;
                const op = unwrap(ts, call.expression);
                if (!aliasSeen.has(op)) {
                    aliasSeen.add(op);
                    aliasPending.push(op);
                }
            });
            while (aliasPending.length) {
                const targets = aliasPending
                    .splice(0)
                    .filter((op) => ts.isIdentifier(op) || ts.isPropertyAccessExpression(op))
                    .map((op) => (ts.isPropertyAccessExpression(op) ? op.name : op));
                if (!targets.length) break;
                const raw = session.symbols(targets).filter(present);
                const aliased = raw.length ? session.aliases(raw).filter(present) : [];
                for (const group of aliased.length ? session.symbolDeclarations(aliased) : []) {
                    const alias = group.length === 1 ? group[0] : undefined;
                    if (
                        alias &&
                        ts.isVariableDeclaration(alias) &&
                        ts.isVariableDeclarationList(alias.parent) &&
                        alias.parent.flags & ts.NodeFlags.Const &&
                        alias.initializer
                    ) {
                        const next = unwrap(ts, alias.initializer);
                        if (!aliasSeen.has(next)) {
                            aliasSeen.add(next);
                            aliasPending.push(next);
                        }
                    }
                }
            }
            for (const { call, fn } of candidates) {
                if ((!ts.isCallExpression(call) && !ts.isNewExpression(call)) || !resolveCall(call)) continue;
                const args = call.arguments ?? [];
                if (!args.length) continue;
                const list = extraArgsByFn.get(fn) ?? [];
                for (const arg of args) list.push(arg);
                extraArgsByFn.set(fn, list);
            }
        }
        // Wave 1b: parameter binding symbols across all functions.
        const paramIdents = new Set<Node>();
        const fnParamNodes = new Map<FunctionLike, Node[]>();
        for (const { fn } of functions.values()) {
            const list: Node[] = [];
            for (const p of fn.parameters)
                visitBind(p.name, (id) => {
                    paramIdents.add(id);
                    list.push(id);
                });
            fnParamNodes.set(fn, list);
        }
        if (paramIdents.size) session.symbols([...paramIdents]);
        const entries: FnPrime[] = [];
        const entryByFn = new Map<FunctionLike | undefined, FnPrime>();
        const makeEntry = (fn?: FunctionLike): FnPrime => {
            const bindings = new Set<NativeSymbol>();
            const decls = new Set<Node>();
            for (const id of (fn && fnParamNodes.get(fn)) || []) {
                const sym = session.symbols([id])[0];
                if (sym) bindings.add(sym);
                decls.add(id.parent);
            }
            const entry: FnPrime = { bindings, decls, roots: [] };
            entries.push(entry);
            entryByFn.set(fn, entry);
            return entry;
        };
        const rootSyms = new Set<Node>();
        const shortNodes = new Set<Node>();
        const collectWrite = (raw: Node) => {
            const n = unwrap(ts, raw);
            if (ts.isObjectLiteralExpression(n)) {
                for (const prop of n.properties) {
                    if (ts.isShorthandPropertyAssignment(prop)) shortNodes.add(prop);
                    else if (ts.isPropertyAssignment(prop)) collectWrite(prop.initializer);
                    else if (ts.isSpreadAssignment(prop)) collectWrite(prop.expression);
                }
            } else if (ts.isArrayLiteralExpression(n)) {
                for (const el of n.elements) {
                    if (ts.isSpreadElement(el)) collectWrite(el.expression);
                    else if (!ts.isOmittedExpression(el)) collectWrite(el);
                }
            } else {
                const root = accessRoot(n);
                if (root) addAccess(root, rootSyms, shortNodes);
                else if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n))
                    collectWrite(n.expression);
            }
        };
        for (const { fn } of functions.values()) {
            const entry = makeEntry(fn);
            for (const p of fn.parameters) if (p.initializer) entry.roots.push(p.initializer);
            const body = fn.body;
            if (!body) continue;
            // Collect body roots matching statement()/refs()/writtenDeclarationId() and nested write targets.
            const walkBody = (n: Node, inNested: boolean) => {
                const nested =
                    inNested ||
                    (n !== body && (isFunctionLikeDeclaration(ts, n) || ts.isClassStaticBlockDeclaration(n)));
                if (ts.isBinaryExpression(n)) {
                    if (n.operatorToken.kind === ts.SyntaxKind.EqualsToken && !nested)
                        rootSyms.add(ts.isPropertyAccessExpression(n.left) ? n.left.name : n.left);
                    if (ts.isAssignmentOperator(n.operatorToken.kind)) collectWrite(n.left);
                } else if (
                    (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
                    (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
                )
                    collectWrite(n.operand);
                else if (ts.isDeleteExpression(n)) collectWrite(n.expression);
                else if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
                    if (ts.isExpression(n.initializer)) collectWrite(n.initializer);
                }
                n.forEachChild((child) => walkBody(child, nested));
            };
            walkBody(body, false);
            if (ts.isBlock(body)) {
                const walkTop = (s: Node) => {
                    if (ts.isBlock(s)) {
                        for (const x of s.statements) {
                            walkTop(x);
                            if (
                                ts.isIfStatement(x)
                                    ? !!x.elseStatement &&
                                      bothArmsExit(
                                          statementExits(ts, x.thenStatement),
                                          statementExits(ts, x.elseStatement),
                                      )
                                    : statementExits(ts, x)
                            )
                                break;
                        }
                    } else if (ts.isIfStatement(s)) {
                        entry.roots.push(s.expression);
                        walkTop(s.thenStatement);
                        if (s.elseStatement) walkTop(s.elseStatement);
                    } else if (ts.isVariableStatement(s)) {
                        for (const d of s.declarationList.declarations) if (d.initializer) entry.roots.push(d);
                    } else if (ts.isTryStatement(s)) {
                        walkTop(s.tryBlock);
                        if (s.catchClause) walkTop(s.catchClause.block);
                        if (s.finallyBlock) walkTop(s.finallyBlock);
                    } else if (!ts.isFunctionDeclaration(s) && !ts.isClassDeclaration(s) && !ts.isEmptyStatement(s)) {
                        entry.roots.push(s);
                    }
                };
                walkTop(body);
            } else {
                entry.roots.push(body);
            }
        }
        for (const [fn, args] of extraArgsByFn) {
            const entry = entryByFn.get(fn) ?? makeEntry(fn);
            for (const arg of args) entry.roots.push(arg);
        }
        const valueSymbolOf = (node: Node): NativeSymbol | undefined =>
            node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
                ? session.shorthands([node.parent])[0]
                : session.symbols([node])[0];
        const wouldAccess = (e: Node, entry: FnPrime): boolean => {
            if (!entry.bindings.size && !entry.decls.size) return false;
            const root = accessRoot(e);
            const sym = root ? valueSymbolOf(root) : undefined;
            if (!sym) return false;
            if (entry.bindings.has(sym)) return true;
            const decls = session.symbolDeclarations([sym])[0] ?? [];
            return !decls.some((d) => d === undefined) && decls.some((d) => d !== undefined && entry.decls.has(d));
        };
        const primeRefs = (items: Array<{ entry: FnPrime; root: Node }>, syms: Set<Node>, shorts: Set<Node>) => {
            const collect = (
                x: Node,
                stop: Node,
                entry: FnPrime,
                phase: 'roots' | 'members',
                sOut: Set<Node>,
                shOut: Set<Node>,
            ) => {
                if (x !== stop && (isFunctionLikeDeclaration(ts, x) || ts.isClassLikeDeclaration(x))) return;
                const isMember = !!(
                    ts.isIdentifier(x) &&
                    x.parent &&
                    ts.isPropertyAccessExpression(x.parent) &&
                    x.parent.name === x
                );
                if (
                    phase === 'members' &&
                    !isMember &&
                    !ts.isIdentifier(x) &&
                    ts.isExpression(x) &&
                    wouldAccess(x, entry)
                )
                    return;
                if (ts.isIdentifier(x)) {
                    if (phase === 'roots' ? !isMember : isMember) addAccess(x, sOut, shOut);
                }
                x.forEachChild((c) => collect(c, stop, entry, phase, sOut, shOut));
            };
            for (const { entry, root } of items) collect(root, root, entry, 'roots', syms, shorts);
            const declSyms = new Set<NativeSymbol>();
            for (const s of syms.size ? session.symbols([...syms]) : []) if (s) declSyms.add(s);
            for (const s of shorts.size ? session.shorthands([...shorts]) : []) if (s) declSyms.add(s);
            if (declSyms.size) session.symbolDeclarations([...declSyms]);
            const mSyms = new Set<Node>();
            const mShorts = new Set<Node>();
            for (const { entry, root } of items) collect(root, root, entry, 'members', mSyms, mShorts);
            const mDecl = new Set<NativeSymbol>();
            for (const s of mSyms.size ? session.symbols([...mSyms]) : []) if (s && !declSyms.has(s)) mDecl.add(s);
            for (const s of mShorts.size ? session.shorthands([...mShorts]) : [])
                if (s && !declSyms.has(s)) mDecl.add(s);
            if (mDecl.size) session.symbolDeclarations([...mDecl]);
        };
        const allRefs = entries.flatMap((entry) => entry.roots.map((root) => ({ entry, root })));
        primeRefs(allRefs, rootSyms, shortNodes);
        // Prime valueDeclarations for identifiers directly reachable by expression reading and const alias refs().
        const valSyms = new Set<NativeSymbol>();
        const valOwners = new Map<NativeSymbol, Set<FnPrime>>();
        const scanExpr = (raw: Node, entry: FnPrime) => {
            const e = unwrap(ts, raw);
            if (wouldAccess(e, entry)) return;
            if (ts.isIdentifier(e) && e.text !== 'undefined') {
                const sym = valueSymbolOf(e);
                if (!sym) return;
                valSyms.add(sym);
                const owners = valOwners.get(sym) ?? new Set<FnPrime>();
                owners.add(entry);
                valOwners.set(sym, owners);
                return;
            }
            if (ts.isObjectLiteralExpression(e) && e.properties.length <= 64) {
                for (const p of e.properties) {
                    if (ts.isPropertyAssignment(p)) scanExpr(p.initializer, entry);
                    else if (ts.isShorthandPropertyAssignment(p) && ts.isIdentifier(p.name)) scanExpr(p.name, entry);
                }
            } else if (ts.isBinaryExpression(e)) {
                const op = ts.tokenToString(e.operatorToken.kind) ?? '';
                if (['&&', '||', '??', '===', '!==', '<', '<=', '>', '>='].includes(op)) {
                    scanExpr(e.left, entry);
                    scanExpr(e.right, entry);
                }
            } else if (ts.isConditionalExpression(e) || ts.isPrefixUnaryExpression(e)) {
                e.forEachChild((c) => {
                    if (ts.isExpression(c)) scanExpr(c, entry);
                });
            }
        };
        for (const entry of entries) for (const root of entry.roots) scanExpr(root, entry);
        if (valSyms.size) {
            const syms = [...valSyms];
            const decls = session.valueDeclarations(syms);
            const initRefs: Array<{ entry: FnPrime; root: Node }> = [];
            syms.forEach((sym, i) => {
                const d = decls[i];
                if (
                    d &&
                    ts.isVariableDeclaration(d) &&
                    d.initializer &&
                    ts.isVariableDeclarationList(d.parent) &&
                    d.parent.flags & ts.NodeFlags.Const
                )
                    for (const entry of valOwners.get(sym) ?? []) initRefs.push({ entry, root: d.initializer });
            });
            if (initRefs.length) primeRefs(initRefs, new Set(), new Set());
        }
    }
    primeDecisionSession();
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
            const writtenSymbolId = writtenDeclarationId(ts, session, n, (d) => definitions.get(d));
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
        const fnSource = fn.getSourceFile();
        const fnRel =
            session.pathOf(fnSource) ??
            (session.isDependency(fnSource) ? undefined : collection.relative(fnSource.fileName));
        if (fnRel !== undefined && parseErrors.has(fnRel))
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
