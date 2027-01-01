// @feature checked-change-reports

import type {
    CompilerDiagnostic,
    CompilerNode,
    CompilerSymbol,
    CompilerType,
    QuerySession,
    Source,
    SymbolLocation,
} from '../core/engine-contract';

const MAX_TYPE_WALK_DEPTH = 4;
const MAX_TYPE_WALK_NODES = 500;

function diagnosticText(message: CompilerDiagnostic): string {
    return [message.text, ...(message.messageChain ?? []).map(diagnosticText)].join(' ');
}

function unresolvedImports(session: QuerySession, source: Source): Set<string> {
    const missing = new Set<string>();
    for (const diagnostic of session.diagnostics([source])[0]!) {
        if (diagnostic.code !== 2307 && diagnostic.code !== 2792) continue;
        const text = diagnosticText(diagnostic);
        const literal = source.text.slice(diagnostic.pos, diagnostic.end);
        const name = /Cannot find module ['"]([^'"]+)['"]/.exec(text)?.[1] ?? /^['"](.+)['"]$/.exec(literal)?.[1];
        missing.add(name ?? text);
    }
    return missing;
}

interface Root {
    readonly type: CompilerType;
    readonly decl: CompilerNode;
    readonly file: Source;
}

type Uncertainty = {
    readonly status: 'not-checked';
    readonly reason: 'unresolved-type' | 'unresolved-import';
    readonly detail: string;
};

function defined<T>(value: T | undefined): value is T {
    return value !== undefined;
}

// @topic ts-compiler-adapter
// Reduced types can omit the base of an interface or the missing symbol beneath keyof.
// Follow type-position syntax as well as the graph, without walking runtime bodies.
export function typeUncertainty(session: QuerySession, roots: readonly Root[]): Uncertainty | undefined {
    const a = session.ast;
    const visitedTypes = new Set<CompilerType>();
    const visitedDecls = new Set<CompilerNode>();
    const reachable = new Set<string>();
    const direct = new Set<string>();
    const byFile = new Map<Source, Set<string>>();
    let reachedAnyOrBudget = false;
    let incomplete = false;

    function record(file: Source): Set<string> {
        const cached = byFile.get(file);
        if (cached) return cached;
        const names = unresolvedImports(session, file);
        byFile.set(file, names);
        for (const name of names) reachable.add(name);
        return names;
    }
    function overBudget(depth: number): boolean {
        if (depth <= MAX_TYPE_WALK_DEPTH && visitedTypes.size + visitedDecls.size < MAX_TYPE_WALK_NODES) return false;
        reachedAnyOrBudget = true;
        return true;
    }
    function declarations(symbols: readonly CompilerSymbol[]): CompilerNode[][] {
        return session.symbolDeclarations(symbols).map((group) => {
            if (group.includes(undefined)) incomplete = true;
            return group.filter(defined);
        });
    }
    function checkModule(literal: CompilerNode): void {
        const missing = record(literal.getSourceFile());
        const raw = literal.getText().slice(1, -1);
        if (missing.has(raw)) direct.add(raw);
        else if (a.isStringLiteralLikeNode(literal) && missing.has(literal.text)) direct.add(literal.text);
    }
    function imported(decl: CompilerNode): void {
        if (
            !(
                a.isImportSpecifier(decl) ||
                a.isImportClause(decl) ||
                a.isNamespaceImport(decl) ||
                a.isImportEqualsDeclaration(decl)
            )
        )
            return;
        for (let node: CompilerNode | undefined = decl; node; node = node.parent) {
            const literal = a.isImportDeclaration(node)
                ? node.moduleSpecifier
                : a.isImportEqualsDeclaration(node) && a.isExternalModuleReference(node.moduleReference)
                  ? node.moduleReference.expression
                  : undefined;
            if (literal) {
                checkModule(literal);
                return;
            }
        }
    }
    function firstIdentifier(node: CompilerNode): CompilerNode | undefined {
        return a.isIdentifier(node) ? node : node.forEachChild(firstIdentifier);
    }
    function user(node: CompilerNode): boolean {
        return !session.isLibrary(node.getSourceFile());
    }
    function visitDeclaration(decl: CompilerNode, depth: number): void {
        if (!user(decl) || visitedDecls.has(decl) || overBudget(depth)) return;
        visitedDecls.add(decl);
        record(decl.getSourceFile());
        const sites: CompilerNode[] = [];
        const identifiers: CompilerNode[] = [];
        function walk(node: CompilerNode): void {
            if (a.isBlock(node) || a.isArrowFunction(node) || a.isFunctionExpression(node)) return;
            // Inline imports have no local alias to trace after keyof reduces their type.
            if (a.isImportTypeNode(node) && a.isLiteralTypeNode(node.argument)) checkModule(node.argument.literal);
            if (a.isTypeReferenceNode(node) || a.isExpressionWithTypeArguments(node) || a.isTypeQueryNode(node)) {
                const name = firstIdentifier(node);
                if (name) {
                    sites.push(node);
                    identifiers.push(name);
                }
            }
            node.forEachChild(walk);
        }
        decl.forEachChild(walk);
        const types = session.types(sites);
        const symbols = session.symbols(identifiers);
        const raw = symbols.filter(defined);
        const imports = declarations(raw);
        const aliases = session.aliases(raw);
        const targets = declarations(aliases.map((target, i) => target ?? raw[i]!));
        let index = 0;
        for (const [i, type] of types.entries()) {
            if (symbols[i]) {
                imports[index]!.forEach(imported);
                for (const target of targets[index++]!) {
                    if (
                        a.isInterfaceDeclaration(target) ||
                        a.isClassDeclaration(target) ||
                        a.isTypeAliasDeclaration(target) ||
                        a.isEnumDeclaration(target) ||
                        a.isVariableDeclaration(target) ||
                        a.isFunctionDeclaration(target)
                    ) {
                        visitDeclaration(target, depth + 1);
                    }
                }
            }
            visitType(type, depth + 1);
        }
    }
    function visitLocated(symbols: readonly CompilerSymbol[], depth: number, properties: boolean): void {
        const locations: SymbolLocation[] = [];
        const groups = declarations(symbols);
        symbols.forEach((symbol, i) => {
            const group = groups[i]!;
            const decl = properties ? group.find(user) : group[0];
            if (decl) locations.push([symbol, decl]);
            else if (!group.length) reachedAnyOrBudget = true;
        });
        const types = session.symbolTypesAt(locations);
        for (const [i, type] of types.entries()) {
            if (properties) {
                const decl = locations[i]![1];
                record(decl.getSourceFile());
                visitDeclaration(decl, depth + 1);
            }
            visitType(type, depth + 1);
        }
    }
    function visitType(type: CompilerType, depth: number): void {
        if (visitedTypes.has(type)) return;
        const group = session.typeGroups([type])[0]!;
        if (group.isAny || group.isError) {
            reachedAnyOrBudget = true;
            if (group.isError) incomplete = true;
            return;
        }
        if (overBudget(depth)) return;
        visitedTypes.add(type);
        const nested = [...group.constituents, ...group.typeArguments, ...group.aliasTypeArguments];
        session.typeGroups(nested);
        for (const argument of nested) visitType(argument, depth + 1);
        const decls = declarations([group.symbol, group.aliasSymbol].filter(defined)).flat();
        const sources = decls.filter(user);
        for (const decl of sources) {
            record(decl.getSourceFile());
            visitDeclaration(decl, depth + 1);
        }
        if (!group.isObject || (decls.length > 0 && !sources.length)) return;
        const members = session.typeMembers([type])[0]!;
        for (const base of members.bases) visitType(base, depth + 1);
        visitLocated(members.properties, depth, true);
        if (members.stringIndex) visitType(members.stringIndex, depth + 1);
        if (members.numberIndex) visitType(members.numberIndex, depth + 1);
        const signatures = [...members.callSignatures, ...members.constructSignatures];
        const signatureDecls = session.signatureDeclarations(signatures);
        const parts = session.signatureParts(signatures);
        for (const [i, signature] of parts.entries()) {
            const decl = signatureDecls[i];
            if (!decl) {
                incomplete = true;
                continue;
            }
            if (!user(decl)) continue;
            record(decl.getSourceFile());
            visitDeclaration(decl, depth + 1);
            visitLocated(signature.parameters, depth, false);
            visitType(signature.returnType, depth + 1);
        }
    }
    for (const root of roots) {
        record(root.file);
        visitType(root.type, 0);
        visitDeclaration(root.decl, 0);
    }
    const missing = direct.size ? direct : reachedAnyOrBudget ? reachable : undefined;
    if (missing?.size) {
        return {
            status: 'not-checked',
            reason: 'unresolved-import',
            detail: `unresolved import in declaring file: ${[...missing].join(', ')}`,
        };
    }
    if (incomplete) {
        return {
            status: 'not-checked',
            reason: 'unresolved-type',
            detail: 'TypeScript could not resolve a type or its declaration',
        };
    }
    return undefined;
}
