import { loadQueryProject, registerQuerySources } from 'arch-engine/querying';
import { SnapshotFileSystem } from 'arch-engine/snapshot';
import { resolveSnapshotTsconfig, storedReviewSnapshot } from '../core/engine-snapshot';
import type { FlowSide, ReviewViewsData } from '../review/model';

export interface TsTypeTarget {
    readonly file: string;
    readonly line: number;
    readonly endLine: number;
    readonly name: string;
}

export interface TsAssignabilityCheck {
    readonly key: string;
    readonly source: TsTypeTarget;
    readonly target: TsTypeTarget;
}

export type TsAssignabilityOutcome =
    | {
          readonly key: string;
          readonly status: 'assignable' | 'not-assignable';
          readonly sourceType: string;
          readonly targetType: string;
          readonly identical: boolean;
      }
    | {
          readonly key: string;
          readonly status: 'not-checked';
          readonly reason:
              | 'no-tsconfig'
              | 'compiler-unavailable'
              | 'declaration-not-found'
              | 'unresolved-type'
              | 'unresolved-import';
          readonly detail: string;
      };

type QueryProject = ReturnType<typeof loadQueryProject>;
type QuerySourceFile = ReturnType<QueryProject['getSourceFiles']>[number];
type QueryProgram = ReturnType<QueryProject['getProgram']>;
type QueryDiagnostic = ReturnType<QueryProgram['getSemanticDiagnostics']>[number];
type DiagnosticMessageText = ReturnType<QueryDiagnostic['getMessageText']>;
type NamedDeclaration =
    | ReturnType<QuerySourceFile['getInterfaces']>[number]
    | ReturnType<QuerySourceFile['getTypeAliases']>[number]
    | ReturnType<QuerySourceFile['getClasses']>[number]
    | ReturnType<QuerySourceFile['getEnums']>[number]
    | ReturnType<QuerySourceFile['getFunctions']>[number]
    | ReturnType<QuerySourceFile['getVariableDeclarations']>[number];
type ExportedDeclarationsMap = ReturnType<QuerySourceFile['getExportedDeclarations']>;
type QueryDeclaration = NonNullable<ReturnType<ExportedDeclarationsMap['get']>>[number];

const UNRESOLVED_IMPORT_CODES = new Set([2307, 2792]);
const MISSING_MODULE_RE = /Cannot find module ['"]([^'"]+)['"]/;

function flattenDiagnosticMessage(message: DiagnosticMessageText): string {
    if (typeof message === 'string') return message;
    const parts = [message.getMessageText()];
    for (const next of message.getNext() ?? []) {
        parts.push(flattenDiagnosticMessage(next));
    }
    return parts.join(' ');
}

function unresolvedImportModules(
    program: QueryProgram,
    cache: Map<QuerySourceFile, readonly string[]>,
    sourceFile: QuerySourceFile,
): readonly string[] {
    const cached = cache.get(sourceFile);
    if (cached !== undefined) return cached;
    const modules: string[] = [];
    for (const diagnostic of program.getSemanticDiagnostics(sourceFile)) {
        if (!UNRESOLVED_IMPORT_CODES.has(diagnostic.getCode())) continue;
        const text = flattenDiagnosticMessage(diagnostic.getMessageText());
        const match = MISSING_MODULE_RE.exec(text);
        const moduleName = match?.[1] ?? text;
        if (!modules.includes(moduleName)) modules.push(moduleName);
    }
    cache.set(sourceFile, modules);
    return modules;
}

function findDeclaration(sourceFile: QuerySourceFile, target: TsTypeTarget): QueryDeclaration | undefined {
    const candidates: readonly NamedDeclaration[] = [
        ...sourceFile.getInterfaces(),
        ...sourceFile.getTypeAliases(),
        ...sourceFile.getClasses(),
        ...sourceFile.getEnums(),
        ...sourceFile.getFunctions(),
        ...sourceFile.getVariableDeclarations(),
    ];
    const inRange = candidates.find((decl) => {
        if (decl.getName() !== target.name) return false;
        const startLine = decl.getStartLineNumber();
        return startLine >= target.line && startLine <= target.endLine;
    });
    if (inRange) return inRange;

    const exported = sourceFile.getExportedDeclarations().get(target.name);
    if (!exported || exported.length === 0) return undefined;
    return (
        exported.find((decl) => {
            if (decl.getSourceFile() !== sourceFile) return false;
            const startLine = decl.getStartLineNumber();
            return startLine >= target.line && startLine <= target.endLine;
        }) ?? exported[0]
    );
}

/** Check TypeScript assignability between anchored declarations inside one captured snapshot. */
export function checkTsAssignability(
    data: ReviewViewsData,
    side: FlowSide,
    checks: readonly TsAssignabilityCheck[],
    options?: { readonly tsconfig?: string },
): TsAssignabilityOutcome[] {
    if (checks.length === 0) return [];

    const snapshot = storedReviewSnapshot(data, side, { label: side });
    const { tsconfig, captured } = resolveSnapshotTsconfig(snapshot, options);
    if (!captured || !tsconfig) {
        const missing = tsconfig ?? 'tsconfig.json';
        return checks.map(({ key }) => ({
            key,
            status: 'not-checked',
            reason: 'no-tsconfig',
            detail: `${missing} was not captured at ${side}`,
        }));
    }

    const files = new SnapshotFileSystem(snapshot);
    const candidateFiles = new Set(checks.flatMap((check) => [check.source.file, check.target.file]));
    const distinctFiles = [...candidateFiles].filter((filePath) => files.fileExists(files.absolute(filePath)));

    let project: QueryProject;
    try {
        project = loadQueryProject(
            files,
            tsconfig,
            distinctFiles.map((filePath) => ({ filePath, kind: 'production' })),
            undefined,
            true,
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return checks.map(({ key }) => ({
            key,
            status: 'not-checked',
            reason: 'compiler-unavailable',
            detail: `TypeScript compiler unavailable: ${message}`,
        }));
    }

    const checker = project.getTypeChecker();
    const program = project.getProgram();
    const unresolvedByFile = new Map<QuerySourceFile, readonly string[]>();

    return checks.map((check): TsAssignabilityOutcome => {
        const sourceFile = project.getSourceFile(files.absolute(check.source.file));
        const sourceDecl = sourceFile ? findDeclaration(sourceFile, check.source) : undefined;
        if (!sourceFile || !sourceDecl) {
            return {
                key: check.key,
                status: 'not-checked',
                reason: 'declaration-not-found',
                detail: `declaration "${check.source.name}" not found in ${check.source.file}:${check.source.line}-${check.source.endLine}`,
            };
        }

        const targetFile = project.getSourceFile(files.absolute(check.target.file));
        const targetDecl = targetFile ? findDeclaration(targetFile, check.target) : undefined;
        if (!targetFile || !targetDecl) {
            return {
                key: check.key,
                status: 'not-checked',
                reason: 'declaration-not-found',
                detail: `declaration "${check.target.name}" not found in ${check.target.file}:${check.target.line}-${check.target.endLine}`,
            };
        }

        const sourceType = sourceDecl.getType();
        const targetType = targetDecl.getType();
        if (sourceType.isAny() || targetType.isAny()) {
            const which =
                sourceType.isAny() && targetType.isAny()
                    ? `"${check.source.name}" and "${check.target.name}"`
                    : sourceType.isAny()
                      ? `"${check.source.name}"`
                      : `"${check.target.name}"`;
            return {
                key: check.key,
                status: 'not-checked',
                reason: 'unresolved-type',
                detail: `TypeScript resolved ${which} to any`,
            };
        }

        const sourceTypeText = sourceType.getText(sourceDecl);
        const targetTypeText = targetType.getText(targetDecl);

        if (sourceType.compilerType === targetType.compilerType) {
            return {
                key: check.key,
                status: 'assignable',
                sourceType: sourceTypeText,
                targetType: targetTypeText,
                identical: true,
            };
        }

        if (!checker.isTypeAssignableTo(sourceType, targetType)) {
            return {
                key: check.key,
                status: 'not-assignable',
                sourceType: sourceTypeText,
                targetType: targetTypeText,
                identical: false,
            };
        }

        // Git-object snapshots omit node_modules, so an uncaptured import can silently widen a nested
        // property to an error/any type and produce a false assignable verdict between distinct declarations.
        const declaringFiles = new Set<QuerySourceFile>([
            sourceFile,
            sourceDecl.getSourceFile(),
            targetFile,
            targetDecl.getSourceFile(),
        ]);
        const unresolvedModules: string[] = [];
        for (const declaringFile of declaringFiles) {
            for (const moduleName of unresolvedImportModules(program, unresolvedByFile, declaringFile)) {
                if (!unresolvedModules.includes(moduleName)) unresolvedModules.push(moduleName);
            }
        }
        if (unresolvedModules.length > 0) {
            return {
                key: check.key,
                status: 'not-checked',
                reason: 'unresolved-import',
                detail: `unresolved import in declaring file: ${unresolvedModules.join(', ')}`,
            };
        }

        return {
            key: check.key,
            status: 'assignable',
            sourceType: sourceTypeText,
            targetType: targetTypeText,
            identical: false,
        };
    });
}

export interface TsReturnReceiptTarget {
    readonly file: string;
    readonly line: number;
    readonly column: number;
    readonly endLine?: number;
    readonly endColumn?: number;
    readonly kind?: 'calls' | 'constructs';
}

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

export type TsReturnReceiptChecker = (targets: readonly TsReturnReceiptTarget[]) => TsReturnReceiptOutcome[];

type QueryAstNode = ReturnType<QuerySourceFile['getDescendants']>[number];

const TRANSPARENT_VALUE_WRAPPERS = new Set([
    'ParenthesizedExpression',
    'AsExpression',
    'TypeAssertionExpression',
    'NonNullExpression',
    'SatisfiesExpression',
]);

const TRANSPARENT_CONSUMER_WRAPPERS = new Set([...TRANSPARENT_VALUE_WRAPPERS, 'AwaitExpression']);

const ASSIGNMENT_OPERATORS = new Set([
    '=',
    '+=',
    '-=',
    '*=',
    '/=',
    '%=',
    '**=',
    '<<=',
    '>>=',
    '>>>=',
    '&=',
    '^=',
    '|=',
    '&&=',
    '||=',
    '??=',
]);

const FORWARDING_LOGICAL_OPERATORS = new Set(['&&', '||', '??']);

const DIRECT_RECEIPT_PARENTS = new Set([
    'ReturnStatement',
    'ThrowStatement',
    'YieldExpression',
    'PropertyAssignment',
    'ShorthandPropertyAssignment',
    'ArrayLiteralExpression',
    'SpreadElement',
    'SpreadAssignment',
    'CallExpression',
    'NewExpression',
    'TaggedTemplateExpression',
    'Decorator',
    'TemplateSpan',
    'PrefixUnaryExpression',
    'PostfixUnaryExpression',
    'TypeOfExpression',
    'IfStatement',
    'WhileStatement',
    'DoStatement',
    'SwitchStatement',
    'CaseClause',
    'ForOfStatement',
    'ForInStatement',
    'JsxExpression',
    'JsxAttribute',
    'JsxSpreadAttribute',
    'ParameterDeclaration',
    'PropertyDeclaration',
    'BindingElement',
    'EnumMember',
    'ComputedPropertyName',
    'ExportAssignment',
]);

function isCallResultReceived(callNode: QueryAstNode): boolean {
    let current = callNode;
    while (true) {
        const parent = current.getParent();
        if (!parent) return false;
        const kind = parent.getKindName();
        if (TRANSPARENT_CONSUMER_WRAPPERS.has(kind)) {
            current = parent;
            continue;
        }
        if (kind === 'ExpressionStatement' || kind === 'VoidExpression') return false;
        if (kind === 'ConditionalExpression') {
            const cond = parent as {
                getCondition?: () => unknown;
                getWhenTrue?: () => unknown;
                getWhenFalse?: () => unknown;
            };
            if (cond.getCondition?.() === current) return true;
            if (cond.getWhenTrue?.() === current || cond.getWhenFalse?.() === current) {
                current = parent;
                continue;
            }
            return false;
        }
        if (kind === 'ForStatement') {
            const cond = (parent as { getCondition?: () => unknown }).getCondition?.();
            return cond === current;
        }
        if (kind === 'BinaryExpression') {
            const bin = parent as {
                getOperatorToken?: () => { getText(): string };
                getLeft?: () => unknown;
                getRight?: () => unknown;
            };
            const op = bin.getOperatorToken?.().getText() ?? '';
            if (op === ',') {
                if (bin.getLeft?.() === current) return false;
                if (bin.getRight?.() === current) {
                    current = parent;
                    continue;
                }
                return false;
            }
            if (FORWARDING_LOGICAL_OPERATORS.has(op)) {
                current = parent;
                continue;
            }
            if (ASSIGNMENT_OPERATORS.has(op)) {
                return bin.getRight?.() === current;
            }
            return true;
        }
        if (kind === 'VariableDeclaration') {
            return (parent as { getInitializer?: () => unknown }).getInitializer?.() === current;
        }
        if (kind === 'ArrowFunction') {
            return (parent as { getBody?: () => unknown }).getBody?.() === current;
        }
        if (kind === 'PropertyAccessExpression') {
            return (parent as { getExpression?: () => unknown }).getExpression?.() === current;
        }
        if (kind === 'ElementAccessExpression') {
            const elem = parent as {
                getExpression?: () => unknown;
                getArgumentExpression?: () => unknown;
            };
            return elem.getExpression?.() === current || elem.getArgumentExpression?.() === current;
        }
        return DIRECT_RECEIPT_PARENTS.has(kind);
    }
}

function findMatchedCallNode(
    sourceFile: QuerySourceFile,
    target: TsReturnReceiptTarget,
): { readonly node: QueryAstNode } | { readonly error: Extract<TsReturnReceiptOutcome, { status: 'not-checked' }> } {
    const wantedKind = target.kind === 'constructs' ? 'NewExpression' : 'CallExpression';
    const matches = sourceFile.getDescendants().filter((node) => {
        if (node.getKindName() !== wantedKind) return false;
        const start = sourceFile.getLineAndColumnAtPos(node.getStart());
        if (start.line !== target.line || start.column !== target.column) return false;
        if (target.endLine !== undefined || target.endColumn !== undefined) {
            const end = sourceFile.getLineAndColumnAtPos(node.getEnd());
            if (target.endLine !== undefined && end.line !== target.endLine) return false;
            if (target.endColumn !== undefined && end.column !== target.endColumn) return false;
        }
        return true;
    });
    if (matches.length === 0) {
        return {
            error: {
                status: 'not-checked',
                reason: 'call-not-found',
                detail: `call expression not found at ${target.file}:${target.line}:${target.column}`,
            },
        };
    }
    if (matches.length > 1) {
        return {
            error: {
                status: 'not-checked',
                reason: 'ambiguous-call',
                detail: `multiple call expressions match ${target.file}:${target.line}:${target.column}`,
            },
        };
    }
    return { node: matches[0]! };
}

/**
 * Creates a lazy per-side TypeScript return-receipt checker over one captured snapshot.
 * Verifies that each matched call returns a resolved non-void value that the caller consumes rather than discards.
 */
export function createTsReturnReceiptChecker(
    data: ReviewViewsData,
    side: FlowSide,
    options?: { readonly tsconfig?: string },
): TsReturnReceiptChecker {
    let initialized = false;
    let project: QueryProject | undefined;
    let files: SnapshotFileSystem | undefined;
    let initFailure: Extract<TsReturnReceiptOutcome, { status: 'not-checked' }> | undefined;
    const unresolvedByFile = new Map<QuerySourceFile, readonly string[]>();

    const ensureProject = (targets: readonly TsReturnReceiptTarget[]) => {
        if (!initialized) {
            initialized = true;
            const snapshot = storedReviewSnapshot(data, side, { label: side });
            const { tsconfig, captured } = resolveSnapshotTsconfig(snapshot, options);
            if (!captured || !tsconfig) {
                const missing = tsconfig ?? 'tsconfig.json';
                initFailure = {
                    status: 'not-checked',
                    reason: 'no-tsconfig',
                    detail: `${missing} was not captured at ${side}`,
                };
                return;
            }
            files = new SnapshotFileSystem(snapshot);
            const initialFiles = [...new Set(targets.map((t) => t.file))].filter((filePath) =>
                files!.fileExists(files!.absolute(filePath)),
            );
            try {
                project = loadQueryProject(
                    files,
                    tsconfig,
                    initialFiles.map((filePath) => ({ filePath, kind: 'production' })),
                    undefined,
                    true,
                );
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                initFailure = {
                    status: 'not-checked',
                    reason: 'compiler-unavailable',
                    detail: `TypeScript compiler unavailable: ${message}`,
                };
            }
            return;
        }
        if (project && files) {
            const missing = [...new Set(targets.map((t) => t.file))].filter(
                (filePath) =>
                    files!.fileExists(files!.absolute(filePath)) && !project!.getSourceFile(files!.absolute(filePath)),
            );
            if (missing.length > 0) registerQuerySources(files, project, missing);
        }
    };

    return (targets) => {
        if (targets.length === 0) return [];
        ensureProject(targets);
        if (initFailure || !project || !files) {
            return targets.map(
                () =>
                    initFailure ?? {
                        status: 'not-checked',
                        reason: 'compiler-unavailable',
                        detail: 'TypeScript compiler unavailable',
                    },
            );
        }
        const checker = project.getTypeChecker();
        const program = project.getProgram();
        return targets.map((target): TsReturnReceiptOutcome => {
            const sourceFile = project!.getSourceFile(files!.absolute(target.file));
            if (!sourceFile) {
                return {
                    status: 'not-checked',
                    reason: 'call-not-found',
                    detail: `source file ${target.file} unavailable in TypeScript project`,
                };
            }
            const matched = findMatchedCallNode(sourceFile, target);
            if ('error' in matched) return matched.error;
            const callNode = matched.node;

            const inspectResolvedType = (
                t: ReturnType<typeof checker.getTypeAtLocation>,
                node: QueryAstNode,
            ):
                | { readonly type: ReturnType<typeof checker.getTypeAtLocation>; readonly text: string }
                | TsReturnReceiptOutcome => {
                if (t.isAny()) {
                    return {
                        status: 'not-checked',
                        reason: 'unresolved-type',
                        detail: 'TypeScript resolved call return type to any',
                    };
                }
                const text = t.getText(node);
                if (t.isVoid() || t.isNever()) {
                    return {
                        status: 'void-return',
                        detail: `anchored call returns ${text}, not a data value`,
                        returnType: text,
                    };
                }
                return { type: t, text };
            };

            const rawTypeCheck = inspectResolvedType(checker.getTypeAtLocation(callNode), callNode);
            if ('status' in rawTypeCheck) return rawTypeCheck;
            let retType = rawTypeCheck.type;
            let returnTypeText = rawTypeCheck.text;

            // Walk transparent wrappers (parens, !, satisfies, casts) using the raw call type before awaits so
            // assertions inside or outside await cannot disguise Promise<void> or Promise<any>.
            let awaitCursor = callNode;
            let sawCastBeforeAwait = false;
            while (true) {
                while (true) {
                    const parent = awaitCursor.getParent();
                    const parentKind = parent?.getKindName() ?? '';
                    if (!TRANSPARENT_VALUE_WRAPPERS.has(parentKind)) break;
                    if (parentKind === 'NonNullExpression') {
                        retType = retType.getNonNullableType();
                    } else if (parentKind === 'AsExpression' || parentKind === 'TypeAssertionExpression') {
                        sawCastBeforeAwait = true;
                    }
                    awaitCursor = parent!;
                }
                const awaitParent = awaitCursor.getParent();
                if (!awaitParent || awaitParent.getKindName() !== 'AwaitExpression') break;
                const directAwaited = retType.getAwaitedType();
                if (!directAwaited && sawCastBeforeAwait) {
                    return {
                        status: 'not-checked',
                        reason: 'unresolved-type',
                        detail: 'TypeScript could not resolve awaited return type across cast',
                    };
                }
                const awaitedCheck = inspectResolvedType(
                    directAwaited ?? checker.getTypeAtLocation(awaitParent),
                    awaitParent,
                );
                if ('status' in awaitedCheck) return awaitedCheck;
                retType = awaitedCheck.type;
                returnTypeText = awaitedCheck.text;
                awaitCursor = awaitParent;
            }

            if (!isCallResultReceived(callNode)) {
                return {
                    status: 'not-received',
                    detail: 'anchored call return value is not received at call site',
                    returnType: returnTypeText,
                };
            }
            const declaringFiles = new Set<QuerySourceFile>([sourceFile]);
            const sigDeclFile = checker
                .getResolvedSignature(callNode as Parameters<typeof checker.getResolvedSignature>[0])
                ?.getDeclaration()
                ?.getSourceFile();
            if (sigDeclFile) declaringFiles.add(sigDeclFile);
            const retSymFile = retType.getSymbol()?.getDeclarations()?.[0]?.getSourceFile();
            if (retSymFile) declaringFiles.add(retSymFile);
            const unresolvedModules: string[] = [];
            for (const df of declaringFiles) {
                for (const mod of unresolvedImportModules(program, unresolvedByFile, df)) {
                    if (!unresolvedModules.includes(mod)) unresolvedModules.push(mod);
                }
            }
            if (unresolvedModules.length > 0) {
                return {
                    status: 'not-checked',
                    reason: 'unresolved-import',
                    detail: `unresolved import in declaring file: ${unresolvedModules.join(', ')}`,
                };
            }
            return {
                status: 'received',
                returnType: returnTypeText,
            };
        });
    };
}
