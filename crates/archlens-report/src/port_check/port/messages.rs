pub(super) fn claims_structured_clone(text: &str) -> bool {
    static CLAIM: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        archlens_report_model::text_scan::pattern(r"(?-u:\b)(?i-u:structured[- ]clone)(?-u:\b)")
    });
    CLAIM.is_match(text)
}

pub(super) fn claims_transfer(text: &str) -> bool {
    static CLAIM: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        archlens_report_model::text_scan::pattern(
            r"(?-u:\b)(?i-u:transfer(?:red|-request)?)(?-u:\b)",
        )
    });
    CLAIM.is_match(text)
}
