// @feature decision-and-execution-analysis

import {
    localDeclarationOf,
    procForDeclaration,
    type CompilerNode,
    type ExecutionCompiler,
    type ExecutionEvaluatorRuntime,
} from './evaluate-call';
import { emptyValues, mergeValues, type Invocation } from './value-state';

type GuardTarget<F> = F extends ((node: any) => node is infer T) ? T : CompilerNode;
type JsxOpeningLike =
    | GuardTarget<ExecutionCompiler['isJsxOpeningElement']>
    | GuardTarget<ExecutionCompiler['isJsxSelfClosingElement']>;

type EvaluateExpression = (expression: CompilerNode | undefined, invocation: Invocation, depth?: number) => Set<string>;

function isJsxChildExpression(compiler: ExecutionEvaluatorRuntime['compiler'], node: CompilerNode): boolean {
    return (
        compiler.isExpression(node) ||
        compiler.isJsxExpression(node) ||
        compiler.isJsxElement(node) ||
        compiler.isJsxSelfClosingElement(node) ||
        compiler.isJsxFragment(node)
    );
}

function componentTarget(
    opening: JsxOpeningLike,
    tagName: CompilerNode,
    deps: ExecutionEvaluatorRuntime,
): string | undefined {
    const site = deps.symbolSite?.(opening, 'jsx');
    if (site && !site.target && site.reason) return undefined;
    return procForDeclaration(localDeclarationOf(deps.session, tagName), deps);
}

function evaluateOpening(
    opening: JsxOpeningLike,
    tagName: CompilerNode,
    invocation: Invocation,
    deps: ExecutionEvaluatorRuntime,
    evaluate: EvaluateExpression,
    depth: number,
): Set<string>[] {
    const { compiler, values } = deps;
    const intrinsic = compiler.isIdentifier(tagName) && /^[a-z]/.test(tagName.text);
    const results: Set<string>[] = [];

    for (const property of opening.attributes.properties) {
        if (compiler.isJsxSpreadAttribute(property)) {
            results.push(evaluate(property.expression, invocation, depth + 1));
            continue;
        }
        if (!compiler.isJsxAttribute(property)) continue;

        const attributeName = compiler.isIdentifier(property.name) ? property.name.text : property.name.getText();
        const attributeValues = property.initializer
            ? evaluate(property.initializer, invocation, depth + 1)
            : emptyValues();
        results.push(attributeValues);

        if (!intrinsic || !deps.reactPresetEnabled || !/^on[A-Z]\w*$/.test(attributeName)) continue;
        const trigger = `preset react: React DOM prop ${attributeName}`;
        for (const id of attributeValues) {
            const procedure = values.values.get(id)?.procedure;
            if (!procedure) continue;
            deps.invoke(procedure, [], invocation, property, 'callback', emptyValues(), trigger, true);
            deps.event(invocation, property, 'schedule', {
                callbackId: procedure,
                trigger: `Configured callback contract: ${trigger}`,
            });
        }
    }

    if (!intrinsic) {
        const target = componentTarget(opening, tagName, deps);
        if (target) deps.invoke(target, [], invocation, opening, 'call', emptyValues());
    }

    return results;
}

// @topic points-to-execution
export function evaluateJsx(
    node: CompilerNode,
    invocation: Invocation,
    deps: ExecutionEvaluatorRuntime,
    evaluate: EvaluateExpression,
    depth: number,
): Set<string> {
    const { compiler } = deps;
    const results: Set<string>[] = [];

    if (compiler.isJsxElement(node)) {
        results.push(
            ...evaluateOpening(node.openingElement, node.openingElement.tagName, invocation, deps, evaluate, depth),
        );
        for (const child of node.children)
            if (isJsxChildExpression(compiler, child)) results.push(evaluate(child, invocation, depth + 1));
    } else if (compiler.isJsxSelfClosingElement(node) || compiler.isJsxOpeningElement(node)) {
        results.push(...evaluateOpening(node, node.tagName, invocation, deps, evaluate, depth));
    } else if (compiler.isJsxFragment(node)) {
        for (const child of node.children)
            if (isJsxChildExpression(compiler, child)) results.push(evaluate(child, invocation, depth + 1));
    }

    return mergeValues(...results);
}
