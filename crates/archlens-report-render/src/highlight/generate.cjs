// Writes grammars.json: the 12 grammars src/report/html.ts registers, as highlight.js compiles them.
// Run from the repository root: node crates/archlens-report/src/highlight/generate.cjs
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../../../..');
const load = (id) => require(require.resolve(id, { paths: [root] }));
const hljs = load('highlight.js/lib/core');
// Registration order decides ties between sub-language candidates.
const names = 'css go java javascript json markdown python ruby rust typescript xml yaml'.split(' ');
for (const name of names) hljs.registerLanguage(name, load(`highlight.js/lib/languages/${name}`));

const patterns = [];
const patternIds = new Map();
const modes = [];
const modeIds = new Map();
const languages = {};
const aliases = {};

function callback(fn) {
    if (!fn) return undefined;
    const text = fn.toString();
    if (fn.name === 'skipIfHasPrecedingDot') return 'precedingDot';
    if (text.includes('m.index !== 0')) return 'shebang';
    if (text.includes('_beginMatch = m[1]')) return 'keepBegin';
    if (text.includes('_beginMatch !== m[1]')) return 'sameEnd';
    if (text.includes('hasClosingTag')) return 'jsxTag';
    throw new Error(`unknown callback: ${text}`);
}

for (const name of names) {
    hljs.highlight('', { language: name });
    const language = hljs.getLanguage(name);
    const ci = !!language.case_insensitive;
    const unicode = !!language.unicodeRegex;
    const pattern = (re) => {
        const source = typeof re === 'string' ? re : re.source;
        const key = JSON.stringify([source, ci, unicode]);
        if (!patternIds.has(key)) patternIds.set(key, patterns.push([source, ci, unicode]) - 1);
        return patternIds.get(key);
    };
    const scopes = (scope) => {
        if (!scope) return undefined;
        if (scope._wrap) return { wrap: scope._wrap };
        const groups = Object.keys(scope._emit).map(Number);
        return { multi: groups.map((group) => [group, scope[group] ?? '']) };
    };
    const visit = (mode) => {
        if (modeIds.has(mode)) return modeIds.get(mode);
        const id = modes.push(null) - 1;
        modeIds.set(mode, id);
        const out = {
            scope: typeof mode.scope === 'string' && mode.scope ? mode.scope : undefined,
            beginScope: scopes(mode.beginScope),
            endScope: scopes(mode.endScope),
            keywords: mode.keywords || undefined,
            keywordPattern: pattern(mode.keywordPatternRe),
            end: mode.endRe ? pattern(mode.endRe) : undefined,
            rules: mode.matcher.rules.map(([re, opts]) => [
                pattern(re),
                opts.type,
                opts.type === 'begin' ? visit(opts.rule) : undefined,
            ]),
            starts: mode.starts ? visit(mode.starts) : undefined,
            subLanguage: mode.subLanguage ?? undefined,
            relevance: mode.relevance ?? 0,
            beforeBegin: callback(mode.__beforeBegin),
            onBegin: callback(mode['on:begin']),
            onEnd: callback(mode['on:end']),
        };
        for (const flag of ['endsParent', 'endsWithParent', 'skip', 'excludeBegin', 'returnBegin', 'excludeEnd', 'returnEnd'])
            if (mode[flag]) out[flag] = true;
        modes[id] = out;
        return id;
    };
    languages[name] = { root: visit(language), caseInsensitive: ci, classNameAliases: language.classNameAliases };
    for (const alias of [language.aliases ?? []].flat()) aliases[alias.toLowerCase()] = name;
}

const out = JSON.stringify({ languages, aliases, patterns, modes });
fs.writeFileSync(path.join(__dirname, 'grammars.json'), out + '\n');
console.log(`${names.length} languages, ${modes.length} modes, ${patterns.length} patterns, ${out.length} bytes`);

// Expected values for tests.rs: one highlighter for all cases, in order, as a report uses it.
const snippets = require('./snippets.cjs');
const cases = snippets.map(([language, code]) => [
    language,
    code,
    hljs.highlight(code, { language, ignoreIllegals: true }).value,
]);
fs.writeFileSync(path.join(__dirname, 'expected.json'), JSON.stringify(cases, null, 1) + '\n');
console.log(`${cases.length} expected values`);
