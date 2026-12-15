// Compares report hunks with `git diff -U0` for each file modified in the last N non-merge commits.
// Usage: node scripts/diff-git-agreement.cjs [rev=HEAD] [count=60] [dist=dist] [extra git diff flags...]
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const [rev = 'HEAD', count = '60', dist = 'dist', ...flags] = process.argv.slice(2);
const { hunksBetween } = require(path.resolve(dist, 'report/hunks'));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
const show = (spec) => {
    try {
        return git('show', spec);
    } catch {
        return undefined;
    }
};

const totals = { commits: 0, files: 0, positions: 0, counts: 0, coarse: 0 };
for (const commit of git('rev-list', '--no-merges', `-${count}`, rev).trim().split('\n')) {
    totals.commits++;
    const out = git('diff', '-M', '-U0', '--no-color', '--diff-filter=M', ...flags, `${commit}^`, commit);
    const files = new Map();
    let cur, header, o, n;
    for (const l of out.split('\n')) {
        if (l.startsWith('diff --git ')) header = true;
        else if (header && l.startsWith('+++ b/')) files.set((cur = l.slice(6)), { add: [], del: [] });
        else if (l.startsWith('@@ ')) {
            header = false;
            const m = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
            o = +m[1];
            n = +m[2];
        } else if (header) continue;
        else if (l[0] === '+') files.get(cur).add.push(n++);
        else if (l[0] === '-') files.get(cur).del.push(o++);
    }
    for (const [file, g] of files) {
        const before = show(`${commit}^:${file}`),
            after = show(`${commit}:${file}`);
        if (before === undefined || after === undefined || before.includes('\0')) continue;
        totals.files++;
        const { hunks, coarse } = hunksBetween(before, after);
        const add = hunks.flatMap((h) => h.added),
            del = hunks.flatMap((h) => h.deleted);
        if (coarse) totals.coarse++;
        if (add.length !== g.add.length || del.length !== g.del.length) {
            totals.counts++;
            console.log(
                `COUNT ${commit.slice(0, 8)} ${file} +${add.length}/${g.add.length} -${del.length}/${g.del.length}`,
            );
        } else if (add.join() !== g.add.join() || del.join() !== g.del.join()) {
            totals.positions++;
            console.log(`POSITION ${commit.slice(0, 8)} ${file}`);
        }
    }
}
console.log(
    `${totals.commits} commits, ${totals.files} modified files: ${totals.positions} differ in positions only, ` +
        `${totals.counts} differ in counts, ${totals.coarse} coarse`,
);
