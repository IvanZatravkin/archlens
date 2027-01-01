use super::signatures::collapse_space;

#[test]
fn rust_architecture_does_not_treat_u0085_as_whitespace() {
    assert_eq!(collapse_space("a\u{85}b"), "a\u{85}b");
}
