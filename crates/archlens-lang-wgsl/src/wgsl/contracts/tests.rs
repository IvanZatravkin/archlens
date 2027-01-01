use super::extract::extract_contracts;

const SHADER: &str = r#"
struct Uniforms {
mvp: mat4x4<f32>,
tint: vec4<f32>,
}

struct Particle {
pos: vec4<f32>,
vel: vec4<f32>,
}

struct VsIn {
@location(0) pos: vec3<f32>,
@builtin(vertex_index) vertex_id: u32,
}

struct VsOut {
@builtin(position) clip_pos: vec4<f32>,
@location(0) uv: vec2<f32>,
}

@group(0) @binding(0) var<uniform> u_data: Uniforms;
@group(0) @binding(1) var<storage, read> src_buf: array<Particle>;
@group(0) @binding(2) var<storage, read_write> dst_buf: array<Particle>;
@group(0) @binding(3) var color_tex: texture_2d<f32>;
@group(0) @binding(4) var color_samp: sampler;
@group(0) @binding(5) var out_tex: texture_storage_2d<rgba8unorm, write>;

fn sample_tint(tex: texture_2d<f32>, samp: sampler, uv: vec2<f32>) -> vec4<f32> {
return textureSample(tex, samp, uv) * u_data.tint;
}

fn write_dst(idx: u32, p: Particle) {
dst_buf[idx] = p;
}

fn accum_dst(idx: u32, delta: vec4<f32>) {
dst_buf[idx].vel = dst_buf[idx].vel + delta;
}

@vertex
fn vs_main(input: VsIn) -> VsOut {
var out: VsOut;
out.clip_pos = u_data.mvp * vec4<f32>(input.pos, 1.0);
out.uv = vec2<f32>(f32(input.vertex_id), 0.0);
return out;
}

@fragment
fn fs_main(input: VsOut) -> @location(0) vec4<f32> {
return sample_tint(color_tex, color_samp, input.uv);
}

@compute @workgroup_size(64)
fn cs_write(@builtin(global_invocation_id) gid: vec3<u32>) {
let p = src_buf[gid.x];
write_dst(gid.x, p);
textureStore(out_tex, vec2<i32>(i32(gid.x), 0), p.pos);
}

@compute @workgroup_size(64)
fn cs_rw(@builtin(global_invocation_id) gid: vec3<u32>) {
accum_dst(gid.x, vec4<f32>(0.0, 1.0, 0.0, 0.0));
}
"#;

#[test]
fn extracts_bindings_with_classes_types_and_spans() {
    let module = naga::front::wgsl::parse_str(SHADER).unwrap();
    let contracts = extract_contracts(&module);
    assert_eq!(contracts.bindings.len(), 6);

    let u_data = &contracts.bindings[0];
    assert_eq!(u_data.name.as_deref(), Some("u_data"));
    assert_eq!((u_data.group, u_data.binding), (0, 0));
    assert_eq!(u_data.address_space, "uniform");
    assert_eq!(u_data.storage_access, None);
    assert_eq!(u_data.resource_class, "uniform-buffer");
    assert_eq!(u_data.wgsl_type, "Uniforms");
    assert_eq!(u_data.struct_name.as_deref(), Some("Uniforms"));
    assert!(SHADER[u_data.span.start as usize..u_data.span.end as usize].contains("u_data"));

    let src_buf = &contracts.bindings[1];
    assert_eq!(src_buf.address_space, "storage");
    assert_eq!(src_buf.storage_access, Some("load"));
    assert_eq!(src_buf.resource_class, "storage-buffer");
    assert_eq!(src_buf.wgsl_type, "array<Particle>");
    assert_eq!(src_buf.struct_name, None);

    let dst_buf = &contracts.bindings[2];
    assert_eq!(dst_buf.storage_access, Some("load_store"));
    assert_eq!(dst_buf.resource_class, "storage-buffer");

    assert_eq!(contracts.bindings[3].resource_class, "sampled-texture");
    assert_eq!(contracts.bindings[3].wgsl_type, "texture_2d<f32>");
    assert_eq!(contracts.bindings[4].resource_class, "sampler");
    assert_eq!(contracts.bindings[4].wgsl_type, "sampler");
    assert_eq!(contracts.bindings[5].resource_class, "storage-texture");
    assert_eq!(contracts.bindings[5].storage_access, Some("store"));
}

#[test]
fn extracts_structs_fields_and_spans() {
    let module = naga::front::wgsl::parse_str(SHADER).unwrap();
    let contracts = extract_contracts(&module);
    let uniforms = contracts
        .structs
        .iter()
        .find(|s| s.name == "Uniforms")
        .unwrap();
    assert_eq!(uniforms.fields.len(), 2);
    assert_eq!(uniforms.fields[0].name, "mvp");
    assert_eq!(uniforms.fields[0].wgsl_type, "mat4x4<f32>");
    assert_eq!(uniforms.fields[1].name, "tint");
    assert_eq!(uniforms.fields[1].wgsl_type, "vec4<f32>");
    assert!(
        SHADER[uniforms.span.start as usize..uniforms.span.end as usize]
            .contains("struct Uniforms")
    );
}

#[test]
fn extracts_entry_points_io_and_transitive_accesses() {
    let module = naga::front::wgsl::parse_str(SHADER).unwrap();
    let contracts = extract_contracts(&module);
    assert_eq!(contracts.entry_points.len(), 4);

    let vs = contracts
        .entry_points
        .iter()
        .find(|e| e.name == "vs_main")
        .unwrap();
    assert_eq!(vs.stage, "vertex");
    assert_eq!(vs.inputs.len(), 2);
    assert_eq!(vs.inputs[0].binding.as_deref(), Some("@location(0)"));
    assert_eq!(
        vs.inputs[1].binding.as_deref(),
        Some("@builtin(vertex_index)")
    );
    assert_eq!(vs.outputs.len(), 2);
    assert_eq!(vs.outputs[0].binding.as_deref(), Some("@builtin(position)"));
    assert_eq!(vs.outputs[1].binding.as_deref(), Some("@location(0)"));
    assert_eq!(vs.accesses.len(), 1);
    assert_eq!(
        (
            vs.accesses[0].group,
            vs.accesses[0].binding,
            vs.accesses[0].access
        ),
        (0, 0, "read")
    );

    let fs = contracts
        .entry_points
        .iter()
        .find(|e| e.name == "fs_main")
        .unwrap();
    assert_eq!(fs.stage, "fragment");
    assert_eq!(fs.outputs.len(), 1);
    assert_eq!(fs.outputs[0].binding.as_deref(), Some("@location(0)"));
    assert_eq!(
        fs.accesses
            .iter()
            .map(|a| (a.binding, a.access))
            .collect::<Vec<_>>(),
        vec![(0, "read"), (3, "read"), (4, "read")]
    );

    let cs_write = contracts
        .entry_points
        .iter()
        .find(|e| e.name == "cs_write")
        .unwrap();
    assert_eq!(cs_write.stage, "compute");
    assert_eq!(
        cs_write.inputs[0].binding.as_deref(),
        Some("@builtin(global_invocation_id)")
    );
    assert_eq!(
        cs_write
            .accesses
            .iter()
            .map(|a| (a.binding, a.access))
            .collect::<Vec<_>>(),
        vec![(1, "read"), (2, "write"), (5, "write")]
    );

    let cs_rw = contracts
        .entry_points
        .iter()
        .find(|e| e.name == "cs_rw")
        .unwrap();
    assert_eq!(
        cs_rw
            .accesses
            .iter()
            .map(|a| (a.binding, a.access))
            .collect::<Vec<_>>(),
        vec![(2, "read_write")]
    );
}

#[test]
fn marks_atomics_as_read_write_and_ignores_size_queries() {
    let source = r#"
@group(0) @binding(0) var<storage, read_write> dst_buf: array<u32>;
@group(0) @binding(1) var out_tex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<storage, read_write> counter: atomic<u32>;

@compute @workgroup_size(1)
fn cs_guarded_write(@builtin(global_invocation_id) gid: vec3<u32>) {
if (gid.x >= arrayLength(&dst_buf)) { return; }
let dims = textureDimensions(out_tex);
if (gid.x >= dims.x) { return; }
dst_buf[gid.x] = 1u;
textureStore(out_tex, vec2<i32>(i32(gid.x), 0), vec4<f32>(1.0));
}

@compute @workgroup_size(1)
fn cs_atomic() {
_ = atomicAdd(&counter, 1u);
}
"#;
    let module = naga::front::wgsl::parse_str(source).unwrap();
    let contracts = extract_contracts(&module);

    let guarded = contracts
        .entry_points
        .iter()
        .find(|e| e.name == "cs_guarded_write")
        .unwrap();
    assert_eq!(
        guarded
            .accesses
            .iter()
            .map(|a| (a.binding, a.access))
            .collect::<Vec<_>>(),
        vec![(0, "write"), (1, "write")]
    );

    let atomic_ep = contracts
        .entry_points
        .iter()
        .find(|e| e.name == "cs_atomic")
        .unwrap();
    assert_eq!(
        atomic_ep
            .accesses
            .iter()
            .map(|a| (a.binding, a.access))
            .collect::<Vec<_>>(),
        vec![(2, "read_write")]
    );
}

/// Expected accesses are what `arch-engine` `naga_bridge.wasm` returns for the same shader.
#[test]
fn tracks_buffer_accesses_through_pointer_parameters() {
    let source = r#"
struct Q { a: atomic<u32>, v: array<vec4f> }
@group(0) @binding(0) var<storage, read_write> o: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> q: Q;
@group(0) @binding(2) var t: texture_storage_2d<r32uint, atomic>;
@group(0) @binding(3) var<storage, read_write> only_w: array<u32>;
@group(0) @binding(4) var<storage, read_write> only_r: array<u32>;
@group(0) @binding(5) var<storage, read_write> notused: array<u32>;
fn wr(p: ptr<storage, vec4f, read_write>) { *p = vec4f(1.0); }
fn wr2(p: ptr<storage, array<vec4f>, read_write>, i: u32) { (*p)[i] = vec4f(1.0); }
fn rd(p: ptr<storage, vec4f, read_write>) -> vec4f { return *p; }
fn at(p: ptr<storage, atomic<u32>, read_write>) -> u32 { return atomicLoad(p); }
@compute @workgroup_size(1) fn c1() { wr(&o[0]); let p = &q.v; wr2(p, 1u); }
@compute @workgroup_size(1) fn c2() { let v = rd(&o[1]); let p = &only_w[2]; *p = u32(v.x); }
@compute @workgroup_size(1) fn c3() { if at(&q.a) > 1u { only_w[0] = only_r[0]; } atomicStore(&q.a, 1u); }
@compute @workgroup_size(1) fn c4() { textureAtomicMax(t, vec2u(1u), 1u); if false { only_r[0] = 1u; } let l = arrayLength(&notused); }
@fragment fn f1(@builtin(position) p: vec4f) -> @location(0) vec4f { var i = 0u; loop { if i >= only_r[i] { break; } continuing { i += only_r[3]; } } return rd(&o[i]); }
@vertex fn v1(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return select(q.v[i], vec4f(0.0), i > 2u); }
"#;
    let module = naga::front::wgsl::parse_str(source).unwrap();
    let contracts = extract_contracts(&module);
    let got: Vec<(&str, Vec<(u32, &str)>)> = contracts
        .entry_points
        .iter()
        .map(|e| {
            (
                e.name.as_str(),
                e.accesses.iter().map(|a| (a.binding, a.access)).collect(),
            )
        })
        .collect();
    assert_eq!(
        got,
        vec![
            ("c1", vec![(0, "write"), (1, "write")]),
            ("c2", vec![(0, "read"), (3, "write")]),
            ("c3", vec![(1, "read_write"), (3, "write"), (4, "read")]),
            ("c4", vec![(2, "read_write"), (4, "write")]),
            ("f1", vec![(0, "read"), (4, "read")]),
            ("v1", vec![(1, "read")]),
        ]
    );
}
