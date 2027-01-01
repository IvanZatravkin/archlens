'use strict';

const PACKAGE_NAMES = [
    'archlens-types',
    'archlens-engine',
    'archlens-tsrs',
    'archlens-lang-ts',
    'archlens-lang-rust',
    'archlens-lang-wgsl',
    'archlens-lang-syntax',
    'archlens-yaml',
    'archlens-lang-yaml',
    'archlens-query',
    'archlens-core',
    'archlens-change',
    'archlens-runtime',
    'archlens-review',
    'archlens-analysis',
    'archlens-inputs',
    'archlens-evidence',
    'archlens-drawing',
    'archlens-pictures',
    'archlens-report-model',
    'archlens-report',
    'archlens-report-render',
    'archlens-store',
    'archlens-build-id',
    'archlens-cli',
    'archlens-replay',
];

const normal = {
    'archlens-types': [],
    'archlens-engine': ['types'],
    'archlens-tsrs': ['types', 'engine'],
    'archlens-lang-ts': ['types', 'engine', 'tsrs'],
    'archlens-lang-rust': ['types', 'engine'],
    'archlens-lang-wgsl': ['types'],
    'archlens-lang-syntax': ['types', 'engine'],
    'archlens-yaml': [],
    'archlens-lang-yaml': ['types', 'engine', 'yaml'],
    'archlens-query': ['types', 'engine'],
    'archlens-core': ['types', 'engine', 'yaml'],
    'archlens-change': ['types', 'engine', 'core'],
    'archlens-runtime': ['core'],
    'archlens-review': ['types', 'engine', 'core', 'change'],
    'archlens-analysis': ['types', 'engine', 'core', 'change', 'review', 'tsrs', 'lang-ts', 'lang-rust'],
    'archlens-inputs': ['core', 'runtime'],
    'archlens-evidence': ['types', 'engine', 'core', 'runtime', 'query', 'tsrs', 'lang-rust'],
    'archlens-drawing': [],
    'archlens-pictures': ['core', 'change', 'runtime', 'drawing'],
    'archlens-report-model': ['types', 'core'],
    'archlens-report': [
        'types',
        'engine',
        'core',
        'change',
        'report-model',
        'query',
        'tsrs',
        'lang-ts',
        'lang-rust',
        'lang-wgsl',
        'lang-syntax',
        'lang-yaml',
    ],
    'archlens-report-render': ['core', 'drawing', 'report-model'],
    'archlens-store': ['types', 'engine', 'core', 'change', 'review', 'inputs'],
    'archlens-build-id': [],
    'archlens-cli': [
        'types',
        'engine',
        'core',
        'change',
        'review',
        'runtime',
        'tsrs',
        'lang-ts',
        'lang-rust',
        'lang-wgsl',
        'lang-syntax',
        'lang-yaml',
        'analysis',
        'evidence',
        'inputs',
        'pictures',
        'query',
        'report',
        'report-model',
        'report-render',
        'store',
    ],
    'archlens-replay': [
        'types',
        'engine',
        'core',
        'change',
        'review',
        'runtime',
        'tsrs',
        'lang-ts',
        'lang-rust',
        'analysis',
        'cli',
        'inputs',
        'pictures',
        'report',
        'report-model',
        'report-render',
        'store',
    ],
};

const dev = {
    'archlens-core': ['types', 'tsrs', 'lang-ts'],
    'archlens-lang-wgsl': ['engine'],
    'archlens-analysis': ['inputs'],
    'archlens-evidence': ['inputs', 'lang-syntax'],
    'archlens-query': ['lang-rust'],
    'archlens-report': ['report-render'],
    'archlens-store': ['lang-rust'],
    'archlens-cli': ['build-id'],
};

const build = { 'archlens-cli': ['build-id'] };
const optionalEdgeFeatures = new Map([
    ['archlens-replay\0archlens-pictures', 'pictures'],
    ['archlens-replay\0archlens-cli', 'summaries'],
]);
const optionalEdges = new Set(optionalEdgeFeatures.keys());
const workspaceNames = new Set(PACKAGE_NAMES);
const policy = { normal, dev, build };

function edgeNames(table, pkg) {
    return new Set((table[pkg.name] ?? []).map((slug) => 'archlens-' + slug));
}

function checkDependencies(pkg, workspace, code, report) {
    for (const dep of pkg.dependencies ?? []) {
        if (!workspace.has(dep.name)) continue;
        const kind = dep.kind ?? 'normal';
        const name = (dep.rename ?? dep.name).replaceAll('-', '_');
        const allowedKinds = Object.entries(policy)
            .filter(([, table]) => edgeNames(table, pkg).has(dep.name))
            .map(([dependencyKind]) => dependencyKind);
        const file = 'crates/' + pkg.name + '/Cargo.toml: ';
        if (!edgeNames(policy[kind] ?? {}, pkg).has(dep.name) && allowedKinds.length === 1) {
            const onlyKind = allowedKinds[0];
            report(
                file +
                    kind +
                    ' dependency on ' +
                    dep.name +
                    ' is forbidden, use [' +
                    { normal: 'dependencies', dev: 'dev-dependencies', build: 'build-dependencies' }[onlyKind] +
                    '] only',
            );
        } else if (!edgeNames(policy[kind] ?? {}, pkg).has(dep.name)) {
            report(file + pkg.name + ' may not depend on ' + dep.name + ', remove the dependency');
        } else if (!new RegExp('\\b' + name + '\\b').test(code)) {
            report(file + pkg.name + ' has no reference to ' + dep.name + ' in src or tests, remove the dependency');
        }
    }
}

function checkFeatureRelations(pkg, report) {
    const packageFeatures = pkg.features ?? {};
    const enablesOptional = (feature, edge, visiting = new Set()) => {
        if (visiting.has(feature)) return false;
        visiting.add(feature);
        return (packageFeatures[feature] ?? []).some((value) => {
            const dependencyFeature = /^(?:dep:)?(archlens-[a-z0-9-]+)(?:[/?]|$)/.exec(value)?.[1];
            if (dependencyFeature && pkg.name + '\0' + dependencyFeature === edge) return true;
            const nested = value.split('/')[0].replace(/^\?/, '');
            return Object.hasOwn(packageFeatures, nested) && enablesOptional(nested, edge, new Set(visiting));
        });
    };
    for (const feature of Object.keys(packageFeatures)) {
        for (const [edge, prefix] of optionalEdgeFeatures) {
            if (!edge.startsWith(pkg.name + '\0') || !enablesOptional(feature, edge)) continue;
            if (!new RegExp('^' + prefix + '-[a-z0-9-]+$').test(feature))
                report(
                    'crates/' +
                        pkg.name +
                        '/Cargo.toml: feature ' +
                        feature +
                        ' enables optional ' +
                        edge.slice(pkg.name.length + 1) +
                        '; keep that dependency behind a ' +
                        prefix +
                        '-* feature',
                );
        }
    }
    if (pkg.name === 'archlens-replay') {
        for (const [feature, dependency] of [
            ['pictures-render', 'archlens-pictures'],
            ['summaries-facts', 'archlens-cli'],
        ]) {
            if (!(packageFeatures[feature] ?? []).includes('dep:' + dependency))
                report(
                    'crates/archlens-replay/Cargo.toml: ' +
                        feature +
                        ' must enable ' +
                        dependency +
                        '; connect the feature with dep:' +
                        dependency,
                );
        }
    }
}

function checkWorkspaceEdges(packages, report) {
    const found = new Set();
    for (const pkg of packages) {
        found.add(pkg.name);
        if (!workspaceNames.has(pkg.name)) {
            report('Missing workspace dependency rule for ' + pkg.name);
            continue;
        }
        const aliases = new Set();
        for (const dep of pkg.dependencies ?? []) {
            if (!workspaceNames.has(dep.name)) continue;
            const kind = dep.kind ?? 'normal';
            const file = 'crates/' + pkg.name + '/Cargo.toml: ';
            if (dep.target)
                report(
                    file +
                        kind +
                        ' dependency on ' +
                        dep.name +
                        ' is target-specific (' +
                        dep.target +
                        '); remove the target condition and declare the edge unconditionally',
                );
            const optionalFeature = optionalEdgeFeatures.get(pkg.name + '\0' + dep.name);
            const isOptional = optionalEdges.has(pkg.name + '\0' + dep.name);
            if (Boolean(dep.optional) !== isOptional)
                report(
                    file +
                        dep.name +
                        ' must ' +
                        (isOptional
                            ? 'remain optional behind ' + optionalFeature + '-* features'
                            : 'be unconditional; remove optional feature gating'),
                );
            const alias = (dep.rename ?? dep.name).replaceAll('-', '_');
            const declaredName = dep.name.replaceAll('-', '_');
            if (alias !== declaredName)
                report(file + 'workspace dependency ' + dep.name + ' must keep its crate name as alias; remove rename');
            const aliasKey = kind + '\0' + alias;
            if (aliases.has(aliasKey))
                report(
                    file +
                        'duplicate ' +
                        kind +
                        ' crate alias ' +
                        alias +
                        '; remove or rename one workspace dependency',
                );
            aliases.add(aliasKey);
        }
        checkFeatureRelations(pkg, report);
    }
    for (const name of PACKAGE_NAMES) {
        if (!found.has(name))
            report('Cargo.toml: add workspace package ' + name + ' with its declared dependency policy');
    }
}

module.exports = { PACKAGE_NAMES, checkDependencies, checkWorkspaceEdges, policy };
