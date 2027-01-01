use std::collections::{HashMap, HashSet};

use archlens_types::Snapshot;
use indexmap::{IndexMap, IndexSet};

use crate::diagram::mermaid::read_mermaid;
use crate::diagram::model::{
    DiagramDoc, MermaidBlock, ResolvedHelperFolds, WorkerCopyPremise, WorkerCopyResult,
};
use crate::glob_set::GlobSet;
use crate::model::{Analysis, ExecutionSnapshot, FileInfo, Location, SourceNode, Unknown};

use super::copies::{Copies, Link, worker_copies};

/// What every links file of one side is checked against.
pub(super) struct Context<'a> {
    analysis: &'a Analysis,
    snapshot: &'a Snapshot,
    execution: Option<&'a ExecutionSnapshot>,
    nodes: HashMap<&'a str, &'a SourceNode>,
    by_name: IndexMap<&'a str, Vec<&'a SourceNode>>,
    files: Vec<&'a FileInfo>,
    copies: Copies<'a>,
    helper_packages: &'a [String],
    helper_files: Vec<(&'a str, GlobSet)>,
    production: HashSet<&'a str>,
    unresolved: Vec<&'a Unknown>,
}

pub(super) struct ContextInput<'a> {
    pub(super) analysis: &'a Analysis,
    pub(super) snapshot: &'a Snapshot,
    pub(super) execution: Option<&'a ExecutionSnapshot>,
    pub(super) by_name: IndexMap<&'a str, Vec<&'a SourceNode>>,
    pub(super) files: Vec<&'a FileInfo>,
    pub(super) code: &'a IndexSet<&'a str>,
    pub(super) generated: &'a HashSet<&'a str>,
    pub(super) worker_copy_premises: &'a [WorkerCopyPremise],
    pub(super) helper_folds: &'a ResolvedHelperFolds,
}

impl<'a> Context<'a> {
    pub(super) fn new(input: ContextInput<'a>) -> Result<Self, String> {
        let ContextInput {
            analysis,
            snapshot,
            execution,
            by_name,
            files,
            code,
            generated,
            worker_copy_premises,
            helper_folds,
        } = input;
        let nodes = analysis.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        let copies = worker_copies(worker_copy_premises, code, generated);
        let helper_files = helper_folds
            .files
            .iter()
            .map(|pattern| {
                GlobSet::new(std::slice::from_ref(pattern)).map(|set| (pattern.as_str(), set))
            })
            .collect::<Result<_, _>>()?;
        let production = files
            .iter()
            .filter(|f| !f.test && !f.generated)
            .map(|f| f.path.as_str())
            .collect();
        let unresolved = analysis
            .unknowns
            .iter()
            .filter(|u| u.kind == "unresolved-call")
            .collect();
        Ok(Self {
            analysis,
            snapshot,
            execution,
            nodes,
            by_name,
            files,
            copies,
            helper_packages: &helper_folds.packages,
            helper_files,
            production,
            unresolved,
        })
    }

    pub(super) fn analysis(&self) -> &'a Analysis {
        self.analysis
    }

    pub(super) fn snapshot(&self) -> &'a Snapshot {
        self.snapshot
    }

    pub(super) fn execution(&self) -> Option<&'a ExecutionSnapshot> {
        self.execution
    }

    pub(super) fn nodes(&self) -> &HashMap<&'a str, &'a SourceNode> {
        &self.nodes
    }

    pub(super) fn by_name(&self) -> &IndexMap<&'a str, Vec<&'a SourceNode>> {
        &self.by_name
    }

    pub(super) fn files(&self) -> &[&'a FileInfo] {
        &self.files
    }

    pub(super) fn helper_packages(&self) -> &[String] {
        self.helper_packages
    }

    pub(super) fn helper_files(&self) -> &[(&'a str, GlobSet)] {
        &self.helper_files
    }

    pub(super) fn is_production(&self, file: &str) -> bool {
        self.production.contains(file)
    }

    pub(super) fn copy_source(&self, file: &str) -> Option<&'a str> {
        self.copies.source(file)
    }

    pub(super) fn copy_is_unmapped(&self, file: &str) -> bool {
        self.copies.is_unmapped(file)
    }

    pub(super) fn unresolved(&self) -> &[&'a Unknown] {
        &self.unresolved
    }

    pub(super) fn into_worker_copy_results(self) -> Vec<WorkerCopyResult> {
        self.copies.into_results()
    }
}

pub(super) fn choose_block(
    ctx: &Context,
    path: Option<&str>,
    block: Option<u32>,
    problems: &mut Vec<String>,
) -> Option<(MermaidBlock, DiagramDoc)> {
    let path = path?;
    let Some(text) = ctx.snapshot().files.get(path) else {
        problems.push(format!("Diagram document {path} is not in the capture"));
        return None;
    };
    let mut blocks = read_mermaid(text);
    let flowcharts: Vec<usize> = (0..blocks.len())
        .filter(|&i| blocks[i].direction.is_some())
        .collect();
    let index = block.map_or_else(
        || flowcharts.first().map_or(0, |&i| i + 1),
        |block| block as usize,
    );
    if block.is_none() && flowcharts.len() > 1 {
        problems.push(format!(
            "{} flowchart blocks in {path}; read block {index}; set block to choose",
            flowcharts.len()
        ));
    }
    if (1..=blocks.len()).contains(&index)
        && let Some(direction) = blocks[index - 1].direction.clone()
    {
        let chosen = blocks.swap_remove(index - 1);
        let doc = DiagramDoc {
            path: path.to_string(),
            block: index as u32,
            line: chosen.line,
            direction,
        };
        return Some((chosen, doc));
    }
    problems.push(match block {
        Some(block) => format!("Block {block} of {path} is not a graph/flowchart block"),
        None => format!("No flowchart block in {path}"),
    });
    None
}

/// A declaration that a `declarations` box claims.
pub(super) struct Declared<'a> {
    node: &'a SourceNode,
    name: String,
    owner: String,
}

impl<'a> Declared<'a> {
    pub(super) fn new(node: &'a SourceNode, name: String, owner: String) -> Self {
        Self { node, name, owner }
    }

    pub(super) fn node(&self) -> &'a SourceNode {
        self.node
    }

    pub(super) fn name(&self) -> &str {
        &self.name
    }

    pub(super) fn owner(&self) -> &str {
        &self.owner
    }

    pub(super) fn contains(
        &self,
        file: &str,
        line: u32,
        start: Option<u32>,
        end: Option<u32>,
    ) -> bool {
        let own = &self.node.location;
        if self.node.file != file {
            return false;
        }
        match (own.start, own.end, start) {
            (Some(from), Some(to), Some(start)) => {
                start >= from && start < to && end.is_none_or(|end| end <= to)
            }
            _ => line >= own.line && line <= own.end_line,
        }
    }
}

/// The boxes whose claimed declarations hold `location`, in the order claimed.
pub(super) fn declaration_owners<'a>(
    declared: &'a [Declared],
    location: &Location,
    qualified_name: Option<&str>,
) -> IndexSet<&'a str> {
    let qualified_name = qualified_name.filter(|n| !n.is_empty());
    declared
        .iter()
        .filter(|d| {
            d.contains(&location.file, location.line, location.start, location.end)
                && qualified_name.is_none_or(|n| within(n, d.name()))
        })
        .map(|d| d.owner())
        .collect()
}

/// `name`, or a member of it.
pub(super) fn within(name: &str, outer: &str) -> bool {
    name.strip_prefix(outer)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
}

fn only<'a>(owners: &IndexSet<&'a str>) -> Option<&'a str> {
    (owners.len() == 1).then(|| owners[0])
}

/// Which box a declaration or a file belongs to.
pub(super) struct Assignment<'a, 'c> {
    ctx: &'c Context<'a>,
    declared: Vec<Declared<'a>>,
    file_box: HashMap<&'a str, String>,
    package_box: HashMap<String, String>,
    memo: HashMap<&'a str, (Option<String>, bool)>,
}

impl<'a, 'c> Assignment<'a, 'c> {
    pub(super) fn new(
        ctx: &'c Context<'a>,
        declared: Vec<Declared<'a>>,
        file_box: HashMap<&'a str, String>,
        package_box: HashMap<String, String>,
    ) -> Self {
        Self {
            ctx,
            declared,
            file_box,
            package_box,
            memo: HashMap::new(),
        }
    }

    pub(super) fn context(&self) -> &'c Context<'a> {
        self.ctx
    }

    pub(super) fn declared(&self) -> &[Declared<'a>] {
        &self.declared
    }

    pub(super) fn file_box(&self) -> &HashMap<&'a str, String> {
        &self.file_box
    }

    /// The box of a node, and whether it got there through a generated copy.
    pub(super) fn box_of(&mut self, n: &'a SourceNode) -> (Option<String>, bool) {
        if let Some(hit) = self.memo.get(n.id.as_str()) {
            return hit.clone();
        }
        let copied = self.ctx.copy_source(n.file.as_str());
        let owners = declaration_owners(&self.declared, &n.location, Some(&n.qualified_name));
        let hit = if n.kind == "package" {
            let owner = n
                .package_name
                .as_ref()
                .and_then(|p| self.package_box.get(p));
            (owner.cloned(), false)
        } else if self.ctx.copy_is_unmapped(n.file.as_str()) {
            (None, false)
        } else if !owners.is_empty() {
            (only(&owners).map(str::to_string), false)
        } else {
            let file = copied.unwrap_or(&n.file);
            (self.file_box.get(file).cloned(), copied.is_some())
        };
        self.memo.insert(&n.id, hit.clone());
        hit
    }

    /// The box holding a source position of `resolved`, the file behind `location.file`.
    pub(super) fn box_at(&self, location: &Location, resolved: &str) -> Option<String> {
        let owners = declaration_owners(&self.declared, location, None);
        if owners.is_empty() {
            self.file_box.get(resolved).cloned()
        } else {
            only(&owners).map(str::to_string)
        }
    }
}

pub(super) type Pairs<'a> = IndexMap<(String, String), Vec<Link<'a>>>;

pub(super) fn between<'p, 'a>(pairs: &'p Pairs<'a>, from: &str, to: &str) -> Vec<&'p Link<'a>> {
    pairs
        .get(&(from.to_string(), to.to_string()))
        .map(|links| links.iter().collect())
        .unwrap_or_default()
}
