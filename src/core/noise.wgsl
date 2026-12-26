// Noise that gives the same value on WebGPU and on WebGL2, because it hashes
// integers. fract(sin(x) * 43758.5) does not: at p = an effect size the dot is
// ~84 000, one fp32 rounding step apart between shader compilers, and the sin
// amplifies that into a different phase.

/*
pcg3d and the simplex functions include code adapted from @vgpu/wgsl-std 0.4.1.
They stay on that version's lattice, which the site's portal ink shares.

MIT License
Copyright (c) 2025 Vercel, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

export fn pcg3d(value: vec3u) -> vec3u {
  var hashed = value * 1664525u + 1013904223u;
  hashed.x = hashed.x + hashed.y * hashed.z;
  hashed.y = hashed.y + hashed.z * hashed.x;
  hashed.z = hashed.z + hashed.x * hashed.y;
  hashed = hashed ^ (hashed >> vec3u(16u));
  hashed.x = hashed.x + hashed.y * hashed.z;
  hashed.y = hashed.y + hashed.z * hashed.x;
  hashed.z = hashed.z + hashed.x * hashed.y;
  hashed = hashed ^ (hashed >> vec3u(16u));
  return hashed;
}

// A value in [0, 1) for a point, on a grid of 1/64.
export fn hash21(point: vec2f) -> f32 {
  let cell = vec2i(floor(point * 64.0 + vec2f(0.5)));
  let hashed = pcg3d(vec3u(bitcast<vec2u>(cell), 2654435769u));
  return f32(hashed.x >> 8u) * (1.0 / 16777216.0);
}

fn ink_grad_dot(index: u32, d: vec3f) -> f32 {
  let pair = index / 4u;
  let a = select(d.x, d.y, pair == 2u);
  let b = select(select(d.y, d.z, pair == 1u), d.z, pair == 2u);
  let sa = select(a, -a, (index & 1u) != 0u);
  let sb = select(b, -b, (index & 2u) != 0u);
  return sa + sb;
}

fn ink_simplex_kernel(cell: vec3i, d: vec3f) -> f32 {
  let t = 0.5 - dot(d, d);
  if (t <= 0.0) { return 0.0; }
  let t2 = t * t;
  let index = pcg3d(bitcast<vec3u>(cell)).x % 12u;
  return t2 * t2 * ink_grad_dot(index, d);
}

// Simplex noise, from about -1 to 1.
export fn ink_simplex(position: vec3f) -> f32 {
  let skew = (position.x + position.y + position.z) * 0.3333333333333333;
  let base = floor(position + vec3f(skew));
  let cell = vec3i(base);
  let unskew = (base.x + base.y + base.z) * 0.16666666666666666;
  let d0 = position - (base - vec3f(unskew));
  var o1 = vec3f(0.0);
  var o2 = vec3f(0.0);
  if (d0.x >= d0.y) {
    if (d0.y >= d0.z)      { o1 = vec3f(1.0, 0.0, 0.0); o2 = vec3f(1.0, 1.0, 0.0); }
    else if (d0.x >= d0.z) { o1 = vec3f(1.0, 0.0, 0.0); o2 = vec3f(1.0, 0.0, 1.0); }
    else                   { o1 = vec3f(0.0, 0.0, 1.0); o2 = vec3f(1.0, 0.0, 1.0); }
  } else {
    if (d0.y < d0.z)       { o1 = vec3f(0.0, 0.0, 1.0); o2 = vec3f(0.0, 1.0, 1.0); }
    else if (d0.x < d0.z)  { o1 = vec3f(0.0, 1.0, 0.0); o2 = vec3f(0.0, 1.0, 1.0); }
    else                   { o1 = vec3f(0.0, 1.0, 0.0); o2 = vec3f(1.0, 1.0, 0.0); }
  }
  let d1 = d0 - o1 + vec3f(0.16666666666666666);
  let d2 = d0 - o2 + vec3f(0.3333333333333333);
  let d3 = d0 - vec3f(1.0) + vec3f(0.5);
  let total = ink_simplex_kernel(cell, d0)
    + ink_simplex_kernel(cell + vec3i(o1), d1)
    + ink_simplex_kernel(cell + vec3i(o2), d2)
    + ink_simplex_kernel(cell + vec3i(1, 1, 1), d3);
  return 76.0 * total;
}

// Three octaves of the simplex noise.
export fn ink_fbm(position: vec3f) -> f32 {
  var sum = 0.0;
  var amplitude = 1.0;
  var sample = position;
  for (var i = 0; i < 3; i = i + 1) {
    sum += amplitude * ink_simplex(sample);
    sample *= 2.0;
    amplitude *= 0.5;
  }
  return sum / 1.75;
}
