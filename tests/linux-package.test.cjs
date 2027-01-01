'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { assertGlibcCompatibility, glibcVersionRequirements } = require('../scripts/pack-linux-x64.cjs');

test('Linux package promise rejects binaries requiring a newer GLIBC symbol version', () => {
    const requirements = ['2.2.5', '2.35'];
    assert.equal(assertGlibcCompatibility(requirements, '2.35'), '2.35');
    assert.throws(() => assertGlibcCompatibility(requirements, '2.30'), /GLIBC_2\.35.*minimum 2\.30/);
});

function buildVerneedElf(versionName, flags) {
    const strings = Buffer.from(`\0${versionName}\0`, 'ascii');
    const stringsOffset = 256;
    const verneedOffset = 272;
    const buf = Buffer.alloc(304);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(buf, 0);
    buf[4] = 2;
    buf[5] = 1;
    buf.writeUInt16LE(62, 18);
    buf.writeBigUInt64LE(64n, 40);
    buf.writeUInt16LE(64, 58);
    buf.writeUInt16LE(3, 60);

    const dynstrHeader = 64 + 64;
    buf.writeBigUInt64LE(BigInt(stringsOffset), dynstrHeader + 24);
    buf.writeBigUInt64LE(BigInt(strings.length), dynstrHeader + 32);

    const verneedHeader = 64 + 128;
    buf.writeUInt32LE(0x6ffffffe, verneedHeader + 4);
    buf.writeBigUInt64LE(BigInt(verneedOffset), verneedHeader + 24);
    buf.writeBigUInt64LE(32n, verneedHeader + 32);
    buf.writeUInt32LE(1, verneedHeader + 40);

    strings.copy(buf, stringsOffset);
    buf.writeUInt16LE(1, verneedOffset + 2);
    buf.writeUInt32LE(16, verneedOffset + 8);
    buf.writeUInt16LE(flags, verneedOffset + 16 + 4);
    buf.writeUInt32LE(1, verneedOffset + 16 + 8);
    return buf;
}

test('ELF scanner counts non-weak GLIBC version entries and skips VER_FLG_WEAK entries', () => {
    assert.deepEqual(glibcVersionRequirements(buildVerneedElf('GLIBC_2.39', 0)), ['2.39']);
    assert.deepEqual(glibcVersionRequirements(buildVerneedElf('GLIBC_2.39', 0x2)), []);
    assert.deepEqual(glibcVersionRequirements(buildVerneedElf('GLIBC_2.39', 0x3)), []);
});

test('ELF scanner reads the running Linux x64 Node binary GLIBC requirements', (t) => {
    const glibc = process.report?.getReport().header?.glibcVersionRuntime;
    if (process.platform !== 'linux' || process.arch !== 'x64' || !glibc) {
        t.skip('requires a Linux x64 glibc runtime');
        return;
    }
    const requirements = glibcVersionRequirements(fs.readFileSync(process.execPath));
    assert.ok(requirements.length > 0);
    assert.throws(() => assertGlibcCompatibility(requirements, '0.0'), /requires GLIBC_/);
});
