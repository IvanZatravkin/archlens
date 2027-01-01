'use strict';

const declarationTypes = new Set([
    'const_item',
    'enum_item',
    'extern_crate_declaration',
    'function_item',
    'impl_item',
    'macro_definition',
    'mod_item',
    'static_item',
    'struct_item',
    'trait_item',
    'type_item',
    'union_item',
    'use_declaration',
]);
const commentTypes = new Set(['line_comment', 'block_comment']);
const forwardingValueTypes = new Set([
    'boolean_literal',
    'byte_literal',
    'byte_string_literal',
    'char_literal',
    'float_literal',
    'identifier',
    'integer_literal',
    'raw_string_literal',
    'scoped_identifier',
    'self',
    'string_literal',
]);

function itemName(node) {
    const name = node.childForFieldName('name');
    if (name) return name.text.replace(/^r#/, '');
    return undefined;
}

function visibility(node) {
    return (
        node.childForFieldName('visibility')?.text ??
        node.namedChildren.find((child) => child.type === 'visibility_modifier')?.text ??
        'private'
    );
}

function attributes(node, trivia) {
    const result = [];
    for (let attr = node.previousNamedSibling; attr && trivia.has(attr.type); attr = attr.previousNamedSibling) {
        if (attr.type === 'attribute_item') result.unshift(attr.text);
    }
    return result;
}

function syntaxChildren(node) {
    return (node?.namedChildren ?? []).filter((child) => !commentTypes.has(child.type));
}

function onlySyntaxChild(node) {
    const children = syntaxChildren(node);
    return children.length === 1 ? children[0] : undefined;
}

function unwrapParentheses(node) {
    while (node?.type === 'parenthesized_expression') {
        node = onlySyntaxChild(node);
        if (!node) return undefined;
    }
    return node;
}

function simpleForwardValue(node) {
    node = unwrapParentheses(node);
    if (!node) return false;
    if (forwardingValueTypes.has(node.type)) return true;
    if (node.type === 'reference_expression') return simpleForwardValue(onlySyntaxChild(node));
    if (node.type === 'field_expression') return simpleForwardValue(node.childForFieldName('value'));
    return false;
}

function oneCallForward(body) {
    let expression = onlySyntaxChild(body);
    if (expression?.type === 'expression_statement') expression = onlySyntaxChild(expression);
    if (expression?.type === 'return_expression') expression = onlySyntaxChild(expression);
    const call = unwrapParentheses(expression);
    if (call?.type !== 'call_expression') return undefined;
    const children = syntaxChildren(call);
    const argumentsNode = call.childForFieldName('arguments') ?? children.find((child) => child.type === 'arguments');
    const target = call.childForFieldName('function') ?? children.find((child) => child !== argumentsNode);
    if (!target || !argumentsNode) return undefined;
    const delegated =
        target.type === 'field_expression'
            ? simpleForwardValue(target.childForFieldName('value'))
            : ['identifier', 'scoped_identifier'].includes(target.type);
    if (!delegated || !syntaxChildren(argumentsNode).every((argument) => simpleForwardValue(argument)))
        return undefined;
    return { target: target.text, path: target.type !== 'field_expression' };
}

function declaration(node, spans, source, lineCount, trivia) {
    const body = node.childForFieldName('body');
    const typeNode = node.childForFieldName('type');
    const fields = node.descendantsOfType('field_declaration').map((field) => ({
        name: itemName(field),
        visibility: visibility(field),
        type: field.childForFieldName('type')?.text,
        start: field.startIndex,
        end: field.endIndex,
        line: source.slice(0, field.startIndex).split('\n').length,
    }));
    const methods =
        node.type === 'impl_item' || node.type === 'trait_item'
            ? (body?.namedChildren ?? [])
                  .filter((child) => child.type === 'function_item')
                  .map((child) => declaration(child, spans, source, lineCount, trivia))
            : [];
    const functionBody = node.type === 'function_item' ? body : undefined;
    const nestedFunctions = functionBody
        ? functionBody
              .descendantsOfType('function_item')
              .filter((child) => {
                  for (
                      let parent = child.parent;
                      parent &&
                      (parent.startIndex !== functionBody.startIndex || parent.endIndex !== functionBody.endIndex);
                      parent = parent.parent
                  ) {
                      if (['function_item', 'impl_item', 'trait_item'].includes(parent.type)) return false;
                  }
                  return true;
              })
              .map((child) => declaration(child, spans, source, lineCount, trivia))
        : [];
    const parameters = node.childForFieldName('parameters')?.namedChildren ?? [];
    return {
        kind: node.type,
        text: node.text,
        name: itemName(node),
        visibility: visibility(node),
        attributes: attributes(node, trivia),
        type: typeNode?.text,
        trait: node.childForFieldName('trait')?.text,
        returnType: node.childForFieldName('return_type')?.text,
        parameterTypes: parameters.map((parameter) => parameter.childForFieldName('type')?.text ?? parameter.text),
        fields,
        methods,
        nestedFunctions,
        forwardingCall: functionBody ? oneCallForward(functionBody) : undefined,
        tupleStruct:
            node.type === 'struct_item' &&
            node.namedChildren.some((child) => child.type === 'ordered_field_declaration_list'),
        bodyLines: functionBody ? lineCount(source.slice(functionBody.startIndex, functionBody.endIndex)) : undefined,
        start: node.startIndex,
        end: node.endIndex,
        line: source.slice(0, node.startIndex).split('\n').length,
        testOnly: spans.some((span) => span.start <= node.startIndex && span.end >= node.endIndex),
    };
}

function collectNestedConstImpls(node, spans, source, out, lineCount, trivia) {
    if (node.type === 'mod_item') return;
    if (node.type === 'impl_item') {
        out.push(declaration(node, spans, source, lineCount, trivia));
        return;
    }
    for (const child of node.namedChildren ?? []) collectNestedConstImpls(child, spans, source, out, lineCount, trivia);
}

module.exports = { collectNestedConstImpls, declaration, declarationTypes, itemName, visibility };
