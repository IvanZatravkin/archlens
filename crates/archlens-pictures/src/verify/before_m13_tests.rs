#[test]
fn before_m13_picture_xml_unescaping_keeps_ampersand_last() {
    assert_eq!(super::unescape_xml("&amp;lt;"), "&lt;");
}
