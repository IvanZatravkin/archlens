'use strict';

const sectionCrates = new Set(['report-model', 'report', 'report-render']);
const legacySectionList = 'report/src/sections/mod.rs';
const { parseUseTree } = require('./use-tree.cjs');

function privateModules(mod, macro, expectedNames) {
    if (!mod || mod.generated?.macro !== macro || !mod.generated.names.length) return false;
    const names = expectedNames ?? mod.generated.names;
    return names.every((name) => mod.children.get(name)?.mountVisibility === 'private');
}

function sectionMounts(state) {
    if (!state.lists.sections || !sectionCrates.has(state.crate)) return;
    const entries = state.lists.sections.entries ?? [];
    if (!entries.length || !entries.every((entry) => entry.file && Array.isArray(entry.definitionFiles))) {
        if (state.crate === 'report') legacySectionMounts(state.rootModules[0], state);
        return;
    }
    sharedSectionMounts(state, entries);
}

function sharedSectionMounts(state, entries) {
    const root = state.rootModules[0];
    const sections = root?.children.get('sections');
    const sectionFile = state.crate + '/src/sections/mod.rs';
    const listFile = 'report-model/src/sections/mod.rs';
    const visibility = state.crate === 'report-render' ? 'private' : 'pub';
    if (sections?.file !== sectionFile || sections.mountVisibility !== visibility)
        state.fail(
            root?.file ?? listFile,
            'mount ' + (visibility === 'pub' ? 'pub ' : '') + 'mod sections from ' + sectionFile,
        );
    const callbackPath =
        state.crate === 'report-model'
            ? '(?:crate\\s*::\\s*)?with_sections'
            : 'archlens_report_model\\s*::\\s*with_sections';
    const source = sections ? state.read(sections.file).code : '';
    const calls = [...source.matchAll(new RegExp('\\b' + callbackPath + '!\\s*\\(\\s*sections\\s*\\)\\s*;', 'g'))];
    const localMount =
        state.crate === 'report-model'
            ? entries.every((entry) => {
                  const child = sections?.children.get(entry.module);
                  const model = child?.children.get('model');
                  return child?.mountVisibility === 'private' && model?.mountVisibility === 'pub(super)';
              })
            : privateModules(
                  sections,
                  'sections',
                  entries.map((entry) => entry.module),
              );
    if (
        !sections ||
        sections.generated?.registry !== 'sections' ||
        !localMount ||
        sections.template?.file !== sections.file ||
        calls.length !== 1
    )
        state.fail(
            sections?.file ?? sectionFile,
            state.crate === 'report-model'
                ? 'invoke sections! through crate::with_sections!(sections) and mount each model with pub(super) mod model;'
                : 'invoke sections! through archlens_report_model::with_sections!(sections) and keep private declarations at the registered mounts',
        );
    const positions = new Map(['report-model', 'report', 'report-render'].map((crate, index) => [crate, index]));
    const expectedNames = new Set();
    for (const entry of entries)
        checkSectionEntry(state, sections, listFile, entry, positions.get(state.crate), expectedNames);
    for (const child of sections?.children.values() ?? []) {
        if (!expectedNames.has(child.name))
            state.fail(
                child.file,
                'remove the unregistered section module or add it to the shared with_sections! rows',
            );
    }
    if (state.crate === 'report-render') checkRenderBarExports(state, root);
}

function checkRenderBarExports(state, root) {
    const rootFile = 'report-render/src/lib.rs';
    const sectionFile = 'report-render/src/sections/mod.rs';
    const pictureFile = 'report-render/src/sections/bars/picture.rs';
    const expected = new Map([
        ['Element', ['archlens_drawing', 'Element']],
        ['BarLedger', ['sections', 'BarLedger']],
        ['layout_bar_picture', ['sections', 'layout_bar_picture']],
        ['render_bar_html', ['sections', 'render_bar_html']],
        ['render_bar_ledger', ['sections', 'render_bar_ledger']],
        ['render_bar_text', ['sections', 'render_bar_text']],
    ]);
    const actual = new Map(
        (state.read(rootFile).uses ?? [])
            .filter((use) => use.visibility === 'pub')
            .flatMap((use) => parseUseTree(use.text).map((binding) => [binding.name, binding.parts])),
    );
    for (const [name, parts] of expected)
        if (JSON.stringify(actual.get(name)) !== JSON.stringify(parts))
            state.fail(root?.file ?? rootFile, 're-export the named typed bar render entry ' + name);

    const sections = state.files.get(sectionFile) ?? '';
    const picture = state.files.get(pictureFile) ?? '';
    const signatures = [
        ['render_bar_html', 'Result\\s*<\\s*String\\s*,\\s*ReportFileError\\s*>'],
        ['render_bar_text', 'String\\b'],
        ['render_bar_ledger', 'BarLedger\\b'],
    ];
    if (!/\bpub\s+struct\s+BarLedger\b/.test(sections))
        state.fail(sectionFile, 'keep BarLedger as a named public read type');
    for (const [name, result] of signatures) {
        const signature = new RegExp(
            '\\bpub\\s+fn\\s+' + name + '\\s*\\(\\s*picture\\s*:\\s*&\\s*BarPicture\\s*\\)\\s*->\\s*' + result,
        );
        if (!signature.test(sections))
            state.fail(sectionFile, 'keep ' + name + ' typed over &BarPicture with its real result');
    }
    if (!/\bpub\s+fn\s+layout_bar_picture\s*\(\s*picture\s*:\s*&\s*BarPicture\s*\)\s*->\s*Drawing\b/.test(picture))
        state.fail(pictureFile, 'keep layout_bar_picture typed over &BarPicture and returning Drawing');
    for (const [file, names] of [
        ['report/src/sections/bars/resolve.rs', ['Element', 'layout_bar_picture', 'render_bar_text']],
        ['report/src/sections/bars/check.rs', ['render_bar_html', 'render_bar_ledger', 'render_bar_text']],
    ]) {
        const source = state.files.get(file) ?? '';
        const imported = [...source.matchAll(/\buse\s+archlens_report_render\s*::\s*\{([^}]*)\}\s*;/g)].some(
            (match) => {
                const bindings = new Set(match[1].split(',').map((name) => name.trim().split(/\s+as\s+/)[0]));
                return names.every((name) => bindings.has(name));
            },
        );
        if (!imported)
            state.fail(file, 'mixed bar tests must import their named render operations from archlens_report_render');
    }
}

function checkSectionEntry(state, sections, listFile, entry, position, expectedNames) {
    const moduleName = entry.module;
    const expected = [
        pathFor('report-model', moduleName, true),
        pathFor('report', moduleName),
        pathFor('report-render', moduleName),
    ];
    expectedNames.add(moduleName);
    if (entry.file !== expected[0] || entry.definitionFiles.some((file, index) => file !== expected[index]))
        state.fail(
            listFile,
            'register ' + moduleName + ' with its model, report, and renderer section files in their crate locations',
        );
    const child = sections?.children.get(moduleName);
    const target = expected[position];
    if (position === 0) {
        const model = child?.children.get('model');
        if (
            model?.file !== target ||
            !/\bpub\s*\(super\)\s*mod\s+model\s*;/.test(state.read(child?.file ?? sections.file).code)
        )
            state.fail(child?.file ?? sections?.file ?? target, 'mount pub(super) mod model from ' + target);
    } else if (child?.file !== target) {
        state.fail(
            sections?.file ?? target,
            'mount ' + moduleName + ' from ' + target + ' through the shared sections! rows',
        );
    }
}

function pathFor(crate, moduleName, model = false) {
    return crate + '/src/sections/' + moduleName + '/' + (model ? 'model.rs' : 'mod.rs');
}

function legacySectionMounts(root, state) {
    const sections = root?.children.get('sections');
    if (sections?.file !== legacySectionList || !/\bpub\s+mod\s+sections\s*;/.test(state.read(root.file).code))
        state.fail('report/src/lib.rs', 'mount pub mod sections from ' + legacySectionList);
    if (!privateModules(sections, 'sections') || sections.template.file !== legacySectionList)
        state.fail(legacySectionList, 'invoke sections! and generate private declarations with $(mod $module;)+');
    for (const child of sections?.children.values() ?? []) {
        const model = child.children.get('model');
        if (
            model?.file !== child.file.replace(/\/mod\.rs$/, '/model.rs') ||
            !/\bpub\s*\(super\)\s*mod\s+model\s*;/.test(state.read(child.file).code)
        )
            state.fail(child.file, 'declare pub(super) mod model; alongside the section operations');
    }
}

function languageMounts(state) {
    if (!state.lists.languages || !['types', 'lang-syntax'].includes(state.crate)) return;
    const root = state.rootModules[0];
    const languages = root?.children.get('languages');
    const callback = state.crate === 'types' ? 'languages' : 'grammar_tables';
    if (!languages || languages.generated?.registry !== 'languages' || !privateModules(languages, callback))
        state.fail(
            languages?.file ?? root?.file ?? state.lists.languages.file,
            state.crate === 'types'
                ? 'invoke with_languages!(languages) and mount private language modules from the shared list'
                : 'invoke archlens_types::with_languages!(grammar_tables) and generate the exhaustive grammar match',
        );
}

function checkFormatMounts(state) {
    const formats = state.rootModules[0]?.children.get('formats');
    const { modFile } = state.lists.formats;
    if (!privateModules(formats, 'register_formats') || formats.template.file !== modFile)
        state.fail(
            modFile,
            'invoke archlens_core::with_input_formats!(registry register_formats) and generate private format modules',
        );
    if (!/\barchlens_core::with_input_formats!\s*\(\s*packing\s+pack_inputs\s*\)/.test(formats?.code ?? ''))
        state.fail(modFile, 'derive from_bundles with archlens_core::with_input_formats!(packing pack_inputs)');
}

function checkStepMounts(state) {
    const steps = state.rootModules[0]?.children.get('query')?.children.get('steps');
    if (!privateModules(steps, 'steps'))
        state.fail(
            'query/src/query/steps/mod.rs',
            'mount steps! under query and generate private declarations with $(mod $module;)+',
        );
}

function checkRegistryMounts(state) {
    sectionMounts(state);
    languageMounts(state);
    if (state.crate === 'inputs') checkFormatMounts(state);
    if (state.crate === 'query') checkStepMounts(state);
}

module.exports = { checkRegistryMounts };
