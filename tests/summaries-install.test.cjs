const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const SUMMARIES_CLI = path.resolve(__dirname, '../dist/cli/summaries.js');
const INSTALL_SH = path.resolve(__dirname, '../tools/folder-summaries/install.sh');
const UNINSTALL_SH = path.resolve(__dirname, '../tools/folder-summaries/uninstall.sh');

function sha256Buffer(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function snapshotTreeHashes(dir, excludeDirAbs) {
    const out = new Map();
    const walk = (cur) => {
        for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const abs = path.join(cur, entry.name);
            if (excludeDirAbs && (abs === excludeDirAbs || abs.startsWith(excludeDirAbs + path.sep))) {
                continue;
            }
            if (entry.isDirectory()) {
                walk(abs);
            } else if (entry.isFile()) {
                const rel = path.relative(dir, abs).split(path.sep).join('/');
                out.set(rel, sha256Buffer(fs.readFileSync(abs)));
            }
        }
    };
    walk(dir);
    return out;
}

function runScript(scriptPath, args) {
    const res = spawnSync('bash', [scriptPath, ...args], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(res.error);
    return res;
}

function runSummariesCli(args) {
    const res = spawnSync(process.execPath, [SUMMARIES_CLI, ...args], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
    return res;
}

function setupRepoWithWorktree(t, { extraFiles = {} } = {}) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-install-test-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));

    const repoDir = path.join(base, 'repo');
    const worktreeDir = path.join(base, 'wt');
    const outDir = path.join(base, 'out');
    fs.mkdirSync(repoDir, { recursive: true });

    const git = (cwd, ...args) =>
        execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

    git(repoDir, 'init', '-b', 'main');
    git(repoDir, 'config', 'user.name', 'ArchLens Test');
    git(repoDir, 'config', 'user.email', 'test@localhost');

    const write = (rel, content) => {
        const abs = path.join(repoDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
    };

    write(
        'package.json',
        JSON.stringify({
            name: 'install-fixture',
            dependencies: { zod: '^3.0.0' },
            scripts: { test: 'node --test' },
        }),
    );
    write('tsconfig.json', '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true}}');
    write('index.ts', 'export const rootEntry = true;\n');

    write('src/both/AGENTS.md', '# Both Agents\nNo trailing newline');
    write('src/both/CLAUDE.md', '# Both Claude\nShould stay untouched.\n');
    write('src/both/mod.ts', 'export function bothFn(): number { return 1; }\n');

    write('src/claude_only/CLAUDE.md', '# Claude Only\n');
    write('src/claude_only/mod.ts', 'export function claudeFn(): number { return 2; }\n');

    write('src/double_nl/CLAUDE.md', '# Double Newline\n\n');
    write('src/double_nl/mod.ts', 'export function doubleNlFn(): number { return 3; }\n');

    write('src/fresh/mod.ts', 'export function freshFn(): number { return 4; }\n');
    for (const [rel, contents] of Object.entries(extraFiles)) write(rel, contents);

    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-qm', 'initial fixture');
    const headSha = git(repoDir, 'rev-parse', 'HEAD');

    runSummariesCli(['--repo', repoDir, '--rev', 'HEAD', '--out', outDir]);

    git(repoDir, 'worktree', 'add', '-b', 'feat/install-check', worktreeDir, 'HEAD');

    const wtGitDir = fs.realpathSync(git(worktreeDir, 'rev-parse', '--path-format=absolute', '--git-dir'));
    const commonDir = fs.realpathSync(git(worktreeDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'));

    return { base, repoDir, worktreeDir, outDir, headSha, wtGitDir, commonDir, git };
}

test('install.sh and uninstall.sh refuse main checkout, revision mismatch, unpinned manifest, and symlinks', (t) => {
    const { base, repoDir, worktreeDir, outDir, git } = setupRepoWithWorktree(t);

    const mainInstall = runScript(INSTALL_SH, [repoDir, outDir]);
    assert.notEqual(mainInstall.status, 0);
    assert.match(mainInstall.stderr, /main checkout/);
    assert.equal(fs.existsSync(path.join(repoDir, 'src/fresh/CLAUDE.md')), false);

    const mainUninstall = runScript(UNINSTALL_SH, [repoDir]);
    assert.notEqual(mainUninstall.status, 0);
    assert.match(mainUninstall.stderr, /main checkout/);

    const staleOut = path.join(base, 'stale-out');
    fs.cpSync(outDir, staleOut, { recursive: true });
    const manifestPath = path.join(staleOut, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.revision = '0'.repeat(40);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const mismatch = runScript(INSTALL_SH, [worktreeDir, staleOut]);
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /does not exactly match worktree HEAD/);
    assert.equal(fs.existsSync(path.join(worktreeDir, 'src/fresh/CLAUDE.md')), false);

    const unpinnedOut = path.join(base, 'unpinned-out');
    fs.cpSync(outDir, unpinnedOut, { recursive: true });
    const unpinnedManifest = JSON.parse(fs.readFileSync(path.join(unpinnedOut, 'manifest.json'), 'utf8'));
    unpinnedManifest.revision = null;
    unpinnedManifest.pinned = false;
    fs.writeFileSync(path.join(unpinnedOut, 'manifest.json'), JSON.stringify(unpinnedManifest));

    const unpinnedRes = runScript(INSTALL_SH, [worktreeDir, unpinnedOut]);
    assert.notEqual(unpinnedRes.status, 0);
    assert.match(unpinnedRes.stderr, /does not exactly match worktree HEAD/);

    const symlinkTarget = path.join(worktreeDir, 'src/fresh/CLAUDE.md');
    fs.symlinkSync('missing-target.md', symlinkTarget);
    const symlinkRes = runScript(INSTALL_SH, [worktreeDir, outDir]);
    assert.notEqual(symlinkRes.status, 0);
    assert.match(symlinkRes.stderr, /symlinked summary file/);
    assert.equal(
        fs.readFileSync(path.join(worktreeDir, 'src/both/AGENTS.md'), 'utf8'),
        '# Both Agents\nNo trailing newline',
        'pre-validation failure must leave all other worktree files untouched',
    );
    fs.unlinkSync(symlinkTarget);
    assert.equal(git(worktreeDir, 'status', '--porcelain'), '');
});

const EMPTY_BLOB_OBJECT = 'objects/e6/9de29bb2d1d6434b8b29ae775ad8c2e48c5391';

function assertCommonDirUnchanged(commonDir, wtGitDir, beforeHashes) {
    const afterHashes = snapshotTreeHashes(commonDir, wtGitDir);
    // `git add -N` writes Git's empty blob object under $COMMON_DIR/objects if no empty file was ever committed.
    if (!beforeHashes.has(EMPTY_BLOB_OBJECT)) {
        afterHashes.delete(EMPTY_BLOB_OBJECT);
    }
    assert.deepEqual(afterHashes, beforeHashes);
}

test('install.sh and uninstall.sh handle precedence, root skip, clean status, untouched COMMON_DIR, byte-exact restore, and second install', (t) => {
    const { base, worktreeDir, outDir, headSha, wtGitDir, commonDir, git } = setupRepoWithWorktree(t);

    const origBothAgents = fs.readFileSync(path.join(worktreeDir, 'src/both/AGENTS.md'));
    const origBothClaude = fs.readFileSync(path.join(worktreeDir, 'src/both/CLAUDE.md'));
    const origClaudeOnly = fs.readFileSync(path.join(worktreeDir, 'src/claude_only/CLAUDE.md'));
    const origDoubleNl = fs.readFileSync(path.join(worktreeDir, 'src/double_nl/CLAUDE.md'));

    const excludePath = path.join(commonDir, 'info/exclude');
    const origExcludeHash = sha256Buffer(fs.readFileSync(excludePath));
    const beforeCommonHashes = snapshotTreeHashes(commonDir, wtGitDir);

    const installRes = runScript(INSTALL_SH, [worktreeDir, outDir]);
    assert.equal(installRes.status, 0, installRes.stderr);

    assert.equal(fs.existsSync(path.join(worktreeDir, 'CLAUDE.md')), false, '_root.md must be skipped');
    assert.equal(fs.existsSync(path.join(worktreeDir, 'AGENTS.md')), false, '_root.md must be skipped');

    const installedBothAgents = fs.readFileSync(path.join(worktreeDir, 'src/both/AGENTS.md'), 'utf8');
    assert.match(installedBothAgents, /<!-- archlens:start -->/);
    assert.match(installedBothAgents, new RegExp(`<!-- archlens:rev:${headSha.slice(0, 12)} -->`));
    assert.deepEqual(
        fs.readFileSync(path.join(worktreeDir, 'src/both/CLAUDE.md')),
        origBothClaude,
        'AGENTS.md must take precedence over CLAUDE.md without modifying CLAUDE.md',
    );

    const installedClaudeOnly = fs.readFileSync(path.join(worktreeDir, 'src/claude_only/CLAUDE.md'), 'utf8');
    assert.match(installedClaudeOnly, /^# Claude Only\n\n<!-- archlens:start -->/);

    const createdFresh = fs.readFileSync(path.join(worktreeDir, 'src/fresh/CLAUDE.md'), 'utf8');
    assert.equal(createdFresh, fs.readFileSync(path.join(outDir, 'src__fresh.md'), 'utf8'));

    assert.equal(git(worktreeDir, 'status', '--porcelain'), '');
    assert.equal(git(worktreeDir, 'diff'), '');
    git(worktreeDir, 'add', '-A');
    assert.equal(git(worktreeDir, 'status', '--porcelain'), '');

    const manifestFile = path.join(wtGitDir, 'archlens-folder-summaries.manifest');
    assert.equal(fs.existsSync(manifestFile), true);
    assert.equal(sha256Buffer(fs.readFileSync(excludePath)), origExcludeHash);
    assertCommonDirUnchanged(commonDir, wtGitDir, beforeCommonHashes);

    const secondInstall = runScript(INSTALL_SH, [worktreeDir, outDir]);
    assert.notEqual(secondInstall.status, 0);
    assert.match(secondInstall.stderr, /already installed/);

    const uninstallRes = runScript(UNINSTALL_SH, [worktreeDir]);
    assert.equal(uninstallRes.status, 0, uninstallRes.stderr);

    assert.deepEqual(fs.readFileSync(path.join(worktreeDir, 'src/both/AGENTS.md')), origBothAgents);
    assert.deepEqual(fs.readFileSync(path.join(worktreeDir, 'src/both/CLAUDE.md')), origBothClaude);
    assert.deepEqual(fs.readFileSync(path.join(worktreeDir, 'src/claude_only/CLAUDE.md')), origClaudeOnly);
    assert.deepEqual(fs.readFileSync(path.join(worktreeDir, 'src/double_nl/CLAUDE.md')), origDoubleNl);
    assert.equal(fs.existsSync(path.join(worktreeDir, 'src/fresh/CLAUDE.md')), false);
    assert.equal(fs.existsSync(manifestFile), false);

    assert.equal(git(worktreeDir, 'status', '--porcelain'), '');
    const lsV = git(worktreeDir, 'ls-files', '-v');
    assert.doesNotMatch(lsV, /^S /m, 'skip-worktree flags must be cleared on uninstall');
    assert.doesNotMatch(lsV, /src\/fresh\/CLAUDE\.md/, 'created file must not remain in index');

    assert.equal(sha256Buffer(fs.readFileSync(excludePath)), origExcludeHash);
    assertCommonDirUnchanged(commonDir, wtGitDir, beforeCommonHashes);

    const orphanDir = path.join(base, 'wt2');
    git(worktreeDir, 'worktree', 'add', '-b', 'feat/already-marked', orphanDir, headSha);
    fs.writeFileSync(
        path.join(orphanDir, 'src/fresh/CLAUDE.md'),
        '# Custom\n<!-- archlens:start -->\n<!-- archlens:end -->\n',
    );
    const markerInstall = runScript(INSTALL_SH, [orphanDir, outDir]);
    assert.notEqual(markerInstall.status, 0);
    assert.match(markerInstall.stderr, /already contains <!-- archlens:start -->/);
});

test('uninstall.sh only edits info/exclude when a legacy marker block for that worktree exists', (t) => {
    const { worktreeDir, outDir, wtGitDir, commonDir } = setupRepoWithWorktree(t);

    const installRes = runScript(INSTALL_SH, [worktreeDir, outDir]);
    assert.equal(installRes.status, 0, installRes.stderr);

    const excludePath = path.join(commonDir, 'info/exclude');
    const worktreeKey = path.basename(wtGitDir);
    const originalExclude = fs.readFileSync(excludePath, 'utf8');
    const legacyInjected = [
        originalExclude.trimEnd(),
        `# archlens-folder-summaries:start:${worktreeKey}`,
        'src/fresh/CLAUDE.md',
        `# archlens-folder-summaries:end:${worktreeKey}`,
        '# archlens-folder-summaries:start:other-worktree',
        'other/CLAUDE.md',
        '# archlens-folder-summaries:end:other-worktree',
        '',
    ].join('\n');
    fs.writeFileSync(excludePath, legacyInjected, 'utf8');

    const uninstallRes = runScript(UNINSTALL_SH, [worktreeDir]);
    assert.equal(uninstallRes.status, 0, uninstallRes.stderr);

    const afterExclude = fs.readFileSync(excludePath, 'utf8');
    assert.doesNotMatch(afterExclude, new RegExp(`archlens-folder-summaries:start:${worktreeKey}`));
    assert.doesNotMatch(afterExclude, /src\/fresh\/CLAUDE\.md/);
    assert.match(afterExclude, /# archlens-folder-summaries:start:other-worktree/);
    assert.match(afterExclude, /other\/CLAUDE\.md/);
});

test('uninstall removes only the generated staged blob for a previously untracked instruction file', (t) => {
    const { worktreeDir, outDir, wtGitDir, git } = setupRepoWithWorktree(t);
    const target = path.join(worktreeDir, 'src/fresh/AGENTS.md');
    const original = Buffer.from('# Local instruction\n');
    fs.writeFileSync(target, original);

    const install = runScript(INSTALL_SH, [worktreeDir, outDir]);
    assert.equal(install.status, 0, install.stderr);
    git(worktreeDir, 'add', '-A');
    const installedOid = git(worktreeDir, 'rev-parse', ':src/fresh/AGENTS.md');
    assert.match(git(worktreeDir, 'show', ':src/fresh/AGENTS.md'), /<!-- archlens:start -->/);
    fs.appendFileSync(target, '# User edit\n');
    git(worktreeDir, 'add', '-A');
    const stagedUserEdit = git(worktreeDir, 'show', ':src/fresh/AGENTS.md');

    const rejected = runScript(UNINSTALL_SH, [worktreeDir]);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /staged user content differs/);
    assert.equal(git(worktreeDir, 'show', ':src/fresh/AGENTS.md'), stagedUserEdit);
    assert.equal(fs.existsSync(path.join(wtGitDir, 'archlens-folder-summaries.manifest')), true);
    git(worktreeDir, 'update-index', '--cacheinfo', `100644,${installedOid},src/fresh/AGENTS.md`);

    const uninstall = runScript(UNINSTALL_SH, [worktreeDir]);
    assert.equal(uninstall.status, 0, uninstall.stderr);
    assert.deepEqual(fs.readFileSync(target), Buffer.concat([original, Buffer.from('# User edit\n')]));
    assert.equal(git(worktreeDir, 'status', '--porcelain'), '?? src/fresh/AGENTS.md');
    assert.equal(fs.existsSync(path.join(wtGitDir, 'archlens-folder-summaries.manifest')), false);
});

test('a failed index update leaves a manifest that can restore and retry the install', (t) => {
    const { worktreeDir, outDir, wtGitDir, git } = setupRepoWithWorktree(t);
    const original = fs.readFileSync(path.join(worktreeDir, 'src/both/AGENTS.md'));
    fs.writeFileSync(path.join(wtGitDir, 'index.lock'), '');
    const failed = runScript(INSTALL_SH, [worktreeDir, outDir]);
    fs.rmSync(path.join(wtGitDir, 'index.lock'));
    assert.notEqual(failed.status, 0);
    assert.equal(fs.existsSync(path.join(wtGitDir, 'archlens-folder-summaries.manifest')), true);
    assert.match(fs.readFileSync(path.join(worktreeDir, 'src/both/AGENTS.md'), 'utf8'), /<!-- archlens:start -->/);

    const cleanup = runScript(UNINSTALL_SH, [worktreeDir]);
    assert.equal(cleanup.status, 0, cleanup.stderr);
    assert.deepEqual(fs.readFileSync(path.join(worktreeDir, 'src/both/AGENTS.md')), original);
    assert.equal(git(worktreeDir, 'status', '--porcelain'), '');

    const retry = runScript(INSTALL_SH, [worktreeDir, outDir]);
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(runScript(UNINSTALL_SH, [worktreeDir]).status, 0);
});

test('bracketed target paths do not match or mutate a glob-like sibling index entry', (t) => {
    const { worktreeDir, outDir, git } = setupRepoWithWorktree(t, {
        extraFiles: {
            'src/[id]/mod.ts': 'export const bracketed = true;\n',
            'src/i/AGENTS.md': '# Sibling\n',
        },
    });
    const target = path.join(worktreeDir, 'src/[id]/AGENTS.md');
    const sibling = path.join(worktreeDir, 'src/i/AGENTS.md');
    fs.writeFileSync(target, '# Bracketed target\n');

    const install = runScript(INSTALL_SH, [worktreeDir, outDir]);
    assert.equal(install.status, 0, install.stderr);
    git(worktreeDir, 'add', '-A');
    assert.match(git(worktreeDir, '--literal-pathspecs', 'ls-files', '-t', '--', 'src/[id]/AGENTS.md'), /^H /);
    assert.match(git(worktreeDir, '--literal-pathspecs', 'ls-files', '-t', '--', 'src/i/AGENTS.md'), /^H /);
    const uninstall = runScript(UNINSTALL_SH, [worktreeDir]);
    assert.equal(uninstall.status, 0, uninstall.stderr);
    assert.equal(fs.readFileSync(target, 'utf8'), '# Bracketed target\n');
    assert.equal(fs.readFileSync(sibling, 'utf8'), '# Sibling\n');
    assert.equal(git(worktreeDir, 'status', '--porcelain'), '?? src/[id]/AGENTS.md');
});

test('clean staged CRLF summary content is removed after Git normalizes it', (t) => {
    const { worktreeDir, outDir, git } = setupRepoWithWorktree(t, {
        extraFiles: { '.gitattributes': '*.md text eol=lf\n' },
    });
    const target = path.join(worktreeDir, 'src/fresh/AGENTS.md');
    const original = Buffer.from('# Local instruction\r\n');
    fs.writeFileSync(target, original);

    assert.equal(runScript(INSTALL_SH, [worktreeDir, outDir]).status, 0);
    git(worktreeDir, 'add', '-A');
    assert.match(git(worktreeDir, 'show', ':src/fresh/AGENTS.md'), /<!-- archlens:start -->/);
    assert.equal(runScript(UNINSTALL_SH, [worktreeDir]).status, 0);
    assert.deepEqual(fs.readFileSync(target), original);
    assert.equal(git(worktreeDir, 'status', '--porcelain'), '?? src/fresh/AGENTS.md');
});

test('install refuses to replace an already tracked instruction file deleted from the worktree', (t) => {
    const { worktreeDir, outDir, wtGitDir, git } = setupRepoWithWorktree(t);
    const target = path.join(worktreeDir, 'src/claude_only/CLAUDE.md');
    const indexed = git(worktreeDir, 'rev-parse', ':src/claude_only/CLAUDE.md');
    fs.rmSync(target);

    const install = runScript(INSTALL_SH, [worktreeDir, outDir]);
    assert.equal(install.status, 2);
    assert.match(install.stderr, /refusing to replace a tracked summary file deleted from the worktree/);
    assert.equal(git(worktreeDir, 'rev-parse', ':src/claude_only/CLAUDE.md'), indexed);
    assert.equal(git(worktreeDir, 'diff', '--cached', '--name-status'), '');
    assert.equal(fs.existsSync(path.join(wtGitDir, 'archlens-folder-summaries.manifest')), false);
    assert.equal(
        fs.readFileSync(path.join(worktreeDir, 'src/both/AGENTS.md'), 'utf8'),
        '# Both Agents\nNo trailing newline',
    );
});

test('uninstall restores non-UTF-8 bytes outside the generated block', (t) => {
    const { worktreeDir, outDir } = setupRepoWithWorktree(t);
    const target = path.join(worktreeDir, 'src/both/AGENTS.md');
    const original = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x0a]);
    fs.writeFileSync(target, original);

    assert.equal(runScript(INSTALL_SH, [worktreeDir, outDir]).status, 0);
    const uninstall = runScript(UNINSTALL_SH, [worktreeDir]);
    assert.equal(uninstall.status, 0, uninstall.stderr);
    assert.deepEqual(fs.readFileSync(target), original);
});

test('incomplete summary markers retain the manifest and can be retried after repair', (t) => {
    const { worktreeDir, outDir, wtGitDir } = setupRepoWithWorktree(t);
    assert.equal(runScript(INSTALL_SH, [worktreeDir, outDir]).status, 0);
    const target = path.join(worktreeDir, 'src/both/AGENTS.md');
    const installed = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, installed.replace('<!-- archlens:end -->', ''));

    const failed = runScript(UNINSTALL_SH, [worktreeDir]);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /incomplete ArchLens marker block/);
    assert.equal(fs.existsSync(path.join(wtGitDir, 'archlens-folder-summaries.manifest')), true);
    assert.match(fs.readFileSync(target, 'utf8'), /<!-- archlens:start -->/);

    fs.writeFileSync(target, fs.readFileSync(target, 'utf8') + '<!-- archlens:end -->\n');
    const retry = runScript(UNINSTALL_SH, [worktreeDir]);
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(fs.existsSync(path.join(wtGitDir, 'archlens-folder-summaries.manifest')), false);
});

test('an incomplete legacy exclude block is left intact with the manifest retained', (t) => {
    const { worktreeDir, outDir, wtGitDir, commonDir } = setupRepoWithWorktree(t);
    assert.equal(runScript(INSTALL_SH, [worktreeDir, outDir]).status, 0);
    const excludePath = path.join(commonDir, 'info/exclude');
    const key = path.basename(wtGitDir);
    const incomplete = [
        '# prior rule',
        `# archlens-folder-summaries:start:${key}`,
        '*.first',
        `# archlens-folder-summaries:end:${key}`,
        `# archlens-folder-summaries:start:${key}`,
        '# later shared rule',
        '*.local',
        '',
    ].join('\n');
    fs.writeFileSync(excludePath, incomplete);

    const failed = runScript(UNINSTALL_SH, [worktreeDir]);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /incomplete legacy exclude block/);
    assert.equal(fs.readFileSync(excludePath, 'utf8'), incomplete);
    assert.equal(fs.existsSync(path.join(wtGitDir, 'archlens-folder-summaries.manifest')), true);
});
