//! `review_page_case.json` holds what `renderReportHtml` and `writeReviewHtml` give for the
//! same data and stand-in viewer files.
use super::*;
use archlens_engine::sha256_hex as sha256_bytes;
use serde_json::Value;

const ASSETS: ViewerAssets = ViewerAssets {
    bundle: "run(\"</b>\");",
    style: "s{}",
    shell: "<main id=\"workspace\"></main>",
    elk: "E='</script>\u{2028}';",
};

fn options() -> PageOptions<'static> {
    PageOptions {
        model_digest: "abc",
        local_api: false,
        string_limit: STRING_LIMIT,
        uncompressed: false,
    }
}

fn case(name: &str) -> String {
    let case: Value = serde_json::from_str(include_str!("../review_page_case.json")).unwrap();
    case[name].as_str().unwrap().to_string()
}

fn page(data: &Value, options: &PageOptions<'_>) -> Result<String, String> {
    let mut out = Vec::new();
    match write_page(&mut out, data, &ASSETS, options) {
        Ok(()) => Ok(String::from_utf8(out).unwrap()),
        Err(error) => {
            assert!(out.is_empty(), "a refused page has no bytes");
            Err(error.to_string())
        }
    }
}

fn small() -> Value {
    json!({"a": "</script><!-- & \u{2028}\u{2029} é𝄞 \u{1}", "n": 1})
}

/// Captured source must not end the script element that holds it.
#[test]
fn a_plain_page_escapes_its_data_as_typescript_does() {
    assert_eq!(page(&small(), &options()).unwrap(), case("plain"));
    let served = PageOptions {
        local_api: true,
        ..options()
    };
    assert_eq!(page(&small(), &served).unwrap(), case("localApi"));
}

#[test]
fn large_data_is_embedded_as_base64_gzip() {
    let data = json!({"s": "<a>".repeat(1_000_000)});
    let html = page(&data, &options()).unwrap();
    let open = "data-encoding=\"gzip\">\"";
    let start = html.find(open).unwrap() + open.len();
    let end = start + html[start..].find('"').unwrap();
    let frame = format!("{}{}", &html[..start - 1], &html[end + 1..]);
    assert_eq!(sha256_bytes(frame.as_bytes()), case("gzipFrameSha256"));

    const DIGITS: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let (mut bytes, mut bits, mut held) = (Vec::new(), 0_u32, 0);
    for digit in html[start..end].trim_end_matches('=').chars() {
        bits = bits << 6 | u32::try_from(DIGITS.find(digit).unwrap()).unwrap();
        held += 6;
        if held >= 8 {
            held -= 8;
            bytes.push((bits >> held) as u8);
        }
    }
    let mut text = String::new();
    std::io::Read::read_to_string(&mut flate2::read::GzDecoder::new(&bytes[..]), &mut text)
        .unwrap();
    assert!(!text.contains('<'));
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), data);
}

#[test]
fn a_page_that_reaches_the_limit_is_refused_before_any_byte() {
    let limit = utf16_len(&case("plain"));
    let at = |string_limit| PageOptions {
        string_limit,
        ..options()
    };
    assert_eq!(page(&small(), &at(limit)), Err(case("tooLarge")));
    assert!(page(&small(), &at(limit + 1)).is_ok());
}

/// The stored size lets the data through; only the compressed page shows that it is too large.
#[test]
fn a_compressed_page_that_is_too_large_is_refused_in_words() {
    let case: Value = serde_json::from_str(include_str!("../review_writer_case.json")).unwrap();
    let mut data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
    data.review.base.label = "a".repeat(GZIP_ABOVE + 1);
    let written = WrittenReview {
        digest: "abc".to_string(),
        json_chars: 1,
    };
    let (before, after) = around(false, &ASSETS, &options()).unwrap();
    let limit = HtmlOptions {
        string_limit: utf16_len(&before) + utf16_len(&after) + 10,
        ..HtmlOptions::default()
    };
    let tmp = tempfile::tempdir().unwrap();
    let said = write_review_html(tmp.path(), &data, &written, &ASSETS, limit).unwrap();
    assert!(said.unwrap().starts_with("review.html not written: "));
    assert!(!tmp.path().join("review.html").exists());
}

#[test]
fn review_html_is_refused_in_words_and_never_replaced_unasked() {
    let data: Value = serde_json::from_str(include_str!("../review_writer_case.json")).unwrap();
    let data: ReviewViewsData = serde_json::from_value(data["data"].clone()).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("review.html");
    let written = |json_chars| WrittenReview {
        digest: "abc".to_string(),
        json_chars,
    };
    let small_limit = HtmlOptions {
        string_limit: 100,
        ..HtmlOptions::default()
    };
    let refused = write_review_html(
        tmp.path(),
        &data,
        &written(3 * (1 << 20) + 1),
        &ASSETS,
        small_limit,
    )
    .unwrap();
    let expected = case("refusal").replace("OUT", &tmp.path().to_string_lossy());
    assert_eq!(refused, Some(expected));
    assert!(!file.exists());

    let write = |overwrite| {
        let html = HtmlOptions {
            overwrite,
            ..HtmlOptions::default()
        };
        write_review_html(tmp.path(), &data, &written(10), &ASSETS, html)
    };
    assert_eq!(write(false).unwrap(), None);
    assert_eq!(
        write(false).unwrap_err().to_string(),
        format!("EEXIST: file already exists, open '{}'", file.display())
    );
    assert_eq!(write(true).unwrap(), None);
}
