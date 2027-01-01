'use strict';

const path = require('node:path').posix;

function flag(file, code, pattern, remedy, fail) {
    const hit = pattern.exec(code);
    if (hit) fail(file, remedy + ' (found ' + hit[0].trim().slice(0, 80) + ')');
}

function names(entries, field) {
    return [...new Set(entries.map((entry) => entry[field]).filter(Boolean))].join('|');
}

function checkLiteralDispatch(file, code, key, variant, commands, selector, table, fix, fail) {
    flag(
        file,
        code,
        new RegExp('\\b(?:const|static)\\s+\\w*' + table + '\\w*\\s*:[^=]+=\\s*&?\\s*\\[[^;]*?' + key),
        fix,
        fail,
    );
    flag(
        file,
        code,
        new RegExp('\\(\\s*' + key + '\\s*,\\s*(?:' + variant + (commands ? '|(?:\\w+\\s*::\\s*)*run\\w*' : '') + ')'),
        fix,
        fail,
    );
    flag(
        file,
        code,
        new RegExp(
            '\\b' +
                selector +
                '(?:\\.as_str\\(\\))?\\s*(?:==|!=)\\s*' +
                key +
                '|' +
                key +
                '\\s*(?:==|!=)\\s*' +
                selector +
                '\\b',
        ),
        fix,
        fail,
    );
    flag(
        file,
        code,
        new RegExp(
            '\\bmatches!\\s*\\([^,]+,\\s*' +
                key +
                '|\\[\\s*' +
                key +
                '(?:\\s*,\\s*' +
                key +
                ')*\\s*,?\\s*\\]\\s*\\.contains\\b',
        ),
        fix,
        fail,
    );
}

function checkMatchDispatch(file, code, name, owner, commands, key, arm, fix, fail) {
    if (file === owner || arm.test(code)) {
        const subject = commands
            ? /\bmatch\b/
            : new RegExp('\\bmatch\\s+&?[\\w.]*\\b(?:\\w*' + name.slice(0, -1) + '\\w*|lang|provider|id|name|key)\\b');
        let outer = code;
        while (/\{[^{}]*\}/.test(outer)) {
            outer = outer.replace(/(?:\bmatch\s+[^;{}]+)?\{[^{}]*\}/g, (block) => {
                const hasArm = commands ? hasStringKeyMatchArm(block, new RegExp(key)) : arm.test(block);
                if (subject.test(block) && hasArm) fail(file, fix);
                if (file === owner && /Self\s*::\s*\$\w+\s*=>/.test(block) && /\b_\s*=>/.test(block))
                    fail(file, 'generate exhaustive ' + name + '! arms without a wildcard');
                return ' ';
            });
        }
    }
}

function hasStringKeyMatchArm(block, key) {
    let armStart = 0;
    let guardStart;
    let inBody = false;
    let parentheses = 0;
    let brackets = 0;
    let quoted = false;
    let escaped = false;
    for (let index = 0; index < block.length; index++) {
        const char = block[index];
        if (quoted) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') quoted = false;
            continue;
        }
        if (char === '"') quoted = true;
        else if (char === '(') parentheses++;
        else if (char === ')') parentheses--;
        else if (char === '[') brackets++;
        else if (char === ']') brackets--;
        else if (!parentheses && !brackets) {
            if (
                guardStart === undefined &&
                block.startsWith('if', index) &&
                !/\w/.test(block[index - 1] ?? '') &&
                !/\w/.test(block[index + 2] ?? '')
            )
                guardStart = index;
            if (block.startsWith('=>', index)) {
                if (key.test(block.slice(armStart, guardStart ?? index))) return true;
                inBody = true;
                index++;
            } else if (inBody && char === ',') {
                armStart = index + 1;
                guardStart = undefined;
                inBody = false;
            }
        }
    }
    return false;
}

function checkListDispatch(file, code, name, list, fail) {
    const { entries, file: owner } = list;
    if (!entries?.length) return;
    const commands = name === 'commands';
    const variants = names(entries, 'variant');
    const modules = names(entries, 'module');
    const keys = entries.map((entry) => entry.key).filter(Boolean);
    const key = '"(?:' + keys.join('|') + ')"';
    const directoryFiles = list.definitionFiles?.length ? list.definitionFiles : [list.modFile];
    const directories = [...new Set(directoryFiles.map((definition) => path.dirname(definition)))];
    const fix =
        'remove secondary ' +
        name +
        ' dispatch, use ' +
        (commands
            ? 'commands::find'
            : name === 'languages'
              ? 'language_by_id'
              : name === 'sections'
                ? 'with_sections!(sections)'
                : 'the registered ' + name + '! operation') +
        ' via ' +
        owner;
    const types = commands
        ? 'Command'
        : name === 'languages'
          ? /\benum\s+Language\b/.test(code)
              ? 'TreeSitterLanguage'
              : 'Language|TreeSitterLanguage'
          : name === 'steps'
            ? 'Step|Action|QueryStep'
            : 'Section|SectionKind|ReportSection';
    const prefixes = new RegExp('\\bimpl\\s+(?:' + types + ')\\b').test(code) ? types + '|Self' : types;
    const variant = '\\b(?:' + prefixes + ')\\s*::\\s*(?:' + variants + ')\\b';
    if (!commands || file === owner)
        flag(file, code, new RegExp(variant + '\\s*(?:=>|\\||if\\b)|\\b(?:if|while)\\s+let\\s+' + variant), fix, fail);
    flag(
        file,
        code,
        new RegExp('\\b' + name + '\\s*::\\s*(?:\\{[^;]*?\\b)?(?:' + modules + ')\\b'),
        'keep feature modules private, use ' + owner,
        fail,
    );
    if (directories.some((directory) => file.startsWith(directory + '/'))) {
        flag(
            file,
            code,
            new RegExp('\\bpub(?:\\s*\\([^)]*\\))?\\s+mod\\s+(?:\\$\\w+|(?:' + modules + ')\\b)'),
            'declare private modules in ' + owner,
            fail,
        );
        flag(
            file,
            code,
            new RegExp('\\bsuper\\s*::\\s*(?:\\{[^;]*?\\b)?(?:' + modules + ')\\b'),
            'avoid sibling feature imports, use ' + owner,
            fail,
        );
    }
    const selector =
        name === 'commands'
            ? '\\w+'
            : name === 'languages'
              ? '(?:\\w*language\\w*|lang|id|name)'
              : '(?:\\w*' + name.slice(0, -1) + '\\w*|id|name|key)';
    const table = commands
        ? 'COMMANDS?'
        : name === 'languages'
          ? '(?:LANGUAGES?|PROVIDERS?)'
          : name.slice(0, -1).toUpperCase() + 'S?';
    checkLiteralDispatch(file, code, key, variant, commands, selector, table, fix, fail);
    const arm = new RegExp(key + '\\s*\\)?\\s*(?:\\||=>)');
    checkMatchDispatch(file, code, name, owner, commands, key, arm, fix, fail);
}

function checkFormatDispatch(file, code, list, fail) {
    const { entries, file: owner, modFile, dir } = list;
    const flagFormat = (pattern, remedy) => flag(file, code, pattern, remedy, fail);
    if (file !== owner) flagFormat(/\bformats!\s*\{/, 'keep the only formats! list in ' + owner);
    const callbacks = {
        'core/src/model/review.rs': [['format_list::with_formats', 'review_views']],
        'core/src/review_bundle.rs': [['format_list::with_formats', 'measured_inputs']],
        'review/src/review_bundle.rs': [['archlens_core::with_input_formats', 'new_review']],
    };
    for (const [macroName, callback] of callbacks[file] ?? []) {
        const macroPath = macroName.replaceAll('::', '\\s*::\\s*');
        if (!new RegExp('\\b' + macroPath + '!\\s*\\(\\s*measured\\s+' + callback + '\\s*\\)').test(code))
            fail(file, 'derive measured fields with ' + macroName + '!(measured ' + callback + ')');
    }
    if (file === 'core/src/review_bundle.rs' && /\bwith_formats!\s*\(\s*measured\s+new_review\s*\)/.test(code))
        fail(file, 'derive measured new_review in review/src/review_bundle.rs with archlens_core::with_input_formats!');
    if (file === dir + '/load.rs') {
        const modules = names(entries, 'module');
        flagFormat(
            new RegExp(
                '\\b(?:formats|connectors|super|crate|archlens_inputs)\\s*::\\s*(?:\\{[^;]*?\\b)?(?:api|' +
                    modules +
                    ')\\b',
            ),
            'load through Format in ' + owner + ', never through a parser API',
        );
    }
    if (
        file === modFile ||
        file === 'core/src/model/review.rs' ||
        /^(?:cli\/src\/(?:inputs|query)|core\/src\/review_bundle|analysis\/src\/review_bundle(?:\/(?:assembly|program))?)\.rs$/.test(
            file,
        )
    ) {
        const fields = entries
            .map((entry) => entry.measured)
            .filter(Boolean)
            .join('|');
        if (fields)
            flagFormat(
                new RegExp('(?:\\.\\s*(?:' + fields + ')\\b|\\b(?:' + fields + ')\\s*:(?!:))'),
                'derive measured fields through MeasuredInputs from ' + owner,
            );
    }
}

module.exports = { checkFormatDispatch, checkListDispatch };
