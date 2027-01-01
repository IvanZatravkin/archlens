// @feature decision-and-execution-analysis

import path from 'node:path';
import type {
    CompilerSymbol,
    DeclRef,
    NativeCompilerNode as CompilerNode,
    NativeSource as Source,
    NativeTypeScriptCollection as TypeScriptCollection,
    QuerySession,
    SymbolObservation,
} from '../core/engine-contract';
import type { Location } from '../core/model';
import type { ExecutionProcedure } from './model';
import type { ProcedureRuntime } from './propagation';

export type ExecutionCompiler = QuerySession['ast'];
export type ExecutionSession = QuerySession;
export type ExecutionSymbol = CompilerSymbol;
export type ExecutionIdOf = (ref: DeclRef) => string;

type PredicateTarget<P> = P extends ((node: any) => node is infer T) ? T : never;

export type ExecutionExpression = PredicateTarget<ExecutionCompiler['isExpression']>;
export type ExecutionClassLike = PredicateTarget<ExecutionCompiler['isClassLikeDeclaration']>;
export type ExecutionBindingName = PredicateTarget<ExecutionCompiler['isBindingName']>;
export type ExecutionCallExpression = PredicateTarget<ExecutionCompiler['isCallExpression']>;
export type ExecutionNewExpression = PredicateTarget<ExecutionCompiler['isNewExpression']>;
export type ExecutionFunctionLike =
    | PredicateTarget<ExecutionCompiler['isFunctionDeclaration']>
    | PredicateTarget<ExecutionCompiler['isMethodDeclaration']>
    | PredicateTarget<ExecutionCompiler['isConstructorDeclaration']>
    | PredicateTarget<ExecutionCompiler['isArrowFunction']>
    | PredicateTarget<ExecutionCompiler['isFunctionExpression']>
    | PredicateTarget<ExecutionCompiler['isGetAccessorDeclaration']>
    | PredicateTarget<ExecutionCompiler['isSetAccessorDeclaration']>;
export type ExecutionDeclaration = CompilerNode;

// @topic points-to-execution
export interface IndexedProcedure extends ProcedureRuntime {
    readonly fact: ExecutionProcedure;
    readonly node: CompilerNode;
    readonly body: CompilerNode;
    readonly fn?: ExecutionFunctionLike;
    readonly classNode?: ExecutionClassLike;
}

// @topic points-to-execution
export interface ModuleImportTarget {
    readonly target: string;
    readonly location: Location;
}

// @topic points-to-execution
export interface CompilerIndex {
    readonly compiler: ExecutionCompiler;
    readonly session: ExecutionSession;
    readonly collection: TypeScriptCollection;
    readonly idOf: ExecutionIdOf;
    readonly sources: readonly Source[];
    readonly sourceMap: ReadonlyMap<string, Source>;
    readonly procedures: Map<string, ProcedureRuntime>;
    readonly procedureEntries: Map<string, IndexedProcedure>;
    readonly procedureAt: Map<CompilerNode, string>;
    readonly classInit: Map<ExecutionClassLike, string>;
    readonly moduleImports: Map<string, ModuleImportTarget[]>;
    file(node: CompilerNode): string;
    location(node: CompilerNode): Location;
    text(node: CompilerNode): string;
    propertyNameText(name: CompilerNode): string;
    astKey(node: CompilerNode): string;
    unwrap(expression: ExecutionExpression): ExecutionExpression;
    symbol(node: CompilerNode): ExecutionSymbol | undefined;
    aliased(symbol: ExecutionSymbol | undefined): ExecutionSymbol | undefined;
    symbolKey(symbol: ExecutionSymbol): string;
    symbolSite(node: CompilerNode, kind: SymbolObservation['kind']): SymbolObservation | undefined;
    envKey(node: CompilerNode, context: string): string;
    localDeclaration(node: CompilerNode): ExecutionDeclaration | undefined;
    procForDeclaration(node: CompilerNode | undefined): string | undefined;
    origin(expression: ExecutionExpression): { module: string; name: string } | undefined;
    isGlobal(expression: ExecutionExpression, name: string): boolean;
    nodeApi(expression: ExecutionExpression, name: string): boolean;
    api(expression: ExecutionExpression, name: string): boolean;
    moduleTarget(specifier: ExecutionExpression): Source | undefined;
    knownPath(specifier: string, from: string): string | undefined;
    workerPath(
        expression: ExecutionExpression | undefined,
        from: string,
        isNode: boolean,
        mode?: string,
        htmlOrigins?: ReadonlyMap<string, string>,
        depth?: number,
    ): string | undefined;
    register(): void;
    reset(): void;
}

export const defaultIdOf: ExecutionIdOf = (ref) => `${ref.file}#${ref.kind}:${ref.qualifiedName}`;

// @topic points-to-execution
export function executionKey(...parts: (string | number)[]): string {
    return parts.join('|');
}

// @topic [points-to-execution, ts-compiler-adapter]
export function createCompilerIndex(
    collection: TypeScriptCollection,
    session: ExecutionSession,
    idOf: ExecutionIdOf = defaultIdOf,
    compiler: ExecutionCompiler = session.ast,
): CompilerIndex {
    const sources: Source[] = [];
    const sourceMap = new Map<string, Source>();
    const procedures = new Map<string, ProcedureRuntime>();
    const procedureEntries = new Map<string, IndexedProcedure>();
    const callbackPrefix = '::callback';
    const callbackCounts = new Map<string, number>();
    const setProcedureEntry = (entry: IndexedProcedure): void => {
        const { id } = entry.fact;
        if (!procedureEntries.has(id)) {
            for (
                let marker = id.indexOf(callbackPrefix);
                marker >= 0;
                marker = id.indexOf(callbackPrefix, marker + callbackPrefix.length)
            ) {
                const parentId = id.slice(0, marker);
                callbackCounts.set(parentId, (callbackCounts.get(parentId) ?? 0) + 1);
            }
        }
        procedureEntries.set(id, entry);
    };
    const procedureAt = new Map<CompilerNode, string>();
    const classInit = new Map<ExecutionClassLike, string>();
    const moduleImports = new Map<string, ModuleImportTarget[]>();
    const symbolKeys = new Map<ExecutionSymbol, string>();
    const nodeKeys = new Map<CompilerNode, string>();
    const symbolSites = new Map<string, SymbolObservation>();
    const siteKey = (filePath: string, start: number, end: number, kind: SymbolObservation['kind']): string =>
        `${filePath}\0${start}\0${end}\0${kind}`;

    const file = (node: CompilerNode): string => {
        const source = node.getSourceFile();
        return collection.pathOf(source) ?? collection.relative(source.fileName) ?? source.fileName;
    };

    const location = (node: CompilerNode): Location => collection.positionOf(node);

    const text = (node: CompilerNode): string => node.getText(node.getSourceFile()).replace(/\s+/g, ' ').slice(0, 1200);

    const propertyNameText = (name: CompilerNode): string => {
        if (compiler.isIdentifier(name) || compiler.isStringLiteralLikeNode(name) || compiler.isNumericLiteral(name)) {
            return name.text;
        }
        return name.getText(name.getSourceFile());
    };

    const astKey = (node: CompilerNode): string => {
        let cached = nodeKeys.get(node);
        if (!cached) {
            cached = `${file(node)}:${node.getStart(node.getSourceFile())}`;
            nodeKeys.set(node, cached);
        }
        return cached;
    };

    const unwrap = (raw: ExecutionExpression): ExecutionExpression => {
        let current = raw;
        while (
            compiler.isParenthesizedExpression(current) ||
            compiler.isAsExpression(current) ||
            compiler.isTypeAssertion(current) ||
            compiler.isNonNullExpression(current) ||
            compiler.isSatisfiesExpression(current)
        ) {
            current = current.expression;
        }
        return current;
    };

    const symbol = (node: CompilerNode): ExecutionSymbol | undefined => session.symbols([node])[0];

    const declarationSlotsOf = (sym: ExecutionSymbol | undefined): readonly (ExecutionDeclaration | undefined)[] =>
        sym ? (session.symbolDeclarations([sym])[0] ?? []) : [];

    const primaryDeclarationOf = (sym: ExecutionSymbol | undefined): ExecutionDeclaration | undefined => {
        if (!sym) return undefined;
        const valueDeclaration = session.valueDeclarations([sym])[0];
        if (valueDeclaration) return valueDeclaration;
        return declarationSlotsOf(sym).find((decl): decl is ExecutionDeclaration => decl !== undefined);
    };

    const aliased = (sym: ExecutionSymbol | undefined): ExecutionSymbol | undefined =>
        sym ? session.aliases([sym])[0] : undefined;

    const symbolKey = (sym: ExecutionSymbol): string => {
        let cached = symbolKeys.get(sym);
        if (cached) return cached;
        const decl = primaryDeclarationOf(sym);
        cached = decl ? executionKey(file(decl), decl.getStart(decl.getSourceFile()), sym.name) : `unbound:${sym.name}`;
        symbolKeys.set(sym, cached);
        return cached;
    };

    const symbolSite = (node: CompilerNode, kind: SymbolObservation['kind']): SymbolObservation | undefined => {
        const span = collection.positionOf(node);
        return symbolSites.get(siteKey(span.file, span.start, span.end, kind));
    };

    const envKey = (node: CompilerNode, context: string): string => {
        const sym = symbol(node);
        return sym ? executionKey(context, symbolKey(sym)) : executionKey(context, 'syntax', astKey(node));
    };

    const localDeclaration = (node: CompilerNode): ExecutionDeclaration | undefined =>
        primaryDeclarationOf(aliased(symbol(node)));

    const procForDeclaration = (node: CompilerNode | undefined): string | undefined => {
        if (!node) return undefined;
        if (procedureAt.has(node)) return procedureAt.get(node);
        if (
            (compiler.isVariableDeclaration(node) ||
                compiler.isPropertyDeclaration(node) ||
                compiler.isPropertyAssignment(node)) &&
            node.initializer
        ) {
            return procedureAt.get(unwrap(node.initializer));
        }
        return undefined;
    };

    const origin = (raw: ExecutionExpression): { module: string; name: string } | undefined => {
        const expression = unwrap(raw);
        let sym: ExecutionSymbol | undefined;
        let member: string | undefined;
        if (compiler.isPropertyAccessExpression(expression)) {
            member = expression.name.text;
            sym = symbol(expression.expression);
        } else {
            sym = symbol(expression);
        }
        for (const decl of declarationSlotsOf(sym)) {
            if (!decl) continue;
            if (compiler.isImportSpecifier(decl)) {
                if (member !== undefined) return undefined;
                const imp = decl.parent.parent.parent;
                if (compiler.isImportDeclaration(imp) && compiler.isStringLiteralLikeNode(imp.moduleSpecifier)) {
                    return { module: imp.moduleSpecifier.text, name: decl.propertyName?.text ?? decl.name.text };
                }
            }
            if (compiler.isNamespaceImport(decl) || compiler.isImportClause(decl)) {
                let current: CompilerNode | undefined = decl;
                while (current && !compiler.isImportDeclaration(current)) current = current.parent;
                if (
                    current &&
                    compiler.isImportDeclaration(current) &&
                    compiler.isStringLiteralLikeNode(current.moduleSpecifier)
                ) {
                    return { module: current.moduleSpecifier.text, name: member ?? 'default' };
                }
            }
        }
        return undefined;
    };

    const isGlobal = (raw: ExecutionExpression, name: string): boolean => {
        const expression = unwrap(raw);
        if (!compiler.isIdentifier(expression) || expression.text !== name) return false;
        const sym = symbol(expression);
        if (!sym) return true;
        // An unresolved handle cannot prove an unshadowed browser global.
        return !declarationSlotsOf(sym).some((decl) => {
            if (!decl) return true;
            if (collection.relative(decl.getSourceFile().fileName) === undefined) return false;
            if (
                compiler.isVariableDeclaration(decl) &&
                !decl.initializer &&
                compiler.isVariableDeclarationList(decl.parent) &&
                compiler.isVariableStatement(decl.parent.parent) &&
                decl.parent.parent.modifiers?.some((modifier) => modifier.kind === compiler.SyntaxKind.DeclareKeyword)
            ) {
                return false;
            }
            return true;
        });
    };

    const nodeApi = (expression: ExecutionExpression, name: string): boolean => {
        const found = origin(expression);
        return !!found && ['node:worker_threads', 'worker_threads'].includes(found.module) && found.name === name;
    };

    const api = (expression: ExecutionExpression, name: string): boolean =>
        isGlobal(expression, name) || nodeApi(expression, name);

    const moduleTarget = (specifier: ExecutionExpression): Source | undefined => {
        if (!compiler.isStringLiteralLikeNode(specifier)) return undefined;
        const target = session.resolutionOf(specifier);
        return target.state === 'internal' && target.file ? sourceMap.get(target.file) : undefined;
    };

    const knownPath = (specifier: string, from: string): string | undefined => {
        const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
        if (normalized.startsWith('../') || normalized.startsWith('/')) return undefined;
        const options = [
            normalized,
            normalized + '.ts',
            normalized + '.tsx',
            normalized + '.js',
            normalized + '/index.ts',
            normalized.replace(/\.m?js$/, (match) => (match === '.mjs' ? '.mts' : '.ts')),
        ];
        return options.find((candidate) => sourceMap.has(candidate));
    };

    const workerPath = (
        raw: ExecutionExpression | undefined,
        from: string,
        isNode: boolean,
        mode?: string,
        htmlOrigins?: ReadonlyMap<string, string>,
        depth = 0,
    ): string | undefined => {
        if (!raw || depth > 8) return undefined;
        const expression = unwrap(raw);
        if (compiler.isIdentifier(expression)) {
            const decl = localDeclaration(expression);
            if (
                decl &&
                compiler.isVariableDeclaration(decl) &&
                decl.initializer &&
                compiler.isVariableDeclarationList(decl.parent) &&
                decl.parent.flags & compiler.NodeFlags.Const
            ) {
                return workerPath(decl.initializer, file(decl), isNode, mode, htmlOrigins, depth + 1);
            }
        }
        if (
            compiler.isNewExpression(expression) &&
            isGlobal(expression.expression, 'URL') &&
            expression.arguments?.length === 2
        ) {
            const [specifier, base] = expression.arguments;
            if (
                specifier &&
                base &&
                compiler.isStringLiteralLikeNode(specifier) &&
                compiler.isPropertyAccessExpression(base) &&
                compiler.isMetaProperty(base.expression) &&
                base.expression.keywordToken === compiler.SyntaxKind.ImportKeyword &&
                base.name.text === 'url'
            ) {
                return knownPath(specifier.text, from);
            }
        }
        if (compiler.isStringLiteralLikeNode(expression) && !isNode && mode && htmlOrigins) {
            const root = htmlOrigins.get(mode);
            if (root) return knownPath(expression.text, root);
        }
        return undefined;
    };

    const registerProcedure = (
        node: CompilerNode,
        body: CompilerNode,
        fn?: ExecutionFunctionLike,
        classNode?: ExecutionClassLike,
    ): string => {
        const existing = procedureAt.get(node);
        if (existing) return existing;

        const isModule = compiler.isSourceFile(node);
        const isInit = !!classNode;
        let declRef = isModule ? undefined : collection.declarationAt(node);
        if (
            !declRef &&
            (compiler.isArrowFunction(node) || compiler.isFunctionExpression(node)) &&
            (compiler.isVariableDeclaration(node.parent) || compiler.isPropertyDeclaration(node.parent))
        ) {
            declRef = collection.declarationAt(node.parent);
        }

        let id = isModule ? `${file(node)}#file` : declRef ? idOf(declRef) : undefined;
        if (!id) {
            let owner: CompilerNode | undefined = node.parent;
            while (owner && !procedureAt.has(owner)) owner = owner.parent;
            const parentId = owner ? procedureAt.get(owner)! : `${file(node)}#file`;
            const preceding = callbackCounts.get(parentId) ?? 0;
            if (isInit && classNode) {
                const classRef = collection.declarationAt(classNode);
                id = `${classRef ? idOf(classRef) : file(node)}::initializer`;
            } else {
                id = `${parentId}::callback${preceding + 1}`;
            }
        }

        const fact: ExecutionProcedure = {
            id,
            symbolId: declRef ? idOf(declRef) : undefined,
            name: declRef?.qualifiedName ?? (isModule ? file(node) : isInit ? 'Instance initialization' : 'Callback'),
            file: file(node),
            kind: isModule ? 'module' : isInit ? 'initializer' : declRef ? 'callable' : 'callback',
            location: location(node),
        };
        const entry: IndexedProcedure = { fact, node, body, fn, classNode };
        setProcedureEntry(entry);
        procedures.set(id, { fact, fn });
        procedureAt.set(node, id);
        return id;
    };

    const reset = (): void => {
        sources.length = 0;
        sourceMap.clear();
        procedures.clear();
        procedureEntries.clear();
        callbackCounts.clear();
        procedureAt.clear();
        classInit.clear();
        moduleImports.clear();
        symbolKeys.clear();
        nodeKeys.clear();
        symbolSites.clear();
    };

    const register = (): void => {
        reset();
        for (const entry of collection.tree.typescriptEvidence?.symbolSites ?? []) {
            symbolSites.set(siteKey(entry.span.file, entry.span.start, entry.span.end, entry.kind), entry);
        }
        const modulePaths = [...new Set(collection.tree.modules.map((module) => module.filePath))].sort((a, b) =>
            a.localeCompare(b),
        );
        for (const modulePath of modulePaths) {
            const source = collection.sourceFor(modulePath);
            if (!source) continue;
            sources.push(source);
            sourceMap.set(file(source), source);
        }
        for (const source of sources) {
            registerProcedure(source, source);
            const walk = (node: CompilerNode): void => {
                if (compiler.isClassLikeDeclaration(node)) {
                    const classRef = collection.declarationAt(node);
                    const classId = classRef
                        ? idOf(classRef)
                        : `${file(node)}#class:${node.getStart(node.getSourceFile())}`;
                    const id = `${classId}::initializer`;
                    const fact: ExecutionProcedure = {
                        id,
                        name: (node.name?.text ?? 'class') + ' fields',
                        file: file(node),
                        kind: 'initializer',
                        location: location(node),
                    };
                    const entry: IndexedProcedure = { fact, node, body: node, classNode: node };
                    setProcedureEntry(entry);
                    procedures.set(id, { fact });
                    classInit.set(node, id);
                }
                if (
                    (compiler.isFunctionDeclaration(node) ||
                        compiler.isMethodDeclaration(node) ||
                        compiler.isConstructorDeclaration(node) ||
                        compiler.isArrowFunction(node) ||
                        compiler.isFunctionExpression(node) ||
                        compiler.isGetAccessorDeclaration(node) ||
                        compiler.isSetAccessorDeclaration(node)) &&
                    node.body
                ) {
                    registerProcedure(node, node.body, node);
                }
                node.forEachChild(walk);
            };
            source.forEachChild(walk);

            const imports: ModuleImportTarget[] = [];
            for (const statement of source.statements) {
                if (
                    compiler.isImportDeclaration(statement) &&
                    statement.importClause?.phaseModifier !== compiler.SyntaxKind.TypeKeyword
                ) {
                    if (
                        statement.importClause?.namedBindings &&
                        compiler.isNamedImports(statement.importClause.namedBindings) &&
                        !statement.importClause.name &&
                        statement.importClause.namedBindings.elements.length &&
                        statement.importClause.namedBindings.elements.every((element) => element.isTypeOnly)
                    ) {
                        continue;
                    }
                    const target = moduleTarget(statement.moduleSpecifier);
                    if (target) imports.push({ target: `${file(target)}#file`, location: location(statement) });
                }
                if (compiler.isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier) {
                    if (
                        statement.exportClause &&
                        compiler.isNamedExports(statement.exportClause) &&
                        statement.exportClause.elements.length > 0 &&
                        statement.exportClause.elements.every((element) => element.isTypeOnly)
                    ) {
                        continue;
                    }
                    const target = moduleTarget(statement.moduleSpecifier);
                    if (target) imports.push({ target: `${file(target)}#file`, location: location(statement) });
                }
            }
            moduleImports.set(`${file(source)}#file`, imports);
        }
    };

    register();

    return {
        compiler,
        session,
        collection,
        idOf,
        sources,
        sourceMap,
        procedures,
        procedureEntries,
        procedureAt,
        classInit,
        moduleImports,
        file,
        location,
        text,
        propertyNameText,
        astKey,
        unwrap,
        symbol,
        aliased,
        symbolKey,
        symbolSite,
        envKey,
        localDeclaration,
        procForDeclaration,
        origin,
        isGlobal,
        nodeApi,
        api,
        moduleTarget,
        knownPath,
        workerPath,
        register,
        reset,
    };
}
