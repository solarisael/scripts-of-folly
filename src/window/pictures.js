import { capture_text } from "../gpu/text_capture.js";

// A picture is a URL or a function that draws it from the window. The words
// themselves are one: a shader can press, tear or light them.
export function letters(host, uniforms) {
  const captured = capture_text(host, {
    dpr: uniforms.pixel_ratio,
    padding: Math.max(...uniforms.frame_inset),
  });

  if (!captured) throw new Error("The window letters need a 2D canvas.");

  const { padding, width, height, canvas } = captured;
  uniforms.ink_box = [padding, padding, width, height];

  return canvas;
}

async function load(doc, name, url) {
  const image = doc.createElement("img");
  // A picture from another origin must allow the GPU to read it.
  image.crossOrigin = "anonymous";
  image.src = url;

  try {
    await image.decode();
  } catch (error) {
    throw new Error(`The window picture "${name}" did not load: ${url}`, { cause: error });
  }

  return image;
}

export async function load_pictures(doc, pictures) {
  const files = Object.entries(pictures).filter(([, source]) => typeof source !== "function");
  const loaded = await Promise.all(
    files.map(async ([name, url]) => [name, await load(doc, name, url)]),
  );

  return Object.fromEntries(loaded);
}

export function draw_pictures(pictures, host, uniforms) {
  const drawn = {};

  for (const [name, source] of Object.entries(pictures))
    if (typeof source === "function") drawn[name] = source(host, uniforms);

  return drawn;
}

export function upload_picture(gpu, name, image) {
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  const texture = gpu.device.createTexture({
    kind: "2d",
    size: [width, height],
    format: "rgba8unorm",
    usage: ["texture_binding", "copy_dst", "render_attachment"],
    label: `folly-window-${name}`,
  });

  try {
    gpu.queue.copyExternalImageToTexture({ source: image }, { texture: texture.gpu }, [width, height]);
  } catch (error) {
    texture.dispose();
    throw error;
  }

  return texture;
}
