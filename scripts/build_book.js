import { $ } from "bun";
import { copyFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const example = join(root, "examples/book");
const outdir = join(root, "dist/book");
const input = resolve(process.argv[2] ?? join(example, "shore.md"));
const target = "wasm32-unknown-unknown";
const build = resolve(process.env.CARGO_TARGET_DIR ?? join(root, "target"));
const wasm = join(build, target, "release/folly_runtime.wasm");

const chapter = await $`cargo run --locked --quiet --release -p folly-compiler -- ${input}`
  .cwd(root)
  .quiet()
  .text();

await $`cargo build --locked --release -p folly-runtime --target ${target} --target-dir ${build}`.cwd(root);
await mkdir(outdir, { recursive: true });
await $`wasm-bindgen --target web --no-typescript --out-dir ${outdir} --out-name folly ${wasm}`;

await Bun.build({
  entrypoints: [join(example, "main.js"), join(example, "book.css")],
  outdir,
  minify: true,
  splitting: true,
});
await copyFile(join(example, "index.html"), join(outdir, "index.html"));
await Bun.write(join(outdir, "chapter.json"), chapter);
console.log(`Wrote ${outdir}`);
