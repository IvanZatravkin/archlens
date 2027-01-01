//! Mirrors the rename chaining of `src/workspace/history.ts`.

use std::collections::HashMap;

use crate::workspace::model::{ActivityFile, ChangeEvent, HistoryData};

// @topic cochange-statistics
/// Names every file by its path at the newest commit. Only renames Git detected per commit are
/// followed; a re-added path starts a new file.
pub fn chain_renames(history: &HistoryData) -> HistoryData {
    let mut forward: HashMap<String, String> = HashMap::new();
    let mut events: Vec<ChangeEvent> = history.events.clone();
    for (event, original) in events.iter_mut().zip(&history.events).rev() {
        event.files = original
            .files
            .iter()
            .map(|file| {
                let path = forward.get(&file.path).unwrap_or(&file.path).clone();
                ActivityFile {
                    recorded_path: (path != file.path).then(|| file.path.clone()),
                    path,
                    previous_path: None,
                    added: file.added,
                    removed: file.removed,
                    status: file.status.clone(),
                }
            })
            .collect();
        for file in &original.files {
            if file.status == "added" || file.status == "renamed" {
                forward.remove(&file.path);
            }
        }
        for (file, renamed) in original.files.iter().zip(&event.files) {
            if let Some(previous) = file.previous_path.as_ref().filter(|p| !p.is_empty()) {
                forward.insert(previous.clone(), renamed.path.clone());
            }
        }
    }
    HistoryData {
        events,
        ..history.clone()
    }
}
