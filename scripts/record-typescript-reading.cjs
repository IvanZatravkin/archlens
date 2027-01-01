#!/usr/bin/env node
'use strict';
/**
 * Writes TypeScript's answers into the cases that `crates/archlens-lang-ts/tests/typescript_reading.rs`
 * checks Rust against. Run `pnpm run build` first.
 */
const fs = require('node:fs');
const path = require('node:path');
const { sourceTreeFactsKey } = require('arch-engine/querying');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'crates/archlens-lang-ts/tests/typescript_reading.json');
const { openReviewEngine } = require(path.join(ROOT, 'dist/core/engine-context.js'));
const { toEngineSnapshot, resolveSnapshotTsconfig } = require(path.join(ROOT, 'dist/core/engine-snapshot.js'));
const { snapshotFromText } = require(path.join(ROOT, 'dist/review/build.js'));

const at = (span) => `${span.file}:${span.line}:${span.column}`;

function answer(files) {
    const snapshot = toEngineSnapshot(snapshotFromText(files, 'source'));
    const { tsconfig } = resolveSnapshotTsconfig(snapshot, {});
    let evidence;
    try {
        const engine = openReviewEngine(snapshot, { mode: 'review', ...(tsconfig ? { tsconfig } : {}) });
        evidence = engine.facts(sourceTreeFactsKey)[0].typescriptEvidence;
    } catch (error) {
        return [`refused: ${error.message}`];
    }
    const calls = evidence.symbolSites
        .filter((site) => site.kind === 'call' || site.kind === 'construct')
        .map((site) => {
            const to = site.target ? `${site.target.file}#${site.target.qualifiedName}` : '?';
            const among = (site.candidates ?? []).map(at).sort();
            return `${site.kind} ${at(site.span)} -> ${to}${site.reason ? ` | ${site.reason} | ${among.join(' ')}` : ''}`;
        });
    const imports = evidence.moduleSites.map(
        ({ span, specifier, target }) => `import ${at(span)} ${specifier} -> ${target.state} ${target.file ?? '-'}`,
    );
    return [...calls, ...imports];
}

const cases = JSON.parse(fs.readFileSync(FILE, 'utf8'));
for (const each of Object.values(cases)) each.expected = answer(each.files);
fs.writeFileSync(FILE, `${JSON.stringify(cases, null, 2)}\n`);
