// @feature checked-change-reports

/**
 * Selects the lines an anchor's `within` header and `match` substring denote, in Rust, WGSL and TS/JS text.
 * A small scanner, not a parser: it blanks comments and string or char literals so that a brace or a header
 * inside one cannot move a block boundary. Users supply plain substrings only, never regular expressions.
 */

export type ScanLanguage = 'rust' | 'wgsl' | 'ecmascript';

const ECMASCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
/** A Rust char literal: `'x'`, `'\n'`, `'\u{1F600}'`. A lifetime such as `'a` does not match. */
const RUST_CHAR = /'(?:\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|.)|[^\\'\n])'/y;
/** A Rust raw string opener, with or without the `b` or `c` prefix: `r"`, `r#"`, `br##"`. */
const RUST_RAW_START = /[bc]?r(#*)"/y;

// @topic source-classification
export function scanLanguageOf(file: string): ScanLanguage | undefined {
    const dot = file.lastIndexOf('.');
    if (dot < 0) return undefined;
    const ext = file.slice(dot).toLowerCase();
    if (ext === '.rs') return 'rust';
    if (ext === '.wgsl') return 'wgsl';
    return ECMASCRIPT_EXTENSIONS.has(ext) ? 'ecmascript' : undefined;
}

const isIdentChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);

/** The index just past the comment or literal that opens at `i`, or `i` itself when none opens there. */
function literalEnd(text: string, i: number, lang: ScanLanguage): number {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
        const eol = text.indexOf('\n', i);
        return eol < 0 ? text.length : eol;
    }
    if (c === '/' && text[i + 1] === '*') return blockCommentEnd(text, i, lang !== 'ecmascript');
    if (lang === 'rust' && (c === 'r' || c === 'b' || c === 'c') && !isIdentChar(text[i - 1])) {
        RUST_RAW_START.lastIndex = i;
        const m = RUST_RAW_START.exec(text);
        if (m) {
            const close = `"${m[1]}`;
            const end = text.indexOf(close, i + m[0].length);
            return end < 0 ? text.length : end + close.length;
        }
    }
    if (c === '"') return quotedEnd(text, i, lang);
    if (c === "'") {
        if (lang === 'ecmascript') return quotedEnd(text, i, lang);
        if (lang === 'rust') {
            RUST_CHAR.lastIndex = i;
            const m = RUST_CHAR.exec(text);
            return m ? i + m[0].length : i;
        }
        return i;
    }
    if (c === '`' && lang === 'ecmascript') return templateEnd(text, i);
    return i;
}

/**
 * The index just past the template literal opening at `i`. A `${ ... }` expression is code: it is walked
 * with the literal scanner, so a nested template, string or comment inside it cannot end it early.
 */
function templateEnd(text: string, i: number): number {
    for (let j = i + 1; j < text.length; j++) {
        if (text[j] === '\\') j++;
        else if (text[j] === '`') return j + 1;
        else if (text[j] === '$' && text[j + 1] === '{') {
            let depth = 1;
            for (j += 2; j < text.length && depth > 0;) {
                const end = literalEnd(text, j, 'ecmascript');
                if (end > j) j = end;
                else {
                    if (text[j] === '{') depth++;
                    else if (text[j] === '}') depth--;
                    j++;
                }
            }
            j--;
        }
    }
    return text.length;
}

/** Rust and WGSL block comments nest; TS/JS block comments do not. */
function blockCommentEnd(text: string, i: number, nested: boolean): number {
    let depth = 0;
    for (let j = i; j < text.length; j++) {
        const pair = text.slice(j, j + 2);
        if (pair === '/*' && (nested || depth === 0)) {
            depth++;
            j++;
        } else if (pair === '*/') {
            depth--;
            j++;
            if (depth === 0) return j + 1;
        }
    }
    return text.length;
}

function quotedEnd(text: string, i: number, lang: ScanLanguage): number {
    const quote = text[i];
    for (let j = i + 1; j < text.length; j++) {
        const ch = text[j];
        if (ch === '\\') j++;
        else if (ch === quote) return j + 1;
        else if (ch === '\n' && lang === 'ecmascript') return j;
    }
    return text.length;
}

// @topic anchor-resolution
/** `text` with every comment and string or char literal replaced by spaces; newlines and offsets are kept. */
export function maskNonCode(text: string, lang: ScanLanguage): string {
    const out = text.split('');
    let i = 0;
    while (i < text.length) {
        const end = literalEnd(text, i, lang);
        if (end === i) {
            i++;
            continue;
        }
        for (let k = i; k < end; k++) if (text[k] !== '\n') out[k] = ' ';
        i = end;
    }
    return out.join('');
}

/** The index of the `}` closing the `{` at `open` in masked code, or -1 when the braces never balance. */
function closingBrace(code: string, open: number): number {
    let depth = 0;
    for (let j = open; j < code.length; j++) {
        if (code[j] === '{') depth++;
        else if (code[j] === '}' && --depth === 0) return j;
    }
    return -1;
}

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;
const linesOf = (text: string, indexes: number[]) => indexes.map((at) => lineOf(text, at)).join(', ');

// @topic anchor-resolution
export interface SelectSpec {
    within?: string;
    match?: string;
}
// @topic anchor-resolution
export type SelectResult = { ok: true; startLine: number; endLine: number } | { ok: false; reason: string };

interface Span {
    from: number;
    to: number;
}

/**
 * The index of the `{` opening the body of the item whose header starts at `at`, or -1 when a `;` ends the
 * item first (a declaration) or the enclosing block closes before any body opens. The scan starts at the
 * header so brackets inside it count: `(...)`, `[...]` and generic `<...>` are skipped, as are `{...}`
 * groups inside them (destructured or object-typed parameters) and a TS return-type or type-predicate
 * literal after the parameters. A `{` in the argument list of a call is its callback body when it follows
 * `=>`, `)`, `|`, `async` or `move`, unless the list is a `fn`/`function` parameter list or the argument
 * is a typed parameter (`cb: () => {...}`). `<` opens a generic only when it touches the name before it and
 * the type after it.
 */
function bodyOpen(code: string, at: number): number {
    const stack: string[] = [];
    let outerOpen = -1;
    let paramsClosed = false;
    let typed = false;
    let innerFn: { depth: number; paramsClosed: boolean } | undefined;
    for (let j = at; j < code.length; j++) {
        const ch = code[j]!;
        if (/\s/.test(ch)) continue;
        const before = code[j - 1] ?? '';
        const top = stack[stack.length - 1];
        if (
            stack.length >= 1 &&
            top === '(' &&
            !innerFn &&
            code.startsWith('function', j) &&
            !/[A-Za-z0-9_$]/.test(before) &&
            !/[A-Za-z0-9_$]/.test(code[j + 8] ?? '')
        ) {
            innerFn = { depth: stack.length, paramsClosed: false };
            j += 7;
            continue;
        }
        if (ch === '(' || ch === '[' || (ch === '<' && /[\w:>]/.test(before) && /[\w&'([{]/.test(code[j + 1] ?? ''))) {
            if (stack.length === 0) outerOpen = j;
            stack.push(ch);
            typed = false;
        } else if (ch === ')' || ch === ']') {
            const open = stack.lastIndexOf(ch === ')' ? '(' : '[');
            if (open < 0) return -1;
            stack.length = open;
            if (open === 0 && ch === ')') paramsClosed = true;
            if (innerFn) {
                if (open === innerFn.depth && ch === ')') innerFn.paramsClosed = true;
                else if (open < innerFn.depth) innerFn = undefined;
            }
        } else if (ch === '>' && top === '<' && before !== '-' && before !== '=') {
            stack.pop();
        } else if (stack.length === 1 && top === '(' && ch === ',') {
            typed = false;
            if (innerFn && innerFn.depth === 1) innerFn = undefined;
        } else if (stack.length === 1 && top === '(' && ch === ':' && before !== ':' && code[j + 1] !== ':') {
            typed = true;
        } else if (ch === ';' && stack.length === 0) {
            return -1;
        } else if (ch === '}') {
            return -1;
        } else if (ch === '{') {
            const lead = code.slice(at, j).trimEnd();
            const isOuterFnHeader =
                outerOpen >= 0 &&
                /\b(?:fn|function)\b/.test(code.slice(code.lastIndexOf('\n', outerOpen) + 1, outerOpen));
            const wrappedFnBody =
                innerFn !== undefined &&
                stack.length === innerFn.depth &&
                innerFn.paramsClosed &&
                !/(?:[:|&,]|\bis|\basserts)$/.test(lead);
            const callback =
                stack.length === 1 &&
                top === '(' &&
                !isOuterFnHeader &&
                ((/(=>|[)|])$/.test(lead) && !(typed && lead.endsWith('=>'))) || /\b(?:async|move)$/.test(lead));
            const returnType = stack.length === 0 && paramsClosed && /(?:[:|&,]|\bis|\basserts)$/.test(lead);
            if (wrappedFnBody || callback || (stack.length === 0 && !returnType)) return j;
            const close = closingBrace(code, j);
            if (close < 0) return -1;
            j = close;
        }
    }
    return -1;
}

/**
 * Concise-body arrow (`=> expr`) span starting at `at` when no `{ ... }` function body opens, or
 * undefined when `at` does not lead to an arrow expression.
 */
function conciseArrowBlock(code: string, at: number, lang: ScanLanguage, text = code): Span | undefined {
    if (lang !== 'ecmascript') return undefined;
    const lineBefore = code.slice(code.lastIndexOf('\n', at) + 1, at);
    const sliceFromAt = code.slice(at);
    if (
        /\b(?:type|interface|declare)\b/.test(lineBefore) ||
        /^(?:export\s+)?(?:type|interface|declare)\b/.test(sliceFromAt)
    ) {
        return undefined;
    }
    const hasVarDecl =
        /\b(?:const|let|var)\b/.test(lineBefore) || /^(?:export\s+)?(?:const|let|var)\b/.test(sliceFromAt);
    const stack: string[] = [];
    let arrowPos = -1;
    let inTypeAnnot = false;
    for (let j = at; j < code.length; j++) {
        const ch = code[j]!;
        if (/\s/.test(ch)) continue;
        const before = code[j - 1] ?? '';
        const top = stack[stack.length - 1];
        if (ch === '(' || ch === '[' || (ch === '<' && /[\w:>]/.test(before) && /[\w&'([{]/.test(code[j + 1] ?? ''))) {
            stack.push(ch);
        } else if (ch === ')' || ch === ']') {
            const open = stack.lastIndexOf(ch === ')' ? '(' : '[');
            if (open < 0) break;
            stack.length = open;
        } else if (ch === '>' && top === '<' && before !== '-' && before !== '=') {
            stack.pop();
        } else if (stack.length === 0 && hasVarDecl && ch === ':' && before !== ':' && code[j + 1] !== ':') {
            inTypeAnnot = true;
        } else if (
            stack.length === 0 &&
            ch === '=' &&
            code[j + 1] !== '=' &&
            code[j + 1] !== '>' &&
            before !== '=' &&
            before !== '!' &&
            before !== '<' &&
            before !== '>'
        ) {
            inTypeAnnot = false;
        } else if (ch === '=' && code[j + 1] === '>') {
            if (!inTypeAnnot && (stack.length === 0 || (stack.length === 1 && top === '('))) {
                arrowPos = j;
                break;
            }
            j++;
        } else if ((ch === ';' && stack.length === 0) || ch === '}') {
            break;
        } else if (ch === '{') {
            const close = closingBrace(code, j);
            if (close < 0) return undefined;
            j = close;
        }
    }
    if (arrowPos < 0) return undefined;
    const isMaskedQuote = (idx: number) =>
        code[idx] === ' ' && (text[idx] === '"' || text[idx] === "'" || text[idx] === '`');
    let bodyStart = arrowPos + 2;
    while (bodyStart < code.length && /\s/.test(code[bodyStart]!) && !isMaskedQuote(bodyStart)) bodyStart++;
    if (bodyStart >= code.length || code[bodyStart] === '{') return undefined;

    const exprStack: string[] = [];
    let seenToken = false;
    let lastNonWs = '';
    for (let j = bodyStart; j < code.length; j++) {
        const ch = code[j]!;
        if (isMaskedQuote(j)) {
            seenToken = true;
            lastNonWs = text[j]!;
            j = literalEnd(text, j, lang) - 1;
            continue;
        }
        if (ch === '\n') {
            if (exprStack.length === 0 && seenToken) {
                let k = j + 1;
                while (k < code.length && (code[k] === ' ' || code[k] === '\t' || code[k] === '\r')) k++;
                const next = code[k] ?? '';
                const contPrev = /[+\-*/%?:&|^=<>.,!(~[{]$/.test(lastNonWs);
                const contNext = next !== '' && /^[.?:&|+\-*/%=<>)\]},;]/.test(next);
                if (!contPrev && !contNext) return { from: at, to: j };
            }
            continue;
        }
        if (/\s/.test(ch)) continue;
        seenToken = true;
        if (ch === '(' || ch === '[' || ch === '{') {
            exprStack.push(ch);
            lastNonWs = ch;
        } else if (ch === ')' || ch === ']' || ch === '}') {
            const want = ch === ')' ? '(' : ch === ']' ? '[' : '{';
            if (exprStack.length === 0) return { from: at, to: j };
            const open = exprStack.lastIndexOf(want);
            if (open < 0) return { from: at, to: j };
            exprStack.length = open;
            lastNonWs = ch;
        } else if (ch === ';' && exprStack.length === 0) {
            return { from: at, to: j + 1 };
        } else if (ch === ',' && exprStack.length === 0) {
            return { from: at, to: j };
        } else {
            lastNonWs = ch;
        }
    }
    return { from: at, to: code.length };
}

/** Brace blocks (or concise arrow expressions) whose header (`within`) occurs in code. */
function headerBlocks(text: string, code: string, header: string, lang: ScanLanguage): Span[] | string {
    const blocks: Span[] = [];
    for (let at = text.indexOf(header); at >= 0; at = text.indexOf(header, at + 1)) {
        if (code[at] !== text[at]) continue;
        const open = bodyOpen(code, at);
        if (open >= 0) {
            const close = closingBrace(code, open);
            if (close < 0) return `the block opened at line ${lineOf(text, open)} never closes`;
            blocks.push({ from: at, to: close + 1 });
            continue;
        }
        const concise = conciseArrowBlock(code, at, lang, text);
        if (concise) blocks.push(concise);
    }
    return blocks;
}

// @topic anchor-resolution
/** The lines a `within` header and/or a `match` substring select, or why they do not select exactly one place. */
export function selectLines(file: string, text: string, spec: SelectSpec): SelectResult {
    let window: Span = { from: 0, to: text.length };
    let scope = 'the whole file';
    if (spec.within !== undefined) {
        if (spec.within === '') return { ok: false, reason: 'within is empty' };
        const lang = scanLanguageOf(file);
        if (!lang) return { ok: false, reason: `within needs a Rust, WGSL or TS/JS file; ${file} is not one` };
        const blocks = headerBlocks(text, maskNonCode(text, lang), spec.within, lang);
        if (typeof blocks === 'string') return { ok: false, reason: `within "${spec.within}": ${blocks}` };
        if (blocks.length !== 1) {
            const where = blocks.length
                ? `matches ${blocks.length} blocks, at lines ${linesOf(
                      text,
                      blocks.map((b) => b.from),
                  )}`
                : 'matches no brace-delimited block';
            return { ok: false, reason: `within "${spec.within}" ${where}` };
        }
        window = blocks[0]!;
        scope = `the block at lines ${lineOf(text, window.from)}-${lineOf(text, window.to - 1)}`;
    }
    if (spec.match !== undefined) {
        if (spec.match === '') return { ok: false, reason: 'match is empty' };
        const hits: number[] = [];
        for (let at = text.indexOf(spec.match, window.from); at >= 0 && at + spec.match.length <= window.to;) {
            hits.push(at);
            at = text.indexOf(spec.match, at + 1);
        }
        if (hits.length !== 1) {
            const where = hits.length
                ? `matches ${hits.length} places, at lines ${linesOf(text, hits)}`
                : 'matches nothing';
            return { ok: false, reason: `match "${spec.match}" ${where} in ${scope}` };
        }
        const at = hits[0]!;
        return {
            ok: true,
            startLine: lineOf(text, at),
            endLine: lineOf(text, at + spec.match.length - 1),
        };
    }
    return {
        ok: true,
        startLine: lineOf(text, window.from),
        endLine: lineOf(text, window.to - 1),
    };
}
