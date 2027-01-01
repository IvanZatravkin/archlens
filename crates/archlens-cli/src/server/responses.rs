use super::{Content, Reply, fail, send, unreadable};
use archlens_core::FlowSide;
use archlens_store::review_index::ReviewIndex;
use http::{Method, StatusCode};
use serde_json::json;
use std::sync::Arc;

pub(super) fn source(index: &ReviewIndex, query: &str) -> Reply {
    let side = match param(query, "side").as_deref() {
        Some("base") => Some(FlowSide::Base),
        Some("head") => Some(FlowSide::Head),
        _ => None,
    };
    let file = param(query, "file").filter(|file| !file.is_empty());
    let (Some(side), Some(file)) = (side, file) else {
        return fail(StatusCode::BAD_REQUEST, "Invalid source selection");
    };
    match index.source(side, &file) {
        Ok(Some(text)) => send(&json!({"text": text})),
        Ok(None) => fail(StatusCode::NOT_FOUND, "Source not captured"),
        Err(error) => unreadable(error),
    }
}

pub(super) fn records(index: &Arc<ReviewIndex>, method: &Method) -> Reply {
    let kind = "application/x-ndjson; charset=utf-8";
    if method == Method::HEAD {
        return super::whole(StatusCode::OK, kind, "");
    }
    let left = index.records_length();
    let mut rest = Arc::clone(index).records();
    match rest.next().transpose() {
        Ok(first) => Reply {
            status: StatusCode::OK,
            kind,
            content: Content::Records { first, rest, left },
        },
        Err(error) => unreadable(error),
    }
}

pub(super) fn flow(index: &ReviewIndex, query: &str) -> Reply {
    let id = param(query, "id").filter(|id| !id.is_empty() && index.has_node(id));
    let Some(id) = id else {
        return fail(StatusCode::NOT_FOUND, "Unknown declaration");
    };
    match index.flow(&id) {
        Ok(flow) => send(&flow),
        Err(error) => unreadable(error),
    }
}

/// The path and query `new URL(target, 'http://127.0.0.1')` reads from a request target; `None`
/// where it throws.
pub(super) fn resolve(target: &str) -> Option<(String, &str)> {
    let target = target.split('#').next().unwrap_or_default();
    let (before, query) = target.split_once('?').unwrap_or((target, ""));
    let before = before.replace('\\', "/");
    let scheme = ["http://", "https://"].iter().find(|scheme| {
        before
            .get(..scheme.len())
            .is_some_and(|start| start.eq_ignore_ascii_case(scheme))
    });
    let with_authority = match scheme {
        Some(scheme) => Some(&before[scheme.len()..]),
        None => before.starts_with("//").then_some(before.as_str()),
    };
    let path = match with_authority {
        Some(rest) => {
            let rest = rest.trim_start_matches('/');
            let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
            valid_authority(authority).then_some(path)?
        }
        None => before.as_str(),
    };

    let mut segments = Vec::new();
    let mut parts = path.strip_prefix('/').unwrap_or(path).split('/').peekable();
    while let Some(part) = parts.next() {
        let last = parts.peek().is_none();
        match part.to_ascii_lowercase().as_str() {
            ".." | ".%2e" | "%2e." | "%2e%2e" => {
                segments.pop();
                if last {
                    segments.push("");
                }
            }
            "." | "%2e" => {
                if last {
                    segments.push("");
                }
            }
            _ => segments.push(part),
        }
    }
    Some((format!("/{}", segments.join("/")), query))
}

fn valid_authority(authority: &str) -> bool {
    let host = authority.rsplit('@').next().unwrap_or_default();
    let (name, port) = match host.rfind(':') {
        Some(at) if !host[at..].contains(']') => (&host[..at], &host[at + 1..]),
        _ => (host, ""),
    };
    let port = port.is_empty()
        || (port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok());
    let name = match name.strip_prefix('[') {
        Some(rest) => rest
            .strip_suffix(']')
            .is_some_and(|ip| ip.parse::<std::net::Ipv6Addr>().is_ok()),
        None => !name.is_empty() && !name.contains([' ', '<', '>', '[', ']', '^', '|']),
    };
    name && port
}

/// `URLSearchParams.get`.
pub(super) fn param(query: &str, name: &str) -> Option<String> {
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| pair.split_once('=').unwrap_or((pair, "")))
        .find(|(key, _)| decode(key) == name)
        .map(|(_, value)| decode(value))
}

/// Form decoding, which leaves a `%` without two hexadecimal digits as it is.
fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let digit = |at: usize| bytes.get(at).and_then(|&b| char::from(b).to_digit(16));
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let escaped = (bytes[at] == b'%')
            .then(|| Some(digit(at + 1)? * 16 + digit(at + 2)?))
            .flatten();
        match escaped {
            Some(byte) => {
                out.push(byte as u8);
                at += 3;
            }
            None => {
                out.push(if bytes[at] == b'+' { b' ' } else { bytes[at] });
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
