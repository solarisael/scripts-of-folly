import { $ } from "bun";
import { copyFile, mkdir } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dir, "..");
const example = join(root, "examples/book");
const outdir = resolve(process.env.FOLLY_BOOK_OUT ?? join(root, "dist/book"));
const target = "wasm32-unknown-unknown";
const build = resolve(process.env.CARGO_TARGET_DIR ?? join(root, "target"));
const wasm = join(build, target, "release/folly_runtime.wasm");
const inputs = process.argv.slice(2).map((file) => resolve(file));
const sample = !inputs.length;

if (sample) inputs.push(join(example, "shore.md"), join(example, "letter.md"));

const id = process.env.FOLLY_BOOK_ID ?? (sample ? "the-shell" : basename(inputs[0], extname(inputs[0])));
const chapters = [];

for (const input of inputs) {
  const chapter = await $`cargo run --locked --quiet --release -p folly-compiler -- ${input}`
    .cwd(root)
    .quiet()
    .json();

  chapters.push(chapter);
}

await $`cargo build --locked --release -p folly-runtime --target ${target} --target-dir ${build}`.cwd(root);
await mkdir(outdir, { recursive: true });
await $`wasm-bindgen --target web --no-typescript --out-dir ${outdir} --out-name folly ${wasm}`;

// A chapter cannot check a reference to a fact in another chapter.
const { initSync, Reader } = await import(pathToFileURL(join(outdir, "folly.js")).href);
initSync({ module: await Bun.file(join(outdir, "folly_bg.wasm")).arrayBuffer() });
const book = { version: 1, id, chapters };
Reader.from_book(JSON.stringify(book)).free();

await $`cargo run --locked --quiet --release -p folly-compiler --bin folly-water -- ${join(outdir, "water.bin")}`.cwd(root);
await Bun.build({
  entrypoints: ["main.js", "book.css", "stress.js", "stress.css"].map((name) => join(example, name)),
  outdir,
  minify: true,
  splitting: true,
  throw: true,
});

for (const name of ["index.html", "stress.html"]) {
  await copyFile(join(example, name), join(outdir, name));
}

const files = chapters.map((_, i) => i === 0 ? "chapter.json" : `chapter-${i + 1}.json`);
for (const [index, file] of files.entries()) {
  await Bun.write(join(outdir, file), JSON.stringify(chapters[index]));
}

await Bun.write(join(outdir, "book.json"), JSON.stringify({ version: book.version, id, chapters: files }));
console.log(`Wrote ${outdir}`);
