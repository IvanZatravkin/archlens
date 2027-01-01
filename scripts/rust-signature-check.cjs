/**
 * Whether two programs printed the same TypeScript signature, read by TypeScript's own scanner: token kinds and texts
 * equal in order, string and template literals equal by value, and nothing missing except, on the second side only, a
 * comma directly before a closing bracket, one for each bracket. The comma must follow an element: after an opening
 * bracket or another comma it marks a skipped one.
 *
 * `compareSignatures(today, rust)` answers one of
 *   { equal: true }          the texts are the same
 *   { kind }                 they differ in one of the accepted ways, named by `KINDS`
 *   { difference }           the first token or spacing that does not fit
 */
'use strict';

const { createScanner } = require('typescript/ast/scanner');
const { SyntaxKind: K } = require('typescript/ast');

const KINDS = {
    lines: 'line breaks and indentation',
    comma: 'line breaks and a comma before a closing bracket',
    tuple: 'spaces inside tuple brackets',
    escapes: 'escapes in string literal types',
    padded: 'optional properties of destructured parameters',
};

const LITERALS = new Set([
    K.StringLiteral,
    K.NoSubstitutionTemplateLiteral,
    K.TemplateHead,
    K.TemplateMiddle,
    K.TemplateTail,
]);
const CLOSERS = new Set([K.CloseParenToken, K.CloseBracketToken, K.CloseBraceToken, K.GreaterThanToken]);
/** What a comma that stands for a skipped element comes after. */
const NO_ELEMENT = new Set([K.OpenParenToken, K.OpenBracketToken, K.OpenBraceToken, K.LessThanToken, K.CommaToken]);

/** The tokens of `text`, comments among them, each with whether white space came before it. */
function tokensOf(text) {
    const scanner = createScanner(false, 0, text);
    const tokens = [];
    // Which open braces belong to a template: the scanner reads what follows them only when asked to.
    const braces = [];
    let spaced = false;
    for (let kind = scanner.scan(); kind !== K.EndOfFile; kind = scanner.scan()) {
        if (kind === K.WhitespaceTrivia || kind === K.NewLineTrivia) {
            spaced = true;
            continue;
        }
        if (kind === K.CloseBraceToken && braces.pop() === 'template') {
            kind = scanner.reScanTemplateToken(false);
            if (kind === K.TemplateMiddle) braces.push('template');
        } else if (kind === K.OpenBraceToken) braces.push('brace');
        else if (kind === K.TemplateHead) braces.push('template');
        const source = scanner.getTokenText();
        tokens.push({ kind, source, value: LITERALS.has(kind) ? scanner.getTokenValue() : source, spaced });
        spaced = false;
    }
    return tokens;
}

const same = (a, b) => b !== undefined && a.kind === b.kind && a.value === b.value;
const said = (token) => (token ? JSON.stringify(token.source) : 'the end');

function compareSignatures(today, rust) {
    if (today === rust) return { equal: true };
    const [ours, theirs] = [tokensOf(today), tokensOf(rust)];
    let [j, comma, tuple, escapes, spacing] = [0, false, false, false, undefined];
    for (let i = 0; i < ours.length; i++) {
        const [a, b] = [ours[i], theirs[j]];
        if (!same(a, b)) {
            const trailing =
                i > 0 &&
                a.kind === K.CommaToken &&
                !NO_ELEMENT.has(ours[i - 1]?.kind) &&
                CLOSERS.has(ours[i + 1]?.kind) &&
                same(ours[i + 1], b);
            if (trailing) {
                comma = true;
                continue;
            }
            return { difference: `token ${j + 1}: today ${said(a)}, Rust ${said(b)}` };
        }
        if (a.source !== b.source) escapes = true;
        if (j > 0 && a.spaced !== b.spaced) {
            if (theirs[j - 1].kind === K.OpenBracketToken || b.kind === K.CloseBracketToken) tuple = true;
            else spacing ??= `spacing before token ${j + 1} ${said(b)}, after ${said(theirs[j - 1])}`;
        }
        j++;
    }
    if (j < theirs.length) return { difference: `token ${j + 1}: today the end, Rust ${said(theirs[j])}` };
    if (spacing) return { difference: spacing };
    if (escapes) return { kind: KINDS.escapes };
    if (comma) return { kind: KINDS.comma };
    return { kind: tuple ? KINDS.tuple : KINDS.lines };
}

const CLOSING = new Map([
    [K.OpenParenToken, K.CloseParenToken],
    [K.OpenBracketToken, K.CloseBracketToken],
    [K.OpenBraceToken, K.CloseBraceToken],
    [K.LessThanToken, K.GreaterThanToken],
]);
const OPENING = new Set([...CLOSING.keys(), K.TemplateHead]);
const ENDING = new Set([...CLOSING.values(), K.TemplateTail]);

/** The `[from, to)` ranges between the brackets at `open` and `close`, split at `separators` outside nested ones. */
function members(tokens, open, close, separators) {
    const found = [];
    let [depth, from] = [0, open + 1];
    for (let i = open + 1; i <= close; i++) {
        const { kind } = tokens[i];
        if (i === close || (depth === 0 && separators.has(kind))) {
            if (i > from) found.push([from, i]);
            from = i + 1;
        } else if (OPENING.has(kind)) depth++;
        else if (ENDING.has(kind)) depth--;
    }
    return found;
}

function closing(tokens, open) {
    for (let i = open + 1, depth = 0; i < tokens.length; i++) {
        if (OPENING.has(tokens[i].kind)) depth++;
        else if (ENDING.has(tokens[i].kind) && depth-- === 0) return i;
    }
    return -1;
}

/** Each destructured parameter whose type is written out: the names it binds and where its type literal is. */
function destructured(tokens) {
    const found = [];
    for (let i = 1; i < tokens.length; i++) {
        if (tokens[i].kind !== K.OpenBraceToken) continue;
        if (tokens[i - 1].kind !== K.OpenParenToken && tokens[i - 1].kind !== K.CommaToken) continue;
        const end = closing(tokens, i);
        if (end < 0) continue;
        let colon = end + 1;
        const optional = tokens[colon]?.kind === K.QuestionToken;
        if (optional) colon++;
        if (tokens[colon]?.kind !== K.ColonToken || tokens[colon + 1]?.kind !== K.OpenBraceToken) continue;
        const names = new Set(members(tokens, i, end, new Set([K.CommaToken])).map(([from]) => tokens[from].value));
        found.push({ names, optional, open: colon + 1, close: closing(tokens, colon + 1) });
    }
    return found;
}

const SEPARATORS = new Set([K.SemicolonToken, K.CommaToken]);

/**
 * `rust` without the properties that its engine alone writes into the type of a destructured parameter that has a
 * default, so is printed `}?:`: each one optional, of type `any`, bound by that same parameter and absent from
 * `today`'s type of it. `undefined` when there is none.
 */
function withoutPadding(today, rust) {
    const ours = tokensOf(today);
    const sites = destructured(ours);
    let theirs = tokensOf(rust);
    let removed = 0;
    for (let n = 0; n < sites.length; n++) {
        const site = destructured(theirs)[n];
        if (!site) return undefined;
        const { open, close, optional } = sites[n];
        if (!optional || !site.optional) continue;
        const written = new Set(members(ours, open, close, SEPARATORS).map(([from]) => ours[from].value));
        const extra = members(theirs, site.open, site.close, SEPARATORS).filter(([from, to]) => {
            const name = theirs[from].value;
            // `name?: any` and nothing else: the engine has no other type for a name without its own default.
            const any = to - from === 4 && theirs[from + 3].kind === K.AnyKeyword;
            return any && theirs[from + 1].kind === K.QuestionToken && site.names.has(name) && !written.has(name);
        });
        if (!extra.length) continue;
        removed += extra.length;
        const gone = new Set();
        for (const [from, to] of extra)
            for (let i = from; i < to + (SEPARATORS.has(theirs[to].kind) ? 1 : 0); i++) gone.add(i);
        const closer = theirs[site.close];
        theirs = theirs.filter((_, i) => !gone.has(i));
        const at = theirs.indexOf(closer);
        if (theirs[at - 1].kind === K.OpenBraceToken) theirs[at] = { ...closer, spaced: false };
    }
    if (!removed) return undefined;
    return theirs.map((token) => (token.spaced ? ' ' : '') + token.source).join('');
}

/**
 * A type alias that TypeScript prints by name and Rust writes out: matches the name, or the structure of its
 * declaration with its members imported from one module or from none, layout and a `;` before `}` aside. The
 * same pattern as `written_out_pattern` of `scripts/rust-parity-replay.sh`, whose one such type has members
 * of type `Entity`.
 */
function writtenOutPattern(name, declaration) {
    const found = new RegExp(`^export type ${name} = (.*);$`, 's').exec(declaration);
    if (!found) return undefined;
    const module = String.raw`import\("[^"]*"\)\.`;
    const tokens = found[1].match(/"[^"]*"|\w+|\S/g);
    let [pattern, previous, imported] = ['', '', false];
    tokens.forEach((token, i) => {
        if (token === ';' && tokens[i + 1] === '}') return;
        if (pattern) pattern += /^\w/.test(token) && /\w$/.test(previous) ? String.raw`\s+` : String.raw`\s*`;
        if (token === 'Entity') {
            pattern += `${imported ? String.raw`\k<member>` : `(?<member>(?:${module})?)`}Entity`;
            imported = true;
        } else pattern += (token === '}' ? String.raw`;?\s*` : '') + token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        previous = token;
    });
    return { name, pattern: new RegExp(`(?<structure>${pattern})|(?<named>(?:${module})?)\\b${name}\\b`, 'g') };
}

/** `text` with each written-out copy replaced by the name, and for each place whether it was written out. */
function nameAgain(text, { name, pattern }, unqualified = new Set()) {
    const places = [];
    const again = text.replace(pattern, (...match) => {
        const groups = match.at(-1);
        const written = groups.structure !== undefined;
        const module = (written ? groups.member : groups.named) ?? '';
        places.push({ written, module });
        return (unqualified.has(places.length - 1) ? '' : module) + name;
    });
    return { again, places };
}

/**
 * Both texts with the name put back, when Rust writes the structure out in every place TypeScript does and in
 * more; `undefined` otherwise.
 */
function namedAgain(today, rust, writtenOut) {
    const theirs = nameAgain(rust, writtenOut);
    // A copy written as the declaration has it names no module, so today's name there is compared without one.
    const bare = new Set(theirs.places.flatMap((p, i) => (p.written && !p.module ? [i] : [])));
    const ours = nameAgain(today, writtenOut, bare);
    const [a, b] = [ours, theirs].map((side) => side.places.map((p) => p.written));
    if (a.length !== b.length || a.join() === b.join() || a.some((written, i) => written && !b[i])) return undefined;
    return [ours.again, theirs.again];
}

/**
 * `compareSignatures`, and past it the two differences of the engine that stay until its upgrade: a named type
 * written out, only for the type of `writtenOut`, and optional properties added to destructured parameters.
 */
function compareEngineSignatures(today, rust, writtenOut) {
    const verdict = compareSignatures(today, rust);
    if (verdict.equal || verdict.kind) return verdict;
    const named = writtenOut && namedAgain(today, rust, writtenOut);
    const [ours, theirs] = named ?? [today, rust];
    const accepted = (v) => v.equal || v.kind;
    if (named && accepted(compareSignatures(ours, theirs))) return { kind: `${writtenOut.name} written out` };
    const bare = withoutPadding(ours, theirs);
    if (bare !== undefined && accepted(compareSignatures(ours, bare)))
        return { kind: named ? `${KINDS.padded}, ${writtenOut.name} written out` : KINDS.padded };
    return verdict;
}

module.exports = { compareSignatures, compareEngineSignatures, writtenOutPattern, KINDS };
