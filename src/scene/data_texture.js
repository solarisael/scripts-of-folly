// A samplerless texture_2d<f32> on both legs. Texel i is at (i & 1023, i >> 10).
// Sizes are bytes. Each rgba32float texel holds one vec4f, or four bitcast words.
const WIDTH = 1024;
const TEXEL_BYTES = 16;
export const DATA_ROW_BYTES = WIDTH * TEXEL_BYTES;

export function DataTexture(gpu, { size, label = "DataTexture" }) {
  if (!Number.isSafeInteger(size) || size < 0)
    throw new RangeError(`${label}: invalid byte size.`);

  return allocate(gpu, size, texture_rows(gpu, size, label), label);
}

// Instance uploads can reuse spare rows. Public DataTexture writes still
// respect the exact requested byte size, including a partial last row.
export function instance_texture(gpu, bytes, previous_rows, label) {
  const rows = texture_rows(gpu, bytes, label, previous_rows * 2);

  return allocate(gpu, rows * DATA_ROW_BYTES, rows, label);
}

function texture_rows(gpu, bytes, label, reserve = 0) {
  const rows = Math.max(1, Math.ceil(bytes / DATA_ROW_BYTES));
  const limit = gpu.device.limits?.maxTextureDimension2D ?? gpu.gl?.getParameter(gpu.gl.MAX_TEXTURE_SIZE);

  // A lost WebGL context returns null. Let texture creation report the loss.
  if (typeof limit === "number") {
    if (rows > limit) throw new RangeError(`${label}: ${rows} rows exceed the texture limit.`);
    reserve = Math.min(reserve, limit);
  }

  return Math.max(rows, reserve);
}

function allocate(gpu, size, rows, label) {
  const texture = gpu.device.createTexture({
    kind: "2d",
    size: [WIDTH, rows],
    format: "rgba32float",
    usage: ["texture_binding", "copy_dst"],
    label,
  });
  const queue = gpu.queue ?? gpu.gpu.queue;
  let staging;

  function check(data) {
    if (!ArrayBuffer.isView(data) && !(data instanceof ArrayBuffer))
      throw new TypeError(`${label}: expected a buffer or view.`);
    if (data.byteLength > size)
      throw new RangeError(`${label}: ${data.byteLength} bytes exceed ${size}.`);
  }

  // Split off the last partial row instead of reading past a Wasm slice or
  // copying the entire array to pad it. Never retain a view across frames.
  function upload(data) {
    const full = Math.floor(data.byteLength / DATA_ROW_BYTES);
    const tail = data.byteLength % DATA_ROW_BYTES;

    if (full) queue.writeTexture(
      { texture: texture.gpu }, data, { bytesPerRow: DATA_ROW_BYTES },
      { width: WIDTH, height: full },
    );
    if (tail) queue.writeTexture(
      { texture: texture.gpu, origin: [0, full] }, data, { offset: full * DATA_ROW_BYTES },
      { width: tail / TEXEL_BYTES, height: 1 },
    );
  }

  return {
    texture, size, rows,
    // The instance count bounds every read. Leave unused capacity untouched.
    write_prefix(data) {
      check(data);
      if (data.byteLength % TEXEL_BYTES || (data.byteOffset ?? 0) % 4)
        throw new RangeError(`${label}: expected aligned, complete texels.`);

      upload(data);
    },
    // A full replacement also clears any trailing words from a longer write.
    write(data) {
      check(data);
      if (data.byteLength === size && !(size % TEXEL_BYTES) && !((data.byteOffset ?? 0) % 4))
        return upload(data);

      staging ??= new Uint8Array(Math.ceil(size / TEXEL_BYTES) * TEXEL_BYTES);
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);

      staging.set(bytes);
      staging.fill(0, bytes.length);
      upload(staging);
    },
    dispose() {
      staging = undefined;
      texture.dispose();
    },
  };
}
