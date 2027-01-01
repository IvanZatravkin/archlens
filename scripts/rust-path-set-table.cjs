'use strict';
/**
 * Writes the answers today's `globSet` gives, which `crates/archlens-core/src/glob_set` is
 * tested against. Usage: `node scripts/rust-path-set-table.cjs` after `pnpm run build`.
 */
const fs = require('node:fs');
const path = require('node:path');
const { globSet } = require('../dist/core/util');

/** Pattern lists Rust must answer as here, with the paths to ask about. */
const lists = [
    [['shaders/flow.wgsl'], 'shaders/flow.wgsl shaders/Flow.wgsl shaders/flow.wgsl/ a/shaders/flow.wgsl'],
    [['shaders/*.wgsl'], 'shaders/a.wgsl shaders/.a.wgsl shaders/.wgsl shaders/x/a.wgsl shaders/a.WGSL'],
    [['a/?.ts'], 'a/b.ts a/.ts a/é.ts a/😀.ts a/bb.ts'],
    [['a/??.ts'], 'a/😀.ts a/bb.ts a/.b.ts'],
    [['**'], 'a a/b .a a/.b a/.b/c'],
    [['a/**'], 'a a/ a/b a/b/c a/.b a/b/.c ab/c'],
    [['**/a'], 'a x/y/a .x/a a/b /a'],
    [['a/**/b'], 'a/b a/x/y/b a/.x/b ab'],
    [['a**b'], 'ab a.b axxb a/b .ab'],
    [['**/**/a'], 'a b/c/a'],
    [['a/**/'], 'a a/ a/b/ a/b'],
    [['**/*.ts'], 'a.ts a/b.ts .a.ts a/.b/c.ts'],
    [['flow{,_fog}.wgsl'], 'flow.wgsl flow_fog.wgsl flow_fo.wgsl'],
    [['shaders/flow{,_fog}.wgsl'], 'shaders/flow.wgsl shaders/flow_fog.wgsl'],
    [['{.gen,shaders}/*.wgsl'], '.gen/a.wgsl shaders/a.wgsl gen/a.wgsl .gen/.a.wgsl'],
    [['a/{b,c{d,e}}/f'], 'a/b/f a/cd/f a/ce/f a/c/f'],
    [['{a,}'], 'a b'],
    [['{,}'], 'a'],
    [['{**,x}/a'], 'a q/r/a x/a'],
    [['{*,.}*'], '.a a'],
    [['x/{**,y}'], 'x x/y x/z/w'],
    [['a/{,b}/c'], 'a/c a/b/c'],
    [['./a/*'], 'a/b ./a/b'],
    [['a//b'], 'a/b a//b'],
    [['a/x/../b'], 'a/b a/x/../b'],
    [['.a'], '.a a'],
    [['.*'], '.a a . ..'],
    [['**/.a'], '.a b/.a .b/.a'],
    [['.a/**'], '.a .a/b .a/.b'],
    [['a/.h/*'], 'a/.h/x a/.h/.x'],
    [['*'], 'a .a a/b a\nb'],
    [['a/'], 'a a/'],
    [['*/'], 'a a/'],
    [['é/*.wgsl'], 'é/a.wgsl e/a.wgsl É/a.wgsl'],
    [['A/*'], 'A/b a/b'],
    [['#a', 'b)', 'c|d', 'e]'], '#a b) c|d c e]'],
    [['!x'], 'x y'],
    [['!'], 'a'],
    [['a/*', '!a/b'], 'a/b a/c'],
    [['!./a/b', './a/*'], 'a/b a/c'],
    [['a/*', '!!a/b'], 'a/b !a/b'],
    [['**/*.wgsl', '!{gen,.cache}/**'], 'gen/a.wgsl src/a.wgsl .cache/a.wgsl'],
    // Two or more `**`: today's matcher refuses dot names spelt out there, and stops early.
    [['**/a/**/.a'], 'a/.a a/q/.a q/a/.a'],
    [['**/*/**/.a'], 'b/.a'],
    [['**/a/**/x'], 'a/x q/a/q/x a/.q/x'],
    [['**/a/**/.a/b'], 'a/.a/b'],
    [['**/a/**/.*'], 'a/.x'],
    [['**/a/b/**/c/**'], 'a/b/c/d a/b/c z/a/b/z/c/z'],
    [['a/**/b/**/c'], 'a/b/c a/x/b/x/c a/c/b'],
    [[''], 'a .'],
    [['.'], 'a .'],
    [['..'], 'a ..'],
    [['../a'], 'a ../a'],
    [['a/{..,b}/c'], 'c a/b/c'],
    [['pass{1..3}.wgsl'], 'pass1.wgsl pass4.wgsl'],
    [['@(flow|fog).wgsl'], 'flow.wgsl @(flow|fog).wgsl'],
    [['!(a)', '*'], 'a b'],
    [['+(a|b)'], 'ab c'],
    [['[ab].ts'], 'a.ts [ab].ts'],
    [['a\\*'], 'a* ab'],
    [['{a}'], 'a {a}'],
    [['{a,b'], '{a,b a'],
    [['a}'], 'a}'],
    [['${a,b}'], '${a,b} $a'],
    [['{,x}/a'], 'a /a x/a'],
    [['/a'], 'a /a'],
];

const rows = lists.flatMap(([patterns, paths]) => {
    const match = globSet(patterns);
    return paths.split(' ').map((file) => ({ patterns, path: file, match: match(file) }));
});
const out = path.join(__dirname, '../crates/archlens-core/testdata/path-set.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, `[\n${rows.map((row) => JSON.stringify(row)).join(',\n')}\n]\n`);
console.log(`${rows.length} rows`);
