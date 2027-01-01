'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { production, walkRustSrc } = require('./source.cjs');
const { registries, formatSupport, registry } = require('./registries.cjs');

function finding(file, rule) {
    console.error('[check-rust-boundaries] FAIL: crates/archlens-' + file + ': ' + rule);
    process.exitCode = 1;
}

const ROOT = path.resolve(__dirname, '../..');
const LISTS = {
    languages: registries.languages,
    commands: registries.commands,
    formats: registries.formats,
    views: registries.views,
    steps: registries.steps ?? registry('query/src/query/steps/mod.rs'),
    sources: registries.sources,
    sections: registries.sections,
};
function languageRows(source, file, report) {
    const definitions = [...source.matchAll(/\bmacro_rules!\s+with_languages\b/g)];
    const emissions = [
        ...source.matchAll(
            /\bmacro_rules!\s+with_languages\s*\{\s*\(\s*\$emit\s*:\s*ident\s*\)\s*=>\s*\{\s*\$emit\s*!\s*\{([^{}]*)\}\s*\}\s*;\s*\}/g,
        ),
    ];
    const calls = [...source.matchAll(/\$emit\s*!\s*\{/g)];
    const rows = (emissions[0]?.[1] ?? '')
        .split(',')
        .map((row) => row.trim())
        .filter(Boolean);
    if (
        definitions.length !== 1 ||
        emissions.length !== 1 ||
        calls.length !== 1 ||
        !rows.length ||
        !/#\s*\[\s*macro_export\s*\]\s*macro_rules!\s*with_languages\b/.test(source)
    )
        report(file, 'provide one nonempty with_languages! callback');
    return rows.flatMap((row) => {
        const fields = /^(?:r#)?(\w+)\s+((?:r#)?\w+)(?:\(\s*(\w+)\s*\))?(?:\s*=>\s*(\w+))?$/.exec(row);
        if (!fields) {
            report(file, 'use module, variant, optional table, and optional dispatch in with_languages!');
            return [];
        }
        const module = fields[1].replace(/^r#/, '');
        return [
            { row, module, variant: fields[2].replace(/^r#/, ''), table: fields[3], dispatch: fields[4], key: module },
        ];
    });
}

function commandRows(source, file, report) {
    const calls = [...source.matchAll(/\bcommands!\s*\{([^}]*)\}/g)];
    const rows = (calls[0]?.[1] ?? '')
        .split(';')
        .map((row) => row.trim())
        .filter(Boolean);
    if (calls.length !== 1 || !rows.length) report(file, 'provide one nonempty commands! list');
    return rows.flatMap((row) => {
        const fields = /^(\w+)\s*=>\s*\(\s*"([\w-]+)"\s*,\s*(\w+)\s*\)$/.exec(row);
        if (!fields) {
            report(file, 'use a variant, unique wire name, and module in commands!');
            return [];
        }
        return [{ row, variant: fields[1], key: fields[2], module: fields[3] }];
    });
}

function macroModules(root = ROOT) {
    const roots = [...Object.values(LISTS), registries.languages, registries.commands].filter(Boolean);
    const files = roots.flatMap(({ modFile, definitionFiles }) =>
        definitionFiles?.length ? definitionFiles : [modFile],
    );
    return [
        ...new Set(files.flatMap((file) => walkRustSrc(path.dirname(path.join(root, 'crates', 'archlens-' + file))))),
    ];
}

function extractRegistrationKeys(name, file, id, code, keys, report) {
    const definitions =
        name === 'sources'
            ? /\bFamily\s*\{[^{}]*\}/g
            : /\bconst\s+\w*KINDS\s*:[^=]+=\s*&?\[[^\]]*\]|\b\w+_kinds!\s*\{[^}]*\}/g;
    const keyPattern = name === 'sources' ? /\b(provider|kind)\s*:\s*"([\w-]+)"(?=\s*[,}])/g : /"([\w-]+)"/g;
    let found = 0;
    let incomplete = false;
    for (const [definition] of code.matchAll(definitions)) {
        const matches = [...definition.matchAll(keyPattern)];
        if (name === 'sources' && new Set(matches.map((match) => match[1])).size !== 2) incomplete = true;
        for (const match of matches) {
            const key = match.at(-1);
            found++;
            if (keys.has(key) && keys.get(key) !== id) report(file, 'register ' + key + ' under only one module');
            keys.set(key, id);
        }
    }
    if (!found || incomplete) {
        const how =
            name === 'sources' ? 'literal strings in every Family { provider, kind }' : 'const *KINDS or *_kinds!';
        report(file, 'declare statically discoverable keys for ' + id + ' with ' + how + ' at ' + id + '/mod.rs');
    }
}

function sectionRows(source, file, report) {
    const definitions = [...source.matchAll(/\bmacro_rules!\s+with_sections\b/g)];
    const emissions = [
        ...source.matchAll(
            /\bmacro_rules!\s+with_sections\s*\{\s*\(\s*\$emit\s*:\s*ident\s*\)\s*=>\s*\{\s*\$emit\s*!\s*\{([^{}]*)\}\s*\}\s*;\s*\}/g,
        ),
    ];
    const calls = [...source.matchAll(/\$emit\s*!\s*\{/g)];
    const rows = (emissions[0]?.[1] ?? '')
        .split(',')
        .map((row) => row.trim())
        .filter(Boolean);
    if (definitions.length !== 1 || emissions.length !== 1 || calls.length !== 1 || !rows.length)
        report(file, 'provide one nonempty with_sections! token list');
    return rows.flatMap((row) => {
        const fields = /^(?:r#)?\w+\s+(?:r#)?\w+\s+(?:r#)?\w+\s+("[\w-]+")\s+(?:r#)?\w+\s+(\d+)\s+(\d+)$/.exec(row);
        if (!fields) {
            report(file, 'use module, variant, field, key, placement and literal ranks in with_sections!');
            return [];
        }
        const [module, variant, field] = row.split(/\s+/);
        return [{ row, module, variant, field, key: fields[1].slice(1, -1), check: fields[2], wire: fields[3] }];
    });
}

function sectionCallback(definitionFile, root, modules, report) {
    const absolute = path.join(root, 'crates', 'archlens-' + definitionFile);
    const source = fs.existsSync(absolute) ? production(fs.readFileSync(absolute, 'utf8')) : '';
    const macros = [...source.matchAll(/\bmacro_rules!\s+sections\b/g)];
    const copiedLists = [...source.matchAll(/\bsections!\s*\{/g)];
    const matcher =
        /\(\s*\$\(\s*\$module\s*:\s*ident\s+\$variant\s*:\s*ident\s+\$field\s*:\s*ident\s+\$key\s*:\s*literal\s+\$place\s*:\s*ident\s+\$check\s*:\s*literal\s+\$wire\s*:\s*literal\s*,\s*\)\s*\+\s*\)\s*=>/g;
    const crate = definitionFile.split('/')[0];
    const modDecl =
        crate === 'report-model'
            ? (name) =>
                  new RegExp('\\bmod\\s+' + name + '\\s*\\{\\s*pub\\s*\\(\\s*super\\s*\\)\\s+mod\\s+model\\s*;\\s*\\}')
            : (name) => new RegExp('\\bmod\\s+' + name + '\\s*;');
    const missing = [...modules].filter((name) => !modDecl(name).test(source));
    const invocation =
        crate === 'report-model'
            ? /\b(?:crate\s*::\s*)?with_sections!\s*\(\s*sections\s*\)\s*;/g
            : /\barchlens_report_model\s*::\s*with_sections!\s*\(\s*sections\s*\)\s*;/g;
    const calls = [...source.matchAll(invocation)];
    if (macros.length !== 1 || copiedLists.length || !matcher.test(source) || missing.length || calls.length !== 1)
        report(definitionFile, 'define and invoke the registered sections! callback to mount section modules');
}

function registeredModuleFile(name, definitionFile, module, root) {
    const dir = path.dirname(path.join(root, 'crates', 'archlens-' + definitionFile));
    if (name === 'steps' || name === 'commands') return path.join(dir, module + '.rs');
    if (name === 'sections' && definitionFile.startsWith('report-model/')) return path.join(dir, module, 'model.rs');
    return path.join(dir, module, 'mod.rs');
}

function crateRelative(root, absolute) {
    return path
        .relative(path.join(root, 'crates'), absolute)
        .split(path.sep)
        .join('/')
        .replace(/^archlens-/, '');
}

function checkSectionMounts(definitionFile, root, modules, file, report) {
    const dir = path.dirname(path.join(root, 'crates', 'archlens-' + definitionFile));
    const expected = new Set(modules);
    for (const child of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        if (child.name === path.basename(definitionFile)) continue;
        if (!child.isDirectory() && !child.name.endsWith('.rs')) continue;
        if (!child.isDirectory() || !expected.delete(child.name)) {
            const childKind = definitionFile.startsWith('report-model/') ? '<name>/model.rs' : '<name>/mod.rs';
            report(file, 'register ' + child.name + ' once in sections! and use ' + childKind);
        } else if (!fs.existsSync(registeredModuleFile('sections', definitionFile, child.name, root))) {
            report(file, 'supply the registered module ' + child.name);
        }
    }
    for (const missing of expected) report(file, 'supply the registered module ' + missing);
}

function validateRegistrationRows(name, rows, file, dir, keys, fields, modules, variants, report) {
    const ranks = { check: new Set(), wire: new Set() };
    const unique = (set, key) => {
        if (!key || set.has(key)) report(file, 'remove duplicate or empty registration for ' + key);
        set.add(key);
    };
    for (const registration of rows) {
        const { module, variant, field } = registration;
        const id = (module ?? '').replace(/^r#/, '');
        if (!/^\w+$/.test(id)) {
            report(file, 'use a module identifier in ' + name + '!');
            continue;
        }
        unique(modules, id);
        if (name !== 'sources') {
            if (variant && /^\w+$/.test(variant)) unique(variants, variant);
            else report(file, 'supply a variant identifier for ' + id);
            const key = registration.key;
            if (!key || keys.has(key)) report(file, 'use a unique nonempty wire name for ' + id);
            else keys.set(key, id);
        }
        if (name === 'sources' || name === 'formats') {
            const owner = path.join(dir, id, 'mod.rs');
            if (fs.existsSync(owner))
                extractRegistrationKeys(name, file, id, production(fs.readFileSync(owner, 'utf8')), keys, report);
        }
        if (name === 'sections' || name === 'formats') {
            if (!field || fields.has(field)) report(file, 'remove duplicate or empty registration for ' + field);
            fields.set(field, id);
        }
        if (name === 'sections') {
            for (const kind of ['check', 'wire']) {
                const rank = Number(registration[kind]);
                if (!Number.isSafeInteger(rank) || rank < 0 || rank >= rows.length || ranks[kind].has(rank))
                    report(file, 'use unique in-range ' + kind.toUpperCase() + ' ranks in with_sections!');
                ranks[kind].add(rank);
            }
        }
    }
}

function checkDefinitionFiles(name, definitionFiles, root, modules, file, report) {
    for (const definitionFile of definitionFiles) {
        const definitionDir = path.dirname(path.join(root, 'crates', 'archlens-' + definitionFile));
        if (name === 'sections') {
            sectionCallback(definitionFile, root, modules, report);
            checkSectionMounts(definitionFile, root, modules, file, report);
            continue;
        }
        const fileEntries = name === 'steps' || name === 'commands';
        const expected = new Set([...modules].map((module) => (fileEntries ? module + '.rs' : module)));
        if (name === 'formats') for (const child of formatSupport) expected.add(child);
        for (const child of fs.existsSync(definitionDir)
            ? fs.readdirSync(definitionDir, { withFileTypes: true })
            : []) {
            if (child.name === path.basename(definitionFile)) continue;
            if (!child.isDirectory() && !child.name.endsWith('.rs')) continue;
            if (name === 'commands' && child.isDirectory() && modules.has(child.name)) {
                const directFile = path.join(definitionDir, child.name + '.rs');
                const nestedEntry = path.join(definitionDir, child.name, 'mod.rs');
                if (!fs.existsSync(directFile))
                    report(file, 'keep registered command module ' + child.name + '.rs beside its child directory');
                if (fs.existsSync(nestedEntry))
                    report(
                        file,
                        'remove alternative command module ' + child.name + '/mod.rs; keep ' + child.name + '.rs',
                    );
                continue;
            }
            if (
                name === 'formats' &&
                child.isDirectory() &&
                formatSupport.has(child.name + '.rs') &&
                !modules.has(child.name) &&
                fs.existsSync(path.join(definitionDir, child.name + '.rs'))
            )
                continue;
            const valid =
                fileEntries || (name === 'formats' && formatSupport.has(child.name))
                    ? child.isFile()
                    : child.isDirectory() && fs.existsSync(path.join(definitionDir, child.name, 'mod.rs'));
            if (!valid || !expected.delete(child.name))
                report(
                    file,
                    'register ' +
                        child.name +
                        ' once in ' +
                        name +
                        '! and use ' +
                        (fileEntries ? '<name>.rs' : '<name>/mod.rs'),
                );
        }
        for (const missing of expected) report(file, 'supply the registered module ' + missing);
    }
}

function registrations(name, config, report, root) {
    const file = config?.listFile ?? name;
    const modFile = config?.modFile;
    if (!modFile) {
        report(file, 'provide a module root for ' + name + '!');
        return {
            name,
            file,
            modFile,
            definitionFiles: [],
            modules: new Set(),
            keys: new Map(),
            fields: new Map(),
            variants: new Set(),
            entries: [],
        };
    }
    const configuredFiles = Array.isArray(config.definitionFiles) ? config.definitionFiles : [];
    const definitionFiles = configuredFiles.length
        ? configuredFiles.filter((file) => typeof file === 'string')
        : [modFile];
    if (
        name === 'sections' &&
        (configuredFiles.length !== 3 || definitionFiles.length !== 3 || new Set(definitionFiles).size !== 3)
    )
        report(file, 'provide three unique section definition files');
    const dir = path.dirname(path.join(root, 'crates', 'archlens-' + modFile));
    const listPath = path.join(root, 'crates', 'archlens-' + file);
    const source = fs.existsSync(listPath) ? production(fs.readFileSync(listPath, 'utf8')) : '';
    let rows;
    if (name === 'languages') rows = languageRows(source, file, report);
    else if (name === 'commands') rows = commandRows(source, file, report);
    else if (name === 'sections') rows = sectionRows(source, file, report);
    else {
        const calls = [...source.matchAll(new RegExp('\\b' + name + '!\\s*\\{([^}]*)\\}', 'g'))];
        const found = (calls[0]?.[1] ?? '')
            .split(',')
            .map((row) => row.trim())
            .filter(Boolean);
        if (calls.length !== 1 || !found.length) report(file, 'provide one nonempty ' + name + '! list');
        rows = found.map((row) => {
            const [module, variant, field] = row.split(/\s+/);
            return { row, module, variant, field, key: /"([\w-]+)"/.exec(row)?.[1] };
        });
    }
    const modules = new Set();
    const keys = new Map();
    const fields = new Map();
    const variants = new Set();
    validateRegistrationRows(name, rows, file, dir, keys, fields, modules, variants, report);
    checkDefinitionFiles(name, definitionFiles, root, modules, file, report);
    const entries = [...modules].map((module) => ({
        module,
        file: crateRelative(root, registeredModuleFile(name, modFile, module, root)),
        definitionFiles: definitionFiles.map((definitionFile) =>
            crateRelative(root, registeredModuleFile(name, definitionFile, module, root)),
        ),
    }));
    return { name, file, modFile, definitionFiles, modules, keys, fields, variants, entries };
}

function readSourceRegistrations(report = finding, root = ROOT) {
    return Object.entries(LISTS).map(([name, config]) => registrations(name, config, report, root));
}

module.exports = { extractRegistrationKeys, macroModules, readSourceRegistrations };
