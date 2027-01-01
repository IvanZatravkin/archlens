const { execFileSync } = require('node:child_process');

const fs = require('node:fs');

const path = require('node:path');

const {
    assertPublicText,
    fail,
    hashFilesDeterministically,
    noticeText,
    parseRustCopyrightLibrary,
    read,
    resolveStaleMatchers,
    UPSTREAM_RUST_LICENSES_DIR,
    verifyManifestFile,
} = require('./rust-text.cjs');

const RUST_STD_LICENSE_FILES = [
    'Apache-2.0.txt',
    'BSD-2-Clause.txt',
    'ISC.txt',
    'LLVM-exception.txt',
    'MIT.txt',
    'Unicode-3.0.txt',
];

function loadStdExtraNotices(root, staleMatchers) {
    const baseDir = path.join(root, UPSTREAM_RUST_LICENSES_DIR);
    const manifestPath = path.join(baseDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return [];
    const manifest = JSON.parse(read(manifestPath));
    const entries = manifest?.stdExtra ?? [];
    if (!Array.isArray(entries)) fail(`Invalid stdExtra in ${manifestPath}`);
    const out = [];
    for (const entry of entries) {
        const id = `${entry?.name}@${entry?.version}`;
        if (
            !entry?.name ||
            !entry?.version ||
            !entry?.license ||
            !entry?.source ||
            !Array.isArray(entry.files) ||
            !entry.files.length
        ) {
            fail(`Invalid stdExtra entry ${id} in ${manifestPath}`);
        }
        const notices = [];
        const fileHashes = [];
        for (const item of entry.files) {
            const { content, sha256 } = verifyManifestFile(baseDir, `stdExtra:${id}`, item, staleMatchers);
            notices.push({ name: `${item.name} (sha256:${sha256.slice(0, 12)})`, content });
            fileHashes.push(sha256);
        }
        out.push({
            package: `${entry.name} (Rust standard library dependency)`,
            version: entry.version,
            target: 'embedded',
            license: [entry.license],
            source: entry.source,
            artifact: `sha256-${fileHashes.join('+')}`,
            attribution: `Linked by Rust standard library; omitted from COPYRIGHT-library.html. Sources: ${entry.files.map((f) => f.source).join(', ')}`,
            notices,
        });
    }
    return out;
}

function rustStdRow(staleMatchers = resolveStaleMatchers(), { rustVersion, rustSysroot } = {}) {
    let versionText = rustVersion;
    let sysroot = rustSysroot;
    if (!versionText) {
        try {
            versionText = execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim();
        } catch (error) {
            const detail = error.code === 'ENOENT' ? 'rustc is not installed or not on PATH' : error.message;
            fail(`Cannot determine Rust toolchain version: ${detail}`);
        }
    }
    if (!sysroot) {
        try {
            sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim();
        } catch (error) {
            const detail = error.code === 'ENOENT' ? 'rustc is not installed or not on PATH' : error.message;
            fail(`Cannot determine Rust toolchain sysroot: ${detail}`);
        }
    }
    const version = versionText.match(/rustc\s+([\d.]+(?:-[0-9A-Za-z.-]+)?)/)?.[1];
    if (!version) fail(`Cannot parse Rust toolchain version from "${versionText}"`);
    const docDir = path.join(sysroot, 'share/doc/rust');
    const copyrightLibPath = path.join(docDir, 'COPYRIGHT-library.html');
    const licensesDir = path.join(docDir, 'licenses');
    if (!fs.existsSync(copyrightLibPath) || !fs.existsSync(licensesDir)) {
        fail(`Missing Rust standard library copyright files under ${docDir}`);
    }
    const copyrightHtml = read(copyrightLibPath);
    const { inTreeEntries, outDeps, sharedTexts } = parseRustCopyrightLibrary(copyrightHtml, copyrightLibPath);

    const files = [['COPYRIGHT-library.html', fs.readFileSync(copyrightLibPath)]];
    const inTreeLines = inTreeEntries.flatMap((entry) =>
        entry.copyrights.map((copyright) => `- \`${entry.file}\` — ${entry.license} — Copyright: ${copyright}`),
    );
    const outDepLines = outDeps.map((dep) => {
        const label = dep.version ? `\`${dep.name}\` ${dep.version}` : `\`${dep.id}\``;
        if (dep.omittedNonLinux) {
            return `- ${label} — ${dep.license} — (no notice text in COPYRIGHT-library.html; non-linux-x64 target crate)`;
        }
        return `- ${label} — ${dep.license} — ${dep.refs.join(', ')}`;
    });
    const notices = [
        {
            name: 'COPYRIGHT-library.html (in-tree copyrights)',
            content: [
                `Toolchain: ${versionText}`,
                'Note: `miniz_oxide` 0.9.1 linked by std is covered in the Cargo inventory; `addr2line` 0.27.1 has its own entry from pinned upstream texts.',
                ...inTreeLines,
            ].join('\n'),
        },
        {
            name: `COPYRIGHT-library.html (out-of-tree dependencies, ${outDeps.length})`,
            content: outDepLines.join('\n'),
        },
        ...sharedTexts.map((item) => {
            assertPublicText(item.text, `rust-std (${item.id})`, staleMatchers);
            return {
                name: `Shared license text ${item.id} (sha256:${item.sha.slice(0, 12)})`,
                content: item.text,
            };
        }),
    ];
    for (const fileName of RUST_STD_LICENSE_FILES) {
        const filePath = path.join(licensesDir, fileName);
        if (!fs.existsSync(filePath)) fail(`Missing Rust standard library license file ${filePath}`);
        const bytes = fs.readFileSync(filePath);
        const content = noticeText(bytes.toString('utf8'));
        if (!content) fail(`Empty Rust standard library license file ${filePath}`);
        assertPublicText(content, `rust-std (${fileName})`, staleMatchers);
        files.push([`licenses/${fileName}`, bytes]);
        notices.push({ name: `licenses/${fileName}`, content });
    }
    return {
        package: 'Rust standard library (std, core, alloc, and bundled runtime deps)',
        version,
        target: 'embedded',
        license: ['(Apache-2.0 OR MIT) AND Unicode-3.0 (bundled deps include BSD-2-Clause, ISC, LLVM-exception)'],
        source: 'https://github.com/rust-lang/rust',
        artifact: hashFilesDeterministically(files),
        attribution: `${versionText}; copyright notices shipped at share/doc/rust/COPYRIGHT-library.html`,
        notices,
    };
}

module.exports = { loadStdExtraNotices, rustStdRow };
