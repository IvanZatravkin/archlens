const fs = require('node:fs');
const path = require('node:path');

/** Pinned ArchLens dependencies a viewer may bundle; their files pass the same load checks as src. */
const BROWSER_PACKAGES = ['diff'];

/** Build trusted ArchLens sources only; analyzed repositories never enter this pipeline. */
async function buildBrowser(root, viewer, extraStyles = []) {
    const { rolldown } = await import('rolldown');
    const { parseAst } = await import('rolldown/parseAst');
    const src = fs.realpathSync(path.join(root, 'src'));
    const packages = BROWSER_PACKAGES.map((name) => path.join(root, 'node_modules', name))
        .filter((dir) => fs.existsSync(dir))
        .map((dir) => fs.realpathSync(dir));
    const dir = path.resolve(root, 'dist', viewer);
    if (path.dirname(dir) !== path.resolve(root, 'dist')) throw new Error('Invalid viewer directory: ' + viewer);
    function readSource(file) {
        const real = fs.realpathSync(file);
        if (![src, ...packages].some((d) => real.startsWith(d + path.sep)))
            throw new Error('Bundle escaped src: ' + file);
        return fs.readFileSync(real, 'utf8');
    }
    const shell = readSource(path.join(src, viewer, 'shell.html'));
    // ArchLens's own compiled token module is the colour source for every viewer; the `build` script runs tsc first.
    const { tokenCss } = require('../dist/visual-language/tokens.js');
    const styles = [
        tokenCss(),
        ...[viewer, ...extraStyles].map((name) => readSource(path.join(src, name, 'style.css'))),
    ].join('\n');
    // A viewer that must read its data asynchronously starts from main.ts; rolldown runs app.ts only when imported.
    const input = ['main.ts', 'app.ts', 'app.js'].map((f) => path.join(src, viewer, f)).find((f) => fs.existsSync(f));
    const bundle = await rolldown({
        cwd: root,
        input,
        platform: 'browser',
        transform: { target: 'es2022' },
        onwarn(warning) {
            throw new Error(warning.message);
        },
        plugins: [
            {
                name: 'source-admission',
                resolveId(id, importer) {
                    if (importer && !id.startsWith('.') && !BROWSER_PACKAGES.includes(id))
                        throw new Error('External browser import forbidden: ' + id);
                },
                load(id) {
                    const code = readSource(id);
                    // Rolldown leaves nonliteral require/imports for runtime; reject them before transformation.
                    const stack = [[parseAst(code, { lang: /\.tsx?$/.test(id) ? 'ts' : 'js' }, id)]];
                    while (stack.length) {
                        const [node, parent] = stack.pop();
                        const call = node.type === 'CallExpression' && node.callee?.name === 'require';
                        const dynamic = node.type === 'ImportExpression';
                        const specifier = dynamic ? node.source : call ? node.arguments[0] : undefined;
                        if (
                            (call || dynamic) &&
                            !(specifier?.type === 'Literal' && typeof specifier.value === 'string')
                        )
                            throw new Error('Nonliteral browser module load: ' + id);
                        if (node.type === 'Identifier' && node.name === 'require' && parent?.callee !== node)
                            throw new Error('Indirect browser require forbidden: ' + id);
                        for (const value of Object.values(node)) {
                            if (Array.isArray(value)) {
                                for (const child of value) if (child?.type) stack.push([child, node]);
                            } else if (value?.type) stack.push([value, node]);
                        }
                    }
                    return { code };
                },
            },
        ],
    });
    let script;
    try {
        const { output } = await bundle.generate({ format: 'iife', codeSplitting: false });
        const chunk = output[0];
        if (
            output.length !== 1 ||
            chunk.type !== 'chunk' ||
            chunk.imports.length ||
            chunk.dynamicImports.some((id) => id !== chunk.fileName)
        )
            throw new Error('Browser build must produce one self-contained script');
        script = chunk.code;
    } finally {
        await bundle.close();
    }
    // Read and validate every input before replacing any prior good artifact.
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bundle.js'), script);
    fs.writeFileSync(path.join(dir, 'shell.html'), shell);
    fs.writeFileSync(path.join(dir, 'style.css'), styles);
    console.log(`${viewer}: ${Buffer.byteLength(script)} bytes`);
}

module.exports = { buildBrowser };
