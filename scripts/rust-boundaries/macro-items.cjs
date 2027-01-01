'use strict';

const { cleanName, pathParts } = require('./use-tree.cjs');

function macroTokenSource(body) {
    return body
        .replace(/\/\*[\s\S]*?\*\//g, (text) => text.replace(/[^\n]/g, ' '))
        .replace(/\/\/[^\n]*/g, (text) => text.replace(/[^\n]/g, ' '))
        .replace(/(?:br|r)(#{0,})"[\s\S]*?"\1/g, (text) => text.replace(/[^\n]/g, ' '))
        .replace(/(?:b|c)?"(?:\\.|[^"\\])*"/g, (text) => text.replace(/[^\n]/g, ' '))
        .replace(/(?:b)?'(?:\\.|[^'\\])'/g, (text) => text.replace(/[^\n]/g, ' '));
}

function macroTokensHaveStructuralItems(body) {
    return /\b(?:use|mod)\b/.test(macroTokenSource(body));
}

function nestedMacroBodies(body, name) {
    const escaped = name.replace(/[.*+?^(){}|[\]\\$]/g, '\\$&');
    const safe = macroTokenSource(body);
    const pattern = new RegExp('\\bmacro_rules!\\s*(?:r#)?' + escaped + '\\s*\\{', 'g');
    const bodies = [];
    let declaration;
    while ((declaration = pattern.exec(safe))) {
        const open = safe.indexOf('{', declaration.index);
        let depth = 0;
        for (let index = open; index < safe.length; index++) {
            if (safe[index] === '{') depth++;
            else if (safe[index] === '}' && --depth === 0) {
                bodies.push(body.slice(open + 1, index));
                pattern.lastIndex = index + 1;
                break;
            }
        }
    }
    return bodies;
}

function macroBodyFor(mod, declaration) {
    if (declaration.macroOrigin && declaration.macroOrigin !== mod) {
        const body = macroBodyFor(declaration.macroOrigin, { ...declaration, macroBody: undefined });
        if (typeof body === 'string') return body;
    }
    if (typeof declaration.macroBody === 'string') return declaration.macroBody;
    const name = cleanName(declaration.name);
    const records = mod.macroDefinitionMap?.get(name) ?? [];
    const exact = records.filter(
        (record) =>
            (declaration.macroSourceId !== undefined && record.identity === declaration.macroSourceId) ||
            (declaration.macroIdentity !== undefined && record.identity === declaration.macroIdentity) ||
            (declaration.macroIdentity !== undefined && record.sourceIdentity === declaration.macroIdentity) ||
            (declaration.start !== undefined &&
                declaration.end !== undefined &&
                record.start === declaration.start &&
                record.end === declaration.end),
    );
    if (exact.length === 1) return exact[0].body;
    if (exact.length > 1) return undefined;
    if (declaration.macroAliasOf && records.some((record) => cleanName(record.name) === name)) return undefined;
    const named = records.filter((record) => cleanName(record.name) === name);
    if (named.length === 1) return named[0].body;
    if (named.length > 1) return undefined;
    const direct = declaration.macroAliasOf ? undefined : mod.macroBodies?.get(name);
    if (typeof direct === 'string') return direct;
    const templateBodies = [
        ...(mod.template?.body ? [mod.template.body] : []),
        ...(mod.invokedMacros ?? []).map((entry) => entry.body),
    ];
    const nestedBodies = [];
    for (const body of templateBodies) {
        for (const candidate of [name, cleanName(declaration.macroAliasOf)].filter(Boolean)) {
            nestedBodies.push(...nestedMacroBodies(body, candidate));
        }
    }
    return nestedBodies.length === 1 ? nestedBodies[0] : undefined;
}

function delegatedMacroName(call, body) {
    const safe = macroTokenSource(body);
    const invocation = /\$(\w+)\s*!/.exec(safe);
    if (!invocation) return undefined;
    const arrow = safe.lastIndexOf('=>', invocation.index);
    if (arrow < 0) return undefined;
    const before = safe.slice(0, arrow);
    const open = Math.max(before.lastIndexOf('('), before.lastIndexOf('{'), before.lastIndexOf('['));
    if (open < 0) return undefined;
    const matcher = before.slice(open + 1);
    const delegateAt = matcher.indexOf('$' + invocation[1]);
    if (delegateAt < 0 || matcher.slice(0, delegateAt).includes('$(')) return undefined;
    const prefix = matcher.slice(0, delegateAt).replace(/\$(\w+)\s*:\s*\w+/g, ' $1 ');
    const argumentIndex = (prefix.match(/(?:r#)?[A-Za-z_]\w*/g) ?? []).length;
    const callArguments = call
        .slice(call.indexOf('!') + 1)
        .trim()
        .replace(/;\s*$/, '');
    const unwrapped = /^(?:\(|\{|\[)/.test(callArguments) ? callArguments.slice(1, -1) : callArguments;
    const names = unwrapped.match(/(?:r#)?[A-Za-z_]\w*/g) ?? [];
    return cleanName(names[argumentIndex]);
}

function rootedPathReferences(code, file, firstLine) {
    const safe = code
        .replace(/\/\*[\s\S]*?\*\//g, (text) => text.replace(/[^\n]/g, ' '))
        .replace(/\/\/[^\n]*/g, (text) => text.replace(/[^\n]/g, ' '))
        .replace(/r(#+)"[\s\S]*?"\1/g, (text) => text.replace(/[^\n]/g, ' '))
        .replace(/"(?:\\.|[^"\\])*"/g, (text) => text.replace(/[^\n]/g, ' '));
    const refs = [];
    for (const match of safe.matchAll(/(?<!\$)\b(?:crate|self|super)(?:\s*::\s*(?:r#)?\w+)+/g)) {
        const parts = pathParts(match[0]);
        if (!parts.length) continue;
        refs.push({
            parts,
            file,
            line: firstLine + safe.slice(0, match.index).split('\n').length - 1,
            text: match[0],
            kind: 'macro',
        });
    }
    return refs;
}

function macroModuleMembers(body) {
    const members = new Map();
    const safe = macroTokenSource(body);
    for (const match of safe.matchAll(
        /\$(?:module|name)\s*::\s*((?:r#)?[A-Za-z_]\w*(?:\s*::\s*(?:r#)?[A-Za-z_]\w*)*)/g,
    )) {
        const parts = pathParts(match[1]);
        if (parts.length) members.set(parts.join('::'), parts);
    }
    return [...members.values()];
}

function extractMacroTemplateItems(body) {
    const safe = macroTokenSource(body);
    const items = [];
    const macroExports = new Set();
    const seen = new Set();
    const armPattern = /=>\s*\{/g;
    let armMatch;
    while ((armMatch = armPattern.exec(safe))) {
        let i = armMatch.index + armMatch[0].length;
        let braceDepth = 1;
        let buffer = '';
        let prevChar = '';
        const flush = () => {
            const stmt = buffer.trim();
            buffer = '';
            if (!stmt) return;
            const exportMatch = /\bmacro_export\b[\s\S]*?\bmacro_rules!\s*(?:r#)?([A-Za-z_]\w*)/.exec(stmt);
            if (exportMatch) macroExports.add(exportMatch[1]);
            const decl =
                /(?:^|\s)(pub(?:\s*\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+)?(mod|struct|enum|union|type|fn|const|static|trait)\s+(?:r#)?([A-Za-z_]\w*)\b/.exec(
                    stmt,
                );
            if (decl) {
                const rawVis = decl[1]?.trim().replace(/\s+/g, '') ?? 'private';
                const kindMap = {
                    mod: 'mod_item',
                    struct: 'struct_item',
                    enum: 'enum_item',
                    union: 'union_item',
                    type: 'type_item',
                    fn: 'function_item',
                    const: 'const_item',
                    static: 'static_item',
                    trait: 'trait_item',
                };
                const key = kindMap[decl[2]] + ':' + decl[3];
                if (!seen.has(key)) {
                    seen.add(key);
                    items.push({
                        kind: kindMap[decl[2]],
                        name: decl[3],
                        visibility: rawVis || 'private',
                        attributes: [],
                        macroGenerated: true,
                    });
                }
            }
            const macroRule = /\bmacro_rules!\s*(?:r#)?([A-Za-z_]\w*)/.exec(stmt);
            if (macroRule) {
                const key = 'macro_definition:' + macroRule[1];
                if (!seen.has(key)) {
                    seen.add(key);
                    const isExport = macroExports.has(macroRule[1]);
                    items.push({
                        kind: 'macro_definition',
                        name: macroRule[1],
                        visibility: isExport ? 'pub' : 'private',
                        attributes: isExport ? ['#[macro_export]'] : [],
                        macroGenerated: true,
                        macroExport: isExport,
                    });
                }
            }
            const pubUseMacro =
                /(?:^|\s)(pub(?:\s*\([^)]*\))?)\s+use\s+(?:(?:r#)?[A-Za-z_]\w*\s*::\s*)*(?:r#)?([A-Za-z_]\w*)(?:\s+as\s+(?:r#)?([A-Za-z_]\w*))?\s*$/.exec(
                    stmt,
                );
            if (pubUseMacro) {
                const vis = pubUseMacro[1].trim().replace(/\s+/g, '');
                const target = items.find((item) => item.kind === 'macro_definition' && item.name === pubUseMacro[2]);
                const alias = cleanName(pubUseMacro[3]);
                if (target && (!alias || alias === target.name) && target.visibility === 'private')
                    target.visibility = vis;
                if (target && (!alias || alias === target.name) && vis === 'pub') target.macroExport = true;
                if (target && alias && alias !== target.name && !seen.has('macro_definition:' + alias)) {
                    seen.add('macro_definition:' + alias);
                    items.push({
                        ...target,
                        name: alias,
                        visibility: vis,
                        macroExport: vis === 'pub',
                        macroAliasOf: target.name,
                    });
                }
            }
        };
        while (i < safe.length && braceDepth > 0) {
            const ch = safe[i];
            if (ch === '{') {
                if (braceDepth === 1) flush();
                braceDepth++;
            } else if (ch === '}') {
                braceDepth--;
                if (braceDepth === 1) buffer = '';
                if (braceDepth === 0) {
                    flush();
                    break;
                }
            } else if (braceDepth === 1) {
                if (ch === ';') flush();
                else if (
                    (ch === '(' && prevChar === '$') ||
                    (ch === ')' && (safe[i + 1] === '+' || safe[i + 1] === '*' || safe[i + 1] === '?'))
                ) {
                    flush();
                    if (ch === ')') i++;
                } else {
                    buffer += ch;
                }
            }
            prevChar = ch;
            i++;
        }
    }
    return items;
}

module.exports = {
    delegatedMacroName,
    extractMacroTemplateItems,
    macroBodyFor,
    macroModuleMembers,
    macroTokenSource,
    macroTokensHaveStructuralItems,
    rootedPathReferences,
};
