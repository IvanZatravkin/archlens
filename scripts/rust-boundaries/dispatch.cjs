'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PACKAGE_NAMES } = require('./dependencies.cjs');
const { findSiblingImport, production, qualifySelf, walkRustSrc } = require('./source.cjs');
const { extractRegistrationKeys, macroModules, readSourceRegistrations } = require('./dispatch-registrations.cjs');

const ROOT = path.resolve(__dirname, '../..');
const DISPATCH = {
    sources: [/^(?:cli|report|report-model|engine|types|query|evidence|analysis)\//, '', 'Demand::for_queries'],
    steps: [/^(?:engine|lang-|query|cli|evidence|analysis)\//, 'Action|Step', 'the steps! Operation'],
    formats: [
        /^(?:core|inputs|store|cli|report|report-render)\//,
        'Format|Loaded|ConnectorId',
        'Format::for_kind or find_connector_for_kind',
    ],
    views: [/^(?:pictures|cli|replay|report-render)\//, 'ViewFacts|ViewId', 'require_view and ViewRegistryEntry'],
    sections: [/^(?:report|report-model|report-render|cli)\//, 'Section', 'report::sections'],
};

function finding(file, rule) {
    console.error('[check-rust-boundaries] FAIL: crates/archlens-' + file + ': ' + rule);
    process.exitCode = 1;
}

function checkSource(file, source, lists, report) {
    const code = qualifySelf(source);
    const flag = (pattern, fix) => {
        const hit = pattern.exec(code);
        if (hit) report(file, fix + ' (found ' + hit[0].trim().slice(0, 80) + ')');
    };
    flag(
        /#\s*\[\s*(?:path\s*=|cfg_attr\s*\([^\]]*\bpath\s*=)/,
        'avoid #[path = ...] module bypasses; place the module at its declared path',
    );
    if (file.startsWith('cli/src/')) {
        if (file !== 'cli/src/inputs.rs')
            flag(/\bload_inputs_from_manifest\b/, 'load manifests only via inputs.rs load_cli_bundle_inputs');
        if (file !== 'cli/src/query.rs')
            flag(
                /\b(?:(?:archlens_)?evidence::(?:\{[^;]*?\b)?engine|Engine::new)\b/,
                'open evidence engines only via query.rs open_engine',
            );
    }
    if (file.startsWith('pictures/src/') && !file.includes('/adapters/'))
        flag(
            /"<svg>"|(?<!struct )\bSidecar(?:Mark|Text)\s*\{|\bShape\s*::\s*\w+\s*\{(?![^{}]*\}\s*(?:=(?!=)|if\b|\|(?!\|)))/,
            'use the shared drawing and project output geometry only in pictures/src/adapters/',
        );
    const arms = [];
    for (const { name, file: list, modFile = list, definitionFiles, modules, keys, fields, variants } of lists) {
        const group = [...modules].join('|');
        if (!group || !DISPATCH[name]) continue;
        const [paths, types, api] = DISPATCH[name];
        const scope = name === 'sources' ? 'archlens_evidence' : name;
        const feature = '(?:r#)?(?:' + group + ')\\b';
        flag(
            new RegExp('\\b' + scope + '\\s*::\\s*(?:\\{[^;]*?\\b)?' + feature + '\\s*(?:::|[;,}]|as\\b)'),
            'private ' + name + ' import, use ' + api + ' via ' + list,
        );
        const roots = definitionFiles?.length ? definitionFiles : [modFile];
        const dirs = roots.map((rootFile) => rootFile.slice(0, rootFile.lastIndexOf('/') + 1));
        const dir = dirs.find((candidate) => file.startsWith(candidate));
        if (dir) {
            flag(
                new RegExp('\\bpub(?:\\([^)]*\\))?\\s+mod\\s+' + feature),
                'keep registered feature modules private in ' + list,
            );
            const sibling = findSiblingImport(code, modules, file, dir, name === 'formats' || name === 'sources');
            if (sibling)
                report(file, 'sibling feature import, use ' + api + ' via ' + list + ' (found ' + sibling + ')');
        }
        const ownerCrates = new Set([list.split('/')[0], ...roots.map((rootFile) => rootFile.split('/')[0])]);
        if ([...ownerCrates].some((crate) => file.startsWith(crate + '/')))
            flag(
                new RegExp('\\bpub(?:\\s*\\([^)]*\\))?\\s+mod\\s+\\$(?:\\w+)\\b'),
                'declare feature modules privately in ' + list,
            );
        if (variants.size) {
            const prefix = '(?:' + types + ')\\s*::\\s*';
            const variant = '(?:' + [...variants].join('|') + ')\\b';
            flag(
                new RegExp('\\b' + prefix + variant + '\\s*(?:\\([^{};]*?\\))?\\s*=>'),
                'manual ' + name + ' variant dispatch, use ' + api + ' via ' + list,
            );
            arms.push(prefix + '(?:' + variant + '|\\$\\w+)');
            if (new RegExp('macro_rules!\\s*(?:register_)?' + name + '\\b').test(code)) arms.push('Self::\\$\\w+');
        }
        if (!keys.size) continue;
        const foreign = ([, id]) =>
            !dirs.some((candidate) => file.startsWith(candidate + id + '/') || file === candidate + id + '.rs');
        const names = [...keys].filter(foreign);
        if (!names.length) continue;
        const key = '"(?:' + names.map(([registered]) => registered).join('|') + ')"';
        if (name === 'sections' && /^(?:report|report-model|report-render|cli)\//.test(file)) {
            const fieldNames = [...fields].filter(foreign).map(([field]) => field);
            const fieldRead = fieldNames.length
                ? '|\\b(?:model|state|checker|self|sections)\\s*\\.\\s*(?:sections\\s*\\.\\s*)?(?:' +
                  fieldNames.join('|') +
                  ')\\b'
                : '';
            const documentRoot = '(?:\\b(?:doc|document)\\s*\\.\\s*root|\\broot)';
            flag(
                new RegExp(
                    '(?:' +
                        documentRoot +
                        '\\s*(?:\\.\\s*(?:get|contains_key|truthy)\\s*\\(|\\[)\\s*' +
                        key +
                        '|\\b(?:get|contains_key|truthy)\\s*\\(\\s*(?:doc|document|root)\\s*,\\s*' +
                        key +
                        ')' +
                        fieldRead,
                ),
                'direct section read, use report::sections via ' + list,
            );
        }
        if (paths.test(file))
            flag(
                new RegExp(key + '\\s*(?:=>|\\|\\s*"|==|!=)|(?:==|!=)\\s*' + key + '|matches!\\([^,]+,\\s*' + key),
                'manual ' + name + ' name dispatch, use ' + api + ' via ' + list,
            );
    }
    const catchAll =
        /(?:^|[{,;\s]|\)\s*[*+?])(?!(?:true|false|if|else|match|in|as|where)\b)(?:_|[a-z_][a-z0-9_]*)(?:\s+if\b[^{},;]*)?\s*=>/;
    if (arms.length && catchAll.test(code)) {
        const arm = new RegExp('\\b(?:' + arms.join('|') + ')\\s*(?:\\([^;]*?\\))?\\s*=>');
        let outer = code;
        while (/\{[^{}]*\}/.test(outer))
            outer = outer.replace(/\{[^{}]*\}/g, (block) => {
                const hit = arm.test(block) && catchAll.exec(block);
                if (hit)
                    report(
                        file,
                        'wildcard or named catch-all in registered dispatch, generate one arm per variant from the list (found ' +
                            hit[0].replace(/^[{,;\s]+/, '').trim() +
                            ')',
                    );
                return ' ';
            });
    }
}

function checkRegistrations(report = finding, root = ROOT) {
    const lists = readSourceRegistrations(report, root);
    for (const packageName of PACKAGE_NAMES) {
        for (const absolute of walkRustSrc(path.join(root, 'crates', packageName, 'src'))) {
            const relative = path
                .relative(path.join(root, 'crates'), absolute)
                .split(path.sep)
                .join('/')
                .slice('archlens-'.length);
            if (/(?:^|\/)tests?\.rs|_tests\.rs$/.test(relative)) continue;
            checkSource(relative, production(fs.readFileSync(absolute, 'utf8')), lists, report);
        }
    }
    console.log(
        '[check-rust-boundaries] registrations: ' + lists.map((list) => list.modules.size + ' ' + list.name).join(', '),
    );
    return lists;
}

function moduleDescendant(mod, ancestor) {
    for (let current = mod; current; current = current.parent) if (current === ancestor) return true;
    return false;
}

function resolvedModule(resolution) {
    return resolution?.kind === 'module' || resolution?.kind === 'item' ? resolution.module : undefined;
}

function namedRenderEntry(name, entry, target, mod, ref) {
    const resolution = ref.resolution;
    const binding = resolution?.surfaceBinding;
    const sectionSurface = target.parent;
    return (
        name === 'sections' &&
        entry.module === 'bars' &&
        mod === mod.root &&
        ref.kind === 'use' &&
        resolution?.kind === 'item' &&
        resolution.declaration?.kind === 'function_item' &&
        resolution.declaration.name === 'layout_bar_picture' &&
        resolution.surfaceModule === sectionSurface &&
        binding?.visibility === 'pub' &&
        binding.parts?.join('::') === 'bars::layout_bar_picture' &&
        ref.parts.join('::') === sectionSurface.name + '::layout_bar_picture'
    );
}

function checkResolvedDispatch(modules, lists, fail) {
    const remedies = {
        commands: 'dispatch through commands::find and Command::run',
        languages: 'dispatch through language_by_id',
        sections: 'use the with_sections! callback',
        sources: 'dispatch through Demand::for_queries',
        steps: 'use the registered steps! operation',
        formats: 'use Format::for_kind or find_connector_for_kind',
        views: 'use require_view and ViewRegistryEntry',
    };
    for (const [name, list] of Object.entries(lists)) {
        for (const entry of list.entries ?? []) {
            const targetFiles = entry.definitionFiles?.length
                ? entry.definitionFiles
                : list.definitionFiles?.length > 1
                  ? list.definitionFiles.map((definitionFile) => {
                        const dir = definitionFile.slice(0, definitionFile.lastIndexOf('/') + 1);
                        return dir + (name === 'steps' ? entry.module + '.rs' : entry.module + '/mod.rs');
                    })
                  : [entry.file];
            const roots = [...new Set(targetFiles)].flatMap((file) => modules.filter((mod) => mod.file === file));
            const owners = new Set([list.file, list.modFile, ...(list.definitionFiles ?? [])]);
            for (const target of roots) {
                for (const mod of modules) {
                    if (mod.root !== target.root || moduleDescendant(mod, target) || owners.has(mod.file)) continue;
                    for (const ref of mod.refs ?? []) {
                        const definition = resolvedModule(ref.resolution);
                        if (!definition || !moduleDescendant(definition, target)) continue;
                        if (namedRenderEntry(name, entry, target, mod, ref)) continue;
                        fail(
                            mod.file,
                            ref.line +
                                ': direct access to registered module ' +
                                entry.module +
                                ' resolves to ' +
                                definition.qualified.join('::') +
                                '; ' +
                                (remedies[name] ?? 'use the registered entry'),
                        );
                    }
                }
            }
        }
    }
}

module.exports = {
    checkRegistrations,
    checkResolvedDispatch,
    checkSource,
    extractRegistrationKeys,
    macroModules,
    production,
    readSourceRegistrations,
};
