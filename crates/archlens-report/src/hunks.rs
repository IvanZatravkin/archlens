//! Port of `src/report/hunks.ts` and `src/atlas/source-diff.ts`.

use std::rc::Rc;

use archlens_report_model::records::Hunk;

/// Myers edit-script bound: beyond it the whole files are shown as removal plus addition.
const MAX_EDIT_LENGTH: usize = 5000;

// @topic line-diffing
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hunks {
    pub hunks: Vec<Hunk>,
    /// The inputs were too large for a line diff, so the hunk covers the whole change.
    pub coarse: bool,
}

// @topic line-diffing
/// Lines as git counts them: a final newline ends the last line rather than starting an empty one.
pub fn source_lines(text: Option<&str>) -> Vec<&str> {
    text.map_or_else(Vec::new, |text| text.lines().collect())
}

// @topic line-diffing
pub fn hunks_between(before: Option<&str>, after: Option<&str>) -> Hunks {
    let a = source_lines(before);
    let b = source_lines(after);
    let (changed_a, changed_b, coarse) = changed_lines_of(&a, &b);
    let mut hunks: Vec<Hunk> = Vec::new();
    let (mut i, mut j) = (0, 0);
    let mut open = false;
    while i < a.len() || j < b.len() {
        let (removed, added) = (changed_a[i], !changed_a[i] && changed_b[j]);
        if !removed && !added {
            open = false;
            i += 1;
            j += 1;
            continue;
        }
        if !open {
            // `i` and `j` count the lines consumed, which is the number of the last one.
            hunks.push(Hunk {
                old: [i as u32, 0],
                new: [j as u32, 0],
                added: Vec::new(),
                deleted: Vec::new(),
            });
            open = true;
        }
        let hunk = hunks.last_mut().expect("a hunk is open");
        if removed {
            i += 1;
            if hunk.deleted.is_empty() {
                hunk.old[0] = i as u32;
            }
            hunk.deleted.push(i as u32);
            hunk.old[1] += 1;
        } else {
            j += 1;
            if hunk.added.is_empty() {
                hunk.new[0] = j as u32;
            }
            hunk.added.push(j as u32);
            hunk.new[1] += 1;
        }
    }
    Hunks { hunks, coarse }
}

/// The changed flags of each side, each with a trailing `false` sentinel, and whether the diff gave up.
fn changed_lines_of(a: &[&str], b: &[&str]) -> (Vec<bool>, Vec<bool>, bool) {
    let mut changed_a = vec![false; a.len() + 1];
    let mut changed_b = vec![false; b.len() + 1];
    let Some(changes) = myers(a, b) else {
        changed_a[..a.len()].fill(true);
        changed_b[..b.len()].fill(true);
        return (changed_a, changed_b, true);
    };
    let (mut i, mut j) = (0, 0);
    for change in changes {
        if change.removed {
            changed_a[i..i + change.count].fill(true);
        }
        if change.added {
            changed_b[j..j + change.count].fill(true);
        }
        if !change.added {
            i += change.count;
        }
        if !change.removed {
            j += change.count;
        }
    }
    slide_runs(a, &mut changed_a, &changed_b);
    slide_runs(b, &mut changed_b, &changed_a);
    (changed_a, changed_b, false)
}

struct Change {
    count: usize,
    added: bool,
    removed: bool,
    previous: Option<Rc<Change>>,
}

#[derive(Clone)]
struct Path {
    old_pos: isize,
    last: Option<Rc<Change>>,
}

impl Path {
    fn step(&self, added: bool, removed: bool) -> Path {
        let (count, previous) = match &self.last {
            Some(last) if last.added == added && last.removed == removed => {
                (last.count + 1, last.previous.clone())
            }
            last => (1, last.clone()),
        };
        Path {
            old_pos: self.old_pos + isize::from(removed),
            last: Some(Rc::new(Change {
                count,
                added,
                removed,
                previous,
            })),
        }
    }

    /// Follows equal lines along `diagonal` and returns the new side's position.
    fn extract_common(&mut self, a: &[&str], b: &[&str], diagonal: isize) -> isize {
        let mut old_pos = self.old_pos;
        let mut new_pos = old_pos - diagonal;
        let mut count = 0;
        while new_pos + 1 < b.len() as isize
            && old_pos + 1 < a.len() as isize
            && a[(old_pos + 1) as usize] == b[(new_pos + 1) as usize]
        {
            new_pos += 1;
            old_pos += 1;
            count += 1;
        }
        if count > 0 {
            self.last = Some(Rc::new(Change {
                count,
                added: false,
                removed: false,
                previous: self.last.take(),
            }));
        }
        self.old_pos = old_pos;
        new_pos
    }
}

/// jsdiff 9's `diffArrays`: the runs in order, or `None` past [`MAX_EDIT_LENGTH`]. The order in
/// which diagonals are visited and pruned decides which of several minimal scripts is chosen.
fn myers(a: &[&str], b: &[&str]) -> Option<Vec<Change>> {
    let (old_len, new_len) = (a.len() as isize, b.len() as isize);
    let max = (a.len() + b.len()).min(MAX_EDIT_LENGTH) as isize;
    // Indexed by diagonal, offset so that `-max - 1 ..= max + 1` is in range.
    let offset = max + 1;
    let index = |diagonal: isize| (diagonal + offset) as usize;
    let mut best: Vec<Option<Path>> = vec![None; (2 * max + 3) as usize];
    let mut seed = Path {
        old_pos: -1,
        last: None,
    };
    let new_pos = seed.extract_common(a, b, 0);
    if seed.old_pos + 1 >= old_len && new_pos + 1 >= new_len {
        return Some(runs(seed));
    }
    best[index(0)] = Some(seed);
    let (mut low, mut high) = (isize::MIN, isize::MAX);
    for edit_length in 1..=max {
        let mut diagonal = low.max(-edit_length);
        while diagonal <= high.min(edit_length) {
            let remove = best[index(diagonal - 1)].take();
            let add = best[index(diagonal + 1)].as_ref();
            let can_add = add.filter(|path| (0..new_len).contains(&(path.old_pos - diagonal)));
            let can_remove = remove.as_ref().filter(|path| path.old_pos + 1 < old_len);
            let mut path = match (can_add, can_remove) {
                (None, None) => {
                    best[index(diagonal)] = None;
                    diagonal += 2;
                    continue;
                }
                (Some(add), None) => add.step(true, false),
                (Some(add), Some(remove)) if remove.old_pos < add.old_pos => add.step(true, false),
                (_, Some(remove)) => remove.step(false, true),
            };
            let new_pos = path.extract_common(a, b, diagonal);
            if path.old_pos + 1 >= old_len && new_pos + 1 >= new_len {
                return Some(runs(path));
            }
            if path.old_pos + 1 >= old_len {
                high = high.min(diagonal - 1);
            }
            if new_pos + 1 >= new_len {
                low = low.max(diagonal + 1);
            }
            best[index(diagonal)] = Some(path);
            diagonal += 2;
        }
    }
    None
}

fn runs(path: Path) -> Vec<Change> {
    let mut runs = Vec::new();
    let mut next = path.last;
    while let Some(change) = next {
        runs.push(Change {
            count: change.count,
            added: change.added,
            removed: change.removed,
            previous: None,
        });
        next = change.previous.clone();
    }
    runs.reverse();
    runs
}

/// Moves each maximal run of changed lines on one side to another position with the same edit: a run
/// can shift by one line when the line it uncovers equals the line it covers. Runs go up as far as
/// possible, then down as far as possible, merging with runs they touch; the run then stays at the
/// lowest position facing changed lines on the other side, if one was passed after the last merge.
/// `changed` and `other` carry a trailing `false` sentinel.
fn slide_runs(lines: &[&str], changed: &mut [bool], other: &[bool]) {
    let n = lines.len();
    // facing[u]: whether the other side has changed lines just before its u-th unchanged line
    let mut facing = vec![false];
    for &is_changed in &other[..other.len() - 1] {
        if is_changed {
            *facing.last_mut().expect("never empty") = true;
        } else {
            facing.push(false);
        }
    }
    let (mut i, mut u) = (0, 0);
    while i < n {
        if !changed[i] {
            i += 1;
            u += 1;
            continue;
        }
        let (mut s, mut e) = (i, i);
        while changed[e] {
            e += 1;
        }
        while s > 0 && !changed[s - 1] && lines[s - 1] == lines[e - 1] {
            s -= 1;
            e -= 1;
            changed[s] = true;
            changed[e] = false;
            u -= 1;
            while s > 0 && changed[s - 1] {
                s -= 1;
            }
        }
        let mut best = facing[u].then_some(e);
        while e < n && lines[s] == lines[e] {
            changed[s] = false;
            changed[e] = true;
            s += 1;
            e += 1;
            u += 1;
            if changed[e] {
                while changed[e] {
                    e += 1;
                }
                best = None;
            }
            if facing[u] {
                best = Some(e);
            }
        }
        while best.is_some_and(|best| e > best) {
            s -= 1;
            e -= 1;
            changed[s] = true;
            changed[e] = false;
            u -= 1;
        }
        i = e;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Expected values recorded from `hunksBetween` of the TypeScript command.
    #[test]
    fn a_run_that_could_sit_in_several_places_takes_the_typescript_one() {
        let expected = Hunk {
            old: [2, 0],
            new: [3, 2],
            added: vec![3, 4],
            deleted: Vec::new(),
        };
        for (before, after) in [("a\n}\n", "a\n}\nb\n}\n"), ("{\n}\n", "{\n}\n{\n}\n")] {
            assert_eq!(
                hunks_between(Some(before), Some(after)).hunks,
                std::slice::from_ref(&expected)
            );
        }
    }

    #[test]
    fn line_endings_alone_change_no_line() {
        assert_eq!(
            hunks_between(Some("x\r\ny\r\n"), Some("x\ny")).hunks,
            Vec::new()
        );
    }

    #[test]
    fn a_diff_past_the_edit_bound_is_coarse() {
        let lines = |count: usize| (0..count).map(|i| format!("{i}\n")).collect::<String>();
        assert!(!hunks_between(Some(""), Some(&lines(MAX_EDIT_LENGTH))).coarse);
        assert!(hunks_between(Some(""), Some(&lines(MAX_EDIT_LENGTH + 1))).coarse);
    }
}
