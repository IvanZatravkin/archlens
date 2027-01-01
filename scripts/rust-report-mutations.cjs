'use strict';
/**
 * Changes recorded reports by rule and asks both programs. The recorded cases hold only reports someone
 * wrote on purpose; here every authored field meets wrong, missing and unusual values, alone and next to
 * the fields it can occur with. Reads the recording and writes nothing into it.
 *
 *   node scripts/rust-report-mutations.cjs [--seed n] [--count n] [--only <kind>] [--case <id>] [--rows <file>]
 *
 * Strict: the same ok, findings in order, strict counts and model; wherever there is a model, the same
 * pages and text. Where TypeScript throws a TypeError, Rust must fail too, and the texts are listed. A
 * Rust panic or timeout always fails. Exits 1 on any failure, or when an allowed key was never changed.
 *
 * The reviews rust-report-filled.cjs lists are filled in first. For any difference in the model, each
 * program also draws its own, to say whether a user would see it. A change that leaves its report as it
 * was is counted apart too, and not compared.
 *
 * Configurations are changed by rule too, and need a capture each: shader patterns of `wgsl.compose`,
 * around the path of one shader, run through the whole `check` command. `--only configs` runs only these.
 *
 * The changed reports above reach Rust as one line of JSON. Indentation, quoting, tags, duplicate keys and
 * anchors are changed in a fixed list of block YAML reports: exit code and verdict of `check`. They run
 * with seed 1, and `--only blocks` runs only these.
 *
 * Wherever a command stops in both programs, the two first lines of their messages must be equal or one
 * of the `STOP_PAIRS`, and are printed. A command that runs out of time never counts as equal.
 *
 * A few differences are accepted, in the groups of `GROUPS`: by cause, so that everything beside the
 * accepted difference must still be equal. Each run prints how many cases every group accepted;
 * `--groups FILE...` totals the row files of several seeds and fails on a group without a case.
 * `--self-test` shows that another difference beside an accepted one still fails. Today's `check` never
 * ends on some reports and is stopped after a minute. Every changed report has to be counted.
 *
 * Where Rust's `render` refuses a changed report (the replay says so, through the function the command
 * uses), today's must stop because of the field Rust names, or that field must be one of the agreed
 * ones; neither counts as equal. Today stopping where Rust draws fails.
 *
 * The fields `render` needs text in each get every kind of value, through `check` and `render`: the exit
 * code, the findings and whether a page is written. They run with seed 1, and `--only values` runs only these.
 *
 * MUTATE_BIN (archlens-replay), MUTATE_CLI (archlens), MUTATE_TS (checkout with dist/) and
 * MUTATE_RECORDING choose the sides. REPORT_WORKERS (default 3) is how many reports are worked on at
 * once; the changed reports of a seed don't depend on it.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { runInNewContext } = require('node:vm');
const { parseArgs } = require('node:util');
const { compare } = require('./rust-report-parity.cjs');
const { filledCases } = require('./rust-report-filled.cjs');

const TS = path.resolve(process.env.MUTATE_TS || path.join(__dirname, '..'));
const BIN = path.resolve(process.env.MUTATE_BIN || path.join(TS, 'target/release/archlens-replay'));
const CLI = path.resolve(process.env.MUTATE_CLI || path.join(TS, 'target/release/archlens'));
if (!process.env.MUTATE_RECORDING) {
    throw new Error('Set MUTATE_RECORDING to the recorded report-oracle directory.');
}
const RECORDING = path.resolve(process.env.MUTATE_RECORDING);
const dist = (name) => require(path.join(TS, 'dist', name));

const { values: args, positionals } = parseArgs({
    options: {
        seed: { type: 'string', default: '1' },
        count: { type: 'string', default: '900' },
        only: { type: 'string' },
        case: { type: 'string' },
        worker: { type: 'string' },
        filled: { type: 'string' },
        out: { type: 'string' },
        rows: { type: 'string' },
        groups: { type: 'boolean' },
        'self-test': { type: 'boolean' },
    },
    allowPositionals: true,
});

const WORKERS = Number(process.env.REPORT_WORKERS || 3);
if (!Number.isInteger(WORKERS) || WORKERS < 1) throw new Error('REPORT_WORKERS must be a positive whole number');
const SMALL_DATA_BYTES = 2_000_000;
const RUST_TIMEOUT_MS = 60_000;
const TODAY_TIMEOUT_MS = 60_000;

/** The keys check.ts, crates.ts and frame.ts allow for each kind of authored mapping, captions included. */
const KEYS = {
    report: 'title lead note format baseRevision headRevision revision fingerprint types lanes pictures terms also timings outcomes crates frame',
    lane: 'label caption id context anchor',
    picture: 'title empty laneEmpty id side level overview bundle boxes arrows',
    box: 'title sub panel id lane row anchors marker moved inputs outputs zoom',
    arrow: 'label panel convert id from to fromPort toPort group kind channel message anchors marker moved backward',
    type: 'label caption kind definition anchor anchors',
    port: 'caption id name type typeRef mode slot version sourceTag toTag message anchor anchors',
    term: 'term text',
    timings: 'title caption axisLabel unit ticks base head tracks',
    timingSide: 'label run source',
    timingTrack: 'label id lane pid tid thread_name',
    outcomes: 'title caption sources suites gates',
    anchor: 'at file lines match query quote symbol within',
    moved: 'from to',
    crates: 'title caption testUses bands crates edges groups modules uses paths',
    band: 'label members',
    crate: 'id focus caption marker',
    edge: 'from to kind platform marker caption evidence',
    evidence: 'at file line',
    group: 'id label members',
    module: 'id focus caption marker',
    use: 'from to path file line marker caption',
    path: 'side from to through platform features caption',
    frame: 'title caption side source resources steps',
    resource: 'id title format size seeded caption anchor anchors',
    step: 'id title kind guard pass coalesces caption anchor anchors reads writes',
    access: 'resource mode loadOp storeOp slot version caption anchor anchors',
    coalesces: 'anchor anchors caption',
};
for (const kind of Object.keys(KEYS)) KEYS[kind] = KEYS[kind].split(' ');

/** Which kind the mappings below a key are. */
const CHILDREN = {
    report: {
        types: 'type*',
        lanes: 'lane',
        pictures: 'picture',
        terms: 'term',
        timings: 'timings',
        outcomes: 'outcomes',
        crates: 'crates',
        frame: 'frame',
    },
    lane: { anchor: 'anchor' },
    picture: { boxes: 'box', arrows: 'arrow' },
    box: { anchors: 'anchor', inputs: 'port', outputs: 'port', moved: 'moved' },
    arrow: { anchors: 'anchor', moved: 'moved' },
    type: { anchor: 'anchor', anchors: 'anchor' },
    port: { anchor: 'anchor', anchors: 'anchor' },
    timings: { base: 'timingSide', head: 'timingSide', tracks: 'timingTrack' },
    crates: {
        bands: 'band',
        crates: 'crate',
        edges: 'edge',
        groups: 'group',
        modules: 'module',
        uses: 'use',
        paths: 'path',
    },
    edge: { evidence: 'evidence' },
    frame: { resources: 'resource', steps: 'step' },
    resource: { anchor: 'anchor', anchors: 'anchor' },
    step: { anchor: 'anchor', anchors: 'anchor', reads: 'access', writes: 'access', coalesces: 'coalesces' },
    access: { anchor: 'anchor', anchors: 'anchor' },
    coalesces: { anchor: 'anchor', anchors: 'anchor' },
};

const ASTRAL = '\u{1d518}\u{1f600}é';
const VALUES = [0, '', false, null, -1, 1.5, '0', [], {}, 'x'.repeat(10_000), ASTRAL, '__proto__'];
const ID_VALUES = [0, '', '0', false, '__proto__', ASTRAL, 'x'.repeat(10_000), -1, 1.5, null];
const REFERENCES = new Set(
    'lane from to fromPort toPort typeRef channel message zoom overview context group resource version pass members through'.split(
        ' ',
    ),
);

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => structuredClone(v);
/** Sets an own property, `__proto__` included. */
const put = (object, key, value) =>
    Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });

/** Every authored mapping of a document with its kind and the path to it. */
function nodes(doc) {
    const found = [];
    const visit = (value, kind, at) => {
        if (Array.isArray(value)) return value.forEach((item, i) => visit(item, kind, [...at, i]));
        if (!isMap(value)) return;
        if (kind === 'type*') return Object.keys(value).forEach((id) => visit(value[id], 'type', [...at, id]));
        found.push({ kind, at, value });
        for (const [key, child] of Object.entries(CHILDREN[kind] ?? {})) {
            if (Object.hasOwn(value, key)) visit(value[key], child, [...at, key]);
        }
    };
    visit(doc, 'report', []);
    return found;
}
const reach = (doc, at) => at.reduce((v, k) => v?.[k], doc);

/** A small random number source that gives the same run for the same seed. */
function random(seed) {
    let state = seed >>> 0 || 1;
    return (bound) => {
        state ^= state << 13;
        state >>>= 0;
        state ^= state >> 17;
        state ^= state << 5;
        state >>>= 0;
        return state % bound;
    };
}

const manifestCases = () => JSON.parse(fs.readFileSync(path.join(RECORDING, 'manifest.json'), 'utf8')).cases;

/**
 * The recorded small resolve cases whose report TypeScript answers without an error, passing ones first.
 * `filled` maps a case id to the folder holding its filled copy.
 */
function corpus(filled) {
    const { parseReportFile } = dist('report/file');
    const seen = new Set();
    const docs = [];
    for (const { id, seam } of manifestCases()) {
        if (seam !== 'resolve') continue;
        const folder = filled.get(id) ?? RECORDING;
        const item = JSON.parse(fs.readFileSync(path.join(folder, 'cases', `${id}.json`), 'utf8'));
        const blobs = path.join(folder, 'blobs');
        if (fs.statSync(path.join(blobs, item.data)).size > SMALL_DATA_BYTES) continue;
        const expected = JSON.parse(fs.readFileSync(path.join(RECORDING, 'expected', `${id}.json`), 'utf8'));
        const key = createHash('sha256').update(`${item.yaml}\0${item.data}`).digest('hex');
        if (expected.error || seen.has(key)) continue;
        seen.add(key);
        docs.push({
            id,
            item,
            blobs,
            doc: parseReportFile(item.yaml),
            ok: expected.ok,
            model: Boolean(expected.model),
        });
    }
    const rank = (d) => (d.ok ? 0 : d.model ? 1 : 2);
    return docs.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

/** Where each kind occurs, which values each of its keys has had, and one anchor of each document. */
function survey(docs) {
    const at = {};
    const donors = {};
    for (const [d, { doc }] of docs.entries()) {
        for (const node of nodes(doc)) {
            (at[node.kind] ??= []).push({ d, at: node.at });
            for (const [key, value] of Object.entries(node.value))
                (donors[`${node.kind}.${key}`] ??= []).push({ d, value });
        }
    }
    return { at, donors };
}

/**
 * The mutants: `{ id, kind, doc: index, ops }`. An op is `[how, path, key?, value?]`. The list depends on
 * the seed and the recording alone, so every worker and a replay build the same one.
 */
function mutants(docs, seed, count) {
    const { at, donors } = survey(docs);
    const next = random(seed);
    const pick = (list) => list[next(list.length)];
    const out = [];
    const add = (kind, d, ops, note) => {
        const n = out.filter((m) => m.kind === kind).length;
        out.push({ id: `${kind}-${n}`, kind, d, ops, note });
    };
    /** Places of a kind, preferring ones that have (or lack) a key, spread over passing reports. */
    const places = (kind, test) => {
        const all = at[kind] ?? [];
        const wanted = test ? all.filter((p) => test(reach(docs[p.d].doc, p.at), p)) : all;
        const good = wanted.filter((p) => docs[p.d].ok);
        return good.length ? good : wanted;
    };
    const donor = (kind, key, d) => {
        const list = donors[`${kind}.${key}`] ?? [];
        const own = list.filter((x) => x.d === d);
        return list.length ? clone(pick(own.length ? own : list).value) : 'x';
    };
    const anchorOf = (d) => {
        const found = nodes(docs[d].doc).find((n) => n.kind === 'anchor' && n.value.file);
        return clone(found?.value ?? { at: 'head', file: 'missing.ts', lines: '1' });
    };
    const binaryFile = (d) => {
        const data = JSON.parse(fs.readFileSync(path.join(docs[d].blobs, docs[d].item.data), 'utf8'));
        return data.review.head.inventory.find((f) => !(f in data.review.sources.head)) ?? 'image.png';
    };
    const BREAKS = {
        'missing file': (a) => ({ ...a, file: 'no/such-file.ts' }),
        'missing symbol': (a) => ({ at: a.at, file: a.file, symbol: 'NoSuchSymbolAnywhere' }),
        'line 0': (a) => ({ at: a.at, file: a.file, lines: '0' }),
        'end before start': (a) => ({ at: a.at, file: a.file, lines: '9-3' }),
        'beyond the end': (a) => ({ at: a.at, file: a.file, lines: '999999' }),
        'other side': (a) => ({ ...a, at: a.at === 'base' ? 'head' : 'base' }),
        'binary file': (a, d) => ({ at: a.at, file: binaryFile(d), lines: '1' }),
    };
    const breakNames = [...Object.keys(BREAKS), 'one good next to one broken'];
    /** Ops that leave `node` with a broken anchor, whether it takes `anchor`, `anchors` or both. */
    const broken = (kind, p, name) => {
        const node = reach(docs[p.d].doc, p.at);
        const key =
            KEYS[kind].includes('anchor') && (!node.anchors || !KEYS[kind].includes('anchors')) ? 'anchor' : 'anchors';
        const good = clone((key === 'anchor' ? node.anchor : node.anchors?.[0]) ?? anchorOf(p.d));
        const bad = BREAKS[name === 'one good next to one broken' ? 'missing file' : name](good, p.d);
        if (name === 'one good next to one broken') {
            return KEYS[kind].includes('anchors')
                ? [['set', p.at, 'anchors', [good, bad]]]
                : [['set', p.at, 'anchor', bad]];
        }
        return [['set', p.at, key, key === 'anchor' ? bad : [bad]]];
    };

    let turn = seed;
    for (const [kind, keys] of Object.entries(KEYS)) {
        for (const key of keys) {
            const having = places(kind, (node) => Object.hasOwn(node, key));
            const lacking = places(kind, (node) => !Object.hasOwn(node, key));
            if (having.length) {
                const p = pick(having);
                add(kind, p.d, [['remove', p.at, key]], `remove ${key}`);
            }
            if (lacking.length) {
                const p = pick(lacking);
                add(kind, p.d, [['set', p.at, key, donor(kind, key, p.d)]], `add ${key}`);
            }
            for (let i = 0; i < 2; i++) {
                const list = having.length ? having : lacking;
                if (!list.length) continue;
                const p = pick(list);
                const value = VALUES[turn++ % VALUES.length];
                add(kind, p.d, [['set', p.at, key, value]], `${key} = ${JSON.stringify(value).slice(0, 30)}`);
            }
            if (REFERENCES.has(key) && (having.length || lacking.length)) {
                const p = pick(having.length ? having : lacking);
                const node = reach(docs[p.d].doc, p.at);
                const others = nodes(docs[p.d].doc).filter((n) => typeof n.value.id === 'string' && n.kind !== kind);
                for (const value of [
                    'nowhere',
                    String(node.id ?? 'self'),
                    others.length ? pick(others).value.id : 'other',
                ]) {
                    add(
                        kind,
                        p.d,
                        [['set', p.at, key, key === 'members' || key === 'through' ? [value] : value]],
                        `${key} -> ${value.slice(0, 30)}`,
                    );
                }
            }
        }
        // a key nobody allows
        const anywhere = places(kind);
        if (anywhere.length) {
            // two draws, as ever, so that a seed keeps its list; the place is in the second one's report
            pick(anywhere);
            const p = pick(anywhere);
            add(kind, p.d, [['set', p.at, 'width', 1]], 'unknown key');
        }

        // every anchored kind: each break, and each other key of the kind beside a broken anchor
        if (keys.includes('anchor') || keys.includes('anchors')) {
            const anchored = places(kind, (node) => node.anchor || node.anchors);
            for (const name of breakNames) {
                const list = anchored.length ? anchored : anywhere;
                if (!list.length) continue;
                const p = pick(list);
                add(kind, p.d, broken(kind, p, name), `anchor: ${name}`);
            }
            for (const key of keys.filter((k) => k !== 'anchor' && k !== 'anchors')) {
                const having = places(kind, (node) => Object.hasOwn(node, key));
                const list = having.length ? having : anywhere;
                if (!list.length) continue;
                const p = pick(list);
                const name = breakNames[turn++ % breakNames.length];
                const beside = having.length ? [] : [['set', p.at, key, donor(kind, key, p.d)]];
                add(kind, p.d, [...beside, ...broken(kind, p, name)], `${key} beside anchor: ${name}`);
                // with an anchor that is wrong in the plainest way, too
                add(kind, p.d, [...beside, ...broken(kind, p, 'missing file')], `${key} beside anchor: missing file`);
            }
        }
        // ids renamed with every reference to them, duplicated; list entries swapped
        if (keys.includes('id')) {
            const named = places(kind, (node) => typeof node.id === 'string');
            for (const value of ID_VALUES) {
                if (!named.length) break;
                const p = pick(named);
                add(kind, p.d, [['rename', p.at, 'id', value]], `id renamed to ${JSON.stringify(value).slice(0, 30)}`);
            }
        }
        const listed = places(
            kind,
            (_, p) => typeof p.at.at(-1) === 'number' && reach(docs[p.d].doc, p.at.slice(0, -1)).length > 1,
        );
        if (listed.length) {
            const p = pick(listed);
            add(kind, p.d, [['swap', p.at.slice(0, -1)]], 'swap two entries');
        }
        const entry = places(kind, (_, p) => typeof p.at.at(-1) === 'number');
        if (entry.length) {
            const p = pick(entry);
            add(kind, p.d, [['duplicate', p.at]], 'duplicate an entry');
        }
    }
    // the rest of the count: two to four of the single changes above, made to one report
    const singles = out.filter((m) => m.ops.length === 1 && m.ops[0][0] !== 'rename' && m.ops[0][0] !== 'duplicate');
    while (out.length < count && singles.length) {
        const first = pick(singles);
        const same = singles.filter((m) => m.d === first.d);
        const chosen = [first, ...Array.from({ length: 1 + next(3) }, () => pick(same))];
        add(
            first.kind,
            first.d,
            chosen.flatMap((m) => m.ops),
            chosen.map((m) => `${m.kind}: ${m.note}`).join(' + '),
        );
    }
    return out;
}

/** The document with a mutant's changes; a change whose place an earlier one removed is skipped. */
function changed(doc, ops) {
    const out = clone(doc);
    for (const [how, at, key, value] of ops) {
        if (how === 'swap') {
            const list = reach(out, at);
            if (Array.isArray(list) && list.length > 1) [list[0], list[1]] = [list[1], list[0]];
        } else if (how === 'duplicate') {
            const list = reach(out, at.slice(0, -1));
            if (Array.isArray(list) && list[at.at(-1)] !== undefined) list.push(clone(list[at.at(-1)]));
        } else {
            const node = reach(out, at);
            if (!isMap(node)) continue;
            if (how === 'remove') delete node[key];
            else if (how === 'set') put(node, key, clone(value));
            else {
                const old = node[key];
                put(node, key, value);
                for (const { value: other } of nodes(out)) {
                    for (const name of REFERENCES) {
                        const ref = other[name];
                        if (ref === old) put(other, name, value);
                        else if (typeof ref === 'string' && ref.startsWith(`${old}.`))
                            put(other, name, `${value}${ref.slice(old.length)}`);
                        else if (Array.isArray(ref))
                            put(
                                other,
                                name,
                                ref.map((r) => (r === old ? value : r)),
                            );
                    }
                }
            }
        }
    }
    return out;
}

async function checkOptions(encoded) {
    const { parsers, ...options } = encoded;
    const { rust, wgsl, tree_sitter: treeSitter, unavailable } = parsers;
    options.cache = false;
    if (Object.keys(unavailable).length) options.unavailableLanguages = unavailable;
    if (rust) options.rustParser = await dist('rust/modules').getRustParser();
    if (wgsl) options.wgslParser = (await dist('cli/wgsl-loader').getWgslParser()).parser;
    if (treeSitter.length) {
        options.treeSitter = (await dist('cli/tree-sitter-loader').preloadTreeSitterRuntimes(treeSitter)).treeSitter;
    }
    return options;
}

const errorOf = (error) => ({ error: { name: error.constructor.name, message: error.message } });
const json = (value) => JSON.parse(JSON.stringify(value));

function rust(caseBody, blobs, scratch) {
    const file = path.join(scratch, 'case.json');
    const answer = path.join(scratch, 'answer.json');
    fs.writeFileSync(file, JSON.stringify(caseBody));
    const refusal = path.join(scratch, 'answer.refusal.txt');
    fs.rmSync(answer, { force: true });
    fs.rmSync(refusal, { force: true });
    const result = spawnSync(BIN, ['report-cases', '--case', file, '--blobs', blobs, '--out', answer], {
        encoding: 'utf8',
        timeout: RUST_TIMEOUT_MS,
        maxBuffer: 1 << 26,
    });
    if (result.status === 0 && fs.existsSync(answer)) {
        const read = JSON.parse(fs.readFileSync(answer, 'utf8'));
        if (fs.existsSync(refusal)) read.refusal = fs.readFileSync(refusal, 'utf8');
        return read;
    }
    const why = (result.stderr || String(result.error)).trim().split('\n').slice(0, 3).join(' | ').slice(0, 300);
    const kind = /panicked at/.test(why)
        ? 'panic'
        : result.error
          ? 'timeout'
          : `exit ${result.status ?? result.signal}`;
    return { crashed: `${kind}: ${why}` };
}

/** The failure where today stops drawing and Rust gives no error of its own: it draws, or it crashes. */
function pastTodaysStop(rusts) {
    if (rusts.crashed) return { failure: `Rust ${rusts.crashed}` };
    if (!rusts.error) return { failure: 'WRONG PASS: today stops drawing, Rust draws' };
}

/** `{ failure }`, `{ typeError }` (both failed, TypeScript with V8's own text) or `{}`. */
function judge(seam, expected, actual) {
    if (actual.crashed) return { failure: `Rust ${actual.crashed}` };
    if (expected.error && expected.error.name !== 'Error') {
        const text = `${expected.error.name}: ${expected.error.message.slice(0, 100)}`;
        if (!actual.error) return { failure: `TypeScript throws ${text}; Rust answers` };
        return { typeError: `${text} | Rust: ${String(actual.error.message).slice(0, 100)}` };
    }
    const found = compare(seam, expected, actual);
    return found ? { failure: `${found.kind} ${found.detail}` } : {};
}

/** The pages and text TypeScript draws of a model. */
async function drawn(model) {
    try {
        const html = await dist('report/html').renderReportPages(structuredClone(model));
        const txt = dist('report/text').renderReportText(structuredClone(model));
        return { txt, page: html.page, diffs: html.diffs };
    } catch (error) {
        return errorOf(error);
    }
}

/** The field a refusal names: the keys to it, its name as `REFUSED_DRAWN_TODAY` has it, and its value. */
function namedField(doc, refusal) {
    const named = /^(\S+?)(?: \(.*\): (\S+?))? (?:must|is) /.exec(refusal);
    if (!named) return;
    const keys = [named[1], named[2]]
        .filter(Boolean)
        .join('.')
        .split(/[.[\]]+/)
        .filter(Boolean);
    const value = keys.reduce((node, key) => node?.[key], doc);
    const lists = keys.filter((key) => !/^\d+$/.test(key));
    // `types.<name>.label`: the name of a type is not part of the field
    const field = lists[0] === 'types' ? `types.${lists.at(-1)}` : lists.slice(-2).join('.');
    return { keys, field, value };
}

/** Whether the field a refusal names, with the value `doc` holds there, is one of the agreed ones. */
function agreedRefusal(doc, refusal) {
    const named = namedField(doc, refusal);
    return Boolean(named && REFUSED_DRAWN_TODAY[named.field]?.(named.value));
}

/** `doc` with the named field as the unchanged report has it, or a text where that holds none. */
function repaired(doc, original, { keys }) {
    const at = keys.map((key) => (/^\d+$/.test(key) ? Number(key) : key));
    const [parent, key] = [at.slice(0, -1), at.at(-1)];
    const was = reach(original, at);
    const value = key === 'terms' ? [] : typeof was === 'string' ? was : 'repaired';
    const old = reach(doc, at);
    const out = changed(doc, [['set', parent, key, value]]);
    // an id takes back the references that changed with it: those that named it and now hold what it holds
    if (key !== 'id' || old === undefined || typeof was !== 'string') return out;
    const names = (ref, id) => ref === id || (typeof ref === 'string' && ref.startsWith(`${id}.`));
    const together = (ref, before) =>
        names(before, was) &&
        (ref === old || (names(ref, old) && ref.slice(`${old}`.length) === before.slice(was.length)));
    for (const node of nodes(out)) {
        for (const name of REFERENCES) {
            const before = reach(original, [...node.at, name]);
            const ref = node.value[name];
            if (Array.isArray(ref) && Array.isArray(before)) {
                put(
                    node.value,
                    name,
                    ref.map((r, i) => (together(r, before[i]) ? before[i] : r)),
                );
            } else if (together(ref, before)) {
                put(node.value, name, before);
            }
        }
    }
    return out;
}

/**
 * Whether today's `render` stops because of the field Rust names first: with every field Rust names
 * repaired it draws, and with all of them but the first it still stops.
 */
async function stopsForTheNamedField(doc, original, refusal, rustRefuses, todayStops) {
    const first = namedField(doc, refusal);
    if (!first) return false;
    let all = repaired(doc, original, first);
    let others = doc;
    for (let left = 10; left; left--) {
        const next = rustRefuses(all);
        const named = next && namedField(all, next);
        if (!named) break;
        all = repaired(all, original, named);
        others = repaired(others, original, named);
    }
    return !(await todayStops(all)) && (await todayStops(others));
}

/** A report Rust's `render` refuses: `check` is compared as ever, then whether today's draws it. */
async function refused(doc, expected, actual, todayDraws = drawn, cause = async () => true) {
    const verdict = (answer) => ({ ...answer, refusal: undefined, model: Boolean(answer.model) });
    const checked = judge('resolve', json(verdict(expected)), json(verdict(actual)));
    if (checked.failure || checked.typeError) return checked;
    const today = await todayDraws(expected.model);
    const agreed = agreedRefusal(doc, actual.refusal);
    if (today.error) {
        if (agreed || (await cause(actual.refusal))) return { settled: true };
        const stop = `${today.error.name}: ${today.error.message.slice(0, 100)}`;
        return { failure: `unexplained: today stops (${stop}), Rust refuses: ${actual.refusal}` };
    }
    if (agreed) return { groups: [REFUSED], refusal: actual.refusal };
    return { failure: `Rust refuses, today draws: ${actual.refusal}` };
}

/** `today()`, stopped if it runs for too long: a `vm` timeout also ends a loop in code it calls. */
const bounded = (today) => runInNewContext('today()', { today }, { timeout: TODAY_TIMEOUT_MS });

const NUMBER_CAPTION = 'number as caption of a crate edge or use';
const MODEL_TEXT = 'text in the model';
const QUERY_WORDING = "query that isn't valid JSON";
const REFUSED = 'refused by Rust, drawn today';

const hasEmptyList = (key) => (node) => Array.isArray(node[key]) && !node[key].length;
/** Where today's program fails on its own: recognised by the authored value and by how today fails. */
const BUGS = [
    { group: 'today never ends: within []', authored: hasEmptyList('within'), today: (_, never) => never },
    {
        // Today looks for the empty text past the end for ever and throws once its list of places
        // cannot grow further: it either throws or runs past the time limit.
        group: 'today throws: match []',
        authored: hasEmptyList('match'),
        today: ({ error }, never) =>
            never || (error?.name === 'RangeError' && error.message === 'Invalid array length'),
    },
    {
        group: 'today throws: evidence file __proto__',
        authored: (node) => [node.evidence].flat().some((evidence) => evidence?.file === '__proto__'),
        today: ({ error }) =>
            error?.name === 'TypeError' &&
            error.message === 'data.review.sources[side]?.[ev.file]?.split is not a function',
    },
];
const GROUPS = [NUMBER_CAPTION, MODEL_TEXT, QUERY_WORDING, REFUSED, ...BUGS.map((bug) => bug.group)];

const holds = (node, test) =>
    node !== null && typeof node === 'object' && (test(node) || Object.values(node).some((v) => holds(v, test)));

/** The group of a report that today's program fails on, or nothing for any other report. */
function todaysBug(doc, expected, actual, neverEnded) {
    const bug = BUGS.find((b) => b.today(expected, neverEnded) && holds(doc, b.authored));
    if (!bug) return;
    const rejected = actual.error || actual.findings?.some((finding) => finding.level === 'fail');
    return rejected ? { groups: [bug.group] } : { failure: `${bug.group}: Rust ${actual.crashed ?? 'passes'}` };
}

const CRATE_LABEL = /^model\.crates\.picture\.(edges|uses)\.\d+\.label$/;
/** Model fields that today holds as authored and Rust as their text. */
const TEXT_FIELDS =
    /^model\.(title|outcomes\.(title|caption)|timings\.(title|caption|(base|head)\.(label|run))|pictures\.\d+\.(id|title)|panels\.\d+\.timing\.(trackLabel|run)|crates\.title)$/;
const QUERY_PREFIX = 'Steps are not valid JSON: ';

/** The group that accepts `is` for `was` at this place of a resolve answer. */
function groupOf(at, was, is) {
    if (/(^|\.)findings\.\d+\.message$/.test(at))
        return [was, is].every((text) => text?.startsWith?.(QUERY_PREFIX)) && QUERY_WORDING;
    const label = CRATE_LABEL.test(at);
    if (label && typeof was === 'number') return is === String(was) && NUMBER_CAPTION;
    // a `false` label draws nothing in both
    if (label && was === false) return is === '' && MODEL_TEXT;
    return TEXT_FIELDS.test(at) && typeof was !== 'string' && is === String(was) && MODEL_TEXT;
}

/** Rust's answer with every accepted difference taken out, and the groups that accepted one. */
function takeOut(expected, actual) {
    const rest = json(actual);
    const groups = new Set();
    const walk = (today, rust, path) => {
        for (const [key, was] of Object.entries(today)) {
            const at = path ? `${path}.${key}` : key;
            const is = rust[key];
            if (was !== null && typeof was === 'object' && is !== null && typeof is === 'object') walk(was, is, at);
            else if (was !== is) {
                const group = groupOf(at, was, is);
                if (!group) continue;
                groups.add(group);
                rust[key] = was;
            }
        }
    };
    walk(expected, rest, '');
    return { rest, groups };
}

const captions = (doc) => JSON.stringify([doc.crates?.edges, doc.crates?.uses].flat().map((entry) => entry?.caption));
/** Whether a change put a number as a caption of a crate edge or use; a recorded one is never accepted. */
const putsNumberCaption = (recorded, authored) =>
    captions(authored) !== captions(recorded) &&
    [authored.crates?.edges, authored.crates?.uses].flat().some((entry) => typeof entry?.caption === 'number');

/** The groups that explain every difference between two answers and their pages, or nothing. */
async function accepted(expected, actual, todayDraws, rustDraws, numberPut = false) {
    if (expected.error || actual.error || actual.crashed) return;
    const { rest, groups } = takeOut(expected, actual);
    if (!groups.size || (groups.has(NUMBER_CAPTION) && !numberPut)) return;
    if (judge('resolve', expected, rest).failure) return;
    if (expected.model && actual.model) {
        const pages = [await todayDraws(expected.model), await rustDraws(actual.model)];
        if (pages.some(({ page }) => !page)) return;
        if (judge('render', ...pages).failure) return;
    }
    return { groups: [...groups] };
}

/** Both programs on one mutant. */
async function ask(docs, mutant, data, scratch) {
    const { item, doc, blobs } = docs[mutant.d];
    const authored = changed(doc, mutant.ops);
    const yaml = JSON.stringify(authored);
    const options = await checkOptions(item.options);
    let neverEnded = false;
    const todaysAnswer = (text) => {
        try {
            const parsed = dist('report/file').parseReportFile(text);
            const review = structuredClone(data(path.join(blobs, item.data)));
            const { resolveReport } = dist('report/resolve');
            return json(bounded(() => resolveReport(parsed, review, options)));
        } catch (error) {
            neverEnded ||= error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
            return errorOf(error);
        }
    };
    const expected = todaysAnswer(yaml);
    const resolve = (text) =>
        rust({ id: mutant.id, seam: 'resolve', yaml: text, data: item.data, options: item.options }, blobs, scratch);
    const actual = resolve(yaml);
    const draw = (model) => rust({ id: mutant.id, seam: 'render', model }, blobs, scratch);
    const bug = todaysBug(authored, expected, actual, neverEnded);
    if (bug) return bug;
    if (neverEnded) return { failure: `today never ends, Rust ${actual.crashed ?? 'answers'}` };
    // the command refuses only a report it would otherwise draw
    const { refusal, ...answered } = actual;
    if (refusal && actual.model && expected.model) {
        const stops = async (report) => {
            const { model } = todaysAnswer(JSON.stringify(report));
            return !model || Boolean((await drawn(model)).error);
        };
        const refuses = (report) => resolve(JSON.stringify(report)).refusal;
        const cause = (named) => stopsForTheNamedField(authored, doc, named, refuses, stops);
        return refused(authored, expected, actual, drawn, cause);
    }
    if (actual.model && expected.model && (await drawn(expected.model)).error) {
        const past = pastTodaysStop(draw(actual.model));
        if (past) return past;
    }
    const result = judge('resolve', expected, answered);
    const numberPut = putsNumberCaption(doc, authored);
    const group = result.failure && (await accepted(expected, answered, drawn, draw, numberPut));
    if (group) return group;
    if (result.failure && expected.model && actual.model) {
        // a model difference may not reach anything a user reads
        const seen = compare('render', await drawn(expected.model), draw(actual.model));
        return { ...result, visible: seen ? seen.detail.slice(0, 300) : false };
    }
    if (result.failure || !expected.model) return result;
    const today = await drawn(expected.model);
    const pages = draw(expected.model);
    const found = judge('render', today, pages);
    if (!found.failure) return { ...found, rendered: true };
    return { failure: `render: ${found.failure}`, rendered: true };
}

/** Recorded data by file, each read once. */
function reader() {
    const cache = new Map();
    return (file) => {
        if (!cache.has(file)) cache.set(file, JSON.parse(fs.readFileSync(file, 'utf8')));
        return cache.get(file);
    };
}

/** Fails as the mutant does: the same beginning of the failure, so a reduction keeps the same fault. */
const signature = (failure) =>
    failure
        .replace(/\d+/g, 'N')
        .replace(/"[^"]*"|'[^']*'/g, '…')
        .slice(0, 90);

async function reduce(docs, mutant, failure, data, scratch) {
    let current = mutant;
    for (let i = 0; i < current.ops.length && current.ops.length > 1;) {
        const fewer = { ...current, ops: current.ops.filter((_, j) => j !== i) };
        const result = await ask(docs, fewer, data, scratch);
        if (result.failure && signature(result.failure) === signature(failure)) current = fewer;
        else i++;
    }
    return current;
}

function yamlDiff(doc, mutant, scratch) {
    const { stringify } = require(require.resolve('yaml', { paths: [TS] }));
    const short = (text) => text.replace(/x{60,}/g, 'xxx…');
    const [a, b] = ['before.yaml', 'after.yaml'].map((name) => path.join(scratch, name));
    fs.writeFileSync(a, short(stringify(doc)));
    fs.writeFileSync(b, short(stringify(changed(doc, mutant.ops))));
    const diff = spawnSync('diff', ['-U2', a, b], { encoding: 'utf8' }).stdout;
    return diff.split('\n').slice(2, 30).join('\n') || '(no visible change)';
}

const readFilled = (file) => new Map(JSON.parse(fs.readFileSync(file, 'utf8')));

async function worker(index, count, out) {
    const docs = corpus(readFilled(args.filled));
    const all = mutants(docs, Number(args.seed), count);
    const data = reader();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-report-mutation-'));
    try {
        for (const [i, mutant] of all.entries()) {
            if (i % WORKERS !== index || (args.only && mutant.kind !== args.only)) continue;
            const { doc } = docs[mutant.d];
            const same = JSON.stringify(changed(doc, mutant.ops)) === JSON.stringify(doc);
            const result = same ? { unchanged: true } : await ask(docs, mutant, data, scratch);
            const row = { id: mutant.id, ...result };
            if (result.failure) {
                const reduced = await reduce(docs, mutant, result.failure, data, scratch);
                row.note = mutant.note;
                row.recorded = docs[mutant.d].id;
                row.diff = yamlDiff(docs[mutant.d].doc, reduced, scratch);
            }
            fs.appendFileSync(out, `${JSON.stringify(row)}\n`);
        }
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}

/** How often each allowed key of each kind was removed, added or changed; returns the keys never touched. */
function coverage(docs, all) {
    const counts = new Map(
        Object.entries(KEYS).flatMap(([kind, keys]) =>
            keys.map((key) => [`${kind}.${key}`, { removed: 0, added: 0, changed: 0 }]),
        ),
    );
    for (const mutant of all) {
        if (args.only && mutant.kind !== args.only) continue;
        const { doc } = docs[mutant.d];
        const kinds = new Map(nodes(doc).map((n) => [n.at.join('/'), n]));
        for (const [how, at, key] of mutant.ops) {
            const node = at && kinds.get(at.join('/'));
            const entry = node && counts.get(`${node.kind}.${key}`);
            if (!entry) continue;
            if (how === 'remove') entry.removed++;
            else if (Object.hasOwn(node.value, key)) entry.changed++;
            else entry.added++;
        }
    }
    console.log('coverage, removed/added/changed:');
    for (const kind of Object.keys(KEYS)) {
        if (args.only && kind !== args.only) continue;
        const row = KEYS[kind].map((key) => {
            const c = counts.get(`${kind}.${key}`);
            return `${key} ${c.removed}/${c.added}/${c.changed}`;
        });
        console.log(`  ${kind}: ${row.join(', ')}`);
    }
    return [...counts]
        .filter(([name, c]) => !(c.removed + c.added + c.changed) && (!args.only || name.startsWith(`${args.only}.`)))
        .map(([name]) => name);
}

/** A shader that only a pattern of `wgsl.compose` can complete. */
const SHADER = `@group(0) @binding(1) var src: texture_2d<f32>;
@fragment fn fs() -> @location(0) vec4<f32> {
  return fog(textureLoad(src, vec2<i32>(0, 0), 0));
}
`;

/** Ways to write one folder or the file name of `shaders/flow.wgsl`, matching and not. */
const FOLDERS = ['shaders', '*', '**', 'sha*', 'shader?', '{shaders,other}', '{other,}shaders', 'SHADERS', 'other'];
const NAMES = [
    'flow.wgsl',
    '*.wgsl',
    '*',
    '**',
    'flo?.wgsl',
    'f*.wgsl',
    '{flow,other}.wgsl',
    'flow{,_fog}.wgsl',
    'flow{_fog,}.wgsl',
    'flow_{,fog}.wgsl',
    'flow.{wgsl,wesl}',
    'flow.WGSL',
    '.*',
    '*.wesl',
];

/** Syntax minimatch reads that a plain glob reader may not, on the file name unless a folder is named. */
const DIALECT = [
    // classes: a range, negations, a named class
    'shaders/[a-z]low.wgsl',
    'shaders/[0-9]low.wgsl',
    'shaders/[!x]low.wgsl',
    'shaders/[!f]low.wgsl',
    'shaders/[^x]low.wgsl',
    'shaders/[[:alpha:]]low.wgsl',
    'shaders/[[:digit:]]low.wgsl',
    // the groups
    'shaders/@(flow|other).wgsl',
    'shaders/@(other).wgsl',
    'shaders/?(f)low.wgsl',
    'shaders/+(f)low.wgsl',
    'shaders/*(x)flow.wgsl',
    'shaders/!(other).wgsl',
    'shaders/!(flow).wgsl',
    // a backslash
    'shaders/\\flow.wgsl',
    'shaders/flow\\.wgsl',
    'shaders/\\*.wgsl',
    // brace ranges and nested braces
    'shaders/{e..g}low.wgsl',
    'shaders/flow{1..3}.wgsl',
    'shaders/flow{,{1..3}}.wgsl',
    'shaders/{a,{b,flow}}.wgsl',
    'shaders/{a,{b,c}}.wgsl',
    // `${` opens no brace set
    'shaders/${flow}.wgsl',
    'shaders/flow${.wgsl',
    '{shaders,${x}}/flow.wgsl',
    // `.` and `..` parts left after normalising
    '../shaders/flow.wgsl',
    '{.,other}/shaders/flow.wgsl',
    'shaders/{..,.}/flow.wgsl',
    // more than 8 `**`
    `${'**/'.repeat(9)}shaders/flow.wgsl`,
    `${'**/'.repeat(9)}other/flow.wgsl`,
];

/** What Rust alone refuses, with its reason: the three limits of docs/rust-port.md. */
const BEYOND_LIMITS = new Map([
    [`shaders/${'a'.repeat(4100)}`, 'it is longer than 4096 bytes'],
    [`shaders/${'!(a)'.repeat(16)}`, 'its !(…) groups expand to more than 10000 parts'],
    ['shaders/[\u{1f600}f]low.wgsl', 'a character beyond U+FFFF'],
]);

/** Each alternative beside the plain other half, the plain path written other ways, and both halves changed. */
function shaderPatterns() {
    const plain = 'shaders/flow.wgsl';
    const patterns = [
        ...FOLDERS.map((folder) => `${folder}/flow.wgsl`),
        ...NAMES.map((name) => `shaders/${name}`),
        ...['./', '**/', 'x/../'].map((prefix) => `${prefix}${plain}`),
        'shaders//flow.wgsl',
        `${plain}/`,
        'flow.wgsl',
        ...NAMES.map((name, i) => `${FOLDERS[i % FOLDERS.length]}/${name}`),
        ...DIALECT,
        ...BEYOND_LIMITS.keys(),
    ];
    return [...new Set(patterns)];
}

/** What a command says beside its result: progress, timings and the cache. */
const PROGRESS = /: (start|end)$|^Inventoried |^Cache|^Phase timings|^Peak RSS|\t\d+$/;

/** `code` is the signal of a command that ran out of time; `message` the first line of its error. */
const run = (command, argv, env = process.env) =>
    new Promise((resolve) => {
        const child = spawn(command, argv, { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: RUST_TIMEOUT_MS });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text));
        child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text));
        child.on('close', (code, signal) => {
            const message = stderr.split('\n').find((line) => line && !PROGRESS.test(line)) ?? '';
            resolve({ code: code ?? signal, stdout, message });
        });
    });

const timedOut = ({ code }) => typeof code !== 'number';

/** Different messages of the two programs that say the same stop. */
const STOP_PAIRS = [
    {
        // today reads the value and fails inside its engine or its layout; Rust names the field first
        name: "today's own error, Rust names the field",
        same: (today, rust, field, report) =>
            /is not a function|is not iterable|Cannot read properties|JsonImportException|Json to ElkGraph importer|omitted or contradicted/.test(
                today,
            ) &&
            Boolean(field) &&
            namedField(report, rust)?.field === field,
    },
];

/**
 * Whether two programs that both stop say the same, noting the pair in `seen`. `field` and `report` are
 * what the case changed.
 */
function sameStop(seen, today, rust, field, report) {
    if (today.code === 0 || rust.code === 0 || timedOut(today) || timedOut(rust)) return true;
    const equal = today.message === rust.message;
    const pair = equal ? 'equal' : STOP_PAIRS.find((p) => p.same(today.message, rust.message, field, report))?.name;
    if (today.message || rust.message) {
        const lines = `${pair ?? 'NO PAIR'}: today ${today.message.slice(0, 120)} | Rust ${rust.message.slice(0, 120)}`;
        seen.set(lines, (seen.get(lines) ?? 0) + 1);
    }
    return Boolean(pair);
}

function printStops(seen) {
    console.log(`both stop, by first lines (${[...seen.values()].reduce((a, b) => a + b, 0)}):`);
    for (const [lines, count] of [...seen].sort()) console.log(`  ${count}x ${lines}`);
}

/** The two programs' `report` command, with a cache each. */
const commands = (command, argv, cache) =>
    Promise.all(
        [
            [process.execPath, [path.join(TS, 'dist/cli/report.js')]],
            [CLI, ['report']],
        ].map(([program, first], side) =>
            run(
                program,
                [...first, command, ...argv, '--cache', `${cache}-${side}`],
                side === 0 ? { ...process.env, ARCHLENS_ENGINE: 'typescript' } : process.env,
            ),
        ),
    );

/**
 * A report that claims a storage write the shader does not make. Today's command finds that out only
 * where the pattern composes the shader, so a matcher that misses one passes the false claim.
 */
async function configurations(scratch) {
    const repo = path.join(scratch, 'repo');
    fs.mkdirSync(path.join(repo, 'shaders'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'shaders/common.wgsl'), 'fn fog(c: vec4<f32>) -> vec4<f32> { return c; }\n');
    fs.writeFileSync(path.join(repo, 'shaders/flow.wgsl'), SHADER);
    const git = (...argv) => {
        const done = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...argv], {
            encoding: 'utf8',
        });
        if (done.status !== 0) throw new Error(`git ${argv[0]} failed: ${done.stderr || done.error}`);
        return done.stdout.trim();
    };
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'shaders');
    const head = git('rev-parse', 'HEAD');
    const anchors = [{ at: 'head', file: 'shaders/flow.wgsl', lines: '2-4' }];
    const writes = [{ resource: 'src', mode: 'storage-write', slot: '@group(0) @binding(1)' }];
    const frame = {
        title: 'f',
        resources: [{ id: 'src', title: 'src' }],
        steps: [{ id: 's', title: 's', kind: 'render-pass', anchors, writes }],
    };
    const report = path.join(scratch, 'report.yaml');
    fs.writeFileSync(report, JSON.stringify({ format: 'archlens-report/1', title: 't', revision: head, frame }));

    const waiting = shaderPatterns().entries();
    const found = [];
    const stops = new Map();
    // one pattern that composes the shader, so the claim fails, and one that leaves it alone
    const controls = new Map([
        ['shaders/flow.wgsl', 1],
        ['other/flow.wgsl', 0],
    ]);
    let compared = 0;
    let alone = 0;
    const next = async () => {
        for (const [i, pattern] of waiting) {
            const config = path.join(scratch, `${i}.json`);
            const compose = [{ shaders: [pattern], preamble: ['shaders/common.wgsl'] }];
            fs.writeFileSync(config, JSON.stringify({ wgsl: { compose } }));
            const argv = ['--report', report, '--repo', repo, '--head', head, '--config', config];
            const [today, rust] = await commands('check', argv, path.join(scratch, `cache-${i}`));
            const text = ({ stdout }) => stdout.replace(/^Cache: .*$/gm, '');
            compared++;
            const control = controls.get(pattern);
            if (control !== undefined && (today.code !== control || rust.code !== control)) {
                found.push(`${pattern}: control wants exit ${control}, got ${today.code}/${rust.code}`);
            }
            const agree = today.code === rust.code && text(today) === text(rust);
            const limit = BEYOND_LIMITS.get(pattern);
            if (limit !== undefined) {
                const refused =
                    rust.code === 1 && rust.message.includes('cannot be used') && rust.message.includes(limit);
                if (refused && !timedOut(today) && !today.message) alone++;
                else
                    found.push(
                        `${pattern.slice(0, 60)}: Rust alone is to refuse it; exit ${today.code}/${rust.code}; today: ${today.message.slice(0, 120)}; Rust: ${rust.message.slice(0, 200)}`,
                    );
            } else if (!sameStop(stops, today, rust) || !agree || timedOut(today) || timedOut(rust)) {
                const lines = text(today).split('\n');
                const apart = text(rust)
                    .split('\n')
                    .filter((line) => !lines.includes(line));
                found.push(`${pattern}: exit ${today.code}/${rust.code}; Rust: ${apart.slice(0, 3).join(' | ')}`);
            }
        }
    };
    await Promise.all(Array.from({ length: WORKERS }, next));
    console.log(`\nconfigurations: ${compared} shader patterns compared, ${found.length} differ`);
    console.log(`refused by Rust alone, as docs/rust-port.md says: ${alone} of ${BEYOND_LIMITS.size}`);
    printStops(stops);
    for (const line of found.sort()) console.log(`  ${line}`);
    return found.length;
}

/** Stands for a field that is not there at all. */
const ABSENT = Symbol('absent');
const AUTHORED = [null, 0, 3, 1.5, false, true, [], ['a'], {}, { a: 1 }];

/** The ruled fields, each as the change that puts a value there. An id takes its references along. */
const at =
    (...keys) =>
    (report, value) => {
        const node = reach(report, keys.slice(0, -1));
        if (value === ABSENT) delete node[keys.at(-1)];
        else node[keys.at(-1)] = value;
    };
const box = ['pictures', 0, 'boxes', 0];
const FIELDS = {
    title: at('title'),
    lead: at('lead'),
    note: at('note'),
    'terms.text': at('terms', 0, 'text'),
    'types.label': at('types', 'T', 'label'),
    'lanes.id': (report, value) => {
        at('lanes', 0, 'id')(report, value);
        at(...box, 'lane')(report, value);
    },
    'lanes.label': at('lanes', 0, 'label'),
    'lanes.caption': at('lanes', 0, 'caption'),
    'pictures.id': at('pictures', 0, 'id'),
    'boxes.id': (report, value) => {
        const [picture] = report.pictures;
        if (value !== ABSENT) {
            at(...box, 'id')(report, value);
            for (const arrow of picture.arrows) arrow.from = value;
            return;
        }
        // nothing refers to this one, so `check` passes and the report reaches `render`
        const copy = clone(picture.boxes[0]);
        delete copy.id;
        picture.boxes.push(copy);
    },
    // the reference holds a port behind the box's id
    'boxes.id before a port': (report, value) => {
        at(...box, 'id')(report, value);
        const [arrow] = report.pictures[0].arrows;
        arrow.from = `${value}.${arrow.fromPort}`;
        delete arrow.fromPort;
    },
    'boxes.title': at(...box, 'title'),
    'boxes.sub': at(...box, 'sub'),
    'inputs.type': at('pictures', 0, 'boxes', 1, 'inputs', 0, 'type'),
    'inputs.sourceTag': at('pictures', 0, 'boxes', 1, 'inputs', 0, 'sourceTag'),
    'inputs.toTag': at('pictures', 0, 'boxes', 1, 'inputs', 0, 'toTag'),
    'outputs.type': at(...box, 'outputs', 0, 'type'),
    'outputs.sourceTag': at(...box, 'outputs', 0, 'sourceTag'),
    'outputs.toTag': at(...box, 'outputs', 0, 'toTag'),
    'arrows.id': at('pictures', 0, 'arrows', 0, 'id'),
    'timings.axisLabel': at('timings', 'axisLabel'),
    'base.run': at('timings', 'base', 'run'),
    'head.run': at('timings', 'head', 'run'),
    'crates.title': at('crates', 'title'),
    'tracks.label': at('timings', 'tracks', 0, 'label'),
    'crates.caption': at('crates', 'crates', 0, 'caption'),
    'modules.caption': at('crates', 'modules', 0, 'caption'),
    'edges.caption': at('crates', 'edges', 0, 'caption'),
    'uses.caption': at('crates', 'uses', 0, 'caption'),
};
/** Fields that get taken away too: today's `render` stops without them. */
const NEEDED = ['pictures.id', 'boxes.id', 'arrows.id'];

/**
 * Refused by Rust, drawn by today's command on some reports and not on others: always refused. Nothing
 * else may be refused where today writes a page.
 */
const REFUSED_DRAWN_TODAY = {
    title: (v) => Array.isArray(v) && v.length > 0,
    'types.label': (v) => v !== null,
    'lanes.id': (v) => v === null || v === true || typeof v === 'number' || (Array.isArray(v) && !v.length),
    // today's layout takes these for an arrow id on some reports, and reads no type of an unwired port
    'arrows.id': (v) =>
        v === undefined || v === null || v === false || Number.isFinite(v) || (Array.isArray(v) && !v.length),
    'boxes.id': (v) => v === undefined,
    // today writes a list or a mapping here into the page
    'base.run': (v) => v !== null && typeof v === 'object',
    'head.run': (v) => v !== null && typeof v === 'object',
    'inputs.type': (v) => v === null || v === 0 || v === false,
    'outputs.type': (v) => v === null || v === 0 || v === false,
    'inputs.sourceTag': (v) => v === true || (typeof v === 'number' && v !== 0) || isMap(v),
};

/** A repository and a report over it that draws every ruled field. */
function valueRepository(scratch) {
    const repo = path.join(scratch, 'values');
    const write = (file, text) => {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), text);
    };
    const code =
        'export type T = { n: number };\nexport function h(v: T): T {\n  return v;\n}\n' +
        'export function f(): T {\n  return h({ n: 1 });\n}\n';
    write('a.ts', code);
    write('Cargo.toml', '[workspace]\nmembers = ["one", "two"]\n');
    const manifest = (name) => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`;
    write('one/Cargo.toml', `${manifest('one')}[dependencies]\ntwo = { path = "../two" }\n`);
    write('one/src/lib.rs', 'mod m;\n');
    write('one/src/m.rs', 'use two::g;\npub fn k() {\n    g();\n}\n');
    write('two/Cargo.toml', manifest('two'));
    write('two/src/lib.rs', 'pub fn g() {}\n');
    const git = (...argv) => {
        const done = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...argv], {
            encoding: 'utf8',
        });
        if (done.status !== 0) throw new Error(`git ${argv[0]} failed: ${done.stderr || done.error}`);
        return done.stdout.trim();
    };
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'values');
    const head = git('rev-parse', 'HEAD');

    const traces = require(path.join(TS, 'tests/fixtures/report.cjs')).tracePairDocuments();
    const inputs = [];
    for (const [side, trace] of [
        ['base', traces.baseTrace],
        ['head', traces.headTrace],
    ]) {
        for (const event of trace.traceEvents) if (event.args?.file) event.args = { file: 'a.ts', line: 1 };
        const raw = JSON.stringify(trace);
        const file = `traces/${side}.json`;
        fs.mkdirSync(path.join(scratch, 'traces'), { recursive: true });
        fs.writeFileSync(path.join(scratch, file), raw);
        const sha256 = createHash('sha256').update(raw).digest('hex');
        const listed = path.join(scratch, `${side}-inputs.json`);
        fs.writeFileSync(
            listed,
            JSON.stringify({
                schemaVersion: 1,
                revision: head,
                inputs: [{ kind: 'trace-events', path: file, sha256 }],
            }),
        );
        inputs.push(side === 'base' ? '--inputs-base' : '--inputs', listed);
    }

    const argv = ['--repo', repo, '--base', head, '--head', head, ...inputs];
    const cli = path.join(TS, 'dist/cli/report.js');
    const facts = spawnSync(process.execPath, [cli, 'facts', ...argv, '--cache', path.join(scratch, 'value-facts')], {
        encoding: 'utf8',
        env: { ...process.env, ARCHLENS_ENGINE: 'typescript' },
    });
    const fingerprint = /fingerprint: (\S+)/.exec(facts.stdout)?.[1];
    if (!fingerprint) throw new Error(`no fingerprint in facts: ${facts.stderr || facts.error}`);

    const symbol = (name) => [{ at: 'head', file: 'a.ts', symbol: name }];
    const report = {
        fingerprint,
        format: 'archlens-report/1',
        title: 't',
        baseRevision: head,
        headRevision: head,
        lead: 'lead',
        note: 'note',
        terms: [{ term: 'term', text: 'text' }],
        types: { T: { label: 'T', kind: 'ts', anchor: symbol('T')[0] } },
        lanes: [
            { id: 'l', label: 'l', caption: 'c', anchor: symbol('f')[0] },
            { id: 'm', label: 'm', anchor: symbol('h')[0] },
        ],
        pictures: [
            {
                id: 'p',
                side: 'head',
                title: 'p',
                boxes: [
                    {
                        id: 'b',
                        title: 'b',
                        sub: 's',
                        lane: 'l',
                        anchors: symbol('f'),
                        outputs: [{ id: 'o', name: 'T', type: 'T' }],
                    },
                    {
                        id: 'c',
                        title: 'c',
                        lane: 'm',
                        anchors: symbol('h'),
                        inputs: [{ id: 'i', name: 'T', type: 'T' }],
                    },
                ],
                arrows: [
                    {
                        id: 'x',
                        from: 'b',
                        to: 'c',
                        fromPort: 'o',
                        toPort: 'i',
                        kind: 'call',
                        anchors: [{ at: 'head', file: 'a.ts', lines: '6' }],
                    },
                ],
            },
        ],
        timings: {
            title: 'timings',
            axisLabel: 'ms',
            unit: 'ms',
            ticks: [0, 10, 20],
            base: { label: 'before', source: 'traces/base.json' },
            head: { label: 'after', source: 'traces/head.json' },
            tracks: [{ id: 'main', label: 'main', thread_name: 'main' }],
        },
        crates: {
            title: 'crates',
            crates: [{ id: 'one' }, { id: 'two' }],
            modules: [{ id: 'one::m' }],
            edges: [{ from: 'one', to: 'two' }],
            uses: [{ from: 'one::m', to: 'two' }],
        },
    };
    return { report, argv };
}

async function values(scratch) {
    const { report, argv } = valueRepository(scratch);
    const cases = [['nothing changed', null, undefined]];
    for (const field of Object.keys(FIELDS)) {
        for (const value of [...AUTHORED, ...(NEEDED.includes(field) ? [ABSENT] : [])])
            cases.push([field, FIELDS[field], value]);
    }
    const waiting = cases.entries();
    const found = [];
    const listed = [];
    const stops = new Map();
    let base;
    const next = async () => {
        for (const [i, [field, set, value]] of waiting) {
            const changedReport = clone(report);
            set?.(changedReport, value);
            // a label may say after the field where else the report holds the value
            const [named] = field.split(' ');
            const shown = value === ABSENT ? 'absent' : value === undefined ? '' : JSON.stringify(value);
            const file = path.join(scratch, `value-${i}.yaml`);
            fs.writeFileSync(file, JSON.stringify(changedReport));
            const ask = async (command) => {
                const answers = await Promise.all(
                    [
                        [process.execPath, [path.join(TS, 'dist/cli/report.js')]],
                        [CLI, ['report']],
                    ].map(async ([program, first], side) => {
                        const out = path.join(scratch, `value-${i}-${side}`);
                        const answer = await run(
                            program,
                            [
                                ...first,
                                command,
                                ...['--report', file, ...argv],
                                ...(command === 'render' ? ['--out', out] : []),
                                ...['--cache', path.join(scratch, `value-cache-${side}`)],
                            ],
                            side === 0 ? { ...process.env, ARCHLENS_ENGINE: 'typescript' } : process.env,
                        );
                        const text = answer.stdout.replace(/^Cache: .*$/gm, '');
                        const written = (name) =>
                            fs.existsSync(path.join(out, name)) ? fs.readFileSync(path.join(out, name), 'utf8') : '';
                        const [page, txt] = [written('report.html'), written('report.txt')];
                        return { ...answer, text, page, txt };
                    }),
                );
                if (answers.some(timedOut)) found.push(`${command} ${field} ${shown}: out of time`);
                if (!sameStop(stops, ...answers, named, changedReport))
                    found.push(`${command} ${field} ${shown}: the two stop for unlike reasons`);
                return answers;
            };
            const [checked, checkedByRust] = await ask('check');
            if (checked.code !== checkedByRust.code || checked.text !== checkedByRust.text) {
                found.push(`check ${field} ${shown}: exit ${checked.code}/${checkedByRust.code} or findings differ`);
            }
            const [today, rust] = await ask('render');
            if (!set) base = Boolean(today.page && rust.page);
            if (today.code === rust.code && today.page === rust.page && today.txt === rust.txt) continue;
            const refused = today.page && !rust.page && rust.code === 1;
            if (refused && REFUSED_DRAWN_TODAY[named]?.(value)) listed.push(`${field} ${shown}`);
            else
                found.push(
                    `render ${field} ${shown}: exit ${today.code}/${rust.code}, ` +
                        `page ${Boolean(today.page)}/${Boolean(rust.page)}${today.page && rust.page ? ', bytes differ' : ''}`,
                );
        }
    };
    await Promise.all(Array.from({ length: WORKERS }, next));
    // a report neither program draws would agree on everything
    if (!base) found.push('the unchanged report is not drawn by both programs');
    console.log(`\nrefused by Rust, drawn today (${listed.length}): ${listed.sort().join(', ')}`);
    printStops(stops);
    console.log(`values: ${cases.length} reports compared, ${found.length} differ`);
    for (const line of found.sort()) console.log(`  ${line}`);
    return found.length;
}

const BLOCK = `format: archlens-report/1
fingerprint: FINGERPRINT
baseRevision: REVISION
headRevision: REVISION
title: t
lead: lead
note: note
lanes:
  - id: l
    label: l
    anchor: {at: head, file: a.ts, symbol: f}
pictures:
  - id: p
    side: head
    title: p
    boxes:
      - id: b
        title: b
        lane: l
        anchors:
          - at: head
            file: a.ts
            symbol: f
`;
const LANES = BLOCK.slice(BLOCK.indexOf('lanes:'), BLOCK.indexOf('pictures:'));
const LANE = '{id: l, label: l, anchor: {at: head, file: a.ts, symbol: f}}';
const ANCHOR = '    anchor: {at: head, file: a.ts, symbol: f}';

const TAG = (name) => `The tag !!${name} is not supported at line`;
const TAB = 'Tabs are not allowed as indentation at line';
/** `[name, text, replacement, exit code of today's `check`, what Rust alone refuses it with]` on `BLOCK`. */
const BLOCK_CASES = [
    ['nothing changed', 't', 't', 0],
    ['quoted text continued at the top level', 'title: t', 'title: "a\nb"', 1],
    ['single quotes continued at the top level', 'title: t', "title: 'a\nb'", 1],
    ['quoted text continued indented', 'title: t', 'title: "a\n  b"', 0],
    ['a blank line in quoted text', 'title: t', 'title: "a\n\n  b"', 0],
    ["text continued at its key's column", '    title: p', '    title: "long text\n    continues"', 1],
    ["single-quoted text continued at its key's column", '    title: p', "    title: 'long text\n    continues'", 1],
    ['a flow list continued at the left', LANES, `lanes: [\n${LANE}\n]\n`, 1],
    ['a flow list indented', LANES, `lanes: [\n  ${LANE}\n]\n`, 0],
    ['a comment at the left inside brackets', LANES, `lanes: [\n# c\n  ${LANE}\n  ]\n`, 0],
    ['a brace continued at the left', ANCHOR, '    anchor: {at: head,\nfile: a.ts, symbol: f}', 1],
    ["a brace closed at its parent's column", ANCHOR, '    anchor: {at: head,\n      file: a.ts, symbol: f\n    }', 0],
    ['a comment after a value in braces', ANCHOR, '    anchor: {at: head, file: a.ts, symbol: f\n# c\n    }', 1],
    ['a report as a flow mapping', BLOCK, `{${BLOCK.split('\n').slice(0, 5).join(',\n')}}\n`, 0],
    ['a byte order mark', 'format', '\ufeffformat', 0],
    ['a byte order mark before an indented report', BLOCK, `\ufeff${BLOCK.replace(/^(?=.)/gm, '  ')}`, 1],
    ['a tag that is read', 'title: t', 'title: !!str t', 0],
    ['a timestamp tag', 'note: note', 'note: !!timestamp 2024-01-01', 0, TAG('timestamp')],
    ['a set tag', 'note: note', 'note: !!set {a: null}', 0, TAG('set')],
    ['a set tag written out', 'note: note', 'note: !<tag:yaml.org,2002:set> {a: null}', 0, TAG('set')],
    [
        'a set tag through a %TAG handle',
        BLOCK,
        `%TAG !y! tag:yaml.org,2002:\n---\n${BLOCK.replace('note: note', 'note: !y!set {a: null}')}`,
        0,
        TAG('set'),
    ],
    ['a timestamp tag on no date', 'note: note', 'note: !!timestamp soon', 1],
    ['a key twice', 'title: t', 'title: t\ntitle: u', 1],
    ['a key twice in a box', '        lane: l', '        lane: l\n        lane: l', 1],
    ['an anchor nothing uses', 'title: t', 'title: &a t', 0],
    ['an alias', 'title: t\nlead: lead', 'title: &a t\nlead: *a', 1],
    ['a key one column too deep', '    side: head', '     side: head', 1],
    ['a line with only a tab after a value', 'title: t', 'title: t\n\t', 0, TAB],
    ['a tab as indentation', '    side: head', '\tside: head', 1],
    ['a block scalar', 'lead: lead', 'lead: |\n  a\n  b', 0],
    ['a quote that never closes', 'title: t', 'title: "t', 1],
    ['a bracket that never closes', 'title: t', 'title: [t', 1],
    ['an escape there is none of', 'title: t', 'title: "a\\qb"', 1],
    ['a colon inside a plain value', 'lead: lead', 'lead: a: b', 1],
    ['a comment with no space before it', 'title: t', 'title: "t"#c', 1],
];

/** Reports written as block YAML, one text change each: exit code and verdict of `check`. */
async function blocks(scratch) {
    const own = path.join(scratch, 'block-list');
    fs.mkdirSync(own);
    const { report, argv } = valueRepository(own);
    const base = BLOCK.replace('FINGERPRINT', report.fingerprint).replaceAll('REVISION', report.headRevision);
    const fill = (text) => text.replace('FINGERPRINT', report.fingerprint).replaceAll('REVISION', report.headRevision);
    const found = [];
    const stops = new Map();
    const stricter = [];
    const waiting = BLOCK_CASES.entries();
    const next = async () => {
        for (const [i, [name, from, to, code, alone]] of waiting) {
            const text = base.replace(fill(from), () => fill(to));
            if (i && text === base) found.push(`${name}: the change changes nothing`);
            const file = path.join(scratch, `block-${i}.yaml`);
            fs.writeFileSync(file, text);
            const [today, rust] = await commands(
                'check',
                ['--report', file, ...argv],
                path.join(scratch, `block-cache-${i}`),
            );
            const verdict = ({ stdout }) => stdout.split('\n').findLast((line) => /^(PASS|FAIL)\b/.test(line)) ?? '';
            const show = `exit ${today.code}/${rust.code}; today: ${today.message || verdict(today)}; Rust: ${rust.message || verdict(rust)}`;
            if (timedOut(today) || timedOut(rust) || today.code !== code) {
                found.push(`${name}: today is to exit ${code}; ${show}`);
            } else if (alone) {
                if (rust.code === 1 && rust.message.includes(alone)) stricter.push(name);
                else found.push(`${name}: Rust alone is to refuse it, with "${alone}"; ${show}`);
            } else if (rust.code !== code || verdict(rust) !== verdict(today)) {
                found.push(`${name}: ${show}`);
            } else if (today.code !== 0 && (today.message || rust.message)) {
                // two parsers word an error each their own way: printed to be read, not compared
                stops.set(`${name}: today ${today.message.slice(0, 110)} | Rust ${rust.message.slice(0, 110)}`, 1);
            }
        }
    };
    await Promise.all(Array.from({ length: WORKERS }, next));
    console.log(`\nblock YAML: ${BLOCK_CASES.length} reports compared, ${found.length} differ`);
    console.log(`refused by Rust alone, as docs/rust-port.md says (${stricter.length}): ${stricter.sort().join(', ')}`);
    printStops(stops);
    for (const line of found.sort()) console.log(`  ${line}`);
    return found.length;
}

/**
 * Targeted mutations of captured sources, `tsconfig.json`, mixed-type box ID pairs, real YAML
 * values (`.inf`, `.nan`, `-0`), and `--strict` runs that `JSON.stringify` alone cannot produce.
 */
async function hunt(scratch) {
    const git = (repo, ...argv) => {
        const done = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...argv], {
            encoding: 'utf8',
        });
        if (done.status !== 0) throw new Error(`git ${argv[0]} failed: ${done.stderr || done.error}`);
        return done.stdout.trim();
    };
    const makeRepo = (name, files) => {
        const repo = path.join(scratch, name);
        for (const [rel, text] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
            fs.writeFileSync(path.join(repo, rel), text);
        }
        git(repo, 'init', '-q');
        git(repo, 'add', '.');
        git(repo, 'commit', '-qm', name);
        return { repo, rev: git(repo, 'rev-parse', 'HEAD') };
    };
    const factsFp = async (repo, rev, extra = []) => {
        const done = spawnSync(
            process.execPath,
            [
                path.join(TS, 'dist/cli/report.js'),
                'facts',
                '--repo',
                repo,
                '--base',
                rev,
                '--head',
                rev,
                '--cache',
                path.join(scratch, `hunt-facts-${path.basename(repo)}`),
                ...extra,
            ],
            { encoding: 'utf8', env: { ...process.env, ARCHLENS_ENGINE: 'typescript' } },
        );
        const fp = /fingerprint: (\S+)/.exec(done.stdout)?.[1];
        if (!fp) throw new Error(`no fingerprint for ${repo}: ${done.stderr || done.error}`);
        return fp;
    };
    const found = [];
    const checkCase = async (name, repo, rev, yaml, opts = {}) => {
        const file = path.join(scratch, `hunt-${name}.yaml`);
        fs.writeFileSync(file, yaml);
        const argv = ['--report', file, '--repo', repo, '--base', rev, '--head', rev, ...(opts.argv ?? [])];
        if (opts.strict) argv.push('--strict');
        const [today, rust] = await commands('check', argv, path.join(scratch, `hunt-cache-${name}`));
        if (timedOut(today) || timedOut(rust)) {
            found.push(`${name}: timeout`);
            return;
        }
        if (opts.expect === 'rust-fails-colliding-id') {
            if (rust.code !== 1 || !/duplicate id 1/.test(rust.stdout + rust.stderr)) {
                found.push(`${name}: expected Rust to refuse colliding box ids, got exit ${rust.code}`);
            }
            return;
        }
        const findings = (res) => res.stdout.replace(/^Cache: .*$/gm, '').trim();
        const todayText = findings(today);
        const rustText = findings(rust);
        if (today.code !== rust.code || todayText !== rustText) {
            const todayLines = todayText.split('\n');
            const rustLines = rustText.split('\n');
            let diff = '';
            const n = Math.max(todayLines.length, rustLines.length);
            for (let i = 0; i < n; i++) {
                if (todayLines[i] !== rustLines[i]) {
                    diff = `line ${i + 1}: today=${todayLines[i] ?? '<eof>'} | Rust=${rustLines[i] ?? '<eof>'}`;
                    break;
                }
            }
            const verdict = (res) => res.stdout.split('\n').findLast((l) => /^(PASS|FAIL)\b/.test(l)) ?? '';
            found.push(
                `${name}: exit ${today.code}/${rust.code}; today: ${today.message || verdict(today)}; Rust: ${rust.message || verdict(rust)}${diff ? `; ${diff}` : ''}`,
            );
        }
    };

    // R1.1: inferred unresolved types must report unresolved-type under --strict (never verified-ts);
    // plain `any` stays verified across all versions as the counter-case.
    for (const [label, sourceLine, targetLine, extraLine] of [
        [
            'inferred-source-typeof',
            'export interface Source { value: typeof made; }',
            'export interface Target { value: number; }',
            'const made = missingFunction();',
        ],
        [
            'inferred-source-return',
            'export interface Source { value: ReturnType<typeof make>; }',
            'export interface Target { value: number; }',
            'function make() { return missingFunction(); }',
        ],
        [
            'inferred-target-typeof',
            'export interface Source { value: number; }',
            'export interface Target { value: typeof made; }',
            'const made = missingFunction();',
        ],
        [
            'plain-any-counter',
            'export interface Source { value: any; }',
            'export interface Target { value: number; }',
            '',
        ],
    ]) {
        const { repo, rev } = makeRepo(`hunt-r1-1-${label}`, {
            'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
            'src/a.ts':
                `${sourceLine}\n${targetLine}\n` +
                'export function send(s: Source): void { receive(s); }\n' +
                'export function receive(t: Target): void {}\n' +
                `${extraLine}\n`,
        });
        const fp = await factsFp(repo, rev);
        const yaml = `format: archlens-report/1
fingerprint: ${fp}
baseRevision: ${rev}
headRevision: ${rev}
types:
  Source: { kind: ts, anchor: { at: head, file: src/a.ts, lines: "1" } }
  Target: { kind: ts, anchor: { at: head, file: src/a.ts, lines: "2" } }
lanes:
  - { id: l1, label: l1, anchor: { at: head, file: src/a.ts, lines: "3" } }
pictures:
  - id: p1
    side: head
    title: p1
    boxes:
      - { id: b1, title: b1, lane: l1, anchors: [{ at: head, file: src/a.ts, symbol: send }], outputs: [{ id: o, name: out, typeRef: Source }] }
      - { id: b2, title: b2, lane: l1, anchors: [{ at: head, file: src/a.ts, symbol: receive }], inputs: [{ id: i, name: inp, typeRef: Target }] }
    arrows:
      - { id: a1, from: b1.o, to: b2.i, kind: call, anchors: [{ at: head, file: src/a.ts, lines: "3" }] }
`;
        await checkCase(`r1-1-${label}-strict`, repo, rev, yaml, { strict: true });
    }

    // R1.2: colliding numeric and string box ids in one picture (1 vs "1").
    {
        const { repo, rev } = makeRepo('hunt-colliding-ids', {
            'tsconfig.json': '{}',
            'src/a.ts':
                'export function caller() { realTarget(); }\nexport function fakeTarget() {}\nexport function realTarget() {}\n',
        });
        const fp = await factsFp(repo, rev);
        const yaml = `format: archlens-report/1
fingerprint: ${fp}
baseRevision: ${rev}
headRevision: ${rev}
lanes:
  - { id: l1, label: l1, anchor: { at: head, file: src/a.ts, symbol: caller } }
pictures:
  - id: p1
    side: head
    title: p1
    boxes:
      - { id: src, title: src, lane: l1, anchors: [{ at: head, file: src/a.ts, symbol: caller }] }
      - { id: 1, title: fake, lane: l1, anchors: [{ at: head, file: src/a.ts, symbol: fakeTarget }] }
      - { id: "1", title: real, lane: l1, anchors: [{ at: head, file: src/a.ts, symbol: realTarget }] }
    arrows:
      - { id: a1, from: src, to: 1, kind: call, anchors: [{ at: head, file: src/a.ts, lines: "1" }] }
`;
        await checkCase('r1-2-colliding-box-ids', repo, rev, yaml, { expect: 'rust-fails-colliding-id' });
    }

    // R1.4: real YAML values (.inf fails on pre-fix binary; .nan and -0 are finite/non-overflowing counter-cases).
    {
        const { repo, rev } = makeRepo('hunt-yaml-floats', {
            'tsconfig.json': '{}',
            'src/a.ts': 'export const ok = 1;\n',
        });
        const fp = await factsFp(repo, rev);
        for (const [label, lengthVal] of [
            ['inf', '.inf'],
            ['nan', '.nan'],
            ['neg-zero', '-0'],
        ]) {
            const yaml = `format: archlens-report/1
fingerprint: ${fp}
baseRevision: ${rev}
headRevision: ${rev}
note: ${lengthVal}
lanes:
  - { id: l1, label: l1, anchor: { at: head, file: src/a.ts, lines: "1" } }
pictures:
  - id: p1
    side: head
    title: p1
    boxes:
      - id:
          length: ${lengthVal}
        lane: l1
    arrows:
      - id: a1
        from: "[object Object].x"
        to: "[object Object]"
`;
            await checkCase(`r1-4-yaml-${label}`, repo, rev, yaml);
        }
    }

    console.log(`\nhunt mutations: ${found.length} differ`);
    for (const line of found.sort()) console.log(`  ${line}`);
    return found.length;
}

/** How many rows each group accepted; returns the groups that accepted none. */
function printGroups(rows) {
    return GROUPS.filter((group) => {
        const list = rows.filter((r) => r.groups?.includes(group));
        console.log(`  ${list.length}x ${group}${list.length ? ` (e.g. ${list[0].id})` : ''}`);
        return !list.length;
    });
}

function totals(files) {
    const rows = files.flatMap((file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse));
    console.log(`accepted over ${files.length} row files, ${rows.length} rows:`);
    const empty = printGroups(rows);
    if (empty.length) console.log(`no case left in: ${empty.join('; ')}. Remove the group.`);
    process.exitCode = empty.length || !files.length ? 1 : 0;
}

/** For each group: the accepted difference passes, and fails with any other difference beside it. */
async function selfTest() {
    const wrong = [];
    const expect = (name, result, group) => {
        const got = result?.groups?.join() ?? (result?.settled ? 'settled' : undefined);
        if (got !== group) wrong.push(`${name}: expected ${group ?? 'a failure'}, got ${got ?? 'a failure'}`);
    };
    const finding = { level: 'fail', what: 'w', message: `${QUERY_PREFIX}today's words` };
    const picture = (word, width) =>
        `<p>${word}</p><svg class="pic crates-pic" width="${width}"><rect class="clabel-bg" width="${width}"/>` +
        `<text x="${width}">${word}</text></svg>`;
    const pages =
        (page, txt = 't') =>
        async () => ({ page, txt, diffs: 'd' });
    const model = (label, title) => ({
        title,
        outcomes: { title: false },
        crates: { picture: { edges: [{ label }] } },
    });
    const answer = (parts) => ({ ok: false, findings: [finding], ...parts });
    const same = pages(picture('a', 1));
    const others = {
        'another finding': (a) => ({ ...a, findings: [...a.findings, { level: 'warn', what: 'w', message: 'm' }] }),
        'another verdict': (a) => ({ ...a, ok: true }),
        'another level': (a) => ({ ...a, findings: [{ ...a.findings[0], level: 'warn' }] }),
    };
    const cases = [
        {
            group: NUMBER_CAPTION,
            expected: answer({ model: model(-1, 'x') }),
            actual: answer({ model: model('-1', 'x') }),
            today: pages(picture('a', 0)),
        },
        {
            group: MODEL_TEXT,
            expected: answer({ model: { ...model('l', 'x'), outcomes: { title: false } } }),
            actual: answer({ model: { ...model('l', 'x'), outcomes: { title: 'false' } } }),
            today: same,
        },
        {
            group: QUERY_WORDING,
            expected: answer({}),
            actual: answer({ findings: [{ ...finding, message: `${QUERY_PREFIX}Rust's words` }] }),
            today: same,
        },
    ];
    for (const { group, expected, actual, today } of cases) {
        expect(group, await accepted(expected, actual, today, same, true), group);
        for (const [name, change] of Object.entries(others))
            expect(`${group}, ${name}`, await accepted(expected, change(actual), today, same, true));
        if (!expected.model) continue;
        const beside = { ...actual, model: { ...actual.model, title: 'y' } };
        expect(`${group}, another model field`, await accepted(expected, beside, today, same, true));
        for (const [name, rust] of Object.entries({
            'another word in the page': pages(picture('b', 1)),
            'another word in the text': pages(picture('a', 1), 'u'),
        }))
            expect(`${group}, ${name}`, await accepted(expected, actual, today, rust, true));
    }
    const [byNumber] = cases;
    expect(
        `${NUMBER_CAPTION}, no change put it there`,
        await accepted(byNumber.expected, byNumber.actual, byNumber.today, same),
    );
    const caption = (value) => ({ crates: { edges: [{ caption: value }] } });
    for (const [recorded, authored, put] of [
        ['a', -1, true],
        [-1, -1, false],
        [-1, 'a', false],
    ]) {
        if (putsNumberCaption(caption(recorded), caption(authored)) !== put)
            wrong.push(`number caption from ${recorded} to ${authored}: expected ${put}`);
    }
    expect(
        `${MODEL_TEXT}, other text`,
        await accepted(answer({ model: model('l', -1) }), answer({ model: model('l', '-2') }), same, same),
    );

    const doc = { lanes: [{ id: null }] };
    const refusal = 'lanes[0].id must be text, found an empty value; give it as text';
    const held = { ok: true, findings: [], model: {} };
    const stops = async () => ({ error: { name: 'TypeError', message: 'm' } });
    expect(REFUSED, await refused(doc, held, { ...held, refusal }, same), REFUSED);
    expect(`${REFUSED}, today stops`, await refused(doc, held, { ...held, refusal }, stops), 'settled');
    const title = 'title must be text, found the number 2024; put it in quotes';
    const numbered = { title: 2024, lead: 'l' };
    const causes = (todayStops) => () =>
        stopsForTheNamedField(numbered, { title: 't', lead: 'l' }, title, () => undefined, todayStops);
    const forIt = causes(async (report) => typeof report.title !== 'string');
    const forAnother = causes(async () => true);
    const stopped = (cause) => refused(numbered, held, { ...held, refusal: title }, stops, cause);
    expect('today stops for the named field', await stopped(forIt), 'settled');
    expect('today stops for another reason', await stopped(forAnother));
    expect(`${REFUSED}, another verdict`, await refused(doc, held, { ...held, ok: false, refusal }, same));
    expect(`${REFUSED}, another finding`, await refused(doc, held, { ...held, findings: [finding], refusal }, same));
    expect(`${REFUSED}, another field`, await refused({ lanes: [{ id: {} }] }, held, { ...held, refusal }, same));

    const rejects = { findings: [finding] };
    const bugs = [
        [{ anchor: { within: [] } }, {}, true],
        [{ anchor: { match: [] } }, { error: { name: 'RangeError', message: 'Invalid array length' } }],
        [
            { evidence: { file: '__proto__' } },
            { error: { name: 'TypeError', message: 'data.review.sources[side]?.[ev.file]?.split is not a function' } },
        ],
    ];
    for (const [i, [authored, expected, never]] of bugs.entries()) {
        const { group } = BUGS[i];
        expect(group, todaysBug(authored, expected, rejects, never), group);
        expect(`${group}, Rust passes`, todaysBug(authored, expected, { findings: [] }, never));
        expect(`${group}, Rust crashes`, todaysBug(authored, expected, { crashed: 'panic' }, never));
        expect(`${group}, other value`, todaysBug({ anchor: {} }, expected, rejects, never));
        expect(`${group}, today answers`, todaysBug(authored, { error: { name: 'Error', message: 'm' } }, rejects));
    }
    const [within, match] = BUGS;
    const slow = todaysBug(
        { anchor: { match: [] } },
        { error: { name: 'Error', message: 'timed out' } },
        rejects,
        true,
    );
    expect(`${match.group}, out of time`, slow, match.group);
    expect(`${within.group}, a RangeError`, todaysBug({ anchor: { within: [] } }, bugs[1][1], rejects));

    const passes = { findings: [] };
    const matches = { anchor: { match: [] } };
    const late = { error: { name: 'Error', message: 'timed out' } };
    expect(`${match.group}, out of time and Rust passes`, todaysBug(matches, late, passes, true));
    expect('out of time without match []', todaysBug({ anchor: { match: 'm' } }, late, rejects, true));

    // an arrow id today draws: a number is agreed, anything else that isn't text is not
    const arrowRefusal = 'pictures[0].arrows[0] (picture "p"): id must be text, found it; put it in quotes';
    for (const [id, group] of [[1.5, REFUSED], [true], [['a']], [{ a: 1 }]]) {
        const report = { pictures: [{ arrows: [{ id }] }] };
        const result = await refused(report, held, { ...held, refusal: arrowRefusal }, same);
        expect(`arrow id ${JSON.stringify(id)} drawn today`, result, group);
    }

    // a number as model text, with the crate picture laid out apart, passes; another word there does not
    const titled = (title) => answer({ model: { ...model('l', 'x'), crates: { title, picture: { edges: [] } } } });
    for (const [word, group] of [['a', MODEL_TEXT], ['b']]) {
        const result = await accepted(titled(0), titled('0'), same, pages(picture(word, 2)));
        expect(`model text beside crate layout, ${word}`, result, group);
    }

    // a reference that holds `null` on its own is not put down to the id
    const two = (id, own) => ({ pictures: [{ boxes: [{ id }], arrows: [{ from: id, to: own }] }] });
    const kept = repaired(two(null, null), two('sender', 'other'), { keys: ['pictures', '0', 'boxes', '0', 'id'] });
    if (JSON.stringify(kept) !== JSON.stringify(two('sender', null)))
        wrong.push(`repaired null id beside its own null: ${JSON.stringify(kept)}`);

    for (const [name, rusts, failure] of [
        ['today stops, Rust crashes', { crashed: 'panic: no lane' }, 'Rust panic: no lane'],
        ['today stops, Rust draws', { page: 'p' }, 'WRONG PASS: today stops drawing, Rust draws'],
    ]) {
        const got = pastTodaysStop(rusts)?.failure;
        if (got !== failure) wrong.push(`${name}: expected ${failure}, got ${got}`);
    }

    // a `null` id renamed with its references is repaired with them
    const linked = (id) => ({ pictures: [{ boxes: [{ id }], arrows: [{ from: id }] }] });
    const back = repaired(linked(null), linked('sender'), { keys: ['pictures', '0', 'boxes', '0', 'id'] });
    if (JSON.stringify(back) !== JSON.stringify(linked('sender')))
        wrong.push(`repaired null id: ${JSON.stringify(back)}`);
    console.log(`self-test: ${wrong.length} wrong`);
    for (const line of wrong) console.log(`  ${line}`);
    process.exitCode = wrong.length ? 1 : 0;
}

async function main() {
    if (args['self-test']) return selfTest();
    if (args.groups) return totals(positionals);
    const count = Number(args.count);
    if (args.worker !== undefined) return worker(Number(args.worker), count, args.out);
    const started = Date.now();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-report-mutations-'));
    const wants = (name) => !args.case && (!args.only || args.only === name);
    let configured = wants('configs') ? await configurations(scratch) : 0;
    // the same under every seed, so one of them is enough
    if (wants('values') && (args.only || args.seed === '1')) configured += await values(scratch);
    if (wants('blocks') && (args.only || args.seed === '1')) configured += await blocks(scratch);
    if (wants('hunt') && (args.only || args.seed === '1')) configured += await hunt(scratch);
    if (['configs', 'values', 'blocks', 'hunt'].includes(args.only)) {
        fs.rmSync(scratch, { recursive: true, force: true });
        process.exitCode = configured ? 1 : 0;
        return;
    }
    const filled = filledCases(RECORDING, manifestCases(), scratch);
    const filledList = path.join(scratch, 'filled.json');
    fs.writeFileSync(filledList, JSON.stringify([...filled]));
    const docs = corpus(filled);
    const all = mutants(docs, Number(args.seed), count);
    console.log(`seed ${args.seed}: ${all.length} changed reports from ${docs.length} recorded ones`);
    if (args.case) {
        const mutant = all.find((m) => m.id === args.case);
        if (!mutant) throw new Error(`no case ${args.case} with this seed and count`);
        const result = await ask(docs, mutant, reader(), scratch);
        console.log(
            `${mutant.id} (${mutant.note}) from ${docs[mutant.d].id}\n${yamlDiff(docs[mutant.d].doc, mutant, scratch)}`,
        );
        console.log(result);
        fs.rmSync(scratch, { recursive: true, force: true });
        process.exitCode = result.failure ? 1 : 0;
        return;
    }
    const files = await Promise.all(
        Array.from({ length: WORKERS }, (_, i) => {
            const out = path.join(scratch, `${i}.ndjson`);
            fs.writeFileSync(out, '');
            const pass = ['--worker', String(i), '--out', out, '--filled', filledList];
            pass.push('--seed', args.seed, '--count', args.count);
            const child = spawn(process.execPath, [__filename, ...pass, ...(args.only ? ['--only', args.only] : [])], {
                stdio: ['ignore', 'inherit', 'inherit'],
            });
            return new Promise((resolve, reject) =>
                child.on('close', (code) =>
                    code === 0 ? resolve(out) : reject(new Error(`worker ${i} exited ${code}`)),
                ),
            );
        }),
    );
    const rows = files.flatMap((file) =>
        fs
            .readFileSync(file, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l)),
    );
    fs.rmSync(scratch, { recursive: true, force: true });
    // every row, for sorting differences by their cause
    if (args.rows) fs.writeFileSync(args.rows, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    const untouched = coverage(docs, all);
    const tally = (list, key) => list.reduce((m, r) => m.set(key(r), [...(m.get(key(r)) ?? []), r]), new Map());
    const typeErrors = tally(
        rows.filter((r) => r.typeError),
        (r) => r.typeError,
    );
    const tallied = rows.filter((r) => r.groups).length;
    console.log(
        `\nrender refused by Rust, today's stops too: ${rows.filter((r) => r.settled).length}; ` +
            `accepted: ${tallied}; compared in full: ${rows.filter((r) => !r.settled && !r.groups && !r.unchanged).length}; ` +
            `left as they were, not compared: ${rows.filter((r) => r.unchanged).length}`,
    );
    printGroups(rows);
    console.log(`both failed, TypeScript with its engine's own text (${[...typeErrors.values()].flat().length}):`);
    for (const [text, list] of typeErrors) console.log(`  ${list.length}x ${text} (${list[0].id})`);
    const failures = rows.filter((r) => r.failure);
    const groups = [...tally(failures, (r) => signature(r.failure))].sort((a, b) => b[1].length - a[1].length);
    console.log(`failures: ${failures.length} in ${groups.length} groups`);
    for (const [, list] of groups) {
        const [first] = list;
        console.log(`\n=== ${list.length}x, e.g. ${first.id} (${first.note}) from ${first.recorded}`);
        console.log(`    ${first.failure.slice(0, 600)}`);
        if (first.visible !== undefined) {
            const seen = list.filter((r) => r.visible);
            console.log(
                `    a user sees it in ${seen.length} of ${list.length}${seen.length ? `, e.g. ${seen[0].id}: ${seen[0].visible}` : ''}`,
            );
        }
        console.log(
            `    also: ${list
                .slice(1, 8)
                .map((r) => r.id)
                .join(' ')}`,
        );
        console.log(first.diff.replace(/^/gm, '    '));
    }
    console.log(
        `${rows.filter((r) => !r.unchanged).length} compared (${rows.filter((r) => r.rendered).length} also rendered) in ${Math.round((Date.now() - started) / 1000)} s; ` +
            `${failures.length} failures; ${untouched.length} allowed keys never touched${untouched.length ? `: ${untouched.join(' ')}` : ''}`,
    );
    const wanted = all.filter((m) => !args.only || m.kind === args.only).length;
    const counted = new Set(rows.map((r) => r.id)).size;
    if (counted !== wanted) console.log(`${wanted} changed reports, ${counted} of them counted`);
    if (failures.length || configured || untouched.length || !rows.length || counted !== wanted) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
