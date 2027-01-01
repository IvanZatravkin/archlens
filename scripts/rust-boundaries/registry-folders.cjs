'use strict';

const path = require('node:path').posix;

const fileRegistries = new Set(['commands', 'steps']);

function expectedEntry(name, dir, module) {
    return fileRegistries.has(name) ? path.join(dir, module + '.rs') : path.join(dir, module, 'mod.rs');
}

function registryDirectory(name, dir, module) {
    return path.join(dir, module);
}

function hasRustDescendant(directory, files) {
    const prefix = directory + '/';
    for (const [file, source] of files)
        if (file.startsWith(prefix) && file.endsWith('.rs') && typeof source === 'string') return true;
    return false;
}

function supportModule(base, support) {
    return [...support].some((name) => path.basename(name, '.rs') === base);
}

function failAt(fail, file, message) {
    fail(file, message);
}

function sectionEntry(dir, module, model) {
    return path.join(dir, module, model ? 'model.rs' : 'mod.rs');
}

function checkSectionMount(owner, files, read, model, modules, fail) {
    const parsed = typeof files.get(owner) === 'string' && read ? read(owner) : undefined;
    const definitions = (parsed?.macros ?? []).filter((macro) => macro.name === 'sections');
    const code = parsed?.code ?? '';
    const modDecl = (name) =>
        model
            ? new RegExp('\\bmod\\s+' + name + '\\s*\\{\\s*pub\\s*\\(\\s*super\\s*\\)\\s+mod\\s+model\\s*;\\s*\\}')
            : new RegExp('\\bmod\\s+' + name + '\\s*;');
    const pubDecl = (name) =>
        model
            ? new RegExp(
                  '\\bmod\\s+' + name + '\\s*\\{\\s*pub\\s*(?:\\(\\s*(?!super\\s*\\))[^)]*\\))?\\s*mod\\s+model\\s*;',
              )
            : new RegExp('\\bpub\\s*(?:\\([^)]*\\))?\\s*mod\\s+' + name + '\\b');
    const ok =
        definitions.length === 1 && [...modules].every((name) => modDecl(name).test(code) && !pubDecl(name).test(code));
    if (!ok)
        failAt(
            fail,
            owner,
            'mount each sections entry as ' + (model ? 'mod <name> { pub(super) mod model; }' : 'mod <name>;'),
        );
}

function checkRegistryFolders({ name, file, modFile, definitionFiles, entries, files, read, fail, formatSupport }) {
    const roots = definitionFiles?.length ? definitionFiles : [modFile];
    for (const owner of roots) {
        const dir = path.dirname(owner);
        const modules = new Set(entries.map((entry) => entry.module));
        const support = name === 'formats' && owner === modFile ? formatSupport : new Set();
        const expectedFile = (module) => expectedEntry(name, dir, module);
        const model = name === 'sections' && owner === roots[0];
        if (name === 'sections') checkSectionMount(owner, files, read, model, modules, fail);
        for (const entry of entries) {
            if (name === 'sections') {
                entry.definitionFiles = roots.map((definition, index) =>
                    sectionEntry(path.dirname(definition), entry.module, index === 0),
                );
                entry.file = entry.definitionFiles[0];
            } else if (!entry.file) entry.file = expectedFile(entry.module);
        }
        for (const [child, source] of files) {
            if (path.dirname(child) !== dir || child === owner) continue;
            const base = path.basename(child);
            if (source === null) {
                if (modules.has(base)) {
                    const entry = entries.find((candidate) => candidate.module === base);
                    const directFile = path.join(dir, base + '.rs');
                    const nestedEntry = path.join(dir, base, 'mod.rs');
                    if (name === 'sections') {
                        const substitute = path.join(dir, base, model ? 'mod.rs' : 'model.rs');
                        if (typeof files.get(directFile) === 'string')
                            failAt(
                                fail,
                                directFile,
                                'remove the alternative module entry; keep ' +
                                    (entry?.definitionFiles[roots.indexOf(owner)] ?? nestedEntry),
                            );
                        if (typeof files.get(substitute) === 'string')
                            failAt(
                                fail,
                                substitute,
                                'remove the alternative section entry; keep ' +
                                    (entry?.definitionFiles[roots.indexOf(owner)] ?? nestedEntry),
                            );
                    } else if (fileRegistries.has(name)) {
                        if (typeof files.get(directFile) !== 'string')
                            failAt(fail, child, 'keep the registered ' + base + '.rs entry beside its child directory');
                        if (typeof files.get(nestedEntry) === 'string')
                            failAt(
                                fail,
                                child,
                                'remove the alternative ' + base + '/mod.rs entry; keep ' + base + '.rs',
                            );
                    } else {
                        if (typeof files.get(nestedEntry) !== 'string')
                            failAt(
                                fail,
                                child,
                                'supply registered module ' + nestedEntry + ' and mount it from ' + owner,
                            );
                        if (typeof files.get(directFile) === 'string')
                            failAt(fail, directFile, 'remove the alternative module entry; keep ' + nestedEntry);
                    }
                    if (entry && name !== 'sections') entry.file = expectedFile(base);
                } else if (supportModule(base, support)) {
                    const supportFile = [...support].find((name) => path.basename(name, '.rs') === base);
                    const directFile = path.join(dir, supportFile);
                    const nestedEntry = path.join(dir, base, 'mod.rs');
                    if (typeof files.get(directFile) !== 'string')
                        failAt(fail, child, 'keep ' + directFile + ' beside its declared child directory');
                    if (typeof files.get(nestedEntry) === 'string')
                        failAt(fail, child, 'remove the alternative ' + base + '/mod.rs; keep ' + directFile);
                } else {
                    failAt(fail, child, 'remove this free registry directory or register it once in ' + file);
                }
                if (!hasRustDescendant(child, files))
                    failAt(fail, child, 'remove this free directory or add and mount a Rust module beneath it');
                continue;
            }
            if (!child.endsWith('.rs')) continue;
            if (base === path.basename(owner) || support.has(base)) continue;
            const module = base.replace(/\.rs$/, '');
            if (modules.has(module) && !fileRegistries.has(name)) {
                const entry = entries.find((candidate) => candidate.module === module);
                const target =
                    name === 'sections'
                        ? entry?.definitionFiles[roots.indexOf(owner)]
                        : registryDirectory(name, dir, module) + '/mod.rs';
                failAt(fail, child, 'remove the alternative module entry; mount ' + target);
            } else if (!modules.has(module) || !fileRegistries.has(name))
                failAt(
                    fail,
                    child,
                    'register the module once in ' +
                        file +
                        ' using ' +
                        (fileRegistries.has(name) ? '<name>.rs' : '<name>/mod.rs'),
                );
        }
        for (const entry of entries) {
            const expected =
                name === 'sections' ? entry.definitionFiles[roots.indexOf(owner)] : expectedFile(entry.module);
            if (typeof files.get(expected) !== 'string')
                failAt(fail, owner, 'supply ' + expected + ' and mount it through the registry');
        }
        for (const supportFile of support) {
            const expected = path.join(dir, supportFile);
            if (typeof files.get(expected) !== 'string')
                failAt(fail, owner, 'supply shared input contract ' + supportFile + ' through ' + file);
        }
    }
}

module.exports = { checkRegistryFolders };
