use super::equivalence;
use naga::{Function, Module};

pub(super) const HELPER_EQUIVALENCE_OUTPUT_BUDGET: usize = 16 * 1024 * 1024;

pub(super) fn helper_fields(
    module: &Module,
    function: &Function,
    budget: &mut usize,
) -> (Option<String>, Option<String>) {
    match equivalence::helper_form(module, function, budget) {
        Ok(form) => (Some(form), None),
        Err(error) => (None, Some(error)),
    }
}
