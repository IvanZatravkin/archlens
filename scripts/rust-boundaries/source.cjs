'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { checkLintSuppressions, checkSourceIndirection } = require('./source-shape.cjs');
const { parseUseTree, pathParts } = require('./use-tree.cjs');

const productionKinds = new Set(['bin', 'cdylib', 'custom-build', 'dylib', 'lib', 'proc-macro', 'rlib', 'staticlib']);
const hostPackages = new Set(['build-id', 'cli', 'replay', 'store']);
const generatedBuildPackages = new Set(['cli', 'report-render']);

function packageDirectory(pkg) {
    if (typeof pkg.manifest_path !== 'string') throw new TypeError('Cargo package metadata is missing manifest_path');
    return path.dirname(pkg.manifest_path);
}

function dependencyCrates(dependencies, kinds) {
    return new Set(
        dependencies
            .filter((dependency) => kinds.has(dependency.kind ?? 'normal'))
            .map((dependency) => (dependency.rename ?? dependency.name).replaceAll('-', '_')),
    );
}

function packageSpecs(root, workspacePackages) {
    if (workspacePackages) {
        return workspacePackages.map((pkg) => {
            const crate = pkg.name.replace(/^archlens-/, '');
            const dir = packageDirectory(pkg);
            const roots = (pkg.targets ?? [])
                .filter((target) => target.kind.some((kind) => productionKinds.has(kind)))
                .map((target) => {
                    const relative = path.relative(dir, path.resolve(target.src_path)).split(path.sep).join('/');
                    const buildRoot = target.kind.includes('custom-build') && relative.endsWith('.rs');
                    return (relative.startsWith('src/') && relative.endsWith('.rs')) || buildRoot
                        ? crate + '/' + relative
                        : undefined;
                })
                .filter(Boolean);
            const dependencies = pkg.dependencies ?? [];
            return {
                crate,
                dir,
                roots: [...new Set(roots)],
                externalCrates: {
                    normal: dependencyCrates(dependencies, new Set(['normal'])),
                    build: dependencyCrates(dependencies, new Set(['build'])),
                },
            };
        });
    }
    const cratesDir = path.join(root, 'crates');
    return fs
        .readdirSync(cratesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('archlens-'))
        .map((entry) => {
            const crate = entry.name.slice('archlens-'.length);
            const dir = path.join(cratesDir, entry.name);
            const roots = ['src/lib.rs', 'src/main.rs', 'build.rs']
                .filter((relative) => fs.existsSync(path.join(dir, relative)))
                .map((relative) => crate + '/' + relative);
            return { crate, dir, roots, externalCrates: { normal: new Set(), build: new Set() } };
        });
}

function walkRustSrc(dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkRustSrc(full, out);
        else if (entry.isFile() && entry.name.endsWith('.rs')) out.push(full);
    }
    return out;
}

function sources(root, packages) {
    const files = new Map();
    for (const { crate, dir, roots } of packages) {
        const srcDir = path.join(dir, 'src');
        if (fs.existsSync(srcDir)) {
            for (const entry of fs.readdirSync(srcDir, { recursive: true, withFileTypes: true })) {
                const full = path.join(entry.parentPath, entry.name);
                const file = crate + '/src/' + path.relative(srcDir, full).split(path.sep).join('/');
                if (entry.isDirectory()) files.set(file, null);
                else if (entry.isFile() && file.endsWith('.rs')) files.set(file, fs.readFileSync(full, 'utf8'));
            }
        }
        if (roots.some((file) => !file.startsWith(crate + '/src/'))) {
            for (const full of walkRustSrc(dir).filter((candidate) => path.dirname(candidate) === dir))
                files.set(crate + '/' + path.basename(full), fs.readFileSync(full, 'utf8'));
        }
    }
    return files;
}

function integrationTestSources(packages) {
    const testFiles = new Map();
    for (const { crate, dir } of packages) {
        const testDir = path.join(dir, 'tests');
        for (const full of walkRustSrc(testDir)) {
            const file = crate + '/tests/' + path.relative(testDir, full).split(path.sep).join('/');
            testFiles.set(file, fs.readFileSync(full, 'utf8'));
        }
    }
    return testFiles;
}

function packageCode(root, pkg) {
    const dir = packageDirectory(pkg);
    const files = [
        ...walkRustSrc(path.join(dir, 'src')),
        ...walkRustSrc(path.join(dir, 'tests')),
        ...(fs.existsSync(path.join(dir, 'build.rs')) ? [path.join(dir, 'build.rs')] : []),
    ];
    return files
        .map((file) =>
            fs
                .readFileSync(file, 'utf8')
                .replace(/\/\*[\s\S]*?\*\//g, '')
                .replace(/\/\/[^\n]*/g, ''),
        )
        .join('\n');
}

function qualifySelf(code) {
    const scopes = [];
    return code.replace(
        /\bimpl(?:\s*<[^{};]*?>)?\s+(?:[^{};]*?\s+for\s+)?(?:\w+\s*::\s*)*(\w+)\s*(?:<[^{};]*?>\s*)?\{|[{}]|\bSelf(?=\s*::\s*\w)/g,
        (token, type) => {
            if (token === 'Self') return scopes.at(-1) ?? token;
            if (token === '}') scopes.pop();
            else scopes.push(type ?? scopes.at(-1));
            return token;
        },
    );
}

function findSiblingImport(code, modules, file, dir, rootApi) {
    const depthToList = file.slice(dir.length).split('/').length - Number(/\/(?:mod|lib)\.rs$/.test(file));
    const parent = 'super::'.repeat(depthToList);
    const start = /\b(?:(?:super\s*::\s*)+|crate\s*::\s*)/g;
    let match;
    while ((match = start.exec(code))) {
        const prefix = match[0].replace(/\s/g, '');
        const throughRoot = prefix === 'crate::' || prefix === parent + 'super::';
        if (prefix !== parent && !(rootApi && throughRoot)) continue;
        const rest = code.slice(match.index + match[0].length);
        if (!rest.startsWith('{')) {
            const segment = /^(?:r#)?(\w+)/.exec(rest)?.[1];
            if (segment && modules.has(segment)) return prefix + segment;
            continue;
        }
        let depth = 0;
        let token = '';
        let afterSep = false;
        const check = () =>
            !afterSep && modules.has(token.replace(/^r#/, '')) ? prefix + '{...' + token + '...}' : null;
        for (let index = 0; index < rest.length; index++) {
            const char = rest[index];
            if (char === '{') {
                if (depth === 1) {
                    const hit = check();
                    if (hit) return hit;
                    token = '';
                    afterSep = false;
                }
                depth++;
            } else if (char === '}') {
                if (depth === 1) return check();
                depth--;
            } else if (depth === 1 && char === ',') {
                const hit = check();
                if (hit) return hit;
                token = '';
                afterSep = false;
            } else if (depth === 1 && char === ':' && rest[index + 1] === ':') {
                const hit = check();
                if (hit) return hit;
                token = '';
                afterSep = true;
                index++;
            } else if (depth === 1 && /\s/.test(char)) {
                if (token) {
                    const hit = check();
                    if (hit) return hit;
                    token = '';
                    afterSep = true;
                }
            } else if (depth === 1 && (token || !afterSep)) token += char;
        }
    }
    return null;
}

function checkSourcePolicy(files, integrationTests, packages, read, fail) {
    const allSources = new Map([...files, ...integrationTests]);
    checkSourceIndirection(allSources, read, fail);
    checkLintSuppressions(allSources, read, fail);
    const packageCrates = new Map(
        (packages ?? []).map((pkg) => [
            pkg.name.replace(/^archlens-/, ''),
            new Set(
                (pkg.dependencies ?? []).map((dependency) =>
                    (dependency.rename ?? dependency.name)?.replaceAll('-', '_'),
                ),
            ),
        ]),
    );
    let checkedFiles = 0;
    for (const [file, source] of files) {
        if (typeof source !== 'string') continue;
        checkedFiles++;
        const crate = file.split('/')[0];
        const externalCrates = packageCrates.get(crate);
        const parsed = read(file);
        const paths = [
            ...(parsed.uses ?? []).flatMap((use) => parseUseTree(use.text).map((entry) => entry.parts)),
            ...(parsed.paths ?? []).map((item) => pathParts(item.text)),
        ];
        const buildRoot = file.endsWith('/build.rs') && generatedBuildPackages.has(crate);
        if (
            !hostPackages.has(crate) &&
            !buildRoot &&
            paths.some((parts) => parts[0] === 'std' && ['fs', 'process'].includes(parts[1]))
        )
            fail(
                file,
                'host I/O is owned by CLI, store, replay, or build code; pass captured data into this crate instead',
            );
        if (crate !== 'tsrs' && paths.some((parts) => /^tsrs_/.test(parts[0] ?? '') && externalCrates?.has(parts[0])))
            fail(file, 'references a tsrs_* crate directly outside archlens-tsrs');
        if (
            crate === 'types' &&
            paths.some(
                (parts) =>
                    (['naga', 'tree_sitter'].includes(parts[0]) && externalCrates?.has(parts[0])) ||
                    (parts[0] === 'std' && ['fs', 'process'].includes(parts[1])),
            )
        )
            fail(
                file,
                'types may contain data and serialization only; move compiler, grammar, or host code to its owner',
            );
    }
    const typePackage = packages?.find((pkg) => pkg.name === 'archlens-types');
    if (typePackage) {
        const dataDependencies = new Set(['serde', 'serde_json', 'thiserror']);
        for (const dep of typePackage.dependencies ?? []) {
            if (dataDependencies.has(dep.name)) continue;
            fail(
                'types/Cargo.toml',
                'remove implementation dependency ' +
                    (dep.name ?? '<unnamed>') +
                    '; keep data and serialization dependencies only',
            );
        }
    }
    return checkedFiles;
}

function production(source) {
    let test = false;
    let depth = 0;
    const code = source.replace(
        /\/\/[^\n]*|\/\*[\s\S]*?\*\/|r(#+)"[\s\S]*?"\1|"(?:\\.|[^"\\])*"|'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|.)|[^\\'\n])'|#\s*\[\s*(?:test|cfg\s*\(\s*(?:test|all\s*\(\s*test\s*,[^\]]*\))\s*\))\s*\]|[{};]|[^/"'r#{};]+|./g,
        (part) => {
            if (!test && part.startsWith('#') && part.length > 1) {
                test = true;
                return '#[test]';
            }
            if (test) {
                if (part === '{') depth++;
                if ((part === ';' && !depth) || (part === '}' && --depth === 0)) test = false;
                return '';
            }
            if (part.startsWith('//') || part.startsWith('/*') || (part.startsWith("'") && part.length > 1)) return ' ';
            if (/^(?:r#+)?"/.test(part) && !/^"[\w-]+"$/.test(part)) {
                return /^(?:r#+)?"\s*<(?:svg|rect|text|line|path|g|defs)(?:\s|>)/.test(part) ? '"<svg>"' : '""';
            }
            return part;
        },
    );
    return code.replace(/(?:#\s*\[[^\]]*\]\s*)*#\[test\]/g, ' ');
}

module.exports = {
    checkSourcePolicy,
    findSiblingImport,
    integrationTestSources,
    packageCode,
    packageSpecs,
    production,
    qualifySelf,
    sources,
    walkRustSrc,
};
