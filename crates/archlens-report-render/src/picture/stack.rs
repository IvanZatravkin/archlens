use std::collections::HashMap;

use indexmap::IndexMap;

use super::geometry::Rect;
use super::labels::{block_height, bundle_blocks, label_blocks, visible_proof};
use super::sizing::{Link, PreparedLayout, has_port};

enum GapLabel {
    Call(usize),
    Bundle(usize),
}

struct GapItem {
    id: String,
    down: bool,
    height: f64,
    turn: bool,
    label: GapLabel,
}

pub(super) struct StackPlan {
    pub(super) call_stack: Vec<f64>,
    pub(super) bundle_stack: Vec<f64>,
    pub(super) down_corridor: HashMap<isize, f64>,
    pub(super) up_corridor: HashMap<isize, f64>,
    pub(super) down_used: HashMap<isize, f64>,
    pub(super) up_used: HashMap<isize, f64>,
    pub(super) gap_need: HashMap<isize, f64>,
}

impl StackPlan {
    pub(super) fn preferred(&self, down: bool, from: Rect, gap: isize, stacked: f64) -> f64 {
        if down {
            from.y + from.h + self.down_corridor.get(&gap).copied().unwrap_or(0.0) + stacked
        } else {
            let corridor = self.up_corridor.get(&gap).copied().filter(|&c| c != 0.0);
            from.y - corridor.unwrap_or(6.0) - stacked
        }
    }
}

pub(super) fn call_label_w(prepared: &PreparedLayout<'_>, box_index: usize) -> f64 {
    ((prepared.sizing.boxes[box_index].box_w / 2.0).floor() - 18.0).max(80.0)
}

pub(super) fn is_down(from: usize, to: usize) -> bool {
    to > from
}

pub(super) fn gap_of(from: usize, to: usize) -> isize {
    from as isize - if is_down(from, to) { 0 } else { 1 }
}

fn call_height(prepared: &PreparedLayout<'_>, link: Link<'_>) -> f64 {
    let extra = if visible_proof(link.arrow).is_some() {
        20.0
    } else {
        0.0
    };
    block_height(&label_blocks(
        link,
        call_label_w(prepared, link.from),
        &prepared.sizing,
    )) + extra
}

fn collect_gap_items(prepared: &PreparedLayout<'_>) -> IndexMap<isize, Vec<GapItem>> {
    let mut gaps: IndexMap<isize, Vec<GapItem>> = IndexMap::new();
    for (index, &link) in prepared.calls.iter().enumerate() {
        gaps.entry(gap_of(link.from, link.to))
            .or_default()
            .push(GapItem {
                id: link.arrow.id.clone(),
                down: is_down(link.from, link.to),
                height: call_height(prepared, link),
                turn: has_port(prepared, link),
                label: GapLabel::Call(index),
            });
    }
    for (index, bundle) in prepared.call_bundles.iter().enumerate() {
        gaps.entry(gap_of(bundle.from, bundle.to))
            .or_default()
            .push(GapItem {
                id: format!("bundle:{}", bundle.summary.id),
                down: is_down(bundle.from, bundle.to),
                height: block_height(&bundle_blocks(
                    bundle,
                    call_label_w(prepared, bundle.from),
                    &prepared.sizing,
                )) + 12.0,
                turn: super::sizing::ends_on_input(prepared, bundle),
                label: GapLabel::Bundle(index),
            });
    }
    gaps
}

fn corridor(group: &[GapItem], down: bool) -> f64 {
    let turns = group
        .iter()
        .filter(|item| item.down == down && item.turn)
        .count();
    if turns > 0 {
        10.0 + (turns - 1) as f64 * 14.0 + 16.0
    } else {
        0.0
    }
}

fn stack_gap_items(
    prepared: &PreparedLayout<'_>,
    gaps: &IndexMap<isize, Vec<GapItem>>,
) -> StackPlan {
    // Downward: label height stacked above and including this one; upward: stacked below this one.
    let mut call_stack = vec![0.0; prepared.calls.len()];
    let mut stacked: HashMap<&str, f64> = HashMap::new();
    let mut down_corridor = HashMap::new();
    let mut up_corridor = HashMap::new();
    let mut down_used = HashMap::new();
    let mut up_used = HashMap::new();
    let mut gap_need = HashMap::new();
    for (&gap, group) in gaps {
        let down_turn = corridor(group, true);
        let up_turn = corridor(group, false);
        down_corridor.insert(gap, down_turn);
        up_corridor.insert(gap, up_turn);
        let mut down = 0.0;
        for item in group.iter().filter(|item| item.down) {
            down += item.height;
            stacked.insert(item.id.as_str(), down);
        }
        let mut up = 0.0;
        for item in group.iter().rev().filter(|item| !item.down) {
            stacked.insert(item.id.as_str(), up);
            up += item.height;
        }
        let at = |index: isize| {
            usize::try_from(index)
                .ok()
                .and_then(|index| prepared.sizing.boxes.get(index))
        };
        let badge_clear = match at(gap + 1) {
            Some(lower)
                if at(gap).map(|placed| placed.lane) == Some(lower.lane)
                    && lower.element.marker.is_some() =>
            {
                8.0
            }
            _ => 0.0,
        };
        down_used.insert(gap, down_turn + down);
        up_used.insert(gap, up_turn + up + badge_clear);
        gap_need.insert(
            gap,
            (down_turn + up_turn + down + up + 14.0 + badge_clear).ceil(),
        );
    }
    let mut bundle_stack = vec![0.0; prepared.call_bundles.len()];
    for item in gaps.values().flatten() {
        let value = stacked[item.id.as_str()];
        match item.label {
            GapLabel::Call(index) => call_stack[index] = value,
            GapLabel::Bundle(index) => bundle_stack[index] = value,
        }
    }
    StackPlan {
        call_stack,
        bundle_stack,
        down_corridor,
        up_corridor,
        down_used,
        up_used,
        gap_need,
    }
}

pub(super) fn plan_stack(prepared: &PreparedLayout<'_>) -> StackPlan {
    // A call's label sits in the gap beside its source box: below it going down, above it going up.
    // Labels sharing a gap stack there (downward ones from the top, upward ones from the bottom), so
    // the gap holds all of them.
    let gaps = collect_gap_items(prepared);
    stack_gap_items(prepared, &gaps)
}
