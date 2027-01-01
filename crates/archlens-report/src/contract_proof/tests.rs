use super::arity::parse_signature_arity;
use super::endpoints::{Split, canonicalize_arrow_endpoints, normalize_port_id, split_endpoint};
use super::wgsl::{
    NagaModeCompatibility, ShaderStage, WgslSlotInfo, naga_access_to_frame_modes,
    naga_mode_compatibility, parse_wgsl_slot, wgsl_texture_scalar,
};
use archlens_report_model::contract_proof::{is_verified_proof, proof_rank, worst_proof};
use archlens_report_model::doc::{Raw, RawMap, ReportDocument, parse_report_file};
use archlens_report_model::records::ArrowProofLevel;
use archlens_types::graph::{WgslEntryAccessMode, WgslResourceClass, WgslStorageAccess};

/// `PROOF_RANK` and `isVerifiedProof` as recorded from the TypeScript build.
#[test]
fn proof_order_and_verified_levels_are_typescripts() {
    use ArrowProofLevel as P;
    for (level, rank, verified) in [
        (P::Fault, 6, false),
        (P::NotChecked, 5, false),
        (P::Authored, 4, false),
        (P::SyntacticRust, 3, true),
        (P::SyntacticPython, 3, true),
        (P::IrWgsl, 2, true),
        (P::VerifiedMessage, 1, true),
        (P::VerifiedTs, 0, true),
    ] {
        assert_eq!(
            (proof_rank(level), is_verified_proof(level)),
            (rank, verified),
            "{level:?}"
        );
    }
    for level in [P::CallShape, P::Consistency, P::Measured] {
        assert!(!is_verified_proof(level), "{level:?}");
    }
    assert_eq!(worst_proof(&[]), P::VerifiedTs);
    assert_eq!(worst_proof(&[P::IrWgsl, P::Fault, P::NotChecked]), P::Fault);
    assert_eq!(worst_proof(&[P::Authored, P::IrWgsl]), P::Authored);
}

#[test]
fn port_ids_and_wgsl_attributes() {
    let slug = |yaml: &str| {
        normalize_port_id(&parse_report_file(yaml).expect("parses").root).map_err(|e| e.0)
    };
    let port = |yaml: &str| slug(yaml).expect("has an id");
    for (yaml, message) in [
        ("{}", "Cannot read properties of undefined (reading 'trim')"),
        (
            "{ name: ~ }",
            "Cannot read properties of null (reading 'trim')",
        ),
        ("{ name: 5 }", "port.name.trim is not a function"),
    ] {
        assert_eq!(slug(yaml), Err(message.to_string()), "{yaml}");
    }
    assert_eq!(port("{ id: ' x ', name: n }"), "x");
    assert_eq!(
        port("{ id: '  ', name: '@group(0) @binding(1)' }"),
        "group-0-binding-1"
    );
    assert_eq!(port("{ name: 'Äudio  Out!' }"), "udio-out");
    assert_eq!(port("{ name: '***' }"), "port");

    let slot = parse_wgsl_slot("@group(1u) @binding( 2 )");
    assert_eq!(
        (slot.group, slot.binding, slot.stage),
        (Some(1.0), Some(2.0), None)
    );
    let slot = parse_wgsl_slot("@Compute @GROUP(0)");
    assert_eq!(
        (slot.group, slot.stage),
        (Some(0.0), Some(ShaderStage::Compute))
    );
    assert_eq!(parse_wgsl_slot("@vertexy"), WgslSlotInfo::default());
}

#[test]
fn texture_scalars() {
    for (text, scalar) in [
        ("texture_2d<f32>", Some("f32")),
        (" texture_depth_2d ", Some("f32")),
        ("texture_storage_2d<rgba8unorm, write>", Some("f32")),
        ("TEXTURE_STORAGE_2D<R32UINT, read>", Some("u32")),
        ("texture_storage_2d<r32sint,write>", Some("i32")),
        ("texture_2d<bool>", None),
        ("Texture_2d<f32>", None),
    ] {
        assert_eq!(wgsl_texture_scalar(text), scalar, "{text}");
    }
}

#[test]
fn each_resource_kind_allows_and_contradicts_its_own_modes() {
    use WgslEntryAccessMode as E;
    use WgslResourceClass as C;
    use WgslStorageAccess as S;
    let all = [
        "clear-write",
        "load-write",
        "storage-write",
        "cpu-upload",
        "sample",
        "storage-read",
        "blit-read",
    ];
    let writes = "clear-write,load-write,storage-write,cpu-upload";
    for (class, storage, entry, compatible, contradicted) in [
        (C::SampledTexture, None, None, "sample,blit-read", writes),
        (C::UniformBuffer, None, None, "sample", writes),
        (
            C::StorageBuffer,
            Some(S::Load),
            None,
            "storage-read,sample",
            writes,
        ),
        (
            C::StorageBuffer,
            Some(S::LoadStore),
            Some(E::Read),
            "storage-read,sample",
            "storage-write",
        ),
        (
            C::StorageTexture,
            Some(S::Store),
            None,
            "storage-write",
            "sample,storage-read",
        ),
        (
            C::StorageBuffer,
            Some(S::Atomic),
            Some(E::Write),
            "storage-write",
            "",
        ),
        (
            C::StorageBuffer,
            Some(S::LoadStore),
            Some(E::ReadWrite),
            "storage-read,storage-write",
            "",
        ),
        (C::Other, None, None, "", ""),
    ] {
        let check = naga_access_to_frame_modes(class, storage, entry);
        let found: Vec<_> = all
            .iter()
            .copied()
            .filter(|m| check.contradicts(m.to_string()))
            .collect();
        assert_eq!(
            check.compatible.join(","),
            compatible,
            "{class:?} {storage:?} {entry:?}"
        );
        assert_eq!(
            found.join(","),
            contradicted,
            "{class:?} {storage:?} {entry:?}"
        );
    }
    let compatibility =
        |mode: &str| naga_mode_compatibility(C::UniformBuffer, None, None, mode.to_string());
    assert_eq!(compatibility("sample"), NagaModeCompatibility::Compatible);
    assert_eq!(
        compatibility("cpu-upload"),
        NagaModeCompatibility::Contradiction
    );
    assert_eq!(
        compatibility("blit-read"),
        NagaModeCompatibility::Unsupported
    );
}

#[test]
fn signature_arity() {
    let inf = u32::MAX;
    for (text, expected) in [
        ("(a: T, b?: U, ...rest: V[]) => R", Some((1, inf))),
        ("function foo(a: T, b: U = 1): R", Some((1, 2))),
        ("fn foo(&self, a: i32, b: u32) -> usize", Some((2, 2))),
        (
            "pub fn baz<'a, 'b>(&'a mut self, x: &'b str) -> usize",
            Some((1, 1)),
        ),
        (
            "@compute @workgroup_size(64) fn main(@builtin(x) id: vec3<u32>)",
            Some((1, 1)),
        ),
        ("(self) -> usize", Some((0, 0))),
        (
            "const f: (a: (x: number) => void, b: Map<K, V>) => R",
            Some((2, 2)),
        ),
        ("(a: A)\n(a: A, b: B)", Some((1, 2))),
        ("foo(a, , b)", Some((3, 3))),
        ("f(x: 'é,', y = '𝄞')", Some((2, 3))),
        ("type F<T> = (a: T) => void", Some((1, 1))),
        (
            "pub(crate) async unsafe fn g(self: Box<Self>, n: u8)",
            Some((1, 1)),
        ),
        ("()", Some((0, 0))),
        ("(x)", None),
        ("vec3<f32>", None),
        ("(string | number)", None),
        ("{ a: number }", None),
    ] {
        let found = parse_signature_arity(text).map(|arity| (arity.min, arity.max));
        assert_eq!(found, expected, "{text}");
    }
}

fn canonical(yaml: &str) -> (String, Vec<String>) {
    let doc = parse_report_file(yaml).expect("parses");
    let (out, problems) = canonicalize_arrow_endpoints(&doc).expect("readable");
    let lines = problems
        .iter()
        .map(|p| format!("{}: {}", p.what, p.message))
        .collect();
    (serde_json::to_string(&out.root).expect("serializes"), lines)
}

#[test]
fn dotted_endpoints_split_on_the_longest_box_id() {
    let (out, problems) = canonical(
        "pictures: [{ id: p, boxes: [{ id: a }, { id: a.b }, { id: c }], arrows: [\
             { id: '1', from: a.b.out, to: c. }, { id: '2', from: a.b, to: c.in, toPort: null },\
             { id: '3', from: zz.q, to: a.x.y }] }]",
    );
    assert_eq!(
        out,
        r#"{"pictures":[{"id":"p","boxes":[{"id":"a"},{"id":"a.b"},{"id":"c"}],"arrows":[{"id":"1","from":"a.b","to":"c.","fromPort":"out"},{"id":"2","from":"a.b","to":"c.in","toPort":null},{"id":"3","from":"zz.q","to":"a","toPort":"x.y"}]}]}"#
    );
    assert_eq!(
        problems,
        [
            "p/arrow 1: c. names box c with an empty port",
            "p/arrow 2: c.in already names a port"
        ]
    );
}

#[test]
fn odd_shapes_are_kept_or_refused_as_typescript_does() {
    // A numeric box id owns its dotted endpoint, and the port is then the whole value.
    let (out, problems) = canonical(
        "pictures: [{ id: p, boxes: [{ id: 1 }], arrows: [{ id: 7, from: '1.out', to: 1 }] }]",
    );
    assert!(
        out.contains(r#""from":1,"to":1,"fromPort":"1.out""#),
        "{out}"
    );
    assert!(problems.is_empty());
    // `includes` finds a NaN id, so the endpoint is left alone instead of being scanned.
    let (_, problems) = canonical(
        "pictures: [{ id: p, boxes: [{ id: .nan }, { id: a }], arrows: [{ from: .nan }] }]",
    );
    assert!(problems.is_empty());
    // Without boxes nothing reads the value.
    assert!(
        canonical("pictures: [{ id: p, arrows: [{ from: 5 }] }]")
            .1
            .is_empty()
    );

    let null = |what, read| format!("Cannot read properties of {what} (reading '{read}')");
    let not_function = |call| format!("{call} is not a function");
    for (yaml, message) in [
        ("pictures: 3", not_function("doc.pictures?.map")),
        ("pictures: [null]", null("null", "boxes")),
        (
            "pictures: [{ boxes: x }]",
            not_function("(pic.boxes ?? []).map"),
        ),
        ("pictures: [{ boxes: [null] }]", null("null", "id")),
        ("pictures: [{ arrows: x }]", not_function("pic.arrows?.map")),
        ("pictures: [{ arrows: [null] }]", null("null", "from")),
        (
            "pictures: [{ boxes: [{ id: a }], arrows: [{ from: 5 }] }]",
            not_function("value.startsWith"),
        ),
        (
            "pictures: [{ boxes: [{ id: a }], arrows: [{ from: ~ }] }]",
            null("null", "startsWith"),
        ),
        (
            "pictures: [{ boxes: [{ id: ~ }], arrows: [{ from: null.x }] }]",
            null("null", "length"),
        ),
    ] {
        let doc = parse_report_file(yaml).expect("parses");
        let found = canonicalize_arrow_endpoints(&doc).map_err(|error| error.0);
        assert_eq!(found.err(), Some(message), "{yaml}");
    }
}

#[test]
fn null_lists_become_absent_and_scalars_become_maps() {
    let out = |yaml| canonical(yaml).0;
    assert_eq!(out("pictures: ~"), "{}");
    assert_eq!(out("pictures: [{ arrows: ~ }]"), r#"{"pictures":[{}]}"#);
    assert_eq!(
        out("pictures: [3, ab]"),
        r#"{"pictures":[{},{"0":"a","1":"b"}]}"#
    );
    assert_eq!(
        out("pictures: [{ arrows: [3] }]"),
        r#"{"pictures":[{"arrows":[{}]}]}"#
    );
}

#[test]
fn copies_keep_their_node_ids_and_the_input_is_unchanged() {
    let doc = parse_report_file(
        "pictures: [{ id: p, boxes: [{ id: a }], arrows: [{ from: a.out, to: a }] }]",
    )
    .expect("parses");
    let before = doc.clone();
    let (out, _) = canonicalize_arrow_endpoints(&doc).expect("readable");
    assert_eq!(doc, before);
    let ids = |doc: &ReportDocument| {
        let pictures = doc
            .root
            .get("pictures")
            .and_then(Raw::as_list)
            .expect("list");
        let picture = pictures.items[0].as_map().expect("picture");
        let arrows = picture.get("arrows").and_then(Raw::as_list).expect("list");
        let arrow = arrows.items[0].as_map().expect("arrow");
        [doc.root.id, pictures.id, picture.id, arrows.id, arrow.id]
    };
    assert_eq!(ids(&out), ids(&doc));
    assert_ne!(out, doc);
}

mod bundles;

#[test]
fn split_endpoint_handles_non_finite_map_length() {
    let inf = Raw::Map(RawMap::new(
        1,
        [("length".to_string(), Raw::Num(f64::INFINITY))],
    ));
    let nan = Raw::Map(RawMap::new(2, [("length".to_string(), Raw::Num(f64::NAN))]));
    let neg = Raw::Map(RawMap::new(
        3,
        [("length".to_string(), Raw::Num(f64::NEG_INFINITY))],
    ));
    let endpoint = Raw::Str("[object Object].x".to_string());
    assert_eq!(
        split_endpoint(&endpoint, &[Some(&inf)], false).unwrap(),
        Split::Problem(
            "[object Object].x names box [object Object] with an empty port".to_string()
        )
    );
    assert!(matches!(
        split_endpoint(&endpoint, &[Some(&nan)], false).unwrap(),
        Split::Port { owner: Raw::Map(m), port } if m.id == 2 && port == "[object Object].x"
    ));
    assert_eq!(
        split_endpoint(&endpoint, &[Some(&neg)], false).unwrap(),
        Split::Port {
            owner: neg,
            port: "[object Object].x".to_string(),
        }
    );
}
