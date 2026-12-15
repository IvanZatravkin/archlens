export function mixBlock(out: Float32Array) {
    for (let i = 0; i < out.length; i++) out[i] = Math.sin(i);
}
