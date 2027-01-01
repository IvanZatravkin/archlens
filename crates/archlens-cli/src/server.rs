//! The read-only loopback transport of `src/server/review.ts`. A client names records by id, never
//! a file.

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use archlens_store::review_index::{IndexError, Records, ReviewIndex};
use archlens_store::review_page::{PageError, PageOptions, STRING_LIMIT, ViewerAssets, write_page};
use axum::Router;
use axum::body::{Body, Bytes, HttpBody};
use axum::extract::connect_info::{ConnectInfo, Connected};
use axum::extract::{Request, State};
use axum::response::Response;
use axum::serve::{IncomingStream, Listener};
use http::{HeaderMap, HeaderValue, Method, StatusCode, Version, header};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{Instant, Sleep, sleep_until};

mod responses;

const TEXT: &str = "text/plain; charset=utf-8";
const JSON: &str = "application/json; charset=utf-8";

// @topic review-tree-partitioning
/// How long a connection may take to send a request's headers, and how long it may stay idle
/// after an answer. Node's third limit, on a whole request, has nothing to bound here: a request
/// is answered on its headers, and a connection with body still to come is then closed.
/// A route that reads a request body needs a limit on the whole request as well.
#[derive(Clone, Copy, Debug)]
pub struct Timeouts {
    pub headers: Duration,
    pub keep_alive: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Self {
            headers: Duration::from_secs(10),
            keep_alive: Duration::from_secs(5),
        }
    }
}

// @topic review-tree-partitioning
/// The page of `/`, rendered once.
pub fn render_page(
    index: &ReviewIndex,
    assets: &ViewerAssets,
    uncompressed: bool,
) -> Result<Vec<u8>, PageError> {
    let options = PageOptions {
        model_digest: index.digest(),
        local_api: true,
        string_limit: STRING_LIMIT,
        uncompressed,
    };
    let mut page = Vec::new();
    write_page(&mut page, index.page_data(), assets, &options)?;
    Ok(page)
}

struct App {
    index: Arc<ReviewIndex>,
    page: Bytes,
    host: String,
}

// @topic review-tree-partitioning
/// Answers requests on `listener`, which is bound to 127.0.0.1, until `shutdown` resolves and
/// the answers under way are sent.
pub async fn serve(
    listener: TcpListener,
    index: ReviewIndex,
    page: Vec<u8>,
    timeouts: Timeouts,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> io::Result<()> {
    let app = Arc::new(App {
        index: Arc::new(index),
        page: page.into(),
        host: format!("127.0.0.1:{}", listener.local_addr()?.port()),
    });
    // A fallback alone, so that no routing comes before the checks.
    let router = Router::new().fallback(handle).with_state(app);
    axum::serve(
        Listening { listener, timeouts },
        router.into_make_service_with_connect_info::<Clock>(),
    )
    .with_graceful_shutdown(shutdown)
    .await
}

/// What one connection is waiting for.
#[derive(Default)]
struct Waiting {
    deadline: Option<Instant>,
    /// Between requests: the next byte starts the time for its headers.
    idle: bool,
    /// The answer is handed over, and the next flush has sent it.
    answered: bool,
    reader: Option<Waker>,
}

#[derive(Clone, Default)]
struct Clock(Arc<Mutex<Waiting>>);

impl Clock {
    fn lock(&self) -> MutexGuard<'_, Waiting> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

struct Listening {
    listener: TcpListener,
    timeouts: Timeouts,
}

impl Listener for Listening {
    type Io = Timed;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Timed, SocketAddr) {
        let (stream, address) = Listener::accept(&mut self.listener).await;
        let clock = Clock::default();
        let deadline = Instant::now() + self.timeouts.headers;
        clock.lock().deadline = Some(deadline);
        let timed = Timed {
            stream,
            clock,
            timeouts: self.timeouts,
            timer: Box::pin(sleep_until(deadline)),
        };
        (timed, address)
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }
}

impl Connected<IncomingStream<'_, Listening>> for Clock {
    fn connect_info(stream: IncomingStream<'_, Listening>) -> Self {
        stream.io().clock.clone()
    }
}

/// A connection whose reading fails once it has waited too long. hyper's own header timer also
/// runs while a connection is idle, so it cannot give the two limits.
struct Timed {
    stream: TcpStream,
    clock: Clock,
    timeouts: Timeouts,
    timer: Pin<Box<Sleep>>,
}

impl AsyncRead for Timed {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = &mut *self;
        let mut waiting = this.clock.lock();
        waiting.reader = Some(cx.waker().clone());
        if let Some(deadline) = waiting.deadline {
            if this.timer.deadline() != deadline {
                this.timer.as_mut().reset(deadline);
            }
            if this.timer.as_mut().poll(cx).is_ready() {
                if !waiting.idle {
                    // What Node says before it closes. A client that cannot take it is closed
                    // all the same.
                    let _ = this
                        .stream
                        .try_write(b"HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n");
                }
                return Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
            }
        }
        let before = buf.filled().len();
        let read = Pin::new(&mut this.stream).poll_read(cx, buf);
        if waiting.idle && buf.filled().len() > before {
            waiting.idle = false;
            waiting.deadline = Some(Instant::now() + this.timeouts.headers);
            cx.waker().wake_by_ref();
        }
        read
    }
}

impl AsyncWrite for Timed {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        let flushed = Pin::new(&mut this.stream).poll_flush(cx);
        if flushed.is_ready() {
            let mut waiting = this.clock.lock();
            if waiting.answered {
                waiting.answered = false;
                waiting.idle = true;
                waiting.deadline = Some(Instant::now() + this.timeouts.keep_alive);
                if let Some(reader) = waiting.reader.take() {
                    reader.wake();
                }
            }
        }
        flushed
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

enum Content {
    Whole(Bytes),
    /// The first chunk is read before the status is chosen; `left` is what is still to send.
    Records {
        first: Option<Vec<u8>>,
        rest: Records,
        left: u64,
    },
}

/// A body of known length, so that a stream cut short is an error to every client.
struct Answer {
    content: Content,
    clock: Clock,
}

impl HttpBody for Answer {
    type Data = Bytes;
    type Error = IndexError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<Option<Result<http_body::Frame<Bytes>, IndexError>>> {
        let chunk = match &mut self.content {
            Content::Whole(bytes) => (!bytes.is_empty()).then(|| Ok(std::mem::take(bytes))),
            Content::Records { first, rest, left } => {
                first.take().map(Ok).or_else(|| rest.next()).map(|chunk| {
                    chunk.map(|chunk| {
                        *left = left.saturating_sub(chunk.len() as u64);
                        Bytes::from(chunk)
                    })
                })
            }
        };
        Poll::Ready(chunk.map(|chunk| chunk.map(http_body::Frame::data)))
    }

    fn size_hint(&self) -> http_body::SizeHint {
        http_body::SizeHint::with_exact(match &self.content {
            Content::Whole(bytes) => bytes.len() as u64,
            Content::Records { left, .. } => *left,
        })
    }
}

impl Drop for Answer {
    fn drop(&mut self) {
        self.clock.lock().answered = true;
    }
}

struct Reply {
    status: StatusCode,
    kind: &'static str,
    content: Content,
}

fn whole(status: StatusCode, kind: &'static str, bytes: impl Into<Bytes>) -> Reply {
    Reply {
        status,
        kind,
        content: Content::Whole(bytes.into()),
    }
}

fn fail(status: StatusCode, message: &'static str) -> Reply {
    whole(status, TEXT, message)
}

fn send(value: &serde_json::Value) -> Reply {
    whole(StatusCode::OK, JSON, value.to_string())
}

const CHANGED: &str = "Comparison changed; reload the workspace";

fn unreadable(error: IndexError) -> Reply {
    match error {
        IndexError::Changed => fail(StatusCode::CONFLICT, CHANGED),
        IndexError::Io(_) => fail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Review could not be read",
        ),
    }
}

async fn handle(
    State(app): State<Arc<App>>,
    ConnectInfo(clock): ConnectInfo<Clock>,
    request: Request,
) -> Response {
    {
        let mut waiting = clock.lock();
        waiting.deadline = None;
        waiting.idle = false;
        waiting.answered = false;
    }
    // Node's parser refuses this before the server's own code, so without its headers.
    let no_host =
        request.version() == Version::HTTP_11 && !request.headers().contains_key(header::HOST);
    let reply = if no_host {
        whole(StatusCode::BAD_REQUEST, TEXT, "")
    } else {
        answer(
            &app,
            request.method(),
            &request.uri().to_string(),
            request.headers(),
        )
    };
    let mut response = Response::new(Body::empty());
    *response.status_mut() = reply.status;
    let headers = response.headers_mut();
    if no_host {
        headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    } else {
        for (name, value) in [
            ("x-content-type-options", "nosniff"),
            ("cross-origin-resource-policy", "same-origin"),
            ("cache-control", "no-store"),
            ("referrer-policy", "no-referrer"),
        ] {
            headers.insert(name, HeaderValue::from_static(value));
        }
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(reply.kind));
        if reply.status == StatusCode::METHOD_NOT_ALLOWED {
            headers.insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
        }
    }
    *response.body_mut() = Body::new(Answer {
        content: reply.content,
        clock,
    });
    response
}

/// A header as Node gives it when it is sent more than once.
fn joined(headers: &HeaderMap, name: &str) -> Option<Vec<u8>> {
    let values: Vec<&[u8]> = headers
        .get_all(name)
        .iter()
        .map(HeaderValue::as_bytes)
        .collect();
    (!values.is_empty()).then(|| values.join(&b", "[..]))
}

/// Every request, in the order of checks of `serveReview`.
fn answer(app: &App, method: &Method, target: &str, headers: &HeaderMap) -> Reply {
    let host = app.host.as_bytes();
    if headers.get(header::HOST).map(HeaderValue::as_bytes) != Some(host) {
        return fail(StatusCode::FORBIDDEN, "Invalid local Host");
    }
    let origin = joined(headers, "origin");
    if origin.is_some_and(|origin| {
        !origin.is_empty() && origin != format!("http://{}", app.host).as_bytes()
    }) || joined(headers, "sec-fetch-site").as_deref() == Some(&b"cross-site"[..])
    {
        return fail(StatusCode::FORBIDDEN, "Cross-origin access rejected");
    }
    if method != Method::GET && method != Method::HEAD {
        return fail(StatusCode::METHOD_NOT_ALLOWED, "Read-only server");
    }
    if target.len() > 8192 {
        return fail(StatusCode::URI_TOO_LONG, "URL too long");
    }
    let Some((path, query)) = responses::resolve(target) else {
        return fail(StatusCode::BAD_REQUEST, "Malformed URL");
    };
    let index = &app.index;
    if path == "/" && query.is_empty() {
        // The index is of the report as it was opened, so only a restart shows another.
        return if index.is_stale() {
            fail(
                StatusCode::CONFLICT,
                "Comparison changed; restart archlens-serve",
            )
        } else {
            whole(StatusCode::OK, "text/html; charset=utf-8", app.page.clone())
        };
    }
    if !path.starts_with("/api/") {
        return fail(StatusCode::NOT_FOUND, "Not found");
    }
    // Records are read while they are sent, so a change already found is refused before any is.
    if path == "/api/records" && index.is_stale() {
        return fail(StatusCode::CONFLICT, CHANGED);
    }
    if joined(headers, "x-archlens-review-digest").as_deref() != Some(index.digest().as_bytes())
        || responses::param(query, "fingerprint").as_deref() != index.fingerprint()
        || index.fingerprint().is_none()
    {
        return fail(StatusCode::CONFLICT, CHANGED);
    }
    match path.as_str() {
        "/api/source" => responses::source(index, query),
        "/api/records" => responses::records(index, method),
        "/api/flow" => responses::flow(index, query),
        _ => fail(StatusCode::NOT_FOUND, "Not found"),
    }
}

#[cfg(test)]
mod tests;
