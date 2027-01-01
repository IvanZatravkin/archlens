use super::art::load_one;

fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = vec![0; 24];
    bytes[..8].copy_from_slice(&[0x89, b'P', b'N', b'G', 13, 10, 26, 10]);
    bytes[12..16].copy_from_slice(b"IHDR");
    bytes[16..20].copy_from_slice(&width.to_be_bytes());
    bytes[20..24].copy_from_slice(&height.to_be_bytes());
    bytes
}

#[test]
fn reads_one_regular_png_and_debits_each_embedded_use() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("step.png"), png(12, 8)).unwrap();
    let mut remaining = 100;
    let image = load_one(dir.path(), "step.png", 2, &mut remaining).unwrap();
    assert_eq!((image.width, image.height), (12, 8));
    assert_eq!(remaining, 52);
    assert_eq!(image.base64.len(), 32);
    let mut too_little = 47;
    assert!(
        load_one(dir.path(), "step.png", 2, &mut too_little)
            .unwrap_err()
            .0
            .contains("byte cap")
    );
}

#[test]
fn rejects_unsafe_names_and_bad_dimensions() {
    let dir = tempfile::tempdir().unwrap();
    let mut remaining = 100;
    assert!(load_one(dir.path(), "../step.png", 1, &mut remaining).is_err());
    std::fs::write(dir.path().join("zero.png"), png(0, 8)).unwrap();
    assert!(
        load_one(dir.path(), "zero.png", 1, &mut remaining)
            .unwrap_err()
            .0
            .contains("zero dimensions")
    );
}

#[cfg(unix)]
#[test]
fn refuses_symlink_art_leaves() {
    let dir = tempfile::tempdir().unwrap();
    let outside = dir.path().join("outside.png");
    let link = dir.path().join("linked.png");
    std::fs::write(&outside, png(12, 8)).unwrap();
    std::os::unix::fs::symlink(outside, &link).unwrap();
    let mut remaining = 100;
    assert!(
        load_one(dir.path(), "linked.png", 1, &mut remaining)
            .unwrap_err()
            .0
            .contains("regular nonsymlink")
    );
}
