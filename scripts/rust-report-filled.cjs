'use strict';
/**
 * The cases whose recorded review lacks fields that Rust requires: tests call the bundle assembler
 * without a title or a side label, or write span facts by hand. The product writes all of them.
 * TypeScript reads such a review unchecked and Rust refuses it, so each listed case is compared on a
 * copy with just those fields filled in, once TypeScript has answered the copy as it did the original.
 * The list is closed: any other incomplete review is an unanswered case and fails the comparison.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const EXPECTED = path.join(__dirname, 'rust-report-cases/expected.cjs');

const TITLE = { title: '' };
const LABELS = { 'review.base.label': '', 'review.head.label': '' };
const SPANS = {
    'spans.head.schemaVersion': 1,
    'spans.head.connectorId': 'trace-spans',
    'spans.head.facts.schemaVersion': 1,
    'spans.head.facts.processes': [],
    'spans.head.checks.content': { status: 'ok', kind: 'none', matchedFiles: 0, mappedFiles: 0 },
    'spans.head.checks.presence': 'present',
    'spans.head.checks.schema': 'accepted',
    'spans.head.checks.inputs.0.kind': 'trace-events',
    'spans.head.checks.inputs.0.presence': 'present',
};

/** By seam and test line, which outlive a new recording; case ids do not. */
const FILLS = [
    ['resolve', 'tests/report-disclosure.test.cjs:1466', TITLE],
    ['resolve', 'tests/report-disclosure.test.cjs:1557', TITLE],
    ['resolve', 'tests/report-disclosure.test.cjs:1575', TITLE],
    ['resolve', 'tests/report-wiring-rules.test.cjs:438', SPANS],
    ['facts', 'tests/report-wiring-rules.test.cjs:438', SPANS],
    ['facts', 'tests/report.test.cjs:432', LABELS],
    ['facts', 'tests/report.test.cjs:441', LABELS],
];

/** Adds the fields to the data; a field that is already there means the list is out of date. */
function fill(data, fields, where) {
    for (const [dotted, value] of Object.entries(fields)) {
        const keys = dotted.split('.');
        const last = keys.pop();
        const parent = keys.reduce((object, key) => object?.[key], data);
        if (!parent || Object.hasOwn(parent, last)) throw new Error(`${where}: ${dotted} is not a missing field`);
        parent[last] = value;
    }
}

/**
 * Writes the filled copies under `out`, prints which cases they are, and returns the folder to read
 * each from. A case TypeScript answers differently once filled is left out, so it stays unanswered.
 */
function filledCases(recording, cases, out) {
    const folder = path.join(out, 'filled');
    for (const part of ['cases', 'blobs']) fs.mkdirSync(path.join(folder, part), { recursive: true });
    const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
    const listed = FILLS.map(([seam, origin, fields]) => {
        const found = cases.filter((c) => c.seam === seam && c.origins.includes(origin));
        const where = `${seam} ${origin}`;
        if (found.length !== 1) throw new Error(`${where}: ${found.length} cases, the filled list names exactly one`);
        const { id } = found[0];
        const item = JSON.parse(read(recording, 'cases', `${id}.json`));
        const data = JSON.parse(read(recording, 'blobs', item.data));
        fill(data, fields, where);
        fs.writeFileSync(path.join(folder, 'blobs', `${id}.json`), JSON.stringify(data));
        fs.writeFileSync(path.join(folder, 'cases', `${id}.json`), JSON.stringify({ ...item, data: `${id}.json` }));
        return { id, where };
    });
    const argv = [EXPECTED, folder, ...listed.map((c) => c.id)];
    const answered = spawnSync(process.execPath, argv, { encoding: 'utf8' });
    if (answered.status !== 0) throw new Error(`TypeScript did not answer the filled cases: ${answered.stderr}`);
    console.log(`=== ${listed.length} cases compared with missing required fields filled in`);
    const same = listed.filter(({ id, where }) => {
        const answer = (dir) => read(dir, 'expected', `${id}.json`);
        const equal = answer(folder) === answer(recording);
        console.log(`filled: ${id} (${where})${equal ? '' : ': TypeScript answers the copy differently, not used'}`);
        return equal;
    });
    return new Map(same.map(({ id }) => [id, folder]));
}

module.exports = { filledCases };
