'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const EXTENSIONS = new Map([
    ['.rs', 'rust'],
    ['.js', 'javascript'],
    ['.cjs', 'javascript'],
    ['.mjs', 'javascript'],
    ['.jsx', 'javascript'],
    ['.ts', 'typescript'],
    ['.tsx', 'typescript'],
    ['.mts', 'typescript'],
    ['.cts', 'typescript'],
    ['.py', 'python'],
    ['.sh', 'shell'],
]);
const UNSUPPORTED_CODE = new Set([
    '.c',
    '.cc',
    '.cpp',
    '.cs',
    '.dart',
    '.ex',
    '.exs',
    '.go',
    '.h',
    '.hpp',
    '.hs',
    '.java',
    '.jl',
    '.kt',
    '.lua',
    '.m',
    '.php',
    '.pl',
    '.rb',
    '.scala',
    '.swift',
    '.vue',
    '.wgsl',
]);
const DATA_EXTENSIONS = new Set([
    '.0-license',
    '.1-license',
    '.12-license',
    '.7z',
    '.a',
    '.aac',
    '.adoc',
    '.avif',
    '.avi',
    '.bin',
    '.bmp',
    '.bz2',
    '.cfg',
    '.conf',
    '.css',
    '.crate',
    '.csv',
    '.db',
    '.doc',
    '.docx',
    '.eot',
    '.epub',
    '.exe',
    '.flac',
    '.gem',
    '.gif',
    '.gz',
    '.heic',
    '.html',
    '.ico',
    '.ini',
    '.ipynb',
    '.jar',
    '.jpeg',
    '.jpg',
    '.json',
    '.json5',
    '.jsonl',
    '.lock',
    '.log',
    '.m4a',
    '.m4v',
    '.map',
    '.md',
    '.mdx',
    '.mkv',
    '.mov',
    '.mp3',
    '.mp4',
    '.notice',
    '.nupkg',
    '.o',
    '.ogg',
    '.org',
    '.otf',
    '.patch',
    '.pdf',
    '.png',
    '.properties',
    '.rar',
    '.rst',
    '.rtf',
    '.snap',
    '.so',
    '.svg',
    '.swf',
    '.tar',
    '.tex',
    '.tgz',
    '.toml',
    '.ttf',
    '.txt',
    '.vsix',
    '.wav',
    '.wasm',
    '.webmanifest',
    '.webm',
    '.webp',
    '.whl',
    '.woff',
    '.woff2',
    '.xml',
    '.xz',
    '.yaml',
    '.yml',
    '.zip',
    '.zst',
    '.zstd',
]);
const OUTPUT_DIRS = new Set(['dist', 'out', 'evidence', 'coverage', '.cache', '.worktrees', 'node_modules']);
const ROOT_OUTPUTS = new Set(['target', '.venv']);

function gitPaths(root, args) {
    const output = execFileSync('git', ['-C', root, 'ls-files', ...args, '-z'], { encoding: 'utf8' });
    return output.split('\0').filter(Boolean);
}

function listTrackedAndUnignored(root) {
    const tracked = gitPaths(root, []);
    const untracked = gitPaths(root, ['--others', '--exclude-standard']);
    return [...new Set([...tracked, ...untracked])].sort();
}

function excludedPath(relative) {
    if (
        relative.startsWith('examples/') ||
        relative.startsWith('third-party/') ||
        relative.startsWith('third_party/')
    ) {
        return true;
    }
    return relative.split('/').some((part, index) => OUTPUT_DIRS.has(part) || (index === 0 && ROOT_OUTPUTS.has(part)));
}

function shebangLanguage(firstLine, relative) {
    if (!firstLine.startsWith('#!')) return undefined;
    const words = firstLine.slice(2).trim().split(/\s+/).filter(Boolean);
    if (!words.length) throw new Error(relative + ': empty interpreter shebang');
    let interpreter = path.posix.basename(words[0]);
    if (interpreter === 'env') {
        const command = words.slice(1).filter((word) => word !== '-S' && !word.startsWith('-'))[0];
        if (!command) throw new Error(relative + ': unsupported interpreter shebang');
        interpreter = path.posix.basename(command);
    }
    if (['node', 'nodejs'].includes(interpreter)) return 'javascript';
    if (['python', 'python3'].includes(interpreter)) return 'python';
    if (['sh', 'bash', 'dash'].includes(interpreter)) return 'shell';
    throw new Error(relative + ': unsupported interpreter ' + interpreter);
}

function classify(relative, readFirstLine) {
    const extension = path.posix.extname(relative).toLowerCase();
    if (EXTENSIONS.has(extension)) return EXTENSIONS.get(extension);
    if (UNSUPPORTED_CODE.has(extension)) throw new Error(relative + ': unhandled source language ' + extension);
    if (extension && DATA_EXTENSIONS.has(extension)) return undefined;
    if (extension) throw new Error(relative + ': unhandled source language ' + extension);
    return shebangLanguage(readFirstLine(relative), relative);
}

function selectSourceFiles(paths, options = {}) {
    const frozen = options.frozenPaths ?? new Set();
    const readFirstLine = options.readFirstLine ?? (() => '');
    const selected = [];
    for (const relative of [...new Set(paths)].sort()) {
        if (relative.startsWith('/') || relative.split('/').includes('..')) {
            throw new Error('invalid source path: ' + relative);
        }
        if (excludedPath(relative)) continue;
        const language = classify(relative, readFirstLine);
        if (!language || frozen.has(relative)) continue;
        selected.push({ path: relative, language });
    }
    return selected;
}

module.exports = { excludedPath, listTrackedAndUnignored, selectSourceFiles };
