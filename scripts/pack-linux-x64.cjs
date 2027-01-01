'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PLATFORM_ROOT = path.join(ROOT, 'platform', 'linux-x64-gnu');
const SHT_GNU_VERNEED = 0x6ffffffe;
const VER_FLG_WEAK = 0x2;

function run(cwd, command, ...args) {
    return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

function copyPackageFiles(root, destination) {
    const [preview] = JSON.parse(run(root, 'npm', 'pack', '--dry-run', '--json'));
    for (const file of preview.files) {
        const source = path.join(root, file.path);
        const target = path.join(destination, file.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.cpSync(source, target);
    }
}

function pack(directory, outputDir) {
    const [packed] = JSON.parse(run(directory, 'npm', 'pack', '--json', '--pack-destination', outputDir));
    return { ...packed, tarball: path.join(outputDir, packed.filename) };
}

function scopeFrom(npmName) {
    const scope = /^(@SCOPE|@[a-z0-9][a-z0-9._-]*)\/archlens$/.exec(npmName)?.[1];
    if (!scope) throw new Error('Set the npmName scope before staging');
    return scope;
}

function glibcVersionRequirements(elf) {
    if (elf.length < 64 || !elf.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
        throw new Error('Rust binary is not an ELF file');
    }
    if (elf[4] !== 2 || elf[5] !== 1 || elf.readUInt16LE(18) !== 62) {
        throw new Error('Rust binary must be a little-endian ELF64 x86_64 executable');
    }
    const sectionOffset = Number(elf.readBigUInt64LE(40));
    const entrySize = elf.readUInt16LE(58);
    const sectionCount = elf.readUInt16LE(60);
    if (entrySize < 64 || sectionCount === 0 || sectionOffset + entrySize * sectionCount > elf.length) {
        throw new Error('Rust binary has an invalid ELF section table');
    }

    const versions = [];
    const weakVersions = [];
    for (let index = 0; index < sectionCount; index++) {
        const header = sectionOffset + index * entrySize;
        if (elf.readUInt32LE(header + 4) !== SHT_GNU_VERNEED) continue;
        const start = Number(elf.readBigUInt64LE(header + 24));
        const end = start + Number(elf.readBigUInt64LE(header + 32));
        const stringsHeader = sectionOffset + elf.readUInt32LE(header + 40) * entrySize;
        const stringsStart = Number(elf.readBigUInt64LE(stringsHeader + 24));
        const stringsEnd = stringsStart + Number(elf.readBigUInt64LE(stringsHeader + 32));
        if (end > elf.length || stringsEnd > elf.length) throw new Error('Rust binary has invalid ELF sections');

        for (let need = start; need < end;) {
            if (need + 16 > end) throw new Error('Rust binary has a truncated GLIBC version table');
            const count = elf.readUInt16LE(need + 2);
            let auxiliary = need + elf.readUInt32LE(need + 8);
            for (let item = 0; item < count; item++) {
                if (auxiliary + 16 > end) throw new Error('Rust binary has a truncated GLIBC version entry');
                const flags = elf.readUInt16LE(auxiliary + 4);
                const nameStart = stringsStart + elf.readUInt32LE(auxiliary + 8);
                const nameEnd = elf.indexOf(0, nameStart);
                if (nameStart >= stringsEnd || nameEnd < 0 || nameEnd >= stringsEnd) {
                    throw new Error('Rust binary has an invalid GLIBC version name');
                }
                const match = /^GLIBC_(\d+(?:\.\d+)+)$/.exec(elf.toString('ascii', nameStart, nameEnd));
                if (match) {
                    if ((flags & VER_FLG_WEAK) !== 0) {
                        weakVersions.push(match[1]);
                    } else {
                        versions.push(match[1]);
                    }
                }
                const next = elf.readUInt32LE(auxiliary + 12);
                if (item + 1 < count && next === 0) throw new Error('Rust binary has an incomplete GLIBC version list');
                auxiliary += next;
            }
            const next = elf.readUInt32LE(need + 12);
            if (next === 0) break;
            need += next;
        }
    }
    if (weakVersions.length > 0) {
        const skipped = [...new Set(weakVersions)].sort(compareGlibcVersions);
        console.log(`Skipped optional weak GLIBC symbol versions: ${skipped.join(', ')}`);
    }
    return versions;
}

function compareGlibcVersions(left, right) {
    const a = left.split('.').map(Number);
    const b = right.split('.').map(Number);
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
        const difference = (a[index] ?? 0) - (b[index] ?? 0);
        if (difference !== 0) return difference;
    }
    return 0;
}

function assertGlibcCompatibility(versions, minimum) {
    if (!/^\d+(?:\.\d+)+$/.test(minimum)) throw new Error(`Invalid promised glibc minimum: ${minimum}`);
    const highest = versions.reduce(
        (max, version) => (max === null || compareGlibcVersions(version, max) > 0 ? version : max),
        null,
    );
    if (highest && compareGlibcVersions(highest, minimum) > 0) {
        throw new Error(`Rust binary requires GLIBC_${highest}, above promised glibc minimum ${minimum}`);
    }
    return highest;
}

function packLinuxPackages({ outputDir = path.join(ROOT, 'out', 'npm'), scope } = {}) {
    const rootPackage = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const releaseScope = scope ?? scopeFrom(rootPackage.npmName);
    if (!/^(@SCOPE|@[a-z0-9][a-z0-9._-]*)$/.test(releaseScope)) {
        throw new Error(`Invalid npm scope: ${releaseScope}`);
    }
    const output = path.resolve(outputDir);
    fs.mkdirSync(output, { recursive: true });
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-linux-package-'));
    try {
        run(ROOT, 'pnpm', 'run', 'build');
        const { MIN_GLIBC_VERSION } = require(path.join(ROOT, 'dist', 'cli', 'launch.js'));
        run(ROOT, process.execPath, 'scripts/build-rust.cjs', '--neutral-paths');
        const binary = path.join(ROOT, 'dist', 'bin', 'archlens');
        if (!fs.statSync(binary).isFile()) throw new Error('Rust build did not produce dist/bin/archlens');
        const highestGlibc = assertGlibcCompatibility(
            glibcVersionRequirements(fs.readFileSync(binary)),
            MIN_GLIBC_VERSION,
        );
        console.log(
            `Rust binary highest GLIBC symbol version: ${highestGlibc ?? 'none'} (package minimum ${MIN_GLIBC_VERSION})`,
        );

        const mainDir = path.join(staging, 'archlens');
        fs.mkdirSync(mainDir);
        copyPackageFiles(ROOT, mainDir);
        const mainManifestPath = path.join(mainDir, 'package.json');
        const mainManifest = JSON.parse(fs.readFileSync(mainManifestPath, 'utf8'));
        mainManifest.npmName = `${releaseScope}/archlens`;
        fs.writeFileSync(mainManifestPath, JSON.stringify(mainManifest));
        run(mainDir, process.execPath, path.join(ROOT, 'scripts', 'prepare-npm.cjs'));
        const main = pack(mainDir, output);

        const platformDir = path.join(staging, 'platform');
        fs.mkdirSync(path.join(platformDir, 'bin'), { recursive: true });
        const platformManifest = JSON.parse(fs.readFileSync(path.join(PLATFORM_ROOT, 'package.json'), 'utf8'));
        platformManifest.name = `${releaseScope}/archlens-linux-x64-gnu`;
        platformManifest.version = rootPackage.version;
        fs.writeFileSync(path.join(platformDir, 'package.json'), JSON.stringify(platformManifest, null, 4) + '\n');
        for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
            fs.copyFileSync(path.join(ROOT, name), path.join(platformDir, name));
        }
        fs.copyFileSync(binary, path.join(platformDir, 'bin', 'archlens'));
        fs.chmodSync(path.join(platformDir, 'bin', 'archlens'), 0o755);
        const platform = pack(platformDir, output);
        return [main, platform];
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

module.exports = { assertGlibcCompatibility, glibcVersionRequirements, packLinuxPackages };

if (require.main === module) {
    for (const pkg of packLinuxPackages()) {
        console.log(`${pkg.name}: ${pkg.filename} (${pkg.size} packed bytes, ${pkg.unpackedSize} installed bytes)`);
    }
}
