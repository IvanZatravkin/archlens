//! Dispatch captured inputs through the registered parsers.

pub mod load;
pub mod registry;
#[cfg(test)]
fn sample_capture_context() -> CaptureContext {
    CaptureContext {
        head_revision: Some("abc123".to_string()),
        captured_files: Some(IndexMap::from(
            [
                ("a.ts", "x\ny\n"),
                ("b.ts", "z"),
                ("src/t.test.ts", "1\n2\n3"),
            ]
            .map(|(path, text)| (path.to_string(), text.to_string())),
        )),
        ..CaptureContext::default()
    }
}
pub mod validate;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Entries {
    Repeated,
    Singleton,
    Suites,
    Composite,
}

mod authored_diagrams;
mod gates;
mod git_history;
mod gpu_frame;
mod istanbul_coverage;
mod runtime;
mod test_results;
mod trace_spans;

macro_rules! register_formats {
    ($($module:ident $variant:ident $field:ident $id:literal $source:ident $slot:ident
        $policy:ident $(+ $hook:ident)?,)+) => {
        $(
            register_formats!(@source $source $module $variant);
            $(register_formats!(@hook $hook $module);)?
        )+

        pub mod api {
            $(pub use super::$module::api as $module;)+
        }

        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        enum Format { $($variant,)+ }

        pub const CONNECTORS: [Connector; [$($id,)+].len()] = [
            $( *Format::$variant.descriptor(), )+
        ];

        enum Loaded {
            $($variant(Box<ConnectorResult<$module::Facts>>),)+
        }

        impl Format {
            const fn descriptor(self) -> &'static Connector {
                match self {
                    $(Self::$variant => &Connector { id: $id, version: 1, kinds: $module::KINDS },)+
                }
            }

            fn for_kind(kind: &str) -> Option<Self> {
                $(if $module::KINDS.contains(&kind) { return Some(Self::$variant); })+
                None
            }

            fn entries(self) -> Entries {
                match self { $(Self::$variant => $module::ENTRIES,)+ }
            }

            fn needs_host(self) -> bool {
                match self { $(Self::$variant => register_formats!(@host $source),)+ }
            }

            fn load(
                self,
                bundle: &mut LoadedInputsBundle,
                inputs: &PreparedInputs<'_>,
                entry: &InputsManifestEntry,
                path: &str,
                raw: Vec<u8>,
            ) -> Result<Loaded, String> {
                match self {
                    $(Self::$variant => {
                        let result = register_formats!(@load $source $module $id bundle inputs entry path raw)?;
                        Ok(Loaded::$variant(Box::new(result)))
                    },)+
                }
            }

            fn failed(self, params: FailedConnectorParams) -> Loaded {
                match self {
                    $(Self::$variant => Loaded::$variant(Box::new(make_failed_connector_result(params))),)+
                }
            }

            fn accepted_history_warnings(self, results: &[ConnectorResult]) -> Vec<String> {
                match self {
                    $(Self::$variant => register_formats!(@warnings $module $($hook)? results),)+
                }
            }
        }

        #[derive(Clone, Debug, Default, serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        pub struct LoadedInputsBundle {
            pub manifest_path: String,
            /// Absolute directory of the effective runtime manifest, which differs when nested.
            #[serde(skip_serializing_if = "Option::is_none")]
            pub runtime_manifest_dir: Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub revision: Option<String>,
            pub results: Vec<ConnectorResult>,
            $(
                #[serde(skip_serializing_if = "Slot::omit")]
                pub $field: $slot<ConnectorResult<$module::Facts>>,
            )+
        }

        impl LoadedInputsBundle {
            fn add(&mut self, loaded: Loaded, context: Option<&CaptureContext>) -> Result<(), String> {
                match loaded {
                    $(Loaded::$variant(result) => {
                        enforce($id, &result.checks.revision, context)?;
                        self.results.push(erase(result.as_ref())?);
                        self.$field.record(*result);
                    },)+
                }
                Ok(())
            }
        }
    };
    (@host Host) => { true };
    (@host Bytes) => { false };
    (@source Bytes $module:ident $variant:ident) => {};
    (@source Host $module:ident $variant:ident) => {
        use $module::{Part, groups::RuntimeGroup, manifest as host};

        impl LoadedInputsBundle {
            fn add_host(
                &mut self,
                prepared: host::Prepared,
                dir: &str,
                context: Option<&CaptureContext>,
            ) -> Result<(), String> {
                self.runtime_manifest_dir = Some(dir.to_string());
                let result = $module::parse(Input { data: prepared, context })?;
                self.add(Loaded::$variant(Box::new(result)), context)
            }
        }
    };
    (@hook Mappings $module:ident) => {
        use $module::{MAPPING, read_mappings};
    };
    (@hook Warnings $module:ident) => {};
    (@warnings $module:ident Warnings $results:ident) => {
        $module::accepted_history_warnings($results)
    };
    (@warnings $module:ident $hook:ident $results:ident) => { Vec::new() };
    (@warnings $module:ident $results:ident) => { Vec::new() };
    (@load Bytes $module:ident $id:literal $bundle:ident $inputs:ident $entry:ident $path:ident $raw:ident) => {
        $module::parse($inputs.bytes($entry, $raw))
    };
    (@load Host $module:ident $id:literal $bundle:ident $inputs:ident $entry:ident $path:ident $raw:ident) => {{
        let dir = path_dirname($path);
        let result = $module::manifest::nested(
            $id, $inputs.manifest, $entry, &dir, &$raw, $inputs.context, $inputs.request,
        );
        $bundle.runtime_manifest_dir = Some(dir);
        result
    }};
}

use self::checks::{CaptureContext, FailedConnectorParams, make_failed_connector_result};
use self::load::{All, Last, Slot, erase};
use self::model::{ConnectorResult, InputsManifest, InputsManifestEntry, RuntimeManifest};
use self::registry::Connector;
use crate::input::{Bytes, CompanionCheck, Input, ManifestRef, Reader, Reference, enforce};
use archlens_core::connectors::{checks, model};
use archlens_core::js::path_dirname;
use archlens_core::review_bundle::{MeasuredInputs, measured, sides, single};
use indexmap::IndexMap;

archlens_core::with_input_formats!(registry register_formats);

pub use crate::input::TestMappingPayload;

// @topic git-history-parsing
pub fn accepted_history_warnings(loaded: &LoadedInputsBundle) -> Vec<String> {
    Format::GitHistory.accepted_history_warnings(&loaded.results)
}

macro_rules! pack_inputs {
    ($head:ident $raw:ident Head, $($module:ident $field:ident $storage:ident,)+) => {
        /// The review retains head coverage. Keep raw base coverage for base-side queries.
        pub fn from_bundles(
            base: LoadedInputsBundle,
            head: LoadedInputsBundle,
        ) -> (MeasuredInputs, Option<ConnectorResult<$head::Facts>>) {
            let inputs = MeasuredInputs {
                $raw: head.$raw,
                $($field: sides(
                    pack_inputs!(@pack $storage base.$field),
                    pack_inputs!(@pack $storage head.$field),
                ),)+
            };
            (inputs, base.$raw)
        }
    };
    (@pack MeasuredSideResult $items:expr) => { measured($items) };
    (@pack ConnectorResult $item:expr) => { $item.map(single) };
}

archlens_core::with_input_formats!(packing pack_inputs);

#[cfg(test)]
fn is_reserved_kind(kind: &str) -> bool {
    kind == MAPPING || Part::of(kind) == Some(Part::Bundle)
}

/// Reject competing aliases and mixed packaging in declaration order.
fn assert_singleton_groups(entries: &[InputsManifestEntry]) -> Result<(), String> {
    let mut composite = RuntimeGroup::default();
    let mut first_paths = IndexMap::new();
    for entry in entries {
        let path = entry.path.as_str();
        if let Some(part) = Part::of(&entry.kind) {
            composite.check(part, path)?;
        } else if let Some(format) = Format::for_kind(&entry.kind)
            && format.entries() == Entries::Singleton
            && let Some(first) = first_paths.insert(format.descriptor().id, path)
        {
            return Err(format!(
                "Duplicate {} input: {path} (already specified {first})",
                format.descriptor().id
            ));
        }
    }
    Ok(())
}

fn host_refs<'a>(
    runtime: &'a RuntimeManifest,
    base_dir: &'a str,
) -> impl Iterator<Item = ManifestRef<'a>> {
    host::references(runtime)
        .into_iter()
        .map(move |(kind, path, sha256)| ManifestRef {
            base_dir,
            path,
            kind,
            sha256,
            reference: Reference::File,
        })
}

fn input_refs<'a>(
    inputs: &'a InputsManifest,
    base_dir: &'a str,
) -> impl Iterator<Item = ManifestRef<'a>> {
    let flat = host::flat_profile(inputs).is_some();
    inputs.inputs.iter().map(move |entry| {
        let reference = if Part::of(&entry.kind) == Some(Part::Nested) {
            Reference::Explicit
        } else if !flat && Format::for_kind(&entry.kind).is_some_and(Format::needs_host) {
            Reference::Implicit
        } else {
            Reference::File
        };
        ManifestRef {
            base_dir,
            path: &entry.path,
            kind: &entry.kind,
            sha256: Some(&entry.sha256),
            reference,
        }
    })
}

struct PreparedInputs<'a> {
    manifest: &'a InputsManifest,
    context: Option<&'a CaptureContext>,
    request: &'a Reader<'a>,
    mappings: TestMappingPayload,
    companions: Vec<CompanionCheck>,
    flat: bool,
}

impl PreparedInputs<'_> {
    fn remaining(&self) -> impl Iterator<Item = &InputsManifestEntry> {
        self.manifest.inputs.iter().filter(move |entry| {
            entry.kind != MAPPING && (!self.flat || Part::of(&entry.kind).is_none())
        })
    }

    fn bytes(&self, entry: &InputsManifestEntry, raw: Vec<u8>) -> Input<'_> {
        Input {
            context: self.context,
            data: Bytes {
                raw,
                source_path: Some(entry.path.clone()),
                suite: entry
                    .suite
                    .as_deref()
                    .filter(|value| !value.is_empty())
                    .map(str::to_string),
                revision: entry
                    .revision
                    .as_deref()
                    .or(self.manifest.revision.as_deref())
                    .filter(|value| !value.is_empty())
                    .map(str::to_string),
                mappings: &self.mappings,
                companions: &self.companions,
            },
        }
    }
}

impl LoadedInputsBundle {
    fn load_host(
        &mut self,
        manifest: RuntimeManifest,
        base_dir: &str,
        context: Option<&CaptureContext>,
        request: &Reader<'_>,
    ) -> Result<(), String> {
        self.revision = manifest.revision.clone();
        let prepared = host::prepare(
            manifest,
            base_dir,
            &self.manifest_path,
            context,
            None,
            None,
            request,
        )?;
        self.add_host(prepared, base_dir, context)
    }

    fn prepare<'a>(
        &mut self,
        manifest: &'a InputsManifest,
        base_dir: &str,
        context: Option<&'a CaptureContext>,
        request: &'a Reader<'a>,
    ) -> Result<PreparedInputs<'a>, String> {
        self.revision = manifest.revision.clone();
        let (mappings, companions) = read_mappings(manifest, base_dir, context, request)?;
        let flat = host::flat_entry(manifest);
        if let Some(entry) = flat {
            let prepared = host::flat(
                manifest,
                entry,
                base_dir,
                &self.manifest_path,
                context,
                request,
            )?;
            self.add_host(prepared, base_dir, context)?;
        }
        Ok(PreparedInputs {
            manifest,
            context,
            request,
            mappings,
            companions,
            flat: flat.is_some(),
        })
    }
}
