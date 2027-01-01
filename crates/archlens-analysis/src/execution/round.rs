#[derive(Default)]
pub(super) struct Round {
    changed: bool,
    number: i32,
}

impl Round {
    pub(super) fn begin(&mut self, n: i32) {
        self.changed = false;
        self.number = n;
    }

    pub(super) fn mark(&mut self) {
        self.changed = true;
    }

    pub(super) fn changed(&self) -> bool {
        self.changed
    }

    pub(super) fn number(&self) -> i32 {
        self.number
    }
}
