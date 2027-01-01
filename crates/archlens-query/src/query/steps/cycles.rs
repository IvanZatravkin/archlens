use std::collections::{BTreeMap, BTreeSet, HashMap};

use archlens_engine::graph::components::{components, shortest_cycle};
use archlens_engine::graph::limits::limit;
use serde_json::json;

use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: false,
    evidence: Evidence::None,
};

// @topic [query-engine-evaluation, scc-cycle-detection]
#[derive(Clone, Debug, PartialEq)]
pub struct Args {
    groups: Option<BTreeMap<String, String>>,
    owners: Option<BTreeMap<String, String>>,
    include_self: bool,
    details: bool,
    step: usize,
}

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    arg.check(|value| {
        value.as_object().is_some_and(|fields| {
            fields.iter().all(|(key, value)| match key.as_str() {
                "groups" | "owners" => valid_labels(value),
                "self" | "details" => value.is_boolean(),
                _ => false,
            })
        })
    })?;
    let labels = |key: &str| {
        arg.value
            .and_then(|value| value.get(key))
            .and_then(Value::as_object)
            .map(|fields| {
                fields
                    .iter()
                    .map(|(path, label)| {
                        (
                            path.clone(),
                            label.as_str().expect("validated label").to_string(),
                        )
                    })
                    .collect()
            })
    };
    Ok(Args {
        groups: labels("groups"),
        owners: labels("owners"),
        include_self: arg.flag("self").unwrap_or(false),
        details: arg.flag("details").unwrap_or(false),
        step: arg.number,
    })
}

fn valid_path(path: &str) -> bool {
    !is_blank(path)
        && !path.contains(['\\', '\0'])
        && !matches!(path.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic())
        && path
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn valid_labels(value: &Value) -> bool {
    value.as_object().is_some_and(|labels| {
        labels.iter().all(|(path, label)| {
            valid_path(path) && label.as_str().is_some_and(|label| !is_blank(label))
        })
    })
}

impl Operation for Args {
    fn needs_project(&self) -> bool {
        true
    }

    fn imports_batch_role(&self) -> Option<BatchRole> {
        Some(BatchRole::Imports)
    }

    fn details_import_gaps(&self) -> bool {
        self.details
    }

    fn policy(&self, _family: Option<Family>) -> Policy<'_> {
        Policy {
            files_only: false,
            // An empty result must not require labels outside the selection.
            relax: Relax::Nothing,
            hint: NARROW,
            resolution: Resolution::Check,
            providers: None,
            scope: Scope::Selected,
            reverse: false,
        }
    }

    fn families(&self, _input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        vec!["imports".into()]
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let selected = selected_modules(cx.store, input.unwrap_or_default(), self)?;
        let (vertices, module_vertices) = vertices(&selected);
        let mut walked = Vec::new();
        for module in &selected {
            walked.extend(module_edges(cx.store, module.entity, false));
        }
        let (sites, cross_owner) =
            cycle_sites(cx.store, &vertices, &module_vertices, &walked, self);
        let items = cycles(&vertices, &sites)
            .into_iter()
            .map(Cow::Owned)
            .collect();
        let mut outcome = Outcome::selection(items, walked);
        if cross_owner > 0 {
            let detail = format!(
                "left out {cross_owner} import{} between modules of different owners; a cycle across owners is not reported",
                if cross_owner == 1 { "" } else { "s" }
            );
            outcome
                .limits
                .push(limit("query", "cross-owner-imports", detail));
        }
        Ok(outcome)
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        let type_only = self.details.then_some(false);
        let coverage = Coverage::Cycles(runtime_edge);
        if self.details {
            check.coverage_without_declaration_import_gaps(coverage, type_only);
        } else {
            check.coverage(coverage, type_only);
        }
        check.boundary(false, false, type_only);
        Ok(())
    }
}

struct SelectedModule<'a> {
    entity: &'a EngineEntity,
    group: String,
    owner: Option<String>,
}

fn selected_modules<'a>(
    store: &Store<'a>,
    input: &[Item<'a>],
    args: &Args,
) -> Result<Vec<SelectedModule<'a>>, QueryError> {
    let mut modules = BTreeMap::new();
    for module in modules_of(store, input.iter().map(entity_of)) {
        modules.entry(module.id.as_str()).or_insert(module);
    }
    modules
        .into_values()
        .map(|entity| {
            let file = entity.location.file.as_str();
            let group = mapped_label(args.groups.as_ref(), file, "groups", args.step)?;
            let owner = args
                .owners
                .as_ref()
                .map(|_| mapped_label(args.owners.as_ref(), file, "owners", args.step))
                .transpose()?;
            Ok(SelectedModule {
                entity,
                group,
                owner,
            })
        })
        .collect()
}

fn mapped_label(
    labels: Option<&BTreeMap<String, String>>,
    file: &str,
    name: &str,
    step: usize,
) -> Result<String, QueryError> {
    match labels {
        Some(labels) => labels.get(file).cloned().ok_or_else(|| {
            QueryError::new(
                "invalid-step",
                format!("Step {step} (cycles): {name} has no label for selected module {file:?}."),
            )
        }),
        None => Ok(file.into()),
    }
}

struct Vertex {
    label: String,
    owner: Option<String>,
}

fn vertices<'a>(selected: &[SelectedModule<'a>]) -> (Vec<Vertex>, HashMap<&'a str, usize>) {
    let keys: BTreeSet<(Option<String>, String)> = selected
        .iter()
        .map(|module| (module.owner.clone(), module.group.clone()))
        .collect();
    let indices: BTreeMap<(Option<String>, String), usize> = keys
        .iter()
        .cloned()
        .enumerate()
        .map(|(i, key)| (key, i))
        .collect();
    let vertices = keys
        .into_iter()
        .map(|(owner, label)| Vertex { label, owner })
        .collect();
    let modules = selected
        .iter()
        .map(|module| {
            let key = (module.owner.clone(), module.group.clone());
            (module.entity.id.as_str(), indices[&key])
        })
        .collect();
    (vertices, modules)
}

struct ImportSite<'a> {
    source: String,
    target: String,
    relation: &'a EngineRelation,
}

fn endpoint_module<'a>(store: &Store<'a>, id: &str) -> Option<&'a EngineEntity> {
    store.get(id).and_then(|entity| store.module_of(entity))
}

fn runtime_edge(relation: &EngineRelation) -> bool {
    relation.resolved
        && attr(&relation.attrs, "erased") != Some(&Value::Bool(true))
        && import_matches(relation, Some(false), Some(false))
}

fn cycle_sites<'a>(
    store: &Store<'a>,
    vertices: &[Vertex],
    module_vertices: &HashMap<&str, usize>,
    walked: &[&'a EngineRelation],
    args: &Args,
) -> (BTreeMap<(usize, usize), Vec<ImportSite<'a>>>, usize) {
    let mut cross_owner = 0;
    let mut sites: BTreeMap<(usize, usize), Vec<ImportSite<'a>>> = BTreeMap::new();
    for relation in walked {
        if !runtime_edge(relation) {
            continue;
        }
        let Some(source) = endpoint_module(store, &relation.from) else {
            continue;
        };
        let Some(target) = relation
            .to
            .as_deref()
            .and_then(|id| endpoint_module(store, id))
        else {
            continue;
        };
        let (Some(&from), Some(&to)) = (
            module_vertices.get(source.id.as_str()),
            module_vertices.get(target.id.as_str()),
        ) else {
            continue;
        };
        if vertices[from].owner != vertices[to].owner {
            cross_owner += 1;
            continue;
        }
        if from == to && !(args.include_self && source.location.file == target.location.file) {
            continue;
        }
        sites.entry((from, to)).or_default().push(ImportSite {
            source: source.location.file.clone(),
            target: target.location.file.clone(),
            relation,
        });
    }
    (sites, cross_owner)
}

fn site_order(left: &ImportSite<'_>, right: &ImportSite<'_>) -> std::cmp::Ordering {
    let a = &left.relation.location;
    let b = &right.relation.location;
    left.source
        .cmp(&right.source)
        .then(a.line.cmp(&b.line))
        .then(a.column.cmp(&b.column))
        .then(a.end_line.cmp(&b.end_line))
        .then(a.end_column.cmp(&b.end_column))
        .then(left.target.cmp(&right.target))
}

fn cycle_id(owner: Option<&str>, members: &[String]) -> String {
    format!("cycle:v1:{}", json!([owner, members]))
}

fn cycles(
    vertices: &[Vertex],
    sites: &BTreeMap<(usize, usize), Vec<ImportSite<'_>>>,
) -> Vec<EngineEntity> {
    let mut adjacency = vec![Vec::new(); vertices.len()];
    for &(from, to) in sites.keys() {
        adjacency[from].push(to);
    }
    let mut output = Vec::new();
    for mut component in components(&adjacency) {
        component.sort_unstable();
        let Some(path) = shortest_cycle(&adjacency, &component) else {
            continue;
        };
        let owner = vertices[component[0]].owner.clone();
        let members: Vec<String> = component
            .iter()
            .map(|&index| vertices[index].label.clone())
            .collect();
        let path_labels: Vec<String> = path
            .iter()
            .map(|&index| vertices[index].label.clone())
            .collect();
        let mut hops = Vec::new();
        let mut certainty = "resolved";
        for pair in path.windows(2) {
            let found = sites
                .get(&(pair[0], pair[1]))
                .expect("cycle edge has sites");
            let mut found: Vec<&ImportSite<'_>> = found.iter().collect();
            found.sort_by(|left, right| site_order(left, right));
            let site_values: Vec<Value> = found
                .into_iter()
                .map(|site| {
                    let mut value = json!({
                        "source": site.source,
                        "target": site.target,
                        "location": site.relation.location,
                    });
                    if let Some(route) = attr(&site.relation.attrs, "inferredFrom") {
                        value["inferredFrom"] = route.clone();
                        certainty = "inferred";
                    }
                    value
                })
                .collect();
            hops.push(json!({
                "from": vertices[pair[0]].label,
                "to": vertices[pair[1]].label,
                "sites": site_values,
            }));
        }
        let first = sites
            .get(&(path[0], path[1]))
            .and_then(|found| found.iter().min_by(|a, b| site_order(a, b)))
            .expect("cycle path has an import site");
        output.push((
            owner.clone(),
            members.clone(),
            EngineEntity {
                id: cycle_id(owner.as_deref(), &members),
                kind: "cycle".into(),
                subkind: Some("import-cycle".into()),
                provider: "query".into(),
                name: Some(path_labels.join(" → ")),
                qualified_name: None,
                exported: None,
                location: first.relation.location.clone(),
                certainty: certainty.into(),
                text: None,
                attrs: Some(json!({
                    "owner": owner,
                    "members": members,
                    "path": path_labels,
                    "hops": hops,
                })),
            },
        ));
    }
    output.sort_by(|left, right| left.0.cmp(&right.0).then(left.1.cmp(&right.1)));
    output.into_iter().map(|(_, _, entity)| entity).collect()
}
