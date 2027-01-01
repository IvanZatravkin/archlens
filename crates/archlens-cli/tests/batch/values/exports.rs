use super::{batch, fs, git, json, tempdir};

#[test]
fn missing_type_dependencies_distinguish_mismatches_name_inputs_and_follow_aliases() {
    let repo = tempdir().unwrap();
    let dir = repo.path();
    git(dir, &["init", "-q"]);
    for (file, source) in [
        ("tsconfig.json", "{}"),
        (
            "types.ts",
            "export const Wanted = 1;
export type Wanted = { id: string; run: () => void; toString: () => string; extra?: string }",
        ),
        (
            "schema.ts",
            r#"import { s } from 'missing-schema-pkg';
export const Options = s.object({ mode: s.string() });
export type Options = s.infer<typeof Options>;"#,
        ),
        (
            "aliases.ts",
            r#"export type { Wanted as RenamedWanted } from './types';
import type { Wanted as Imported } from './types';
export type DirectAlias = Imported;
export const ChainedAlias = { tag: 1 };
export type ChainedAlias = DirectAlias;
export type LoopA = LoopB;
export type LoopB = LoopA;"#,
        ),
        (
            "exports.ts",
            r#"import type { Options } from './schema';
import type { Wanted } from './types';
import type { ChainedAlias, DirectAlias, LoopA, RenamedWanted } from './aliases';
import { unknownHelper } from './schema-missing';
export const config: Options = { mode: 'fast', count: 2 };
export const disguised: Options = { id: 'one', run: () => {} };
export const wrongField: Options = { id: 1, run: () => {}, toString: () => 'one' };
export const fromHelper: Options = unknownHelper();
export const inferredMissing = unknownHelper();
export let mutableConfig: Options = { mode: 'slow' };
const real: Wanted = { id: 'real', run: () => {} };
declare const maybe: Wanted | { mode: string };
export const unionValue: Options = maybe;
export const spread: Options = { ...maybe };
export const computed: Options = { [unknownHelper()]: 1 };
export const casted: Options = real as unknown as Options;
export const bareMissing: Nowhere = 0;
export const viaDirect: DirectAlias = { id: 'd', run: () => {} };
export const viaChained: ChainedAlias = { id: 'c', run: () => {} };
export const viaReexport: RenamedWanted = { id: 'r', run: () => {} };
export const viaSatisfies = { id: 's', run: () => {} } satisfies DirectAlias;
export const cyclic: LoopA = { mode: 'x' };"#,
        ),
    ] {
        fs::write(dir.join(file), source).unwrap();
    }
    git(dir, &["add", "."]);
    git(dir, &["commit", "-qm", "value export matching"]);

    let reply = batch(
        dir,
        "HEAD",
        json!([
            {"id":"exports","query":[["files","exports.ts"],["valueExports",{"file":"types.ts","name":"Wanted"}]]}
        ]),
    );
    let answer = &reply["results"][0];
    let items = answer["items"].as_array().unwrap();
    let limits = answer["limits"].as_array().unwrap();
    let item = |name: &str| {
        items
            .iter()
            .find(|item| item["name"] == name)
            .unwrap_or_else(|| panic!("missing item {name}: {answer}"))
    };
    let match_of = |name: &str| &item(name)["attrs"]["match"];
    let gap_for = |name: &str| {
        let line = &item(name)["location"]["line"];
        limits
            .iter()
            .find(|gap| &gap["location"]["line"] == line)
            .unwrap_or_else(|| panic!("missing gap for {name} (line {line}): {limits:?}"))
    };

    assert_eq!(match_of("config"), "other");
    assert!(
        limits
            .iter()
            .all(|g| g["location"]["line"] != item("config")["location"]["line"])
    );

    for name in ["viaDirect", "viaChained", "viaReexport"] {
        assert_eq!(match_of(name), "annotation", "{name}");
    }
    assert_eq!(match_of("viaSatisfies"), "satisfies");

    for name in [
        "disguised",
        "wrongField",
        "mutableConfig",
        "casted",
        "unionValue",
        "spread",
        "computed",
        "fromHelper",
    ] {
        assert_eq!(match_of(name), "unknown", "{name}");
        let gap = gap_for(name);
        assert_eq!(gap["reason"], "missing-type-input", "{name}: {gap}");
        assert_eq!(gap["specifier"], "missing-schema-pkg", "{name}: {gap}");
        assert_eq!(gap["targetFile"], "schema.ts", "{name}: {gap}");
    }

    assert_eq!(match_of("inferredMissing"), "unknown");
    assert_eq!(gap_for("inferredMissing")["specifier"], "./schema-missing");

    assert_eq!(match_of("bareMissing"), "unknown");
    let bare_gap = gap_for("bareMissing");
    assert_eq!(bare_gap["reason"], "unresolved-type", "{bare_gap}");
    assert_eq!(bare_gap["specifier"], "Nowhere", "{bare_gap}");

    assert_eq!(match_of("cyclic"), "unknown");
    assert_eq!(gap_for("cyclic")["reason"], "unknown-type");
}
