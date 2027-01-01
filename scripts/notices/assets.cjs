const crypto = require('node:crypto');

const fs = require('node:fs');

const path = require('node:path');

const { TYPESCRIPT_SOURCE } = require('./platform.cjs');

const {
    assertPublicText,
    compareBytes,
    fail,
    hashFilesDeterministically,
    loadUpstreamRustManifest,
    noticeText,
    read,
    resolveStaleMatchers,
    verifyManifestFile,
} = require('./rust-text.cjs');

function fdlibmRow(root, staleMatchers = resolveStaleMatchers()) {
    const filePath = path.join(root, 'crates/archlens-core/src/js/log.rs');
    if (!fs.existsSync(filePath)) fail(`Missing fdlibm source file ${filePath}`);
    const bytes = fs.readFileSync(filePath);
    const text = bytes.toString('utf8');
    const lines = text.split(/\r?\n/);
    const noticeLines = [];
    for (const line of lines) {
        if (line.startsWith('//')) noticeLines.push(line.replace(/^\/\/\s?/, ''));
        else break;
    }
    const content = noticeText(noticeLines.join('\n'));
    if (!/Sun Microsystems/i.test(content) || !/fdlibm/i.test(content)) {
        fail(`Missing Sun Microsystems fdlibm notice header in ${filePath}`);
    }
    assertPublicText(content, 'crates/archlens-core/src/js/log.rs', staleMatchers);
    return {
        package: 'Sun fdlibm (e_log.c, s_log1p.c)',
        version: '1993',
        target: 'embedded',
        license: ['Sun fdlibm permissive notice'],
        source: 'crates/archlens-core/src/js/log.rs',
        artifact: `sha256-${crypto.createHash('sha256').update(bytes).digest('hex')}`,
        attribution: null,
        notices: [{ name: 'NOTICE (crates/archlens-core/src/js/log.rs:1-4)', content }],
    };
}

function portedNoticeRows(root, staleMatchers = resolveStaleMatchers()) {
    const { baseDir, manifestPath, manifest } = loadUpstreamRustManifest(root);
    if (!Array.isArray(manifest.ported) || !manifest.ported.length) {
        fail(`Missing ported third-party entries in ${manifestPath}`);
    }
    const rows = [];
    const errors = [];
    for (const entry of manifest.ported) {
        const id = `${entry?.name}@${entry?.version}`;
        if (
            !entry?.name ||
            !entry?.version ||
            !entry?.license ||
            !entry?.source ||
            !Array.isArray(entry.files) ||
            !entry.files.length
        ) {
            errors.push(`invalid ported entry ${id}`);
            continue;
        }
        const notices = [];
        const fileHashes = [];
        for (const item of entry.files) {
            try {
                const { content, sha256 } = verifyManifestFile(baseDir, `ported:${id}`, item, staleMatchers);
                notices.push({ name: `${item.name} (sha256:${sha256.slice(0, 12)})`, content });
                fileHashes.push(sha256);
            } catch (error) {
                errors.push(error.message);
            }
        }
        let artifact = `sha256-${fileHashes[0] ?? ''}`;
        if (entry.name === 'highlight.js') {
            const grammarRsPath = path.join(root, 'crates/archlens-report-render/src/highlight/grammar.rs');
            const grammarsJsonPath = path.join(root, 'crates/archlens-report-render/src/highlight/grammars.json');
            if (!fs.existsSync(grammarRsPath) || !fs.existsSync(grammarsJsonPath)) {
                errors.push(
                    'Missing embedded highlight.js grammar files under crates/archlens-report-render/src/highlight/',
                );
                continue;
            }
            const grammarVersion = read(grammarRsPath).match(/from highlight\.js (\d+(?:\.\d+)*)/)?.[1];
            if (grammarVersion !== entry.version) {
                errors.push(
                    `highlight.js grammar version mismatch: grammar.rs has ${grammarVersion}, manifest has ${entry.version}`,
                );
                continue;
            }
            artifact = `sha256-${crypto.createHash('sha256').update(fs.readFileSync(grammarsJsonPath)).digest('hex')}`;
        } else if (entry.name === 'minimatch') {
            const modPath = path.join(root, 'crates/archlens-core/src/glob_set/mod.rs');
            if (!fs.existsSync(modPath)) {
                errors.push(`Missing minimatch port file ${modPath}`);
                continue;
            }
            const modVersion = read(modPath).match(/minimatch\/(\d+(?:\.\d+)*)/)?.[1];
            if (modVersion !== entry.version) {
                errors.push(`minimatch version mismatch: mod.rs has ${modVersion}, manifest has ${entry.version}`);
                continue;
            }
        } else if (entry.name === 'yaml') {
            const yamlPath = path.join(root, 'crates/archlens-lang-yaml/src/graph/yaml.rs');
            if (!fs.existsSync(yamlPath)) {
                errors.push(`Missing yaml compatibility file ${yamlPath}`);
                continue;
            }
            const yamlVersion = read(yamlPath).match(/follow yaml (\d+(?:\.\d+)*)/)?.[1];
            if (yamlVersion !== entry.version) {
                errors.push(`yaml version mismatch: yaml.rs has ${yamlVersion}, manifest has ${entry.version}`);
                continue;
            }
        }
        rows.push({
            package: `${entry.name} (ported into Rust)`,
            version: entry.version,
            target: 'embedded',
            license: [entry.license],
            source: entry.source,
            artifact,
            attribution: entry.rustPath ? `Ported path: ${entry.rustPath}` : null,
            notices,
        });
    }
    if (errors.length) fail(`Ported third-party license errors: ${errors.join('; ')}`);
    return rows;
}

function ts7LibsRow(root, staleMatchers = resolveStaleMatchers()) {
    const libsDir = path.join(root, 'crates/archlens-tsrs/libs');
    const sourceRsPath = path.join(root, 'crates/archlens-tsrs/src/ts7_libs.rs');
    const filesRsPath = path.join(root, 'crates/archlens-tsrs/src/ts7_libs/files.rs');
    if (!fs.existsSync(libsDir) || !fs.existsSync(sourceRsPath) || !fs.existsSync(filesRsPath)) {
        fail('Missing embedded TypeScript 7 library files under crates/archlens-tsrs/');
    }
    const sourceRs = read(sourceRsPath);
    const version = sourceRs.match(/pub const TS7_LIB_VERSION:\s*&str\s*=\s*"([^"]+)"/)?.[1];
    if (!version) fail(`Cannot identify TS7_LIB_VERSION in ${sourceRsPath}`);
    const filesRs = read(filesRsPath);
    const referenced = [...filesRs.matchAll(/include_str!\("([^"]+)"\)/g)]
        .map((match) => path.relative(libsDir, path.resolve(path.dirname(filesRsPath), match[1])))
        .sort(compareBytes);
    if (!referenced.length) fail(`No embedded library entries found in ${sourceRsPath}`);
    const diskLibs = fs
        .readdirSync(libsDir)
        .filter((name) => name.endsWith('.d.ts.txt'))
        .sort(compareBytes);
    if (JSON.stringify(referenced) !== JSON.stringify(diskLibs)) {
        fail('Embedded TypeScript 7 library list in ts7_libs.rs does not match crates/archlens-tsrs/libs/');
    }
    const files = referenced.map((name) => [name, fs.readFileSync(path.join(libsDir, name))]);
    const licenseContent = noticeText(read(path.join(libsDir, 'LICENSE')));
    const noticeContent = noticeText(read(path.join(libsDir, 'NOTICE.txt')));
    if (!licenseContent || !noticeContent) fail('Embedded TypeScript 7 library LICENSE or NOTICE.txt is empty');
    assertPublicText(licenseContent, 'crates/archlens-tsrs/libs/LICENSE', staleMatchers);
    assertPublicText(noticeContent, 'crates/archlens-tsrs/libs/NOTICE.txt', staleMatchers);
    return {
        package: 'TypeScript library definitions (embedded)',
        version,
        target: 'embedded',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
        artifact: hashFilesDeterministically(files),
        attribution: null,
        notices: [
            { name: 'LICENSE', content: licenseContent },
            { name: 'NOTICE.txt', content: noticeContent },
        ],
    };
}

function highlightGrammarsRow(root, npmRows, staleMatchers = resolveStaleMatchers()) {
    const grammarRsPath = path.join(root, 'crates/archlens-report-render/src/highlight/grammar.rs');
    const grammarsJsonPath = path.join(root, 'crates/archlens-report-render/src/highlight/grammars.json');
    if (!fs.existsSync(grammarRsPath) || !fs.existsSync(grammarsJsonPath)) {
        fail('Missing embedded highlight.js grammar files under crates/archlens-report-render/src/highlight/');
    }
    const grammarRs = read(grammarRsPath);
    const version = grammarRs.match(/from highlight\.js (\d+(?:\.\d+)*)/)?.[1];
    if (!version) fail(`Cannot identify highlight.js grammar version in ${grammarRsPath}`);
    const hljsRow = npmRows.find((row) => row.package === 'highlight.js' && row.version === version);
    if (!hljsRow || !hljsRow.notices.length) {
        fail(`Missing npm highlight.js@${version} license notice for embedded highlight.js grammars`);
    }
    const bytes = fs.readFileSync(grammarsJsonPath);
    const notices = hljsRow.notices.map((notice) => {
        assertPublicText(notice.content, `highlight.js grammars (${notice.name})`, staleMatchers);
        return {
            name: `${notice.name} (shared from highlight.js)`,
            content: notice.content,
        };
    });
    return {
        package: 'highlight.js compiled grammars (embedded)',
        version,
        target: 'embedded',
        license: [...hljsRow.license],
        source: hljsRow.source,
        artifact: `sha256-${crypto.createHash('sha256').update(bytes).digest('hex')}`,
        attribution: null,
        notices,
    };
}

function fontRow(root, staleMatchers = resolveStaleMatchers()) {
    const fontPath = path.join(root, 'src/pictures/LiberationSans-Regular.ttf');
    const licensePath = path.join(root, 'src/pictures/LiberationSans-LICENSE.txt');
    const fontModulePath = path.join(root, 'src/pictures/font.ts');
    const bytes = fs.readFileSync(fontPath);
    const version = bytes.toString('latin1').match(/Version ([\d.]+)/)?.[1];
    if (!version || !bytes.toString('latin1').includes('Liberation Sans')) {
        fail(`Cannot identify bundled font identity and version in ${fontPath}`);
    }
    const license = read(licensePath);
    const source = license.match(/downloaded from (https?:\/\/[^\s]+)/i)?.[1];
    if (!source || !/GNU General Public License v\.2/i.test(license) || !/special exception/i.test(license)) {
        fail(`Cannot identify bundled font source or license exception in ${licensePath}`);
    }
    const fontSource = read(fontModulePath);
    if (!fontSource.includes('Liberation Sans') || !fontSource.includes('GPL-2.0-only WITH Font-exception-2.0')) {
        fail(`Font module ${fontModulePath} does not match Liberation Sans license exception`);
    }
    const content = noticeText(license);
    assertPublicText(content, licensePath, staleMatchers);
    return {
        package: 'Liberation Sans',
        version,
        target: 'all',
        license: ['GPL-2.0-only WITH Font-exception-2.0'],
        source,
        artifact: `sha256-${crypto.createHash('sha256').update(bytes).digest('hex')}`,
        notices: [
            {
                name: 'LiberationSans-LICENSE.txt',
                content,
            },
        ],
    };
}

module.exports = { fdlibmRow, fontRow, highlightGrammarsRow, portedNoticeRows, ts7LibsRow };
