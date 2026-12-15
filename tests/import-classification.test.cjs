const test = require('node:test'),
    assert = require('node:assert/strict');
const { analyze } = require('../dist/core/analyze');
function run(extra = {}, options = {}) {
    return analyze({
        label: 'partial',
        scope: 'subset',
        files: {
            'tsconfig.json': JSON.stringify({
                compilerOptions: {
                    paths: {
                        'engine/*': ['./src/engine/*'],
                        resources: ['./src/resources'],
                        'resources/*': ['./src/resources/*'],
                    },
                    ...options,
                },
            }),
            'src/main.ts':
                'import {tick} from "engine/utils/ticker"; import {resources} from "resources"; import image from "resources/game/tree.png"; export function main(){tick(resources)}',
            ...extra,
        },
    });
}
test('missing multi-segment aliases stay local and never become external packages', () => {
    const a = run();
    assert.equal(a.nodes.filter((n) => n.kind === 'package' && ['engine', 'resources'].includes(n.name)).length, 0);
    for (const spec of ['engine/utils/ticker', 'resources', 'resources/game/tree.png'])
        assert(a.unknowns.some((u) => u.kind === 'unresolved-import' && u.detail.startsWith(spec)));
});
test('missing local inputs have source-backed unresolved endpoints, not fabricated declarations', () => {
    const a = run();
    const nodes = a.nodes.filter((n) => n.kind === 'unresolved');
    assert.equal(nodes.length, 3);
    for (const n of nodes) {
        assert.equal(n.importResolution, 'local-missing');
        assert.equal(n.file, '');
        assert.equal(n.callable, undefined);
        assert(a.edges.some((e) => e.target === n.id && e.kind === 'import'));
    }
});
test('missing relative targets stay importer-specific while same-directory imports group', () => {
    const a = analyze({
        label: 'relative-missing',
        scope: 'fixture',
        files: {
            'a/one.ts': 'import "./settings";',
            'a/two.ts': 'import "./settings";',
            'b/one.ts': 'import "./settings";',
        },
    });
    const nodes = a.nodes.filter((n) => n.kind === 'unresolved');
    assert.equal(nodes.length, 2);
    const candidates = new Map(nodes.map((n) => [n.id, n.importCandidates[0]]));
    const imports = a.edges.filter((e) => e.kind === 'import');
    assert.deepEqual(
        imports.map((e) => [e.source, candidates.get(e.target)]).sort((x, y) => x[0].localeCompare(y[0])),
        [
            ['a/one.ts#file', 'a/settings'],
            ['a/two.ts#file', 'a/settings'],
            ['b/one.ts#file', 'b/settings'],
        ],
    );
    assert.equal(
        imports.find((e) => e.source === 'a/one.ts#file').target,
        imports.find((e) => e.source === 'a/two.ts#file').target,
    );
});
test('resolved nested alias still gives actual file and symbol edges', () => {
    const a = run({
        'src/engine/utils/ticker.ts': 'export function tick(x:any){return x}',
        'src/resources/index.ts': 'export const resources={};',
    });
    assert(a.edges.some((e) => e.kind === 'call' && e.target.includes('ticker.ts#function:tick')));
    assert(!a.nodes.some((n) => n.kind === 'package' && n.name === 'engine'));
});
test('exact paths, star prefix and suffix, no wildcard regex injection', () => {
    const a = run(
        {
            'src/main.ts': 'import "@scope/a/deep/contract"; import "@scope/a/deep/else";',
            'package.json': '{"dependencies":{"@scope/a":"1"}}',
        },
        { paths: { '@scope/*/contract': ['./src/*'] } },
    );
    assert(a.unknowns.some((u) => u.kind === 'unresolved-import' && u.detail.startsWith('@scope/a/deep/contract')));
    assert(a.nodes.some((n) => n.kind === 'package' && n.name === '@scope/a'));
});
test('captured workspace names are local even if their source entry is missing', () => {
    const a = run({
        'packages/core/package.json': '{"name":"@app/core","exports":"./src/index.ts"}',
        'src/main.ts': 'import {f} from "@app/core/deep/api"; f();',
    });
    assert(!a.nodes.some((n) => n.kind === 'package' && n.name === '@app/core'));
    assert(a.nodes.some((n) => n.kind === 'unresolved' && n.name === '@app/core/deep/api'));
});
test('baseUrl inventory distinguishes omitted project files from declared dependencies', () => {
    const a = analyze({
        scope: 'subset',
        label: 'test',
        inventory: ['src/engine/index.ts', 'src/main.ts', 'tsconfig.json', 'package.json'],
        files: {
            'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}',
            'package.json': '{"dependencies":{"pixi.js":"8"}}',
            'src/main.ts': 'import "engine"; import "pixi.js"; import "node:fs";',
        },
    });
    assert(!a.nodes.some((n) => n.kind === 'package' && n.name === 'engine'));
    assert(a.nodes.some((n) => n.kind === 'package' && n.name === 'pixi.js'));
    assert(a.nodes.some((n) => n.kind === 'package' && n.name === 'node:fs'));
});
