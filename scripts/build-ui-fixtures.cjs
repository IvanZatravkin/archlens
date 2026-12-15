/** Public edge cases for change navigation; never includes user code. */
const fs = require('node:fs'),
    path = require('node:path');
const { analyze, compare } = require('../dist/core');
const { atlasData, renderAtlasHtml } = require('../dist/atlas/report');
const root = path.resolve(__dirname, '..');
const before = {},
    after = {};
for (let i = 0; i < 75; i++) {
    const name = String(i).padStart(2, '0'),
        p = `src/group/part${name}.ts`;
    before[p] = `export function changed${name}(){\n  return ${i};\n}\n`;
    after[p] = `export function changed${name}(){\n  return ${i + 1};\n}\n`;
}
before['src/edge.ts'] =
    'export function removed(){return 1}\nexport class Box { callback=()=>1; }\nexport function attack(){return "safe"}\n';
after['src/edge.ts'] =
    'export function added(){return 2}\nexport class Box { callback=()=>2; }\nexport function attack(){return "</script><img src=x onerror=globalThis.__ARCHLENS_PWNED=1>"}\n';
before['src/long.ts'] =
    'export function lengthy(){\n' +
    Array.from({ length: 700 }, (_, i) => `  const old${i} = ${i};`).join('\n') +
    '\nreturn 1;\n}';
after['src/long.ts'] =
    'export function lengthy(){\n' +
    Array.from({ length: 700 }, (_, i) => `  const fresh${i} = ${i + 1};`).join('\n') +
    '\nreturn 2;\n}';
const base = {
    files: before,
    label: 'Before',
    scope: 'fixture',
    scopeNote: 'Synthetic UI regression fixture; not a user project.',
};
const head = { files: after, label: 'After', scope: 'fixture', scopeNote: base.scopeNote };
const data = atlasData(compare(analyze(base), analyze(head), base, head), 'Change-navigation edge cases');
const dir = path.join(root, 'out/atlas-review-navigation');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'atlas.json'), JSON.stringify(data));
fs.writeFileSync(path.join(dir, 'atlas.html'), renderAtlasHtml(data));
console.log('Built public change-navigation fixture');
