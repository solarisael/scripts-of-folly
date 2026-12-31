const luma = (data, i = 0) => 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];

function transparent(data, i) {
  return !(data[i] || data[i + 1] || data[i + 2] || data[i + 3]);
}

function matches(data, i, paper) {
  return data[i] === paper[0] && data[i + 1] === paper[1] && data[i + 2] === paper[2];
}

function pixel_error(data, other, i) {
  let error = 0;

  for (let j = i; j < i + 4; j++) {
    error = Math.max(error, Math.abs(data[j] - other[j]));
  }

  return error;
}

export function measure(data, paper, other, ink) {
  const pigment = ink?.map(v => Math.round(v * 255));
  const base = luma(paper), warmth = paper[0] - paper[2];

  // The scorch darkens light paper but glows on dark paper. Both get warmer.
  const direction = base < 0.5 * 255 ? 1 : -1;
  const on_rim = pigment
    ? i => pigment.every((v, j) => Math.abs(data[i + j] - v) <= 5)
    : i => data[i] - data[i + 2] - warmth >= 16 && direction * (luma(data, i) - base) >= 12;

  let opaque = 0, clear = 0, rim = 0, solid = 0, delta = 0, different = 0;

  for (let i = 0; i < data.length; i += 4) {
    if (transparent(data, i)) clear++;

    if (data[i + 3] === 255) {
      opaque++;

      if (matches(data, i, paper)) solid++;
      if (on_rim(i)) rim++;
    }

    if (!other) continue;

    const error = pixel_error(data, other, i);
    if (error) different++;
    delta = Math.max(delta, error);
  }

  return { opaque, clear, solid, rim, ...(other && { delta, different }) };
}

