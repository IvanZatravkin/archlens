// @feature checked-change-reports
import type { PortModel, ReportTypeModel } from './model';

/** The name a type is declared under, read from its definition; its label when the definition declares none. */
function declaredName(type: ReportTypeModel): string {
    return /\b(?:interface|type|struct|enum|class)\s+([A-Za-z_$][\w$]*)/.exec(type.definition)?.[1] ?? type.label;
}

/** The parameter list and what follows it, of a function signature in TypeScript or Rust syntax. */
function splitSignature(signature: string): { input: string; output: string } | undefined {
    let depth = 0;
    let open = -1;
    for (let i = Math.max(0, signature.search(/\bfn\s/)); i < signature.length; i++) {
        const c = signature[i]!;
        if ('<([{'.includes(c)) {
            if (c === '(' && depth === 0) open = i;
            depth++;
        } else if ('>)]}'.includes(c) && !(c === '>' && '=-'.includes(signature[i - 1] ?? ''))) {
            depth--;
            if (c === ')' && depth === 0 && open >= 0) {
                return { input: signature.slice(open + 1, i), output: signature.slice(i + 1) };
            }
        }
    }
    return undefined;
}

// @topic report-claim-checking
/** True when one of the signatures names the type among its parameters (input) or in its return (output). */
export function signaturesName(
    signatures: readonly string[],
    direction: PortModel['direction'],
    type: ReportTypeModel,
): boolean {
    const name = declaredName(type).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const named = new RegExp(`(?<![\\w$])${name}(?![\\w$])`);
    return signatures.some((signature) => named.test(splitSignature(signature)?.[direction] ?? ''));
}

// @topic report-claim-checking
export function unshownPortDetail(direction: PortModel['direction']): string {
    return `type exists; whether this box ${direction === 'output' ? 'produces' : 'takes'} it was not checked`;
}
