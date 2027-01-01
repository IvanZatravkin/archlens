const test = require('node:test'),
    assert = require('node:assert/strict'),
    fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path'),
    cp = require('node:child_process');
const { readHistory, parseCommitMetadata, parseNameStatus, parseNumstat } = require('../dist/connectors/git-history');
const {
    selectedEvents,
    activityForPaths,
    coChanges,
    intervalChurn,
    chainRenames,
    hypergeometricTail,
    changePartners,
} = require('../dist/workspace/history');
const { compactPartnerText } = require('../dist/workspace/partner-text');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { readReviewGit } = require('../dist/review/snapshot');
const { WorkspaceIndex } = require('../dist/workspace/index');
function git(dir, ...args) {
    return cp
        .execFileSync('git', ['-C', dir, ...args], {
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'Fixture',
                GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
                GIT_COMMITTER_NAME: 'Fixture',
                GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
            },
        })
        .trim();
}
function repo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-history-'));
    git(dir, 'init', '-q');
    return dir;
}
function commit(d, files, msg) {
    for (const [p, s] of Object.entries(files)) {
        const f = path.join(d, p);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        if (s === null) fs.rmSync(f, { force: true });
        else fs.writeFileSync(f, s);
    }
    git(d, 'add', '.');
    git(d, 'commit', '-qm', msg);
    return git(d, 'rev-parse', 'HEAD');
}
test('numstat and names preserve spaces, tabs and rename paths', () => {
    const names = parseNameStatus('M\0a file.ts\0R100\0old.ts\0new\tname.ts\0');
    assert.equal(names[1].path, 'new\tname.ts');
    const n = parseNumstat(['2\t1\ta file.ts', '0\t0\t', 'old.ts', 'new\tname.ts', '-\t-\timg.bin', ''].join('\0'));
    assert.deepEqual(n.get('a file.ts'), { added: 2, removed: 1 });
    assert.deepEqual(n.get('new\tname.ts'), { added: 0, removed: 0 });
    assert.equal(n.get('img.bin').added, null);
});
test('normalizes only Z suffixes in commit dates', () => {
    for (const [date, expected] of [
        ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00+00:00'],
        ['2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00'],
        ['2026-01-01T00:00:00+02:00', '2026-01-01T00:00:00+02:00'],
    ]) {
        assert.deepEqual(parseCommitMetadata(`${date}\0release Z\0`), [expected, 'release Z']);
    }
});
test('net-equal files still record introduction and removal through real Git history', () => {
    const d = repo();
    try {
        const original = 'import {helper} from "./helper"; export function main(){return 1;}';
        const b = commit(
            d,
            { 'main.ts': original, 'helper.ts': 'export function helper(){return 2;}', 'README.md': '# Doc\n' },
            'baseline',
        );
        commit(
            d,
            {
                'main.ts': 'import {helper} from "./helper"; export function main(){return helper();}',
                'README.md': '# Doc\nuse helper\n',
            },
            'temporary connection',
        );
        const h = commit(d, { 'main.ts': original, 'README.md': '# Doc\n' }, 'revert');
        fs.writeFileSync(path.join(d, 'main.ts'), 'DIRTY WORKTREE');
        const history = readHistory(d, b, h, {}, { structural: true });
        assert.equal(history.events.length, 2);
        assert.equal(history.structuralComplete, true);
        assert.ok(
            intervalChurn(history.events).some(
                (x) => x.relation.kind === 'call' && x.relation.target.name === 'helper',
            ),
        );
        const s = activityForPaths(history.events, new Set(['main.ts']));
        assert.equal(s.events, 2);
        assert.ok(s.added > 0 && s.removed > 0);
        const c = coChanges(history.events, new Set(['main.ts'])).find((x) => x.path === 'README.md');
        assert.equal(c.joint, 2);
        assert.equal(c.lift, 1);
        assert.equal(fs.readFileSync(path.join(d, 'main.ts'), 'utf8'), 'DIRTY WORKTREE');
        assert.throws(() => readHistory(d, b, h, {}, { limit: 1 }), /not silently sampled/);
    } finally {
        fs.rmSync(d, { recursive: true, force: true });
    }
});
test('first-parent merges do not count merged branch commits again', () => {
    const d = repo();
    try {
        const b = commit(d, { 'a.txt': 'a' }, 'base'),
            branch = git(d, 'branch', '--show-current');
        git(d, 'checkout', '-qb', 'feature');
        commit(d, { 'b.txt': 'b' }, 'feature one');
        commit(d, { 'b.txt': 'bb' }, 'feature two');
        git(d, 'checkout', '-q', branch);
        git(d, 'merge', '--no-ff', '-qm', 'merge feature', 'feature');
        const h = git(d, 'rev-parse', 'HEAD'),
            history = readHistory(d, b, h);
        assert.equal(history.events.length, 1);
        assert.equal(history.events[0].subject, 'merge feature');
        assert.equal(history.events[0].files[0].path, 'b.txt');
    } finally {
        fs.rmSync(d, { recursive: true, force: true });
    }
});
test('activity counts change units by union and co-change shows support and denominators', () => {
    const file = (p) => ({ path: p, added: 1, removed: 0, status: 'modified' });
    const events = [
        { id: '1', files: [file('a'), file('b')], broad: false },
        { id: '2', files: [file('a'), file('b')], broad: false },
        { id: '3', files: [file('b')], broad: false },
        { id: '4', files: [file('a'), file('b'), file('c')], broad: true },
    ];
    const h = { events },
        selected = selectedEvents(h, { historyFrom: 0, historyTo: 3, includeBroad: false });
    assert.equal(selected.length, 3);
    const c = coChanges(selected, new Set(['a'])).find((x) => x.path === 'b');
    assert.deepEqual([c.joint, c.selectedEvents, c.otherEvents, c.allEvents, c.expected, c.lift], [2, 2, 3, 3, 2, 1]);
    assert.equal(activityForPaths(events, new Set(['a', 'b'])).events, 4);
    assert.equal(activityForPaths(events, new Set(['a', 'b'])).changedFiles, 2);
});
test('range filtering does not modify fixed net endpoints or silently sample events', () => {
    const h = {
        base: 'base',
        head: 'head',
        events: [
            { id: 'a', broad: false },
            { id: 'b', broad: true },
            { id: 'c', broad: false },
        ],
    };
    assert.deepEqual(
        selectedEvents(h, { historyFrom: 1, historyTo: 2, includeBroad: true }).map((e) => e.id),
        ['b', 'c'],
    );
    assert.equal(h.base, 'base');
    assert.equal(h.events.length, 3);
});
test('renames chain to the newest path; a re-added old path stays a separate file', () => {
    const d = repo();
    try {
        const content = 'export function area(r: number) {\n    return r * r;\n}\n',
            reused = 'export const unrelated = [0, 1, 2];\n';
        const b = commit(d, { 'a.ts': content, 'b.ts': '1', 'x.ts': 'export const old = 1;\n' }, 'base');
        commit(d, { 'a.ts': content + '// one\n', 'b.ts': '2', 'x.ts': 'export const old = 2;\n' }, 'edit');
        commit(d, { 'a.ts': null, 'lib/a.ts': content + '// one\n' }, 'move to lib');
        commit(d, { 'lib/a.ts': content + '// two\n', 'b.ts': '3' }, 'edit again');
        commit(d, { 'lib/a.ts': null, 'core/a.ts': content + '// two\n', 'x.ts': null }, 'move to core, drop x');
        commit(d, { 'core/a.ts': content + '// three\n', 'b.ts': '4', 'x.ts': reused }, 'reuse the name x');
        const h = commit(d, { 'x.ts': null, 'y.ts': reused, 'b.ts': '5' }, 'move the new x');
        const history = chainRenames(readHistory(d, b, h));
        assert.equal(history.events[0].files.find((f) => f.recordedPath === 'a.ts')?.path, 'core/a.ts');
        assert.deepEqual(
            new Map(coChanges(history.events, new Set(['b.ts'])).map((c) => [c.path, c.joint])),
            new Map([
                ['core/a.ts', 3],
                ['x.ts', 1],
                ['y.ts', 2],
            ]),
        );
        assert.equal(activityForPaths(history.events, new Set(['core/a.ts'])).events, 5);
        const data = buildViews(readReviewGit(d, b), readReviewGit(d, h));
        data.history = readHistory(d, b, h);
        assert.equal(new WorkspaceIndex(data).byPath.has('lib/a.ts'), false);
    } finally {
        fs.rmSync(d, { recursive: true, force: true });
    }
});
test('chance is the one-sided hypergeometric tail used by Fisher exact test', () => {
    assert.ok(Math.abs(hypergeometricTail(8, 4, 4, 3) - 17 / 70) < 1e-12);
    assert.ok(Math.abs(hypergeometricTail(8, 4, 4, 0) - 1) < 1e-12);
    assert.equal(hypergeometricTail(8, 4, 4, 5), 0);
});
const partnerHead = {
    'src/sel.ts': 'import {dep} from "./dep"; export const s = dep;',
    'src/dep.ts': 'export const dep = 1;',
    'src/user.ts': 'import {s} from "./sel"; export const u = s;',
    'src/lone.ts': 'export const lone = 2;',
    'src/sel.test.ts': 'import {s} from "./sel"; export const t = s;',
    'src/out.generated.ts': 'export const g = 3;',
    'docs/notes.md': '# Notes',
};
const partnerData = buildViews(
    snapshotFromText(
        {
            ...partnerHead,
            'src/sel.ts': 'import {dep} from "./dep"; import {lone} from "./lone"; export const s = dep + lone;',
            'src/gone.ts': 'export const x = 0;',
        },
        'base',
    ),
    snapshotFromText(partnerHead, 'head'),
);
const touch = (id, broad, ...paths) => ({
    id,
    broad,
    files: paths.map((path) => ({ path, added: 1, removed: 0, status: 'modified' })),
});
const partnerEvents = [
    touch('1', false, 'src/sel.ts', 'src/dep.ts', 'src/lone.ts', 'docs/notes.md', 'src/gone.ts'),
    touch('2', false, 'src/sel.ts', 'src/lone.ts', 'src/user.ts'),
    touch('3', false, 'src/sel.ts', 'src/sel.test.ts', 'src/out.generated.ts'),
    touch('4', true, 'src/sel.ts', 'src/wide.ts'),
    touch('5', false, 'src/lone.ts'),
    touch('6', false, 'src/dep.ts'),
    touch('7', false, 'src/user.ts'),
];
partnerData.history = { events: partnerEvents };
const partnerIndex = new WorkspaceIndex(partnerData);
test('partners carry a link check, folds and deletion; unlinked significant partners lead', () => {
    const all = changePartners(partnerIndex, partnerEvents, new Set(['src/sel.ts']), 1);
    assert.deepEqual(
        all.map((p) => [p.path, p.relation, p.fold ?? '', p.deleted]),
        [
            ['src/out.generated.ts', 'none', 'generated', false],
            ['src/lone.ts', 'none', '', false],
            ['docs/notes.md', 'not-analysable', '', false],
            ['src/gone.ts', 'not-analysable', '', true],
            ['src/sel.test.ts', 'direct', 'test', false],
            ['src/wide.ts', 'not-analysable', 'broad', true],
            ['src/dep.ts', 'direct', '', false],
            ['src/user.ts', 'direct', '', false],
        ],
    );
    const strict = changePartners(partnerIndex, partnerEvents, new Set(['src/sel.ts']), 0.6);
    assert.deepEqual(
        strict.filter((p) => !p.significant).map((p) => p.path),
        ['src/lone.ts', 'src/dep.ts', 'src/user.ts'],
    );
    assert.equal(
        strict.findIndex((p) => !p.significant),
        5,
    );
    assert.ok(
        changePartners(partnerIndex, partnerEvents, new Set(['docs/notes.md']), 1).every(
            (p) => p.relation === 'not-analysable',
        ),
    );
});
test('agent text names capture, window and selection, with one row per ranked partner', () => {
    const text = compactPartnerText({
        capture: 'Fixture',
        graph: 'abcdef0123456789',
        window: { first: '1', last: '7', commits: 7, broadIncluded: true },
        selection: 'src/sel.ts',
        cutoff: 1,
        partners: changePartners(partnerIndex, partnerEvents, new Set(['src/sel.ts']), 1),
    }).split('\n');
    assert.equal(
        text[0],
        'co-change src/sel.ts | capture Fixture | graph abcdef01 | window 1..7 7 commits, broad included | cut-off 1',
    );
    assert.equal(text[3], 'src/lone.ts 2/4 3/7 1.17 0.629 none 1,2');
    assert.equal(text[5], 'src/gone.ts 1/4 1/7 1.75 0.571 not-analysable,deleted 1');
    assert.equal(text.length, 9);
    assert.equal(text[8], 'omitted: 0 lower-ranked; folded generated 1, test 1, broad 1');
});

test('reading history starts no program that the analysed repository configures', () => {
    const d = repo();
    try {
        const base = commit(d, { 'a.ts': 'export const a = 0;\n' }, 'base');
        // One made-up signature of each kind Git verifies, each with its own verifying program.
        for (const [n, kind] of ['PGP SIGNATURE', 'SSH SIGNATURE', 'SIGNED MESSAGE'].entries()) {
            commit(d, { 'a.ts': `export const a = ${n + 1};\n` }, kind);
            const signature = `gpgsig -----BEGIN ${kind}-----\n \n AAAA\n -----END ${kind}-----`;
            const signed = git(d, 'cat-file', 'commit', 'HEAD').replace('\n\n', `\n${signature}\n\n`);
            const raw = path.join(d, '.git', 'signed');
            fs.writeFileSync(raw, `${signed}\n`);
            git(d, 'update-ref', 'HEAD', git(d, 'hash-object', '-t', 'commit', '-w', raw));
        }
        const head = git(d, 'rev-parse', 'HEAD');
        const ran = path.join(d, '.git', 'ran');
        // Each reads its input, so that Git, which writes the signed text to it, is not ended by a closed pipe.
        const program = (name) => {
            const file = path.join(d, '.git', `run-${name}`);
            fs.writeFileSync(file, `#!/bin/sh\necho ${name} >> '${ran}'\ncat > /dev/null\n`, { mode: 0o755 });
            return file;
        };
        fs.writeFileSync(path.join(d, '.git', 'signers'), '');
        for (const [key, value] of [
            ['log.showSignature', 'true'],
            ['gpg.program', program('gpg')],
            ['gpg.ssh.program', program('ssh')],
            ['gpg.ssh.allowedSignersFile', path.join(d, '.git', 'signers')],
            ['gpg.x509.program', program('x509')],
            ['diff.external', program('external-diff')],
            ['diff.probe.textconv', program('textconv')],
            ['diff.probe.command', program('diff-command')],
            ['filter.probe.clean', program('clean')],
            ['filter.probe.smudge', program('smudge')],
            ['core.pager', program('pager')],
        ])
            git(d, 'config', key, value);
        fs.writeFileSync(path.join(d, '.git', 'info', 'attributes'), '*.ts diff=probe filter=probe\n');
        const history = readHistory(d, base, head);
        assert.deepEqual(
            history.events.map((event) => event.subject),
            ['PGP SIGNATURE', 'SSH SIGNATURE', 'SIGNED MESSAGE'],
        );
        assert.equal(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '', '', 'programs that ran');
    } finally {
        fs.rmSync(d, { recursive: true, force: true });
    }
});
