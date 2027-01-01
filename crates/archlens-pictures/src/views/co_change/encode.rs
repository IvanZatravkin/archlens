use crate::encode::{flag, revision, sorted_by};
use crate::facts::cmp_ci;
use crate::model::CardBundle;
use archlens_core::js::number_to_string;
use indexmap::IndexMap;
use std::collections::HashMap;

use super::types::CoChangeFacts;

/// Folder to cluster id, `K01` onwards in picture order.
fn cluster_ids(facts: &CoChangeFacts) -> HashMap<&str, String> {
    let mut ids = HashMap::new();
    for (i, cluster) in facts.clusters.iter().enumerate() {
        for folder in &cluster.folders {
            ids.insert(folder.as_str(), format!("K{:02}", i + 1));
        }
    }
    ids
}

pub fn encode_co_change_text(facts: &CoChangeFacts) -> String {
    let folders = sorted_by(&facts.folders, |a, b| cmp_ci(&a.label, &b.label));
    let pairs = sorted_by(&facts.pairs, |a, b| {
        cmp_ci(&a.a, &b.a).then_with(|| cmp_ci(&a.b, &b.b))
    });
    let cluster_of = cluster_ids(facts);
    let head_rev = revision(facts.head_revision.as_deref(), "head", 9);
    let mut lines = vec![
        format!(
            "# Co-change folders ({} first-parent commits, renames chained to head {head_rev}): {} depth-{} production folders and {} folder pairs with cochange >= 1.",
            facts.commits_count,
            folders.len(),
            facts.folder_depth,
            pairs.len(),
        ),
        format!(
            "# Rows are tab-separated: `folder\\tFOLDER\\tACTIVE_COMMITS\\tCLUSTER` then `pair\\tFOLDER_A\\tFOLDER_B\\tCOCHANGE\\tRUNTIME_LINK` (CLUSTER: K01.. in picture order at Jaccard distance <= {}, - = in no multi-folder cluster; framed unlinked pairs: cochange >= {} with RUNTIME_LINK=0).",
            number_to_string(facts.cluster_cutoff),
            facts.coral_min_commits,
        ),
    ];
    for r in folders {
        let cluster = cluster_of.get(r.label.as_str()).map_or("-", String::as_str);
        lines.push(format!(
            "folder\t{}\t{}\t{cluster}",
            r.label, r.active_commits
        ));
    }
    for p in pairs {
        lines.push(format!(
            "pair\t{}\t{}\t{}\t{}",
            p.a,
            p.b,
            p.cochange,
            flag(p.runtime_link)
        ));
    }
    lines.join("\n") + "\n"
}

pub fn encode_co_change_cards(facts: &CoChangeFacts) -> CardBundle {
    let folders = sorted_by(&facts.folders, |a, b| cmp_ci(&a.label, &b.label));
    let cluster_of = cluster_ids(facts);
    let members: HashMap<String, Vec<&str>> = facts
        .clusters
        .iter()
        .enumerate()
        .map(|(i, cluster)| {
            let mut names: Vec<&str> = cluster.folders.iter().map(String::as_str).collect();
            names.sort_by(|a, b| cmp_ci(a, b));
            (format!("K{:02}", i + 1), names)
        })
        .collect();
    // Partner, co-changes, runtime link and coral.
    let mut by_folder: HashMap<&str, Vec<(&str, u64, bool, bool)>> = folders
        .iter()
        .map(|r| (r.label.as_str(), Vec::new()))
        .collect();
    for p in &facts.pairs {
        if let Some(list) = by_folder.get_mut(p.a.as_str()) {
            list.push((&p.b, p.cochange, p.runtime_link, p.coral));
        }
        if let Some(list) = by_folder.get_mut(p.b.as_str()) {
            list.push((&p.a, p.cochange, p.runtime_link, p.coral));
        }
    }
    let mut index = vec![format!(
        "# V1 folder cards ({} folders). Open cards/<folder>.txt for exact active_commits and partners.",
        folders.len(),
    )];
    let mut cards = IndexMap::new();
    for r in folders {
        let name = &r.label;
        index.push(format!("cards/{name}.txt\t{name}"));
        let mut partners = by_folder.get(name.as_str()).cloned().unwrap_or_default();
        partners.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| cmp_ci(a.0, b.0)));
        let coral_n = partners.iter().filter(|q| q.3).count();
        let cluster = cluster_of.get(name.as_str());
        let member_list = cluster
            .and_then(|id| members.get(id))
            .map_or_else(String::new, |names| names.join(","));
        let mut lines = vec![format!(
            "folder={name} active_commits={} commits_window={} coral_min_commits={} partners={} coral_partners={coral_n} cluster={} cluster_members={member_list}",
            r.active_commits,
            facts.commits_count,
            facts.coral_min_commits,
            partners.len(),
            cluster.map_or("-", String::as_str),
        )];
        for (partner, cochange, runtime_link, coral) in partners {
            lines.push(format!(
                "partner\t{partner}\tcochange={cochange}\truntime_link={}\tcoral={}",
                flag(runtime_link),
                flag(coral)
            ));
        }
        cards.insert(name.clone(), lines.join("\n") + "\n");
    }
    CardBundle {
        index: index.join("\n") + "\n",
        cards,
    }
}
