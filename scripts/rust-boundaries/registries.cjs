'use strict';

const path = require('node:path').posix;
const { checkRegistryFolders } = require('./registry-folders.cjs');
const { checkDispatch } = require('./registry-dispatch.cjs');

function registry(listFile, modFile = listFile) {
    return { listFile, modFile };
}

const sections = registry('report-model/src/sections/mod.rs');
sections.definitionFiles = [
    'report-model/src/sections/mod.rs',
    'report/src/sections/mod.rs',
    'report-render/src/sections/mod.rs',
];

const registries = {
    languages: registry('types/src/languages/mod.rs'),
    commands: registry('cli/src/commands/mod.rs'),
    formats: registry('core/src/format_list.rs', 'inputs/src/formats/mod.rs'),
    views: registry('pictures/src/views/mod.rs'),
    sources: registry('evidence/src/lib.rs'),
    sections,
    steps: registry('query/src/query/steps/mod.rs'),
};

const formatSupport = new Set(['load.rs', 'registry.rs', 'validate.rs']);

function rows(name, body) {
    if (name === 'sources')
        return body
            .split(',')
            .filter((row) => row.trim())
            .map((row) => {
                const module = row.trim().replace(/^r#/, '');
                return { module, variant: module, key: module };
            });
    if (name === 'commands')
        return body
            .split(';')
            .filter((row) => row.trim())
            .map((row) => {
                const [, variant, key, module] =
                    /^\s*(\w+)\s*=>\s*\(\s*"([\w-]+)"\s*,\s*(\w+)\s*\)\s*$/.exec(row) ?? [];
                return { module, variant, key };
            });
    if (name === 'sections')
        return body
            .split(',')
            .filter((row) => row.trim())
            .map((row) => {
                const [, module, variant, field, key, place, check, wire] =
                    /^\s*(\w+)\s+(\w+)\s+(\w+)\s+"([\w-]+)"\s+(\w+)\s+(\d+)\s+(\d+)\s*$/.exec(row) ?? [];
                return { module, variant, field, key, place, check, wire };
            });
    return body
        .split(',')
        .filter((row) => row.trim())
        .map((row) => {
            const [module, variant, field] = row.trim().split(/\s+/);
            return {
                module: module?.replace(/^r#/, ''),
                variant: variant?.split('(')[0],
                field: name === 'formats' ? field : undefined,
                key: ['formats', 'views', 'steps'].includes(name)
                    ? /"([\w-]+)"/.exec(row)?.[1]
                    : module?.replace(/^r#/, ''),
                measured: name === 'formats' && /\[\s*\w/.test(row) ? field : undefined,
                hook: name === 'formats' ? /\+\s*(\w+)/.exec(row)?.[1] : undefined,
            };
        });
}

function callbackBody(file, name, files, read, fail) {
    const source = typeof files.get(file) === 'string' ? read(file) : undefined;
    const macroName = 'with_' + name;
    const definitions = (source?.macros ?? []).filter((macro) => macro.name === macroName);
    if (definitions.length !== 1) {
        fail(
            file,
            'define one exported ' +
                macroName +
                '! macro and remove duplicate or missing ' +
                (name === 'sections' ? 'section' : 'language') +
                ' lists',
        );
        return '';
    }
    const raw = files.get(file);
    const code = raw.slice(definitions[0].start, definitions[0].end);
    const parameters = [...code.matchAll(/\(\s*\$(\w+)\s*:\s*ident\s*\)\s*=>/g)];
    const expansions = [...code.matchAll(/\$(\w+)\s*!\s*\{([^{}]*)\}/g)];
    const rows = name === 'sections' ? 'section' : 'language';
    if (
        !new RegExp('#\\s*\\[\\s*macro_export\\s*\\]\\s*macro_rules!\\s*' + macroName + '\\b').test(raw) ||
        parameters.length !== 1 ||
        expansions.length !== 1 ||
        parameters[0][1] !== expansions[0][1]
    ) {
        fail(file, 'export one ' + macroName + '! callback arm that expands the shared ' + rows + ' rows');
        return '';
    }
    return expansions[0][2];
}

function sectionBody(file, files, read, fail) {
    return callbackBody(file, 'sections', files, read, fail);
}

function languageBody(file, files, read, fail) {
    return callbackBody(file, 'languages', files, read, fail);
}

function checkSectionDefinitions(file, definitionFiles, files, read, fail) {
    for (const definition of definitionFiles) {
        const parsed = typeof files.get(definition) === 'string' ? read(definition) : undefined;
        const source = parsed?.code ?? '';
        const calls = [...source.matchAll(/\b(?:archlens_report_model\s*::\s*)?with_sections!\s*\(\s*(\w+)\s*\)/g)];
        const model = definition === file;
        const expected = model
            ? /\bwith_sections!\s*\(\s*sections\s*\)/
            : /\barchlens_report_model\s*::\s*with_sections!\s*\(\s*sections\s*\)/;
        if (calls.length !== 1 || calls[0][1] !== 'sections' || !expected.test(source))
            fail(
                definition,
                'invoke sections! through ' +
                    (model ? 'with_sections!(sections)' : 'archlens_report_model::with_sections!(sections)'),
            );
        if ((parsed?.macros ?? []).filter((macro) => macro.name === 'sections').length !== 1)
            fail(definition, 'define one local sections! callback for the shared with_sections! rows');
    }
}

function checkLanguageDefinitions(file, files, read, fail) {
    for (const [definition, callback, qualified] of [
        [file, 'languages', 'crate::with_languages!'],
        ['lang-syntax/src/languages/mod.rs', 'grammar_tables', 'archlens_types::with_languages!'],
    ]) {
        const parsed = typeof files.get(definition) === 'string' ? read(definition) : undefined;
        const code = parsed?.code ?? '';
        const calls = [
            ...code.matchAll(/\b(?:archlens_types\s*::\s*)?(?:crate\s*::\s*)?with_languages!\s*\(\s*(\w+)\s*\)/g),
        ];
        const expected = new RegExp(
            '\\b' + qualified.replace(/::/g, '\\s*::\\s*') + '\\s*\\(\\s*' + callback + '\\s*\\)',
        );
        if (calls.length !== 1 || calls[0][1] !== callback || !expected.test(code))
            fail(definition, 'invoke with_languages! through ' + qualified + '(' + callback + ')');
        if ((parsed?.macros ?? []).filter((macro) => macro.name === callback).length !== 1)
            fail(definition, 'define one local ' + callback + '! callback for with_languages! rows');
    }
}

function checkFormatContract(files, read, fail, modFile) {
    for (const [owner, children] of [
        [modFile, formatSupport],
        ['core/src/connectors/mod.rs', ['checks.rs', 'model.rs', 'runtime.rs', 'istanbul_coverage.rs']],
        ['core/src/diagram/mod.rs', ['links.rs']],
        ['core/src/runtime/mod.rs', ['model.rs']],
        ['runtime/src/runtime/mod.rs', ['profile.rs']],
    ]) {
        const source = typeof files.get(owner) === 'string' ? read(owner).code : '';
        for (const child of children) {
            const moduleName = path.basename(child, '.rs');
            if (
                typeof files.get(path.join(path.dirname(owner), child)) !== 'string' ||
                !new RegExp('\\bpub\\s+mod\\s+' + moduleName + '\\s*;').test(source)
            )
                fail(owner, 'declare shared input contract pub mod ' + moduleName + '; and supply ' + child);
        }
    }
}

function validateEntries(name, file, entries, fail) {
    const fields = ['module', 'variant', 'key'];
    if (name === 'formats' || name === 'sections') fields.push('field');
    if (name === 'sections') fields.push('check', 'wire');
    for (const entry of entries) {
        const valid =
            /^\w+$/.test(entry.module ?? '') &&
            /^\w+$/.test(entry.variant ?? '') &&
            /^[\w-]+$/.test(entry.key ?? '') &&
            (name !== 'formats' || /^\w+$/.test(entry.field ?? '')) &&
            (name !== 'sections' ||
                (/^\w+$/.test(entry.field ?? '') && /^\d+$/.test(entry.check ?? '') && /^\d+$/.test(entry.wire ?? '')));
        if (!valid)
            fail(
                file,
                'supply a module, variant, ' +
                    (name === 'formats' || name === 'sections' ? 'field, ' : '') +
                    (name === 'sections'
                        ? 'wire name and numeric check/wire ranks for each '
                        : 'and wire name for each ') +
                    name +
                    '! entry',
            );
    }
    for (const field of fields) {
        const seen = new Set();
        for (const entry of entries) {
            const value = entry[field];
            if (seen.has(value))
                fail(
                    file,
                    name === 'sections' && (field === 'check' || field === 'wire')
                        ? 'use a unique ' + field + ' rank in sections! for ' + value
                        : 'use a unique ' + field + ' in ' + name + '! for ' + value,
                );
            seen.add(value);
        }
    }
}

function readRegistries(files, read, fail) {
    const lists = {};
    for (const [name, config] of Object.entries(registries)) {
        const { listFile: file, modFile } = config;
        const definitionFiles = config.definitionFiles ?? [modFile];
        const source = typeof files.get(file) === 'string' ? read(file) : undefined;
        const body =
            name === 'sections'
                ? sectionBody(file, files, read, fail)
                : name === 'languages'
                  ? languageBody(file, files, read, fail)
                  : ([
                        ...(source?.code ?? '').matchAll(new RegExp('\\b' + name + '!\\s*\\{([^{}]*)\\}', 'g')),
                    ][0]?.[1] ?? '');
        const calls =
            name === 'sections' || name === 'languages'
                ? (source?.macros ?? []).filter((macro) => macro.name === 'with_' + name)
                : [...(source?.code ?? '').matchAll(new RegExp('\\b' + name + '!\\s*\\{([^{}]*)\\}', 'g'))];
        const entries = rows(name, body).filter((entry) => {
            const valid =
                /^\w+$/.test(entry.module ?? '') &&
                /^\w+$/.test(entry.variant ?? '') &&
                /^[\w-]+$/.test(entry.key ?? '');
            if (!valid) fail(file, 'supply a module, variant and wire name for each ' + name + '! entry');
            return valid;
        });
        if (calls.length !== 1 || !entries.length) {
            const listName =
                name === 'sections'
                    ? 'with_sections! callback'
                    : name === 'languages'
                      ? 'with_languages! callback'
                      : name + '! list';
            fail(file, 'provide exactly one nonempty ' + listName);
        }
        validateEntries(name, file, entries, fail);
        if (name === 'formats') checkFormatContract(files, read, fail, modFile);
        if (name === 'languages') checkLanguageDefinitions(file, files, read, fail);
        if (name === 'sections') checkSectionDefinitions(file, definitionFiles, files, read, fail);
        checkRegistryFolders({ name, file, modFile, definitionFiles, entries, files, read, fail, formatSupport });
        lists[name] = { file, modFile, definitionFiles, entries, dir: path.dirname(modFile) };
    }
    for (const file of files.keys()) {
        if (/^cli\/src\/cmd_[^/]+\.rs$/.test(file))
            fail(file, 'remove obsolete forwarding file; put command implementations in cli/src/commands');
    }
    return lists;
}

module.exports = { registry, registries, formatSupport, readRegistries, checkDispatch };
