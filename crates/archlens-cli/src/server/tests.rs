//! `server_case.json` holds a review and what `serveReview` answers about it.
use super::*;
use archlens_core::ReviewViewsData;
use archlens_store::review_writer::write_review_tree;
use serde_json::Value;
use std::io::{Read, Write};
use std::net::TcpStream as Client;
use std::path::Path;

const ASSETS: ViewerAssets = ViewerAssets {
    bundle: "",
    style: "",
    shell: "",
    elk: "",
};

fn case() -> Value {
    serde_json::from_str(include_str!("../server_case.json")).unwrap()
}

fn data() -> ReviewViewsData {
    serde_json::from_value(case()["data"].clone()).unwrap()
}

struct Server {
    port: u16,
    digest: String,
    fingerprint: String,
}

/// Serves the report under `out` on a thread of its own until the test ends.
fn start(out: &Path, timeouts: Timeouts) -> Server {
    let index = ReviewIndex::open(out).unwrap();
    let digest = index.digest().to_string();
    let fingerprint = index.fingerprint().unwrap().to_string();
    let page = render_page(&index, &ASSETS, false).unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async move {
                let listener = TcpListener::from_std(listener).unwrap();
                serve(listener, index, page, timeouts, std::future::pending()).await
            })
            .unwrap();
    });
    Server {
        port,
        digest,
        fingerprint,
    }
}

impl Server {
    fn fill(&self, text: &str) -> String {
        text.replace("{host}", &format!("127.0.0.1:{}", self.port))
            .replace("{digest}", &self.digest)
            .replace("{fingerprint}", &self.fingerprint)
    }

    fn send(&self, text: &str) -> Client {
        let mut client = Client::connect(("127.0.0.1", self.port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        client.write_all(self.fill(text).as_bytes()).unwrap();
        client
    }

    fn get(&self, path: &str) -> Client {
        self.send(&format!(
                "GET {path} HTTP/1.1\r\nHost: {{host}}\r\nX-ArchLens-Review-Digest: {{digest}}\r\nConnection: close\r\n\r\n"
            ))
    }
}

/// Everything until the server closes, as head and body.
fn read(mut client: Client) -> (String, Vec<u8>) {
    let mut bytes = Vec::new();
    client.read_to_end(&mut bytes).unwrap();
    let at = bytes.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&bytes[..at]).to_ascii_lowercase();
    (head, bytes[at + 4..].to_vec())
}

/// The report as `writeReviewReport` stored it, byte for byte: the typed model writes some
/// keys in another order, and both servers answer with the order on disk.
fn report() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    for (name, text) in case()["files"].as_object().unwrap() {
        let file = tmp.path().join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text.as_str().unwrap()).unwrap();
    }
    tmp
}

#[test]
fn every_request_is_answered_as_the_typescript_server_answers_it() {
    let tmp = report();
    let server = start(tmp.path(), Timeouts::default());
    for case in case()["answers"].as_array().unwrap() {
        let request = case["request"].as_str().unwrap();
        let (head, body) = read(server.send(request));
        let status = format!("http/1.1 {} ", case["status"]);
        assert!(head.starts_with(&status), "{request}\n{head}");
        // Each server dates and frames its answers itself; every other header must agree.
        let framing = [
            "date",
            "connection",
            "keep-alive",
            "transfer-encoding",
            "content-length",
        ];
        let mut found: Vec<String> = head
            .lines()
            .skip(1)
            .filter(|line| !framing.contains(&line.split(':').next().unwrap_or_default()))
            .map(str::to_string)
            .collect();
        let mut expected: Vec<String> = case["headers"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(name, value)| {
                format!("{name}: {}", value.as_str().unwrap().to_ascii_lowercase())
            })
            .collect();
        found.sort();
        expected.sort();
        assert_eq!(found, expected, "{request}");
        let body = String::from_utf8(body).unwrap();
        match case["page"].as_str() {
            // The viewer files differ, so only the page's data is compared.
            Some(data) => {
                let open = "data-encoding=\"json\">";
                let from = body.find(open).unwrap() + open.len();
                let to = from + body[from..].find("</script>").unwrap();
                assert_eq!(&body[from..to], data, "{request}");
                assert!(body.contains("connect-src 'self'"));
            }
            None => assert_eq!(body, case["body"].as_str().unwrap(), "{request}"),
        }
    }
}

/// A review whose record stream is far longer than the sockets buffer, its last folder `z`.
fn long_report() -> tempfile::TempDir {
    let mut data = data();
    let mut node = data.review.nodes[0].clone();
    (node.before, node.after) = (None, None);
    node.node.name = "n".repeat(1 << 20);
    data.review.nodes = (0..25)
        .map(|i| {
            let mut node = node.clone();
            node.node.id = format!("n{i}");
            node.node.file = if i == 24 { "z/z.ts" } else { "a.ts" }.to_string();
            node
        })
        .collect();
    let tmp = tempfile::tempdir().unwrap();
    write_review_tree(tmp.path(), &mut data).unwrap();
    tmp
}

/// The stream pauses longer than both limits, which must not cut it.
#[test]
fn a_file_changed_halfway_through_the_records_never_gives_a_complete_answer() {
    type Change = fn(&Path);
    let changes: [(&str, Option<Change>); 4] = [
        ("unchanged", None),
        (
            "replaced",
            Some(|file| {
                let copy = file.with_extension("new");
                std::fs::copy(file, &copy).unwrap();
                std::fs::rename(copy, file).unwrap();
            }),
        ),
        (
            "shortened",
            Some(|file| {
                let open = std::fs::OpenOptions::new().write(true).open(file).unwrap();
                open.set_len(10).unwrap();
            }),
        ),
        ("deleted", Some(|file| std::fs::remove_file(file).unwrap())),
    ];
    let short = Timeouts {
        headers: Duration::from_millis(300),
        keep_alive: Duration::from_millis(200),
    };
    for (name, change) in changes {
        let tmp = long_report();
        let server = start(tmp.path(), short);
        let mut client = server.get("/api/records?fingerprint={fingerprint}");
        let mut head = [0; 1024];
        client.read_exact(&mut head).unwrap();
        if let Some(change) = change {
            change(&tmp.path().join("report/z/items.ndjson"));
        }
        std::thread::sleep(Duration::from_millis(600));
        let mut bytes = head.to_vec();
        // A reset is as much an error to the client as a short body.
        let _ = client.read_to_end(&mut bytes);
        let at = bytes.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = String::from_utf8_lossy(&bytes[..at]).to_ascii_lowercase();
        let length: usize = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length: "))
            .unwrap()
            .parse()
            .unwrap();
        let got = bytes.len() - at - 4;
        let (page, _) = read(server.get("/"));
        if change.is_none() {
            assert_eq!(got, length, "{name}");
            assert!(page.starts_with("http/1.1 200 "), "{page}");
        } else {
            assert!(got < length, "{name}: {got} of {length}");
            assert!(page.starts_with("http/1.1 409 "), "{name}: {page}");
            // Before the headers are sent, a change is still a status.
            std::fs::remove_file(tmp.path().join("report/items.ndjson")).unwrap();
            let (head, body) = read(server.get("/api/records?fingerprint={fingerprint}"));
            assert!(head.starts_with("http/1.1 409 "), "{head}");
            assert_eq!(body, CHANGED.as_bytes());
        }
    }
}

#[test]
fn a_connection_that_waits_too_long_is_closed() {
    let tmp = report();
    let server = start(
        tmp.path(),
        Timeouts {
            headers: Duration::from_millis(300),
            keep_alive: Duration::from_millis(100),
        },
    );
    for partial in ["", "GET / HTTP/1.1\r\n"] {
        let (head, _) = read(server.send(partial));
        assert!(head.starts_with("http/1.1 408 "), "{partial:?}: {head}");
    }
    // Idle after an answer, and with a body that never comes: closed without another word.
    for length in [0, 5] {
        let request =
            format!("GET /x HTTP/1.1\r\nHost: {{host}}\r\nContent-Length: {length}\r\n\r\n");
        let (head, body) = read(server.send(&request));
        assert!(head.starts_with("http/1.1 404 "), "{head}");
        assert_eq!(body, b"Not found");
    }
}
