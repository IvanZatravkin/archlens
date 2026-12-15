export function normalize(samples: Float64Array): number {
  const sum = samples.reduce((a,b)=>a+b,0);
  return sum / samples.length;
}
