pub(super) enum EventKind {
    Await,
    Spawn(String),
    Terminate(Option<String>),
    Close(Option<String>),
    Schedule(String, String),
    Receive(String, Option<String>, String),
    Send(
        String,
        Option<String>,
        Option<String>,
        Option<Vec<String>>,
        String,
    ),
}
