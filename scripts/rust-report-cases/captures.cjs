'use strict';
/**
 * Report cases bound to one captured revision, or to an adjacent pair. Run under the recorder:
 *
 *   node --require ../rust-report-recorder.cjs captures.cjs <plan.json> <head ref> [<base ref>]
 *
 * Analyses the capture once, writes its data, facts and report cases without running a report, and
 * lists the report cases and the rules the capture offers nothing for. expected.cjs answers them.
 *
 * Anchors are picked from the captured bytes by text search, never from a checker's answer. Each rule
 * gets its own small report so one failing rule does not hide the model of another.
 */
const fs = require('node:fs');
const path = require('node:path');

const recorder = require('../rust-report-recorder.cjs');

const dist = (name) => require(path.resolve(__dirname, '../../dist', name));
function inputsDir() {
    if (process.env.ARCHLENS_CAPTURE_INPUTS) return process.env.ARCHLENS_CAPTURE_INPUTS;
    if (process.env.ARCHLENS_SLICE1_NOTES) return path.join(process.env.ARCHLENS_SLICE1_NOTES, 'inputs');
    throw new Error('Set ARCHLENS_CAPTURE_INPUTS or ARCHLENS_SLICE1_NOTES.');
}
const CHANNEL = {
    id: 'events',
    label: 'Events',
    send: { scope: ['**/*.ts'], call: 'emit', keyArg: 0 },
    receive: { scope: ['**/*.ts'], call: 'on', keyArg: 0 },
};
const load = (ref) => JSON.parse(fs.readFileSync(path.join(inputsDir(), `${ref}.json`), 'utf8'));
const isTest = (file) => /(?:^|\/)(?:tests?|fixtures|__tests__)\/|\.test\.|\.d\.ts$/.test(file);
const escapeDollar = (name) => name.replace(/\$/g, '\\$');

function pickers(files) {
    const names = Object.keys(files)
        .filter((file) => !isTest(file))
        .sort();
    const cache = new Map();
    const lines = (file) => {
        if (!cache.has(file)) cache.set(file, files[file].split(/\r?\n/));
        return cache.get(file);
    };
    const lineOf = (file, pattern, from = 0) => {
        const found = lines(file).findIndex((text, i) => i >= from && pattern.test(text));
        return found < 0 ? undefined : found + 1;
    };
    /** A relative named import of `export function X`, and a line in the importer that uses it. */
    function imported(extension, declaration, use) {
        for (const file of names.filter((name) => extension.test(name))) {
            for (const match of files[file].matchAll(/^import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/gm)) {
                const stem = path.posix.join(path.posix.dirname(file), match[2]);
                const target = [stem, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`].find(
                    (p) => files[p] !== undefined,
                );
                if (!target) continue;
                for (const name of match[1]
                    .split(',')
                    .map((part) => part.trim())
                    .filter((part) => /^\w+$/.test(part))) {
                    const to = lineOf(target, declaration(escapeDollar(name)));
                    const from = lineOf(file, use(escapeDollar(name)));
                    if (to && from) return { name, from: { file, line: from }, to: { file: target, line: to } };
                }
            }
        }
    }
    /** A function calling another declared earlier in the same file. */
    function local(extension, declaration) {
        for (const file of names.filter((name) => extension.test(name))) {
            const declared = new Map();
            let caller;
            for (const [i, text] of lines(file).entries()) {
                const match = declaration.exec(text);
                if (match) {
                    caller = { name: match[1], line: i + 1 };
                    declared.set(match[1], i + 1);
                    continue;
                }
                for (const [name, line] of declared) {
                    if (!caller || name === caller.name || !new RegExp(`(?<![\\w.])${name}\\(`).test(text)) continue;
                    return { name, from: { file, line: i + 1 }, to: { file, line } };
                }
            }
        }
    }
    function first(pattern, extension) {
        for (const file of names.filter((name) => extension.test(name))) {
            const line = lineOf(file, pattern);
            if (line) return { file, line };
        }
    }
    function channel() {
        const receivers = new Map();
        for (const file of names.filter((name) => name.endsWith('.ts'))) {
            for (const [i, text] of lines(file).entries()) {
                const match = /\.on\(\s*['"]([^'"]+)['"]/.exec(text);
                if (match && !receivers.has(match[1])) receivers.set(match[1], { file, line: i + 1 });
            }
        }
        for (const file of names.filter((name) => name.endsWith('.ts'))) {
            for (const [i, text] of lines(file).entries()) {
                const match = /\.emit\(\s*['"]([^'"]+)['"]/.exec(text);
                if (match && receivers.has(match[1])) {
                    return { key: match[1], from: { file, line: i + 1 }, to: receivers.get(match[1]) };
                }
            }
        }
    }
    function types() {
        const found = [];
        for (const file of names.filter((name) => /\.tsx?$/.test(name))) {
            const line = lineOf(file, /^export\s+interface\s+\w+[^{]*\{/);
            if (line) found.push({ file, line, name: /interface\s+(\w+)/.exec(lines(file)[line - 1])[1] });
            if (found.length === 2) return found;
        }
    }
    return {
        names,
        call: imported(
            /\.tsx?$/,
            (name) => new RegExp(`^export\\s+(?:async\\s+)?function\\s+${name}\\b`),
            (name) => new RegExp(`^(?!import).*(?<![\\w.])${name}\\(`),
        ),
        render: imported(
            /\.tsx$/,
            (name) => new RegExp(`^export\\s+(?:default\\s+)?(?:function|const)\\s+${name}\\b`),
            (name) => new RegExp(`<${name}[\\s/>]`),
        ),
        rust: local(/\.rs$/, /^\s*(?:pub(?:\([\w ]+\))?\s+)?(?:async\s+)?fn\s+(\w+)/),
        python: local(/\.py$/, /^\s*(?:async\s+)?def\s+(\w+)/),
        channel: channel(),
        types: types(),
        any: first(/\S/, /\.(?:ts|rs|py)$/),
    };
}

/** The smallest report around one arrow between two anchored boxes. */
function arrowReport(head, from, to, arrow, extra = {}) {
    const anchor = ({ file, line }) => ({ at: 'head', file, lines: String(line) });
    const box = (id, spot, row) => ({ id, title: id, lane: 'code', row, anchors: [anchor(spot)] });
    return {
        ...head,
        lanes: [{ id: 'code', label: 'Code', anchor: anchor(from) }],
        pictures: [
            {
                id: 'captured',
                side: 'head',
                title: 'Captured',
                boxes: [box('caller', from, 0), box('callee', to, 1)],
                arrows: [{ id: 'wire', from: 'caller', to: 'callee', anchors: [anchor(from)], ...arrow }],
            },
        ],
        ...extra,
    };
}

function typed(head, [a, b], destination) {
    const anchor = ({ file, line }) => ({ at: 'head', file, lines: String(line) });
    const doc = arrowReport(head, a, b, { kind: 'call' });
    doc.types = {
        Origin: { label: a.name, kind: 'ts', anchor: anchor(a) },
        Destination: { label: destination.name, kind: 'ts', anchor: anchor(destination) },
    };
    const [caller, callee] = doc.pictures[0].boxes;
    caller.outputs = [{ id: 'send', name: 'Sent', typeRef: 'Origin' }];
    callee.inputs = [{ id: 'receive', name: 'Received', typeRef: 'Destination' }];
    Object.assign(doc.pictures[0].arrows[0], { from: 'caller.send', to: 'callee.receive' });
    return doc;
}

const RULES = [
    'call',
    'render',
    'rust-call',
    'python-call',
    'return',
    'channel',
    'type',
    'message',
    'marker',
    'quote',
    'crate',
];

/** `[passing, failing]` documents per rule the capture offers an anchor for. */
function documents(data, facts, head, spots) {
    const out = {};
    const arrows = (name, spot, kind, extra) => {
        if (!spot) return;
        out[name] = [
            arrowReport(head, spot.from, spot.to, { kind, ...extra }),
            arrowReport(head, spot.to, spot.from, { kind, ...extra }),
        ];
    };
    arrows('call', spots.call, 'call');
    arrows('render', spots.render, 'render');
    arrows('rust-call', spots.rust, 'call');
    arrows('python-call', spots.python, 'call');
    if (spots.call) {
        out.return = [
            arrowReport(head, spots.call.to, spots.call.from, { kind: 'return' }),
            arrowReport(head, spots.call.from, spots.call.to, { kind: 'return' }),
        ];
    }
    if (spots.channel) {
        const { from, to } = spots.channel;
        out.channel = [
            arrowReport(head, from, to, { kind: 'channel', channel: CHANNEL.id }),
            arrowReport(head, from, to, { kind: 'channel', channel: 'undeclared' }),
        ];
    }
    if (spots.types) {
        const [a, b] = spots.types;
        out.type = [typed(head, spots.types, a), typed(head, spots.types, b)];
    }
    const message = facts.side.head.messages.find((m) => m.send && m.receive);
    if (message) {
        const at = (loc) => ({ file: loc.file, line: loc.line });
        const report = (alias) => {
            const doc = arrowReport(head, at(message.send), at(message.receive), { kind: 'message', message: alias });
            doc.lanes = [
                { id: 'code', label: 'Sender', context: message.from, anchor: doc.lanes[0].anchor },
                { id: 'peer', label: 'Receiver', context: message.to, anchor: doc.pictures[0].boxes[1].anchors[0] },
            ];
            doc.pictures[0].boxes[1].lane = 'peer';
            delete doc.pictures[0].arrows[0].anchors;
            return doc;
        };
        out.message = [report(message.alias), report('m999999')];
    }
    if (spots.any) {
        const changed = facts.changed.find((c) => c.status === 'added' && spots.names.includes(c.file));
        const marked = (spot, marker, quote) => {
            const doc = arrowReport(head, spot, spot, { kind: 'call' });
            doc.pictures[0].arrows = [];
            Object.assign(doc.pictures[0].boxes[0], marker ? { marker } : {});
            if (quote) doc.pictures[0].boxes[0].anchors[0].quote = quote;
            doc.pictures[0].boxes.length = 1;
            return doc;
        };
        out.marker = [
            changed ? marked({ file: changed.file, line: 1 }, 'added') : marked(spots.any),
            marked(spots.any, 'added'),
        ];
        out.quote = [marked(spots.any), marked(spots.any, undefined, 'text that is nowhere in the capture')];
    }
    const rust = data.rust?.head;
    if (rust?.edges.length) {
        const edge = rust.edges.find((e) => e.dependencyKind === 'normal') ?? rust.edges[0];
        const crates = (to) => ({
            ...head,
            crates: {
                title: 'Captured crates',
                crates: [{ id: edge.from }, { id: edge.to }],
                edges: [{ from: edge.from, to, ...(edge.platform ? { platform: edge.platform } : {}) }],
            },
        });
        out.crate = [crates(edge.to), crates(edge.from)];
    }
    return out;
}

async function build(planFile, headRef, baseRef) {
    const head = load(headRef);
    const base = baseRef ? load(baseRef) : head;
    const config = { ...head.config, channels: [CHANNEL] };
    const data = await dist('review/assemble').assembleReviewBundle(
        base.snapshot,
        baseRef ? head.snapshot : base.snapshot,
        {
            config,
            renames: {},
            title: `capture ${headRef}`,
        },
    );
    const reportFacts = dist('report/facts');
    const facts = reportFacts.reportFacts(data);
    reportFacts.renderFactsText(facts, {});

    const revisions = baseRef
        ? { baseRevision: base.snapshot.revision, headRevision: head.snapshot.revision }
        : { revision: head.snapshot.revision };
    const header = {
        format: 'archlens-report/1',
        ...revisions,
        fingerprint: data.review.fingerprint,
        title: 'Capture',
    };
    const spots = pickers(head.snapshot.files);
    const wants = (name) => Object.keys(head.snapshot.files).some((file) => file.endsWith(name));
    const parsers = {
        rust: wants('.rs'),
        wgsl: wants('.wgsl'),
        tree_sitter: spots.python ? ['python'] : [],
        unavailable: {},
    };
    const written = documents(data, facts, header, spots);
    const cases = Object.entries(written).flatMap(([rule, variants]) =>
        variants.flatMap((doc, i) =>
            [false, true].map((strict) => ({
                name: `${headRef} ${rule} ${i ? 'failing' : 'passing'}${strict ? ' strict' : ''}`,
                rule,
                id: recorder.addResolveCase(doc, data, { parsers, channels: config.channels, strict }),
            })),
        ),
    );
    const absent = RULES.filter((rule) => !written[rule]);
    fs.writeFileSync(planFile, JSON.stringify({ cases, absent }));
    console.log(`${headRef}: ${cases.length} report cases`);
}

build(...process.argv.slice(2)).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
