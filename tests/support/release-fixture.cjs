const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync, spawnSync } = require('node:child_process');

const VERIFY_RELEASE_PATH = path.join(__dirname, '../../scripts/verify-release.cjs');

function writeTreeFile(root, file, text) {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
}

function buildTar(entries) {
    const blocks = [];
    for (const entry of entries) {
        const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content || '', 'utf8');
        const header = Buffer.alloc(512, 0);
        const isDir = entry.type === 'dir';
        const name = isDir && !entry.name.endsWith('/') ? entry.name + '/' : entry.name;
        header.write(name.slice(0, 99), 0, 'utf8');
        header.write((isDir ? '0000755' : '0000644') + '\0', 100, 'ascii');
        header.write('0001750\0', 108, 'ascii');
        header.write('0001750\0', 116, 'ascii');
        header.write((isDir ? 0 : data.length).toString(8).padStart(11, '0') + '\0', 124, 'ascii');
        header.write('14571234567\0', 136, 'ascii');
        header.fill(0x20, 148, 156);
        header.write(entry.typeflag || (isDir ? '5' : entry.type === 'symlink' ? '2' : '0'), 156, 'ascii');
        if (entry.linkname) header.write(entry.linkname.slice(0, 99), 157, 'utf8');
        header.write('ustar\0', 257, 'ascii');
        header.write('00', 263, 'ascii');
        header.write((entry.uname || 'arch-engine').slice(0, 31), 265, 'utf8');
        header.write((entry.gname || 'arch-engine').slice(0, 31), 297, 'utf8');
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += header[i];
        header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
        blocks.push(header);
        if (!isDir && entry.type !== 'symlink' && data.length > 0) {
            blocks.push(data);
            const rem = data.length % 512;
            if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
        }
    }
    blocks.push(Buffer.alloc(1024, 0));
    return Buffer.concat(blocks);
}

function buildTarGz(entries) {
    return zlib.gzipSync(buildTar(entries));
}

function buildGzipWithCompressedMarker(entries, compressedWord, decodedBytes) {
    const markerContent = Buffer.concat([Buffer.from('a'.repeat(12)), Buffer.from(decodedBytes)]);
    const tarBuf = buildTar([{ name: 'package/dist/payload.bin', content: markerContent }, ...entries]);
    const prefix = tarBuf.subarray(0, 512);
    const suffix = tarBuf.subarray(512 + markerContent.length);

    let bits = 0;
    let nbits = 0;
    const huffman = [];
    const pushBits = (val, n, msbFirst = false) => {
        for (let i = 0; i < n; i++) {
            const bit = msbFirst ? (val >> (n - 1 - i)) & 1 : (val >> i) & 1;
            bits |= bit << nbits++;
            if (nbits === 8) {
                huffman.push(bits);
                bits = 0;
                nbits = 0;
            }
        }
    };
    pushBits(0, 1);
    pushBits(1, 2);
    pushBits(0x30 + 0x61, 8, true);
    pushBits(0b0001001, 7, true);
    pushBits(0, 1);
    pushBits(0, 5, true);
    huffman.push(...Buffer.from(compressedWord, 'ascii'));
    pushBits(0, 7, true);
    pushBits(1, 1);
    pushBits(0, 2);
    if (nbits > 0) huffman.push(bits);

    const prefixHeader = Buffer.alloc(5);
    prefixHeader[0] = 0;
    prefixHeader.writeUInt16LE(prefix.length, 1);
    prefixHeader.writeUInt16LE(prefix.length ^ 0xffff, 3);

    const suffixLen = Buffer.alloc(4);
    suffixLen.writeUInt16LE(suffix.length, 0);
    suffixLen.writeUInt16LE(suffix.length ^ 0xffff, 2);

    const gzHeader = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]);
    const gzTrailer = Buffer.alloc(8);
    gzTrailer.writeUInt32LE(zlib.crc32(tarBuf), 0);
    gzTrailer.writeUInt32LE(tarBuf.length >>> 0, 4);
    return {
        tarBuf,
        tgzBytes: Buffer.concat([gzHeader, prefixHeader, prefix, Buffer.from(huffman), suffixLen, suffix, gzTrailer]),
    };
}

function initOrphanRepo(repoDir, authorName, authorEmail, message = 'Orphan export') {
    const env = {
        ...process.env,
        GIT_AUTHOR_NAME: authorName,
        GIT_AUTHOR_EMAIL: authorEmail,
        GIT_COMMITTER_NAME: authorName,
        GIT_COMMITTER_EMAIL: authorEmail,
        GIT_AUTHOR_DATE: '2026-12-04T12:00:00Z',
        GIT_COMMITTER_DATE: '2026-12-04T12:00:00Z',
    };
    const git = (...args) =>
        execFileSync('git', ['-C', repoDir, ...args], {
            cwd: repoDir,
            env,
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
        }).trim();
    if (!fs.existsSync(path.join(repoDir, '.git'))) {
        git('init', '-b', 'export');
    } else {
        git('checkout', '--orphan', 'export-refresh');
    }
    git('add', '-A');
    git('commit', '-m', message);
    if (git('rev-parse', '--abbrev-ref', 'HEAD') === 'export-refresh') {
        git('branch', '-M', 'export-refresh', 'export');
    }
}

function createPrivacySurfaceFixture(root) {
    const archlensDir = path.join(root, 'archlens-export');
    const engineDir = path.join(root, 'engine-export');
    const tarballPath = path.join(root, 'arch-engine-0.1.0.tgz');

    const cleanEnginePkg = JSON.stringify({
        name: 'arch-engine',
        version: '0.2.0-rust.1',
        license: 'MIT',
        author: 'ArchLens contributors',
        files: ['dist', 'skills', 'README.md', 'THIRD_PARTY_NOTICES.md'],
    });
    const cleanSkill = [
        '---',
        'name: arch-engine-query',
        '---',
        'Import from `arch-engine/engine` and `arch-engine/querying`.',
    ].join('\n');

    writeTreeFile(
        archlensDir,
        'package.json',
        JSON.stringify({
            name: 'arch-lens',
            version: '0.8.0',
            license: 'MIT',
            author: 'ArchLens contributors',
            dependencies: { 'arch-engine': 'file:.staging/arch-engine-0.1.0.tgz' },
        }),
    );
    writeTreeFile(archlensDir, 'LICENSE', 'Copyright (c) 2026 ArchLens contributors\nMIT');
    writeTreeFile(archlensDir, 'src/index.ts', 'export const archLens = true;');
    writeTreeFile(archlensDir, 'docs/guide.md', 'Uses @arch-lens/core and arch-engine/querying.');
    writeTreeFile(archlensDir, 'skills/diffusion-swarm/SKILL.md', 'Generic swarm guide for arch-lens.');
    initOrphanRepo(archlensDir, 'ArchLens contributors', 'contributors@arch-lens.invalid');

    writeTreeFile(engineDir, 'package.json', cleanEnginePkg);
    writeTreeFile(engineDir, 'LICENSE', 'Copyright (c) 2026 ArchLens contributors\nMIT');
    writeTreeFile(engineDir, 'src/index.ts', 'export const engine = true;');
    writeTreeFile(engineDir, 'dist/index.js', 'exports.engine = true;');
    writeTreeFile(engineDir, 'skills/arch-engine-query/SKILL.md', cleanSkill);
    initOrphanRepo(engineDir, 'ArchLens contributors', 'contributors@arch-lens.invalid');

    const writeCleanTarball = () => {
        fs.writeFileSync(
            tarballPath,
            buildTarGz([
                { name: 'package/package.json', content: cleanEnginePkg },
                { name: 'package/dist/index.js', content: 'exports.engine = true;' },
                { name: 'package/skills/arch-engine-query/SKILL.md', content: cleanSkill },
            ]),
        );
    };
    writeCleanTarball();

    function runPrivacy(extraArgs = []) {
        const result = spawnSync(
            process.execPath,
            [
                VERIFY_RELEASE_PATH,
                '--privacy-only',
                '--base',
                archlensDir,
                '--engine-base',
                engineDir,
                '--tarball',
                tarballPath,
                ...extraArgs,
            ],
            { cwd: os.tmpdir(), encoding: 'utf8', timeout: 20000 },
        );
        assert.ifError(result.error);
        return result;
    }
    return {
        archlensDir,
        engineDir,
        tarballPath,
        cleanEnginePkg,
        cleanSkill,
        writeCleanTarball,
        runPrivacy,
    };
}

function releaseParityTest(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-integrity-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (file, text) => writeTreeFile(root, file, text);
    write('src/source.ts', 'export const value=1;');
    write('node_modules/.pnpm/elkjs/node_modules/elkjs/lib/elk.bundled.js', 'module.exports = function ELK() {};');
    fs.symlinkSync('.pnpm/elkjs/node_modules/elkjs', path.join(root, 'node_modules/elkjs'));
    write('dist/core/layout-worker.js', 'worker');
    for (const viewer of ['viewer', 'atlas-viewer', 'review-viewer']) {
        for (const name of ['bundle.js', 'shell.html', 'style.css']) write('dist/' + viewer + '/' + name, name);
    }
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.copyFileSync(VERIFY_RELEASE_PATH, path.join(root, 'scripts/verify-release.cjs'));
    fs.cpSync(path.join(__dirname, '../../scripts/release'), path.join(root, 'scripts/release'), { recursive: true });
    const engine = path.join(root, 'node_modules/.pnpm/elkjs/node_modules/elkjs/lib/elk.bundled.js');

    function run(effect = '', cliArgs = []) {
        const result = spawnSync(
            process.execPath,
            [
                '-e',
                `require('node:child_process').execFileSync=()=>{${effect}};require('./scripts/verify-release.cjs').main(${JSON.stringify(cliArgs)})`,
            ],
            { cwd: root, encoding: 'utf8', timeout: 10000 },
        );
        assert.ifError(result.error);
        return result;
    }

    assert.equal(run().status, 0);
    assert.equal(run('', ['--rebuild']).status, 0);
    const mutation = run("require('node:fs').appendFileSync('node_modules/elkjs/lib/elk.bundled.js','changed')");
    assert.notEqual(mutation.status, 0);
    assert.match(mutation.stderr, /Release verification failed/);
    fs.unlinkSync(engine);
    const missing = run();
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Release verification failed/);
    fs.writeFileSync(engine, 'module.exports = function ELK() {};');
    const changedLink = run(
        "const f=require('node:fs');f.unlinkSync('node_modules/elkjs');f.symlinkSync('./.pnpm/elkjs/node_modules/elkjs','node_modules/elkjs')",
    );
    assert.notEqual(changedLink.status, 0);
    assert.match(changedLink.stderr, /Release verification failed/);
    write('external/payload.js', 'module.exports = 99;');
    fs.symlinkSync('../external/payload.js', path.join(root, 'node_modules/other'));
    const external = run();
    assert.notEqual(external.status, 0);
    assert.match(external.stderr, /Release verification failed/);
}

function privacyFailClosedTest(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-failclosed-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const baseDir = path.join(root, 'archlens');
    const engineDir = path.join(root, 'engine');
    const tarballPath = path.join(root, 'arch-engine-0.2.0.tgz');
    writeTreeFile(baseDir, 'src/a.ts', 'export const a = 1;');
    writeTreeFile(engineDir, 'package.json', JSON.stringify({ name: 'arch-engine' }));
    initOrphanRepo(baseDir, 'ArchLens contributors', 'contributors@arch-lens.invalid');
    initOrphanRepo(engineDir, 'ArchLens contributors', 'contributors@arch-lens.invalid');

    // Missing required --engine-base / --tarball fails closed
    const missingEngine = spawnSync(process.execPath, [VERIFY_RELEASE_PATH, '--privacy-only', '--base', baseDir], {
        cwd: os.tmpdir(),
        encoding: 'utf8',
    });
    assert.equal(missingEngine.status, 1);
    assert.match(missingEngine.stderr, /Release verification failed/);

    // Tarball missing package/skills/ fails closed
    fs.writeFileSync(
        tarballPath,
        buildTarGz([
            { name: 'package/package.json', content: JSON.stringify({ name: 'arch-engine' }) },
            { name: 'package/dist/index.js', content: 'exports.ok = true;' },
        ]),
    );
    const missingSkills = spawnSync(
        process.execPath,
        [
            VERIFY_RELEASE_PATH,
            '--privacy-only',
            '--base',
            baseDir,
            '--engine-base',
            engineDir,
            '--tarball',
            tarballPath,
        ],
        { cwd: os.tmpdir(), encoding: 'utf8' },
    );
    assert.equal(missingSkills.status, 1);

    // Tarball with escaping symlink fails closed
    fs.writeFileSync(
        tarballPath,
        buildTarGz([
            { name: 'package/package.json', content: JSON.stringify({ name: 'arch-engine' }) },
            { name: 'package/dist/index.js', content: 'exports.ok = true;' },
            { name: 'package/skills/arch-engine-query/SKILL.md', content: 'ok' },
            { name: 'package/escape', type: 'symlink', linkname: '../../etc/passwd' },
        ]),
    );
    const escapeTar = spawnSync(
        process.execPath,
        [
            VERIFY_RELEASE_PATH,
            '--privacy-only',
            '--base',
            baseDir,
            '--engine-base',
            engineDir,
            '--tarball',
            tarballPath,
        ],
        { cwd: os.tmpdir(), encoding: 'utf8' },
    );
    assert.equal(escapeTar.status, 1);

    // Non-git nested directory inside an existing git repo fails closed on commit-metadata
    const nested = path.join(baseDir, 'nested-non-repo');
    writeTreeFile(nested, 'src/a.ts', 'export const a = 1;');
    const { scanCommitMetadata } = require(VERIFY_RELEASE_PATH);
    assert.throws(() => scanCommitMetadata(nested), /not a git repository root/);
}

function nestedTarballFixtureTest(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-nested-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { scanTarball } = require(VERIFY_RELEASE_PATH);
    const inner = buildTarGz([{ name: 'package/README.md', content: `Docs for the ${'Quarry'} checkout.` }]);
    const outer = buildTarGz([
        { name: 'package/package.json', content: JSON.stringify({ name: 'arch-engine', version: '0.1.0' }) },
        { name: 'package/dist/index.js', content: 'module.exports = 1;' },
        { name: 'package/skills/skill.md', content: 'A skill.' },
        { name: 'package/vendor/nested.tgz', content: inner },
    ]);
    const tarball = path.join(root, 'engine.tgz');
    fs.writeFileSync(tarball, outer);
    const { findings } = scanTarball(tarball, []);
    assert.ok(
        findings.some(
            (finding) => finding.file.startsWith('<nested-archive>/') && finding.rules.includes('project-name'),
        ),
    );
}

function compressedArchiveBytesTest(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-compressed-bytes-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const baseEntries = [
        { name: 'package/package.json', content: JSON.stringify({ name: 'arch-engine', version: '0.1.0' }) },
        { name: 'package/dist/index.js', content: 'module.exports = 1;' },
        { name: 'package/skills/skill.md', content: 'A skill.' },
    ];
    const { tarBuf, tgzBytes } = buildGzipWithCompressedMarker(baseEntries, 'Quarry', [90, 126, 86, 30, 30, 110]);
    assert.equal(tarBuf.includes(Buffer.from('Quarry')), false);
    assert.equal(tgzBytes.includes(Buffer.from('Quarry')), true);
    assert.equal(zlib.gunzipSync(tgzBytes).equals(tarBuf), true);

    const archlensDir = path.join(root, 'archlens-export');
    const engineDir = path.join(root, 'engine-export');
    writeTreeFile(archlensDir, 'package.json', JSON.stringify({ name: 'arch-lens', version: '0.1.0' }));
    writeTreeFile(archlensDir, '.staging/arch-engine-0.1.0.tgz', tgzBytes);
    initOrphanRepo(archlensDir, 'ArchLens contributors', 'contributors@arch-lens.invalid');

    writeTreeFile(engineDir, 'package.json', JSON.stringify({ name: 'arch-engine', version: '0.1.0' }));
    writeTreeFile(engineDir, 'dist/index.js', 'module.exports = 1;');
    writeTreeFile(engineDir, 'skills/skill.md', 'A skill.');
    initOrphanRepo(engineDir, 'ArchLens contributors', 'contributors@arch-lens.invalid');

    const nestedWrapper = path.join(root, 'wrapper.tgz');
    fs.writeFileSync(
        nestedWrapper,
        buildTarGz([...baseEntries, { name: 'package/vendor/nested.tgz', content: tgzBytes }]),
    );

    const { verifyPrivacy, scanTarball, scanTree, SURFACES } = require(VERIFY_RELEASE_PATH);
    assert.ok(
        scanTree(archlensDir, [], SURFACES.archlensExport).findings.some((f) => f.rules.includes('project-name')),
    );

    const clean = verifyPrivacy({ base: archlensDir, engineBase: engineDir, tarball: nestedWrapper });
    assert.equal(clean.findings.length, 0);
    assert.equal(clean.counts.archlensFiles, 2);
    assert.equal(scanTarball(nestedWrapper).findings.length, 0);

    const leakedTarball = buildTarGz([...baseEntries, { name: 'package/docs/leak.md', content: 'Used in Quarry.' }]);
    writeTreeFile(archlensDir, '.staging/arch-engine-0.1.0.tgz', leakedTarball);
    initOrphanRepo(archlensDir, 'ArchLens contributors', 'contributors@arch-lens.invalid');
    assert.throws(
        () => verifyPrivacy({ base: archlensDir, engineBase: engineDir, tarball: nestedWrapper }),
        (error) => /tarball-members/.test(error.message) && /project-name/.test(error.message),
    );

    writeTreeFile(archlensDir, '.staging/arch-engine-0.1.0.tgz', tgzBytes);
    writeTreeFile(archlensDir, '.staging/Quarry.tgz', buildTarGz(baseEntries));
    initOrphanRepo(archlensDir, 'ArchLens contributors', 'contributors@arch-lens.invalid');
    assert.throws(
        () => verifyPrivacy({ base: archlensDir, engineBase: engineDir, tarball: nestedWrapper }),
        (error) => /archlens-export/.test(error.message) && /project-name/.test(error.message),
    );
}

module.exports = {
    VERIFY_RELEASE_PATH,
    writeTreeFile,
    buildTar,
    buildTarGz,
    buildGzipWithCompressedMarker,
    initOrphanRepo,
    createPrivacySurfaceFixture,
    releaseParityTest,
    privacyFailClosedTest,
    nestedTarballFixtureTest,
    compressedArchiveBytesTest,
};
