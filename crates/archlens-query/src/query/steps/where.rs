use super::*;
use archlens_types::NAGA_VERSION;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: true,
    evidence: Evidence::None,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args {
    attrs: Map<String, Value>,
    prefix: Option<String>,
    bounds: Box<[Map<String, Value>; 4]>,
}

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| {
        const WHERE: Kind = Kind::Shape(&[
            ("attrs", Kind::Scalars),
            ("modulePathPrefix", Kind::Text),
            ("gt", Kind::Numbers),
            ("gte", Kind::Numbers),
            ("lt", Kind::Numbers),
            ("lte", Kind::Numbers),
        ]);
        WHERE.accepts(value) && value.as_object().is_some_and(|fields| !fields.is_empty())
    })?;
    let prefix = arg.text("modulePathPrefix");
    if prefix.as_deref().is_some_and(is_blank) {
        return Err(arg.error("modulePathPrefix must be nonempty."));
    }
    let fields = |key: &str| {
        arg.required()
            .get(key)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default()
    };
    Ok(Args {
        attrs: fields("attrs"),
        prefix,
        bounds: Box::new(COMPARISONS.map(|(op, _)| fields(op))),
    })
}

impl Operation for Args {
    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: true,
            relax: Relax::SameKinds,
            hint: NARROW,
            resolution: Resolution::Preserve,
            providers: self.owners(),
            scope: if self.needs_module_path() {
                Scope::IncludePrevious("rust")
            } else {
                Scope::Selected
            },
            reverse: false,
        }
    }

    fn families(&self, input: &[Item<'_>], eligible: &[String]) -> Vec<String> {
        let has = |name: &str| eligible.iter().any(|provider| provider == name);
        let attr = |key| self.attrs.get(key);
        let mut families: IndexSet<String> = IndexSet::new();
        if has("wgsl") {
            if attr("helperEquivalenceVersion").is_some() || attr("helperEquivalenceForm").is_some()
            {
                let version = attr("helperEquivalenceVersion")
                    .map_or_else(|| format!("naga-{NAGA_VERSION}-v1"), scalar_text);
                families.insert(format!("wgsl:canonical:ir:helper-equivalence:{version}"));
            }
            if attr("isTrivial").is_some() {
                families.insert(format!("wgsl:canonical:ir:{NAGA_VERSION}"));
            } else if attr("canonicalKind").and_then(Value::as_str) == Some("naga-ir") {
                families.insert(attr("canonicalVersion").map_or_else(
                    || "wgsl:canonical:ir".into(),
                    |version| format!("wgsl:canonical:ir:{}", scalar_text(version)),
                ));
            } else if attr("canonicalForm").is_some() || attr("canonicalVersion").is_some() {
                families.insert("wgsl:canonical".into());
            }
        }
        if has("typescript") && attr("literalValue").is_some() {
            families.insert("style:literal-value".into());
        }
        if has("rust") && self.needs_module_path() {
            families.insert("rust:module-path".into());
        }
        let has_rust = has("rust")
            && (input.is_empty() || input.iter().any(|entity| entity.provider == "rust"));
        if has_rust {
            for key in self.attrs.keys().map(String::as_str) {
                if RUST_MODULE_ATTRS.contains(&key) {
                    families.insert("rust:module".into());
                }
                if RUST_ARCHITECTURE_ATTRS.contains(&key) {
                    families.insert("rust:architecture".into());
                }
                if RUST_CARGO_ATTRS.contains(&key) {
                    families.insert("crates".into());
                }
                if let Some(family) = rust_opt_in_family(key) {
                    families.insert(family.into());
                }
                if key == "inCfgTest" {
                    let uses = !input.is_empty()
                        && input
                            .iter()
                            .all(|e| e.kind == "site" && e.subkind.as_deref() == Some("use"));
                    families.insert(
                        if uses {
                            "site:use"
                        } else {
                            "rust:architecture"
                        }
                        .into(),
                    );
                }
            }
        }
        families.into_iter().collect()
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let input = input.unwrap_or_default();
        let wanted = &self.attrs;
        let prefix = self.prefix.as_deref();
        let mut kept = Vec::new();
        let mut unknown = Unknown::new();
        'entities: for entity in input {
            for key in property_order(wanted.keys()) {
                let actual = attr(&entity.attrs, key);
                if actual.is_some_and(|actual| actual.is_object() || actual.is_array()) {
                    return Err(invalid(format!(
                        "Attribute \"{key}\" is non-scalar and cannot be filtered with where()."
                    )));
                }
                if !scalar_equals(actual, &wanted[key]) {
                    continue 'entities;
                }
            }
            if prefix.is_some_and(|prefix| {
                !attr(&entity.attrs, "modulePath")
                    .and_then(Value::as_str)
                    .is_some_and(|path| {
                        path.strip_prefix(prefix)
                            .is_some_and(|rest| rest.is_empty() || rest.starts_with("::"))
                    })
            }) {
                continue;
            }
            let mut missing = IndexSet::new();
            for ((_, holds), bounds) in COMPARISONS.into_iter().zip(self.bounds.iter()) {
                for (name, bound) in bounds {
                    let Some(value) = attr(&entity.attrs, name).and_then(Value::as_f64) else {
                        missing.insert(name);
                        continue;
                    };
                    let order = bound.as_f64().and_then(|bound| value.partial_cmp(&bound));
                    if !order.is_some_and(holds) {
                        continue 'entities;
                    }
                }
            }
            if missing.is_empty() {
                kept.push(entity.clone());
            }
            for name in missing {
                unknown
                    .entry(name.clone())
                    .or_default()
                    .push(entity.clone());
            }
        }
        let mut limits = Vec::new();
        let mut gaps = Vec::new();
        for (name, items) in unknown {
            for (limit, gap) in compared_gaps(cx, &name, &items) {
                limits.push(limit);
                gaps.push(gap);
            }
        }
        Ok(Outcome::measured(kept, limits, gaps))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        check.coverage(Coverage::Direct, None);
        Ok(())
    }
}

/// The items dropped from a filter because a value is unknown, by attribute.
type Unknown<'a> = IndexMap<String, Vec<Item<'a>>>;

type Comparison = (&'static str, fn(Ordering) -> bool);

const COMPARISONS: [Comparison; 4] = [
    ("gt", Ordering::is_gt),
    ("gte", Ordering::is_ge),
    ("lt", Ordering::is_lt),
    ("lte", Ordering::is_le),
];
const RUST_MODULE_ATTRS: &[&str] = &[
    "isCrateRoot",
    "crateRootKind",
    "allReachableViaCfgTest",
    "declaresModules",
    "passThrough",
    "impureBarrelLine",
];

const RUST_ARCHITECTURE_ATTRS: &[&str] = &[
    "visibility",
    "hasDoc",
    "docHidden",
    "typeContext",
    "writtenType",
    "isTypeParameter",
    "lineCount",
    "prodLineCount",
    "prodCodeLineCount",
    "hasUseAfterItem",
    "firstUseAfterItemLine",
    "memberKind",
    "variantKind",
    "discriminant",
    "itemKind",
    "typeText",
    "hasInitializer",
    "initializerKind",
    "initializerType",
    "fieldName",
    "index",
    "valuePath",
    "attributeKind",
    "lintName",
    "inner",
    "reason",
    "callKind",
    "inLoop",
    "enclosingFunction",
    "unsafeKind",
    "functionName",
    "inline",
    "targetFile",
];

const RUST_CARGO_ATTRS: &[&str] = &[
    "hasLints",
    "lintsInherited",
    "externalDependencies",
    "crate",
];

fn rust_opt_in_family(key: &str) -> Option<&'static str> {
    match key {
        "inlinePath" => Some("rust:use-inline-paths"),
        "rawProdLineCount" => Some("rust:architecture:raw-line-count"),
        _ => None,
    }
}

/// JavaScript's `String(value)` for a scalar.
fn scalar_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.as_f64().map_or_else(
            || number.to_string(),
            |number| ryu_js::Buffer::new().format(number).to_string(),
        ),
        other => other.to_string(),
    }
}

impl Args {
    fn needs_module_path(&self) -> bool {
        self.prefix.is_some() || self.attrs.contains_key("modulePath")
    }

    fn owners(&self) -> Option<Vec<&'static str>> {
        let attr = |key| self.attrs.contains_key(key);
        let mut owners = Vec::new();
        if attr("helperEquivalenceVersion")
            || attr("helperEquivalenceForm")
            || attr("isTrivial")
            || self.attrs.get("canonicalKind").and_then(Value::as_str) == Some("naga-ir")
            || attr("canonicalForm")
            || attr("canonicalVersion")
        {
            owners.push("wgsl");
        }
        if attr("literalValue") || attr("lineCount") {
            owners.push("typescript");
        }
        let rust_attr = self.attrs.keys().map(String::as_str).any(|key| {
            RUST_MODULE_ATTRS.contains(&key)
                || RUST_ARCHITECTURE_ATTRS.contains(&key)
                || RUST_CARGO_ATTRS.contains(&key)
                || rust_opt_in_family(key).is_some()
                || key == "inCfgTest"
        });
        if self.needs_module_path() || rust_attr {
            owners.push("rust");
        }
        (!owners.is_empty()).then_some(owners)
    }
}
