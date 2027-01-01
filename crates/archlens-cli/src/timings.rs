//! Port of `src/cli/timings.ts`.

use std::time::{Duration, Instant};

use crate::print_error_line;

#[derive(Debug, Default)]
pub struct PhaseReporter {
    show_timings: bool,
    phases: Vec<(String, Duration)>,
    /// Phases begun and not yet ended. They may overlap.
    running: Vec<(String, Instant)>,
}

impl PhaseReporter {
    pub fn new(show_timings: bool) -> Self {
        Self {
            show_timings,
            phases: Vec::new(),
            running: Vec::new(),
        }
    }

    /// Prints a phase's `start` or `end` line, and keeps the duration of an ended one.
    pub fn mark(&mut self, phase: &str, start: bool) {
        let edge = if start { "start" } else { "end" };
        print_error_line(&format!("{phase}: {edge}"));
        if start {
            self.running.push((phase.to_string(), Instant::now()));
        } else if let Some(at) = self.running.iter().position(|(name, _)| name == phase) {
            let (name, started) = self.running.remove(at);
            self.phases.push((name, started.elapsed()));
        }
    }

    /// Prints both lines of a phase whose work was already done, and keeps the time it took.
    pub fn record(&mut self, phase: &str, elapsed: Duration) {
        print_error_line(&format!("{phase}: start\n{phase}: end"));
        self.phases.push((phase.to_string(), elapsed));
    }

    /// Runs `work` as one phase.
    pub fn measure<T>(&mut self, phase: &str, work: impl FnOnce() -> T) -> T {
        self.mark(phase, true);
        let result = work();
        self.mark(phase, false);
        result
    }

    pub fn print_timings(&self) {
        if !self.show_timings {
            return;
        }
        print_error_line("Phase timings (phase, ms):");
        for (phase, elapsed) in &self.phases {
            let ms = (elapsed.as_secs_f64() * 1000.0).round();
            print_error_line(&format!("{phase}\t{ms}"));
        }
        if let Some(kib) = peak_rss_kib() {
            let mb = (kib as f64 / 1024.0).round();
            print_error_line(&format!("Peak RSS: {mb} MB"));
        }
    }
}

/// Linux only: the standard library has no call for it.
fn peak_rss_kib() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))?;
    line.split_whitespace().next()?.parse().ok()
}
