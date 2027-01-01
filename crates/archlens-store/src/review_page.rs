//! `review.html` as `src/core/html-export.ts` builds it for the review viewer. The data is escaped,
//! counted, compressed and encoded as it streams, and nothing is written before the size is settled.

use std::io::{self, BufWriter, Write};
use std::path::Path;

use archlens_core::ReviewViewsData;
use archlens_core::js::{path_join, utf16_len};
use archlens_engine::sha256_hex;
use flate2::{Compression, write::GzEncoder};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::review_store::{ReviewStoreError, html_chars};
use crate::review_writer::{WrittenReview, open_for_writing};

/// The longest string of the JavaScript engine that opens or serves the page.
pub const STRING_LIMIT: usize = 536_870_888;
/// Data longer than this is embedded compressed.
const GZIP_ABOVE: usize = 12 * 1024 * 1024;
const TITLE: &str = "ArchLens 0.8 · system changes";

// @topic review-tree-partitioning
/// The built review viewer.
#[derive(Clone, Copy, Debug)]
pub struct ViewerAssets {
    pub bundle: &'static str,
    pub style: &'static str,
    pub shell: &'static str,
    pub elk: &'static str,
}

// @topic review-tree-partitioning
#[derive(Clone, Copy, Debug)]
pub struct PageOptions<'a> {
    /// The stored report's root digest, so that every page of one review shares it.
    pub model_digest: &'a str,
    /// Lets the page call the server it came from.
    pub local_api: bool,
    pub string_limit: usize,
    pub uncompressed: bool,
}

// @topic review-tree-partitioning
#[derive(Clone, Copy, Debug)]
pub struct HtmlOptions {
    pub string_limit: usize,
    pub uncompressed: bool,
    pub overwrite: bool,
}

impl Default for HtmlOptions {
    fn default() -> Self {
        Self {
            string_limit: STRING_LIMIT,
            uncompressed: false,
            overwrite: false,
        }
    }
}

// @topic review-tree-partitioning
#[derive(Debug, Error)]
pub enum PageError {
    #[error("{0}")]
    TooLarge(String),
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
}

/// The five escapes of `safeJson`. serde_json hands over whole characters, never a part of one.
struct Escaped<W>(W);

impl<W: Write> Write for Escaped<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let (mut from, mut at) = (0, 0);
        while at < buf.len() {
            let (escape, length): (&[u8], usize) = match buf[at..] {
                [b'<', ..] => (b"\\u003c", 1),
                [b'>', ..] => (b"\\u003e", 1),
                [b'&', ..] => (b"\\u0026", 1),
                [0xE2, 0x80, 0xA8, ..] => (b"\\u2028", 3),
                [0xE2, 0x80, 0xA9, ..] => (b"\\u2029", 3),
                _ => {
                    at += 1;
                    continue;
                }
            };
            self.0.write_all(&buf[from..at])?;
            self.0.write_all(escape)?;
            at += length;
            from = at;
        }
        self.0.write_all(&buf[from..])?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

/// Counts the UTF-16 length the escaped text will have.
struct Length(usize);

impl Write for Length {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 += html_chars(std::str::from_utf8(buf).map_err(io::Error::other)?);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn write_safe_json(out: impl Write, value: &impl Serialize) -> io::Result<()> {
    Ok(serde_json::to_writer(Escaped(out), value)?)
}

// @topic html-script-escaping
/// `safeJson` of `src/core/html-export.ts`.
pub fn safe_json(value: &impl Serialize) -> io::Result<String> {
    let mut out = Vec::new();
    write_safe_json(&mut out, value)?;
    String::from_utf8(out).map_err(io::Error::other)
}

pub fn write_base64(out: &mut dyn Write, bytes: &[u8]) -> io::Result<()> {
    const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut text = [0; 4096];
    for block in bytes.chunks(text.len() / 4 * 3) {
        let mut length = 0;
        for group in block.chunks(3) {
            let byte = |i: usize| u32::from(group.get(i).copied().unwrap_or(0));
            let bits = byte(0) << 16 | byte(1) << 8 | byte(2);
            for i in 0..4 {
                text[length] = if i <= group.len() {
                    DIGITS[(bits >> (18 - 6 * i) & 63) as usize]
                } else {
                    b'='
                };
                length += 1;
            }
        }
        out.write_all(&text[..length])?;
    }
    Ok(())
}

/// The page text before and after its embedded data.
fn around(
    compressed: bool,
    assets: &ViewerAssets,
    options: &PageOptions<'_>,
) -> io::Result<(String, String)> {
    let ViewerAssets {
        bundle,
        style,
        shell,
        elk,
    } = *assets;
    let script = if compressed {
        [
            "(async()=>{try {const node=document.getElementById('review-data'); const bytes=Uint8Array.from(atob(JSON.parse(node.textContent)),c=>c.charCodeAt(0)); node.textContent=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text(); node.dataset.encoding='json'; ",
            bundle,
            "\n} catch(e) {const out=document.getElementById('workspace');out.textContent='Unable to open this compressed report. Use a recent Chromium browser, or regenerate with ARCHLENS_UNCOMPRESSED=1. '+String(e);out.setAttribute('role','alert');}})();",
        ]
        .concat()
    } else {
        bundle.to_string()
    };
    // Hashes the final executable bytes, including any decompression bootstrap.
    let mut digest = Vec::new();
    write_base64(&mut digest, &Sha256::digest(script.as_bytes()))?;
    let digest = String::from_utf8_lossy(&digest);
    let connect = if options.local_api {
        "'self'"
    } else {
        "'none'"
    };
    let policy = format!(
        "default-src 'none'; script-src 'sha256-{digest}'; style-src 'unsafe-inline'; worker-src blob:; child-src blob:; connect-src {connect}; img-src data: blob:; font-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
    );
    let renderer =
        sha256_hex(safe_json(&[script.as_str(), style, shell, elk, &policy, TITLE])?.as_bytes());
    let identity = safe_json(&json!({"model": options.model_digest, "renderer": renderer}))?;
    let encoding = if compressed { "gzip" } else { "json" };
    let engine = safe_json(&elk)?;
    Ok((
        format!(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"{policy}\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{TITLE}</title><style>{style}</style></head><body>{shell}<script type=\"application/json\" id=\"review-data\" data-encoding=\"{encoding}\">"
        ),
        format!(
            "</script><script type=\"application/json\" id=\"report-identity\">{identity}</script><script type=\"application/json\" id=\"elk-source\">{engine}</script><script>{script}</script></body></html>"
        ),
    ))
}

/// A page whose size is known to be within the limit.
struct Page {
    before: String,
    after: String,
    /// The compressed data; `None` streams it as it is.
    zipped: Option<Vec<u8>>,
}

impl Page {
    fn settle(
        data: &impl Serialize,
        assets: &ViewerAssets,
        options: &PageOptions<'_>,
    ) -> Result<Self, PageError> {
        let mut length = Length(0);
        serde_json::to_writer(&mut length, data).map_err(io::Error::from)?;
        let zipped = if length.0 > GZIP_ABOVE && !options.uncompressed {
            let gzip = GzEncoder::new(Vec::new(), Compression::new(6));
            let mut out = BufWriter::with_capacity(64 * 1024, gzip);
            write_safe_json(&mut out, data)?;
            Some(out.into_inner().map_err(io::Error::from)?.finish()?)
        } else {
            None
        };
        let (before, after) = around(zipped.is_some(), assets, options)?;
        // Base64 is four characters for three bytes, between two quotes.
        let payload = zipped
            .as_ref()
            .map_or(length.0, |z| 4 * z.len().div_ceil(3) + 2);
        let size = utf16_len(&before) + payload + utf16_len(&after);
        if size >= options.string_limit {
            return Err(PageError::TooLarge(format!(
                "The review page would be {size} characters, longer than one string allows."
            )));
        }
        Ok(Self {
            before,
            after,
            zipped,
        })
    }

    fn write(&self, out: &mut dyn Write, data: &impl Serialize) -> io::Result<()> {
        let mut out = BufWriter::with_capacity(256 * 1024, out);
        out.write_all(self.before.as_bytes())?;
        match &self.zipped {
            Some(zipped) => {
                out.write_all(b"\"")?;
                write_base64(&mut out, zipped)?;
                out.write_all(b"\"")?;
            }
            None => write_safe_json(&mut out, data)?,
        }
        out.write_all(self.after.as_bytes())?;
        out.flush()
    }
}

// @topic review-tree-partitioning
/// Writes the review page around `data`, settling its size before the first byte goes out.
pub fn write_page(
    out: &mut dyn Write,
    data: &impl Serialize,
    assets: &ViewerAssets,
    options: &PageOptions<'_>,
) -> Result<(), PageError> {
    Ok(Page::settle(data, assets, options)?.write(out, data)?)
}

// @topic review-tree-partitioning
/// Writes `<out>/review.html`, or returns why the page is too large to be written.
pub fn write_review_html(
    out: &Path,
    data: &ReviewViewsData,
    written: &WrittenReview,
    assets: &ViewerAssets,
    html: HtmlOptions,
) -> Result<Option<String>, ReviewStoreError> {
    let out = out.to_string_lossy();
    let options = PageOptions {
        model_digest: &written.digest,
        local_api: false,
        string_limit: html.string_limit,
        uncompressed: html.uncompressed,
    };
    let refusal = format!(
        "review.html not written: this review is {} MB of data, more than a browser can hold in one string. Open it with `archlens-serve --report {out}`.",
        written.json_chars.div_ceil(1 << 20)
    );
    // The stored size refuses early, without reading the data again.
    let chars = written.json_chars;
    if chars >= html.string_limit {
        return Ok(Some(refusal));
    }
    if chars <= GZIP_ABOVE || html.uncompressed {
        let (before, after) = around(false, assets, &options)?;
        if utf16_len(&before) + chars + utf16_len(&after) >= html.string_limit {
            return Ok(Some(refusal));
        }
    }
    let page = match Page::settle(data, assets, &options) {
        Ok(page) => page,
        Err(PageError::TooLarge(_)) => return Ok(Some(refusal)),
        Err(PageError::Io(error)) => return Err(error.into()),
    };
    let mut file = open_for_writing(&path_join(&[&out, "review.html"]), html.overwrite)?;
    page.write(&mut file, data)?;
    Ok(None)
}

#[cfg(test)]
mod tests;
