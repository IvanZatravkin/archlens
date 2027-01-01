'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const check = require('../../scripts/rust-boundaries/index.cjs');
const {
    checkCycles,
    checkFamilyCycles,
    checkModuleReexports,
    reportUnresolved,
} = require('../../scripts/rust-boundaries/cycles.cjs');
const { validateInventory } = require('../../scripts/rust-boundaries/inventory.cjs');
const { modules } = require('../../scripts/rust-boundaries/modules.cjs');
const { checkOwnership } = require('../../scripts/rust-boundaries/ownership.cjs');
const { parseUseTree, prepareReferences, resolvePath } = require('../../scripts/rust-boundaries/references.cjs');
const { withRustSources } = require('../../scripts/rust-boundaries/syntax.cjs');

const { checkDependencies } = require('../../scripts/check-rust-boundaries.cjs');
const resolutionHelpers = require('./boundary-resolution.cjs');
const registerPipelineFixtureCases = require('./boundary-fixture-pipeline-cases.cjs');
const registerSizeFixtureCases = require('./boundary-fixture-size-cases.cjs');
const languages = 'types/src/languages/mod.rs';
const commands = 'cli/src/commands/mod.rs';
const formats = 'inputs/src/formats/mod.rs';
const sections = 'report-model/src/sections/mod.rs';
const reportSections = 'report/src/sections/mod.rs';
const renderSections = 'report-render/src/sections/mod.rs';

const sectionRows = [
    'frame Frame frame "frame" BeforePictures 0 4,',
    'timings Timings timings "timings" AfterPictures 1 0,',
    'bars Bars bar_picture "barPicture" AfterPictures 3 1,',
    'outcomes Outcomes outcomes "outcomes" AfterPictures 2 2,',
    'crates Crates crates "crates" AfterPictures 4 3,',
].join(' ');

const sectionNames = ['frame', 'timings', 'bars', 'outcomes', 'crates'];
const sectionMods = sectionNames.map((name) => `mod ${name};`).join(' ');
const sectionModelMods = sectionNames.map((name) => `mod ${name} { pub(super) mod model; }`).join(' ');

const sectionCallback = [
    sectionMods,
    'macro_rules! sections {',
    '($($module:ident $variant:ident $field:ident $key:literal $place:ident $check:literal $wire:literal,)+) => {};',
    '}',
    'archlens_report_model::with_sections!(sections);',
].join(' ');

function ts7DataFixture() {
    const candidates = [
        path.resolve(__dirname, '../../crates/archlens-tsrs/src/ts7_libs/files.rs'),
        path.resolve(__dirname, '../../crates/archlens-tsrs/src/ts7_libs.rs'),
    ];
    const sourcePath = candidates.find((candidate) => fs.existsSync(candidate));
    if (!sourcePath) throw new Error('TS7 library declaration fixture source is missing');
    const source = fs.readFileSync(sourcePath, 'utf8');
    const declaration = /^pub const TS7_LIB_FILES:[\s\S]*?^\];/m.exec(source)?.[0];
    if (!declaration) throw new Error('TS7 library declaration fixture source is malformed');
    return path.basename(sourcePath) === 'files.rs'
        ? declaration
        : declaration.replace(/include_str!\("\.\.\/libs\//g, 'include_str!("../../libs/');
}

const sourceFixtures = {
    'lang-wgsl/Cargo.toml': '[dependencies]\nnaga.workspace = true',
    'lang-wgsl/src/lib.rs': 'use naga::Module; pub struct WgslFixture;',
    'types/src/naga_version.rs': 'pub const NAGA_VERSION: &str = "1.2.3";',
    'types/src/lib.rs':
        'pub mod languages; mod naga_version; pub mod facts; pub use facts as data; pub use languages::*;',
    [languages]: [
        'mod python; mod rust;',
        'macro_rules! languages { ($($module:ident $variant:ident $(($table:ident))? $(=> $dispatch:ident)?,)+) => { pub enum Language { $($variant,)+ } enum TreeSitterLanguage { $($variant,)+ } }; }',
        '#[macro_export] macro_rules! with_languages { ($emit:ident) => { $emit! { rust Rust => DISPATCH, python Python(TABLE) => DISPATCH, } }; }',
        'crate::with_languages!(languages); pub fn lookup() {}',
    ].join(' '),
    'types/src/languages/rust/mod.rs':
        'pub use super::super::{data::{self as d, Entry as Record}}; pub(super) const DISPATCH: &str = "Rust method dispatch";',
    'types/src/languages/python/mod.rs':
        'pub struct PythonFacts; pub(super) const DISPATCH: &str = "Python method dispatch";',
    'types/src/facts.rs': [
        'pub struct Entry;',
        '#[cfg_attr(feature = "optional-checks", allow(unused_imports, reason = "the import is used by optional checks"))] #[cfg(test)] mod checks { use crate::languages; }',
        '#[cfg(all(unix, test))] mod fixtures;',
        '#[test] fn check() { crate::lookup(); }',
        'const EXAMPLE: &str = r##"use crate::languages; }"##;',
        '/* nested /* } */ use crate::languages; */',
    ].join('\n'),
    'types/src/facts/fixtures.rs': 'pub use crate::languages::*;',
    'engine/src/lib.rs': 'pub mod facts;',
    'engine/src/facts.rs': [
        'pub struct Entry;',
        '#[cfg_attr(feature = "optional-checks", allow(unused_imports, reason = "the import is used by optional checks"))] #[cfg(test)] mod checks { use crate::facts; }',
        '#[cfg(all(unix, test))] mod fixtures;',
        '#[test] fn check() { let _ = core::mem::size_of::<Entry>(); }',
        'const EXAMPLE: &str = r##"use crate::languages; }"##;',
        '/* nested /* } */ use crate::languages; */',
    ].join('\n'),
    'engine/src/facts/fixtures.rs': 'pub struct Fixture;',
    'query/src/lib.rs': 'mod attach; mod query;',
    'query/src/attach.rs': 'pub struct Unmeasured;',
    'query/src/query.rs': 'macro_rules! steps { ($($module:ident $variant:ident $name:literal,)+) => {}; } mod steps;',
    'query/src/query/steps/mod.rs': 'mod limit; steps! { limit Limit "limit", }',
    'query/src/query/steps/limit.rs': 'use crate::attach::Unmeasured;',
    'tsrs/src/lib.rs': 'mod ts7_libs;',
    'tsrs/src/ts7_libs.rs': 'mod files;',
    'tsrs/src/ts7_libs/files.rs': ts7DataFixture(),
    'lang-syntax/src/lib.rs': 'pub mod languages;',
    'lang-syntax/src/languages/mod.rs': [
        'mod python;',
        'pub(crate) struct Table;',
        'macro_rules! grammar_tables {',
        '($($module:ident $variant:ident $(($table:ident))? $(=> $dispatch:ident)?,)+) => { grammar_tables!(@tables $($($module $variant $table,)?)+); };',
        '(@tables $($module:ident $variant:ident $table:ident,)+) => {',
        "fn grammar_table(language: archlens_types::languages::TreeSitterLanguage) -> &'static Table { match language { $(archlens_types::languages::TreeSitterLanguage::$variant => &$module::$table,)+ } }",
        '}; } archlens_types::with_languages!(grammar_tables);',
    ].join(' '),
    'lang-syntax/src/languages/python/mod.rs': 'pub(crate) static TABLE: super::Table = super::Table;',
    'report-model/src/lib.rs': 'pub mod model; pub mod sections;',
    'report-model/src/model.rs': 'pub use crate::sections::Sections;',
    [sections]: [
        '#[macro_export] macro_rules! with_sections { ($emit:ident) => { $emit! { ' + sectionRows + ' } }; }',
        sectionModelMods +
            ' macro_rules! sections { ($($module:ident $variant:ident $field:ident $key:literal $place:ident $check:literal $wire:literal,)+) => { pub enum Section { $($variant,)+ } pub struct Sections; }; }',
        'crate::with_sections!(sections);',
    ].join(' '),
    'report-model/src/sections/frame/model.rs': '',
    'report-model/src/sections/timings/model.rs': '',
    'report-model/src/sections/bars/model.rs': '',
    'report-model/src/sections/outcomes/model.rs': '',
    'report-model/src/sections/crates/model.rs': '',
    'report/src/lib.rs': 'mod model; pub mod sections; mod text;',
    'report/src/model.rs':
        'pub use archlens_report_model::sections::Sections; pub struct Report; const PROVIDER: &str = "rust";',
    'report/src/text.rs': 'pub struct Label;',
    [reportSections]:
        sectionCallback +
        ' pub struct ReportSections; use archlens_report_model::sections::{Section, Sections}; use crate::text::Label;',
    'report/src/sections/frame/mod.rs': '',
    'report/src/sections/timings/mod.rs': '',
    'report/src/sections/bars/mod.rs': 'mod resolve; mod check;',
    'report/src/sections/bars/resolve.rs':
        '#[cfg(test)] mod tests { use archlens_report_render::{Element, layout_bar_picture, render_bar_text}; #[test] fn mixed() { let _ = layout_bar_picture; let _ = render_bar_text; let _: Option<Element> = None; } }',
    'report/src/sections/bars/check.rs':
        '#[cfg(test)] mod tests { use archlens_report_render::{render_bar_html, render_bar_ledger, render_bar_text}; #[test] fn mixed() { let _ = render_bar_html; let _ = render_bar_ledger; let _ = render_bar_text; } }',
    'report/src/sections/outcomes/mod.rs': '',
    'report/src/sections/crates/mod.rs': '',
    'report-render/src/lib.rs':
        'mod sections; pub use archlens_drawing::Element; pub use sections::{BarLedger, layout_bar_picture, render_bar_html, render_bar_ledger, render_bar_text};',
    [renderSections]: [
        sectionCallback,
        'use archlens_report_model::model::{BarPicture, Sections}; use archlens_report_model::doc::ReportFileError; use archlens_drawing::Drawing;',
        'pub struct BarLedger { pub entries: Vec<String> } pub fn render_bar_html(picture: &BarPicture) -> Result<String, ReportFileError> { let _ = picture; Ok(String::new()) }',
        'pub use bars::layout_bar_picture; pub fn render_bar_text(picture: &BarPicture) -> String { let _ = picture; String::new() }',
        'pub fn render_bar_ledger(picture: &BarPicture) -> BarLedger { let _ = picture; writer.ledger.entries.get("barPicture"); BarLedger::default() }',
    ].join(' '),
    'report-render/src/sections/frame/mod.rs': '',
    'report-render/src/sections/timings/mod.rs': '',
    'report-render/src/sections/bars/mod.rs': 'mod picture; pub use picture::layout_bar_picture;',
    'report-render/src/sections/bars/picture.rs':
        'use archlens_report_model::model::BarPicture; use archlens_drawing::Drawing; pub fn layout_bar_picture(picture: &BarPicture) -> Drawing { let _ = picture; Drawing }',
    'report-render/src/sections/outcomes/mod.rs': '',
    'report-render/src/sections/crates/mod.rs': '',
    'core/src/lib.rs':
        'mod format_list; pub mod connectors; pub mod diagram; pub mod runtime; mod model; mod review_bundle; mod review_data;',
    'core/src/format_list.rs': [
        'macro_rules! formats { ($($module:ident $variant:ident $field:ident $id:literal $source:ident $slot:ident $policy:ident [$($storage:ident $facts:ident $(:: $fact_tail:ident)*)?] $(+ $hook:ident)?,)+) => {',
        '#[macro_export] macro_rules! with_input_formats { (registry $emit:ident) => { $emit! { $($module $variant $field $id $source $slot $policy $(+ $hook)?,)+ } }; (packing $emit:ident) => { $emit! { $($($module $field $storage,)?)+ } }; (measured $emit:ident) => { $emit! { $($($field $storage $crate::$facts $(:: $fact_tail)*,)?)+ } }; }',
        'macro_rules! with_formats { (measured $emit:ident) => { $emit! { $($($field $storage crate::$facts $(:: $fact_tail)*,)?)+ } }; } pub(crate) use with_formats;',
        '}; }',
        'formats! { gates Gates gates "gates" Bytes All Soft [MeasuredSideResult review_data::connectors::GatesFacts], }',
    ].join(' '),
    'core/src/review_data/mod.rs': 'pub(crate) mod connectors;',
    'core/src/review_data/connectors.rs': 'pub(crate) struct GatesFacts;',
    'core/src/connectors/mod.rs': 'pub mod checks; pub mod model; pub mod runtime; pub mod istanbul_coverage;',
    'core/src/connectors/checks.rs': '',
    'core/src/connectors/model.rs': 'pub struct Facts;',
    'core/src/connectors/runtime.rs': '',
    'core/src/connectors/istanbul_coverage.rs': '',
    'core/src/diagram/mod.rs': 'pub mod links;',
    'core/src/diagram/links.rs': '',
    'core/src/runtime/mod.rs': 'pub mod model;',
    'core/src/runtime/model.rs': '',
    'core/src/model.rs': 'mod review;',
    'core/src/model/review.rs': 'crate::format_list::with_formats!(measured review_views);',
    'core/src/review_bundle.rs': 'crate::format_list::with_formats!(measured measured_inputs);',
    'runtime/src/lib.rs': 'mod runtime;',
    'runtime/src/runtime/mod.rs': 'pub mod profile;',
    'runtime/src/runtime/profile.rs': '',
    'inputs/src/lib.rs': 'mod formats; pub mod join;',
    'inputs/src/join.rs': 'pub struct Facts;',
    [formats]: [
        'pub mod load; pub mod registry; pub mod validate; mod gates;',
        'macro_rules! register_formats { ($($module:ident,)+) => { enum Format; }; }',
        'macro_rules! pack_inputs { ($($module:ident $field:ident $storage:ident,)+) => {}; }',
        'archlens_core::with_input_formats!(registry register_formats);',
        'archlens_core::with_input_formats!(packing pack_inputs);',
    ].join(' '),
    'inputs/src/formats/load.rs': 'use crate::formats::{self, Format};',
    'inputs/src/formats/registry.rs': '',
    'inputs/src/formats/validate.rs': 'mod checks;',
    'inputs/src/formats/validate/checks.rs': '',
    'inputs/src/formats/gates/mod.rs': '',
    'cli/src/lib.rs': 'pub mod commands; mod inputs;',
    'cli/src/inputs.rs': '',
    'cli/src/main.rs': 'fn main() { let label = "serve"; }',
    [commands]: [
        'mod diagram; mod pictures; mod query; mod report; mod review; mod serve; mod summaries;',
        'macro_rules! commands {',
        '($($variant:ident => ($name:literal, $module:ident);)+) => {',
        'pub enum Command { $($variant,)+ }',
        'impl Command { fn run(self) { match self { $(Self::$variant => $module::run(),)+ } } }',
        'fn find(name: &str) -> Option<Command> { match name { $($name => Some(Command::$variant),)+ _ => None } }',
        '}; }',
        'commands! {',
        'Pictures => ("pictures", pictures);',
        'Summaries => ("summaries", summaries);',
        'Diagram => ("diagram", diagram);',
        'Report => ("report", report);',
        'Query => ("query", query);',
        'Review => ("review", review);',
        'Serve => ("serve", serve);',
        '}',
    ].join(' '),
    'cli/src/commands/pictures.rs': 'fn run() {}',
    'cli/src/commands/summaries.rs': 'fn run() {}',
    'cli/src/commands/diagram.rs': 'fn run() {}',
    'cli/src/commands/report.rs': 'mod output; fn run() { output::emit(); }',
    'cli/src/commands/report/output.rs': 'pub fn emit() {}',
    'cli/src/commands/query.rs': 'fn run() {}',
    'cli/src/commands/review.rs': 'fn run() {}',
    'cli/src/commands/serve.rs': 'fn run() { let options = [("serve", OptionKind::String)]; }',
    'pictures/src/lib.rs': '#[macro_use] mod registry;\npub mod views;',
    'pictures/src/registry.rs': 'macro_rules! views { ($($module:ident $variant:ident $id:literal,)+) => {}; }',
    'pictures/src/views/mod.rs': 'mod matrix; views! { matrix Matrix "matrix", }',
    'pictures/src/views/matrix/mod.rs': '',
    'evidence/src/lib.rs': 'mod tests; macro_rules! sources { ($($name:ident,)+) => {}; } sources! { tests, }',
    'evidence/src/tests/mod.rs': '',
    'replay/src/main.rs':
        'enum Command { Review } fn dispatch(command: Command) { match command { Command::Review => (), } }',
};

function syntheticWorkspacePackages(root) {
    const crates = new Set(Object.keys(sourceFixtures).map((file) => file.split('/')[0]));
    const dependencies = {
        inputs: ['archlens-core'],
        'lang-syntax': ['archlens-types'],
        'lang-wgsl': [{ name: 'naga', req: '=1.2.3' }],
        report: ['archlens-report-model', { name: 'archlens-report-render', kind: 'dev' }],
        'report-render': ['archlens-report-model', 'archlens-drawing'],
        replay: ['archlens-cli'],
    };
    return [...crates].map((crate) => {
        const directory = path.join(root, 'crates', 'archlens-' + crate);
        const declared = dependencies[crate] ?? [];
        const targets =
            crate === 'replay'
                ? [{ kind: ['bin'], src_path: path.join(directory, 'src', 'main.rs') }]
                : [{ kind: ['lib'], src_path: path.join(directory, 'src', 'lib.rs') }];
        if (crate === 'cli') targets.push({ kind: ['bin'], src_path: path.join(directory, 'src', 'main.rs') });
        return {
            name: 'archlens-' + crate,
            manifest_path: path.join(directory, 'Cargo.toml'),
            targets,
            dependencies: declared.map((dependency) =>
                typeof dependency === 'string' ? { name: dependency, kind: null } : { ...dependency, kind: null },
            ),
        };
    });
}

function createBoundaryFixture() {
    const sources = { ...sourceFixtures };

    const emptyInventory = {
        privateStateOwners: [],
    };

    function picturesCycleFixture(closeNewCycle = false) {
        return {
            'pictures/src/lib.rs': 'pub mod a; pub mod b; pub mod c; pub mod d;',
            'pictures/src/a.rs': 'use crate::b::right; pub fn left() { right(); }',
            'pictures/src/b.rs': 'pub fn right() { crate::a::left(); }',
            'pictures/src/c.rs': 'use crate::d::down; pub fn up() { down(); }',
            'pictures/src/d.rs': closeNewCycle ? 'use crate::c::up; pub fn down() { up(); }' : 'pub fn down() {}',
        };
    }

    async function findings(t, changes = {}, options = {}) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-boundaries-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        fs.writeFileSync(path.join(root, 'Cargo.toml'), '[workspace.dependencies]\nnaga = { version = "=1.2.3" }');
        for (const [file, text] of Object.entries({ ...sources, ...changes })) {
            if (typeof text !== 'string') continue;
            const full = path.join(root, 'crates', 'archlens-' + file);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, text);
        }
        const errors = [];
        const summary = await check(root, (error) => errors.push(error), syntheticWorkspacePackages(root), {
            families: [],
            inventoryData: emptyInventory,
            ...options,
        });
        return options.inventory ? { errors: errors.join('\n'), summary } : errors.join('\n');
    }

    async function familyFindings(
        fileSources,
        entries = [{ file: 'analysis/src/execution.rs' }],
        stateOwners = [],
        externalCrates = [],
    ) {
        const files = new Map(Object.entries(fileSources));
        const errors = [];
        const inspections = [];
        const fail = (file, message) => errors.push(file + ': ' + message);
        await withRustSources(files, (read) => {
            const tree = modules('analysis', files, read, {}, fail, [{ file: 'analysis/src/lib.rs' }]);
            for (const root of tree.rootModules) root.externalCrates = new Set(externalCrates);
            checkOwnership(tree, entries, { privateStateOwners: stateOwners }, fail, (message) =>
                inspections.push(message),
            );
            reportUnresolved(tree, fail);
            checkModuleReexports(tree, entries, fail);
            checkFamilyCycles(tree, entries, fail);
        });
        return { errors: errors.join('\n'), inspections };
    }

    return {
        assert,
        checkDependencies,
        parseUseTree,
        prepareReferences,
        resolvePath,
        withRustSources,
        modules,
        checkCycles,
        checkOwnership,
        checkFamilyCycles,
        checkModuleReexports,
        reportUnresolved,
        validateInventory,
        sources,
        emptyInventory,
        languages,
        commands,
        formats,
        sections,
        reportSections,
        renderSections,
        picturesCycleFixture,
        findings,
        familyFindings,
        pictureCycleFindings: resolutionHelpers.pictureCycleFindings,
        inventoryFindings: resolutionHelpers.inventoryFindings,
    };
}

function registerFixtureTests(test, fixture) {
    const pipeline = registerPipelineFixtureCases(test, fixture);
    const size = registerSizeFixtureCases(test, fixture);
    return {
        devFixtureDependency: pipeline.devFixtureDependency,
        productionFileRows: size.productionFileRows,
        inventorySummary: size.inventorySummary,
        nestedFunctions: size.nestedFunctions,
        fullBlockingPipeline: pipeline.fullBlockingPipeline,
        testOnlyEdges: pipeline.testOnlyEdges,
    };
}

module.exports = { createBoundaryFixture, registerFixtureTests };
