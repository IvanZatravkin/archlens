const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const zlib = require('node:zlib');
const { SURFACES } = require('./surfaces.cjs');
const { deduplicateFindings, matches, normalizePrivateValues } = require('./privacy.cjs');

function readGzipHeaderText(filePath) {
    const rawFile = fs.readFileSync(filePath);
    if (rawFile.length < 2 || rawFile[0] !== 0x1f || rawFile[1] !== 0x8b) return [];
    const fields = [];
    let memberOffset = 0;

    while (memberOffset < rawFile.length) {
        if (memberOffset > 0 && rawFile.subarray(memberOffset).every((byte) => byte === 0)) break;
        if (
            memberOffset + 10 > rawFile.length ||
            rawFile[memberOffset] !== 0x1f ||
            rawFile[memberOffset + 1] !== 0x8b ||
            rawFile[memberOffset + 2] !== 8
        ) {
            throw new Error('Unsupported gzip header');
        }
        const flg = rawFile[memberOffset + 3];
        if (flg & 0xe0) {
            throw new Error('Unsupported gzip header flags');
        }
        let offset = memberOffset + 10;
        if (flg & 0x04) {
            if (offset + 2 > rawFile.length) throw new Error('Truncated gzip header');
            const xlen = rawFile.readUInt16LE(offset);
            offset += 2;
            if (offset + xlen > rawFile.length) throw new Error('Truncated gzip header');
            const extra = rawFile.subarray(offset, offset + xlen).toString('utf8');
            if (extra) fields.push(extra);
            offset += xlen;
        }
        const readCString = () => {
            if (offset >= rawFile.length) throw new Error('Truncated gzip header');
            const end = rawFile.indexOf(0, offset);
            if (end === -1) throw new Error('Truncated gzip header');
            const value = rawFile.subarray(offset, end).toString('utf8');
            offset = end + 1;
            return value;
        };
        if (flg & 0x08) {
            const fname = readCString();
            if (fname) fields.push(fname);
        }
        if (flg & 0x10) {
            const fcomment = readCString();
            if (fcomment) fields.push(fcomment);
        }
        if (flg & 0x02) {
            if (offset + 2 > rawFile.length) throw new Error('Truncated gzip header');
            offset += 2;
        }
        const { buffer: inflated, engine } = zlib.inflateRawSync(rawFile.subarray(offset), { info: true });
        const trailerOffset = offset + engine.bytesWritten;
        if (trailerOffset + 8 > rawFile.length) {
            throw new Error('Truncated gzip trailer');
        }
        if (
            zlib.crc32(inflated) !== rawFile.readUInt32LE(trailerOffset) ||
            inflated.length >>> 0 !== rawFile.readUInt32LE(trailerOffset + 4)
        ) {
            throw new Error('Corrupt gzip member');
        }
        memberOffset = trailerOffset + 8;
    }
    return fields;
}

function parseTarSize(buf, offset) {
    const field = buf.subarray(offset, offset + 12);
    if (field[0] & 0x80) {
        let value = 0n;
        for (let i = 1; i < 12; i++) {
            value = (value << 8n) | BigInt(field[i]);
        }
        return Number(value);
    }
    const raw = field.toString('ascii').replace(/\0.*$/, '').trim();
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 8);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error('Invalid tar header size');
    }
    return parsed;
}

function readTarBlockMetadata(tarballPath) {
    const rawFile = fs.readFileSync(tarballPath);
    const isGzip = rawFile.length >= 2 && rawFile[0] === 0x1f && rawFile[1] === 0x8b;
    const tarBuf = isGzip ? zlib.gunzipSync(rawFile) : rawFile;
    const metadataStrings = [];
    let offset = 0;

    const readCstr = (header, start, len) => {
        const slice = header.subarray(start, start + len);
        const nul = slice.indexOf(0);
        return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
    };

    while (offset + 512 <= tarBuf.length) {
        const header = tarBuf.subarray(offset, offset + 512);
        offset += 512;
        if (header.every((byte) => byte === 0)) continue;
        const typeChar = String.fromCharCode(header[156] || 0x30);
        for (const value of [
            readCstr(header, 0, 100),
            readCstr(header, 157, 100),
            readCstr(header, 265, 32),
            readCstr(header, 297, 32),
            readCstr(header, 345, 155),
        ]) {
            if (value) metadataStrings.push(value);
        }
        const size = parseTarSize(header, 124);
        const paddedSize = Math.ceil(size / 512) * 512;
        if (offset + paddedSize > tarBuf.length) {
            throw new Error('Truncated tar archive entry');
        }
        if (['x', 'g', 'X', 'L', 'K'].includes(typeChar) && size > 0) {
            const payload = tarBuf.subarray(offset, offset + size).toString('utf8');
            metadataStrings.push(payload);
            if (typeChar === 'x' || typeChar === 'g' || typeChar === 'X') {
                for (const record of payload.split('\n')) {
                    const match = record.match(/^\d+\s+([^=]+)=(.*)$/);
                    if (match) {
                        if (match[1]) metadataStrings.push(match[1]);
                        if (match[2]) metadataStrings.push(match[2]);
                    }
                }
            }
        }
        offset += paddedSize;
    }
    return metadataStrings;
}

function scanCommitMetadata(repoDir, privateValues = [], ref = 'HEAD') {
    const normalizedValues = normalizePrivateValues(privateValues);
    if (!repoDir || typeof repoDir !== 'string') throw new Error('Commit repository scope is absent');
    if (!ref || typeof ref !== 'string' || ref.startsWith('-')) throw new Error('Invalid commit ref');
    if (!fs.existsSync(repoDir)) throw new Error('Commit repository scope does not exist');
    const realRepo = fs.realpathSync(path.resolve(repoDir));
    if (!fs.statSync(realRepo).isDirectory()) throw new Error('Commit repository scope is not a directory');

    const gitEnv = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(realRepo) };
    let topLevel;
    try {
        topLevel = cp
            .execFileSync('git', ['-C', realRepo, 'rev-parse', '--show-toplevel'], {
                encoding: 'utf8',
                timeout: 10000,
                env: gitEnv,
            })
            .trim();
    } catch (error) {
        throw new Error('Commit inspection target is not a git repository root', { cause: error });
    }
    if (fs.realpathSync(topLevel) !== realRepo) {
        throw new Error('Commit inspection target is not a git repository root');
    }

    const raw = cp.execFileSync('git', ['-C', realRepo, 'cat-file', 'commit', ref], {
        encoding: 'utf8',
        timeout: 10000,
        env: gitEnv,
    });
    if (!raw.trim()) throw new Error('Empty commit metadata');

    const splitIndex = raw.indexOf('\n\n');
    const headerBlock = splitIndex === -1 ? raw : raw.slice(0, splitIndex);
    const bodyBlock = splitIndex === -1 ? '' : raw.slice(splitIndex + 2);
    const headerLines = headerBlock.split(/\r?\n/);
    const authorLines = headerLines.filter((line) => /^author\s+/i.test(line));
    const committerLines = headerLines.filter((line) => /^committer\s+/i.test(line));
    if (!authorLines.length || !committerLines.length) {
        throw new Error('Missing commit author or committer metadata');
    }

    const findings = [];
    for (const [label, text] of [
        ...authorLines.map((line) => ['<commit-author>', line]),
        ...committerLines.map((line) => ['<commit-committer>', line]),
        ['<commit-message>', bodyBlock],
    ]) {
        const rules = matches(text, normalizedValues);
        if (rules.length) findings.push({ surface: SURFACES.commitMetadata, file: label, rules });
    }
    return { findings: deduplicateFindings(findings) };
}

module.exports = {
    readGzipHeaderText,
    readTarBlockMetadata,
    scanCommitMetadata,
};
