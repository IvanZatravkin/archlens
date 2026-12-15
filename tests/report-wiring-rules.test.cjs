const { test } = require('node:test');
const assert = require('node:assert/strict');

const { canonicalizeArrowEndpoints, selectArrowBundles, worstProof } = require('../dist/report/contract-proof');

function documentWith(boxIds, arrows) {
    return {
        format: 'archlens-report',
        pictures: [
            {
                id: 'wiring',
                boxes: boxIds.map((id) => ({ id, kind: 'box', title: id })),
                arrows,
            },
        ],
    };
}

function arrow(id, from, to, extra = {}) {
    return { id, kind: 'arrow', title: id, from, to, ...extra };
}

test('dotted endpoints canonicalize to box and port without mutating the input', () => {
    const input = documentWith(['cli', 'resolve'], [arrow('a1', 'cli.out', 'resolve.opts')]);
    const snapshot = structuredClone(input);

    const { doc, problems } = canonicalizeArrowEndpoints(input);

    assert.deepEqual(problems, []);
    assert.deepEqual(doc.pictures[0].arrows[0], {
        id: 'a1',
        kind: 'arrow',
        title: 'a1',
        from: 'cli',
        fromPort: 'out',
        to: 'resolve',
        toPort: 'opts',
    });
    assert.deepEqual(input, snapshot);
});

test('a box id containing a dot is kept whole when the endpoint is that box', () => {
    const input = documentWith(['my.box', 'my'], [arrow('a1', 'my.box', 'my.box.port')]);

    const { doc, problems } = canonicalizeArrowEndpoints(input);

    assert.deepEqual(problems, []);
    assert.equal(doc.pictures[0].arrows[0].from, 'my.box');
    assert.equal(doc.pictures[0].arrows[0].fromPort, undefined);
    assert.equal(doc.pictures[0].arrows[0].to, 'my.box');
    assert.equal(doc.pictures[0].arrows[0].toPort, 'port');
});

test('a dotted endpoint beside an explicit port field is reported and left as written', () => {
    const input = documentWith(['cli', 'resolve'], [arrow('a1', 'cli.out', 'resolve', { fromPort: 'out' })]);

    const { doc, problems } = canonicalizeArrowEndpoints(input);

    assert.equal(problems.length, 1);
    assert.equal(problems[0].what, 'wiring/arrow a1');
    assert.equal(doc.pictures[0].arrows[0].from, 'cli.out');
});

test('a dotted endpoint with an empty port after its box is reported', () => {
    const input = documentWith(['cli', 'resolve'], [arrow('a1', 'cli.', 'resolve')]);

    const { doc, problems } = canonicalizeArrowEndpoints(input);

    assert.equal(problems.length, 1);
    assert.equal(problems[0].what, 'wiring/arrow a1');
    assert.equal(doc.pictures[0].arrows[0].from, 'cli.');
    assert.equal(doc.pictures[0].arrows[0].fromPort, undefined);
});

test('an endpoint that no declared box owns is left alone without a problem', () => {
    const input = documentWith(['cli', 'resolve'], [arrow('a1', 'ghost.out', 'resolve')]);

    const { doc, problems } = canonicalizeArrowEndpoints(input);

    assert.deepEqual(problems, []);
    assert.equal(doc.pictures[0].arrows[0].from, 'ghost.out');
    assert.equal(doc.pictures[0].arrows[0].fromPort, undefined);
});

function port(id, direction, name) {
    return { id, direction, name };
}

function box(id, outputs = [], inputs = []) {
    return { id, kind: 'box', title: id, outputs, inputs, refs: [], panelId: id };
}

function wire(id, fromPort, extra = {}) {
    return {
        id,
        kind: 'arrow',
        title: id,
        from: 'cli',
        to: 'resolve',
        fromPort,
        refs: [],
        panelId: id,
        ...extra,
    };
}

const CLI_OUTPUTS = ['alpha', 'beta', 'gamma', 'delta'].map((name, i) => port(`o${i + 1}`, 'output', name));
const BOXES = [box('cli', CLI_OUTPUTS), box('resolve', [], [port('opts', 'input', 'options')])];

test('overview pictures do not bundle a pair of forward arrows', () => {
    const arrows = [wire('w1', 'o1'), wire('w2', 'o2')];

    assert.deepEqual(selectArrowBundles({ level: 'overview' }, arrows, BOXES), []);
});

test('bundle false bundles nothing, even arrows that share a group', () => {
    const arrows = [wire('w1', 'o1', { group: 'cfg' }), wire('w2', 'o2', { group: 'cfg' })];

    assert.deepEqual(selectArrowBundles({ bundle: false }, arrows, BOXES), []);
});

test('bundle true bundles two forward arrows on one pair into one labelled bundle', () => {
    const arrows = [wire('w1', 'o1'), wire('w2', 'o2')];

    const bundles = selectArrowBundles({ bundle: true }, arrows, BOXES);

    assert.equal(bundles.length, 1);
    assert.deepEqual(bundles[0].arrowIds, ['w1', 'w2']);
    assert.deepEqual(bundles[0].portNames, ['alpha', 'beta']);
    assert.equal(bundles[0].label, '2 ports: alpha, beta');
});

test('auto bundles four forward arrows on one pair and truncates the label after three names', () => {
    const arrows = ['o1', 'o2', 'o3', 'o4'].map((p, i) => wire(`w${i + 1}`, p));

    const bundles = selectArrowBundles({ bundle: 'auto' }, arrows, BOXES);

    assert.equal(bundles.length, 1);
    assert.equal(bundles[0].label, '4 ports: alpha, beta, gamma, +1');
});

test('arrows sharing a group bundle from two, labelled with the group', () => {
    const arrows = [wire('w1', 'o1', { group: 'cfg' }), wire('w2', 'o2', { group: 'cfg' })];

    const bundles = selectArrowBundles({}, arrows, BOXES);

    assert.equal(bundles.length, 1);
    assert.deepEqual(bundles[0].arrowIds, ['w1', 'w2']);
    assert.equal(bundles[0].group, 'cfg');
    assert.equal(bundles[0].label, 'cfg · 2 ports: alpha, beta');
});

test('backward arrows are excluded from bundles', () => {
    const arrows = [wire('w1', 'o1', { backward: true }), wire('w2', 'o2'), wire('w3', 'o3'), wire('w4', 'o4')];

    assert.deepEqual(selectArrowBundles({ bundle: 'auto' }, arrows, BOXES), []);
});

test('worstProof returns the most severe verdict of its inputs', () => {
    assert.equal(worstProof(['verified-ts', 'syntactic-rust', 'ir-wgsl', 'fault']), 'fault');
    assert.equal(worstProof(['verified-ts', 'not-checked', 'authored']), 'not-checked');
});
