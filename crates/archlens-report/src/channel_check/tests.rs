use crate::call_check::tests::replay;

#[test]
fn channel_arrows_match_typescript_and_are_never_verified() {
    replay(|function| function == "channel");
}
