use super::Part;
use archlens_core::util::slash;
use indexmap::IndexSet;

fn normalize_manifest_path(value: &str) -> String {
    let value = slash(value);
    let mut out = String::with_capacity(value.len());
    for c in value.strip_prefix("./").unwrap_or(&value).chars() {
        if c != '/' || !out.ends_with('/') {
            out.push(c);
        }
    }
    out
}

fn duplicate(path: &str, first: &str) -> String {
    format!("Duplicate runtime input: {path} (already specified {first})")
}

fn combined(path: &str, other: &str) -> String {
    format!("Duplicate runtime input: {path} cannot be combined with {other}")
}

#[derive(Default)]
pub(in crate::formats) struct RuntimeGroup<'a> {
    manifest: Option<&'a str>,
    first_flat: Option<&'a str>,
    cpu_profile: Option<&'a str>,
    v8_coverage: Option<&'a str>,
    bundles: IndexSet<String>,
    source_maps: IndexSet<String>,
}

impl<'a> RuntimeGroup<'a> {
    pub(in crate::formats) fn check(&mut self, part: Part, path: &'a str) -> Result<(), String> {
        if part != Part::Nested {
            if let Some(other) = self.manifest {
                return Err(combined(path, other));
            }
            self.first_flat.get_or_insert(path);
        }
        match part {
            Part::Nested => {
                if let Some(first) = self.manifest.replace(path) {
                    return Err(duplicate(path, first));
                }
                if let Some(other) = self.first_flat {
                    return Err(combined(path, other));
                }
            }
            Part::Profile | Part::Coverage => {
                let slot = if part == Part::Profile {
                    &mut self.cpu_profile
                } else {
                    &mut self.v8_coverage
                };
                if let Some(first) = slot.replace(path) {
                    return Err(duplicate(path, first));
                }
            }
            Part::Bundle | Part::Map => {
                let (paths, label) = if part == Part::Bundle {
                    (&mut self.bundles, "bundle")
                } else {
                    (&mut self.source_maps, "source-map")
                };
                if !paths.insert(normalize_manifest_path(path)) {
                    return Err(format!(
                        "Duplicate runtime input: {path} (duplicate {label} path)"
                    ));
                }
            }
        }
        Ok(())
    }
}
