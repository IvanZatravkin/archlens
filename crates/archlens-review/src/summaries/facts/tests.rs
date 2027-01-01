//! Expected values are what `dist` of `src/summaries` gives for the same inputs.
use super::build::build_summaries_facts;
use super::roles::extract_file_role;
use crate::summaries::encode::encode_summaries;
use crate::summaries::model::{SummariesInput, SummariesLayout};

#[test]
fn facts_and_tree_sections_match_the_typescript_text() {
    let input: SummariesInput = serde_json::from_str(
            r##"{"repoName":"demo","revision":"0123456789abcdef0123456789abcdef01234567","pinned":true,"depth":3,"maxTokens":350,"files":[{"path":"src/app/main.ts","hash":"h","semanticHash":"s","lines":40,"exports":{},"test":false,"generated":false},{"path":"src/lib/index.ts","hash":"h","semanticHash":"s","lines":2,"exports":{"helper":"(x: number) => void"},"test":false,"generated":false},{"path":"src/lib/impl.ts","hash":"h","semanticHash":"s","lines":80,"exports":{"helper":"(x: number) => void"},"test":false,"generated":false},{"path":"src/io/read.ts","hash":"h","semanticHash":"s","lines":10,"exports":{"read":"(x: number) => void"},"test":false,"generated":false},{"path":"tests/lib/a-one.test.ts","hash":"h","semanticHash":"s","lines":5,"exports":{},"test":true,"generated":false},{"path":"tests/lib/a-two.test.ts","hash":"h","semanticHash":"s","lines":5,"exports":{},"test":true,"generated":false}],"nodes":[{"id":"fm","file":"src/app/main.ts","name":"main.ts","qualifiedName":"main.ts","kind":"file","location":{"file":"src/app/main.ts","line":3,"endLine":3,"column":1},"fingerprint":"f","signature":"(x: number) => void","exported":false,"test":false,"generated":false},{"id":"fi","file":"src/lib/index.ts","name":"index.ts","qualifiedName":"index.ts","kind":"file","location":{"file":"src/lib/index.ts","line":3,"endLine":3,"column":1},"fingerprint":"f","signature":"(x: number) => void","exported":false,"test":false,"generated":false},{"id":"fp","file":"src/lib/impl.ts","name":"impl.ts","qualifiedName":"impl.ts","kind":"file","location":{"file":"src/lib/impl.ts","line":3,"endLine":3,"column":1},"fingerprint":"f","signature":"(x: number) => void","exported":false,"test":false,"generated":false},{"id":"h","file":"src/lib/impl.ts","name":"helper","qualifiedName":"helper","kind":"function","location":{"file":"src/lib/impl.ts","line":3,"endLine":3,"column":1},"fingerprint":"f","signature":"(x: number) => void","exported":true,"test":false,"generated":false,"externalPackages":["zod"]},{"id":"o","file":"src/lib/impl.ts","name":"other","qualifiedName":"other","kind":"function","location":{"file":"src/lib/impl.ts","line":3,"endLine":3,"column":1},"fingerprint":"f","signature":"(x: number) => void","exported":true,"test":false,"generated":false,"externalPackages":["zod"]},{"id":"r","file":"src/io/read.ts","name":"read","qualifiedName":"read","kind":"function","location":{"file":"src/io/read.ts","line":3,"endLine":3,"column":1},"fingerprint":"f","signature":"(x: number) => void","exported":true,"test":false,"generated":false,"externalPackages":["zod"]},{"id":"z","file":"","name":"zod","qualifiedName":"zod","kind":"package","location":{"file":"","line":3,"endLine":3,"column":1},"fingerprint":"f","signature":"(x: number) => void","exported":true,"test":false,"generated":false,"packageName":"zod"},{"id":"t1","file":"tests/lib/a-one.test.ts","name":"t1","qualifiedName":"t1","kind":"file","location":{"file":"tests/lib/a-one.test.ts","line":3,"endLine":3,"column":1},"fingerprint":"f","signature":"(x: number) => void","exported":false,"test":false,"generated":false},{"id":"t2","file":"tests/lib/a-two.test.ts","name":"t2","qualifiedName":"t2","kind":"file","location":{"file":"tests/lib/a-two.test.ts","line":3,"endLine":3,"column":1},"fingerprint":"f","signature":"(x: number) => void","exported":false,"test":false,"generated":false}],"edges":[{"id":"fi>fpreexport","source":"fi","target":"fp","kind":"reexport","evidence":[{"file":"a","line":1,"endLine":1,"column":1}],"certainty":"resolved","occurrences":[{"location":{"file":"a","line":1,"endLine":1,"column":1},"ownerId":"fi","text":"export { helper } from './impl';","fingerprint":"f"}]},{"id":"fm>hcall","source":"fm","target":"h","kind":"call","evidence":[{"file":"a","line":1,"endLine":1,"column":1}],"certainty":"resolved"},{"id":"fm>zimport","source":"fm","target":"z","kind":"import","evidence":[{"file":"a","line":1,"endLine":1,"column":1}],"certainty":"resolved"},{"id":"h>zimport","source":"h","target":"z","kind":"import","evidence":[{"file":"a","line":1,"endLine":1,"column":1}],"certainty":"resolved"},{"id":"fm>fpimport","source":"fm","target":"fp","kind":"import","evidence":[{"file":"a","line":1,"endLine":1,"column":1}],"certainty":"resolved","occurrences":[{"location":{"file":"a","line":1,"endLine":1,"column":1},"ownerId":"fm","text":"import { helper as h } from '../lib/impl';","fingerprint":"f"}]},{"id":"t1>hcall","source":"t1","target":"h","kind":"call","evidence":[{"file":"a","line":1,"endLine":1,"column":1}],"certainty":"resolved"},{"id":"t2>hcall","source":"t2","target":"h","kind":"call","evidence":[{"file":"a","line":1,"endLine":1,"column":1}],"certainty":"resolved"}],"packageJsons":{"package.json":"{\"packageManager\":\"pnpm@9\",\"scripts\":{\"check:full\":\"x\",\"check:fast\":\"x\",\"lint\":\"x\",\"start\":\"node dist/app/main.js\",\"test\":\"node --test\"}}"},"sources":{"src/lib/impl.ts":"// eslint-disable\n/** Purpose: does the\n * helping. */\nexport const helper = 1;\n","src/app/main.ts":"#!/usr/bin/env node\n'use strict';\n\nimport x from 'y';\n"},"configFilesCount":1,"moduleRoots":[],"hasDeclExtPackages":true}"##,
        )
        .expect("a valid input");
    let facts = build_summaries_facts(&input);
    let bundle = encode_summaries(&facts, Some(SummariesLayout::Tree));
    let text: Vec<&str> = bundle.sections.iter().map(|s| s.text.as_str()).collect();
    assert_eq!(
        text.join("=====\n"),
        r#"<!-- archlens:rev:0123456789ab -->
## ArchLens (generated from code at 0123456789ab; facts, not rules)

Repo `demo`: 4 production/tooling files (132L) across 3 depth-3 modules, 2 cross-module edges.

- **Top-level areas**: `src/` (3m, 4f, 132L)
- **Checks** (`pnpm`): `lint`, `check:fast`, `test`
- **Entry points & tooling**: `pnpm start -> src/app/main.ts`
- **Not covered**: computed or unresolved import targets, runtime-only loading, worker `postMessage`, DOM/event bindings, 2 test files, 0 generated / 1 config files.
=====
<!-- archlens:rev:0123456789ab -->
## ArchLens (generated from code at 0123456789ab; facts, not rules)

Module `app` (`src/app`): 1 files, 40L; fan-in 0m/0e, fan-out 1m/2e.

- **Entry points**: `pnpm start -> main.ts`
- **Files** (1): `main.ts`
- **Depends on**: `src/lib` (2e: `helper`); ext: `zod`
- **Reusable helpers**: `other` `(x: number) => void` (`src/lib/impl.ts:3`)
- **Tests**: none captured
=====
<!-- archlens:rev:0123456789ab -->
## ArchLens (generated from code at 0123456789ab; facts, not rules)

Module `io` (`src/io`): 1 files, 10L; fan-in 0m/0e, fan-out 0m/0e.

- **Entry points**: `read.ts` (0-in)
- **Files** (1): `read.ts`
- **Exports** (1): `read` (`read.ts`) `(x: number) => void`
- **Tests**: none captured
=====
<!-- archlens:rev:0123456789ab -->
## ArchLens (generated from code at 0123456789ab; facts, not rules)

Module `lib` (`src/lib`): 2 files, 82L; fan-in 1m/2e, fan-out 0m/0e.

- **Entry points**: `index.ts` (barrel, 1ex), `helper @ impl.ts:3` (1m/1e)
- **Files** (2):
  - `impl.ts`: does the helping.
  - Other: `index.ts`
- **Exports** (1): `helper` (`impl.ts`) `(x: number) => void`
- **Depends on**: ext: `zod`
- **Depended on by**: `src/app` (2e)
- **Tests** (`node --test`): `tests/lib/a-one.test.ts`, `tests/lib/a-two.test.ts`
"#
    );
    assert_eq!(
        bundle.manifest_tsv,
        ".\tARCHLENS.md\t(root)\t150\nsrc/app\tsrc/app/ARCHLENS.md\tapp\t115\nsrc/io\tsrc/io/ARCHLENS.md\tio\t92\nsrc/lib\tsrc/lib/ARCHLENS.md\tlib\t152\n"
    );
    let scores: Vec<f64> = facts
        .modules
        .iter()
        .flat_map(|m| m.reusable_helpers.iter().map(|h| h.score))
        .collect();
    assert_eq!(scores, vec![0.3410010887737207]);
}

#[test]
fn a_file_role_skips_directives_and_falls_back_to_the_sole_export() {
    let role = extract_file_role;
    assert_eq!(
        role(
            Some("const a = 1;\n\n/** Sole doc. */\n@dec\nexport class A {}\n"),
            Some(5)
        )
        .as_deref(),
        Some("Sole doc.")
    );
    assert_eq!(
        role(
            Some("/** @license x */\n// Copyright (c) me\n// Real role.\n// more\n// @param x\n"),
            None
        )
        .as_deref(),
        Some("Real role. more")
    );
    assert_eq!(role(Some("/*/\nexport const a=1"), Some(2)), None);
}
