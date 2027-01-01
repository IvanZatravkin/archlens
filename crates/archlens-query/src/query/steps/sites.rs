use super::*;
use archlens_types::languages::{Collector, language_registry};

pub(super) const SPEC: Spec = Spec {
    first: First::Any,
    required: false,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args {
    kind: Option<String>,
    target: Option<Target>,
    text: Option<String>,
    text_includes: Option<String>,
    include_intrinsic: bool,
}
#[derive(Clone, Debug, PartialEq)]
struct Target {
    name: Option<String>,
    file: Option<String>,
}

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| {
        Kind::Shape(&[
            ("kind", Kind::Text),
            (
                "target",
                Kind::Shape(&[("file", Kind::Text), ("name", Kind::Text)]),
            ),
            ("text", Kind::Text),
            ("textIncludes", Kind::Text),
            ("includeIntrinsic", Kind::Flag),
        ])
        .accepts(value)
    })?;
    let target = arg.value.and_then(|v| v.get("target")).map(|t| Target {
        name: t.get("name").and_then(Value::as_str).map(str::to_string),
        file: t.get("file").and_then(Value::as_str).map(str::to_string),
    });
    Ok(Args {
        kind: arg.text("kind"),
        target,
        text: arg.text("text"),
        text_includes: arg.text("textIncludes"),
        include_intrinsic: arg
            .value
            .and_then(|value| value.get("includeIntrinsic"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

impl Operation for Args {
    fn include_intrinsic_jsx(&self) -> bool {
        self.include_intrinsic && matches!(self.kind.as_deref(), None | Some("jsx"))
    }

    fn include_external_jsx(&self) -> bool {
        matches!(self.kind.as_deref(), None | Some("jsx"))
    }

    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: false,
            relax: Relax::Anywhere,
            hint: "Narrow with a target, text, or the declarations(...) that hold the sites.",
            resolution: if matches!(self.kind.as_deref(), None | Some("import" | "use")) {
                Resolution::ImportSites
            } else {
                Resolution::Other
            },
            providers: (self.kind.as_deref() == Some("import")).then(|| {
                let tree_sitter = language_registry()
                    .iter()
                    .filter(|entry| entry.collector == Collector::TreeSitter)
                    .map(|entry| entry.id);
                ["typescript", "wgsl"]
                    .into_iter()
                    .chain(tree_sitter)
                    .collect()
            }),
            scope: Scope::Selected,
            reverse: false,
        }
    }

    fn families(&self, _input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        let kind = self.kind.as_deref();
        let mut families = scoped("site", kind);
        if self.target.is_some() {
            let relations: Vec<&str> = match kind {
                Some("import" | "use") => vec!["imports"],
                Some("call") => vec!["relation:calls"],
                Some("construct") => vec!["relation:constructs"],
                Some("jsx") => vec!["relation:jsx"],
                Some("reference") => vec!["relation:references"],
                Some("type-reference") => vec!["relation:type-references"],
                _ => TARGET_FAMILIES.to_vec(),
            };
            families.extend(relations.into_iter().map(str::to_string));
        }
        families
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let mut sites = Vec::new();
        let mut walked = Vec::new();
        for site in held(cx.store, input, "site") {
            if !self.matches(site) {
                continue;
            }
            if let Some(target) = &self.target {
                let relations = targets_of(cx.store, site, target)?;
                if relations.is_empty() {
                    continue;
                }
                walked.extend(relations);
            }
            sites.push(site);
        }
        Ok(Outcome::selection(ordered(borrowed(sites)), walked))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.symbols();
        check.opening();
        if let Some(target) = &self.target
            && matches!(self.kind.as_deref(), None | Some("call"))
        {
            let store = check.store;
            let eligible = check.eligible();
            let input = check.input();
            let output = check.output();
            let matched: HashSet<&str> = output.iter().map(|e| e.id.as_str()).collect();
            let name = target.name.as_deref();
            let refused = held(store, input, "site")
                .into_iter()
                .filter(|site| {
                    site.subkind.as_deref() == Some("call")
                        && !matched.contains(site.id.as_str())
                        && self.matches(site)
                })
                .flat_map(|site| store.outgoing(&site.id, &["calls"]))
                .filter(|r| {
                    is_refused(r) && eligible.contains(&r.provider) && !names_another(r, name, None)
                })
                .collect();
            check.refused(refused);
        }
        Ok(())
    }
}

impl Args {
    fn matches(&self, site: &EngineEntity) -> bool {
        self.kind
            .as_deref()
            .is_none_or(|kind| site.subkind.as_deref() == Some(kind))
            && (self.include_intrinsic || !is_intrinsic_jsx(site))
            && self
                .text
                .as_deref()
                .is_none_or(|text| site.text.as_deref() == Some(text))
            && self
                .text_includes
                .as_deref()
                .is_none_or(|part| site.text.as_deref().is_some_and(|text| text.contains(part)))
    }
}

fn is_intrinsic_jsx(site: &EngineEntity) -> bool {
    site.subkind.as_deref() == Some("jsx")
        && site
            .attrs
            .as_ref()
            .and_then(|attrs| attrs.get("intrinsic"))
            .and_then(Value::as_bool)
            == Some(true)
}

/// The relations of a site that reach a `sites({target})` argument.
fn targets_of<'a>(
    store: &Store<'a>,
    site: &EngineEntity,
    target: &Target,
) -> Result<Vec<&'a EngineRelation>, QueryError> {
    let name = target.name.as_deref();
    let file = target.file.as_deref().map(glob).transpose()?;
    let mut relations = store.outgoing(&site.id, TARGETS);
    relations.extend(import_relations_for_sites(store, std::iter::once(site)));
    relations.retain(|relation| {
        name.is_none_or(|name| {
            attr(&relation.attrs, "targetName").and_then(Value::as_str) == Some(name)
        }) && file.as_ref().is_none_or(|pattern| {
            let target = attr(&relation.attrs, "targetFile")
                .filter(|value| !value.is_null())
                .map(|value| {
                    value
                        .as_str()
                        .map_or_else(|| stringify(value), str::to_string)
                })
                .or_else(|| {
                    let to = store.get(relation.to.as_deref()?)?;
                    Some(to.location.file.clone())
                })
                .unwrap_or_default();
            pattern.is_match(&target)
        })
    });
    Ok(relations)
}
