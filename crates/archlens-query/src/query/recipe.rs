use std::borrow::Cow;

use archlens_types::graph::{ValueQuery, attach::Family};
use serde_json::Value;

use super::{
    schema::{Argument, Evidence, First, Policy, QueryError, Scope, canonical, invalid, stringify},
    steps,
    surface::{BatchRole, Operation},
};

/// The canonical argument belongs to the trace. Evaluation uses the checked operation.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Step {
    name: String,
    arg: Option<Value>,
    pub(super) family: Option<Family>,
    action: steps::Action,
}

impl Step {
    pub(super) fn label(&self) -> String {
        let arg = self.arg.as_ref().map(stringify).unwrap_or_default();
        format!("{}({arg})", self.name)
    }

    pub(super) fn policy(&self) -> Policy<'_> {
        self.action.operation().policy(self.family)
    }

    pub(super) fn families(
        &self,
        input: &[super::store::Item<'_>],
        eligible: &[String],
    ) -> Vec<String> {
        match self.family {
            Some(family) => vec![family.kind.into()],
            None => self.action.operation().families(input, eligible),
        }
    }

    pub(super) fn is_evidence(&self) -> bool {
        self.action.is_evidence()
    }

    pub(super) fn operation(&self) -> &dyn Operation {
        self.action.operation()
    }

    pub(super) fn imports_batch_role(&self) -> Option<BatchRole> {
        self.action.operation().imports_batch_role()
    }
}

/// `checkStep`: one step's name, argument and position.
fn check_step(families: &[Family], raw: &Value, index: usize) -> Result<Step, QueryError> {
    let number = index + 1;
    let (name, arg) = raw
        .as_array()
        .filter(|items| (1..=2).contains(&items.len()))
        .and_then(|items| Some((items[0].as_str()?, items.get(1))))
        .ok_or_else(|| invalid(format!("Step {number} must be [name] or [name, argument].")))?;

    let parser = steps::parser(name)
        .ok_or_else(|| invalid(format!("Step {number}: unknown step \"{name}\".")))?;
    let spec = parser.spec;
    if arg.is_none() && spec.required {
        return Err(invalid(format!(
            "Step {number} ({name}) needs an argument."
        )));
    }
    let canonical_arg = arg.map(canonical);
    let action = (parser.parse)(Argument {
        name,
        number,
        raw: arg,
        value: canonical_arg.as_ref(),
    })?;
    if spec.first == First::Only && index > 0 {
        return Err(invalid(format!(
            "Step {number} ({name}) can only open a query."
        )));
    }
    if spec.first == First::Never && index == 0 {
        return Err(invalid(format!(
            "Step 1 ({name}) works on a result set, so it cannot open a query."
        )));
    }
    let family = spec.evidence.resolve(families, arg);
    if let Some(kind) = spec.evidence.kind(arg) {
        let native =
            matches!(spec.evidence, Evidence::OrNative(provider) if provider(kind).is_some());
        if family.is_none() && !native {
            let available = families
                .iter()
                .map(|f| f.kind)
                .collect::<Vec<_>>()
                .join(", ");
            return Err(invalid(format!(
                "Step {number}: unknown family {kind}. Available evidence families: {available}."
            )));
        }
    }
    Ok(Step {
        action,
        family,
        name: name.into(),
        arg: canonical_arg.filter(|arg| arg.as_object().is_none_or(|fields| !fields.is_empty())),
    })
}

fn decoded(input: &Value) -> Result<Cow<'_, Value>, QueryError> {
    match input.as_str() {
        Some(text) => serde_json::from_str(text)
            .map(Cow::Owned)
            .map_err(|error| invalid(format!("Steps are not valid JSON: {error}"))),
        None => Ok(Cow::Borrowed(input)),
    }
}

/// `parseQuery`: a step list, `{"v":1,"steps":[…]}`, or either as JSON text.
pub(super) fn parse_query(families: &[Family], input: &Value) -> Result<Vec<Step>, QueryError> {
    let value = decoded(input)?;
    let steps = value.as_array().or_else(|| {
        (value.get("v").and_then(Value::as_f64) == Some(1.0))
            .then(|| value.get("steps")?.as_array())
            .flatten()
    });
    match steps.filter(|steps| !steps.is_empty()) {
        Some(steps) => {
            let mut checked: Vec<Step> = Vec::with_capacity(steps.len());
            for (index, raw) in steps.iter().enumerate() {
                let step = check_step(families, raw, index)?;
                if let Some(query) = step.operation().value_query() {
                    if index != 1 || !matches!(checked[0].policy().scope, Scope::Paths { .. }) {
                        return Err(invalid(format!(
                            "{} must follow opening files(...).",
                            step.name
                        )));
                    }
                    checked[0]
                        .action
                        .operation_mut()
                        .select_value_sources(query);
                }
                checked.push(step);
            }
            Ok(checked)
        }
        None => Err(invalid(
            "A query is {\"v\":1,\"steps\":[…]} with at least one step.",
        )),
    }
}

// @topic query-engine-evaluation
/// Known evidence references before validation, for deciding which inputs to open.
/// Incomplete recipes still need their prerequisites checked.
pub fn referenced_families(families: &[Family], input: &Value) -> Vec<Family> {
    let Ok(value) = decoded(input) else {
        return Vec::new();
    };
    value
        .as_array()
        .or_else(|| value.get("steps")?.as_array())
        .into_iter()
        .flatten()
        .filter_map(|raw| {
            let items = raw.as_array()?;
            let parser = steps::parser(items.first()?.as_str()?)?;
            parser.spec.evidence.resolve(families, items.get(1))
        })
        .collect()
}

// @topic query-engine-evaluation
/// Evidence required for execution, in validated query order.
pub fn requested_families(families: &[Family], input: &Value) -> Result<Vec<Family>, QueryError> {
    Ok(parse_query(families, input)?
        .into_iter()
        .filter_map(|step| step.family)
        .collect())
}

// @topic query-engine-evaluation
/// Leave validation errors to evaluation, after the report checks its prerequisites.
pub fn needs_project(families: &[Family], input: &Value) -> bool {
    parse_query(families, input)
        .is_ok_and(|steps| steps.iter().any(|step| step.operation().needs_project()))
}

// @topic query-engine-evaluation
/// A file-only recipe can keep repository ids and skip language analysis.
pub fn files_only(families: &[Family], input: &Value) -> Result<bool, QueryError> {
    let steps = parse_query(families, input)?;
    Ok(steps.iter().all(|step| step.policy().files_only))
}

// @topic query-engine-evaluation
/// Narrow-collection metadata derived from a validated query recipe.
#[derive(Clone, Debug, Default)]
pub struct BatchCollection {
    pub narrow_graph: bool,
    pub values: Option<archlens_types::graph::ValueRequest>,
    pub globs: Vec<String>,
    pub reverse: bool,
    pub rust_file: Option<String>,
    pub repository_files: bool,
    pub external_jsx: bool,
}

// @topic query-engine-evaluation
/// The module graph can stay narrow when the checker reads selected values separately.
pub fn batch_collection(families: &[Family], input: &Value) -> Result<BatchCollection, QueryError> {
    let steps = parse_query(families, input)?;
    let values = steps
        .get(1)
        .and_then(|step| step.operation().value_query())
        .map(|query| {
            let Scope::Paths { globs, .. } = steps[0].policy().scope else {
                unreachable!("opening files")
            };
            archlens_types::graph::ValueRequest {
                query: query.clone(),
                globs: globs.map(|g| g.to_vec()),
            }
        });
    let rust_modules = values
        .as_ref()
        .is_some_and(|request| request.query == ValueQuery::RustModules);
    let narrow_graph = !rust_modules && narrow_graph(&steps, values.is_some());
    // Intrinsic tags need full site collection, including their declaration owners.
    let values = values.or_else(|| {
        steps
            .iter()
            .any(|step| step.operation().include_intrinsic_jsx())
            .then_some(archlens_types::graph::ValueRequest {
                query: ValueQuery::IntrinsicJsx,
                globs: None,
            })
    });
    let rust_file = if rust_modules && steps.len() == 2 {
        steps[0].operation().rust_module_file().map(str::to_string)
    } else {
        None
    };
    // File-keyed extensions also open file-only recipes, but need their evidence.
    let repository_files =
        steps.len() == 1 && steps[0].policy().files_only && !steps[0].is_evidence();
    let globs = if narrow_graph {
        match steps[0].policy().scope {
            Scope::Paths {
                globs: Some(globs), ..
            } => globs.to_vec(),
            _ => Vec::new(),
        }
    } else {
        Vec::new()
    };
    let external_jsx = steps
        .iter()
        .any(|step| step.operation().include_external_jsx());
    let reverse = steps.iter().any(|step| step.policy().reverse);
    Ok(BatchCollection {
        narrow_graph,
        values,
        globs,
        reverse,
        rust_file,
        repository_files,
        external_jsx,
    })
}

// @topic query-engine-evaluation
/// Whether this recipe can be served by import-family collection alone.
pub fn imports_only(families: &[Family], input: &Value) -> Result<bool, QueryError> {
    let plan = batch_collection(families, input)?;
    Ok(plan.narrow_graph && plan.values.is_none())
}

fn narrow_graph(steps: &[Step], values: bool) -> bool {
    if !matches!(
        steps.first().and_then(Step::imports_batch_role),
        Some(BatchRole::Files)
    ) {
        return false;
    }
    let mut rest = &steps[1..];
    if rest.last().and_then(Step::imports_batch_role) == Some(BatchRole::Limit) {
        rest = &rest[..rest.len() - 1];
    }
    if values {
        return rest.len() == 1;
    }
    !rest.is_empty()
        && rest
            .iter()
            .all(|step| step.imports_batch_role() == Some(BatchRole::Imports))
}

pub(super) fn checks_resolution(steps: &[Step]) -> bool {
    let mut import_sites = false;
    for step in steps {
        match step.policy().resolution {
            super::schema::Resolution::Check => return true,
            super::schema::Resolution::FromInput if import_sites => return true,
            super::schema::Resolution::ImportSites => import_sites = true,
            super::schema::Resolution::Preserve => (),
            super::schema::Resolution::FromInput | super::schema::Resolution::Other => {
                import_sites = false
            }
        }
    }
    false
}
