const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runParts } = require('./check-fast.cjs');

// Kept for comparison only (CLAUDE.md): their CSS keeps its packed layout and literal colours.
const LEGACY_VIEWERS = [path.join('src', 'atlas-viewer'), path.join('src', 'viewer')];

function qualityFiles(root, kind) {
    if (!['lint', 'format'].includes(kind)) throw new Error(`Unknown quality population: ${kind}`);
    const files = fs
        .readdirSync(root, { withFileTypes: true })
        .filter(
            (entry) =>
                entry.isFile() &&
                (kind === 'lint'
                    ? /\.cjs$/.test(entry.name)
                    : /\.(cjs|json)$/.test(entry.name) || entry.name === 'pnpm-workspace.yaml'),
        )
        .map((entry) => entry.name);
    for (const directory of ['src', 'scripts', 'tests', ...(kind === 'format' ? ['.github'] : [])]) {
        const extension =
            directory === 'src'
                ? kind === 'format'
                    ? /\.(ts|js|css)$/
                    : /\.(ts|js)$/
                : directory === '.github'
                  ? /\.ya?ml$/
                  : /\.cjs$/;
        for (const name of fs.readdirSync(path.join(root, directory), { recursive: true })) {
            const file = path.join(directory, name);
            if (/\.css$/.test(name) && LEGACY_VIEWERS.some((viewer) => file.startsWith(viewer + path.sep))) continue;
            if (extension.test(name) && fs.statSync(path.join(root, file)).isFile()) files.push(file);
        }
    }
    if (!files.length) throw new Error(`Empty ${kind} population`);
    return files.map((file) => file.split(path.sep).join('/')).sort();
}

// Every src/ colour lives in src/visual-language/tokens.ts; the legacy viewers stay out (LEGACY_VIEWERS).
function colourFiles(root, extension) {
    return fs
        .readdirSync(path.join(root, 'src'), { recursive: true })
        .map((name) => path.join('src', name))
        .filter((file) => extension.test(file) && !LEGACY_VIEWERS.some((viewer) => file.startsWith(viewer + path.sep)))
        .map((file) => file.split(path.sep).join('/'))
        .sort();
}

function pythonFiles(root) {
    const scriptsDir = path.join(root, 'scripts');
    if (!fs.existsSync(scriptsDir)) return [];
    return fs
        .readdirSync(scriptsDir, { recursive: true })
        .map((name) => path.join('scripts', name))
        .filter((file) => /\.py$/.test(file) && fs.statSync(path.join(root, file)).isFile())
        .map((file) => file.split(path.sep).join('/'))
        .sort();
}

async function runQuality(mode, { log = console.log } = {}) {
    if (!['lint', 'format', 'format:check'].includes(mode)) throw new Error(`Unknown quality mode: ${mode}`);
    const root = path.resolve(__dirname, '..');
    const files = qualityFiles(root, mode === 'lint' ? 'lint' : 'format');
    function runTool(name, args) {
        const manifest = require.resolve(`${name}/package.json`);
        const { bin } = require(manifest);
        execFileSync(process.execPath, [path.resolve(path.dirname(manifest), bin[name]), ...args], {
            cwd: root,
            stdio: 'inherit',
            timeout: 120_000,
        });
    }
    log(`${mode}: ${files.length} authored files`);
    if (mode !== 'lint') {
        const result = await runParts(
            [
                {
                    label: mode,
                    action: () =>
                        runTool('oxfmt', [
                            '--config',
                            '.oxfmtrc.json',
                            mode === 'format' ? '--write' : '--check',
                            '--',
                            ...files,
                        ]),
                },
            ],
            { log },
        );
        return result.passed;
    }

    const parts = [
        { label: 'oxlint', action: () => runTool('oxlint', ['--config', '.oxlintrc.json', '--', ...files]) },
    ];
    parts.push({
        label: 'eslint residual JS',
        action: () => {
            const jsFiles = files.filter((file) => /\.(js|cjs)$/.test(file));
            if (!jsFiles.length) throw new Error('Empty residual JS lint population');
            log('Residual JS rules: ' + jsFiles.length + ' authored files');
            runTool('eslint', ['--config', 'eslint.compat.config.cjs', '--', ...jsFiles]);
        },
    });
    parts.push({
        label: 'oxlint colour TypeScript',
        action: () => {
            const colourTs = colourFiles(root, /\.ts$/).filter((file) => file !== 'src/visual-language/tokens.ts');
            if (!colourTs.length) throw new Error('Empty colour lint population');
            log('Colour rules: ' + colourTs.length + ' TypeScript files');
            runTool('oxlint', ['--config', '.oxlintrc.colour.json', '--', ...colourTs]);
        },
    });
    parts.push({
        label: 'stylelint colour CSS',
        action: () => {
            const colourCss = colourFiles(root, /\.css$/);
            log('Colour rules: ' + colourCss.length + ' CSS files');
            if (colourCss.length) runTool('stylelint', ['--config', 'stylelint.config.cjs', '--', ...colourCss]);
        },
    });
    parts.push({
        label: 'python undefined names',
        action: () => {
            const pyFiles = pythonFiles(root);
            log('Python undefined-name check: ' + pyFiles.length + ' scripts');
            if (pyFiles.length) {
                execFileSync('python3', [path.join(__dirname, 'check-python-names.py'), ...pyFiles], {
                    cwd: root,
                    stdio: 'inherit',
                    timeout: 120_000,
                });
            }
        },
    });
    return (await runParts(parts, { concurrency: 1, log })).passed;
}

module.exports = { qualityFiles, runQuality };
if (require.main === module) {
    runQuality(process.argv[2]).then(
        (passed) => {
            process.exitCode = passed ? 0 : 1;
        },
        (error) => {
            console.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        },
    );
}
