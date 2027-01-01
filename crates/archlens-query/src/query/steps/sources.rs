use super::*;

pub(super) const SPEC: Spec = Spec {
    first: First::Never,
    required: false,
    evidence: Evidence::LinkRole,
};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq)]
pub struct Args(Edge);

pub(super) fn parse(arg: Argument<'_>) -> Result<Args, QueryError> {
    Edge::parse(arg).map(Args)
}

impl Operation for Args {
    fn policy(&self, family: Option<Family>) -> Policy<'_> {
        let extension_link = self.0.kind.as_deref() == Some("extension-link");
        Policy {
            files_only: false,
            relax: Relax::SameKinds,
            hint: NARROW,
            resolution: if self.checks_resolution() {
                Resolution::Check
            } else {
                Resolution::Other
            },
            providers: if extension_link {
                family.map(|f| vec![f.provider])
            } else {
                None
            },
            scope: if extension_link {
                Scope::ExtensionLink {
                    role: self.0.role.as_deref(),
                }
            } else {
                Scope::Selected
            },
            reverse: self.checks_resolution(),
        }
    }

    fn families(&self, input: &[Item<'_>], _eligible: &[String]) -> Vec<String> {
        if !input.is_empty() && input.iter().all(|e| external_package(e)) {
            vec!["imports".into()]
        } else {
            self.0.families(&["heritage", "imports"])
        }
    }

    fn evaluate<'a>(
        &self,
        cx: &Context<'_, 'a>,
        input: Option<&[Item<'a>]>,
    ) -> Result<Outcome<'a>, QueryError> {
        let input = input.unwrap_or_default();
        let kinds = if let Some(kind) = self.0.kind.as_deref() {
            vec![kind]
        } else {
            let mut kinds = TARGETS.to_vec();
            kinds.push("heritage");
            if input.iter().any(|e| external_package(e)) {
                kinds.extend(IMPORTS);
            }
            kinds
        };
        let relations = input
            .iter()
            .flat_map(|entity| cx.store.incoming(&entity.id, &kinds))
            .filter(|r| matches_role(r, self.0.role.as_deref()));
        Ok(walk(relations, |r| cx.store.endpoint(r, &r.from)))
    }

    fn diagnose(&self, check: &mut Diagnostics<'_, '_>) -> Result<(), QueryError> {
        if self.0.kind.as_deref() != Some("extension-link") {
            check.symbols();
            check.capture();
        }
        check.coverage(Coverage::Reverse, None);
        let input = check.input().unwrap_or_default();
        if matches!(self.0.kind.as_deref(), None | Some("calls")) && !input.is_empty() {
            let store = check.store;
            let eligible = check.eligible();
            let refused = store
                .engine()
                .relations(&["calls"])
                .filter(|r| {
                    is_refused(r)
                        && eligible.contains(&r.provider)
                        && input.iter().any(|e| e.provider == r.provider)
                        && matches_role(r, self.0.role.as_deref())
                        && !names_another(r, None, callee_names(input, &r.provider).as_ref())
                })
                .collect();
            check.refused(refused);
        }
        Ok(())
    }
}

impl Args {
    fn checks_resolution(&self) -> bool {
        self.0
            .kind
            .as_deref()
            .is_none_or(|kind| !EXTENSION_RELATIONS.contains(&kind))
    }
}

const EXTENSION_RELATIONS: &[&str] = &["extension-link", "exposes", "entry-module", "style-origin"];
/// The names of a set made only of named declarations and members.
fn callee_names<'i>(input: &'i [Item<'_>], provider: &str) -> Option<HashSet<&'i str>> {
    let all_named = input.iter().all(|e| {
        matches!(e.kind.as_str(), "declaration" | "member")
            && e.name.as_ref().is_some_and(|name| !name.is_empty())
    });
    if input.is_empty() || !all_named {
        return None;
    }
    let names: HashSet<&str> = input
        .iter()
        .filter(|e| e.provider == provider)
        .filter_map(|e| e.name.as_deref())
        .collect();
    (!names.is_empty()).then_some(names)
}
