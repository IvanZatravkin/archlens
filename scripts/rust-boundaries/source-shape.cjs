'use strict';

const crypto = require('node:crypto');
const path = require('node:path').posix;
const { extractPathAttribute } = require('./attributes.cjs');
const { parseLintAttribute } = require('./syntax.cjs');

const TS7_FILE = 'tsrs/src/ts7_libs/files.rs';
const TS7_ROWS = 116;
const TS7_DATA_SHA256 = '62dae92b333e15c9e02cc7a0f86f58dd33a986e9e734c8b5f36d8152166b4edd';
const GENERATED_INCLUDES = new Map([
    ['cli/src/lib.rs', new Set(['/viewer_assets.rs'])],
    ['report-render/src/lib.rs', new Set(['/elkjs_bundle.rs'])],
]);

function featureScoped(text) {
    return /\bfeature\s*=\s*"[A-Za-z0-9_-]+"/.test(text);
}

function genericReason(reason) {
    return (
        !reason?.trim() ||
        /^(?:allow|allowed|needed|necessary|temporary|workaround|feature-specific)$/i.test(reason.trim())
    );
}

function checkLintSuppressions(files, read, fail) {
    const sizeLints = new Set([
        'clippy::large_enum_variant',
        'clippy::too_many_arguments',
        'clippy::too_many_lines',
        'clippy::type_complexity',
    ]);
    const broad = (lint) => lint === 'warnings' || /^clippy::(?:all|pedantic|restriction)$/.test(lint);
    for (const [file, source] of files) {
        if (typeof source !== 'string') continue;
        for (const { text, line } of read(file).attributes) {
            for (const call of parseLintAttribute(text)) {
                const broadAllowance = call.directive === 'allow' && call.lints.some(broad);
                if (broadAllowance)
                    fail(
                        file,
                        line + ': remove broad lint allowance or name a feature-scoped unused lint with a reason',
                    );
                if (call.lints.some((lint) => sizeLints.has(lint))) {
                    fail(
                        file,
                        line + ': remove size-related lint suppression and split the responsibility or signature',
                    );
                    continue;
                }
                if (broadAllowance) continue;
                if (genericReason(call.reason)) {
                    fail(file, line + ': add a specific lint reason or remove the suppression');
                    continue;
                }
                if (
                    call.directive === 'allow' &&
                    (!call.lints.length ||
                        call.lints.some((lint) => !/^(?:rustc::)?unused_[a-z_]+$/.test(lint)) ||
                        !featureScoped(text))
                )
                    fail(
                        file,
                        line + ': allow only a feature-scoped unused lint with a reason, or remove the allowance',
                    );
            }
        }
    }
}

function checkSourceIndirection(files, read, fail) {
    for (const [file, source] of files) {
        if (typeof source !== 'string') continue;
        const parsed = read(file);
        const code = parsed.code;
        for (const match of code.matchAll(/\binclude!\s*\(/g)) {
            const call = /^include!\s*\(\s*concat!\s*\(\s*env!\s*\(\s*"OUT_DIR"\s*\)\s*,\s*"([^"]+)"\s*\)\s*\)/.exec(
                source.slice(match.index),
            );
            const allowed = GENERATED_INCLUDES.get(file);
            if (!call || !allowed?.has(call[1])) {
                const line = source.slice(0, match.index).split('\n').length;
                fail(
                    file,
                    line +
                        ': include only generated OUT_DIR assets; mount handwritten Rust as a module and embed data with include_str! or include_bytes!',
                );
            }
        }
        for (const { text, line } of parsed.attributes)
            if (extractPathAttribute(text) !== undefined)
                fail(file, line + ': avoid #[path = ...] module bypasses; place the module at its declared path');
    }
}

function ts7Rows(source, file) {
    const declaration =
        /^pub\s+const\s+TS7_LIB_FILES\s*:\s*&\s*\[\s*\(\s*&str\s*,\s*&str\s*\)\s*\]\s*=\s*&\[([\s\S]*?)\]\s*;$/.exec(
            source.trim(),
        );
    if (!declaration) return undefined;
    const body = declaration[1];
    const pattern = /\(\s*"([^"\\]*)"\s*,\s*include_str!\(\s*"([^"\\]*)"\s*\)\s*,?\s*\)/g;
    const rows = [...body.matchAll(pattern)].map((match) => {
        const crateRoot = file.slice(0, file.indexOf('/src/'));
        const asset = path.normalize(path.join(path.dirname(file), match[2]));
        return [match[1], path.relative(crateRoot, asset)];
    });
    const residue = body
        .replace(pattern, '')
        .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
        .replace(/[\s,]/g, '');
    if (residue || rows.length !== TS7_ROWS) return undefined;
    return rows;
}

function validateTs7Data(files, read, fail) {
    const declarations = [];
    for (const [file, source] of files) {
        if (typeof source !== 'string') continue;
        for (const item of read(file).declarations ?? [])
            if (item.kind === 'const_item' && item.name === 'TS7_LIB_FILES') declarations.push({ file, item });
    }
    if (declarations.length !== 1) {
        fail(TS7_FILE, 'keep one TS7_LIB_FILES declaration here and remove duplicate or missing lists');
        return;
    }
    const { file, item } = declarations[0];
    if (file !== TS7_FILE)
        fail(
            file,
            'move the TS7_LIB_FILES data declaration to ' + TS7_FILE + ' and keep loading and hashing in its parent',
        );
    const parsed = ts7Rows(item.text, file);
    if (!parsed) {
        fail(file, 'keep TS7_LIB_FILES as a literal array of data include_str! entries with no other items');
        return;
    }
    const items = read(file).declarations ?? [];
    if (items.length !== 1 || items[0] !== item)
        fail(file, 'keep only the TS7_LIB_FILES data declaration in this file; move loading and hashing to the parent');
    const digest = crypto.createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
    if (digest !== TS7_DATA_SHA256)
        fail(
            file,
            'restore the ordered TS7_LIB_FILES data from the protected base; keep loading and hashing in the parent',
        );
}

module.exports = { checkLintSuppressions, checkSourceIndirection, validateTs7Data };
