//! arch-engine `tree-sitter/python/roots`: where a module path leads among the captured files.

use std::collections::HashSet;

#[derive(Clone)]
pub(super) enum Target {
    Module {
        file: String,
        is_package: bool,
        script_folder: bool,
    },
    Namespace {
        dir: String,
        script_folder: bool,
    },
    External {
        specifier: String,
    },
    Ambiguous {
        candidate_count: usize,
        detail: String,
    },
    Unresolved {
        detail: String,
    },
}

impl Target {
    pub(super) fn is_local(&self) -> bool {
        matches!(self, Self::Module { .. } | Self::Namespace { .. })
    }

    pub(super) fn in_script_folder(&self) -> bool {
        matches!(
            self,
            Self::Module {
                script_folder: true,
                ..
            } | Self::Namespace {
                script_folder: true,
                ..
            }
        )
    }

    pub(super) fn mark_script_folder(&mut self) {
        if let Self::Module { script_folder, .. } | Self::Namespace { script_folder, .. } = self {
            *script_folder = true;
        }
    }
}

fn join(head: &str, tail: &str) -> String {
    match (head.is_empty(), tail.is_empty()) {
        (true, _) => tail.to_string(),
        (_, true) => head.to_string(),
        _ => format!("{head}/{tail}"),
    }
}

fn directories(file: &str) -> Vec<&str> {
    let mut segments: Vec<&str> = file.split('/').collect();
    segments.pop();
    segments
}

pub(super) struct PathIndex<'a> {
    files: HashSet<&'a str>,
    python_directories: HashSet<String>,
    sorted: Vec<&'a str>,
    roots: Vec<String>,
}

impl<'a> PathIndex<'a> {
    pub(super) fn new(paths: impl Iterator<Item = &'a str>) -> Self {
        let mut sorted: Vec<&str> = paths.collect();
        sorted.sort_by(|a, b| archlens_engine::utf16_cmp(a, b));
        let mut python_directories = HashSet::new();
        for file in sorted.iter().filter(|file| file.ends_with(".py")) {
            python_directories.insert(String::new());
            let mut directory = String::new();
            for segment in directories(file) {
                directory = join(&directory, segment);
                python_directories.insert(directory.clone());
            }
        }
        let mut roots = vec![String::new()];
        if sorted.iter().any(|file| file.starts_with("src/")) {
            roots.push("src".to_string());
        }
        Self {
            files: sorted.iter().copied().collect(),
            python_directories,
            sorted,
            roots,
        }
    }

    fn target_at(&self, path: &str) -> Option<Target> {
        let module = |file: String, is_package| Target::Module {
            file,
            is_package,
            script_folder: false,
        };
        let init = join(path, "__init__.py");
        if self.files.contains(init.as_str()) {
            return Some(module(init, true));
        }
        let file = format!("{path}.py");
        if !path.is_empty() && self.files.contains(file.as_str()) {
            return Some(module(file, false));
        }
        self.python_directories
            .contains(path)
            .then(|| Target::Namespace {
                dir: path.to_string(),
                script_folder: false,
            })
    }

    fn target_under(&self, root: &str, segments: &[&str]) -> Option<Target> {
        let mut path = root.to_string();
        let mut target = None;
        for (index, segment) in segments.iter().enumerate() {
            path = join(&path, segment);
            let found = self.target_at(&path)?;
            let plain_module = matches!(
                found,
                Target::Module {
                    is_package: false,
                    ..
                }
            );
            if index + 1 < segments.len() && plain_module {
                return None;
            }
            target = Some(found);
        }
        target.or_else(|| self.target_at(root))
    }

    /// A file that provides `head` somewhere no root reaches.
    fn out_of_root_hint(&self, head: &str, roots: &[&str]) -> Option<&'a str> {
        let file_name = format!("/{head}.py");
        self.sorted.iter().copied().find(|file| {
            let candidate = file.ends_with(&file_name)
                || (file.ends_with(".py") && file.split('/').any(|part| part == head));
            candidate
                && !roots.iter().any(|root| {
                    let prefix = join(root, head);
                    file.strip_prefix(prefix.as_str())
                        .is_some_and(|rest| rest == ".py" || rest.starts_with('/'))
                })
        })
    }

    /// The folder of a file that runs as a script: one with no `__init__.py` above it.
    fn script_folder(&self, file: &str) -> Option<String> {
        let segments = directories(file);
        let packaged = (0..=segments.len()).any(|length| {
            let init = join(&segments[..length].join("/"), "__init__.py");
            self.files.contains(init.as_str())
        });
        (!packaged).then(|| segments.join("/"))
    }

    pub(super) fn resolve(&self, dots: usize, module_path: &str, from: &str) -> Target {
        let segments: Vec<&str> = module_path.split('.').filter(|s| !s.is_empty()).collect();
        if dots > 0 {
            let mut base = directories(from);
            for _ in 1..dots {
                if base.pop().is_none() {
                    return Target::Unresolved {
                        detail: "relative import escapes repository root".to_string(),
                    };
                }
            }
            base.extend(&segments);
            return self
                .target_under("", &base)
                .unwrap_or_else(|| Target::Unresolved {
                    detail: format!("relative import '{module_path}' from '{from}' was not found"),
                });
        }
        let script_folder = self.script_folder(from);
        let mut roots: Vec<&str> = self.roots.iter().map(String::as_str).collect();
        if let Some(folder) = script_folder.as_deref()
            && !roots.contains(&folder)
        {
            roots.push(folder);
        }
        let mut matches: Vec<Target> = roots
            .iter()
            .filter_map(|root| {
                let mut target = self.target_under(root, &segments)?;
                if script_folder.as_deref() == Some(*root) {
                    target.mark_script_folder();
                }
                Some(target)
            })
            .collect();
        if matches.len() > 1 {
            return Target::Ambiguous {
                candidate_count: matches.len(),
                detail: format!("module '{module_path}' matches {} roots", matches.len()),
            };
        }
        if let Some(only) = matches.pop() {
            return only;
        }
        let head = segments.first().copied().unwrap_or(module_path);
        if let Some(hint) = self.out_of_root_hint(head, &roots) {
            let names: Vec<&str> = roots
                .iter()
                .map(|root| if root.is_empty() { "." } else { root })
                .collect();
            return Target::Unresolved {
                detail: format!(
                    "module '{head}' exists at '{hint}' outside roots [{}]",
                    names.join(", ")
                ),
            };
        }
        Target::External {
            specifier: module_path.to_string(),
        }
    }
}
