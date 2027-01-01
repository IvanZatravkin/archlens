// @feature checked-change-reports

import type { CompilerNode, QuerySession, Source } from '../core/engine-contract';
import { storedReviewSnapshot } from '../core/engine-snapshot';
import type { FlowSide, ReviewViewsData } from '../review/model';
import { withReportCompiler, type ReportQuery } from './ts-scope';
import { typeUncertainty } from './ts-type-walk';

export {
    createTsReturnReceiptChecker,
    scopedReturnChecker,
    type TsReturnReceiptChecker,
    type TsReturnReceiptOutcome,
    type TsReturnReceiptTarget,
} from './ts-receipt';

// @topic ts-compiler-adapter
export interface TsTypeTarget {
    readonly file: string;
    readonly line: number;
    readonly endLine: number;
    readonly name: string;
}

// @topic ts-compiler-adapter
export interface TsAssignabilityCheck {
    readonly key: string;
    readonly source: TsTypeTarget;
    readonly target: TsTypeTarget;
}

// @topic ts-compiler-adapter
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

function findDeclaration(session: QuerySession, source: Source, target: TsTypeTarget): CompilerNode | undefined {
    const a = session.ast;
    const inRange = (node: CompilerNode) => {
        const { line } = session.positionOf(node);
        return line >= target.line && line <= target.endLine;
    };
    const statements = source.statements;
    const candidates = [
        ...statements.filter(a.isInterfaceDeclaration),
        ...statements.filter(a.isTypeAliasDeclaration),
        ...statements.filter(a.isClassDeclaration),
        ...statements.filter(a.isEnumDeclaration),
        ...statements
            .filter(a.isFunctionDeclaration)
            .filter(
                (fn) =>
                    fn.body ||
                    source.isDeclarationFile ||
                    fn.getModifiers()?.some((m) => m.kind === a.SyntaxKind.DeclareKeyword),
            ),
        ...statements.filter(a.isVariableStatement).flatMap((statement) => statement.declarationList.declarations),
    ];
    const local = candidates.find((decl) => {
        const name = decl.name;
        return name && (a.isIdentifier(name) ? name.text : name.getText()) === target.name && inRange(decl);
    });
    if (local) return local;

    // Match the public name before following aliases, including renamed and default re-exports.
    const module = session.moduleSymbols([source])[0];
    const exported = module && session.exportsOfModules([module])[0]!.find((symbol) => symbol.name === target.name);
    if (!exported) return undefined;
    const resolved = session.aliases([exported])[0];
    if (!resolved) return undefined;
    const groups = session.symbolDeclarations([resolved, exported]);
    if (groups.some((group) => group.includes(undefined))) return undefined;
    const nodes = groups[0]!.map((node) => (node && a.isExportAssignment(node) ? node.expression : node));
    return nodes.find((node) => node && node.getSourceFile() === source && inRange(node)) ?? nodes[0];
}

// @topic ts-compiler-adapter
export function checkScopedPairs(
    query: ReportQuery,
    checks: readonly TsAssignabilityCheck[],
): TsAssignabilityOutcome[] {
    if (!checks.length) return [];
    const context = query();
    if ('status' in context) return checks.map(({ key }) => ({ key, ...context }));
    const { session } = context;
    const resolve = (target: TsTypeTarget) => {
        const file = session.sourceFor(target.file);
        const decl = file && findDeclaration(session, file, target);
        return file && decl ? { file, decl } : undefined;
    };
    const pairs = checks.map(({ source, target }) => [resolve(source), resolve(target)] as const);
    const locations = pairs.flatMap((pair) => pair.flatMap((item) => (item ? [item.decl] : [])));
    session.typeGroups(session.types(locations));
    return checks.map(({ key, source, target }, i): TsAssignabilityOutcome => {
        const [from, to] = pairs[i]!;
        if (!from || !to) {
            const missing = !from ? source : target;
            return {
                key,
                status: 'not-checked',
                reason: 'declaration-not-found',
                detail: `declaration "${missing.name}" not found in ${missing.file}:${missing.line}-${missing.endLine}`,
            };
        }
        const types = session.types([from.decl, to.decl]);
        const groups = session.typeGroups(types);
        const invalid = [source, target].filter((_, j) => groups[j]!.isAny || groups[j]!.isError);
        if (invalid.length) {
            const which = invalid.map(({ name }) => `"${name}"`).join(' and ');
            return {
                key,
                status: 'not-checked',
                reason: 'unresolved-type',
                detail: `TypeScript resolved ${which} to any`,
            };
        }
        const left = types[0]!;
        const right = types[1]!;
        const unresolved = typeUncertainty(session, [
            { ...from, type: left },
            { ...to, type: right },
        ]);
        if (unresolved) return { key, ...unresolved };

        const identical = left === right;
        return {
            key,
            status: identical || session.assignable([[left, right]])[0] ? 'assignable' : 'not-assignable',
            sourceType: groups[0]!.aliasSymbol?.name ?? session.formatTypeAt([[left, from.decl]])[0]!,
            targetType: groups[1]!.aliasSymbol?.name ?? session.formatTypeAt([[right, to.decl]])[0]!,
            identical,
        };
    });
}

// @topic ts-compiler-adapter
/** Check TypeScript assignability between anchored declarations inside one captured snapshot. */
export function checkTsAssignability(
    data: ReviewViewsData,
    side: FlowSide,
    checks: readonly TsAssignabilityCheck[],
    options?: { readonly tsconfig?: string },
): TsAssignabilityOutcome[] {
    if (!checks.length) return [];
    return withReportCompiler(storedReviewSnapshot(data, side, { label: side }), side, options, ({ query }) =>
        checkScopedPairs(query, checks),
    );
}
