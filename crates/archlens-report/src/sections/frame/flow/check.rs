mod steps;

use std::cell::OnceCell;
use std::collections::BTreeSet;
use std::rc::Rc;

use archlens_core::js;
use archlens_engine::graph::Engine;
use indexmap::IndexMap;

use crate::check_host::CheckHost;
use crate::facts::ReportFacts;
use crate::resolution::collect_spec_anchors;
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{FlowSide, FrameCheckState, ResolvedAnchor};

use super::FrameCheckOptions;
use super::access::{AccessHost, AccessProofCount};
use super::measurements::{
    GpuPasses, ProofInputs, call_shape_rules, gpu_inputs, gpu_results, gpu_source_path, input_path,
};
use super::shape::compiled_rules;
use super::spec::{FRAME_KEYS, RESOURCE_KEYS, nonblank};
use super::wgsl::{WgslVerdict, check_access_wgsl};

#[derive(Default)]
struct ProofCounts {
    call_shape: usize,
    ir_wgsl: usize,
    measured: usize,
    authored: usize,
}

struct Checker<'c, 'f> {
    host: &'c mut dyn CheckHost,
    facts: &'c ReportFacts<'f>,
    covered: &'c mut BTreeSet<String>,
    get_engine: Option<&'c dyn Fn(FlowSide) -> Option<Rc<Engine>>>,
    engine: OnceCell<Option<Rc<Engine>>>,
    counts: ProofCounts,
    failures: usize,
    state: FrameCheckState,
}

impl Checker<'_, '_> {
    fn fail(&mut self, what: &str, message: &str) {
        self.failures += 1;
        self.host.fail(what, message);
    }

    fn fault(&mut self, what: &str, message: &str) {
        self.failures += 1;
        self.host.fault(what, message);
    }

    fn known_keys(&mut self, map: &RawMap, known: &[&str], what: &str, noun: &str) {
        for (key, _) in map.iter() {
            if !known.contains(&key) {
                self.fail(what, &format!("key \"{key}\" is not a {noun} field"));
            }
        }
    }

    /// Checks the file references of each text the map has among `keys`.
    fn captions(&mut self, map: &RawMap, keys: &[&str], what: &str) {
        for key in keys {
            if let Some(text) = map.get(key) {
                self.host.caption_refs(Some(text), self.state.side, what);
            }
        }
    }

    fn resolve_all(&mut self, anchors: &[Raw], what: &str) -> Vec<ResolvedAnchor> {
        let mut resolved = Vec::new();
        for (index, anchor) in anchors.iter().enumerate() {
            let what = format!("{what} anchor {}", index + 1);
            let Some(found) = self.host.resolve_anchor(Some(anchor), &what) else {
                continue;
            };
            let renamed = (found.side == FlowSide::Base)
                .then(|| self.facts.by_base.get(&found.file))
                .flatten();
            self.covered.insert(renamed.map_or_else(
                || found.file.clone(),
                |&index| self.facts.changed[index].file.clone(),
            ));
            resolved.push(found);
        }
        resolved
    }

    fn source(&mut self, source: &Raw) {
        let Some(source) = source
            .as_str()
            .filter(|source| !js::js_trim(source).is_empty())
        else {
            self.fail("frame", "source must be a nonempty string");
            return;
        };
        let paths: Vec<&str> = gpu_inputs(self.facts, self.state.side)
            .into_iter()
            .filter_map(gpu_source_path)
            .filter(|path| !path.is_empty())
            .collect();
        if !paths.is_empty() && !paths.contains(&source) {
            let message = format!(
                "source \"{source}\" does not match bundle gpu-frame path ({})",
                paths.join(", ")
            );
            self.fail("frame", &message);
        }
    }

    fn resources<'d>(
        &mut self,
        list: Option<&'d Raw>,
    ) -> Result<IndexMap<&'d str, &'d RawMap>, ReportFileError> {
        let mut resources: IndexMap<&str, &RawMap> = IndexMap::new();
        let Some(list) = list
            .and_then(Raw::as_list)
            .filter(|list| !list.items.is_empty())
        else {
            self.fail("frame", "resources must be a nonempty list");
            return Ok(resources);
        };
        for (index, resource) in list.items.iter().enumerate() {
            let map = resource.as_map();
            let id = map.and_then(|map| nonblank(map, "id"));
            let what = format!(
                "frame.resources[{}]",
                id.map_or_else(|| index.to_string(), str::to_string)
            );
            let Some(map) = map else {
                self.fail(&what, "resource must be a mapping");
                continue;
            };
            self.known_keys(map, &RESOURCE_KEYS, &what, "frame resource");
            let Some(id) = id else {
                self.fail(&what, "resource id must be a nonempty string");
                continue;
            };
            if resources.contains_key(id) {
                self.fail(&what, &format!("duplicate resource id \"{id}\""));
                continue;
            }
            self.captions(map, &["title", "caption"], &what);
            if !matches!(map.get("seeded"), None | Some(Raw::Bool(_) | Raw::Str(_))) {
                self.fail(&what, "seeded must be a boolean or initial version string");
            }
            let anchors = self.resolve_all(&collect_spec_anchors(map)?, &what);
            self.state.resource_anchors.insert(map.id, anchors);
            resources.insert(id, map);
        }
        Ok(resources)
    }
}

impl AccessHost for Checker<'_, '_> {
    fn fail(&mut self, what: &str, message: &str) {
        Checker::fail(self, what, message);
    }

    fn fault(&mut self, what: &str, message: &str) {
        Checker::fault(self, what, message);
    }

    fn captions(&mut self, map: &RawMap, keys: &[&str], what: &str) {
        Checker::captions(self, map, keys, what);
    }

    fn resolve_all(&mut self, anchors: &[Raw], what: &str) -> Vec<ResolvedAnchor> {
        Checker::resolve_all(self, anchors, what)
    }

    fn check_wgsl(
        &mut self,
        access: &RawMap,
        mode: &str,
        anchors: &[ResolvedAnchor],
        step_anchors: &[ResolvedAnchor],
    ) -> Option<WgslVerdict> {
        let side = self.state.side;
        let (engine, get_engine) = (&self.engine, self.get_engine);
        check_access_wgsl(access, mode, anchors, step_anchors, || {
            engine
                .get_or_init(|| get_engine.and_then(|get| get(side)))
                .as_deref()
        })
    }

    fn count(&mut self, count: AccessProofCount) {
        match count {
            AccessProofCount::CallShape => self.counts.call_shape += 1,
            AccessProofCount::IrWgsl => self.counts.ir_wgsl += 1,
            AccessProofCount::Measured => self.counts.measured += 1,
            AccessProofCount::Authored => self.counts.authored += 1,
        }
    }
}

// @topic report-claim-checking
pub fn check_frame(
    spec: &Raw,
    facts: &ReportFacts<'_>,
    covered: &mut BTreeSet<String>,
    host: &mut dyn CheckHost,
    options: FrameCheckOptions<'_>,
) -> Result<Option<FrameCheckState>, ReportFileError> {
    let Some(spec) = spec.as_map() else {
        host.fail("frame", "frame must be a mapping");
        return Ok(None);
    };
    let rules = compiled_rules(call_shape_rules(facts))?;
    let proof = ProofInputs {
        facts,
        rules: &rules,
    };
    let side = spec.get("side");
    let mut checker = Checker {
        host,
        facts,
        covered,
        get_engine: options.get_engine,
        engine: OnceCell::new(),
        counts: ProofCounts::default(),
        failures: 0,
        state: FrameCheckState {
            side: if side.and_then(Raw::as_str) == Some("base") {
                FlowSide::Base
            } else {
                FlowSide::Head
            },
            resource_anchors: IndexMap::new(),
            step_anchors: IndexMap::new(),
            coalesce_anchors: IndexMap::new(),
            accesses: IndexMap::new(),
            hazards: Vec::new(),
            rules: rules.clone(),
        },
    };
    checker.known_keys(spec, &FRAME_KEYS, "frame", "frame");
    if side.is_some_and(|side| !matches!(side.as_str(), Some("base" | "head"))) {
        let message = format!("side must be base or head (got {})", js_string(side));
        checker.fail("frame", &message);
    }
    checker.captions(spec, &["title", "caption"], "frame");

    let results = gpu_results(facts, checker.state.side, spec.get("source"));
    if let Some(source) = spec.get("source") {
        checker.source(source);
    }
    let resources = checker.resources(spec.get("resources"))?;

    let Some(steps) = spec
        .get("steps")
        .and_then(Raw::as_list)
        .filter(|list| !list.items.is_empty())
    else {
        checker.fail("frame", "steps must be a nonempty list");
        return Ok(Some(checker.state));
    };

    let mut passes = GpuPasses::new();
    for &result in &results {
        for pass in result.facts.iter().flat_map(|facts| &facts.passes) {
            passes.entry(&pass.id).or_default().push((result, pass));
        }
    }
    steps::check_steps(&mut checker, &steps.items, &resources, &passes, &proof)?;

    if checker.failures == 0 {
        let notices: Vec<String> = results
            .iter()
            .filter(|result| result.checks.revision.status != "matched")
            .map(|result| {
                format!(
                    "! {} ({})",
                    input_path(result).unwrap_or("gpu-frame"),
                    result.checks.revision.status
                )
            })
            .collect();
        let counts = &checker.counts;
        let ir_wgsl = if counts.ir_wgsl > 0 {
            format!("{} ir-wgsl, ", counts.ir_wgsl)
        } else {
            String::new()
        };
        let notices = if notices.is_empty() {
            String::new()
        } else {
            format!("; {}", notices.join(", "))
        };
        let message = format!(
            "{} steps, {} resources checked (access proofs: {} call-shape, {ir_wgsl}{} measured, {} authored; YAML consistency: 0 hazards{notices})",
            steps.items.len(),
            resources.len(),
            counts.call_shape,
            counts.measured,
            counts.authored,
        );
        checker.host.pass("frame", &message);
    }
    Ok(Some(checker.state))
}
