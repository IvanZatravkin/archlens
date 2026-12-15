const test = require('node:test'),
    assert = require('node:assert/strict'),
    fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path'),
    crypto = require('node:crypto'),
    { execFileSync, spawnSync } = require('node:child_process');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { validateConfig } = require('../dist/core/config');
const { readMermaid } = require('../dist/diagram/mermaid');
const { readLinks } = require('../dist/diagram/links');
const { compactText } = require('../dist/diagram/encode');

const diagram = [
    '# Arch',
    '',
    '```mermaid',
    'sequenceDiagram',
    '  A->>B: hi',
    '```',
    '',
    '```mermaid',
    'graph TD',
    '  Hub[Defense hub] --> Peer',
    '  Hub --> Other',
    '  Base --> Child',
    '  Base --> Child2',
    '  Child --> Pixi[PIXI]',
    '  Screen -->|reads| Barrel',
    '  Screen -- typed --> Types',
    '  Screen --> Spells',
    '  Screen --> Core',
    '  Barrel --> Impl',
    '  Peer --> Other',
    '  Idea[Concept] --> Base',
    '  subgraph Group',
    '  Base -.-> Pixi',
    '  end',
    '```',
].join('\n');
const links = `diagram: docs/arch.md
moduleScope: ['src/**', '!src/x/**']
foldHelpers: [mobx]
boxes:
  Hub: { files: [src/hub/**, src/shared.ts], symbols: [DefenseInstance, Missing] }
  Peer: { files: [src/peer/**, src/shared.ts] }
  Other: { files: [src/other/**] }
  Base: { files: [src/base/**], symbols: [Layer] }
  Child: { files: [src/child/**] }
  Child2: { files: [src/child2/**] }
  Pixi: { packages: [pixi.js] }
  Screen: { files: ['src/screen/**', '!./src/screen/skip.ts'] }
  Barrel: { files: [src/barrel/**] }
  Impl: { files: ['src/{impl,unused}/**'] }
  Types: { files: [./src/types/**] }
  Spells: { files: [src/spells/**] }
  Core: { symbols: [Engine] }
  Idea: { note: z-index math lives in two files }
  Ghost: { files: [src/ghost/**] }
arrows:
  Base -> Child: extends
  Screen -> Types: types
  Screen -> Core: creates
  Peer -> Other: message
  Hub -> Other: { purpose: owns the other side }
  Spells -> Core: sometimes
`;
const files = {
    'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}',
    'package.json': '{"dependencies":{"pixi.js":"1","mobx":"1"}}',
    'docs/arch.md': diagram,
    'docs/arch.links.yaml': links,
    'src/hub/index.ts':
        "import { Peer } from '../peer/peer'; import type { OtherThing } from '../other/other';" +
        ' export class DefenseInstance { peer = new Peer(this); other?: OtherThing; ui = 1; }',
    'src/hub/engine.ts': 'export class Engine { start() {} }',
    'src/peer/peer.ts':
        "import type { DefenseInstance } from '../hub/index'; import { observable } from 'mobx';" +
        ' export class Peer { constructor(private hub: DefenseInstance) {} read() { return observable ? this.hub.ui : 0; } go() { missingFn(); } }',
    'src/other/other.ts':
        "import type { DefenseInstance } from '../hub/index'; export interface OtherThing { hub: DefenseInstance }",
    'src/base/layer.ts': 'export interface Layer { id?: number }\nexport class Layer { draw() {} }',
    'src/child/terrain.ts':
        "import { Layer } from '../base/layer'; import { Container } from 'pixi.js'; export class Terrain extends Layer { c = Container; }",
    'src/child2/unit.ts': "import { Layer } from '../base/layer'; export class Unit { l = new Layer(); }",
    'src/screen/main.ts':
        "import { thing } from '../barrel/index'; import type { T } from '../types/t';" +
        " import { cast } from '../generated/spells_cast'; import { lost } from '../generated/nowhere_thing';" +
        " import { Engine } from '../hub/engine'; export function main(t: T) { new Engine(); return thing + cast + lost + t; }",
    'src/screen/main.test.ts': "import { main } from './main'; main(1);",
    'src/screen/skip.ts': 'export const skip = 1;',
    'src/barrel/index.ts': "export { thing } from '../impl/thing';",
    'src/impl/thing.ts': 'export const thing = 1;',
    'src/types/t.ts': 'export type T = number;',
    'src/spells/cast.ts': 'export const cast = 2;',
    'src/generated/spells_cast.ts': 'export const cast = 2;',
    'src/generated/spells_cast.schema.ts': 'export type CastSchema = number;',
    'src/generated/nowhere_thing.ts': 'export const lost = 3;',
    'src/generated/x_a_b.ts': 'export const ab = 1;',
    'src/x/a/b.ts': 'export const ab = 1;',
    'src/x/a_b.ts': 'export const ab = 1;',
    'src/stray.ts': 'export const stray = 1;',
    'src/shared.ts': 'export const shared = 1;',
};
const config = {
    diagrams: {
        links: ['docs/**/*.links.yaml'],
        workerCopies: [{ directory: 'src/generated', sourceRoot: 'src', separator: '_', suffixes: ['.schema'] }],
        helperFolds: { packages: ['mobx'] },
    },
};
let resolved;
function fixture() {
    if (!resolved) {
        const s = snapshotFromText(files, 'Head');
        resolved = buildViews(s, s, validateConfig(config)).diagrams;
    }
    const d = resolved.diagrams[0];
    return {
        data: resolved,
        d,
        box: (id) => d.boxes.find((b) => b.id === id),
        arrow: (from, to) => d.arrows.find((a) => a.from === from && a.to === to),
        omitted: (from, to) => d.omitted.find((o) => o.from === from && o.to === to),
    };
}
const lineOf = (text) => diagram.split('\n').indexOf(text) + 1;

test('Mermaid reader reads nodes, labels and plain or labelled arrows, and lists any other syntax as not read', () => {
    const [sequence, flow] = readMermaid(diagram);
    assert.equal(sequence.direction, undefined);
    assert.equal(flow.direction, 'TD');
    assert.equal(flow.boxes.find((b) => b.id === 'Hub').label, 'Defense hub');
    assert.deepEqual(
        flow.arrows.filter((a) => a.from === 'Screen').map((a) => [a.to, a.label]),
        [
            ['Barrel', 'reads'],
            ['Types', 'typed'],
            ['Spells', undefined],
            ['Core', undefined],
        ],
    );
    assert.deepEqual(
        flow.notRead.map((n) => n.line),
        [lineOf('  subgraph Group'), lineOf('  Base -.-> Pixi'), lineOf('  end')],
    );
    const [chain] = readMermaid(
        '```mermaid\nflowchart LR\n  A["Quoted [label]"] --> B --> C\n  index.tsx --> engine/\n  A & B --> C\n```',
    );
    assert.deepEqual(
        chain.arrows.map((a) => `${a.from}>${a.to}`),
        ['A>B', 'B>C', 'index.tsx>engine/'],
    );
    assert.equal(chain.boxes[0].label, 'Quoted [label]');
    assert.deepEqual(
        chain.notRead.map((n) => n.text),
        ['A & B --> C'],
    );
});

test('Mermaid block selection counts only Mermaid fences and respects enclosing fence lengths', () => {
    const source = [
        '````',
        '```mermaid',
        'graph LR',
        'Ghost --> Other',
        '```',
        '````',
        '````markdown',
        '```mermaid',
        'graph LR',
        'Ghost --> Other',
        '```',
        '````',
        '```text',
        'graph LR',
        'Ghost --> Other',
        '```',
        '```mermaid',
        'sequenceDiagram',
        'A->>B: hi',
        '```',
        '````mermaid',
        'graph LR',
        'A --> B',
        '````',
    ].join('\n');
    const blocks = readMermaid(source);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].direction, undefined);
    assert.deepEqual(
        blocks[1].arrows.map((a) => [a.from, a.to]),
        [['A', 'B']],
    );

    const resolveBlock = (blockLine) => {
        const snap = snapshotFromText(
            {
                'src/a.ts': "import { b } from './b'; export const a = () => b();",
                'src/b.ts': 'export function b() { return 1; }',
                'arch.md': source,
                'arch.links.yaml': `diagram: arch.md\n${blockLine}moduleScope: [src/**]\nboxes:\n  A: { files: [src/a.ts] }\n  B: { files: [src/b.ts] }\n`,
            },
            'Head',
        );
        return buildViews(snap, snap, validateConfig({ diagrams: { links: ['arch.links.yaml'] } })).diagrams
            .diagrams[0];
    };
    const defaultPick = resolveBlock('');
    assert.deepEqual(defaultPick.doc, { path: 'arch.md', block: 2, line: 21, direction: 'LR' });
    assert.equal(defaultPick.arrows[0].status, 'backed');
    assert.equal(resolveBlock('block: 2\n').arrows[0].status, 'backed');
    const seqPick = resolveBlock('block: 1\n');
    assert.equal(seqPick.doc, undefined);
    assert(seqPick.problems.includes('Block 1 of arch.md is not a graph/flowchart block'));
});

test('links reader reports premises, unknown kinds and malformed values instead of throwing', () => {
    const l = readLinks(links);
    assert.deepEqual(l.scope, ['src/**', '!src/x/**']);
    assert.deepEqual(
        l.arrows.find((a) => a.from === 'Hub'),
        {
            from: 'Hub',
            to: 'Other',
            kind: 'purpose',
            purpose: 'owns the other side',
        },
    );
    assert(l.problems.some((p) => p.startsWith("foldHelpers ignored: premises are read only from the reviewer's")));
    assert(l.problems.some((p) => p.startsWith('arrows.Spells -> Core ignored')));
    assert(!l.arrows.some((a) => a.from === 'Spells'));
    assert.deepEqual(readLinks('a: [').problems.length, 1);
    assert.match(readLinks('- just a list').problems[0], /must be a YAML mapping/);
    assert.match(readLinks('diagram: x.md\nboxes:\n  A: { files: 3 }').problems[0], /boxes.A.files must be/);
    const badPurpose = readLinks('diagram: x.md\narrows:\n  A -> B: { kind: uses, purpose: 42 }\n');
    assert.deepEqual(badPurpose.arrows, [{ from: 'A', to: 'B', kind: 'uses', purpose: undefined }]);
    assert.deepEqual(badPurpose.problems, ['arrows.A -> B.purpose must be nonempty text']);
    const blankPurpose = readLinks("diagram: x.md\narrows:\n  A -> B: { kind: types, purpose: '   ' }\n");
    assert.deepEqual(blankPurpose.arrows, [{ from: 'A', to: 'B', kind: 'types', purpose: undefined }]);
    assert.deepEqual(blankPurpose.problems, ['arrows.A -> B.purpose must be nonempty text']);
    const purposeOnlyBad = readLinks('diagram: x.md\narrows:\n  A -> B: { purpose: 42 }\n');
    assert.deepEqual(purposeOnlyBad.arrows, []);
    assert.match(purposeOnlyBad.problems[0], /^arrows\.A -> B ignored:/);
});

test('trusted diagram configuration rejects typos', () => {
    assert.throws(() => validateConfig({ diagrams: { helperFold: {} } }), /Unknown diagrams key: helperFold/);
    assert.throws(
        () => validateConfig({ diagrams: { workerCopies: [{ directory: 'g', sourceRoot: 'src', separator: '/' }] } }),
        /separator/,
    );
});

test('box coverage reports uncovered in-scope files and files matched by two boxes', () => {
    const { d, box } = fixture();
    assert.equal(d.links.origin, 'capture');
    assert.deepEqual(d.doc, { path: 'docs/arch.md', block: 2, line: 8, direction: 'TD' });
    assert.deepEqual(box('Screen').files, ['src/screen/main.ts']);
    assert.equal(box('Screen').tests, 1);
    assert.deepEqual(box('Impl').files, ['src/impl/thing.ts']);
    assert.deepEqual(d.overlaps, [{ file: 'src/shared.ts', boxes: ['Hub', 'Peer'] }]);
    assert(!box('Hub').files.includes('src/shared.ts') && !box('Peer').files.includes('src/shared.ts'));
    assert.deepEqual(d.scope.uncovered, ['src/screen/skip.ts', 'src/stray.ts']);
    assert.deepEqual(box('Core').files, ['src/hub/engine.ts']);
    assert.deepEqual(
        box('Hub').symbols.map((s) => s.status),
        ['found', 'missing'],
    );
    assert.deepEqual(box('Base').symbols, [
        { name: 'Layer', status: 'found', site: { file: 'src/base/layer.ts', line: 1 } },
    ]);
    assert(d.problems.includes('boxes.Ghost is not drawn in the diagram'));
});

test('each arrow is backed, has no captured edge, or is not checkable by its claimed kind', () => {
    const { arrow } = fixture();
    const barrel = arrow('Barrel', 'Impl');
    assert.equal(barrel.status, 'backed');
    assert.deepEqual(barrel.kinds, ['reexport']);
    assert.equal(barrel.stated, false);
    const inherit = arrow('Base', 'Child');
    assert.equal(inherit.status, 'backed');
    assert.equal(inherit.codeDirection, 'reverse');
    assert.deepEqual(inherit.kinds, ['heritage']);
    const drawnDown = arrow('Base', 'Child2');
    assert.equal(drawnDown.status, 'no-edge');
    assert.deepEqual(drawnDown.opposite.kinds, ['construct', 'import']);
    assert.equal(drawnDown.reason, 'drawn against the dependency');
    assert.deepEqual(arrow('Screen', 'Types').kinds, ['type-import', 'type-reference']);
    assert.deepEqual(arrow('Screen', 'Core').kinds, ['construct']);
    assert.equal(arrow('Child', 'Pixi').status, 'backed');
    for (const [from, to, reason] of [
        ['Idea', 'Base', 'Idea is a concept box'],
        ['Hub', 'Other', 'free-text purpose'],
        ['Peer', 'Other', 'execution analysis found no contexts'],
    ]) {
        assert.equal(arrow(from, to).status, 'not-checkable');
        assert.equal(arrow(from, to).reason, reason);
    }
});

test('omitted links fold type-only child-to-parent links and keep runtime links into a hub', () => {
    const { omitted } = fixture();
    const typeBack = omitted('Other', 'Hub');
    assert.equal(typeBack.typeOnly && typeBack.childToParent, true);
    assert.equal(typeBack.folded, true);
    const runtimeBack = omitted('Peer', 'Hub');
    assert.equal(runtimeBack.childToParent, true);
    assert.equal(runtimeBack.typeOnly, false);
    assert.equal(runtimeBack.folded, false);
    assert(runtimeBack.kinds.includes('reference'));
    assert.equal(omitted('Child', 'Base'), undefined, 'inheritance drawn as extends is pictured');

    const foldedSnapshot = snapshotFromText(
            {
                'arch.md': '```mermaid\ngraph LR\nA --> B\n```',
                'arch.links.yaml':
                    'diagram: arch.md\nmoduleScope: [src/**]\nboxes:\n  A: { files: [src/a.ts] }\n  B: { files: [src/b.ts] }\n',
                'src/a.ts': 'export interface A { a: number }',
                'src/b.ts': "import type { A } from './a'; export type B = A;",
            },
            'Head',
        ),
        foldedData = buildViews(
            foldedSnapshot,
            foldedSnapshot,
            validateConfig({ diagrams: { links: ['arch.links.yaml'] } }),
        ).diagrams,
        foldedDiagram = foldedData.diagrams[0],
        foldedOverview = compactText.overview(foldedData, foldedDiagram);
    assert.deepEqual(
        foldedDiagram.omitted.map((p) => [p.from, p.to, p.folded]),
        [['B', 'A', true]],
    );
    assert.match(foldedOverview, /- \*\*Omitted links \(1 pairs; 1 type-only child-to-parent folded\)\*\*/);
    assert.doesNotMatch(foldedOverview, /B->A\[/);
    assert.match(
        compactText.box(
            foldedData,
            foldedDiagram,
            foldedDiagram.boxes.find((b) => b.id === 'B'),
        ),
        /Omitted out.*folded/,
    );

    const cleanSnapshot = snapshotFromText(
            {
                'arch.md': '```mermaid\ngraph LR\nA --> B\n```',
                'arch.links.yaml':
                    'diagram: arch.md\nmoduleScope: [src/**]\nboxes:\n  A: { files: [src/a.ts] }\n  B: { files: [src/b.ts] }\n',
                'src/a.ts': "import { b } from './b'; export const a = () => b();",
                'src/b.ts': 'export function b() { return 1; }',
            },
            'Head',
        ),
        cleanData = buildViews(
            cleanSnapshot,
            cleanSnapshot,
            validateConfig({ diagrams: { links: ['arch.links.yaml'] } }),
        ).diagrams;
    assert.doesNotMatch(compactText.overview(cleanData, cleanData.diagrams[0]), /Omitted links/);
});

test('worker copies count toward their source box and helper folds summarise shared targets', () => {
    const { data, d, arrow, box } = fixture();
    const [copies] = data.premises.workerCopies;
    assert.equal(copies.mapped, 2);
    assert.deepEqual(copies.unmapped, [
        { file: 'src/generated/nowhere_thing.ts', candidates: [] },
        { file: 'src/generated/x_a_b.ts', candidates: ['src/x/a/b.ts', 'src/x/a_b.ts'] },
    ]);
    const spells = arrow('Screen', 'Spells');
    assert.equal(spells.status, 'backed');
    assert.equal(spells.viaCopies, spells.edges);
    assert.deepEqual(
        d.helpers.map((h) => h.target),
        ['generated, unmapped', 'pkg:mobx'],
    );
    assert(!d.omitted.some((o) => o.to.startsWith('pkg:')));
    assert.equal(box('Peer').unresolvedCalls, 1);
});

test('explicitly boxing an unmapped worker copy keeps it in the unmapped summary for ordinary edges', () => {
    const snap = snapshotFromText(
            {
                'arch.md': '```mermaid\ngraph LR\nA --> B\nA --> S\n```',
                'arch.links.yaml':
                    'diagram: arch.md\nmoduleScope: [src/**]\nboxes:\n  A: { files: [src/a.ts] }\n' +
                    '  B: { files: [src/generated/**] }\n  S: { files: [src/spells/**] }\n',
                'src/a.ts':
                    "import { lost } from './generated/nowhere_thing'; import { ab } from './generated/x_a_b';" +
                    " import { cast } from './generated/spells_cast'; export const run = () => lost + ab + cast;",
                'src/generated/nowhere_thing.ts': 'export const lost = 1;',
                'src/generated/x_a_b.ts': 'export const ab = 1;',
                'src/x/a/b.ts': 'export const ab = 1;',
                'src/x/a_b.ts': 'export const ab = 1;',
                'src/generated/spells_cast.ts': 'export const cast = 1;',
                'src/spells/cast.ts': 'export const cast = 1;',
            },
            'Head',
        ),
        result = buildViews(
            snap,
            snap,
            validateConfig({
                diagrams: {
                    links: ['arch.links.yaml'],
                    workerCopies: [{ directory: 'src/generated', sourceRoot: 'src', separator: '_' }],
                },
            }),
        ).diagrams,
        d = result.diagrams[0];
    const unmapped = d.arrows.find((a) => a.to === 'B'),
        mapped = d.arrows.find((a) => a.to === 'S');
    assert.equal(unmapped.status, 'no-edge');
    assert.equal(unmapped.viaCopies, 0);
    assert.equal(mapped.status, 'backed');
    assert(mapped.viaCopies > 0);
    // Each unmapped copy is reached by one import edge and one reference edge: two copies, four edges.
    assert(d.helpers.some((h) => h.target === 'generated, unmapped' && h.edges === 4));
});

function sharedDeclarationDiagram(reversed) {
    const boxes = reversed
            ? '  A: { files: [src/a.ts] }\n  Y: { symbols: [src/shared.ts#shared] }\n  X: { symbols: [src/shared.ts#shared] }\n  Z: { symbols: [unique] }\n  Other: { symbols: [src/other.ts#shared] }'
            : '  A: { files: [src/a.ts] }\n  X: { symbols: [src/shared.ts#shared] }\n  Y: { symbols: [src/shared.ts#shared] }\n  Z: { symbols: [unique] }\n  Other: { symbols: [src/other.ts#shared] }',
        files = {
            'src/a.ts':
                "import { shared, unique } from './shared'; import { shared as otherShared } from './other'; export function run() { shared(); otherShared(); return unique(); }",
            'src/shared.ts':
                'export function shared() { return missingCall(); }\nexport function unique() { return 1; }',
            'src/other.ts': 'export function shared() { return 2; }',
            'arch.md': `\`\`\`mermaid\ngraph LR\n${reversed ? 'A --> Y\nA --> X' : 'A --> X\nA --> Y'}\nA --> Z\nA --> Other\n\`\`\``,
            'arch.links.yaml': `diagram: arch.md\nmoduleScope: [src/**]\nboxes:\n${boxes}\n`,
        },
        snapshot = snapshotFromText(files, 'Head');
    return buildViews(snapshot, snapshot, validateConfig({ diagrams: { links: ['arch.links.yaml'] } })).diagrams
        .diagrams[0];
}

test('shared declaration claims stay unassigned independently of diagram and claim order', () => {
    const first = sharedDeclarationDiagram(false),
        reordered = sharedDeclarationDiagram(true);
    for (const d of [first, reordered]) {
        assert.deepEqual(Object.fromEntries(d.arrows.map((a) => [a.to, a.status])), {
            X: 'no-edge',
            Y: 'no-edge',
            Z: 'backed',
            Other: 'backed',
        });
        assert.deepEqual(d.overlaps, [{ file: 'decl:src/shared.ts#shared', boxes: ['X', 'Y'] }]);
        assert.deepEqual(
            Object.fromEntries(d.boxes.filter((b) => b.id !== 'A').map((b) => [b.id, b.symbols[0].status])),
            { X: 'ambiguous', Y: 'ambiguous', Z: 'found', Other: 'found' },
        );
    }
});

test('class and member claims disclose their actual shared declaration', () => {
    const files = {
            'src/use.ts': "import { Shared } from './shared'; export function use() { return new Shared().run(); }",
            'src/shared.ts': 'export class Shared { run() { return 1; } }',
            'arch.md': '```mermaid\ngraph LR\nA --> Class\nA --> Method\n```',
            'arch.links.yaml':
                'diagram: arch.md\nmoduleScope: [src/**]\nboxes:\n  A: { files: [src/use.ts] }\n' +
                '  Class: { symbols: [Shared] }\n  Method: { symbols: [Shared.run] }\n',
        },
        snapshot = snapshotFromText(files, 'Head'),
        result = buildViews(snapshot, snapshot, validateConfig({ diagrams: { links: ['arch.links.yaml'] } })).diagrams,
        d = result.diagrams[0];
    assert.deepEqual(Object.fromEntries(d.arrows.map((a) => [a.to, a.status])), {
        Class: 'backed',
        Method: 'no-edge',
    });
    assert.deepEqual(d.overlaps, [{ file: 'decl:src/shared.ts#Shared.run', boxes: ['Class', 'Method'] }]);
    assert.equal(d.boxes.find((b) => b.id === 'Class').symbols[0].status, 'found');
    assert.equal(d.boxes.find((b) => b.id === 'Method').symbols[0].status, 'ambiguous');
    assert.match(
        compactText.box(
            result,
            d,
            d.boxes.find((b) => b.id === 'Method'),
        ),
        /Shared\.run@src\/shared\.ts:1 ambiguous/,
    );
});

test('unresolved calls in a declaration claimed by several boxes have no box owner', () => {
    const d = sharedDeclarationDiagram(false);
    assert.equal(d.boxes.find((b) => b.id === 'X').unresolvedCalls, 0);
    assert.equal(d.boxes.find((b) => b.id === 'Y').unresolvedCalls, 0);
});

test('package overlaps deduplicate repeated claims within one box and report all distinct claimants', () => {
    const resolvePackages = (boxesYaml, arrowLines) => {
        const snap = snapshotFromText(
            {
                'package.json': '{"dependencies":{"pkg":"1"}}',
                'src/use.ts': "import { x } from 'pkg'; export const use = () => x;",
                'arch.md': `\`\`\`mermaid\ngraph LR\n${arrowLines}\n\`\`\``,
                'arch.links.yaml': `diagram: arch.md\nmoduleScope: [src/**]\nboxes:\n  Use: { files: [src/use.ts] }\n${boxesYaml}\n`,
            },
            'Head',
        );
        return buildViews(snap, snap, validateConfig({ diagrams: { links: ['arch.links.yaml'] } })).diagrams
            .diagrams[0];
    };
    const repeated = resolvePackages('  A: { packages: [pkg, pkg] }', 'Use --> A');
    assert.deepEqual(repeated.overlaps, []);
    assert.equal(repeated.arrows[0].status, 'backed');

    const twoWithRepeat = resolvePackages(
        '  A: { packages: [pkg, pkg] }\n  B: { packages: [pkg] }',
        'Use --> A\nUse --> B',
    );
    assert.deepEqual(twoWithRepeat.overlaps, [{ file: 'pkg:pkg', boxes: ['A', 'B'] }]);
    assert.deepEqual(
        twoWithRepeat.arrows.map((a) => a.status),
        ['no-edge', 'no-edge'],
    );

    const three = resolvePackages(
        '  A: { packages: [pkg] }\n  B: { packages: [pkg] }\n  C: { packages: [pkg] }',
        'Use --> A\nUse --> B\nUse --> C',
    );
    assert.deepEqual(three.overlaps, [{ file: 'pkg:pkg', boxes: ['A', 'B', 'C'] }]);
    assert.deepEqual(
        three.arrows.map((a) => a.status),
        ['no-edge', 'no-edge', 'no-edge'],
    );
});

function workerCopyDiagram(includeTypeScript, target, sourceExtension = '.mts', copyExtension = '.ts') {
    const files = {
        'arch.md': '```mermaid\ngraph LR\nA --> B\n```',
        'arch.links.yaml': `diagram: arch.md\nmoduleScope: [src/**]\nboxes:\n  A: { files: [src/a.ts] }\n  B: { files: [src/${target}/**] }`,
        'src/a.ts': "import { run } from './generated/worker_run'; export function a() { return run(); }",
        [`src/generated/worker_run${copyExtension}`]: 'export function run() { return 1; }',
        [`src/worker/run${sourceExtension}`]: 'export function run() { return 2; }',
        ...(includeTypeScript ? { 'src/worker/run.ts': 'export function run() { return 3; }' } : {}),
    };
    const snapshot = snapshotFromText(files, 'Head');
    return buildViews(
        snapshot,
        snapshot,
        validateConfig({
            diagrams: {
                links: ['arch.links.yaml'],
                workerCopies: [{ directory: 'src/generated', sourceRoot: 'src', separator: '_' }],
            },
        }),
    ).diagrams;
}

test('worker source candidates use every eligible captured module extension', () => {
    const unique = workerCopyDiagram(false, 'worker'),
        uppercaseSource = workerCopyDiagram(false, 'worker', '.MTS', '.ts'),
        uppercaseBoth = workerCopyDiagram(false, 'worker', '.MTS', '.MTS'),
        ambiguous = workerCopyDiagram(true, 'worker', '.MTS', '.ts');
    assert.equal(unique.premises.workerCopies[0].mapped, 1);
    assert.equal(unique.diagrams[0].arrows[0].status, 'backed');
    assert(unique.diagrams[0].arrows[0].viaCopies > 0);
    assert.equal(uppercaseSource.premises.workerCopies[0].mapped, 1);
    assert.equal(uppercaseSource.diagrams[0].arrows[0].status, 'backed');
    assert.equal(uppercaseBoth.premises.workerCopies[0].mapped, 1);
    assert.equal(ambiguous.premises.workerCopies[0].mapped, 0);
    assert.deepEqual(ambiguous.premises.workerCopies[0].unmapped[0].candidates.sort(), [
        'src/worker/run.MTS',
        'src/worker/run.ts',
    ]);
});

test('message arrows use production senders and routes inside uniquely claimed declarations', () => {
    const resolve = (sender, workerPath, senderClaim, receiver = 'src/w.ts', extraFiles = {}, workerCopies = []) => {
        const files = {
            'arch.md': '```mermaid\ngraph LR\nA --> B\n```',
            'arch.links.yaml': `diagram: arch.md\nmoduleScope: [src/**]\nboxes:\n  A: ${senderClaim}\n  B: { files: [${receiver}] }\narrows:\n  A -> B: message\n`,
            [sender]: `export function launch() { const w = new Worker(new URL('${workerPath}', import.meta.url)); w.postMessage(1); }\nlaunch();`,
            [receiver]: 'self.onmessage = (event) => { void event.data; };',
            ...extraFiles,
        };
        const snapshot = snapshotFromText(files, 'Head');
        return buildViews(
            snapshot,
            snapshot,
            validateConfig({
                diagrams: { links: ['arch.links.yaml'], ...(workerCopies.length ? { workerCopies } : {}) },
                execution: { entries: [{ file: sender, kind: 'browser-main' }] },
            }),
        ).diagrams.diagrams[0].arrows[0];
    };
    assert.equal(resolve('src/from.ts', './w.ts', '{ files: [src/from.ts] }').status, 'backed');
    for (const sender of [
        resolve('src/from.test.ts', './w.ts', '{ files: [src/from.test.ts] }'),
        resolve('src/generated/from.ts', '../w.ts', '{ files: [src/generated/from.ts] }'),
    ]) {
        assert.equal(sender.status, 'not-checkable');
        assert.equal(sender.reason, 'no worker or port route found; custom channels are not reconstructed');
    }
    const declaration = resolve('src/from.ts', './w.ts', '{ symbols: [launch] }');
    assert.equal(declaration.status, 'backed');
    assert.deepEqual(
        declaration.samples.map((s) => s.file),
        ['src/from.ts'],
    );
    const mappedReceive = resolve(
        'src/from.ts',
        './generated/worker_w.ts',
        '{ files: [src/from.ts] }',
        'src/worker/w.ts',
        { 'src/generated/worker_w.ts': 'self.onmessage = (event) => { void event.data; };' },
        [{ directory: 'src/generated', sourceRoot: 'src', separator: '_' }],
    );
    assert.equal(mappedReceive.status, 'backed');

    const spanFiles = {
            'arch.md': '```mermaid\ngraph LR\nInside --> B\nOutside --> B\nDecoy --> B\n```',
            'arch.links.yaml':
                'diagram: arch.md\nmoduleScope: [src/**]\nboxes:\n  Inside: { symbols: [launch] }\n' +
                '  Outside: { files: [src/outside.ts] }\n  Decoy: { symbols: [start] }\n' +
                '  B: { files: [src/w.ts] }\narrows:\n' +
                '  Inside -> B: message\n  Outside -> B: message\n  Decoy -> B: message\n',
            'src/from.ts':
                "export function launch() { const w = new Worker(new URL('./w.ts', import.meta.url)); w.postMessage(1); } launch();",
            'src/outside.ts':
                "export function start(){}const outside = new Worker(new URL('./w.ts', import.meta.url)); outside.postMessage(2);",
            'src/w.ts': 'self.onmessage = (event) => { void event.data; };',
        },
        spanSnapshot = snapshotFromText(spanFiles, 'Head'),
        spanResult = buildViews(
            spanSnapshot,
            spanSnapshot,
            validateConfig({
                diagrams: { links: ['arch.links.yaml'] },
                execution: {
                    entries: [
                        { file: 'src/from.ts', kind: 'browser-main' },
                        { file: 'src/outside.ts', kind: 'browser-main' },
                    ],
                },
            }),
        ).diagrams.diagrams[0];
    assert.deepEqual(Object.fromEntries(spanResult.arrows.map((a) => [a.from, a.status])), {
        Inside: 'backed',
        Outside: 'backed',
        Decoy: 'not-checkable',
    });
});

test('reports without diagram configuration have no diagrams section', () => {
    const s = snapshotFromText({ 'src/a.ts': 'export const a = 1;' }, 'Head');
    assert(!Object.hasOwn(buildViews(s, s), 'diagrams'));
});

test('CLI prints the overview and one box with revision, links hash and encoder version', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-diagram-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    const write = (p, s) => {
        fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
        fs.writeFileSync(path.join(repo, p), s);
    };
    const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: 'pipe' }).trim();
    const node = (cli, ...a) =>
        spawnSync(process.execPath, [path.resolve(__dirname, '../dist/cli', cli), ...a], { encoding: 'utf8' });
    fs.mkdirSync(repo);
    git('init', '-b', 'main');
    git('config', 'user.name', 'Diagram Test');
    git('config', 'user.email', 'test@localhost');
    write('src/a.ts', "import { b } from './b'; export const a = () => b();");
    write('src/b.ts', 'export function b() { return 1; }');
    write('docs/d.md', '```mermaid\ngraph LR\n  A --> B\n```\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const linksFile = path.join(root, 'd.links.yaml'),
        text = 'diagram: docs/d.md\nboxes:\n  A: { files: [src/a.ts] }\n  B: { files: [src/b.ts] }\n';
    fs.writeFileSync(linksFile, text);
    const out = path.join(root, 'out');
    const review = node('review.js', '--repo', repo, '--links', linksFile, '--out', out);
    assert.equal(review.status, 0, review.stderr);
    const report = out;
    assert.match(node('diagram.js', '--report', report).stdout, /^d\tdocs\/d\.md\t/);
    const box = node('diagram.js', '--report', report, '--diagram', 'd', '--box', 'A');
    assert.equal(box.status, 0, box.stderr);
    const rev = git('rev-parse', 'HEAD').slice(0, 12),
        digest = crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
    assert.equal(
        box.stdout.split('\n')[0],
        `<!-- archlens:diagram id="d" slice="box:A" rev="${rev}" links="sha256:${digest}" encoder="${compactText.version}" -->`,
    );
    assert.match(box.stdout, /- \*\*Arrows out\*\*: A->B uses\?\[\d+\]: src\/a\.ts:1/);
    const overview = node('diagram.js', '--report', report, '--diagram', 'd');
    assert.match(overview.stdout, /- \*\*Backed \(1\/1\)\*\*: A->B uses\?/);
    const missing = node('diagram.js', '--report', report, '--diagram', 'd', '--box', 'Z');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /No box Z in d; boxes: A, B/);
});
